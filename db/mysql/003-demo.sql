SET NAMES utf8mb4;
START TRANSACTION;
INSERT INTO `public`.customers (customer_id, customer_name)
VALUES (101, '张三'), (102, '李四') ON DUPLICATE KEY UPDATE customer_id=customer_id;
INSERT INTO `public`.orders (order_id, customer_id, order_date, quantity, unit_price, discount_amount)
VALUES
  (1, 101, CONVERT_TZ('2026-10-15 10:00:00','+08:00','+00:00'), 2, 50, 10),
  (2, 101, CONVERT_TZ('2026-11-01 00:00:00','+08:00','+00:00'), 1, 80, 0),
  (3, 102, CONVERT_TZ('2026-10-31 23:59:00','+08:00','+00:00'), 3, 20, 5) ON DUPLICATE KEY UPDATE order_id=order_id;
INSERT INTO sales.regions (region_id, region_name) VALUES
  ('east', '华东'),
  ('south', '华南'),
  ('north', '华北')
ON DUPLICATE KEY UPDATE region_id=region_id;
INSERT INTO sales.products (product_id, product_name) VALUES
  ('p01', '键盘'),
  ('p02', '鼠标'),
  ('p03', '显示器'),
  ('p04', '耳机'),
  ('p05', '扩展坞'),
  ('p06', '摄像头'),
  ('p07', '充电器')
ON DUPLICATE KEY UPDATE product_id=product_id;
INSERT INTO sales.orders (order_id, region_id, order_date) VALUES
  ('demo-east-01', 'east', CONVERT_TZ('2026-10-01 00:00:00','+08:00','+00:00')),
  ('demo-east-02', 'east', CONVERT_TZ('2026-10-08 09:30:00','+08:00','+00:00')),
  ('demo-east-03', 'east', CONVERT_TZ('2026-10-22 15:00:00','+08:00','+00:00')),
  -- The East ranking includes the fractional-second October order and excludes November 1.
  ('demo-east-04', 'east', CONVERT_TZ('2026-10-31 23:59:59.999500','+08:00','+00:00')),
  ('demo-east-05', 'east', CONVERT_TZ('2026-11-01 00:00:00','+08:00','+00:00')),
  ('demo-south-01', 'south', CONVERT_TZ('2026-10-02 11:00:00','+08:00','+00:00')),
  ('demo-south-02', 'south', CONVERT_TZ('2026-10-15 10:30:00','+08:00','+00:00')),
  ('demo-south-03', 'south', CONVERT_TZ('2026-10-28 16:10:00','+08:00','+00:00')),
  ('demo-north-01', 'north', CONVERT_TZ('2026-10-05 14:00:00','+08:00','+00:00')),
  ('demo-north-02', 'north', CONVERT_TZ('2026-10-12 13:00:00','+08:00','+00:00'))
ON DUPLICATE KEY UPDATE order_id=order_id;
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
ON DUPLICATE KEY UPDATE item_id=item_id;
COMMIT;
