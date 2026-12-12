-- Migration 003: Second Normal Form (2NF) - remove partial dependencies on composite key (org_id, order_code, line_number)
CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_code)
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  org_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL,
  current_price_cents INTEGER NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  product_name TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  PRIMARY KEY (org_id, order_code, line_number),
  FOREIGN KEY (org_id, order_code) REFERENCES staging.orders_2nf (org_id, order_code),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

INSERT INTO staging.orders_2nf (org_id, order_code, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT ON (org_id, order_code)
  org_id, order_code, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_code, line_number
ON CONFLICT (org_id, order_code) DO NOTHING;

INSERT INTO staging.products_2nf (org_id, product_name, category_name, category_tax_rate, current_price_cents)
SELECT DISTINCT ON (org_id, product_name)
  org_id, product_name, category_name, category_tax_rate, unit_price_cents
FROM staging.sales_1nf
ORDER BY org_id, product_name, order_date DESC
ON CONFLICT (org_id, product_name) DO NOTHING;

INSERT INTO staging.order_items_2nf (org_id, order_code, line_number, product_name, unit_price_cents, quantity)
SELECT org_id, order_code, line_number, product_name, unit_price_cents, quantity
FROM staging.sales_1nf
ON CONFLICT (org_id, order_code, line_number) DO NOTHING;
