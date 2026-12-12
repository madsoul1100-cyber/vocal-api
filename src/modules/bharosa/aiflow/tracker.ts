import { z } from 'zod'
import { GROUNDING_RULES, llmJson } from '../ai/llm.js'
import { clean, fence, UNTRUSTED_NOTE, type CaseContext } from './bots.js'
import { getActivePolicy, renderRules } from './policies.js'
import { listSubtasks, progressOf } from './subtasks.js'

export const TrackerSchema = z.object({
  reply: z.string().min(1).max(1200),
  needs_human: z.boolean().default(false),
  reason: z.string().max(500).default(''),
})

/** Answers the citizen once a plan exists, from case facts only. Anything a bot must not decide goes to a person. */
export async function runTrackerBot(c: CaseContext) {
  const policy = await getActivePolicy(c.orgId, 'tracker')
  const subtasks = await listSubtasks(c.ticketId)
  const p = progressOf(subtasks)
  const system = `You are the Tracker of Bharosa AI, an AI assistant that handles civic complaints in Telangana, India. You are an AI, never claim to be a person.
Answer the citizen's latest message using ONLY the case facts below. Reply in ${c.language === 'te' ? 'Telugu (Telugu script)' : 'English'}, short and plain.
Set needs_human = true if they report an emergency or a new serious problem, ask for something only a person can do, are angry or distressed,
or ask for a decision you cannot make. If you do not know, say so and do not guess.

${UNTRUSTED_NOTE}
${renderRules(policy)}

${GROUNDING_RULES}
JSON shape: {"reply":"","needs_human":false,"reason":""}`
  const facts = [
    `Progress: ${p.done} of ${p.total} steps finished (${p.percent}%)`,
    ...subtasks.map((s, i) => `${i + 1}. [${s.status}] ${clean(s.title, 200)}`),
  ].join('\n')
  const thread = c.thread.slice(-12).map((m) => (m.role === 'citizen' ? fence('citizen_text', m.body) : `[${m.role}] ${clean(m.body, 600)}`)).join('\n')
  const user = `${fence('citizen_text', `Title: ${c.title ?? '(none)'}\nSummary: ${c.summary ?? '(none)'}`)}\nCase facts:\n${facts}\nConversation:\n${thread}`
  return llmJson({
    agent: 'tracker', promptVersion: 'tracker.v1', policyVersion: policy.version, orgId: c.orgId, ticketId: c.ticketId,
    language: c.language, system, user, schema: TrackerSchema, temperature: 0.2, maxTokens: 1500,
  })
}
