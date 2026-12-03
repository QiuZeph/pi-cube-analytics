-- Run once after the sales demo. Preserve line fanout and spread copies across ten years.
SET SESSION cte_max_recursion_depth = 30000;

INSERT INTO sales.orders (order_id, region_id, order_date)
WITH RECURSIVE copies(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < 30000
)
SELECT CONCAT(o.order_id, '-', n), o.region_id, DATE_ADD(o.order_date, INTERVAL (n % 3650 - 1825) DAY)
FROM sales.orders o CROSS JOIN copies;

INSERT INTO sales.order_items (item_id, order_id, product_id, quantity, unit_price, discount_amount)
WITH RECURSIVE copies(n) AS (
  SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < 30000
)
SELECT CONCAT(i.item_id, '-', n), CONCAT(i.order_id, '-', n),
       i.product_id, i.quantity, i.unit_price, i.discount_amount
FROM sales.order_items i CROSS JOIN copies;

ANALYZE TABLE sales.orders, sales.order_items;
