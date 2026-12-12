/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import {
  getCompanySettings,
  resolveTenantConnection,
  resolveTenantContext,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";
import { deterministicEmbed, EMBEDDING_DIMENSIONS } from "../../src/embeddings";
import pgvectorMigrationSql from "../../db/migrations/006_pgvector_policies.sql?raw";
import {
  ORDER_FORM_HTML,
  ORDER_FORM_URI,
  ORDERS_TABLE_HTML,
  ORDERS_TABLE_URI,
  SALES_CHART_HTML,
  SALES_CHART_URI,
} from "../../src/widgets";

async function applyD1Migrations() {
  const statements = authMigrationSql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
}

describe("learn-mcp-step-07 multi-tenant isolation suite", () => {
  beforeAll(async () => {
    await applyD1Migrations();
  });

  it("rejects unauthenticated /mcp requests with 401 and discovery metadata", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("builds tenant-scoped KV keys and Durable Object names", () => {
    expect(tenantKey("org-alpha", "settings")).toBe("org:org-alpha:settings");
    expect(tenantObjectName("org-beta", "draft", "u-1")).toBe(
      "org:org-beta:draft:u-1"
    );
    expect(() => tenantKey("   ", "settings")).toThrow(/orgId is required/);
  });

  it("blocks cross-company access, enforces live role checks, and revokes access immediately after removal", async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind("u-a", "Alice", "alice@companya.test", 1, now, now),
      env.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind("u-b", "Bob", "bob@companyb.test", 1, now, now),
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org-a", "Company A", "company-a", now),
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org-b", "Company B", "company-b", now),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem-a", "org-a", "u-a", "admin", now),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem-b", "org-b", "u-b", "member", now),
    ]);

    // User A cannot switch to Company B
    const crossSwitch = await resolveTenantContext(env, "u-a", "org-b");
    expect(crossSwitch).toBeNull();

    // User A resolves Company A as admin
    const tenantA = await resolveTenantContext(env, "u-a", "org-a");
    expect(tenantA?.orgId).toBe("org-a");
    expect(tenantA?.role).toBe("admin");

    // Demote User A to member -> takes effect on next call
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE id = 'mem-a'").run();
    const demotedA = await resolveTenantContext(env, "u-a", "org-a");
    expect(demotedA?.role).toBe("member");

    // Remove User B -> next call returns null (403)
    await env.DB.prepare("DELETE FROM member WHERE id = 'mem-b'").run();
    const removedB = await resolveTenantContext(env, "u-b", "org-b");
    expect(removedB).toBeNull();
  });

  it("isolates per-company KV settings and routes dedicated vs shared connections", async () => {
    await env.SETTINGS.put(
      tenantKey("org-ent", "settings"),
      JSON.stringify({ tier: "dedicated", currency: "PKR", maxOrderItems: 50 })
    );

    const entSettings = await getCompanySettings(env, "org-ent");
    const sharedSettings = await getCompanySettings(env, "org-shared");

    expect(entSettings.tier).toBe("dedicated");
    expect(entSettings.currency).toBe("PKR");
    expect(sharedSettings.tier).toBe("shared");
    expect(sharedSettings.currency).toBe("USD");

    const mockEnv = {
      DB: env.DB,
      HYPERDRIVE: { connectionString: "postgres://shared" } as Hyperdrive,
      HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://enterprise" } as Hyperdrive,
    };

    expect(
      resolveTenantConnection(mockEnv, {
        orgId: "org-shared",
        userId: "u-1",
        role: "admin",
        tier: "shared",
        requestId: "req-1",
      })
    ).toBe("postgres://shared");

    expect(
      resolveTenantConnection(mockEnv, {
        orgId: "org-ent",
        userId: "u-2",
        role: "admin",
        tier: "dedicated",
        requestId: "req-2",
      })
    ).toBe("postgres://enterprise");
  });

  it("generates 1024-dim embeddings and enforces Forced RLS on policy tables", () => {
    const vec = deterministicEmbed("discount for new customer");
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(pgvectorMigrationSql).toContain("ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY");
    expect(pgvectorMigrationSql).toContain("ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY");
  });

  it("bundles self-contained MCP Apps ui:// widgets with standard ext-apps messaging", () => {
    expect(ORDERS_TABLE_URI).toBe("ui://stockroom/orders-table.html");
    expect(SALES_CHART_URI).toBe("ui://stockroom/sales-chart.html");
    expect(ORDER_FORM_URI).toBe("ui://stockroom/order-form.html");

    for (const html of [ORDERS_TABLE_HTML, SALES_CHART_HTML, ORDER_FORM_HTML]) {
      expect(html).toContain("ui/initialize");
      expect(html).toContain("ui/notifications/tool-result");
      expect(html).toContain("tools/call");
      expect(html).not.toContain("https://cdn");
    }
  });
});
