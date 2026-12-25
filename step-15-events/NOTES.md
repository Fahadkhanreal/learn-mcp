Live MCP URL: https://learn-mcp-step-15.fahadkhanreal.workers.dev/mcp

## Step 15: Events Summary

- **Business Events**:
  - `order.created`: Small, actionable payload (`orderId`, `customerName`, `totalUsd`, `status`) — never full customer contact details.
  - `sales.threshold_reached`: Emitted once per company per month (`threshold_notifications` deduplication) when non-cancelled monthly sales cross the threshold (`$500` default), suggesting `generate_sales_report` or `get_sales_summary`.
- **Transactional Outbox + Queue Delivery**:
  - `insertOrderTransactional` writes events into `event_outbox` (Forced RLS) inside the same Postgres transaction as the order, then publishes to `ORDER_EVENT_QUEUE` (`learn-mcp-step-15-events-fahadkhanreal`) after commit so slow subscribers never block `create_order` and rolled-back orders never emit events.
- **Subscriptions & Deduplication Trade-off**:
  - Subscriptions and delivered events (deduplicated by `eventId`) live in each user's `UserState` Durable Object (`tenantObjectName(orgId, "user", userId)`). Trade-off: simpler per-user isolation and natural reuse of Step 11's DO, at the cost of fanning out company-wide events across D1 `member` rows (versus a single company-level DO).
- **Webhook SSRF Protection**: `validateWebhookUrl` enforces `https:`, rejects localhost/private/link-local IPs, and uses `redirect: "manual"`.
- **Client Support & Fallback**:
  - `subscriptions/listen` and `events/list` JSON-RPC methods plus `subscribe_events`, `unsubscribe_events`, and `list_recent_events` fallback tools are available. Per the MCP client support matrix (Nov 2026), Claude does not yet support Events natively and ChatGPT supports webhook-only delivery, so `list_recent_events` provides universal access.
- **Project Defence Link**: `<ADD_YOUR_LOOM_OR_VIDEO_LINK_HERE>`

### Reflection
- **What changed**: Added transactional outbox event emission (`order.created`, `sales.threshold_reached`), Cloudflare Queue fan-out, `UserState` deduplication, and `list_recent_events` fallback.
- **Why it matters**: Proactive events let clients react to business changes without polling loops, while outbox + queue delivery guarantees consistency and resilience.
- **Key lesson**: Writing events in the same database transaction as the state change (transactional outbox) and deduplicating by `eventId` at the subscriber prevents phantom or duplicate notifications.
