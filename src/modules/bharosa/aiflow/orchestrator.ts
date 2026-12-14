import { dbQuery, getPool } from '@/lib/db.js'
import { updateTicketStage } from '@/services/ticketService.js'
import { resolveAndApplyTicketTerritory } from '@/services/territoryResolveService.js'
import { recordCaseEvent } from '../cases/events.js'
import { createEscalation, type EscalationTrigger } from '../cases/escalations.js'
import { getBharosaSettings } from '../settings.js'
import { budgetExceeded } from './budget.js'
import { sendSupportAlert } from './alerts.js'
import { runReviewerBot, runSafetyBot, type CaseContext } from './bots.js'
import { runTrackerBot } from './tracker.js'
import { applyStepUpdates, listSubtasks, resolutionPending } from './subtasks.js'
import { HANDOVER_SQL } from './locks.js'
import { hasPlan, renderPlanI18n, renderPlanMessage, runAdvisorBot, runPlannerBot, saveSubtasks } from './planning.js'

type Lang = 'te' | 'en'

const SUPPORT_NOTIFIED = {
  en: 'Customer support has been notified and will contact you. I am an AI assistant and cannot do more on this one.',
  te: 'కస్టమర్ సపోర్ట్ బృందానికి సమాచారం పంపబడింది, వారు మిమ్మల్ని సంప్రదిస్తారు. నేను AI సహాయకుడిని, దీనిపై నేను ఇంకేమీ చేయలేను.',
}
const EMERGENCY_LINE = {
  en: ' If anyone is in danger right now, call 112 immediately.',
  te: ' ఎవరికైనా ప్రమాదం ఉంటే వెంటనే 112 కు కాల్ చేయండి.',
}
const AI_TROUBLE = {
  en: 'I could not finish reviewing your complaint right now. Customer support has been notified and will contact you.',
  te: 'ప్రస్తుతం మీ ఫిర్యాదును సమీక్షించలేకపోయాను. కస్టమర్ సపోర్ట్ బృందానికి సమాచారం పంపబడింది, వారు మిమ్మల్ని సంప్రదిస్తారు.',
}

/** Max reviewer follow-up rounds before the case goes to a person. */
const MAX_REVIEW_ROUNDS = 3

export async function postFlowMessage(a: {
  orgId: string
  ticketId: string
  role: 'bot' | 'citizen' | 'system' | 'support'
  bot?: 'safety' | 'reviewer' | 'planner' | 'advisor' | 'tracker' | 'outreach' | null
  body: string
  language?: string | null
  attachments?: unknown[]
  aiRunId?: string | null
  /** The same text per language ({en, te}); readers pick by the citizen's language and fall back to body. */
  bodyI18n?: Record<string, string>
}): Promise<string> {
  const res = await dbQuery<{ id: string }>(
    `INSERT INTO case_ai_messages (organization_id, ticket_id, role, bot, body, language, attachments_json, ai_run_id, body_i18n)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [a.orgId, a.ticketId, a.role, a.bot ?? null, a.body, a.language ?? null, JSON.stringify(a.attachments ?? []), a.aiRunId ?? null, a.bodyI18n ? JSON.stringify(a.bodyI18n) : null],
  )
  return res.rows[0].id
}

interface TicketRow {
  id: string
  flow: string
  stage: string
  language: string | null
  title: string | null
  normalized_summary: string | null
  original_issue_text: string | null
  location_text: string | null
  category_name: string | null
  citizen_id: string | null
  territory_id: string | null
  latitude: number | null
  longitude: number | null
}

async function loadContext(orgId: string, ticketId: string): Promise<{ t: TicketRow; ctx: CaseContext } | null> {
  const res = await dbQuery<TicketRow>(
    `SELECT t.id, t.flow, t.stage, t.language, t.title, t.normalized_summary, t.original_issue_text, t.location_text,
            c.name AS category_name, t.citizen_id, t.territory_id, t.latitude, t.longitude
     FROM tickets t LEFT JOIN issue_categories c ON c.id = t.category_id
     WHERE t.id = $1 AND t.organization_id = $2`,
    [ticketId, orgId],
  )
  const t = res.rows[0]
  if (!t) return null
  const lang: Lang = t.language === 'en' ? 'en' : 'te'
  const [msgs, ev, dup] = await Promise.all([
    dbQuery<{ role: string; body: string }>(
      `SELECT role, body FROM (SELECT role, body, created_at FROM case_ai_messages WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 40) m ORDER BY created_at`, [ticketId]),
    dbQuery<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ticket_attachments WHERE ticket_id = $1`, [ticketId]),
    t.citizen_id
      ? dbQuery<{ ticket_number: string; title: string | null }>(
          // Same citizen, still open, similar text in the last 14 days.
          `SELECT ticket_number, title FROM tickets
           WHERE organization_id = $1 AND citizen_id = $2 AND id <> $3 AND stage <> 'closed'
             AND created_at > now() - interval '14 days'
             AND similarity(COALESCE(normalized_summary, original_issue_text, ''), $4) > 0.5
           ORDER BY created_at DESC LIMIT 1`,
          [orgId, t.citizen_id, ticketId, t.normalized_summary ?? t.original_issue_text ?? ''],
        )
      : Promise.resolve({ rows: [] as Array<{ ticket_number: string; title: string | null }> }),
  ])
  return {
    t,
    ctx: {
      orgId, ticketId, language: lang, title: t.title, summary: t.normalized_summary, issueText: t.original_issue_text,
      locationText: t.location_text, category: t.category_name, evidenceCount: Number(ev.rows[0]?.n ?? 0),
      thread: msgs.rows, possibleDuplicate: dup.rows[0] ?? null,
    },
  }
}

