# Threat Model & Security Hardening (Step 16)

## 1. Assets & Trust Boundaries
- **Assets**: Multi-tenant Neon Postgres sales data (`orders`, `customers`, `products`, `policy_chunks`, `company_playbooks`, `imports`, `sales_reports`, `audit_logs`), Cloudflare D1 auth/membership tables, KV company settings, `UserState` Durable Objects, and `BETTER_AUTH_SECRET` / `DATABASE_URL` secrets.
- **Trust Boundaries**:
  - Untrusted callers & OAuth tokens arriving at `/mcp`
  - Untrusted text inside imported CSVs, customer/product names, and custom playbook notes
  - Background workers (`ORDER_IMPORT_QUEUE`, `ORDER_EVENT_QUEUE`, `SalesReportWorkflow`) executing after the HTTP request ends

## 2. Threat Matrix, Controls & Proving Tests

| Threat | Control Implemented | Proving Test (`test/tenancy/isolation.test.ts`) |
|---|---|---|
| **Wrong-audience / expired / foreign-issuer token replay** | `validateTokenClaims` checks `sub`, `exp`, `iss`, and `aud === resourceUrl` on `/mcp`. | `validateTokenClaims` rejects wrong audience, foreign issuer, and expired tokens. |
| **Over-privileged token / missing scope** | `hasRequiredScope` enforces `notes:write` on write tools (`create_order`). | `hasRequiredScope` allows `notes:write` and refuses `notes:read`-only tokens. |
| **Destructive tool tampering / replay** | `clear_draft` requires a two-call HMAC-SHA256 `sealRequestState` token bound to `orgId`, `userId`, `tool`, `argsHash`, `nonce`, and `exp`. | `verifySealedRequestState` refuses tampered, expired, cross-company, cross-user, or argument-changed tokens. |
| **Cross-tenant data access (guessed IDs / shared cache)** | `tenantKey`, `tenantObjectName`, `Forced RLS` (`app.tenant_id`), and `org_id` + `user_id` ownership checks on `tasks/*` & `events/*`. | Cross-company `tasks/get`, `tasks/cancel`, and `deliverBusinessEventToCompany` tests refuse access. |
| **Stale authority in background jobs** | Queue consumers, Workflows, and `tasks/update` re-check D1 `member` & role at execution time before writing/publishing. | Tests remove user / demote approver mid-job and verify refusal/cancellation. |
| **Prompt injection in untrusted data** | `buildCompanyPlaybookSkill` & `fenceUntrustedData` wrap outsider text in `<untrusted_data>` tags; server enforces role/scope checks deterministically. | `buildTenantSkillCatalog` & `fenceUntrustedData` tests verify `<system>` injection text is fenced as data. |
| **Webhook SSRF** | `validateWebhookUrl` enforces `https:`, blocks localhost/private/link-local IPs, and uses `redirect: "manual"`. | `validateWebhookUrl` blocks `http://`, `localhost`, `127.0.0.1`, `10.0.0.5`, `192.168.1.10`. |
| **Secret leakage in logs / tool output** | `redactSecrets` strips Postgres passwords, `Bearer` tokens, `npg_`/`sk-` keys, and long hex secrets; `audit_logs` stores redacted summaries under Forced RLS. | `redactSecrets` & `012_audit_logs.sql` Forced RLS tests pass. |
