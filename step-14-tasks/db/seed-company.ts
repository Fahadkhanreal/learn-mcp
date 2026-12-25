import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

function loadDatabaseUrl(): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key === "DATABASE_URL" && val && !val.includes("USER:PASSWORD")) {
        return val;
      }
    }
  }

  throw new Error(
    "DATABASE_URL is missing. Set it in .dev.vars or as an environment variable."
  );
}

export async function seedCompanyFromDemo(
  client: Client,
  targetOrgId: string
): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate FROM categories WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId]
    );
    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId]
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, current_price_cents)
       SELECT $1, product_id, category_id, name, current_price_cents FROM products WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId]
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status FROM orders WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId]
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price_cents FROM order_items WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [targetOrgId]
    );
    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_code, order_date, customer_name, customer_email, customer_city,
         product_names, category_name, category_tax_rate, unit_price_cents, quantity
       )
       SELECT $1, order_code, order_date, customer_name, customer_email, customer_city,
              product_names, category_name, category_tax_rate, unit_price_cents, quantity
       FROM staging.flat_sales WHERE org_id = 'demo-org'
       AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`,
      [targetOrgId]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

const isMain = process.argv[1]?.endsWith("seed-company.ts");
if (isMain) {
  const targetOrgId = process.argv[2];
  if (!targetOrgId) {
    console.error("Usage: npm run db:seed -- <target-org-id>");
    process.exit(1);
  }

  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => console.error("Postgres client error:", err.message));
  client
    .connect()
    .then(() => seedCompanyFromDemo(client, targetOrgId))
    .then(() => {
      console.log(`Seeded demo sales data into org "${targetOrgId}".`);
      return client.end();
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}