async function setStage(ticketId: string, stage: string, sub: string, reason: string) {
  const r = await updateTicketStage(ticketId, stage, sub, null, reason.slice(0, 500), true)
  if (!r.success) throw new Error(`Could not set ticket stage ${stage}/${sub}: ${r.error}`)
}

/** Close a case the AI will not act on. The citizen can still reopen it within the reopen window. */
export async function closeCase(ticketId: string, subStatus: string, outcome: string, reason: string) {
  await setStage(ticketId, 'closed', subStatus, reason)
  await dbQuery(`UPDATE tickets SET outcome = $2, closed_at = now(), updated_at = now() WHERE id = $1`, [ticketId, outcome])
}

/** Hand the case to customer support: escalation + a citizen message + (optionally) a status change. */
async function handToSupport(a: {
  orgId: string; ticketId: string; lang: Lang; trigger: EscalationTrigger; reason: string; message: string
  subStatus?: string; bot?: 'safety' | 'reviewer' | 'planner' | 'tracker'; aiRunId?: string | null
}) {
  const escalationId = await createEscalation({
    orgId: a.orgId, ticketId: a.ticketId, target: 'gro', trigger: a.trigger, reason: a.reason,
    createdByAgent: a.bot ?? 'ai_flow', dedupeKey: `aiflow:${a.trigger}:${a.ticketId}`,
  })
  if (escalationId) await sendSupportAlert(a.orgId, a.ticketId, escalationId, a.trigger, a.reason)
  await postFlowMessage({ orgId: a.orgId, ticketId: a.ticketId, role: 'system', body: a.message, language: a.lang, aiRunId: a.aiRunId })
  // Always leave the case in a support-owned state, never "waiting for the citizen".
  const sub = a.subStatus ?? 'support_required_from_specialist'
  const stage = sub === 'critical_immediate_attention' ? 'to_do' : sub === 'support_required_from_specialist' ? 'in_progress' : 'on_hold'
  await setStage(a.ticketId, stage, sub, `AI flow: ${a.reason}`)
}

const OFF_TOPIC = {
  en: 'I can only help with this complaint. Please tell me about your case, or about the steps above.',
  te: 'నేను ఈ ఫిర్యాదుకు సంబంధించిన విషయాల్లో మాత్రమే సహాయం చేయగలను. దయచేసి మీ కేసు గురించి లేదా పై దశల గురించి చెప్పండి.',
} as const

const ASK = {
  en: 'All the steps are marked done. Is your problem resolved?',
  te: 'అన్ని దశలు పూర్తయినట్లు గుర్తించబడ్డాయి. మీ సమస్య పరిష్కారమైందా?',
} as const

/** Ask "is your problem resolved?" and note it, so the app shows the Yes / Not yet card. */
export async function askResolution(orgId: string, ticketId: string, lang: Lang) {
  await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'tracker', body: ASK[lang], language: lang })
  await recordCaseEvent({ orgId, ticketId, type: 'ai_resolution_asked', actorType: 'ai_agent', actorLabel: 'tracker', visibility: 'internal', reason: 'All subtasks finished', data: {} })
}

