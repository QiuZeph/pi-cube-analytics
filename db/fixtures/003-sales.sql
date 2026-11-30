\set ON_ERROR_STOP on

BEGIN;

CREATE SCHEMA IF NOT EXISTS sales;

CREATE TABLE IF NOT EXISTS sales.regions (
  region_id text PRIMARY KEY,
  region_name text NOT NULL
);

CREATE TABLE IF NOT EXISTS sales.products (
  product_id text PRIMARY KEY,
  product_name text NOT NULL
);

CREATE TABLE IF NOT EXISTS sales.orders (
  order_id text PRIMARY KEY,
  region_id text NOT NULL REFERENCES sales.regions(region_id),
  order_date timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS sales.order_items (
  item_id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES sales.orders(order_id),
  product_id text NOT NULL REFERENCES sales.products(product_id),
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  discount_amount numeric(12, 2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0)
);

INSERT INTO sales.regions (region_id, region_name) VALUES
  ('east', '华东'),
  ('south', '华南'),
  ('north', '华北')
ON CONFLICT (region_id) DO NOTHING;

INSERT INTO sales.products (product_id, product_name) VALUES
  ('p01', '键盘'),
  ('p02', '鼠标'),
  ('p03', '显示器'),
  ('p04', '耳机'),
  ('p05', '扩展坞'),
  ('p06', '摄像头'),
  ('p07', '充电器')
ON CONFLICT (product_id) DO NOTHING;

INSERT INTO sales.orders (order_id, region_id, order_date) VALUES
  ('demo-east-01', 'east', '2026-10-01 00:00:00+08'),
  ('demo-east-02', 'east', '2026-10-08 09:30:00+08'),
  ('demo-east-03', 'east', '2026-10-22 15:00:00+08'),
  -- The East ranking includes the fractional-second October order and excludes November 1.
  ('demo-east-04', 'east', '2026-10-31 23:59:59.999500+08'),
  ('demo-east-05', 'east', '2026-11-01 00:00:00+08'),
  ('demo-south-01', 'south', '2026-10-02 11:00:00+08'),
  ('demo-south-02', 'south', '2026-10-15 10:30:00+08'),
  ('demo-south-03', 'south', '2026-10-28 16:10:00+08'),
  ('demo-north-01', 'north', '2026-10-05 14:00:00+08'),
  ('demo-north-02', 'north', '2026-10-12 13:00:00+08')
ON CONFLICT (order_id) DO NOTHING;

INSERT INTO sales.order_items (item_id, order_id, product_id, quantity, unit_price, discount_amount) VALUES
  ('demo-east-01-1', 'demo-east-01', 'p01', 1, 100, 5),
  ('demo-east-01-2', 'demo-east-01', 'p02', 2, 150, 0),
  ('demo-east-02-1', 'demo-east-02', 'p03', 2, 260, 20),
  ('demo-east-02-2', 'demo-east-02', 'p04', 3, 60, 9),
  ('demo-east-03-1', 'demo-east-03', 'p01', 2, 100, 10),
  ('demo-east-03-2', 'demo-east-03', 'p05', 3, 40, 5),
  ('demo-east-03-3', 'demo-east-03', 'p06', 2, 60, 0),
  ('demo-east-04-1', 'demo-east-04', 'p07', 1, 45, 0),
  ('demo-east-05-1', 'demo-east-05', 'p01', 3, 500, 15),
  ('demo-south-01-1', 'demo-south-01', 'p04', 3, 100, 20),
  ('demo-south-01-2', 'demo-south-01', 'p02', 5, 65, 15),
  ('demo-south-01-3', 'demo-south-01', 'p03', 2, 130, 10),
  ('demo-south-02-1', 'demo-south-02', 'p04', 1, 110, 0),
  ('demo-south-02-2', 'demo-south-02', 'p07', 3, 50, 5),
  ('demo-south-02-3', 'demo-south-02', 'p05', 2, 50, 5),
  ('demo-south-03-1', 'demo-south-03', 'p01', 1, 95, 0),
  ('demo-south-03-2', 'demo-south-03', 'p06', 1, 60, 0),
  ('demo-north-01-1', 'demo-north-01', 'p06', 2, 60, 10),
  ('demo-north-01-2', 'demo-north-01', 'p03', 1, 90, 0),
  ('demo-north-02-1', 'demo-north-02', 'p01', 1, 50, 5),
  ('demo-north-02-2', 'demo-north-02', 'p04', 1, 30, 0),
  ('demo-north-02-3', 'demo-north-02', 'p02', 1, 10, 0),
  ('demo-north-02-4', 'demo-north-02', 'p05', 1, 5, 0)
ON CONFLICT (item_id) DO NOTHING;

GRANT USAGE ON SCHEMA sales TO analytics_reader;
GRANT SELECT ON sales.regions, sales.products, sales.orders, sales.order_items TO analytics_reader;

COMMIT;
