-- AI-only flow: the Advisor's steps for a subtask live next to the task the Planner created.
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS solution_json jsonb;
