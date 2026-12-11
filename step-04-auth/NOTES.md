Live MCP URL: https://learn-mcp-step-04.fahadkhanreal.workers.dev/mcp

# Step 04: Adding Authorization with Better Auth and D1

## What Was Built

- **Auth & OAuth Server:** Better Auth on Cloudflare Workers + Cloudflare D1 (`learn-mcp-step-04-auth`), using:
  - `@better-auth/mcp` (`mcp()`) as the OAuth 2.1 / OIDC provider bound to the `/mcp` resource URL
  - `@better-auth/cimd` (`cimd()` with `metadataProfile: "mcp-2026-07-28"`) for Client ID Metadata Documents (used by ChatGPT), plus Dynamic Client Registration as fallback
  - `jwt()` for JWKS signing and `organization()` for multi-tenant companies and roles (`admin` / `member`)
- **First Sign-In Workspace:** New users automatically get a personal company workspace in D1 with the `admin` role.
- **Protected `/mcp` Endpoint:** Uses `requireMcpAuth` to verify Bearer tokens against Better Auth's JWKS and return `401` with RFC 9728 `WWW-Authenticate` discovery metadata when unauthenticated.
- **Per-User & Per-Company Isolation:** Notes KV keys are prefixed with `org:<orgId>:user:<userId>:note:<noteId>`, and `list_company_members` enforces an admin role check (`member` receives a 403-style `isError` response).

## Security Review

- **CIMD Fetch (`src/cimd-fetch.ts`):** Requires `https:`, rejects private/reserved RFC 6890 hosts, refuses redirects (`301`, `302`, `303`, `307`, `308`), and allows `304 Not Modified` for `If-None-Match` cache revalidation.
- **Secrets:** `BETTER_AUTH_SECRET` is kept in `.dev.vars` locally (git-ignored) and set via `wrangler secret put` in production.
- **Authorization:** Company (`orgId`) and `role` are resolved from the verified token and D1 `member` table on every request, never from tool arguments.

## Reflection

- **What I learned:** How MCP OAuth 2.1 discovery (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`), Better Auth's `mcp()` + `cimd()` plugins, and D1 work together on Cloudflare Workers.
- **What was hard and how I got past it:** Avoiding global-scope Better Auth initialization in Workers (moving CLI-only export to `src/auth-cli.ts`) and verifying redirect/304 handling in CIMD fetch.
- **What I will learn next on my own:** Modeling relational sales data in Neon Postgres (3NF) in Step 05.
