import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import {
  ensureCompanySeeded,
  upsertPolicyDocument,
  withTenantTransaction,
} from "./db";
import {
  embedText,
  formatVectorLiteral,
  POLICY_SIMILARITY_THRESHOLD,
} from "./embeddings";
import { renderConsentPage, renderLoginPage } from "./login-ui";
import {
  ORDER_FORM_HTML,
  ORDER_FORM_URI,
  ORDERS_TABLE_HTML,
  ORDERS_TABLE_URI,
  SALES_CHART_HTML,
  SALES_CHART_URI,
  TASK_STATUS_HTML,
  TASK_STATUS_URI,
  KPI_CARDS_HTML,
  KPI_CARDS_URI,
  SALES_FORECAST_HTML,
  SALES_FORECAST_URI,
  SALES_DASHBOARD_HTML,
  SALES_DASHBOARD_URI,
} from "./widgets";
import {
  getCompanySettings,
  resolveTenantConnection,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
  toTenantEnvelope,
  type TenantContext,
} from "./tenant";
import { UserState } from "./user-state";
import {
  canImportOrders,
  chunkImportRows,
  IMPORT_BATCH_SIZE,
  parseOrderImportCsv,
  processOrderImportBatch,
  type OrderImportBatchMessage,
} from "./imports";
import {
  isApproverRole,
  SalesReportWorkflow,
  type ApprovalEventPayload,
  type SalesReportParams,
} from "./sales-report-workflow";
import { handleMcpTaskJsonRpc, startReportTask } from "./tasks";
import {
  handleMcpEventJsonRpc,
  processOrderEventBatch,
  recordOutboxEventsForOrder,
  validateWebhookUrl,
  type BusinessEventQueueMessage,
} from "./events";
import type { BusinessEventType } from "./user-state";
import {
  hasRequiredScope,
  redactSecrets,
  sealRequestState,
  validateTokenClaims,
  verifySealedRequestState,
  writeAuditLog,
} from "./security";
import { logStructured, traceToolCall } from "./observability";

export { UserState, SalesReportWorkflow };
import {
  buildCompanyPlaybookSkill,
  buildTenantSkillCatalog,
  getOrCreateCompanyPlaybook,
  SHARED_MONTHLY_REVIEW_SKILL,
} from "./skills";

export interface Env {
  DB: D1Database;
  USER_STATE: DurableObjectNamespace<UserState>;
  ORDER_IMPORT_QUEUE?: Queue<OrderImportBatchMessage>;
  ORDER_EVENT_QUEUE?: Queue<BusinessEventQueueMessage>;
  SALES_REPORT_WORKFLOW?: Workflow<SalesReportParams>;
  AI?: Ai;
  SETTINGS?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

const OrderStatusSchema = z.enum(["pending", "completed", "cancelled"]);
const SummaryGroupBySchema = z.enum(["month", "product", "customer"]);

interface OrderCursor {
  orderDate: string;
  orderId: string;
}

function encodeCursor(cursor: OrderCursor): string {
  return btoa(JSON.stringify(cursor));
}

function decodeCursor(raw?: string): OrderCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(atob(raw)) as Partial<OrderCursor>;
    if (
      typeof parsed.orderDate === "string" &&
      typeof parsed.orderId === "string"
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
    return null;
  } catch {
    return null;
  }
}

function isAdminRole(role: string): boolean {
  return role === "admin" || role === "owner";
}

function getUserStateStub(env: Env, tenant: TenantContext) {
  const name = tenantObjectName(tenant.orgId, "user", tenant.userId);
  return env.USER_STATE.get(env.USER_STATE.idFromName(name));
}

async function enqueueOutboxEvents(
  env: Env,
  tenant: TenantContext,
  events: Awaited<ReturnType<typeof recordOutboxEventsForOrder>>
) {
  if (!env.ORDER_EVENT_QUEUE || events.length === 0) return;
  const envelope = toTenantEnvelope(tenant);
  await env.ORDER_EVENT_QUEUE.sendBatch(
    events.map((event) => ({
      body: { event, tenant: envelope },
    }))
  );
}

async function insertOrderTransactional(
  connStr: string,
  orgId: string,
  input: {
    customerId: string;
    items: Array<{ productId: string; quantity: number }>;
    status: "pending" | "completed" | "cancelled";
  },
  ai?: Ai
) {
  return withTenantTransaction(connStr, orgId, async (client) => {
    await ensureCompanySeeded(client, orgId, ai);

    const cust = await client.query<{ customer_id: string; name: string }>(
      "SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2",
      [orgId, input.customerId]
    );
    if (cust.rowCount === 0) {
      throw new Error(`NOT_FOUND:Customer "${input.customerId}" was not found.`);
    }

    const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    const orderDate = new Date().toISOString().slice(0, 10);

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       VALUES ($1, $2, $3, $4::date, $5)`,
      [orgId, orderId, input.customerId, orderDate, input.status]
    );

    let totalCents = 0;
    for (let i = 0; i < input.items.length; i++) {
      const item = input.items[i];
      const prod = await client.query<{
        product_id: string;
        current_price_cents: number;
      }>(
        "SELECT product_id, current_price_cents FROM products WHERE org_id = $1 AND product_id = $2",
        [orgId, item.productId]
      );
      if (prod.rowCount === 0) {
        throw new Error(`NOT_FOUND:Product "${item.productId}" was not found.`);
      }

      const unitPriceCents = prod.rows[0].current_price_cents;
      totalCents += unitPriceCents * item.quantity;

      await client.query(
        `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orgId, orderId, i + 1, item.productId, item.quantity, unitPriceCents]
      );
    }

    const totalUsd = Number((totalCents / 100).toFixed(2));
    const outboxEvents = await recordOutboxEventsForOrder(client, orgId, {
      orderId,
      customerName: cust.rows[0].name,
      totalUsd,
      status: input.status,
      orderDate,
    });

    return {
      orderId,
      orderDate,
      customerId: input.customerId,
      customerName: cust.rows[0].name,
      status: input.status,
      lineCount: input.items.length,
      totalUsd,
      outboxEvents,
    };
  });
}

