-- AI-only complaint flow (see the app repo's docs/ai-only-flow-design.md).
-- Each ticket remembers the flow it was filed under; old tickets stay 'human'.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS flow text NOT NULL DEFAULT 'human';
ALTER TABLE tickets DROP CONSTRAINT IF EXISTS tickets_flow_check;
ALTER TABLE tickets ADD CONSTRAINT tickets_flow_check CHECK (flow IN ('human', 'ai'));
CREATE INDEX IF NOT EXISTS tickets_flow_idx ON tickets(organization_id, flow);

-- Bot <-> citizen thread, tied to a ticket.
CREATE TABLE IF NOT EXISTS case_ai_messages (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  ticket_id       uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('bot', 'citizen', 'system', 'support')),
  bot             text CHECK (bot IN ('safety', 'reviewer', 'planner', 'advisor', 'tracker', 'outreach')),
  body            text NOT NULL,
  language        text,
  attachments_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_run_id       uuid REFERENCES ai_runs(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS case_ai_messages_ticket_idx ON case_ai_messages(ticket_id, created_at);
CREATE INDEX IF NOT EXISTS case_ai_messages_org_day_idx ON case_ai_messages(organization_id, created_at);

-- Versioned bot rules (acceptance criteria, tone, banned claims). Injected into prompts.
CREATE TABLE IF NOT EXISTS ai_policies (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  bot             text NOT NULL CHECK (bot IN ('safety', 'reviewer', 'planner', 'advisor', 'tracker', 'outreach')),
  version         int  NOT NULL,
  rules_json      jsonb NOT NULL DEFAULT '{}'::jsonb,
  active          boolean NOT NULL DEFAULT false,
  created_by      uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, bot, version)
);
-- At most one active version per bot per organisation.
CREATE UNIQUE INDEX IF NOT EXISTS ai_policies_one_active_idx
  ON ai_policies(organization_id, bot) WHERE active;

-- AI run log: new bots + token/cost columns (cost was not logged before).
ALTER TABLE ai_runs DROP CONSTRAINT IF EXISTS ai_runs_agent_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_agent_check CHECK (agent IN (
  'structuring','verification_call','resolution','content','follow_up',
  'escalation','translation','response_summary','routing','guide',
  'safety','reviewer','planner','advisor','tracker'
));
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS policy_version int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS prompt_tokens int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS completion_tokens int;
ALTER TABLE ai_runs ADD COLUMN IF NOT EXISTS cost_usd numeric(12, 6);
CREATE INDEX IF NOT EXISTS ai_runs_org_day_idx ON ai_runs(organization_id, created_at);

-- Escalations raised by the AI flow go to the GRO / customer support.
ALTER TABLE escalations DROP CONSTRAINT IF EXISTS escalations_trigger_type_check;
ALTER TABLE escalations ADD CONSTRAINT escalations_trigger_type_check CHECK (trigger_type IN (
  'sla_breach','no_reply','bounce','ai_uncertain','citizen_reopen','manual','task_overdue',
  'ai_needs_human','ai_failure','ai_budget_cap','ai_likely_fake','ai_rounds_exhausted'
));
