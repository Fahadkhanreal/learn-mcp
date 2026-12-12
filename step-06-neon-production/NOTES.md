Live MCP URL: https://learn-mcp-step-06.fahadkhanreal.workers.dev/mcp

# Step 06: Production Data Tools on Neon (Hyperdrive, Writes & Row-Level Security)

## What Was Built

- **Neon Branch & Least-Privilege Role:** Created branch `step-06` from `step-05` and provisioned a non-owner role `app_user` (`read_write` on `public` and `staging`, no `BYPASSRLS`, no DDL, no `TRUNCATE`).
- **Cloudflare Hyperdrive:** Configured `HYPERDRIVE` binding (with query caching OFF so tenant data is never cached across companies) using `app_user` credentials.
- **Forced Row-Level Security (`db/migrations/005_row_level_security.sql`):**
  - Enabled `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on `categories`, `customers`, `products`, `orders`, `order_items`, and `staging.flat_sales`.
  - Policies use `org_id = NULLIF(current_setting('app.tenant_id', true), '')` so queries fail closed when no tenant is set.
  - Every request runs inside `withTenantTransaction` calling `SELECT set_config('app.tenant_id', $1, true)` (`is_local = true`).
- **Production Tools:**
  - `list_orders` — status/customer filters + base64 keyset cursor pagination.
  - `get_sales_summary` — totals grouped by `month`, `product`, or `customer`.
  - `create_order` — validated, atomic transactional write returning identical not-found errors.
- **Cross-Tenant Data Matrix (`db/test-rls-matrix.ts`):** Verified against Neon `step-06` that `app_user` sees 0 rows when `app.tenant_id` is unset, sees 0 rows of `demo-org` when acting as `org-a`, and is blocked by RLS `WITH CHECK` when attempting cross-tenant inserts.

## Reflection

- **What I learned:** Why `FORCE ROW LEVEL SECURITY`, `set_config(..., true)` per transaction, Hyperdrive pooling with caching off, and a least-privilege `app_user` role work together as defense-in-depth.
- **What was hard and how I got past it:** Making first-time tenant seeding RLS-compliant by inserting starter rows directly under the caller's `org_id` instead of reading across tenants from `demo-org`.
- **What I will learn next on my own:** Multi-tenant architecture with shared vs dedicated Neon databases and cross-tenant isolation tests in Step 07.
