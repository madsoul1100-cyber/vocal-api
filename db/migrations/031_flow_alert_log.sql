-- One row per (organisation, threshold, day): the AI-flow threshold alert email is sent at most once a day per threshold.
CREATE TABLE IF NOT EXISTS flow_alert_log (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  alert_key       text NOT NULL,
  day             date NOT NULL,
  value           numeric,
  sent_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, alert_key, day)
);
