-- Install once as the sales data owner. Only the trusted warehouse writer may enqueue changes.
CREATE SCHEMA IF NOT EXISTS sales_release;
CREATE TABLE IF NOT EXISTS sales_release.head (
  singleton boolean PRIMARY KEY CHECK (singleton),
  revision text NOT NULL
);
CREATE TABLE IF NOT EXISTS sales_release.pending (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  previous_revision text NOT NULL,
  revision text UNIQUE NOT NULL,
  months text[] NOT NULL,
  delivered_at timestamptz
);
CREATE OR REPLACE FUNCTION sales_release.enqueue(previous text, next_revision text, changed_months text[])
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF previous IS NULL OR next_revision IS NULL OR previous = '' OR next_revision = '' OR next_revision = previous
    OR coalesce(cardinality(changed_months),0) = 0
    OR (changed_months <> ARRAY['all'] AND EXISTS (
      SELECT FROM unnest(changed_months) m WHERE m IS NULL OR m !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
    )) THEN RAISE EXCEPTION 'invalid sales release'; END IF;
  INSERT INTO sales_release.head VALUES (true,previous) ON CONFLICT DO NOTHING;
  UPDATE sales_release.head SET revision=next_revision WHERE singleton AND revision=previous;
  IF NOT FOUND THEN RAISE EXCEPTION 'stale previous sales revision'; END IF;
  INSERT INTO sales_release.pending(previous_revision,revision,months) VALUES(previous,next_revision,changed_months);
END $$;