/** The citizen said "not resolved" a second time: a person takes over. */
export async function handOverRoundsExhausted(orgId: string, ticketId: string, lang: Lang) {
  await handToSupport({ orgId, ticketId, lang, trigger: 'ai_rounds_exhausted', reason: 'Citizen still says the problem is not resolved after two rounds', message: SUPPORT_NOTIFIED[lang], bot: 'tracker' })
  // Next time this case comes back to the AI, the citizen gets two fresh rounds.
  await recordCaseEvent({ orgId, ticketId, type: 'ai_rounds_reset', actorType: 'ai_agent', actorLabel: 'tracker', visibility: 'internal', reason: 'Hand-over after two declined rounds', data: {} })
}

/** Planner then Advisor. A failed Planner hands the case to support; a failed Advisor only leaves the steps marked "double-check". */
async function planCase(orgId: string, ticketId: string, lang: Lang, ctx: CaseContext): Promise<void> {
  const plan = await retry(() => runPlannerBot(ctx))
  if (!plan.ok) {
    await handToSupport({ orgId, ticketId, lang, trigger: 'ai_failure', reason: `Planner bot failed: ${plan.error}`.slice(0, 500), message: AI_TROUBLE[lang], bot: 'planner' })
    return
  }
  const advice = await retry(() => runAdvisorBot(ctx, plan.data.subtasks))
  const adv = advice.ok ? advice.data : null
  await saveSubtasks(orgId, ticketId, plan.data, adv, { lang })
  await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'planner', body: renderPlanMessage(lang, plan.data, adv), bodyI18n: renderPlanI18n(lang, plan.data, adv), language: lang, aiRunId: plan.runId })
}

/**
 * After a "Not yet" with every earlier step finished: the Planner writes the steps still needed and they are added
 * to the list. Once per "Not yet". Returns false (and changes nothing) when it is not needed or the Planner fails,
 * so the caller falls back to the plain reply + "is it resolved?" question.
 */
async function replanAfterDecline(orgId: string, ticketId: string, lang: Lang, ctx: CaseContext): Promise<boolean> {
  const ev = await dbQuery<{ declined: string | null; replanned: string | null }>(
    `SELECT max(created_at) FILTER (WHERE event_type = 'ai_resolution_declined') AS declined,
            max(created_at) FILTER (WHERE event_type = 'ai_replanned') AS replanned FROM case_events WHERE ticket_id = $1`, [ticketId])
  const { declined, replanned } = ev.rows[0] ?? {}
  if (!declined || (replanned && new Date(replanned) >= new Date(declined))) return false
  // Still waiting for the citizen's answer to "is it resolved?": plan only after they say "Not yet".
  if (await resolutionPending(ticketId)) return false
  const earlier = await listSubtasks(ticketId)
  if (!earlier.length || earlier.some((s) => s.status === 'open')) return false
  const plan = await retry(() => runPlannerBot(ctx, earlier))
  if (!plan.ok) return false
  const advice = await retry(() => runAdvisorBot(ctx, plan.data.subtasks))
  const adv = advice.ok ? advice.data : null
  await saveSubtasks(orgId, ticketId, plan.data, adv, { append: true, lang })
  await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'planner', body: renderPlanMessage(lang, plan.data, adv, true), bodyI18n: renderPlanI18n(lang, plan.data, adv, true), language: lang, aiRunId: plan.runId })
  return true
}

/** One locked review pass for an AI-flow ticket. Safe to call again for the same ticket. */
export async function runCaseReview(orgId: string, ticketId: string): Promise<Record<string, unknown>> {
  const client = await getPool().connect()
  let unlockError: Error | undefined
  try {
    const lock = await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [`aiflow:${ticketId}`])
    // Another review is running: fail so the queue retries later, otherwise a reply that arrived
    // mid-review would be marked done and never looked at.
    if (!lock.rows[0]?.ok) throw new Error('A review of this case is already running; retry later')
    try {
      return await reviewLocked(orgId, ticketId)
    } finally {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [`aiflow:${ticketId}`])
      } catch (err) {
        unlockError = err instanceof Error ? err : new Error(String(err))
      }
    }
  } finally {
    // Destroying the connection also drops a lock that could not be released.
    client.release(unlockError)
  }
}

