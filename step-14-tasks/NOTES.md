Live MCP URL: https://learn-mcp-step-14.fahadkhanreal.workers.dev/mcp

## Step 14: Long-Running Work with MCP Tasks Summary

- **MCP Tasks Extension (`src/tasks.ts`)**:
  - Exposed the Step 13 `SalesReportWorkflow` through the standard MCP Tasks lifecycle:
    - `tools/call` (`generate_sales_report` with `params.task`) starts a Workflow instance and returns a `taskId` (`RPT-...`) immediately.
    - `tasks/get` returns current `status` (`working`, `input_required`, `completed`, `failed`, `cancelled`), `progressPct`, and `currentStep` — strictly scoped to `(orgId, userId)`.
    - `tasks/result` returns the finished report (or an `elicitation` schema when `input_required`).
    - `tasks/update` handles `input_required` confirmation for reports > 365 days, re-checking D1 membership right before resuming the Workflow (`large-report-confirm` event).
    - `tasks/cancel` verifies ownership and terminates the Workflow instance (`instance.terminate()`).
    - `tasks/list` returns tasks owned by the caller in their active company.
- **Fallback Tools**: `start_sales_report`, `get_report_status`, and `approve_report` remain available for clients that do not yet support the Tasks extension.
- **Client Support Matrix**:
  - Claude (`claude.ai`, Claude Desktop, Claude Code): Tasks (`io.modelcontextprotocol/tasks`) became generally available for Pro/Max/Ultra plans in Nov 2026 and is rolling out to Team/Enterprise; fallback tools ensure compatibility everywhere.
  - ChatGPT: Custom MCP servers use the fallback tools (`start_sales_report`, `get_report_status`, `approve_report`) or `generate_sales_report` with the `TaskStatus` widget.
- **TaskStatus Widget (`ui://stockroom/task-status.html`)**: Shows progress bar, current step, status badge, and finished sales summary.

### Reflection
- **What changed**: Added an MCP Tasks protocol layer (`tasks/get`, `tasks/result`, `tasks/update`, `tasks/cancel`, `tasks/list`) and a `TaskStatus` widget on top of our Cloudflare Workflow.
- **Why it matters**: Clients that support MCP Tasks can track, pause for user input (`input_required`), and cancel long-running jobs uniformly without custom polling tools, while older clients still work via Step 13 fallbacks.
- **Key lesson**: Every task operation—especially `tasks/get`, `tasks/cancel`, and `tasks/update`—must verify both company and user ownership and re-check D1 membership when resuming from `input_required`.
