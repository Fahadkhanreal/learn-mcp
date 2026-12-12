Live MCP URL: https://learn-mcp-step-09.fahadkhanreal.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

## What Was Built

- **MCP Apps SDK (`@modelcontextprotocol/ext-apps` v2):**
  - Registered three `ui://` app resources via `registerAppResource` (`mimeType: "text/html;profile=mcp-app"`):
    1. `ui://stockroom/orders-table.html` — interactive orders table with status filter, refresh, and cursor pagination (`list_orders`)
    2. `ui://stockroom/sales-chart.html` — interactive revenue bar chart with Month / Product / Customer switcher (`get_sales_summary`)
    3. `ui://stockroom/order-form.html` — interactive order-entry form calling `create_order` back through the host (`open_order_form`)
- **Fixed Screens + Text Fallback:** Each tool returns both a concise text summary (for non-UI clients) and `structuredContent` + `_meta.ui.resourceUri` so Claude and ChatGPT render the widget in a sandboxed iframe.
- **Neon `step-09` Branch:** Branched from `step-08` so earlier steps stay intact.

## Reflection

- **What I learned:** How `registerAppResource`, `registerAppTool` (`_meta.ui.resourceUri`), and the sandboxed iframe JSON-RPC bridge (`ui/initialize`, `ui/notifications/tool-result`, `tools/call`) let one server render interactive UI in both Claude and ChatGPT.
- **What was hard and how I got past it:** Keeping widgets self-contained (zero external CDNs, dark/light `prefers-color-scheme` CSS, small payload size) so they render reliably inside strict iframe CSPs.
- **What I will learn next on my own:** Exposing reusable procedures as Skills over MCP (`skill://`) in Step 10.
