import { requireMcpAuth } from "@better-auth/mcp";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import type { Client } from "pg";
import { z } from "zod";
import { createAuth } from "./auth";
import { ensureCompanySeeded, withPgClient } from "./db";
import { renderConsentPage, renderLoginPage } from "./login-ui";

export interface Env {
  DB: D1Database;
  DATABASE_URL: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
}

export interface CallerIdentity {
  userId: string;
  orgId: string;
  role: string;
}

const BusinessQuestionSchema = z.enum([
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "recent_orders",
  "customer_order_counts",
  "price_changes_preserved",
  "order_line_count_by_order",
]);

const CompareTopicSchema = z.enum([
  "customer_cities",
  "multi_product_cells",
  "revenue_totals",
]);

type BusinessQuestion = z.infer<typeof BusinessQuestionSchema>;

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

async function runBusinessQuestion(
  client: Client,
  orgId: string,
  question: BusinessQuestion
): Promise<{ title: string; rows: Record<string, unknown>[] }> {
  switch (question) {
    case "monthly_revenue": {
      const res = await client.query(
        `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS revenue_usd,
                COUNT(DISTINCT o.order_id)::int AS order_count
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY 1
         ORDER BY 1 ASC`,
        [orgId]
      );
      return { title: "Monthly Revenue", rows: res.rows };
    }
    case "top_products": {
      const res = await client.query(
        `SELECT p.name AS product,
                c.name AS category,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS revenue_usd
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1
         GROUP BY p.product_id, p.name, c.name
         ORDER BY revenue_usd DESC`,
        [orgId]
      );
      return { title: "Top Products by Revenue", rows: res.rows };
    }
    case "best_customers": {
      const res = await client.query(
        `SELECT cu.name AS customer,
                cu.city AS city,
                COUNT(DISTINCT o.order_id)::int AS orders_count,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS total_spent_usd
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1 AND o.status <> 'cancelled'
         GROUP BY cu.customer_id, cu.name, cu.city
         ORDER BY total_spent_usd DESC`,
        [orgId]
      );
      return { title: "Best Customers", rows: res.rows };
    }
    case "revenue_by_category": {
      const res = await client.query(
        `SELECT c.name AS category,
                c.tax_rate,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS revenue_usd
         FROM categories c
         JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
         JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE c.org_id = $1
         GROUP BY c.category_id, c.name, c.tax_rate
         ORDER BY revenue_usd DESC`,
        [orgId]
      );
      return { title: "Revenue by Category", rows: res.rows };
    }
    case "revenue_by_city": {
      const res = await client.query(
        `SELECT cu.city,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS revenue_usd,
                COUNT(DISTINCT o.order_id)::int AS order_count
         FROM customers cu
         JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE cu.org_id = $1
         GROUP BY cu.city
         ORDER BY revenue_usd DESC`,
        [orgId]
      );
      return { title: "Revenue by City", rows: res.rows };
    }
    case "average_order_value": {
      const res = await client.query(
        `WITH order_totals AS (
           SELECT o.order_id, SUM(oi.quantity * oi.unit_price_cents) AS total_cents
           FROM orders o
           JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1
           GROUP BY o.order_id
         )
         SELECT COUNT(*)::int AS total_orders,
                ROUND(AVG(total_cents) / 100.0, 2) AS avg_order_value_usd,
                ROUND(SUM(total_cents) / 100.0, 2) AS total_revenue_usd
         FROM order_totals`,
        [orgId]
      );
      return { title: "Average Order Value", rows: res.rows };
    }
    case "recent_orders": {
      const res = await client.query(
        `SELECT o.order_id,
                o.order_date::text,
                cu.name AS customer,
                o.status,
                ROUND(SUM(oi.quantity * oi.unit_price_cents) / 100.0, 2) AS total_usd
         FROM orders o
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date, cu.name, o.status
         ORDER BY o.order_date DESC
         LIMIT 5`,
        [orgId]
      );
      return { title: "5 Most Recent Orders", rows: res.rows };
    }
    case "customer_order_counts": {
      const res = await client.query(
        `SELECT cu.name AS customer,
                cu.email,
                COUNT(o.order_id)::int AS orders_count
         FROM customers cu
         LEFT JOIN orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
         WHERE cu.org_id = $1
         GROUP BY cu.customer_id, cu.name, cu.email
         ORDER BY orders_count DESC, cu.name ASC`,
        [orgId]
      );
      return { title: "Orders per Customer", rows: res.rows };
    }
    case "price_changes_preserved": {
      const res = await client.query(
        `SELECT oi.order_id,
                p.name AS product,
                ROUND(oi.unit_price_cents / 100.0, 2) AS sold_price_usd,
                ROUND(p.current_price_cents / 100.0, 2) AS current_catalog_price_usd
         FROM order_items oi
         JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.unit_price_cents <> p.current_price_cents
         ORDER BY oi.order_id`,
        [orgId]
      );
      return {
        title: "Historical Sale Prices Preserved vs Current Catalog Price",
        rows: res.rows,
      };
    }
    case "order_line_count_by_order": {
      const res = await client.query(
        `SELECT o.order_id,
                o.order_date::text,
                COUNT(oi.line_number)::int AS line_items,
                SUM(oi.quantity)::int AS total_units
         FROM orders o
         JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date
         ORDER BY line_items DESC, o.order_date ASC`,
        [orgId]
      );
      return { title: "Line Items per Order", rows: res.rows };
    }
  }
}

