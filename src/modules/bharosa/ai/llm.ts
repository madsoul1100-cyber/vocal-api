import type { z } from 'zod'
import { dbQuery } from '@/lib/db.js'

const OPENROUTER_BASE_URL = process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1'

export type AgentName =
  | 'structuring'
  | 'verification_call'
  | 'resolution'
  | 'content'
  | 'follow_up'
  | 'escalation'
  | 'translation'
  | 'response_summary'
  | 'routing'
  | 'guide'
  | 'safety'
  | 'reviewer'
  | 'planner'
  | 'advisor'
  | 'tracker'
  | 'outreach'

/** Bots of the AI-only flow: their runs also record tokens + cost. */
const FLOW_AGENTS: ReadonlySet<AgentName> = new Set(['safety', 'reviewer', 'planner', 'advisor', 'tracker', 'outreach'])

export function llmConfigured(): boolean {
  return !!process.env.OPENROUTER_API_KEY?.trim()
}

function modelFor(agent: AgentName): string {
  const specific = process.env[`BHAROSA_MODEL_${agent.toUpperCase()}`]?.trim()
  return specific || process.env.BHAROSA_MODEL?.trim() || process.env.OPENROUTER_MODEL?.trim() || 'google/gemini-3.8-flash'
}

export interface AiRunContext {
  orgId: string | null
  ticketId?: string | null
  submissionId?: string | null
  language?: string | null
  inputRefs?: Record<string, unknown>
}

export interface LlmJsonArgs<S extends z.ZodTypeAny> extends AiRunContext {
  agent: AgentName
  promptVersion: string
  /** Version of the active `ai_policies` rules injected into the prompt (for the audit trail). */
  policyVersion?: number | null
  system: string
  user: string
  schema: S
  temperature?: number
  maxTokens?: number
  timeoutMs?: number
}

export type LlmJsonResult<T> =
  | { ok: true; data: T; runId: string | null; model: string }
  | { ok: false; error: string; runId: string | null; model: string }

interface RunUsage {
  promptTokens: number | null
  completionTokens: number | null
  costUsd: number | null
}

/**
 * Cost of a run in USD. Uses the provider's own figure when it returns one; otherwise a conservative
 * estimate from token counts (override per 1M tokens with BHAROSA_COST_IN_PER_M / BHAROSA_COST_OUT_PER_M).
 */
export function estimateCostUsd(promptTokens: number | null, completionTokens: number | null): number | null {
  if (promptTokens == null && completionTokens == null) return null
  const inRate = Number(process.env.BHAROSA_COST_IN_PER_M ?? 0.5)
  const outRate = Number(process.env.BHAROSA_COST_OUT_PER_M ?? 3)
  return ((promptTokens ?? 0) * inRate + (completionTokens ?? 0) * outRate) / 1_000_000
}

function parseUsage(data: unknown): RunUsage {
  const u = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown } } | null)?.usage
  const p = typeof u?.prompt_tokens === 'number' ? u.prompt_tokens : null
  const c = typeof u?.completion_tokens === 'number' ? u.completion_tokens : null
  const cost = typeof u?.cost === 'number' ? u.cost : estimateCostUsd(p, c)
  return { promptTokens: p, completionTokens: c, costUsd: cost }
}

