import { Client } from "pg";

/**
 * Connects a per-request node-postgres Client with an error listener attached
 * so dropped connections are logged instead of crashing as unhandled errors.
 */
export async function withPgClient<T>(
  databaseUrl: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Neon pg client error:", err.message);
  });

  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Ensures a newly created personal company sees the sample Stockroom sales dataset.
 */
export async function ensureCompanySeeded(
  client: Client,
  orgId: string
): Promise<void> {
  const existing = await client.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM orders WHERE org_id = $1",
    [orgId]
  );

  if (Number(existing.rows[0]?.count ?? "0") > 0) {
    return;
  }

  await client.query("BEGIN");
  try {
    await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate)
       SELECT $1, category_id, name, tax_rate FROM categories WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId]
    );
    await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [orgId]
    );
    await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, current_price_cents)
       SELECT $1, product_id, category_id, name, current_price_cents FROM products WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [orgId]
    );
    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status FROM orders WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [orgId]
    );
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price_cents FROM order_items WHERE org_id = 'demo-org'
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [orgId]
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
      [orgId]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}
