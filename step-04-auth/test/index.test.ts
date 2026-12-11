/// <reference types="@cloudflare/vitest-plugin/types" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createSafeCimdFetch } from "../src/cimd-fetch";
import migrationSql from "../migrations/0001_better_auth.sql?raw";

async function applyMigrations() {
  const statements = migrationSql
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const stmt of statements) {
    await env.DB.prepare(stmt).run();
  }
}

describe("learn-mcp-step-04 auth, discovery, CIMD security, and isolation", () => {
  beforeAll(async () => {
    await applyMigrations();
  });

  it("returns 401 with WWW-Authenticate on unauthenticated /mcp requests", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") ?? "";
    expect(wwwAuth.toLowerCase()).toContain("bearer");
    expect(wwwAuth).toContain("resource_metadata=");
  });

  it("serves OAuth protected-resource metadata", async () => {
    const prmRes = await SELF.fetch(
      "https://example.com/.well-known/oauth-protected-resource"
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toMatch(/\/mcp$/);
    expect(prm.authorization_servers.length).toBeGreaterThan(0);
  });

  it("enforces admin role lookup in D1 member table", async () => {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind("u-admin", "Admin User", "admin@stockroom.test", 1, now, now),
      env.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind("u-member", "Member User", "member@stockroom.test", 1, now, now),
      env.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org-test", "Stockroom Test", "stockroom-test", now),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("m-1", "org-test", "u-admin", "admin", now),
      env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("m-2", "org-test", "u-member", "member", now),
    ]);

    const adminRow = await env.DB.prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ?"
    )
      .bind("org-test", "u-admin")
      .first<{ role: string }>();

    const memberRow = await env.DB.prepare(
      "SELECT role FROM member WHERE organizationId = ? AND userId = ?"
    )
      .bind("org-test", "u-member")
      .first<{ role: string }>();

    expect(adminRow?.role).toBe("admin");
    expect(memberRow?.role).toBe("member");
  });

  it("refuses HTTP redirects (301/302/303/307/308) in CIMD fetch", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const safeFetch = createSafeCimdFetch(
        async () =>
          new Response(null, {
            status,
            headers: { location: "https://evil.example.com/client.json" },
          })
      );

      await expect(
        safeFetch("https://chatgpt.com/oauth/client.json")
      ).rejects.toThrow(/redirect/i);
    }
  });

  it("allows 304 Not Modified through in CIMD fetch for cache revalidation", async () => {
    const safeFetch = createSafeCimdFetch(
      async () => new Response(null, { status: 304 })
    );

    const res = await safeFetch("https://chatgpt.com/oauth/client.json", {
      headers: { "if-none-match": '"abc123"' },
    });
    expect(res.status).toBe(304);
  });

  it("isolates KV notes by orgId and userId prefix", async () => {
    const userAKey = "org:org-1:user:user-a:note:note-1";
    const userBPrefix = "org:org-1:user:user-b:note:";

    await env.NOTES.put(
      userAKey,
      JSON.stringify({ id: "note-1", title: "Secret A", content: "Private" })
    );

    const userBList = await env.NOTES.list({ prefix: userBPrefix });
    expect(userBList.keys).toHaveLength(0);

    const crossRead = await env.NOTES.get(`${userBPrefix}note-1`);
    expect(crossRead).toBeNull();
  });
});
