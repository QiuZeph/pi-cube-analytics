import assert from "node:assert/strict";
import test from "node:test";
import { orderedValues, rVesScore, softF1, validateSql } from "../scripts/evaluation/text2sql.mjs";

test("Text2SQL comparison accepts only a scoped SELECT and calculates independent scores", () => {
  assert.match(validateSql("SELECT CAST(SUM(quantity * unit_price) AS CHAR) FROM sales_data;"), /^SELECT/u);
  assert.match(validateSql("SELECT DATE_FORMAT(order_date, '%Y-%m-01T00:00:00.000') AS `order_date` FROM sales_data GROUP BY 1 ORDER BY 1"), /^SELECT/u);
  assert.throws(() => validateSql("SELECT quantity FROM sales_data UNION SELECT 1"));
  assert.throws(() => validateSql("SELECT quantity FROM sales_data, sales_data"));
  assert.throws(() => validateSql("SELECT quantity FROM sales_data FOR UPDATE"));
  assert.throws(() => validateSql("SELECT DATABASE() FROM sales_data"));
  assert.throws(() => validateSql("SELECT quantity FROM sales_data WHERE quantity=@x"));
  assert.throws(() => validateSql("SELECT quantity FROM sales.order_items"), /sales_data/u);
  assert.throws(() => validateSql("SELECT quantity FROM sales_data; SELECT quantity FROM sales_data"), /statement/u);
  assert.deepEqual(orderedValues([{ amount: "1.00" }]), orderedValues([{ amount: 1 }]));
  assert.equal(softF1([{ name: "a", amount: "2.0" }], [{ x: 3, y: "a" }]), 0.5);
  assert.equal(rVesScore([1, 1]), 100);
  assert.equal(rVesScore([]), 0);
});
