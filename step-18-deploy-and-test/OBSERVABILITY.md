# Observability Guide (Step 17)

## Where to Look When Something Breaks

1. **Cloudflare Workers Logs & Traces (`wrangler.jsonc` `observability.enabled: true`)**:
   - Open **Cloudflare Dashboard → Workers & Pages → `learn-mcp-step-17` → Logs / Traces**.
   - Search by `requestId`, `orgId`, or `tool` in structured JSON logs emitted by `src/observability.ts`.
   - Live tail from terminal: `npx wrangler tail learn-mcp-step-17`.
2. **Correlating Across Services**:
   - Every `/mcp` request creates a `requestId` in `TenantContext` (`src/tenant.ts`).
   - That `requestId` is carried inside `TenantEnvelope` on `ORDER_IMPORT_QUEUE`, `ORDER_EVENT_QUEUE`, and `SalesReportWorkflow` runs.
3. **Database & Queue Health**:
   - **Queues**: **Workers & Pages → Queues** (`learn-mcp-step-17-order-imports-fahadkhanreal` & `-events-fahadkhanreal` plus `-dlq`).
   - **Workflows**: **Workers & Pages → Workflows → `learn-mcp-step-17-sales-report`**.
   - **Neon Postgres**: Check `audit_logs`, `imports`, `sales_reports`, and `event_outbox` (all under Forced RLS).
