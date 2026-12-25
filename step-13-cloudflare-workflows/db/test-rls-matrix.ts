import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

function loadAppUserUrl(): string {
  if (process.env.APP_USER_DATABASE_URL) {
    return process.env.APP_USER_DATABASE_URL;
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim() === "APP_USER_DATABASE_URL") {
        const val = trimmed.slice(eq + 1).trim();
        if (val) return val;
      }
    }
  }

  throw new Error(
    "APP_USER_DATABASE_URL is missing. Set it in .dev.vars or environment variables."
  );
}

async function runMatrix() {
  const client = new Client({ connectionString: loadAppUserUrl() });
  client.on("error", (err) => console.error("pg error:", err.message));
  await client.connect();

  try {
    const tables = [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
    ];

    // 1. Fail closed when app.tenant_id is unset
    await client.query("BEGIN");
    for (const table of tables) {
      const res = await client.query(`SELECT COUNT(*)::int AS c FROM ${table}`);
      assert.equal(
        res.rows[0].c,
        0,
        `Expected 0 rows in ${table} when app.tenant_id is unset`
      );
    }
    await client.query("COMMIT");

    // 2. Act as org-a: cannot see demo-org rows and cannot insert into demo-org
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', 'org-a', true)");
    for (const table of tables) {
      const res = await client.query(
        `SELECT COUNT(*)::int AS c FROM ${table} WHERE org_id = 'demo-org'`
      );
      assert.equal(
        res.rows[0].c,
        0,
        `Cross-tenant leak detected in ${table} for org-a reading demo-org`
      );
    }

    await assert.rejects(
      client.query(
        `INSERT INTO categories (org_id, category_id, name, tax_rate)
         VALUES ('demo-org', 'cat-leak', 'Leak', 5.00)`
      ),
      /row-level security policy/i
    );
    await client.query("ROLLBACK");

    console.log(
      "RLS Cross-Tenant Data Matrix PASSED (fail-closed + read/write isolation verified)."
    );
  } finally {
    await client.end();
  }
}

runMatrix().catch((err) => {
  console.error("RLS Matrix FAILED:", err);
  process.exit(1);
});
