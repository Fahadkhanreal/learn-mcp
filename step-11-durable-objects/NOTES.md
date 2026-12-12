Live MCP URL: https://learn-mcp-step-11.fahadkhanreal.workers.dev/mcp

## Step 11: Durable Objects (`UserState`) Summary

- **Per-user Durable Object (`UserState`)**: `src/user-state.ts` implements `UserState extends DurableObject` with SQLite-backed storage (`new_sqlite_classes: ["UserState"]`). Each user gets an isolated instance named via `tenantObjectName(orgId, "user", userId)`.
- **Persistent Draft Order**:
  - `add_to_draft`: Adds or increments product quantities in the user's persistent draft order and resets the 24-hour cleanup alarm.
  - `view_draft`: Returns the current draft items and customer ID.
  - `clear_draft`: Clears the draft order.
  - `submit_draft`: Submits the draft order into PostgreSQL inside a single transaction (`insertOrderTransactional`) with Forced RLS (`app.current_org_id`) and clears the draft on success.
- **Exact Per-User Rate Limiter**: `checkAndIncrementRateLimit(20)` tracks timestamps in Durable Object storage (60-second sliding window) and enforces a 20 write-calls/min cap across `create_order`, `add_to_draft`, and `submit_draft`.
- **24-Hour Alarm Cleanup**: `alarm()` automatically removes stale draft orders after 24 hours of inactivity.

### Reflection
- **What changed**: Added stateful per-user coordination via Cloudflare Durable Objects (`UserState`) alongside our stateless Workers and Neon Postgres database.
- **Why it matters**: Draft carts and exact sliding-window rate limits cannot live reliably in stateless Worker memory, and KV is eventually consistent; Durable Objects provide single-threaded strong consistency per `(orgId, userId)`.
- **Key lesson**: Keeping Durable Object instances scoped by `tenantObjectName(orgId, "user", userId)` guarantees strict tenant and user isolation while automatically cleaning up idle state with `alarm()`.
