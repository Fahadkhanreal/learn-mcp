import { Client } from "pg";
import { embedText, formatVectorLiteral } from "./embeddings.ts";

export const DEFAULT_POLICY_DOCS = [
  {
    documentId: "discounts.md",
    title: "Sales Discount Policy",
    lines: [
      "New customers may receive up to a 10% introductory discount on their first order.",
      "Bulk orders over 50 units qualify for a 12% volume discount with manager approval.",
      "Seasonal promotional discounts cannot be combined with volume discounts.",
    ],
  },
  {
    documentId: "returns.md",
    title: "Returns and Refunds Policy",
    lines: [
      "Unopened dry goods may be returned within 14 days of delivery for a full refund.",
      "Opened items are non-refundable unless damaged on arrival and reported within 48 hours.",
      "Refunds are issued as account credit within 5 business days after inspection.",
    ],
  },
  {
    documentId: "credit-terms.md",
    title: "Credit and Payment Terms",
    lines: [
      "Standard wholesale accounts are billed Net 30 from the invoice date.",
      "Accounts with invoices overdue by more than 15 days are placed on credit hold.",
    ],
  },
];

export const DEFAULT_PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "prod-basmati-rice-5kg":
    "Aged long-grain Basmati Rice 5kg pantry staple for wholesale grocery and restaurants.",
  "prod-cooking-oil-5l":
    "Refined Cooking Oil 5L kitchen frying and bulk foodservice container.",
  "prod-black-tea-1kg":
    "Premium Black Tea 1kg loose-leaf beverage pack for cafes and retailers.",
  "prod-vaccine-cooler-20l":
    "Insulated cold-storage vaccine cooler box 20L for keeping vaccines and chilled biologics at 2-8C.",
};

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

export async function upsertPolicyDocument(
  client: Client,
  orgId: string,
  documentId: string,
  title: string,
  lines: string[],
  ai?: Ai
): Promise<number> {
  await client.query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, updated_at = NOW()`,
    [orgId, documentId, title]
  );

  await client.query(
    "DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
    [orgId, documentId]
  );

  for (let i = 0; i < lines.length; i++) {
    const content = lines[i].trim();
    if (!content) continue;
    const vec = await embedText(ai, content);
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line_number, content, embedding)
       VALUES ($1, $2, $3, $4, $5::vector)`,
      [orgId, documentId, i + 1, content, formatVectorLiteral(vec)]
    );
  }

  return lines.length;
}

export async function ensureCompanySeeded(
  client: Client,
  orgId: string,
  ai?: Ai
): Promise<void> {
  const existingOrders = await client.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM orders"
  );

  if (Number(existingOrders.rows[0]?.count ?? "0") === 0) {
    await client.query(
      `INSERT INTO categories (org_id, category_id, name, tax_rate) VALUES
         ($1, 'cat-grains', 'Grains', 5.00),
         ($1, 'cat-oils', 'Oils', 12.00),
         ($1, 'cat-beverages', 'Beverages', 15.00),
         ($1, 'cat-cold-chain', 'Cold Chain', 5.00)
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
         ($1, 'prod-black-tea-1kg', 'cat-beverages', 'Black Tea 1kg', 1450),
         ($1, 'prod-vaccine-cooler-20l', 'cat-cold-chain', 'Vaccine Cooler 20L', 12500)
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

  // Ensure product descriptions + embeddings exist for find_products
  const missingProd = await client.query<{
    product_id: string;
    name: string;
  }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND embedding IS NULL",
    [orgId]
  );

  for (const row of missingProd.rows) {
    const desc =
      DEFAULT_PRODUCT_DESCRIPTIONS[row.product_id] ??
      `${row.name} wholesale catalog item.`;
    const vec = await embedText(ai, desc);
    await client.query(
      "UPDATE products SET description = $1, embedding = $2::vector WHERE org_id = $3 AND product_id = $4",
      [desc, formatVectorLiteral(vec), orgId, row.product_id]
    );
  }

  // Ensure policy documents + embeddings exist for search_sales_policy
  const existingDocs = await client.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM policy_documents WHERE org_id = $1",
    [orgId]
  );
  if (Number(existingDocs.rows[0]?.count ?? "0") === 0) {
    for (const doc of DEFAULT_POLICY_DOCS) {
      await upsertPolicyDocument(
        client,
        orgId,
        doc.documentId,
        doc.title,
        doc.lines,
        ai
      );
    }
  }
}
