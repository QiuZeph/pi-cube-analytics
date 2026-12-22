-- Existing synthetic rows belong to the legacy default tenant.
SET @ddl = IF(EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='sales' AND table_name='orders' AND column_name='tenant_id'),
  'SELECT 1', 'ALTER TABLE sales.orders ADD COLUMN tenant_id VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''default'', ADD INDEX tenant_dates (tenant_id, order_date, region_id)');
PREPARE migrate FROM @ddl;
EXECUTE migrate;
DEALLOCATE PREPARE migrate;
