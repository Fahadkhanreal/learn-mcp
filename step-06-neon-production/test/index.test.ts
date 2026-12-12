/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import rlsMigrationSql from "../db/migrations/005_row_level_security.sql?raw";

async function applyD1Migrations() {
  const statements = authMigrationSql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
}

describe("learn-mcp-step-06 auth, hyperdrive, and forced RLS", () => {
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

  it("enforces FORCE ROW LEVEL SECURITY and fail-closed tenant policies on all business tables", () => {
    const tables = [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
      "staging.flat_sales",
    ];
    for (const table of tables) {
      expect(rlsMigrationSql).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      expect(rlsMigrationSql).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      expect(rlsMigrationSql).toContain(`CREATE POLICY tenant_isolation ON ${table}`);
    }
    expect(rlsMigrationSql).toContain(
      "NULLIF(current_setting('app.tenant_id', true), '')"
    );
    expect(rlsMigrationSql).toContain("REVOKE TRUNCATE");
  });
});
