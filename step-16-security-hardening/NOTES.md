Live MCP URL: https://learn-mcp-step-16.fahadkhanreal.workers.dev/mcp

## Step 16: Security Hardening Summary

- **SECURITY.md**: Full threat model covering token audience/issuer/expiry, scope enforcement, sealed `requestState` confirmations, cross-tenant isolation, stale authority in background work, prompt injection fencing, webhook SSRF, secret redaction, and audit logging.
- **Security Controls (`src/security.ts`)**:
  - `validateTokenClaims`: Rejects tokens with wrong `aud`, foreign `iss`, missing `sub`, or expired `exp`.
  - `hasRequiredScope`: Enforces `notes:write` on mutating tools like `create_order`.
  - `sealRequestState` / `verifySealedRequestState`: HMAC-SHA256 confirmation token on destructive tools (`clear_draft`) bound to `orgId`, `userId`, `tool`, `argsHash`, `nonce`, and 5-minute `exp`.
  - `redactSecrets` & `fenceUntrustedData`: Prevents credential leaks and fences untrusted text.
  - `audit_logs` (`012_audit_logs.sql`): Forced RLS table recording tool outcomes without secrets or PII.

### Reflection
- **What changed**: Added token audience/scope validation, HMAC-sealed confirmations for destructive tools, secret redaction, structured audit logging, and a documented threat model in `SECURITY.md`.
- **Why it matters**: In MCP, the server is the final enforcement boundary—models, clients, and widgets can all be steered by untrusted data or replayed tokens.
- **Key lesson**: Defense in depth means pairing protocol checks (audience, scopes, sealed `requestState`) with database guarantees (Forced RLS) and verifying every control with attack tests.
