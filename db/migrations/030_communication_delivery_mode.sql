-- Who sends an approved message: the platform (SES, as before) or the citizen themselves (copy / mailto / share link).
ALTER TABLE communications ADD COLUMN IF NOT EXISTS delivery_mode text NOT NULL DEFAULT 'platform'
  CHECK (delivery_mode IN ('platform','self'));
