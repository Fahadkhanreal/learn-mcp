Live MCP URL: https://learn-mcp-step-01.fahadkhanreal.workers.dev/mcp

# Step 01: Hello World Remote MCP Server

## What Was Built

- **Server:** Stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-01`) using `createMcpHandler` from `agents/mcp/server` and `@modelcontextprotocol/server` v2 at `/mcp`.
- **Tools:**
  - `greet` — takes a required `name` string and returns a friendly greeting.
  - `get_time` — takes an optional IANA `timezone` (defaults to `UTC`) and returns the formatted current time.
- **Stateless Test:** `test/index.test.ts` sends 20 concurrent `tools/call` requests to `greet` via `@cloudflare/vitest-plugin` and verifies zero cross-request state leakage.

## Commands

- **Type-check:** `npm run typecheck`
- **Run tests:** `npm test`
- **Run locally:** `npm run dev` (endpoint at `http://localhost:8787/mcp`)
- **Deploy:** `npm run deploy`

## Reflection

- **What I learned:** How to build a stateless remote MCP server on Cloudflare Workers using a per-request `McpServer` factory with `createMcpHandler`.
- **What was hard and how I got past it:** Setting up TypeScript 7, Wrangler types, and `@cloudflare/vitest-plugin` for concurrent worker tests.
- **What I will learn next on my own:** Designing better tool schemas, annotations, and error handling in Step 02.
