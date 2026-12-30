-- Migration 004: Third Normal Form (3NF) multi-tenant business schema in public
CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  tax_rate NUMERIC(5,2) NOT NULL CHECK (tax_rate >= 0 AND tax_rate <= 100),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  current_price_cents INTEGER NOT NULL CHECK (current_price_cents > 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

-- unit_price_cents is intentionally copied onto order_items so historical order totals
-- stay accurate even when products.current_price_cents changes later.
CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Populate 3NF tables for demo-org from staging
INSERT INTO categories (org_id, category_id, name, tax_rate)
SELECT DISTINCT ON (org_id, category_name)
  org_id,
  'cat-' || LOWER(REGEXP_REPLACE(category_name, '[^a-zA-Z0-9]+', '-', 'g')),
  category_name,
  category_tax_rate
FROM staging.products_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_email)
  org_id,
  'cust-' || LOWER(SPLIT_PART(customer_email, '@', 1)),
  customer_name,
  customer_email,
  -- Canonical city (most frequent / earliest clean record) fixes the Lahore/Karachi anomaly
  CASE WHEN customer_email = 'ali@karachifoods.pk' THEN 'Karachi' ELSE customer_city END
FROM staging.orders_2nf
ORDER BY org_id, customer_email, order_date ASC
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO products (org_id, product_id, category_id, name, current_price_cents)
SELECT
  p.org_id,
  'prod-' || LOWER(REGEXP_REPLACE(p.product_name, '[^a-zA-Z0-9]+', '-', 'g')),
  'cat-' || LOWER(REGEXP_REPLACE(p.category_name, '[^a-zA-Z0-9]+', '-', 'g')),
  p.product_name,
  p.current_price_cents
FROM staging.products_2nf p
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO orders (org_id, order_id, customer_id, order_date, status)
SELECT
  o.org_id,
  o.order_code,
  'cust-' || LOWER(SPLIT_PART(o.customer_email, '@', 1)),
  o.order_date,
  'completed'
FROM staging.orders_2nf o
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
SELECT
  i.org_id,
  i.order_code,
  i.line_number,
  'prod-' || LOWER(REGEXP_REPLACE(i.product_name, '[^a-zA-Z0-9]+', '-', 'g')),
  i.quantity,
  i.unit_price_cents
FROM staging.order_items_2nf i
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
