Live MCP URL: https://learn-mcp-step-12.fahadkhanreal.workers.dev/mcp

## Step 12: Background Work with Cloudflare Queues Summary

- **Queues Configured**:
  - Producer & consumer queue: `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`)
  - Dead-letter queue: `learn-mcp-step-12-order-imports-dlq` (consumed by the same Worker so exhausted batches mark their rows failed instead of leaving imports stuck)
- **Tools**:
  - `bulk_import_orders`: Validates CSV header (`customer_id,product_id,quantity[,status]`) and size limits (100 KB / 1,000 rows), records a new row in `imports`, splits rows into 50-row batches wrapped in the `TenantEnvelope` (`orgId`, `userId`, `requestId`), enqueues them, and returns `importId` immediately.
  - `get_import_status`: Returns progress (`totalRows`, `doneRows`, `failedRows`, `finished`, `refusalReason`) and up to 20 sample `import_failures` for the signed-in user's imports.
- **Idempotency & Security**:
  - `orders.import_key` (`${importId}:row:${rowNumber}`) with a unique index `(org_id, import_key)` and `ON CONFLICT DO NOTHING` guarantees at-least-once deliveries never create duplicate orders or double-count progress.
  - The queue consumer re-checks D1 `member` + role before writing; if the user was removed mid-import, remaining batches mark the import `refused` and stop.
  - Forced RLS (`app.tenant_id`) is enabled on `imports` and `import_failures`.
- **Looking Ahead (File Uploads Extension)**:
  - Right now CSV text travels in the tool argument (capped at 100 KB / 1,000 rows). Once MCP clients support the File Uploads extension, `bulk_import_orders` can return a pre-signed Cloudflare R2 upload URL scoped under `org:<orgId>:imports/<importId>.csv` so large files bypass the model's context window completely.

### Reflection
- **What changed**: Added asynchronous background processing with Cloudflare Queues (`ORDER_IMPORT_QUEUE` + DLQ) and idempotent batch writes to Neon Postgres.
- **Why it matters**: Large CSV imports cannot run synchronously inside a single MCP tool call without risking timeouts, partial writes, and database spikes.
- **Key lesson**: Because queues guarantee at-least-once delivery and authority can change between enqueue and execution, consumers must use idempotent keys (`import_key`) and re-verify tenant membership right before writing.
