Live MCP URL: https://learn-mcp-step-05.fahadkhanreal.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## What Was Built

- **Auth (Cloudflare D1):** Better Auth (`mcp()`, `cimd()`, `jwt()`, `organization()`) stays in D1 (`learn-mcp-step-05-auth`).
- **Business Database (Neon Postgres):** Connected via `node-postgres` (`pg.Client` with `client.on("error", ...)` attached) using `DATABASE_URL` stored in `.dev.vars` locally and as a Wrangler secret in production.
- **Migration Runner (`db/migrate.ts`):** Applies numbered SQL files in `db/migrations/` in order and records them in `_migrations`.
- **Three Read-Only Sales Tools (scoped to caller's `org_id`):**
  - `describe_schema` — inspects tables, columns, and PK/FK constraints.
  - `answer_business_question` — runs 10 fixed, parameterized SQL queries (`monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `recent_orders`, `customer_order_counts`, `price_changes_preserved`, `order_line_count_by_order`).
  - `compare_designs` — compares `staging.flat_sales` against 3NF tables (`customer_cities`, `multi_product_cells`, `revenue_totals`).

## Normalization Walkthrough (1NF -> 2NF -> 3NF)

1. **Unnormalized (`staging.flat_sales`):**
   - **Update anomaly:** Repeating `customer_city` on every row caused `Karachi Foods` to have both `Karachi` and `Lahore`.
   - **Insert anomaly:** Cannot add a new product or category without creating an order.
   - **Delete anomaly:** Deleting the only order for a customer or product erases that customer/product.
2. **1NF (`db/migrations/002_1nf_split_items.sql`):**
   - Rule: one atomic value per cell, no repeating groups.
   - Fix: split comma-separated `product_names` (`ORD-1002`) into separate rows in `staging.sales_1nf`.
3. **2NF (`db/migrations/003_2nf_orders_and_products.sql`):**
   - Rule: every non-key column must depend on the **whole** composite primary key `(org_id, order_code, line_number)`.
   - Fix: moved order/customer fields into `staging.orders_2nf` and product/category fields into `staging.products_2nf`.
4. **3NF (`db/migrations/004_3nf_sales_schema.sql`):**
   - Rule: no transitive dependencies (non-key columns must not depend on other non-key columns).
   - Fix: separated `customers`, `categories`, `products`, `orders`, and `order_items`, each with `org_id` in every primary and foreign key.
   - **Intentional Copy:** `order_items.unit_price_cents` is kept as a deliberate copy so historical order totals stay accurate even when `products.current_price_cents` changes.

## Entity-Relationship Diagram (3NF)

```mermaid
erDiagram
  categories ||--o{ products : "has"
  customers ||--o{ orders : "places"
  orders ||--|{ order_items : "contains"
  products ||--o{ order_items : "ordered_in"

  categories {
    text org_id PK
    text category_id PK
    text name
    numeric tax_rate
  }
  customers {
    text org_id PK
    text customer_id PK
    text name
    text email
    text city
  }
  products {
    text org_id PK
    text product_id PK
    text category_id FK
    text name
    int current_price_cents
  }
  orders {
    text org_id PK
    text order_id PK
    text customer_id FK
    date order_date
    text status
  }
  order_items {
    text org_id PK
    text order_id PK,FK
    int line_number PK
    text product_id FK
    int quantity
    int unit_price_cents
  }
```

## Reflection

- **What I learned:** How 1NF, 2NF, and 3NF eliminate update/insert/delete anomalies, why `unit_price_cents` is intentionally copied on `order_items`, and how fixed parameterized SQL tools prevent arbitrary SQL injection.
- **What was hard and how I got past it:** Designing composite multi-tenant keys `(org_id, ...)` across every table and migration so no tenant can ever reference another tenant's rows.
- **What I will learn next on my own:** Adding Hyperdrive connection pooling, pagination, transactional writes, and forced Row-Level Security (RLS) on Neon in Step 06.