async function recordRun(args: {
  ctx: AiRunContext
  policyVersion?: number | null
  usage?: RunUsage
  agent: AgentName
  model: string
  promptVersion: string
  status: 'succeeded' | 'failed' | 'fallback' | 'invalid_output'
  output?: unknown
  confidence?: number | null
  latencyMs: number
  error?: string | null
}): Promise<string | null> {
  try {
    const res = await dbQuery<{ id: string }>(
      `INSERT INTO ai_runs (organization_id, ticket_id, submission_id, agent, model, prompt_version, language,
                            input_refs_json, output_json, status, confidence, latency_ms, error,
                            policy_version, prompt_tokens, completion_tokens, cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
      [
        args.ctx.orgId,
        args.ctx.ticketId ?? null,
        args.ctx.submissionId ?? null,
        args.agent,
        args.model,
        args.promptVersion,
        args.ctx.language ?? null,
        args.ctx.inputRefs ? JSON.stringify(args.ctx.inputRefs) : null,
        args.output === undefined ? null : JSON.stringify(args.output),
        args.status,
        args.confidence ?? null,
        args.latencyMs,
        args.error ?? null,
        args.policyVersion ?? null,
        args.usage?.promptTokens ?? null,
        args.usage?.completionTokens ?? null,
        args.usage?.costUsd ?? null,
      ],
    )
    return res.rows[0]?.id ?? null
  } catch (err) {
    console.error('[bharosa:ai] failed to record ai_run', err instanceof Error ? err.message : err)
    return null
  }
}

/** Records a deterministic (non-LLM) fallback so the trace stays complete. */
export async function recordFallbackRun(
  ctx: AiRunContext,
  agent: AgentName,
  promptVersion: string,
  output: unknown,
  error: string,
): Promise<string | null> {
  return recordRun({ ctx, agent, model: 'fallback-template', promptVersion, status: 'fallback', output, latencyMs: 0, error })
}

function extractJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '')
  try {
    return JSON.parse(trimmed)
  } catch {
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1))
    throw new Error(`Model did not return JSON (starts: ${trimmed.slice(0, 120).replace(/\s+/g, ' ')})`)
  }
}

/**
 * Structured LLM call. Output is validated against `schema`; invalid output
 * fails safely (ok:false) so callers route the work to a human queue.
 */
export async function llmJson<S extends z.ZodTypeAny>(args: LlmJsonArgs<S>): Promise<LlmJsonResult<z.infer<S>>> {
  const model = modelFor(args.agent)
  const started = Date.now()
  const apiKey = process.env.OPENROUTER_API_KEY?.trim()

  if (!apiKey) {
    return { ok: false, error: 'OPENROUTER_API_KEY not configured', runId: null, model }
  }

  let raw: unknown
  let usage: RunUsage | undefined
  try {
    const payload: Record<string, unknown> = {
      model,
      messages: [
        { role: 'system', content: `${args.system}\n\nRespond with a single JSON object only. No prose, no code fences.` },
        { role: 'user', content: args.user },
      ],
      temperature: args.temperature ?? 0.2,
      max_tokens: args.maxTokens ?? 1500,
      response_format: { type: 'json_object' },
    }
    // Guide classification and the flow bots use small token limits and structured JSON: hidden thinking tokens would eat
    // the budget and cut the JSON off (seen on gemini-3.8-flash: the Safety bot failed its first attempt about half the time).
    if (args.agent === 'guide' || FLOW_AGENTS.has(args.agent)) payload.reasoning = { enabled: false }
    // AI-only flow bots: ask the provider to report cost so the daily budget cap is accurate.
    if (FLOW_AGENTS.has(args.agent)) payload.usage = { include: true }
    const post = (body: Record<string, unknown>) =>
      fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Title': `Bharosa ${args.agent}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(args.timeoutMs ?? 30_000),
      })
    let res = await post(payload)
    if (res.status === 400 && 'reasoning' in payload) {
      const { reasoning: _reasoning, ...plain } = payload
      res = await post(plain)
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 300)}`)
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    usage = parseUsage(data)
    const content = data.choices?.[0]?.message?.content ?? ''
    if (!content.trim()) throw new Error('Empty AI response')
    raw = extractJson(content)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    const runId = await recordRun({
      ctx: args, agent: args.agent, model, promptVersion: args.promptVersion,
      policyVersion: args.policyVersion, usage,
      status: 'failed', latencyMs: Date.now() - started, error,
    })
    return { ok: false, error, runId, model }
  }

  const parsed = args.schema.safeParse(raw)
  if (!parsed.success) {
    const error = `Schema validation failed: ${parsed.error.message.slice(0, 500)}`
    const runId = await recordRun({
      ctx: args, agent: args.agent, model, promptVersion: args.promptVersion,
      policyVersion: args.policyVersion, usage,
      status: 'invalid_output', output: raw, latencyMs: Date.now() - started, error,
    })
    return { ok: false, error, runId, model }
  }

  const confidence =
    raw && typeof raw === 'object' && typeof (raw as { confidence?: unknown }).confidence === 'number'
      ? ((raw as { confidence: number }).confidence)
      : null
  const runId = await recordRun({
    ctx: args, agent: args.agent, model, promptVersion: args.promptVersion,
    policyVersion: args.policyVersion, usage,
    status: 'succeeded', output: parsed.data, confidence, latencyMs: Date.now() - started,
  })
  return { ok: true, data: parsed.data, runId, model }
}

/** Spoken reply, same shape as the voice agent: plain sentences, no JSON. */
export async function llmText(args: {
  agent: AgentName
  promptVersion: string
  orgId: string | null
  language?: string | null
  system: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
  temperature?: number
  maxTokens?: number
  /** Live web grounding via OpenRouter (prices, ratings, local listings). */
  enableWebSearch?: boolean
}): Promise<{ ok: true; text: string; truncated: boolean } | { ok: false; error: string }> {
  const model = modelFor(args.agent)
  const started = Date.now()
  const apiKey = process.env.OPENROUTER_API_KEY?.trim()
  if (!apiKey) return { ok: false, error: 'OPENROUTER_API_KEY not configured' }

  const messages = args.messages.filter((m) => m.content.trim()).slice(-12)
  if (!messages.length || messages[messages.length - 1]?.role !== 'user') {
    messages.push({ role: 'user', content: 'Help me with this.' })
  }

  const body: Record<string, unknown> = {
    model,
    messages: [{ role: 'system', content: args.system }, ...messages],
    temperature: args.temperature ?? 0.35,
    max_tokens: args.maxTokens ?? 180,
    // Thinking tokens share the max_tokens budget on Gemini 2.5 / similar models, which is
    // what cut replies off mid-word. Short civic answers do not need hidden reasoning.
    reasoning: { enabled: false },
  }
  if (args.enableWebSearch) {
    // Prefer server tool; also keep web plugin for providers that still use it
    body.tools = [{ type: 'openrouter:web_search' }]
    body.plugins = [{ id: 'web', max_results: 8 }]
  }

  type ChatResponse = { choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }> }

  async function call(payload: Record<string, unknown>): Promise<Response> {
    return fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Title': `Bharosa ${args.agent}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(args.enableWebSearch ? 45_000 : 25_000),
    })
  }

  try {
    let res = await call(body)
    if (res.status === 400 && 'reasoning' in body) {
      // A provider that rejects the reasoning switch: retry once without it.
      const { reasoning: _reasoning, ...plain } = body
      res = await call(plain)
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`OpenRouter ${res.status}: ${body.slice(0, 300)}`)
    }
    const data = (await res.json()) as ChatResponse
    const choice = data.choices?.[0]
    const text = (choice?.message?.content ?? '').trim()
    if (!text) throw new Error('Empty AI response')
    const truncated = choice?.finish_reason === 'length'
    if (truncated) {
      console.warn(`[bharosa:ai] ${args.agent}/${args.promptVersion} hit max_tokens (${args.maxTokens ?? 180}); reply was cut`)
    }
    await recordRun({
      ctx: args,
      agent: args.agent,
      model,
      promptVersion: args.promptVersion,
      status: 'succeeded',
      output: { reply: text, truncated },
      latencyMs: Date.now() - started,
    })
    return { ok: true, text, truncated }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    await recordRun({
      ctx: args,
      agent: args.agent,
      model,
      promptVersion: args.promptVersion,
      status: 'failed',
      latencyMs: Date.now() - started,
      error,
    })
    return { ok: false, error }
  }
}

export async function reviewAiRun(args: {
  runId: string
  orgId: string
  reviewerId: string
  decision: 'accepted' | 'edited' | 'rejected'
  notes?: string | null
}): Promise<boolean> {
  const res = await dbQuery(
    `UPDATE ai_runs SET review_decision = $3, reviewed_by = $4, reviewed_at = now(), review_notes = $5
     WHERE id = $1 AND organization_id = $2`,
    [args.runId, args.orgId, args.decision, args.reviewerId, args.notes ?? null],
  )
  return (res.rowCount ?? 0) > 0
}

/** Shared guardrails appended to every prompt that writes or summarizes case content. */
export const GROUNDING_RULES = `Grounding rules (non-negotiable):
- Use only facts present in the provided material. Never invent names, dates, numbers, quotes, commitments or recipients.
- If a fact is missing, list it as a question instead of guessing.
- Never promise an outcome or commit the organization or any authority to an action.
- Do not include the citizen's phone number, email or exact home address unless explicitly provided for that purpose.
- Keep proper nouns, place names, dates and official titles exactly as given, in every language.`
