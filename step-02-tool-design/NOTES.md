Live MCP URL: https://learn-mcp-step-02.fahadkhanreal.workers.dev/mcp

# Step 02: Designing Good Tools (Account Notes on Workers KV)

## What Was Built

- **Server:** Stateless remote MCP server (`learn-mcp-step-02`) on Cloudflare Workers at `/mcp` using `createMcpHandler` and `@modelcontextprotocol/server` v2.
- **Persistence:** Cloudflare Workers KV (`NOTES` binding) so notes persist across Worker isolates and requests.
- **Tools:**
  - `list_notes` (`readOnlyHint: true`) — paginated note summaries with optional `category` filter.
  - `get_note` (`readOnlyHint: true`) — full note lookup by ID with recoverable `isError` guidance.
  - `create_note` — creates a validated note (`title`, `content`, `category` enum, optional `customer`).
  - `delete_note` (`destructiveHint: true`) — deletes a note by ID with confirmation hint.
- **Design Comparison:** `src/bad-tool-example.ts` and `DESIGN_COMPARISON.md` contrast a poorly designed `do_thing` tool against the production toolset.

## Commands

- **Type-check:** `npm run typecheck`
- **Run tests:** `npm test`
- **Create KV namespace:** `npx wrangler kv namespace create NOTES`
- **Deploy:** `npm run deploy`

## Reflection

- **What I learned:** Tool names, descriptions, tight Zod schemas, `structuredContent`, and safety annotations (`readOnlyHint`, `destructiveHint`) directly control how accurately models pick and call tools.
- **What was hard and how I got past it:** Switching from in-memory state to Workers KV and designing recoverable `isError` responses instead of opaque error codes.
- **What I will learn next on my own:** Adding MCP Resources and Prompts alongside tools in Step 03.
