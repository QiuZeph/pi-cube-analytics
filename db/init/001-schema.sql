\set ON_ERROR_STOP on
\getenv reader_password PG_READER_PASSWORD

BEGIN;
CREATE TABLE public.customers (
  customer_id integer PRIMARY KEY,
  customer_name text NOT NULL
);

CREATE TABLE public.orders (
  order_id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES public.customers(customer_id),
  order_date timestamptz NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price numeric(12, 2) NOT NULL CHECK (unit_price >= 0),
  discount_amount numeric(12, 2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0)
);

CREATE ROLE analytics_reader LOGIN PASSWORD :'reader_password';
GRANT CONNECT ON DATABASE analytics TO analytics_reader;
GRANT USAGE ON SCHEMA public TO analytics_reader;
GRANT SELECT ON public.customers, public.orders TO analytics_reader;
ALTER ROLE analytics_reader IN DATABASE analytics SET statement_timeout = '10s';
COMMIT;
