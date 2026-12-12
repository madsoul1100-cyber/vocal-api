import { dbQuery } from '@/lib/db.js'
import type { AgentName } from '../ai/llm.js'

export type FlowBot = Extract<AgentName, 'safety' | 'reviewer' | 'planner' | 'advisor' | 'tracker'>

export interface BotPolicy {
  /** 0 = built-in defaults (no row in ai_policies). */
  version: number
  rules: { acceptance?: string[]; never?: string[]; tone?: string }
}

const DEFAULTS: Record<FlowBot, BotPolicy['rules']> = {
  safety: {
    acceptance: [
      'Flag anything where a person is in immediate danger, is being threatened or attacked, or asks for a person. A repair that needs a crew on site is NOT a reason to flag.',
    ],
    never: ['Never give medical, legal or police instructions beyond telling the citizen to call the national emergency number 112.'],
  },
  reviewer: {
    acceptance: [
      'A complaint is complete when it says WHAT the problem is and WHERE it is (area, street or landmark).',
      'Ask only for facts that are missing; never ask for the same fact twice.',
    ],
    never: [
      'Never promise a fix date, a named official, or any action by staff.',
      'Never say a worker, officer or support person will visit or call at a set time.',
    ],
    tone: 'Polite, short, plain words. Reply in the citizen language.',
  },
  planner: {
    acceptance: [
      'Each subtask is one concrete action that the citizen or a kind of government department can do.',
      'Use as few subtasks as the problem needs (1 to 6).',
    ],
    never: [
      'Never invent officer names, phone numbers, laws, scheme names, fees or deadlines.',
      'Never promise that a department will act or by when.',
    ],
  },
  advisor: {
    acceptance: ['Steps are things the citizen can do or ask for: collect proof, tell the right department, follow up.'],
    never: [
      'Never give legal advice or guarantee a result.',
      'Never invent contacts, laws or office names; say what to check instead.',
    ],
  },
  tracker: {
    acceptance: ['Answer only from the case facts given; say plainly when something is not known yet.'],
    never: [
      'Never promise a fix date, a named official, or that someone will visit or call.',
      'Never claim a step is done unless the case facts say so.',
    ],
    tone: 'Polite, short, plain words.',
  },
}

export const FLOW_BOTS = ['safety', 'reviewer', 'planner', 'advisor', 'tracker'] as const
export const defaultRules = (bot: FlowBot): BotPolicy['rules'] => DEFAULTS[bot]

/** Active rules for a bot (latest active `ai_policies` row, else the built-in defaults). */
export async function getActivePolicy(orgId: string, bot: FlowBot): Promise<BotPolicy> {
  const res = await dbQuery<{ version: number; rules_json: BotPolicy['rules'] }>(
    `SELECT version, rules_json FROM ai_policies WHERE organization_id = $1 AND bot = $2 AND active LIMIT 1`,
    [orgId, bot],
  )
  const row = res.rows[0]
  return row ? { version: row.version, rules: row.rules_json ?? {} } : { version: 0, rules: DEFAULTS[bot] }
}

export function renderRules(p: BotPolicy): string {
  const lines: string[] = []
  for (const a of p.rules.acceptance ?? []) lines.push(`- Rule: ${a}`)
  for (const n of p.rules.never ?? []) lines.push(`- Forbidden: ${n}`)
  if (p.rules.tone) lines.push(`- Tone: ${p.rules.tone}`)
  return lines.join('\n')
}
