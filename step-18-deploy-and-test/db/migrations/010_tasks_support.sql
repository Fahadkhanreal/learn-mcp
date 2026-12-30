-- Migration 010: Extend sales_reports for MCP Tasks lifecycle (input_required, cancelled, progress)

ALTER TABLE sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'input_required', 'waiting_approval', 'published', 'refused', 'cancelled', 'failed'));

ALTER TABLE sales_reports
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100);

ALTER TABLE sales_reports
  ADD COLUMN IF NOT EXISTS status_message TEXT NOT NULL DEFAULT '';