function createServer(env: Env, caller: CallerIdentity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "1.0.0",
  });

  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Database Schema",
      description:
        "Inspect the normalized 3NF sales tables (categories, customers, products, orders, order_items) and staging.flat_sales, including columns, types, and primary/foreign keys.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const schemaInfo = await withPgClient(env.DATABASE_URL, async (client) => {
        const cols = await client.query<{
          table_schema: string;
          table_name: string;
          column_name: string;
          data_type: string;
          is_nullable: string;
        }>(
          `SELECT table_schema, table_name, column_name, data_type, is_nullable
           FROM information_schema.columns
           WHERE (table_schema = 'public' AND table_name IN ('categories','customers','products','orders','order_items'))
              OR (table_schema = 'staging' AND table_name = 'flat_sales')
           ORDER BY table_schema, table_name, ordinal_position`
        );

        const constraints = await client.query<{
          table_schema: string;
          table_name: string;
          constraint_name: string;
          constraint_type: string;
        }>(
          `SELECT table_schema, table_name, constraint_name, constraint_type
           FROM information_schema.table_constraints
           WHERE ((table_schema = 'public' AND table_name IN ('categories','customers','products','orders','order_items'))
              OR (table_schema = 'staging' AND table_name = 'flat_sales'))
             AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
           ORDER BY table_schema, table_name, constraint_type`
        );

        return { columns: cols.rows, constraints: constraints.rows };
      });

      const summary = [
        "Normalized 3NF tables in `public` (all tenant-scoped with `org_id` in every PK/FK):",
        "- `categories (org_id, category_id, name, tax_rate)`",
        "- `customers (org_id, customer_id, name, email, city)`",
        "- `products (org_id, product_id, category_id, name, current_price_cents)`",
        "- `orders (org_id, order_id, customer_id, order_date, status)`",
        "- `order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)` — keeps `unit_price_cents` as an intentional historical copy.",
        "Unnormalized comparison table: `staging.flat_sales`.",
      ].join("\n");

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: schemaInfo,
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Sales Business Question",
      description:
        "Run one of 10 pre-approved, parameterized SQL queries against your company's normalized 3NF Neon sales database (e.g. monthly_revenue, top_products, best_customers, revenue_by_city).",
      inputSchema: z.object({
        question: BusinessQuestionSchema.describe(
          "Which business question to answer."
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const result = await withPgClient(env.DATABASE_URL, async (client) => {
        await ensureCompanySeeded(client, caller.orgId);
        return runBusinessQuestion(client, caller.orgId, question);
      });

      return {
        content: [
          {
            type: "text",
            text: `${result.title} (${result.rows.length} row(s)):\n${JSON.stringify(result.rows, null, 2)}`,
          },
        ],
        structuredContent: {
          orgId: caller.orgId,
          question,
          title: result.title,
          rows: result.rows,
        },
      };
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat Spreadsheet vs 3NF Design",
      description:
        "Compare staging.flat_sales against the normalized 3NF tables to expose real anomalies such as conflicting customer cities or comma-separated multi-product cells.",
      inputSchema: z.object({
        topic: CompareTopicSchema.default("customer_cities").describe(
          "Which anomaly/comparison to run: customer_cities, multi_product_cells, or revenue_totals."
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ topic }) => {
      const comparison = await withPgClient(
        env.DATABASE_URL,
        async (client) => {
          await ensureCompanySeeded(client, caller.orgId);

          if (topic === "customer_cities") {
            const flat = await client.query(
              `SELECT customer_name, customer_email, ARRAY_AGG(DISTINCT customer_city) AS cities_in_flat_table
               FROM staging.flat_sales
               WHERE org_id = $1
               GROUP BY customer_name, customer_email
               HAVING COUNT(DISTINCT customer_city) > 1`,
              [caller.orgId]
            );
            const normalized = await client.query(
              `SELECT name AS customer_name, email, city AS canonical_city
               FROM customers
               WHERE org_id = $1
               ORDER BY name`,
              [caller.orgId]
            );
            return {
              explanation:
                "In staging.flat_sales, repeating customer_city on every order row caused Karachi Foods to appear in both Karachi and Lahore (an update anomaly). In 3NF, city lives once in customers.",
              flatAnomalies: flat.rows,
              normalizedRows: normalized.rows,
            };
          }

          if (topic === "multi_product_cells") {
            const flat = await client.query(
              `SELECT order_code, product_names, quantity, unit_price_cents
               FROM staging.flat_sales
               WHERE org_id = $1 AND product_names LIKE '%,%'`,
              [caller.orgId]
            );
            const normalized = await client.query(
              `SELECT oi.order_id, oi.line_number, p.name AS product_name, oi.quantity, oi.unit_price_cents
               FROM order_items oi
               JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE oi.org_id = $1 AND oi.order_id IN (
                 SELECT order_code FROM staging.flat_sales WHERE org_id = $1 AND product_names LIKE '%,%'
               )
               ORDER BY oi.order_id, oi.line_number`,
              [caller.orgId]
            );
            return {
              explanation:
                "In staging.flat_sales, ORD-1002 packed two products into one cell (breaking 1NF). In 3NF, order_items gives each product its own atomic row.",
              flatAnomalies: flat.rows,
              normalizedRows: normalized.rows,
            };
          }

          const flatTotal = await client.query(
            `SELECT ROUND(SUM(quantity * unit_price_cents) / 100.0, 2) AS flat_revenue_usd,
                    COUNT(*)::int AS flat_rows
             FROM staging.flat_sales WHERE org_id = $1`,
            [caller.orgId]
          );
          const normTotal = await client.query(
            `SELECT ROUND(SUM(quantity * unit_price_cents) / 100.0, 2) AS normalized_revenue_usd,
                    COUNT(*)::int AS order_item_rows
             FROM order_items WHERE org_id = $1`,
            [caller.orgId]
          );
          return {
            explanation:
              "Normalized order_items splits multi-product cells and assigns each product its own line price, producing accurate totals.",
            flatAnomalies: flatTotal.rows,
            normalizedRows: normTotal.rows,
          };
        }
      );

      return {
        content: [
          {
            type: "text",
            text: `${comparison.explanation}\n\nFlat table:\n${JSON.stringify(comparison.flatAnomalies, null, 2)}\n\nNormalized 3NF:\n${JSON.stringify(comparison.normalizedRows, null, 2)}`,
          },
        ],
        structuredContent: comparison,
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
