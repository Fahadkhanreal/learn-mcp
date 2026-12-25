-- Migration 001: Unnormalized flat sales spreadsheet in staging schema
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_code TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_tax_rate NUMERIC(5,2) NOT NULL,
  unit_price_cents INTEGER NOT NULL,
  quantity INTEGER NOT NULL
);

INSERT INTO staging.flat_sales (
  org_id, order_code, order_date, customer_name, customer_email, customer_city,
  product_names, category_name, category_tax_rate, unit_price_cents, quantity
) VALUES
  ('demo-org', 'ORD-1001', '2026-01-12', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Basmati Rice 5kg', 'Grains', 5.00, 1800, 10),
  ('demo-org', 'ORD-1001', '2026-01-12', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Cooking Oil 5L', 'Oils', 12.00, 2400, 5),
  ('demo-org', 'ORD-1002', '2026-02-04', 'Lahore Mart', 'sara@lahoremart.pk', 'Lahore', 'Basmati Rice 5kg, Whole Wheat Flour 10kg', 'Grains', 5.00, 1800, 8),
  ('demo-org', 'ORD-1003', '2026-03-15', 'Karachi Foods', 'ali@karachifoods.pk', 'Lahore', 'Black Tea 1kg', 'Beverages', 15.00, 1450, 12),
  ('demo-org', 'ORD-1004', '2026-04-20', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad', 'Cooking Oil 5L', 'Oils', 12.00, 2500, 15),
  ('demo-org', 'ORD-1005', '2026-05-10', 'Multan Superstore', 'zain@multanstore.pk', 'Multan', 'Whole Wheat Flour 10kg', 'Grains', 5.00, 1300, 20),
  ('demo-org', 'ORD-1006', '2026-06-18', 'Lahore Mart', 'sara@lahoremart.pk', 'Lahore', 'Black Tea 1kg', 'Beverages', 15.00, 1450, 10),
  ('demo-org', 'ORD-1007', '2026-07-22', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Cooking Oil 5L', 'Oils', 12.00, 2500, 12),
  ('demo-org', 'ORD-1008', '2026-08-14', 'Peshawar Traders', 'bilal@peshtraders.pk', 'Peshawar', 'Basmati Rice 5kg', 'Grains', 5.00, 1850, 18),
  ('demo-org', 'ORD-1009', '2026-09-09', 'Islamabad Grocers', 'omar@isbgrocers.pk', 'Islamabad', 'Green Tea 500g', 'Beverages', 15.00, 950, 25),
  ('demo-org', 'ORD-1010', '2026-10-11', 'Multan Superstore', 'zain@multanstore.pk', 'Multan', 'Basmati Rice 5kg', 'Grains', 5.00, 1850, 14),
  ('demo-org', 'ORD-1011', '2026-11-19', 'Lahore Mart', 'sara@lahoremart.pk', 'Lahore', 'Cooking Oil 5L', 'Oils', 12.00, 2600, 9),
  ('demo-org', 'ORD-1012', '2026-12-03', 'Karachi Foods', 'ali@karachifoods.pk', 'Karachi', 'Whole Wheat Flour 10kg', 'Grains', 5.00, 1350, 16);
