-- Allow the Outreach bot in ai_runs (it already exists in case_ai_messages / ai_policies from 025).
ALTER TABLE ai_runs DROP CONSTRAINT IF EXISTS ai_runs_agent_check;
ALTER TABLE ai_runs ADD CONSTRAINT ai_runs_agent_check CHECK (agent IN (
  'structuring','verification_call','resolution','content','follow_up',
  'escalation','translation','response_summary','routing','guide',
  'safety','reviewer','planner','advisor','tracker','outreach'
));
