import { Client } from "pg";

/**
 * Runs a callback inside a Postgres transaction with `app.tenant_id` set
 * locally (`is_local = true`) so pooled Hyperdrive connections never leak
 * tenant context across requests.
 */
export async function withTenantTransaction<T>(
  connectionString: string,
  orgId: string,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Neon pg client error:", err.message);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Seeds starter Stockroom sample data directly for a new tenant using RLS-compliant
 * inserts (never reading another tenant's rows).
 */
export async function ensureCompanySeeded(
  client: Client,
  orgId: string
): Promise<void> {
  const existing = await client.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM orders"
  );

  if (Number(existing.rows[0]?.count ?? "0") > 0) {
    return;
  }

  await client.query(
    `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES
       ($1, 'cat-grains', 'Grains', 5.00),
       ($1, 'cat-oils', 'Oils', 12.00),
       ($1, 'cat-beverages', 'Beverages', 15.00)
     ON CONFLICT (org_id, category_id) DO NOTHING`,
    [orgId]
  );

  await client.query(
    `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
       ($1, 'cust-ali', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi'),
       ($1, 'cust-sara', 'Lahore Mart', 'sara@lahoremart.pk', 'Lahore'),
       ($1, 'cust-omar', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad')
     ON CONFLICT (org_id, customer_id) DO NOTHING`,
    [orgId]
  );

  await client.query(
    `INSERT INTO products (org_id, product_id, category_id, name, current_price_cents) VALUES
       ($1, 'prod-basmati-rice-5kg', 'cat-grains', 'Basmati Rice 5kg', 1850),
       ($1, 'prod-cooking-oil-5l', 'cat-oils', 'Cooking Oil 5L', 2600),
       ($1, 'prod-black-tea-1kg', 'cat-beverages', 'Black Tea 1kg', 1450)
     ON CONFLICT (org_id, product_id) DO NOTHING`,
    [orgId]
  );

  await client.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, status) VALUES
       ($1, 'ORD-1001', 'cust-ali', '2026-01-12', 'completed'),
       ($1, 'ORD-1002', 'cust-sara', '2026-02-04', 'completed'),
       ($1, 'ORD-1003', 'cust-omar', '2026-04-20', 'pending')
     ON CONFLICT (org_id, order_id) DO NOTHING`,
    [orgId]
  );

  await client.query(
    `INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents) VALUES
       ($1, 'ORD-1001', 1, 'prod-basmati-rice-5kg', 10, 1800),
       ($1, 'ORD-1001', 2, 'prod-cooking-oil-5l', 5, 2400),
       ($1, 'ORD-1002', 1, 'prod-black-tea-1kg', 12, 1450),
       ($1, 'ORD-1003', 1, 'prod-cooking-oil-5l', 15, 2500)
     ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
    [orgId]
  );
}
