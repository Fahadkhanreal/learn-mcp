Live MCP URL: https://learn-mcp-step-17.fahadkhanreal.workers.dev/mcp

## Step 17: Testing, Evals & Observability Summary

- **Observability (`src/observability.ts`, `OBSERVABILITY.md`)**:
  - `wrangler.jsonc` enables Workers Logs & Traces (`observability.enabled: true`, `head_sampling_rate: 1`).
  - `logStructured` & `traceToolCall` emit single-line JSON logs with `requestId`, `orgId`, `userId`, `tool`, `durationMs`, and `outcome` (auto-redacting any secrets).
- **Architecture Boundaries (`ARCHITECTURE.md`, `scripts/check-architecture.mjs`)**:
  - Enforced via `npm run check:arch`: only `src/db.ts` may import runtime `"pg"` or instantiate `new Client(...)`; no `eval`/`new Function`; no hardcoded secrets.
  - Deliberate driver import check failure verified:
    ```text
    ARCHITECTURE CHECK FAILED:
     - src/index.ts: runtime import from "pg" is only allowed in src/db.ts (use withTenantTransaction).
    ```
- **30-Prompt Eval Suite (`evals/prompts.json`, `evals/run-evals.ts`)**:
  - Covers all 30 realistic prompts across orders, drafts, policies, semantic search, multi-tenancy, playbooks, queues, workflows, tasks, and events.
  - Automated Claude API eval run skipped due to zero-cost workflow (no Claude API credits); replaced with `npm run evals` tool-registration verification + manual client verification in claude.ai and ChatGPT.
- **CI Workflow (`.github/workflows/ci.yml`)**: Runs `typecheck`, `check:arch`, `evals`, and `vitest run` on every push.

### Reflection
- **What changed**: Added structured logging/tracing, an enforced `ARCHITECTURE.md` boundary check, a 30-prompt eval suite, `OBSERVABILITY.md`, and a CI workflow.
- **Why it matters**: Unit tests verify code logic, evals verify model tool/widget selection, architecture checks prevent coding agents from breaking isolation boundaries, and structured logs debug live issues.
- **Key lesson**: Treating architecture boundaries as executable CI checks (`npm run check:arch`) ensures no future agent edit can accidentally bypass `withTenantTransaction` and Forced RLS.
