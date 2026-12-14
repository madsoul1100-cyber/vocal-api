-- Outgoing AI drafts are checked by content rules; a blocked draft is logged as its own event.
ALTER TABLE communication_events DROP CONSTRAINT IF EXISTS communication_events_event_type_check;
ALTER TABLE communication_events ADD CONSTRAINT communication_events_event_type_check CHECK (event_type IN (
  'created','edited','submitted','approved','rejected','queued','sent','delivered','bounced','complaint','failed','reply_received',
  'moderation_blocked'
));
