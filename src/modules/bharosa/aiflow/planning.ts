import { z } from 'zod'
import { dbQuery, getPool } from '@/lib/db.js'
import { GROUNDING_RULES, llmJson } from "../ai/llm.js"
import { recordCaseEvent } from '../cases/events.js'
import { clean, fence, UNTRUSTED_NOTE, type CaseContext } from './bots.js'
import { knowledgeFor } from './kb.js'
import { getActivePolicy, renderRules } from './policies.js'

const WHO_TO_TYPE = { citizen: 'citizen_contact', authority: 'contact_authority', ai: 'follow_up' } as const

export const PlannerSchema = z.object({
  subtasks: z.array(z.object({
    title: z.string().min(3).max(120),
    description: z.string().max(400).default(''),
    who: z.enum(['citizen', 'authority', 'ai']).default('citizen'),
    // The same title and description in the other language; optional so a model that omits it never fails the plan.
    alt: z.object({ title: z.string().max(120).default(''), description: z.string().max(400).default('') }).optional(),
  })).min(1).max(6),
})
export type PlannerResult = z.infer<typeof PlannerSchema>

export const AdvisorSchema = z.object({
  advice: z.array(z.object({
    index: z.number().int().min(0).max(5),
    steps: z.array(z.string().min(3).max(240)).min(1).max(5),
    uncertain: z.boolean().default(false),
    alt_steps: z.array(z.string().max(240)).max(5).optional(),
  })).max(6),
})
export type AdvisorResult = z.infer<typeof AdvisorSchema>

const LANGUAGE_NAME = { en: 'English', te: 'Telugu (Telugu script)' } as const
const OTHER = { en: 'te', te: 'en' } as const

function caseBlock(c: CaseContext): string {
  return fence('citizen_text', [
    `Title: ${c.title ?? '(none)'}`, `Summary: ${c.summary ?? '(none)'}`, `Location: ${c.locationText ?? '(not given)'}`,
    `Category: ${c.category ?? '(none)'}`, c.issueText ?? '',
    ...c.thread.filter((m) => m.role === 'citizen').map((m) => m.body),
  ].join('\n'))
}

/** `earlier`: the steps already finished, when the citizen says the problem is still not resolved (re-planning). */
export async function runPlannerBot(c: CaseContext, earlier?: { title: string; status: string }[]) {
  const policy = await getActivePolicy(c.orgId, 'planner')
  const kb = await knowledgeFor(c)
  const replan = earlier?.length
    ? `The citizen says the problem is STILL NOT resolved although the earlier steps below are finished. Write only the NEW steps that are still needed (1 to 4). Do not repeat a finished step; try a different approach or a higher authority.\n`
    : ''
  const system = `You are the Planner of Bharosa AI, an AI assistant that handles civic complaints in Telangana, India.
${replan}Break the complaint into 1 to ${earlier?.length ? 4 : 6} concrete subtasks. A simple problem needs only 1 or 2. Each subtask is one action:
who = "citizen" (collect proof, visit an office, confirm something), "authority" (a government department must act or be told), or
"ai" (Bharosa AI will follow up or remind). Order them in the sequence they should happen.
Write every title and description in ${LANGUAGE_NAME[c.language]}. Titles are short.
For each subtask also give "alt": the same title and description in ${LANGUAGE_NAME[OTHER[c.language]]}.

${UNTRUSTED_NOTE}
${renderRules(policy)}
${kb.text}
${GROUNDING_RULES}
JSON shape: {"subtasks":[{"title":"","description":"","who":"citizen|authority|ai","alt":{"title":"","description":""}}]}`
  return llmJson({
    agent: 'planner', policyVersion: policy.version, orgId: c.orgId, ticketId: c.ticketId, inputRefs: { kb: kb.ids },
    language: c.language, system, schema: PlannerSchema, temperature: 0.2, maxTokens: 3000,
    user: earlier?.length ? `${caseBlock(c)}\nEarlier steps (finished):\n${fence('citizen_text', earlier.map((s, i) => `${i + 1}. ${s.title} [${s.status}]`).join('\n'))}` : caseBlock(c),
    promptVersion: earlier?.length ? 'planner.replan.v1' : 'planner.v1',
  })
}

export async function runAdvisorBot(c: CaseContext, subtasks: PlannerResult['subtasks']) {
  const policy = await getActivePolicy(c.orgId, 'advisor')
  const kb = await knowledgeFor(c)
  const system = `You are the Advisor of Bharosa AI, an AI assistant that handles civic complaints in Telangana, India.
For each subtask give 1 to 5 short, practical steps the citizen can follow. Write in ${LANGUAGE_NAME[c.language]}, plain words. Also give "alt_steps": the same steps in ${LANGUAGE_NAME[OTHER[c.language]]}, in the same order.
Set uncertain = true when a step depends on a rule, office or fact you are not sure about, and say what to check instead of guessing.

${UNTRUSTED_NOTE}
${renderRules(policy)}
${kb.text}
${GROUNDING_RULES}
JSON shape: {"advice":[{"index":0,"steps":[""],"alt_steps":[""],"uncertain":false}]}`
  const user = `${caseBlock(c)}\nSubtasks:\n${fence('citizen_text', subtasks.map((s, i) => `${i}. ${s.title} (${s.who}) ${s.description}`).join('\n'))}`
  return llmJson({
    agent: 'advisor', promptVersion: 'advisor.v1', policyVersion: policy.version, orgId: c.orgId, ticketId: c.ticketId, inputRefs: { kb: kb.ids },
    language: c.language, system, user, schema: AdvisorSchema, temperature: 0.2, maxTokens: 4000,
  })
}

