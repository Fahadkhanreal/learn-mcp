Live MCP URL: https://learn-mcp-step-10.fahadkhanreal.workers.dev/mcp

# Step 10: Skills over MCP

## What Was Built

- **Skills over MCP (`@modelcontextprotocol/server/ext/skills`):**
  - Attached `SkillsExtension.load(...)` with `cacheHint: { ttlMs: 0, cacheScope: "private" }` so per-company skills are never cached across tenants.
  - **Shared Skill (`monthly-sales-review`):** Guides the model through `get_sales_summary` (with Sales Chart widget), `list_orders`, `company-playbook`, and `search_sales_policy` with citations.
  - **Per-Company Skill (`company-playbook`):** Dynamically built from Neon `company_playbooks` (monthly target, discount limit, sign-off rule, and fenced reference notes).
- **Database Migration (`db/migrations/007_company_playbooks.sql`):**
  - Added `company_playbooks` table with `FORCE ROW LEVEL SECURITY` and `tenant_isolation` policy.
- **Tools (`src/index.ts`):**
  - `get_playbook` (`readOnlyHint: true`) — plain-tool fallback returning both playbooks for any client.
  - `update_company_playbook` (admin-only) — updates the company's targets, discount limits, sign-off rules, and notes in Neon.

## Reflection

- **What I learned:** How Skills over MCP ships procedural know-how next to tools with progressive disclosure and `cacheScope: "private"`, and why admin-authored text must be fenced as data rather than raw instructions.
- **What was hard and how I got past it:** Loading per-tenant Neon playbook data before attaching `SkillsExtension` on each stateless Worker request while keeping a plain-tool fallback (`get_playbook`).
- **What I will learn next on my own:** Managing per-user draft orders and rate limits with Cloudflare Durable Objects in Step 11.