function createServer(
  env: Env,
  tenant: TenantContext,
  skillCatalog: SkillCatalog,
  tokenClaims: Record<string, unknown> = {}
): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-19",
    version: "1.0.0",
  });

  // Attach Skills over MCP (io.modelcontextprotocol/skills) with cacheScope: "private"
  skillCatalog.attach(server);

  const connStr = resolveTenantConnection(env, tenant);

  // --- MCP Apps UI Resources (ui://) ---

  registerAppResource(
    server,
    "Stockroom Orders Table",
    ORDERS_TABLE_URI,
    {
      description: "Interactive orders table widget with filtering and pagination.",
    },
    async () => ({
      contents: [
        {
          uri: ORDERS_TABLE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDERS_TABLE_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Sales Chart",
    SALES_CHART_URI,
    {
      description: "Interactive sales revenue bar chart by month, product, or customer.",
    },
    async () => ({
      contents: [
        {
          uri: SALES_CHART_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: SALES_CHART_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Order Entry Form",
    ORDER_FORM_URI,
    {
      description: "Interactive form to create a new sales order in your company.",
    },
    async () => ({
      contents: [
        {
          uri: ORDER_FORM_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: ORDER_FORM_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Task Status",
    TASK_STATUS_URI,
    {
      description: "Interactive progress and summary widget for background sales report tasks.",
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
        },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Sales KPIs",
    KPI_CARDS_URI,
    { description: "KPI summary cards for revenue, order count, draft items, and recent events." },
    async () => ({
      contents: [
        { uri: KPI_CARDS_URI, mimeType: RESOURCE_MIME_TYPE, text: KPI_CARDS_HTML },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Sales Forecast",
    SALES_FORECAST_URI,
    { description: "Monthly actuals and projected sales forecast bar chart." },
    async () => ({
      contents: [
        { uri: SALES_FORECAST_URI, mimeType: RESOURCE_MIME_TYPE, text: SALES_FORECAST_HTML },
      ],
    })
  );

  registerAppResource(
    server,
    "Stockroom Intent-Driven Sales Dashboard",
    SALES_DASHBOARD_URI,
    { description: "Composable sales dashboard tailored to the user's intent." },
    async () => ({
      contents: [
        { uri: SALES_DASHBOARD_URI, mimeType: RESOURCE_MIME_TYPE, text: SALES_DASHBOARD_HTML },
      ],
    })
  );

  server.registerPrompt(
    "sales-dashboard-guide",
    {
      title: "Sales Dashboard Intent Guide",
      description: "Guide for mapping plain-language manager questions to the approved Stockroom widgets.",
    },
    async () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              "Choose the right widget for the user's intent:",
              "- Executive KPIs / 'how are we doing?': call get_sales_kpis (KPI Cards widget).",
              "- Forecast / 'sales forecast for next quarter': call get_sales_forecast (Sales Forecast widget).",
              "- Broad overview / 'how did we do last quarter?': call get_sales_dashboard with the requested sections (Sales Dashboard widget).",
              "- Detailed orders list or chart: use list_orders or get_sales_summary.",
            ].join("\n"),
          },
        },
      ],
    })
  );

  registerAppTool(
    server,
    "get_sales_kpis",
    {
      title: "Get Sales KPIs",
      description:
        "Show live KPI summary cards (total revenue, order count, average order value, draft items, recent events) for your company.",
      inputSchema: z.object({
        periodDays: z.number().int().min(1).max(3650).default(90),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: KPI_CARDS_URI } },
    },
    async ({ periodDays }) =>
      traceToolCall(tenant, "get_sales_kpis", async () => {
        const connStr = resolveTenantConnection(env, tenant);
        const stats = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);
          const res = await client.query<{
            order_count: string;
            revenue_cents: string;
          }>(
            `SELECT COUNT(DISTINCT o.order_id)::text AS order_count,
                    COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS revenue_cents
             FROM orders o
             LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1
               AND o.status <> 'cancelled'
               AND o.order_date >= (CURRENT_DATE - ($2::int * INTERVAL '1 day'))`,
            [tenant.orgId, periodDays]
          );
          return res.rows[0];
        });

        const orderCount = Number(stats?.order_count ?? 0);
        const revenueUsd = Number((Number(stats?.revenue_cents ?? 0) / 100).toFixed(2));
        const avgUsd = orderCount > 0 ? Number((revenueUsd / orderCount).toFixed(2)) : 0;

        const stub = getUserStateStub(env, tenant);
        const [draft, recentEvents] = await Promise.all([
          stub.viewDraft(),
          stub.listRecentEvents(5),
        ]);

        const payload = {
          title: `Sales KPIs (Last ${periodDays} Days)`,
          cards: [
            { label: "Total Revenue", value: `$${revenueUsd.toFixed(2)}` },
            { label: "Orders", value: String(orderCount) },
            { label: "Avg Order Value", value: `$${avgUsd.toFixed(2)}` },
            { label: "Draft Items", value: String(draft?.items.length ?? 0) },
            { label: "Recent Events", value: String(recentEvents.length) },
          ],
          note: `Company: ${tenant.orgId}`,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      })
  );

  registerAppTool(
    server,
    "get_sales_forecast",
    {
      title: "Get Sales Forecast",
      description:
        "Show monthly historical revenue and a 3-month projected run-rate forecast in the Sales Forecast widget.",
      inputSchema: z.object({
        monthsAhead: z.number().int().min(1).max(6).default(3),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: SALES_FORECAST_URI } },
    },
    async ({ monthsAhead }) =>
      traceToolCall(tenant, "get_sales_forecast", async () => {
        const connStr = resolveTenantConnection(env, tenant);
        const monthly = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);
          const res = await client.query<{ month: string; cents: string }>(
            `SELECT to_char(o.order_date, 'YYYY-MM') AS month,
                    COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS cents
             FROM orders o
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status <> 'cancelled'
             GROUP BY 1
             ORDER BY 1 ASC
             LIMIT 12`,
            [tenant.orgId]
          );
          return res.rows;
        });

        const actuals = monthly.map((m) => ({
          label: m.month,
          revenueUsd: Number((Number(m.cents) / 100).toFixed(2)),
          kind: "actual" as const,
        }));
        const avgMonthly =
          actuals.length > 0
            ? actuals.reduce((acc, a) => acc + a.revenueUsd, 0) / actuals.length
            : 0;

        const now = new Date();
        const forecast = Array.from({ length: monthsAhead }, (_, idx) => {
          const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + idx + 1, 1));
          const label = d.toISOString().slice(0, 7);
          return {
            label,
            revenueUsd: Number((avgMonthly * (1 + 0.05 * (idx + 1))).toFixed(2)),
            kind: "forecast" as const,
          };
        });

        const payload = {
          title: `Sales Forecast (+${monthsAhead} Months)`,
          summaryText: `Based on ${actuals.length} historical month(s), average monthly run-rate is $${avgMonthly.toFixed(2)}.`,
          points: [...actuals, ...forecast],
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      })
  );

  registerAppTool(
    server,
    "get_sales_dashboard",
    {
      title: "Get Intent-Driven Sales Dashboard",
      description:
        "Compose a custom sales dashboard from approved sections (kpis, top_customers, operations, forecast) tailored to the manager's question.",
      inputSchema: z.object({
        intent: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .describe("Plain-language question or goal (e.g. 'how did we do last quarter?')."),
        sections: z
          .array(z.enum(["kpis", "top_customers", "operations", "forecast"]))
          .min(1)
          .default(["kpis", "top_customers", "operations"]),
        periodDays: z.number().int().min(1).max(3650).default(90),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: SALES_DASHBOARD_URI } },
    },
    async ({ intent, sections, periodDays }) =>
      traceToolCall(tenant, "get_sales_dashboard", async () => {
        const connStr = resolveTenantConnection(env, tenant);
        const data = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);
          const totals = await client.query<{ orders: string; cents: string }>(
            `SELECT COUNT(DISTINCT o.order_id)::text AS orders,
                    COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS cents
             FROM orders o
             LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status <> 'cancelled'
               AND o.order_date >= (CURRENT_DATE - ($2::int * INTERVAL '1 day'))`,
            [tenant.orgId, periodDays]
          );
          const topCust = await client.query<{ name: string; cents: string }>(
            `SELECT c.name, COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS cents
             FROM orders o
             JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status <> 'cancelled'
             GROUP BY c.name
             ORDER BY SUM(oi.quantity * oi.unit_price_cents) DESC
             LIMIT 5`,
            [tenant.orgId]
          );
          const recentJobs = await client.query<{ report_id: string; status: string }>(
            `SELECT report_id, status FROM sales_reports WHERE org_id = $1 ORDER BY updated_at DESC LIMIT 3`,
            [tenant.orgId]
          );
          return {
            orders: Number(totals.rows[0]?.orders ?? 0),
            revenueUsd: Number((Number(totals.rows[0]?.cents ?? 0) / 100).toFixed(2)),
            topCustomers: topCust.rows,
            recentReports: recentJobs.rows,
          };
        });

        const stub = getUserStateStub(env, tenant);
        const [draft, events] = await Promise.all([
          stub.viewDraft(),
          stub.listRecentEvents(3),
        ]);

        const kpis = sections.includes("kpis")
          ? [
              { label: "Revenue", value: `$${data.revenueUsd.toFixed(2)}` },
              { label: "Orders", value: String(data.orders) },
              { label: "Draft Items", value: String(draft?.items.length ?? 0) },
            ]
          : [];

        const builtSections: Array<{ heading: string; items: string[] }> = [];
        if (sections.includes("top_customers")) {
          builtSections.push({
            heading: "Top Customers",
            items: data.topCustomers.map(
              (c) => `${c.name}: $${(Number(c.cents) / 100).toFixed(2)}`
            ),
          });
        }
        if (sections.includes("operations")) {
          builtSections.push({
            heading: "Live Operations (DO, Workflows & Events)",
            items: [
              `Active draft items: ${draft?.items.length ?? 0}`,
              `Recent reports: ${data.recentReports.map((r) => `${r.report_id} (${r.status})`).join(", ") || "none"}`,
              `Recent events: ${events.length}`,
            ],
          });
        }
        if (sections.includes("forecast")) {
          const monthlyEst = periodDays > 0 ? (data.revenueUsd / periodDays) * 30 : data.revenueUsd;
          builtSections.push({
            heading: "30-Day Run-Rate Projection",
            items: [`Estimated next 30 days: $${monthlyEst.toFixed(2)}`],
          });
        }

        const payload = {
          title: `Sales Dashboard (${tenant.orgId})`,
          intentSummary: `Intent: "${intent}" (last ${periodDays} days)`,
          kpis,
          sections: builtSections,
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
        };
      })
  );

  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report (Task)",
      description:
        "Start a sales report as an MCP Task backed by a durable Workflow. Returns a taskId immediately and renders the TaskStatus widget.",
      inputSchema: z.object({
        periodDays: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .default(365)
          .describe("Number of days of sales history to include (1-3650, default 365)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ periodDays }) => {
      if (!env.SALES_REPORT_WORKFLOW) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Sales report Workflow is not configured on this environment.",
            },
          ],
        };
      }

      const rate = await getUserStateStub(env, tenant).checkAndIncrementRateLimit(20);
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit} write calls/min). Try again in ${rate.resetInSeconds}s.`,
            },
          ],
        };
      }

      const task = await startReportTask(env, tenant, periodDays);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(task, null, 2),
          },
        ],
        structuredContent: {
          taskId: task.taskId,
          status: task.status,
          statusMessage: task.statusMessage,
          progressPct: task._meta?.progressPct ?? 10,
          currentStep: task._meta?.currentStep ?? "queued",
        },
      };
    }
  );

  // --- Sales Data Tools (routed by tenant tier + Forced RLS) ---

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders",
      description:
        "List sales orders for your company with optional status or customer filters and cursor pagination. Renders an interactive orders table in the chat.",
      inputSchema: z.object({
        status: OrderStatusSchema.optional().describe(
          "Optional order status filter: pending, completed, or cancelled."
        ),
        customerId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional customer ID (e.g. 'cust-ali')."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(10)
          .describe("Page size (1-50, default 10)."),
        cursor: z
          .string()
          .optional()
          .describe("Pagination cursor from a previous list_orders response."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
    },
    async ({ status, customerId, limit, cursor }) => {
      const parsedCursor = decodeCursor(cursor);
      if (cursor && !parsedCursor) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Invalid pagination cursor. Omit cursor to start from the first page.",
            },
          ],
        };
      }

      const page = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);

          const conditions: string[] = ["o.org_id = $1"];
          const params: unknown[] = [tenant.orgId];

          if (status) {
            params.push(status);
            conditions.push(`o.status = $${params.length}`);
          }
          if (customerId) {
            params.push(customerId);
            conditions.push(`o.customer_id = $${params.length}`);
          }
          if (parsedCursor) {
            params.push(parsedCursor.orderDate, parsedCursor.orderId);
            conditions.push(
              `(o.order_date, o.order_id) < ($${params.length - 1}::date, $${params.length})`
            );
          }

          params.push(limit + 1);
          const sql = `
            SELECT o.order_id,
                   o.order_date::text AS order_date,
                   o.status,
                   cu.customer_id,
                   cu.name AS customer_name,
                   COUNT(oi.line_number)::int AS line_count,
                   ROUND(COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0) / 100.0, 2)::float8 AS total_usd
            FROM orders o
            JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
            LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE ${conditions.join(" AND ")}
            GROUP BY o.order_id, o.order_date, o.status, cu.customer_id, cu.name
            ORDER BY o.order_date DESC, o.order_id DESC
            LIMIT $${params.length}
          `;

          const res = await client.query<{
            order_id: string;
            order_date: string;
            status: string;
            customer_id: string;
            customer_name: string;
            line_count: number;
            total_usd: number;
          }>(sql, params);

          const hasMore = res.rows.length > limit;
          const orders = hasMore ? res.rows.slice(0, limit) : res.rows;
          const last = orders[orders.length - 1];
          const nextCursor =
            hasMore && last
              ? encodeCursor({
                  orderDate: last.order_date,
                  orderId: last.order_id,
                })
              : null;

          return { orders, nextCursor };
        }
      );

      const text =
        page.orders.length === 0
          ? "No matching orders found."
          : `Found ${page.orders.length} order(s) (tier: ${tenant.tier}):\n` +
            page.orders
              .map(
                (o) =>
                  `- ${o.order_id} (${o.order_date}) | ${o.customer_name} | ${o.status} | $${o.total_usd}`
              )
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: page,
      };
    }
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize your company's sales revenue and order counts grouped by month, product, or customer. Renders an interactive sales chart in the chat.",
      inputSchema: z.object({
        groupBy: SummaryGroupBySchema.default("month").describe(
          "Dimension to summarize by: month, product, or customer."
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
    },
    async ({ groupBy }) => {
      const rows = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);

          if (groupBy === "product") {
            const res = await client.query(
              `SELECT p.product_id,
                      p.name AS product_name,
                      SUM(oi.quantity)::int AS units_sold,
                      ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float8 AS revenue_usd
               FROM order_items oi
               JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
               JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1 AND o.status <> 'cancelled'
               GROUP BY p.product_id, p.name
               ORDER BY revenue_usd DESC`,
              [tenant.orgId]
            );
            return res.rows;
          }

          if (groupBy === "customer") {
            const res = await client.query(
              `SELECT cu.customer_id,
                      cu.name AS customer_name,
                      cu.city,
                      COUNT(DISTINCT o.order_id)::int AS orders_count,
                      ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float8 AS revenue_usd
               FROM customers cu
               JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
               JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE cu.org_id = $1 AND o.status <> 'cancelled'
               GROUP BY cu.customer_id, cu.name, cu.city
               ORDER BY revenue_usd DESC`,
              [tenant.orgId]
            );
            return res.rows;
          }

          const res = await client.query(
            `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                    COUNT(DISTINCT o.order_id)::int AS orders_count,
                    ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2)::float8 AS revenue_usd
             FROM orders o
             JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
             WHERE o.org_id = $1 AND o.status <> 'cancelled'
             GROUP BY 1
             ORDER BY 1 ASC`,
            [tenant.orgId]
          );
          return res.rows;
        }
      );

      return {
        content: [
          {
            type: "text",
            text: `Sales summary by ${groupBy}:\n${JSON.stringify(rows, null, 2)}`,
          },
        ],
        structuredContent: { groupBy, rows },
      };
    }
  );

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Entry Form",
      description:
        "Open an interactive order-entry form widget in the chat so the user can pick a customer, product, and quantity and submit a new sales order.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: "Opened the interactive Stockroom order-entry form.",
        },
      ],
      structuredContent: { ready: true },
    })
  );

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new sales order with one or more line items in a single atomic transaction, scoped to your company and its settings.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .describe("Existing customer ID in your company (e.g. 'cust-ali')."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .trim()
                .min(1)
                .describe("Product ID (e.g. 'prod-basmati-rice-5kg')."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(1000)
                .describe("Quantity ordered (1-1000)."),
            })
          )
          .min(1)
          .max(20)
          .describe("One or more order line items."),
        status: OrderStatusSchema.default("pending").describe(
          "Initial order status (default: pending)."
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, items, status }) =>
      traceToolCall(tenant, "create_order", async () => {
      const userState = getUserStateStub(env, tenant);
      const rate = await userState.checkAndIncrementRateLimit();
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit} write calls/min). Try again in ${rate.resetInSeconds} second(s).`,
            },
          ],
        };
      }

      const settings = await getCompanySettings(env, tenant.orgId);
      if (!hasRequiredScope(tokenClaims, "notes:write")) {
        await writeAuditLog(env, tenant, {
          toolName: "create_order",
          outcome: "denied",
          summary: "Missing notes:write scope.",
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Insufficient scope: notes:write is required to create orders.",
            },
          ],
        };
      }
      if (!settings.allowOrderCreation) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Order creation is currently disabled in your company settings.",
            },
          ],
        };
      }
      if (items.length > settings.maxOrderItems) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Order exceeds your company limit of ${settings.maxOrderItems} line items.`,
            },
          ],
        };
      }

      try {
        const { outboxEvents, ...created } = await insertOrderTransactional(
          connStr,
          tenant.orgId,
          { customerId, items, status },
          env.AI
        );
        await enqueueOutboxEvents(env, tenant, outboxEvents);

        return {
          content: [
            {
              type: "text",
              text: `Created order ${created.orderId} for ${created.customerName} (${created.lineCount} item(s), total $${created.totalUsd}, status: ${created.status}).`,
            },
          ],
          structuredContent: { order: created },
        };
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Failed to create order.";
        if (msg.startsWith("NOT_FOUND:")) {
          return {
            isError: true,
            content: [{ type: "text", text: msg.slice("NOT_FOUND:".length) }],
          };
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Could not create order. Check inputs and try again.",
            },
          ],
        };
      }
    })
  );

  // --- Durable Object Draft Order Tools (per-user strongly consistent state) ---

  server.registerTool(
    "add_to_draft",
    {
      title: "Add Item to Draft Order",
      description:
        "Add a product and quantity to your personal draft order stored in a Durable Object. Drafts persist across messages for 24 hours.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Customer ID for the draft (e.g. 'cust-ali')."),
        productId: z
          .string()
          .trim()
          .min(1)
          .describe("Product ID to add (e.g. 'prod-basmati-rice-5kg')."),
        quantity: z.number().int().min(1).max(1000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, productId, quantity }) => {
      const userState = getUserStateStub(env, tenant);
      const rate = await userState.checkAndIncrementRateLimit();
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit}/min). Wait ${rate.resetInSeconds}s before editing your draft.`,
            },
          ],
        };
      }

      const draft = await userState.addToDraft({
        customerId,
        productId,
        quantity,
      });

      return {
        content: [
          {
            type: "text",
            text: `Updated draft (${draft.items.length} line item(s), customer: ${draft.customerId ?? "not set yet"}).`,
          },
        ],
        structuredContent: { draft, rateRemaining: rate.remaining },
      };
    }
  );

  server.registerTool(
    "view_draft",
    {
      title: "View Draft Order",
      description: "View your current draft order stored in your UserState Durable Object.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const userState = getUserStateStub(env, tenant);
      const draft = await userState.viewDraft();
      return {
        content: [
          {
            type: "text",
            text: draft
              ? `Current draft (customer: ${draft.customerId ?? "none"}):\n${JSON.stringify(draft.items, null, 2)}`
              : "Your draft order is currently empty.",
          },
        ],
        structuredContent: { draft },
      };
    }
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard your current draft order. Requires confirmationState from a prior confirmation prompt.",
      inputSchema: z.object({
        confirmationState: z
          .string()
          .optional()
          .describe("Sealed confirmation token returned by the first clear_draft call."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmationState }) => {
      const argsForSeal = { action: "clear_draft" };
      if (!confirmationState) {
        const sealed = await sealRequestState(env.BETTER_AUTH_SECRET, {
          orgId: tenant.orgId,
          userId: tenant.userId,
          tool: "clear_draft",
          args: argsForSeal,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  status: "input_required",
                  message:
                    "Clearing your draft order is irreversible. Call clear_draft again with this sealed confirmationState to proceed.",
                  confirmationState: sealed,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      const check = await verifySealedRequestState(
        env.BETTER_AUTH_SECRET,
        confirmationState,
        {
          orgId: tenant.orgId,
          userId: tenant.userId,
          tool: "clear_draft",
          args: argsForSeal,
        }
      );
      if (!check.valid) {
        await writeAuditLog(env, tenant, {
          toolName: "clear_draft",
          outcome: "denied",
          summary: check.reason ?? "Invalid confirmation state.",
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Confirmation refused: ${check.reason ?? "invalid state"}`,
            },
          ],
        };
      }

      const userState = getUserStateStub(env, tenant);
      await userState.clearDraft();
      await writeAuditLog(env, tenant, {
        toolName: "clear_draft",
        outcome: "allowed",
        summary: "Cleared draft order after sealed confirmation.",
      });
      return {
        content: [{ type: "text", text: "Cleared your draft order." }],
        structuredContent: { cleared: true },
      };
    }
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Submit your current draft order into Neon Postgres as a real order and clear the draft.",
      inputSchema: z.object({
        customerId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional customer ID if not already set on the draft."),
        status: OrderStatusSchema.default("pending"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, status }) => {
      const userState = getUserStateStub(env, tenant);
      const rate = await userState.checkAndIncrementRateLimit();
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit}/min). Try again in ${rate.resetInSeconds}s.`,
            },
          ],
        };
      }

      const draft = await userState.viewDraft();
      if (!draft || draft.items.length === 0) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Your draft is empty. Call add_to_draft first before submitting.",
            },
          ],
        };
      }

      const resolvedCustomerId = customerId ?? draft.customerId;
      if (!resolvedCustomerId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Customer ID is missing. Provide customerId in submit_draft or add_to_draft.",
            },
          ],
        };
      }

      try {
        const { outboxEvents, ...created } = await insertOrderTransactional(
          connStr,
          tenant.orgId,
          {
            customerId: resolvedCustomerId,
            items: draft.items,
            status,
          },
          env.AI
        );
        await userState.clearDraft();
        await enqueueOutboxEvents(env, tenant, outboxEvents);
        return {
          content: [
            {
              type: "text",
              text: `Submitted draft as order ${created.orderId} for ${created.customerName} ($${created.totalUsd}).`,
            },
          ],
          structuredContent: { order: created },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to submit draft.";
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: msg.startsWith("NOT_FOUND:")
                ? msg.slice("NOT_FOUND:".length)
                : "Could not submit draft order.",
            },
          ],
        };
      }
    }
  );

  // --- Background Order Import Tools (Cloudflare Queues) ---

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders",
      description:
        "Queue a CSV of historical orders (columns: customer_id,product_id,quantity[,status]) for background import into your company. Returns an importId immediately so you can poll get_import_status.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(1)
          .describe(
            "CSV text with header customer_id,product_id,quantity[,status] (max 100 KB / 1000 rows)."
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }) => {
      if (!canImportOrders(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Your role (${tenant.role}) is not permitted to import orders.`,
            },
          ],
        };
      }

      if (!env.ORDER_IMPORT_QUEUE) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Order import queue is not configured on this environment.",
            },
          ],
        };
      }

      const rate = await getUserStateStub(env, tenant).checkAndIncrementRateLimit(20);
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit} write calls/min). Try again in ${rate.resetInSeconds}s.`,
            },
          ],
        };
      }

      let rows;
      try {
        rows = parseOrderImportCsv(csv);
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : "Invalid CSV input.",
            },
          ],
        };
      }

      const importId = `IMP-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const connStr = resolveTenantConnection(env, tenant);
      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `INSERT INTO imports (org_id, import_id, created_by_user_id, status, total_rows)
           VALUES ($1, $2, $3, 'queued', $4)`,
          [tenant.orgId, importId, tenant.userId, rows.length]
        );
      });

      const batches = chunkImportRows(rows, IMPORT_BATCH_SIZE);
      const envelope = toTenantEnvelope(tenant);
      await env.ORDER_IMPORT_QUEUE.sendBatch(
        batches.map((batchRows) => ({
          body: {
            importId,
            tenant: envelope,
            rows: batchRows,
          },
        }))
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                importId,
                status: "queued",
                totalRows: rows.length,
                batchesQueued: batches.length,
                nextStep: `Call get_import_status with importId "${importId}" to track progress and any failed rows.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Import Status",
      description:
        "Check progress, completed row count, and any per-row failure reasons for a bulk order import you started.",
      inputSchema: z.object({
        importId: z
          .string()
          .trim()
          .min(1)
          .describe("The importId returned by bulk_import_orders."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      const connStr = resolveTenantConnection(env, tenant);
      const result = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        const imp = await client.query<{
          import_id: string;
          status: string;
          total_rows: number;
          done_rows: number;
          failed_rows: number;
          refusal_reason: string | null;
          updated_at: string;
        }>(
          `SELECT import_id, status, total_rows, done_rows, failed_rows, refusal_reason, updated_at
           FROM imports
           WHERE org_id = $1 AND import_id = $2 AND created_by_user_id = $3`,
          [tenant.orgId, importId, tenant.userId]
        );

        if (imp.rowCount === 0) {
          return null;
        }

        const failures = await client.query<{
          row_number: number;
          reason: string;
          raw_row: string;
        }>(
          `SELECT row_number, reason, raw_row
           FROM import_failures
           WHERE org_id = $1 AND import_id = $2
           ORDER BY row_number ASC
           LIMIT 20`,
          [tenant.orgId, importId]
        );

        const row = imp.rows[0];
        return {
          importId: row.import_id,
          status: row.status,
          finished:
            row.status === "completed" ||
            row.status === "completed_with_errors" ||
            row.status === "refused",
          totalRows: row.total_rows,
          doneRows: row.done_rows,
          failedRows: row.failed_rows,
          refusalReason: row.refusal_reason,
          updatedAt: row.updated_at,
          failuresShown: failures.rows.length,
          sampleFailures: failures.rows.map((f) => ({
            rowNumber: f.row_number,
            reason: f.reason,
            rawRow: f.raw_row,
          })),
        };
      });

      if (!result) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Import "${importId}" was not found for your account in this company.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }
  );

  // --- Durable Sales Report Workflow Tools (Cloudflare Workflows) ---

  server.registerTool(
    "start_sales_report",
    {
      title: "Start Sales Report",
      description:
        "Start a durable background sales report Workflow for your company over the requested number of days. Returns a runId immediately so you can track it with get_report_status and approve it with approve_report.",
      inputSchema: z.object({
        periodDays: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .default(365)
          .describe("Number of days of sales history to include (1-3650, default 365)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ periodDays }) => {
      if (!env.SALES_REPORT_WORKFLOW) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Sales report Workflow is not configured on this environment.",
            },
          ],
        };
      }

      const rate = await getUserStateStub(env, tenant).checkAndIncrementRateLimit(20);
      if (!rate.allowed) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Rate limit exceeded (${rate.limit} write calls/min). Try again in ${rate.resetInSeconds}s.`,
            },
          ],
        };
      }

      const reportId = `RPT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const connStr = resolveTenantConnection(env, tenant);
      await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        await client.query(
          `INSERT INTO sales_reports (
             org_id, report_id, created_by_user_id, period_days, current_step, status
           )
           VALUES ($1, $2, $3, $4, 'queued', 'running')
           ON CONFLICT (org_id, report_id) DO NOTHING`,
          [tenant.orgId, reportId, tenant.userId, periodDays]
        );
      });

      const instance = await env.SALES_REPORT_WORKFLOW.create({
        id: reportId,
        params: {
          reportId,
          periodDays,
          tenant: toTenantEnvelope(tenant),
        },
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                runId: instance.id,
                status: "running",
                periodDays,
                nextStep: `Call get_report_status with runId "${instance.id}" to check progress and wait for manager approval.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get Report Status",
      description:
        "Check the current step, status, and summary of a sales report Workflow run belonging to your company.",
      inputSchema: z.object({
        runId: z
          .string()
          .trim()
          .min(1)
          .describe("The runId returned by start_sales_report."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      const connStr = resolveTenantConnection(env, tenant);
      const report = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        const res = await client.query<{
          report_id: string;
          created_by_user_id: string;
          period_days: number;
          current_step: string;
          status: string;
          total_orders: number;
          total_revenue_usd: string;
          summary_json: unknown;
          approved_by_user_id: string | null;
          refusal_reason: string | null;
          error_message: string | null;
          published_at: string | null;
          updated_at: string;
        }>(
          `SELECT report_id, created_by_user_id, period_days, current_step, status,
                  total_orders, total_revenue_usd, summary_json,
                  approved_by_user_id, refusal_reason, error_message, published_at, updated_at
           FROM sales_reports
           WHERE org_id = $1 AND report_id = $2`,
          [tenant.orgId, runId]
        );
        return res.rows[0] ?? null;
      });

      if (!report) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Sales report run "${runId}" was not found in your company.`,
            },
          ],
        };
      }

      let workflowStatus: string | undefined;
      if (env.SALES_REPORT_WORKFLOW) {
        try {
          const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
          const wfState = await instance.status();
          workflowStatus = wfState.status;
        } catch {
          // Instance state may not exist yet or in unit tests
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                runId: report.report_id,
                status: report.status,
                workflowStatus,
                currentStep: report.current_step,
                periodDays: report.period_days,
                totalOrders: report.total_orders,
                totalRevenueUsd: Number(report.total_revenue_usd),
                approvedByUserId: report.approved_by_user_id,
                refusalReason: report.refusal_reason,
                errorMessage: report.error_message,
                publishedAt: report.published_at,
                updatedAt: report.updated_at,
                summary:
                  report.status === "waiting_approval" || report.status === "published"
                    ? report.summary_json
                    : undefined,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve Sales Report",
      description:
        "Approve or decline publishing a pending sales report Workflow run for your company. Only company admins or owners may call this.",
      inputSchema: z.object({
        runId: z
          .string()
          .trim()
          .min(1)
          .describe("The runId returned by start_sales_report."),
        approved: z
          .boolean()
          .default(true)
          .describe("True to approve and publish; false to decline."),
        note: z
          .string()
          .trim()
          .max(300)
          .optional()
          .describe("Optional approval or decline note."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ runId, approved, note }) => {
      if (!isApproverRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Only company admins or owners can approve reports (your role: ${tenant.role}).`,
            },
          ],
        };
      }

      if (!env.SALES_REPORT_WORKFLOW) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Sales report Workflow is not configured on this environment.",
            },
          ],
        };
      }

      const connStr = resolveTenantConnection(env, tenant);
      const exists = await withTenantTransaction(connStr, tenant.orgId, async (client) => {
        const res = await client.query<{ status: string }>(
          "SELECT status FROM sales_reports WHERE org_id = $1 AND report_id = $2",
          [tenant.orgId, runId]
        );
        return res.rows[0] ?? null;
      });

      if (!exists) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Sales report run "${runId}" was not found in your company.`,
            },
          ],
        };
      }

      const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
      const payload: ApprovalEventPayload = {
        approvedByUserId: tenant.userId,
        approved,
        note,
      };
      await instance.sendEvent({
        type: "manager-approval",
        payload,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                runId,
                eventSent: "manager-approval",
                approved,
                nextStep: `Call get_report_status with runId "${runId}" to confirm it is published.`,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  // --- Business Events Tools (MCP Events + Fallback) ---

  server.registerTool(
    "list_recent_events",
    {
      title: "List Recent Events",
      description:
        "Return recent business events (order.created, sales.threshold_reached) for your company. Fallback for clients without MCP Events support.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of recent events to return (1-50)."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit }) => {
      const stub = getUserStateStub(env, tenant);
      const [subscription, events] = await Promise.all([
        stub.getEventSubscription(),
        stub.listRecentEvents(limit),
      ]);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                orgId: tenant.orgId,
                subscription,
                count: events.length,
                events,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.registerTool(
    "subscribe_events",
    {
      title: "Subscribe to Business Events",
      description:
        "Subscribe your user in this company to order.created and/or sales.threshold_reached events, optionally with an HTTPS webhook URL.",
      inputSchema: z.object({
        types: z
          .array(z.enum(["order.created", "sales.threshold_reached"]))
          .min(1)
          .default(["order.created", "sales.threshold_reached"])
          .describe("Event types to subscribe to."),
        webhookUrl: z
          .string()
          .trim()
          .optional()
          .describe("Optional public HTTPS webhook URL (no localhost or private IPs)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ types, webhookUrl }) => {
      let validatedUrl: string | undefined;
      if (webhookUrl) {
        try {
          validatedUrl = validateWebhookUrl(webhookUrl).toString();
        } catch (err) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: err instanceof Error ? err.message : "Invalid webhook URL.",
              },
            ],
          };
        }
      }

      const sub = await getUserStateStub(env, tenant).subscribeEvents(
        types as BusinessEventType[],
        validatedUrl
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(sub, null, 2),
          },
        ],
      };
    }
  );

  server.registerTool(
    "unsubscribe_events",
    {
      title: "Unsubscribe from Business Events",
      description: "Remove your active business event subscription for this company.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      await getUserStateStub(env, tenant).unsubscribeEvents();
      return {
        content: [
          {
            type: "text",
            text: "Event subscription removed for your account in this company.",
          },
        ],
      };
    }
  );

  // --- Multi-Tenant Company & Settings Tools ---

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List all companies (organizations) you belong to, along with your role and which company is active for this connection.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const res = await env.DB.prepare(
        `SELECT o.id AS orgId, o.name AS name, o.slug AS slug, m.role AS role
         FROM member m
         JOIN organization o ON o.id = m.organizationId
         WHERE m.userId = ?
         ORDER BY m.createdAt ASC`
      )
        .bind(tenant.userId)
        .all<{ orgId: string; name: string; slug: string; role: string }>();

      const companies = (res.results ?? []).map((c) => ({
        ...c,
        active: c.orgId === tenant.orgId,
      }));

      return {
        content: [
          {
            type: "text",
            text:
              `You belong to ${companies.length} company workspace(s):\n` +
              companies
                .map(
                  (c) =>
                    `- ${c.name} (${c.orgId}) | role: ${c.role}${c.active ? " [ACTIVE]" : ""}`
                )
                .join("\n"),
          },
        ],
        structuredContent: { companies, activeOrgId: tenant.orgId },
      };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read your active company's configuration (isolation tier, currency, maxOrderItems, allowOrderCreation) from tenant-scoped KV.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const settings = await getCompanySettings(env, tenant.orgId);
      if (!hasRequiredScope(tokenClaims, "notes:write")) {
        await writeAuditLog(env, tenant, {
          toolName: "create_order",
          outcome: "denied",
          summary: "Missing notes:write scope.",
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Insufficient scope: notes:write is required to create orders.",
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Settings for company ${tenant.orgId}:\n${JSON.stringify(settings, null, 2)}`,
          },
        ],
        structuredContent: { orgId: tenant.orgId, settings },
      };
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Admin-only tool to update your company's settings (currency, maxOrderItems, allowOrderCreation) in tenant-scoped KV.",
      inputSchema: z.object({
        currency: z.enum(["USD", "PKR"]).optional(),
        maxOrderItems: z.number().int().min(1).max(50).optional(),
        allowOrderCreation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, maxOrderItems, allowOrderCreation }) => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can update company settings.`,
            },
          ],
        };
      }

      const current = await getCompanySettings(env, tenant.orgId);
      const updated = {
        ...current,
        ...(currency !== undefined ? { currency } : {}),
        ...(maxOrderItems !== undefined ? { maxOrderItems } : {}),
        ...(allowOrderCreation !== undefined ? { allowOrderCreation } : {}),
        updatedAt: new Date().toISOString(),
      };

      if (env.SETTINGS) {
        await env.SETTINGS.put(
          tenantKey(tenant.orgId, "settings"),
          JSON.stringify(updated)
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `Updated settings for company ${tenant.orgId}:\n${JSON.stringify(updated, null, 2)}`,
          },
        ],
        structuredContent: { orgId: tenant.orgId, settings: updated },
      };
    }
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "Admin-only tool to list members and roles in your company workspace.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can list company members.`,
            },
          ],
        };
      }

      const result = await env.DB.prepare(
        `SELECT m.userId as userId, u.name as name, u.email as email, m.role as role
         FROM member m
         JOIN user u ON u.id = m.userId
         WHERE m.organizationId = ?
         ORDER BY m.createdAt ASC`
      )
        .bind(tenant.orgId)
        .all<{
          userId: string;
          name: string;
          email: string;
          role: string;
        }>();

      const members = result.results ?? [];
      return {
        content: [
          {
            type: "text",
            text:
              `Company ${tenant.orgId} has ${members.length} member(s):\n` +
              members
                .map((m) => `- ${m.name} (${m.email}) — ${m.role}`)
                .join("\n"),
          },
        ],
        structuredContent: { orgId: tenant.orgId, members },
      };
    }
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Admin-only tool to invite a user by email into your active company with a role (member or admin).",
      inputSchema: z.object({
        email: z.string().trim().email().describe("Email address to invite."),
        role: z.enum(["member", "admin"]).default("member"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can invite members.`,
            },
          ],
        };
      }

      const invitationId = crypto.randomUUID();
      const now = new Date();
      const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

      await env.DB.prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
        .bind(
          invitationId,
          tenant.orgId,
          email.toLowerCase(),
          role,
          expires.toISOString(),
          now.toISOString(),
          tenant.userId
        )
        .run();

      return {
        content: [
          {
            type: "text",
            text: `Invited ${email} to company ${tenant.orgId} as "${role}" (invitation ID: ${invitationId}).`,
          },
        ],
        structuredContent: {
          invitationId,
          orgId: tenant.orgId,
          email: email.toLowerCase(),
          role,
          status: "pending",
        },
      };
    }
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Admin-only tool to remove a member from your active company. Their access ends immediately on the next request.",
      inputSchema: z.object({
        userId: z
          .string()
          .trim()
          .min(1)
          .describe("User ID of the member to remove."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ userId }) => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can remove members.`,
            },
          ],
        };
      }

      if (userId === tenant.userId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Cannot remove yourself from your active company.",
            },
          ],
        };
      }

      const deleted = await env.DB.prepare(
        "DELETE FROM member WHERE organizationId = ? AND userId = ?"
      )
        .bind(tenant.orgId, userId)
        .run();

      if (!deleted.meta.changes) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Member "${userId}" was not found in your company.`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Removed user "${userId}" from company ${tenant.orgId}.`,
          },
        ],
        structuredContent: { removed: true, userId, orgId: tenant.orgId },
      };
    }
  );

  // --- Semantic Search Tools (pgvector + Workers AI bge-m3) ---

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search your company's sales policy documents (discounts, returns, credit terms) by meaning using pgvector. Returns up to 3 cited passages, or abstains when nothing is close enough.",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(2)
          .max(500)
          .describe("Natural-language policy question."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query }) => {
      const queryVec = formatVectorLiteral(await embedText(env.AI, query));

      const matches = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);
          const res = await client.query<{
            document_id: string;
            title: string;
            line_number: number;
            content: string;
            similarity: number;
          }>(
            `SELECT p.document_id,
                    d.title,
                    p.line_number,
                    p.content,
                    ROUND((1 - (p.embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
             FROM policy_passages p
             JOIN policy_documents d
               ON d.org_id = p.org_id AND d.document_id = p.document_id
             WHERE p.org_id = $2
             ORDER BY p.embedding <=> $1::vector ASC
             LIMIT 3`,
            [queryVec, tenant.orgId]
          );
          return res.rows;
        }
      );

      const topSim = matches[0]?.similarity ?? 0;
      if (matches.length === 0 || topSim < POLICY_SIMILARITY_THRESHOLD) {
        return {
          content: [
            {
              type: "text",
              text: "Abstained: Your company's sales policies do not cover this question. Tell the user clearly that the policies do not answer it.",
            },
          ],
          structuredContent: {
            abstained: true,
            threshold: POLICY_SIMILARITY_THRESHOLD,
            topSimilarity: topSim,
            matches: [],
          },
        };
      }

      const cited = matches
        .filter((m) => m.similarity >= POLICY_SIMILARITY_THRESHOLD)
        .map(
          (m) =>
            `- [${m.document_id}:${m.line_number}] (similarity ${m.similarity}): ${m.content}`
        )
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: `Policy matches (cite document and line number):\n${cited}`,
          },
        ],
        structuredContent: {
          abstained: false,
          threshold: POLICY_SIMILARITY_THRESHOLD,
          matches,
        },
      };
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find Products by Meaning",
      description:
        "Find products in your company's catalog by semantic description (e.g. 'something for keeping vaccines cold').",
      inputSchema: z.object({
        query: z
          .string()
          .trim()
          .min(2)
          .max(300)
          .describe("What the customer is looking for."),
        limit: z.number().int().min(1).max(10).default(3),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      const queryVec = formatVectorLiteral(await embedText(env.AI, query));

      const products = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          await ensureCompanySeeded(client, tenant.orgId, env.AI);
          const res = await client.query<{
            product_id: string;
            name: string;
            description: string | null;
            current_price_cents: number;
            similarity: number;
          }>(
            `SELECT product_id,
                    name,
                    description,
                    current_price_cents,
                    ROUND((1 - (embedding <=> $1::vector))::numeric, 4)::float8 AS similarity
             FROM products
             WHERE org_id = $2 AND embedding IS NOT NULL
             ORDER BY embedding <=> $1::vector ASC
             LIMIT $3`,
            [queryVec, tenant.orgId, limit]
          );
          return res.rows;
        }
      );

      return {
        content: [
          {
            type: "text",
            text:
              products.length === 0
                ? "No matching products found."
                : products
                    .map(
                      (p) =>
                        `- ${p.name} (${p.product_id}) — $${(p.current_price_cents / 100).toFixed(2)} | sim ${p.similarity}: ${p.description ?? ""}`
                    )
                    .join("\n"),
          },
        ],
        structuredContent: { products },
      };
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "Admin-only tool to add or replace a company policy document. Splits the text into one passage per line, embeds each line with Workers AI, and stores it under Forced RLS.",
      inputSchema: z.object({
        documentId: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("Document filename/ID (e.g. 'shipping.md')."),
        title: z.string().trim().min(1).max(120),
        content: z
          .string()
          .trim()
          .min(5)
          .max(10000)
          .describe("Policy rules, one rule per line."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can add policy documents.`,
            },
          ],
        };
      }

      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      if (lines.length === 0) {
        return {
          isError: true,
          content: [
            { type: "text", text: "Document content must contain at least one rule line." },
          ],
        };
      }

      const count = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          return upsertPolicyDocument(
            client,
            tenant.orgId,
            documentId,
            title,
            lines,
            env.AI
          );
        }
      );

      return {
        content: [
          {
            type: "text",
            text: `Stored policy "${title}" (${documentId}) with ${count} embedded passage(s).`,
          },
        ],
        structuredContent: { orgId: tenant.orgId, documentId, title, passages: count },
      };
    }
  );

  // --- Skills over MCP Fallback & Playbook Admin Tools ---

  server.registerTool(
    "get_playbook",
    {
      title: "Get Company Sales Playbook",
      description:
        "Fallback tool that returns both the shared monthly-sales-review playbook and your company's customized playbook (targets, discount limit, sign-off rules) for clients that do not load Skills over MCP yet.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const playbook = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => getOrCreateCompanyPlaybook(client, tenant.orgId)
      );

      return {
        content: [
          {
            type: "text",
            text: `${SHARED_MONTHLY_REVIEW_SKILL}\n---\n${buildCompanyPlaybookSkill(playbook)}`,
          },
        ],
        structuredContent: { playbook },
      };
    }
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "Admin-only tool to customize your company's sales playbook (monthly target, discount limit, sign-off rule, and reference notes) served via Skills over MCP.",
      inputSchema: z.object({
        monthlyTargetUsd: z.number().int().min(100).max(10000000).optional(),
        discountLimitPct: z.number().int().min(0).max(50).optional(),
        signoffRule: z.string().trim().min(3).max(500).optional(),
        customNotes: z.string().trim().max(2000).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ monthlyTargetUsd, discountLimitPct, signoffRule, customNotes }) => {
      if (!isAdminRole(tenant.role)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${tenant.role}". Only company admins can update the company playbook.`,
            },
          ],
        };
      }

      const updated = await withTenantTransaction(
        connStr,
        tenant.orgId,
        async (client) => {
          const current = await getOrCreateCompanyPlaybook(client, tenant.orgId);
          const nextTarget = monthlyTargetUsd ?? current.monthly_target_usd;
          const nextDiscount = discountLimitPct ?? current.discount_limit_pct;
          const nextSignoff = signoffRule ?? current.signoff_rule;
          const nextNotes = customNotes ?? current.custom_notes;

          const res = await client.query(
            `UPDATE company_playbooks
             SET monthly_target_usd = $2,
                 discount_limit_pct = $3,
                 signoff_rule = $4,
                 custom_notes = $5,
                 updated_at = NOW()
             WHERE org_id = $1
             RETURNING org_id, monthly_target_usd, discount_limit_pct, signoff_rule, custom_notes, updated_at::text`,
            [tenant.orgId, nextTarget, nextDiscount, nextSignoff, nextNotes]
          );
          return res.rows[0];
        }
      );

      return {
        content: [
          {
            type: "text",
            text: `Updated company playbook for ${tenant.orgId} (target: $${updated.monthly_target_usd}, max discount: ${updated.discount_limit_pct}%).`,
          },
        ],
        structuredContent: { playbook: updated },
      };
    }
  );

  return server;
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const baseUrl = (env.BETTER_AUTH_URL || url.origin).replace(/\/+$/, "");
    const resourceUrl = `${baseUrl}/mcp`;

    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }

    const auth = createAuth({
      DB: env.DB,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: baseUrl,
    });

    if (
      url.pathname === "/.well-known/oauth-protected-resource" ||
      url.pathname === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return withCors(
        Response.json({
          resource: resourceUrl,
          authorization_servers: [baseUrl],
          scopes_supported: [
            "openid",
            "profile",
            "email",
            "offline_access",
            "notes:read",
            "notes:write",
          ],
          bearer_methods_supported: ["header"],
        })
      );
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const res = await oauthProviderAuthServerMetadata(auth)(request);
      return withCors(res);
    }

    if (url.pathname === "/.well-known/openid-configuration") {
      const res = await oauthProviderOpenIdConfigMetadata(auth)(request);
      return withCors(res);
    }

    if (url.pathname === "/login") {
      return renderLoginPage(url.searchParams);
    }

    if (url.pathname === "/consent") {
      return renderConsentPage(url.searchParams);
    }

    if (url.pathname.startsWith("/api/auth")) {
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const tokenCheck = validateTokenClaims(
            claims as Record<string, unknown>,
            baseUrl,
            resourceUrl
          );
          if (!tokenCheck.valid) {
            return Response.json(
              { error: redactSecrets(tokenCheck.reason ?? "Unauthorized") },
              { status: 401 }
            );
          }

          const userId = claims.sub;
          if (!userId) {
            return new Response("Missing token subject", { status: 401 });
          }

          const activeOrgId =
            typeof claims.org_id === "string" ? claims.org_id : undefined;
          const tenant = await resolveTenantContext(env, userId, activeOrgId);
          if (!tenant) {
            return Response.json(
              { error: "User is not a member of any organization." },
              { status: 403 }
            );
          }

          const taskResponse = await handleMcpTaskJsonRpc(req, env, tenant);
          if (taskResponse) {
            return withCors(taskResponse);
          }

          const eventResponse = await handleMcpEventJsonRpc(req, env, tenant);
          if (eventResponse) {
            return withCors(eventResponse);
          }

          logStructured("info", "mcp.request.authenticated", {
            requestId: tenant.requestId,
            orgId: tenant.orgId,
            userId: tenant.userId,
          });

          const connStr = resolveTenantConnection(env, tenant);
          const playbook = await withTenantTransaction(
            connStr,
            tenant.orgId,
            async (client) => getOrCreateCompanyPlaybook(client, tenant.orgId)
          );
          const skillCatalog = await buildTenantSkillCatalog(playbook);

          const handler = createMcpHandler(
            () =>
              createServer(
                env,
                tenant,
                skillCatalog,
                claims as Record<string, unknown>
              ),
            { route: "/mcp" }
          );
          return handler(req, env, ctx);
        },
        { resource: resourceUrl }
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },

  async queue(
    batch: MessageBatch<OrderImportBatchMessage | BusinessEventQueueMessage>,
    env: Env
  ): Promise<void> {
    if (batch.queue.includes("-events-")) {
      await processOrderEventBatch(
        batch as MessageBatch<BusinessEventQueueMessage>,
        env
      );
      return;
    }
    await processOrderImportBatch(
      batch as MessageBatch<OrderImportBatchMessage>,
      env
    );
  },
};
