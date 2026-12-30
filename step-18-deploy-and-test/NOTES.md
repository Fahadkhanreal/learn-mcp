Live MCP URL: https://learn-mcp-step-18.fahadkhanreal.workers.dev/mcp

## Step 18: Deploying & Testing Summary

- **Environments (`wrangler.jsonc`)**:
  - Top-level production Worker (`learn-mcp-step-18`), plus explicit `staging` (`learn-mcp-step-18-staging`) and `production` (`learn-mcp-step-18`) Wrangler environments.
- **CI/CD & Smoke Test (`.github/workflows/ci.yml`, `scripts/smoke-test.ts`)**:
  - CI gates every release on `check:arch`, `evals`, `typecheck`, and `vitest run` before staging deploy, live smoke test, and production deploy.
- **Release & Rollback (`RELEASE.md`)**:
  - Documents expand-contract migrations, `wrangler versions upload` / `wrangler versions deploy` gradual rollout, `wrangler tail`, `wrangler rollback`, and the cross-client test plan for `claude.ai`, Claude Desktop, and ChatGPT.
- **Project Defence Link**: `<ADD_YOUR_LOOM_OR_VIDEO_LINK_HERE>`

### Reflection
- **What changed**: Added `staging` and `production` Wrangler environments, a live `/mcp` smoke test script, a CI/CD release gate, and a cross-client test & rollback runbook (`RELEASE.md`).
- **Why it matters**: Production deployments need automated test gates, isolated staging verification, and one-command rollback so client workflows stay reliable.
- **Key lesson**: Every production release should verify OAuth discovery, `/mcp` auth challenge, and client-specific behavior across both Claude and ChatGPT before 100% rollout.
