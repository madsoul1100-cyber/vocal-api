-- The plan message the AI posts to the citizen, in both languages: {"en": "...", "te": "..."}.
-- NULL for every other message and for older plans; readers fall back to body.
ALTER TABLE case_ai_messages ADD COLUMN IF NOT EXISTS body_i18n jsonb;
