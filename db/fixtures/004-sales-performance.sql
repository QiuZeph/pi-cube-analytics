-- Run once after db/fixtures/003-sales.sql in the isolated benchmark.
-- Distribute complete copies across about ten years while preserving item fanout.
INSERT INTO sales.orders (order_id, region_id, order_date)
SELECT o.order_id || '-' || copy_no, o.region_id,
       o.order_date + ((copy_no % 3650) - 1825) * interval '1 day'
FROM sales.orders o
CROSS JOIN generate_series(1, 30000) AS copy_no
ORDER BY copy_no, o.order_id;

INSERT INTO sales.order_items (item_id, order_id, product_id, quantity, unit_price, discount_amount)
SELECT i.item_id || '-' || copy_no, i.order_id || '-' || copy_no,
       i.product_id, i.quantity, i.unit_price, i.discount_amount
FROM sales.order_items i
CROSS JOIN generate_series(1, 30000) AS copy_no
ORDER BY copy_no, i.item_id;

VACUUM (ANALYZE) sales.orders, sales.order_items;
