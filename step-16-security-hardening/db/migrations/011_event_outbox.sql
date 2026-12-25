-- Migration 011: Transactional outbox for business events and monthly threshold deduplication

CREATE TABLE IF NOT EXISTS event_outbox (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, event_id)
);

CREATE TABLE IF NOT EXISTS threshold_notifications (
  org_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  threshold_usd NUMERIC(12, 2) NOT NULL,
  notified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, month_key)
);

REVOKE TRUNCATE ON event_outbox, threshold_notifications FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_outbox, threshold_notifications TO app_user;

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON event_outbox;
CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE threshold_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE threshold_notifications FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON threshold_notifications;
CREATE POLICY tenant_isolation ON threshold_notifications
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
