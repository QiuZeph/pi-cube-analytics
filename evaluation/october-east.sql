-- Run as analytics_reader on db/fixtures/003-sales.sql. PostgreSQL is the independent reference.
WITH scoped AS (
  SELECT i.order_id, i.item_id, i.product_id,
         i.quantity * i.unit_price AS gross,
         i.quantity * i.unit_price - i.discount_amount AS net
  FROM sales.orders o
  JOIN sales.order_items i USING (order_id)
  WHERE o.region_id = 'east'
    AND o.order_date >= TIMESTAMPTZ '2026-10-01 00:00:00 Asia/Shanghai'
    AND o.order_date < TIMESTAMPTZ '2026-11-01 00:00:00 Asia/Shanghai'
)
SELECT json_build_object(
  'role', current_user,
  'keyboardGross', (sum(gross) FILTER (WHERE product_id = 'p01'))::text,
  'keyboardNet', (sum(net) FILTER (WHERE product_id = 'p01'))::text,
  'allProductsNet', sum(net)::text,
  'keyboardItems', json_agg(json_build_array(order_id, item_id, net::text) ORDER BY order_id, item_id)
                   FILTER (WHERE product_id = 'p01')
)
FROM scoped;