export const hasPlan = async (ticketId: string): Promise<boolean> =>
  !!(await dbQuery(
    `SELECT 1 FROM tasks t JOIN task_tickets tt ON tt.task_id = t.id WHERE tt.ticket_id = $1 AND t.created_by_agent = 'planner' LIMIT 1`,
    [ticketId],
  )).rowCount

/**
 * Write the plan. Subtasks are `in_progress` with no owner and no due date on purpose: `unassigned` and
 * overdue tasks raise support escalations in the sweeps, and the AI flow has no workers (the sweeps also skip planner tasks).
 */
export async function saveSubtasks(orgId: string, ticketId: string, plan: PlannerResult, advice: AdvisorResult | null, opts: { append?: boolean; lang?: 'en' | 'te' } = {}): Promise<string[]> {
  const ids: string[] = []
  // One transaction: a crash must never leave a half plan (hasPlan would then be true forever).
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    // Re-planning appends after the earlier steps, so the list keeps its order.
    const start = opts.append ? Number((await client.query<{ n: string }>(`SELECT COALESCE(max(t.sort_order) + 1, 0)::text AS n FROM tasks t JOIN task_tickets tt ON tt.task_id = t.id WHERE tt.ticket_id = $1 AND t.created_by_agent = 'planner'`, [ticketId])).rows[0].n) : 0
    for (const [i, s] of plan.subtasks.entries()) {
    const a = advice?.advice.find((x) => x.index === i)
    const steps = (a?.steps ?? []).map((x) => clean(x, 240))
    // Both languages, so the citizen's profile language picks the text (listSubtasks).
    const i18n = opts.lang && s.alt?.title
      ? { [opts.lang]: { title: clean(s.title, 300), steps }, [OTHER[opts.lang]]: { title: clean(s.alt.title, 300), steps: (a?.alt_steps ?? []).map((x) => clean(x, 240)) } }
      : undefined
    const res = await client.query<{ id: string }>(
      `INSERT INTO tasks (organization_id, title, description, task_type, status, sort_order, created_by_agent, solution_json)
       VALUES ($1,$2,$3,$4,'in_progress',$5,'planner',$6) RETURNING id`,
      [orgId, clean(s.title, 300), clean(s.description, 2000) || null, WHO_TO_TYPE[s.who], start + i,
        JSON.stringify({ who: s.who, steps, uncertain: a ? a.uncertain : true, i18n })],
    )
    await client.query(`INSERT INTO task_tickets (task_id, ticket_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [res.rows[0].id, ticketId])
    ids.push(res.rows[0].id)
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  await recordCaseEvent({
    orgId, ticketId, type: opts.append ? 'ai_replanned' : 'ai_plan_created', actorType: 'ai_agent', actorLabel: 'planner', visibility: 'internal',
    reason: `AI ${opts.append ? 're-plan' : 'plan'} with ${ids.length} subtask(s)`, data: { task_ids: ids },
  })
  return ids
}

const PLAN_INTRO = { en: 'Here is the plan for your case:', te: 'మీ కేసు కోసం ప్రణాళిక ఇది:' } as const
const NEXT_STEPS_INTRO = { en: 'Thank you for telling us. Here are the next steps:', te: 'తెలియజేసినందుకు ధన్యవాదాలు. తదుపరి దశలు ఇవి:' } as const
const UNSURE = { en: '(please double-check this one)', te: '(దయచేసి దీన్ని మళ్లీ సరిచూసుకోండి)' } as const

/** The thread message that shows the plan to the citizen, built in code from validated bot output. */
export function renderPlanMessage(lang: 'te' | 'en', plan: PlannerResult, advice: AdvisorResult | null, nextSteps = false): string {
  // Same cleaning as saveSubtasks, so the thread and the step list always agree.
  const lines = plan.subtasks.map((s, i) => {
    const a = advice?.advice.find((x) => x.index === i)
    const steps = (a?.steps ?? []).map((x) => `   - ${clean(x, 240)}`).join('\n')
    return `${i + 1}. ${clean(s.title, 300)}${a?.uncertain ? ` ${UNSURE[lang]}` : ''}${steps ? `\n${steps}` : ''}`
  })
  return [(nextSteps ? NEXT_STEPS_INTRO : PLAN_INTRO)[lang], ...lines].join('\n')
}

/** The plan message in both languages, or undefined when the model gave no other-language text for every step. */
export function renderPlanI18n(lang: 'te' | 'en', plan: PlannerResult, advice: AdvisorResult | null, nextSteps = false): Record<string, string> | undefined {
  if (!plan.subtasks.every((s) => s.alt?.title)) return undefined
  const other = OTHER[lang]
  const altPlan: PlannerResult = { subtasks: plan.subtasks.map((s) => ({ ...s, title: s.alt!.title, description: s.alt!.description })) }
  const altAdvice: AdvisorResult | null = advice && { advice: advice.advice.map((a) => ({ ...a, steps: a.alt_steps?.length ? a.alt_steps : a.steps })) }
  return { [lang]: renderPlanMessage(lang, plan, advice, nextSteps), [other]: renderPlanMessage(other, altPlan, altAdvice, nextSteps) }
}
