/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createSafeCimdFetch } from "../src/cimd-fetch";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import mig001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import mig002 from "../db/migrations/002_1nf_split_items.sql?raw";
import mig003 from "../db/migrations/003_2nf_orders_and_products.sql?raw";
import mig004 from "../db/migrations/004_3nf_sales_schema.sql?raw";

async function applyD1Migrations() {
  const statements = authMigrationSql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
}

describe("learn-mcp-step-05 auth, migrations, and sales schema", () => {
  beforeAll(async () => {
    await applyD1Migrations();
  });

  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("serves OAuth protected-resource metadata", async () => {
    const res = await SELF.fetch(
      "https://example.com/.well-known/oauth-protected-resource"
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string };
    expect(body.resource).toMatch(/\/mcp$/);
  });

  it("keeps CIMD redirect protection active", async () => {
    const safeFetch = createSafeCimdFetch(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com" },
        })
    );
    await expect(
      safeFetch("https://chatgpt.com/oauth/client.json")
    ).rejects.toThrow(/redirect/i);
  });

  it("defines all four normalization migrations from flat_sales to 3NF", () => {
    expect(mig001).toContain("CREATE TABLE IF NOT EXISTS staging.flat_sales");
    expect(mig002).toContain("CREATE TABLE IF NOT EXISTS staging.sales_1nf");
    expect(mig003).toContain("CREATE TABLE IF NOT EXISTS staging.orders_2nf");
    expect(mig004).toContain("CREATE TABLE IF NOT EXISTS categories");
    expect(mig004).toContain("CREATE TABLE IF NOT EXISTS customers");
    expect(mig004).toContain("CREATE TABLE IF NOT EXISTS products");
    expect(mig004).toContain("CREATE TABLE IF NOT EXISTS orders");
    expect(mig004).toContain("CREATE TABLE IF NOT EXISTS order_items");
    expect(mig004).toContain("PRIMARY KEY (org_id, order_id, line_number)");
  });
});
