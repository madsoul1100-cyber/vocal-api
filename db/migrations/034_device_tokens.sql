-- Push notification device tokens (Firebase Cloud Messaging). One row per token; a token that moves to another
-- owner (shared device, new login) is reassigned. Dead tokens are deleted when a send reports them invalid.
CREATE TABLE IF NOT EXISTS device_tokens (
  id              uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  owner_type      text NOT NULL CHECK (owner_type IN ('citizen', 'user')),
  owner_id        uuid NOT NULL,
  token           text NOT NULL UNIQUE,
  platform        text NOT NULL CHECK (platform IN ('ios', 'android', 'web')),
  language        text CHECK (language IN ('en', 'te')),
  last_seen_at    timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS device_tokens_owner_idx ON device_tokens(owner_type, owner_id);
