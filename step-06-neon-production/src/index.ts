import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import { createAuth } from "./auth";
import { ensureCompanySeeded, withTenantTransaction } from "./db";
import { renderConsentPage, renderLoginPage } from "./login-ui";

export interface Env {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export interface CallerIdentity {
  userId: string;
  orgId: string;
  role: string;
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

function getConnectionString(env: Env): string {
  const conn = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!conn) {
    throw new Error("Neither HYPERDRIVE nor DATABASE_URL is configured.");
  }
  return conn;
}

async function resolveCallerIdentity(
  db: D1Database,
  userId: string
): Promise<CallerIdentity | null> {
  const row = await db
    .prepare(
      "SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
    )
    .bind(userId)
    .first<{ organizationId: string; role: string }>();

  if (!row) return null;
  return { userId, orgId: row.organizationId, role: row.role };
}

function createServer(env: Env, caller: CallerIdentity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  const connStr = getConnectionString(env);

  server.registerTool(
    "list_orders",
    {
      title: "List Orders",
      description:
        "List sales orders for your company with optional status or customer filters and cursor pagination. Enforced by Postgres Row-Level Security.",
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
        caller.orgId,
        async (client) => {
          await ensureCompanySeeded(client, caller.orgId);

          const conditions: string[] = ["o.org_id = $1"];
          const params: unknown[] = [caller.orgId];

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
          : `Found ${page.orders.length} order(s):\n` +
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

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize your company's sales revenue and order counts grouped by month, product, or customer.",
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
    },
    async ({ groupBy }) => {
      const rows = await withTenantTransaction(
        connStr,
        caller.orgId,
        async (client) => {
          await ensureCompanySeeded(client, caller.orgId);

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
              [caller.orgId]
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
              [caller.orgId]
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
            [caller.orgId]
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

  server.registerTool(
    "create_order",
    {
      title: "Create Sales Order",
      description:
        "Create a new sales order with one or more line items in a single atomic transaction, scoped to your company.",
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
    async ({ customerId, items, status }) => {
      try {
        const created = await withTenantTransaction(
          connStr,
          caller.orgId,
          async (client) => {
            await ensureCompanySeeded(client, caller.orgId);

            // Identical not-found error regardless of whether ID exists in another tenant
            const cust = await client.query<{ customer_id: string; name: string }>(
              "SELECT customer_id, name FROM customers WHERE org_id = $1 AND customer_id = $2",
              [caller.orgId, customerId]
            );
            if (cust.rowCount === 0) {
              throw new Error(`NOT_FOUND:Customer "${customerId}" was not found.`);
            }

            const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
            const orderDate = new Date().toISOString().slice(0, 10);

            await client.query(
              `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
               VALUES ($1, $2, $3, $4::date, $5)`,
              [caller.orgId, orderId, customerId, orderDate, status]
            );

            let totalCents = 0;
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              const prod = await client.query<{
                product_id: string;
                current_price_cents: number;
              }>(
                "SELECT product_id, current_price_cents FROM products WHERE org_id = $1 AND product_id = $2",
                [caller.orgId, item.productId]
              );
              if (prod.rowCount === 0) {
                throw new Error(
                  `NOT_FOUND:Product "${item.productId}" was not found.`
                );
              }

              const unitPriceCents = prod.rows[0].current_price_cents;
              totalCents += unitPriceCents * item.quantity;

              await client.query(
                `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  caller.orgId,
                  orderId,
                  i + 1,
                  item.productId,
                  item.quantity,
                  unitPriceCents,
                ]
              );
            }

            return {
              orderId,
              orderDate,
              customerId,
              customerName: cust.rows[0].name,
              status,
              lineCount: items.length,
              totalUsd: Number((totalCents / 100).toFixed(2)),
            };
          }
        );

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
        const msg = err instanceof Error ? err.message : "Failed to create order.";
        if (msg.startsWith("NOT_FOUND:")) {
          return {
            isError: true,
            content: [{ type: "text", text: msg.slice("NOT_FOUND:".length) }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: "Could not create order. Check inputs and try again." }],
        };
      }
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
      if (caller.role !== "admin" && caller.role !== "owner") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Forbidden (403): Your role is "${caller.role}". Only company admins can list company members.`,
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
        .bind(caller.orgId)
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
              `Company ${caller.orgId} has ${members.length} member(s):\n` +
              members
                .map((m) => `- ${m.name} (${m.email}) — ${m.role}`)
                .join("\n"),
          },
        ],
        structuredContent: {
          orgId: caller.orgId,
          members,
        },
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
          const userId = claims.sub;
          if (!userId) {
            return new Response("Missing token subject", { status: 401 });
          }

          const caller = await resolveCallerIdentity(env.DB, userId);
          if (!caller) {
            return Response.json(
              { error: "User is not a member of any organization." },
              { status: 403 }
            );
          }

          const handler = createMcpHandler(() => createServer(env, caller), {
            route: "/mcp",
          });
          return handler(req, env, ctx);
        },
        { resource: resourceUrl }
      );

      return protectedHandler(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
