-- Migration 007: Per-company sales playbooks for Skills over MCP
CREATE TABLE IF NOT EXISTS company_playbooks (
  org_id TEXT PRIMARY KEY,
  monthly_target_usd INTEGER NOT NULL DEFAULT 5000 CHECK (monthly_target_usd > 0),
  discount_limit_pct INTEGER NOT NULL DEFAULT 10 CHECK (discount_limit_pct >= 0 AND discount_limit_pct <= 50),
  signoff_rule TEXT NOT NULL DEFAULT 'Manager approval required for discounts above 10%.',
  custom_notes TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE TRUNCATE ON company_playbooks FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON company_playbooks TO app_user;

ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON company_playbooks;
CREATE POLICY tenant_isolation ON company_playbooks
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
