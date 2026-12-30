# Architecture & Boundaries (Step 17)

This server is maintained with coding agents. Every change must stay inside these four enforced boundaries (`npm run check:arch`):

1. **Database Access Boundary (`src/db.ts` only)**:
   - Only `src/db.ts` may import runtime symbols from `"pg"` or construct `new Client(...)`.
   - All other modules (`src/index.ts`, `src/tasks.ts`, `src/events.ts`, `src/imports.ts`, `src/sales-report-workflow.ts`) must execute queries through `withTenantTransaction(...)` so `app.tenant_id` Forced RLS is always set.
2. **No Dynamic Code Evaluation**:
   - `eval(...)` and `new Function(...)` are forbidden anywhere in `src/`.
3. **No Embedded Credentials**:
   - Real connection strings (`postgresql://...`) and API/DB tokens (`npg_...`, `sk-...`) must never appear in `src/` or `test/`.
4. **Tenant-Scoped Keys & Objects**:
   - KV keys must be built via `tenantKey(orgId, ...)` and Durable Object names via `tenantObjectName(orgId, ...)`.
