# Good vs. Bad MCP Tool Design Comparison

This comparison contrasts the deliberately poorly designed `do_thing` tool in [`src/bad-tool-example.ts`](src/bad-tool-example.ts) with the production notes toolset in [`src/index.ts`](src/index.ts).

| Aspect | Bad Design (`do_thing`) | Good Design (`list_notes`, `get_note`, `create_note`, `delete_note`) |
| --- | --- | --- |
| **Tool Naming** | Vague (`do_thing`) — never matches user intent in tool search | Action-oriented (`create_note`, `list_notes`, `get_note`, `delete_note`) matching how users talk |
| **Descriptions** | Missing — model has to guess when and how to use it | Clear descriptions stating what each tool does and when to call `list_notes` first |
| **Granularity** | One overloaded `mode` string combining reads, writes, and deletes | Separate single-purpose tools so each has its own schema and safety hints |
| **Input Schemas** | Loose `z.string()` with no validation or descriptions | Tight Zod schemas with `trim()`, `min()`/`max()`, `z.enum(...)` categories, and field descriptions |
| **Output Format** | Plain opaque text (`"ok"`, `"ERR_404"`) | `structuredContent` matching `outputSchema` plus a clear human-readable text summary |
| **Safety Annotations** | None — host cannot distinguish reads from destructive deletes | `readOnlyHint: true` on `list_notes`/`get_note`; `destructiveHint: true` on `delete_note` |
| **Error Handling** | Returns `{"error":"ERR_404"}` without `isError: true` or next steps | Sets `isError: true` and tells the model to call `list_notes` to find valid IDs |
| **State Storage** | Module-level `Map` (loses notes across Worker isolates) | Cloudflare Workers KV (`env.NOTES`), shared across all Worker copies |
