# Multi-Tenancy Architecture Decision Record (`TENANCY.md`)

## Context

Stockroom serves both small distributors (shared plan) and large enterprise retailers that require their own isolated database and sign-in. One Cloudflare Workers deployment must serve all tenants safely without per-customer code forks.

## Comparison of Isolation Models

| Model | Isolation | Cost & Ops | Migrations | Noisy Neighbours |
| --- | --- | --- | --- | --- |
| **1. Shared Schema + Forced RLS (Pool)** | Row-level (`org_id` in every PK/FK + `FORCE ROW LEVEL SECURITY` + `set_config('app.tenant_id', $1, true)`) | Lowest cost; one Hyperdrive config and one Neon database | Single migration run updates all shared tenants | Shared compute; mitigated by pagination, limits, and rate limits |
| **2. Schema per Tenant (Bridge)** | Separate Postgres schema per company | Moderate; connection pooler and search_path complexity | Must loop migrations across N schemas | Still shares one Postgres cluster/compute |
| **3. Database / Project per Tenant (Silo)** | Dedicated Neon database (and Hyperdrive config) per enterprise tenant | Higher cost; dedicated connection pool per tenant | Must run migrations across each dedicated DB | Isolated compute and storage per enterprise customer |

## Decision

Stockroom uses a **hybrid Pool + Silo architecture** behind one `resolveTenantContext` and `resolveTenantConnection` router (`src/tenant.ts`):

1. **Default (`shared` tier):** Shared Neon database with `FORCE ROW LEVEL SECURITY`, composite tenant keys `(org_id, ...)`, and a least-privilege `app_user` role behind `HYPERDRIVE` (caching disabled).
2. **Enterprise (`dedicated` tier):** Dedicated Neon database behind `HYPERDRIVE_ENTERPRISE`, selected automatically by `resolveTenantConnection` based on the company's settings in `SETTINGS` KV (`org:<orgId>:settings`).
3. **Tenant-Scoped Names:** Every KV key, Durable Object name, queue message, Workflow run, task, and event uses `tenantKey(orgId, ...)`, `tenantObjectName(orgId, ...)`, and `TenantEnvelope`.
