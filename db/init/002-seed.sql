\set ON_ERROR_STOP on

BEGIN;
INSERT INTO public.customers (customer_id, customer_name)
VALUES (101, '张三'), (102, '李四');

INSERT INTO public.orders (order_id, customer_id, order_date, quantity, unit_price, discount_amount)
VALUES
  (1, 101, '2026-10-15 10:00:00+08', 2, 50, 10),
  (2, 101, '2026-11-01 00:00:00+08', 1, 80, 0),
  (3, 102, '2026-10-31 23:59:00+08', 3, 20, 5);
COMMIT;
