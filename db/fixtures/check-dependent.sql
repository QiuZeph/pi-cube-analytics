-- Independent checks for scripts/verify-dependent.ts on the synthetic October fixture (UTC+8).
WITH details AS (
 SELECT o.region_id,i.product_id,quantity*unit_price gross,discount_amount discount
 FROM sales.orders o JOIN sales.order_items i USING(order_id)
 WHERE order_date>='2026-09-30 16:00:00' AND order_date<'2026-10-31 16:00:00'
), best AS (SELECT region_id,ROUND(100*SUM(discount)/SUM(gross),2) rate FROM details GROUP BY region_id ORDER BY SUM(gross) DESC LIMIT 1)
SELECT region_id,rate,product_id,ROUND(100*SUM(discount)/SUM(gross),2) product_rate FROM details JOIN best USING(region_id)
GROUP BY region_id,rate,product_id ORDER BY SUM(gross-discount) DESC LIMIT 1;
SELECT a.category, SUM(quantity*unit_price) FROM sales.orders o JOIN sales.order_items i USING(order_id)
JOIN sales.product_attributes a USING(product_id)
WHERE a.brand='云杉' AND order_date>='2026-09-30 16:00:00' AND order_date<'2026-10-31 16:00:00' GROUP BY a.category;
