Live MCP URL: https://learn-mcp-step-07.fahadkhanreal.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

## What Was Built

- **`TENANCY.md`:** Decision record comparing Shared Schema + RLS, Schema per Tenant, and Database per Tenant, documenting Stockroom's hybrid `shared` + `dedicated` (Enterprise) design.
- **Tenant Module (`src/tenant.ts`):**
  - `resolveTenantContext` resolves `{ orgId, userId, role, tier, requestId }` from the verified token and live D1 `member` table on every request.
  - `resolveTenantConnection` routes `shared` companies to `HYPERDRIVE` (with Forced RLS) and `dedicated` companies to `HYPERDRIVE_ENTERPRISE`.
  - Reusable helpers for later steps: `tenantKey()`, `tenantObjectName()`, and `TenantEnvelope`.
- **Company & Settings Tools (`src/index.ts`):**
  - `list_my_companies`, `get_company_settings`, `update_company_settings` (admin-only, KV-cached under `org:<orgId>:settings`), `list_company_members`, `invite_member`, and `remove_member`.
- **Cross-Tenant Test Suite (`test/tenancy/isolation.test.ts` + `db/test-rls-matrix.ts`):** Verifies cross-company switch rejection, live demotion/removal enforcement, KV settings isolation, dedicated vs shared routing, and Postgres Forced RLS.

## Reflection

- **What I learned:** How to centralize tenant resolution, connection routing, and scoped naming (`org:<orgId>:...`) in one module so every tool and future background job stays isolated by default.
- **What was hard and how I got past it:** Ensuring membership and role changes in D1 take effect immediately on the next request instead of trusting stale claims.
- **What I will learn next on my own:** Adding tenant-scoped semantic search with `pgvector` and Workers AI (`bge-m3`) in Step 08.
