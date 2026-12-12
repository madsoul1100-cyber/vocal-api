-- AI-only flow: citizen consent to the AI assistant, and alert tracking for support escalations.
ALTER TABLE citizen_consents DROP CONSTRAINT IF EXISTS citizen_consents_consent_type_check;
ALTER TABLE citizen_consents ADD CONSTRAINT citizen_consents_consent_type_check CHECK (consent_type IN (
  'terms','privacy','share_with_authority','contact_by_phone','whatsapp_updates','public_status','location_exact','media_use',
  'ai_assistant'
));

ALTER TABLE escalations ADD COLUMN IF NOT EXISTS alerted_at timestamptz;
ALTER TABLE escalations ADD COLUMN IF NOT EXISTS realerted_at timestamptz;
CREATE INDEX IF NOT EXISTS escalations_ai_open_idx ON escalations(organization_id, created_at)
  WHERE status = 'open' AND dedupe_key LIKE 'aiflow:%';
