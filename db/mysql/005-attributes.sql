-- One dimension row per product. Existing installations apply once before catalog publication.
CREATE TABLE IF NOT EXISTS sales.product_attributes (
  product_id VARCHAR(191) PRIMARY KEY,
  brand VARCHAR(120) NOT NULL,
  category VARCHAR(120) NOT NULL
);
GRANT SELECT ON sales.product_attributes TO 'analytics_reader'@'%';
