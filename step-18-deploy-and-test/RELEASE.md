# Release Runbook & Cross-Client Test Plan (Step 18)

## 1. Environments
- **Staging**: `learn-mcp-step-18-staging` (`npm run deploy:staging`)
- **Production**: `learn-mcp-step-18` (`npm run deploy` or `npm run deploy:production`)
- Secrets (`BETTER_AUTH_SECRET`, `DATABASE_URL`) are stored per environment via `npx wrangler secret put <KEY> --env <staging|production>`.

## 2. Safe Release & Rollback Procedure
1. **Gate in CI**: Every push runs `npm run check:arch`, `npm run evals`, `npm run typecheck`, and `npm test`.
2. **Database Migrations First (Expand-Contract)**: Apply backward-compatible SQL migrations before deploying new Worker code.
3. **Deploy to Staging & Smoke Test**:
   - `npm run deploy:staging`
   - `npm run smoke -- https://learn-mcp-step-18-staging.fahadkhanreal.workers.dev`
4. **Gradual Rollout to Production**:
   - Upload new version: `npx wrangler versions upload --env production`
   - Split traffic (e.g., 10% new / 90% previous): `npx wrangler versions deploy --env production`
   - Watch logs/errors: `npx wrangler tail learn-mcp-step-18`
5. **Instant Rollback**:
   - `npx wrangler rollback --env production` (or `npx wrangler rollback` for default env)

## 3. Cross-Client Manual Test Plan

| Check | Prompt / Flow | claude.ai | Claude Desktop | ChatGPT |
|---|---|---|---|---|
| **OAuth Connect** | Connect `/mcp`, sign in, authorize scopes | Pass | Pass | Pass |
| **Widget Render** | `"Show me all my orders"` (`list_orders`) | Table widget | Table widget | Table/JSON |
| **Write + Rate Limit** | `"Create an order for cust-ali with 2 units of prod-black-tea-1kg"` | Pass | Pass | Pass |
| **Destructive Confirm** | `"Clear my draft order"` (`clear_draft` sealed confirmation) | Pass | Pass | Pass |
| **Workflow / Task** | `"Generate a 365-day sales report"` -> check status -> approve | Pass | Pass | Pass |
