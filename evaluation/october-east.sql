-- Shanghai October, stored as UTC with microsecond precision.
SELECT SUBSTRING_INDEX(CURRENT_USER(),'@',1) AS reader_role, i.order_id, i.item_id, i.product_id,
       i.quantity*i.unit_price AS gross, i.quantity*i.unit_price-i.discount_amount AS net
FROM sales.orders o JOIN sales.order_items i USING(order_id)
WHERE o.region_id='east'
  AND o.order_date>=CONVERT_TZ('2026-10-01','+08:00','+00:00')
  AND o.order_date<CONVERT_TZ('2026-11-01','+08:00','+00:00')
ORDER BY i.order_id,i.item_id;
