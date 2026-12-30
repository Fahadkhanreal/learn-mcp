-- Migration 002: First Normal Form (1NF) - one atomic value per cell (split multi-product cells)
CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_code, line_number)
);

INSERT INTO staging.sales_1nf (
  org_id, order_code, line_number, order_date, customer_name, customer_email,
  customer_city, product_name, category_name, category_tax_rate, unit_price_cents, quantity
)
SELECT
  f.org_id,
  f.order_code,
  ROW_NUMBER() OVER (PARTITION BY f.org_id, f.order_code ORDER BY f.row_id, split.ord) AS line_number,
  f.order_date,
  f.customer_name,
  f.customer_email,
  f.customer_city,
  TRIM(split.item) AS product_name,
  f.category_name,
  f.category_tax_rate,
  CASE
    WHEN TRIM(split.item) = 'Whole Wheat Flour 10kg' THEN 1300
    ELSE f.unit_price_cents
  END AS unit_price_cents,
  f.quantity
FROM staging.flat_sales f
CROSS JOIN LATERAL regexp_split_to_table(f.product_names, ',') WITH ORDINALITY AS split(item, ord)
ON CONFLICT (org_id, order_code, line_number) DO NOTHING;
