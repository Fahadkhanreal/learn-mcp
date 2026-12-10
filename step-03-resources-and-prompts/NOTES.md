Live MCP URL: https://learn-mcp-step-03.fahadkhanreal.workers.dev/mcp

# Step 03: Resources and Prompts

## What Was Built

- **Server:** `learn-mcp-step-03` on Cloudflare Workers at `/mcp` (with its own `NOTES` KV namespace).
- **Tools (Model-controlled):** `list_notes`, `get_note`, `create_note`, `delete_note`. `create_note` and `delete_note` call `mcpHandler.notify.resourcesChanged()` so any client holding an open `subscriptions/listen` stream on the same handler receives `notifications/resources/list_changed`.
- **Resources (App/User-controlled):** `ResourceTemplate("note://{id}")` lists all saved notes in `resources/list` and returns the note text in `resources/read`.
- **Prompt (User-controlled):** `summarize_notes` with an optional `tag` argument instructs the model to check attached `note://{id}` resources and call `list_notes`/`get_note`.

## Tool vs. Resource vs. Prompt

| Feature | Primitive | Who Controls It | Why |
| --- | --- | --- | --- |
| `create_note`, `delete_note` | Tool | Model | Side effects / mutations in KV |
| `list_notes`, `get_note` | Tool | Model | Model can autonomously search/fetch notes during reasoning |
| `note://{id}` | Resource | App / User | Read-only reference data the user can explicitly attach to chat |
| `summarize_notes` | Prompt | User | Repeatable user-triggered workflow template |

## Why Prompts Are Rarely Used Today (vs. Step 10 Skills)

- MCP **Prompts** require the user to manually pick them from a slash/menu, load all instructions upfront, and have inconsistent client UI support.
- **Skills over MCP (`skill://`, Step 10)** are exposed as resources/metadata that the **model** discovers and loads on demand when relevant, working consistently without requiring the user to remember a slash command.

## Watching `notifications/resources/list_changed` Locally

1. Start the local server: `npm run dev`
2. Terminal 1 — open a `subscriptions/listen` stream:
   ```bash
   curl -N -X POST http://localhost:8787/mcp \
     -H "Content-Type: application/json" \
     -H "Accept: text/event-stream" \
     -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{"methods":["notifications/resources/list_changed"]}}'
   ```
3. Terminal 2 — call `create_note` while Terminal 1 is open:
   ```bash
   curl -X POST http://localhost:8787/mcp \
     -H "Content-Type: application/json" \
     -H "Accept: application/json, text/event-stream" \
     -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Stream Test","content":"Testing list_changed notification","category":"general"}}}'
   ```

## Reflection

- **What I learned:** The difference between Tools (model-controlled), Resources (app/user-controlled), and Prompts (user-controlled), plus how `mcpHandler.notify.resourcesChanged()` emits `list_changed` notifications.
- **What was hard and how I got past it:** Understanding why stateless `list_changed` notifications only reach clients connected to the same Worker isolate/stream.
- **What I will learn next on my own:** Adding Better Auth, D1, and multi-tenant organization sign-in in Step 04.
