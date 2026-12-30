Live MCP URL: https://learn-mcp-step-19.fahadkhanreal.workers.dev/mcp

## Step 19: Generative UI Sales Dashboard Summary

- **Composable Approved Widget Library (`src/widgets.ts`)**:
  - Added `KPI_CARDS_HTML` (`ui://stockroom/kpi-cards.html`), `SALES_FORECAST_HTML` (`ui://stockroom/sales-forecast.html`), and `SALES_DASHBOARD_HTML` (`ui://stockroom/sales-dashboard.html`) alongside `orders-table`, `sales-chart`, `order-form`, and `task-status`. All untrusted strings are escaped via `escapeHtml`.
- **Intent-to-UI Mapping (`src/index.ts`)**:
  - Registered `get_sales_kpis`, `get_sales_forecast`, `get_sales_dashboard` (composing from approved sections `kpis`, `top_customers`, `operations`, `forecast`), and the `sales-dashboard-guide` prompt.
  - Feeds live data from Neon Postgres (Forced RLS), `UserState` DO (draft items & recent events), and `sales_reports` Workflows.
- **Retrospective (Generative UI vs Fixed UI)**:
  - Generative UI excels for ad-hoc manager questions ("how did we do last quarter?", "show forecast and top customers") where no single fixed screen fits every question.
  - Fixed widgets (`order-form.html`, `task-status.html`) remain better for repeatable transactional entry where speed and predictability matter.

### Reflection
- **What changed**: Added 3 composable MCP Apps widgets (`kpi-cards`, `sales-forecast`, `sales-dashboard`), 3 intent-driven tools, and the `sales-dashboard-guide` prompt.
- **Why it matters**: Managers get tailored visual answers from plain-language requests without navigating menus, while approved widget schemas keep rendering safe and consistent.
- **Key lesson**: Composing from a bounded library of approved widgets with strict Zod schemas gives the flexibility of generative UI without the security risks of open HTML generation.