async function reviewLocked(orgId: string, ticketId: string): Promise<Record<string, unknown>> {
  const loaded = await loadContext(orgId, ticketId)
  if (!loaded) return { skipped: 'ticket_not_found' }
  const { t, ctx } = loaded
  if (t.flow !== 'ai') return { skipped: 'not_ai_flow' }
  if (t.stage === 'closed') return { skipped: 'closed' }
  const lang = ctx.language
  const { flow } = await getBharosaSettings(orgId)

  // Idempotent: review only when there is something new. The first review has no messages yet; later ones
  // need a citizen message after the last bot/system message (covers job retries and back-to-back messages).
  const last = ctx.thread[ctx.thread.length - 1]
  if (last && last.role !== 'citizen') return { skipped: 'nothing_new' }
  // A case already handed to support stays with support.
  const open = await dbQuery(
    `SELECT 1 FROM escalations WHERE ticket_id = $1 AND ${HANDOVER_SQL} AND status IN ('open','acknowledged') LIMIT 1`,
    [ticketId],
  )
  if (open.rowCount) return { skipped: 'with_support' }

  // Area (territory) is kept for dashboards and maps; no worker is assigned in the AI flow.
  if (!t.territory_id) {
    try {
      await resolveAndApplyTicketTerritory({
        ticketId, organizationId: orgId, locationText: t.location_text, issueText: t.original_issue_text,
        latitude: t.latitude, longitude: t.longitude,
      })
    } catch (err) {
      console.error('[aiflow] territory resolve failed', err instanceof Error ? err.message : err)
    }
  }

  if (await budgetExceeded(orgId, flow.dailyBudgetUsd)) {
    await handToSupport({ orgId, ticketId, lang, trigger: 'ai_budget_cap', reason: 'Daily AI budget reached', message: AI_TROUBLE[lang] })
    return { handed_to_support: 'budget_cap' }
  }

  // Two tries per bot; two failures hand the case to a person (never leave the citizen waiting in silence).
  const safety = await retry(() => runSafetyBot(ctx))
  if (!safety.ok) {
    await handToSupport({ orgId, ticketId, lang, trigger: 'ai_failure', reason: `Safety bot failed: ${safety.error}`.slice(0, 500), message: AI_TROUBLE[lang], bot: 'safety' })
    return { handed_to_support: 'safety_failed' }
  }
  if (safety.data.verdict === 'needs_human') {
    const emergency = safety.data.category === 'emergency' || safety.data.category === 'violence'
    await handToSupport({
      orgId, ticketId, lang, trigger: 'ai_needs_human', reason: `${safety.data.category}: ${safety.data.reason}`.slice(0, 500),
      message: SUPPORT_NOTIFIED[lang] + (emergency ? EMERGENCY_LINE[lang] : ''),
      subStatus: emergency ? 'critical_immediate_attention' : 'unsafe_to_intervene', bot: 'safety', aiRunId: safety.runId,
    })
    return { handed_to_support: safety.data.category }
  }

  // Once a plan exists the citizen is talking to the Tracker (case facts only), not being reviewed again.
  if (await hasPlan(ticketId)) {
    const tracked = await retry(() => runTrackerBot(ctx))
    if (!tracked.ok) {
      await handToSupport({ orgId, ticketId, lang, trigger: 'ai_failure', reason: `Tracker bot failed: ${tracked.error}`.slice(0, 500), message: AI_TROUBLE[lang], bot: 'tracker' })
      return { handed_to_support: 'tracker_failed' }
    }
    if (tracked.data.needs_human) {
      await handToSupport({ orgId, ticketId, lang, trigger: 'ai_needs_human', reason: (tracked.data.reason || 'Tracker: needs a person').slice(0, 500), message: SUPPORT_NOTIFIED[lang], bot: 'tracker', aiRunId: tracked.runId })
      return { handed_to_support: 'tracker_needs_human' }
    }
    // Off-topic or gibberish: a fixed redirect, never the model's own answer, and no step changes.
    if (tracked.data.off_topic) {
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'tracker', body: OFF_TOPIC[lang], language: lang, aiRunId: tracked.runId })
      return { decision: 'tracker_off_topic' }
    }
    const changed = await applyStepUpdates(ticketId, tracked.data.step_updates)
    await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'tracker', body: tracked.data.reply, language: lang, aiRunId: tracked.runId })
    // After a "Not yet": new steps for what is still wrong; failing that, ask again (the steps may all still be ticked).
    if (await replanAfterDecline(orgId, ticketId, lang, ctx)) return { decision: 'tracker_reply', replanned: true }
    const subs = await listSubtasks(ticketId)
    const ev = await dbQuery<{ declined: string | null; asked: string | null }>(
      `SELECT max(created_at) FILTER (WHERE event_type = 'ai_resolution_declined') AS declined,
              max(created_at) FILTER (WHERE event_type = 'ai_resolution_asked') AS asked FROM case_events WHERE ticket_id = $1`, [ticketId])
    const { declined, asked } = ev.rows[0] ?? {}
    // The citizen's own words finished the last open step: ask if it is resolved.
    if (changed && subs.length && subs.every((s) => s.status !== 'open') && !(await resolutionPending(ticketId))) { await askResolution(orgId, ticketId, lang); return { decision: 'tracker_reply', steps_changed: changed } }
    if (subs.length && subs.every((s) => s.status !== 'open') && declined && (!asked || new Date(declined) > new Date(asked))) await askResolution(orgId, ticketId, lang)
    return { decision: 'tracker_reply' }
  }

  const review = await retry(() => runReviewerBot(ctx))
  if (!review.ok) {
    await handToSupport({ orgId, ticketId, lang, trigger: 'ai_failure', reason: `Reviewer bot failed: ${review.error}`.slice(0, 500), message: AI_TROUBLE[lang], bot: 'reviewer' })
    return { handed_to_support: 'reviewer_failed' }
  }
  const r = review.data
  // An unrelated reply to our questions: fixed redirect, no decision and no state change (never close the case over it).
  if (r.off_topic && ctx.thread.some((m) => m.role === 'citizen')) {
    await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body: OFF_TOPIC[lang], language: lang, aiRunId: review.runId })
    return { decision: 'reviewer_off_topic' }
  }
  const reply = r.reply[lang] || r.reply.en
  const questions = r.questions.map((q) => (lang === 'en' ? q.question_en : q.question_te))
  const body = [reply, ...questions.filter((q) => !reply.includes(q)).map((q) => `- ${q}`)].join('\n')

  await recordCaseEvent({
    orgId, ticketId, type: 'ai_review', actorType: 'ai_agent', actorLabel: 'reviewer', visibility: 'internal',
    reason: r.reason, data: { decision: r.decision, confidence: r.confidence, ai_run_id: review.runId },
  })

  switch (r.decision) {
    case 'accept':
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body, language: lang, aiRunId: review.runId })
      await setStage(ticketId, 'in_progress', 'citizen_contacted', 'AI reviewer accepted the complaint')
      if (!(await hasPlan(ticketId))) await planCase(orgId, ticketId, lang, ctx)
      break
    case 'out_of_scope':
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body, language: lang, aiRunId: review.runId })
      await closeCase(ticketId, 'closed_with_advice_only', 'closed_with_advice', 'AI reviewer: not a civic issue')
      break
    case 'duplicate':
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body, language: lang, aiRunId: review.runId })
      await closeCase(ticketId, 'duplicate_merged_manually', 'duplicate_merged', 'AI reviewer: duplicate of an open complaint')
      break
    case 'likely_fake':
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body, language: lang, aiRunId: review.runId })
      await handToSupport({ orgId, ticketId, lang, trigger: 'ai_likely_fake', reason: r.reason || 'Likely fake or abusive', message: SUPPORT_NOTIFIED[lang], subStatus: 'suspected_fake_spam_review', bot: 'reviewer', aiRunId: review.runId })
      return { decision: r.decision, handed_to_support: 'likely_fake' }
    case 'need_info': {
      const rounds = Number((await dbQuery<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM case_ai_messages WHERE ticket_id = $1 AND bot = 'reviewer'`, [ticketId])).rows[0]?.n ?? 0)
      if (rounds >= MAX_REVIEW_ROUNDS) {
        await handToSupport({ orgId, ticketId, lang, trigger: 'ai_rounds_exhausted', reason: 'Reviewer still needs information after the maximum rounds', message: SUPPORT_NOTIFIED[lang], bot: 'reviewer', aiRunId: review.runId })
        return { decision: r.decision, handed_to_support: 'rounds_exhausted' }
      }
      await postFlowMessage({ orgId, ticketId, role: 'bot', bot: 'reviewer', body, language: lang, aiRunId: review.runId })
      await setStage(ticketId, 'on_hold', r.needs_evidence ? 'awaiting_documents_evidence' : 'awaiting_citizen_response', 'AI reviewer asked the citizen for more details')
      break
    }
  }
  return { decision: r.decision, confidence: r.confidence }
}

async function retry<T extends { ok: boolean }>(fn: () => Promise<T>): Promise<T> {
  const first = await fn()
  return first.ok ? first : fn()
}
