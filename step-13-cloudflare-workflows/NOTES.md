Live MCP URL: https://learn-mcp-step-13.fahadkhanreal.workers.dev/mcp

## Step 13: Durable Jobs with Cloudflare Workflows Summary

- **Workflow Configured (`SalesReportWorkflow`)**:
  - Defined in `src/sales-report-workflow.ts` and bound in `wrangler.jsonc` as `SALES_REPORT_WORKFLOW` (`learn-mcp-step-13-sales-report`).
  - Named, idempotent durable steps:
    1. `init-report-record`: Verifies starter membership and inserts into `sales_reports` (`ON CONFLICT DO NOTHING`).
    2. `read-and-summarize-sales`: Pages through Neon orders for the requested period (`ORDER BY ... LIMIT/OFFSET`) and computes totals by month, product, and customer.
    3. `save-draft-report`: Saves summary JSON to `sales_reports` and sets `status = 'waiting_approval'`.
    4. `wait-for-manager-approval`: Calls `step.waitForEvent("wait-for-manager-approval", { type: "manager-approval", timeout: "24 hours" })` — uses zero CPU while paused.
    5. `verify-authority-and-publish`: Re-checks in D1 that both the approver (`admin`/`owner`) and starter (`member`) still hold their roles right before publishing; otherwise marks the report `refused`.
- **MCP Tools**:
  - `start_sales_report`: Starts a Workflow instance with `TenantEnvelope` params and returns `runId` immediately.
  - `get_report_status`: Returns Workflow status, current step, and summary/published report scoped to the caller's company.
  - `approve_report`: Admin/owner-only tool that sends the `manager-approval` event to the Workflow instance.

### Reflection
- **What changed**: Added durable multi-stage execution with Cloudflare Workflows (`SalesReportWorkflow`) and human-in-the-loop approval via `step.waitForEvent`.
- **Why it matters**: Multi-minute aggregations and human approvals cannot live inside a single Worker HTTP request; durable steps survive crashes and redeploys without re-running completed work.
- **Key lesson**: Every Workflow step must be idempotent and have a fixed name, and authority (`admin`/`owner` + `member`) must be re-verified right before the final publish action.
