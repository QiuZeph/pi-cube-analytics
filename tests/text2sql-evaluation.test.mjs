import assert from "node:assert/strict";
import test from "node:test";
import { orderedValues, rVesScore, softF1, validateSql } from "../scripts/evaluation/text2sql.mjs";

test("Text2SQL comparison accepts only a scoped SELECT and calculates independent scores", () => {
  assert.match(validateSql("SELECT SUM(quantity * unit_price)::text FROM sales_data;"), /^SELECT/u);
  assert.throws(() => validateSql("SELECT quantity FROM sales.order_items"), /sales_data/u);
  assert.throws(() => validateSql("SELECT quantity FROM sales_data; SELECT quantity FROM sales_data"), /statement/u);
  assert.deepEqual(orderedValues([{ amount: "1.00" }]), orderedValues([{ amount: 1 }]));
  assert.equal(softF1([{ name: "a", amount: "2.0" }], [{ x: 3, y: "a" }]), 0.5);
  assert.equal(rVesScore([1, 1]), 100);
  assert.equal(rVesScore([]), 0);
});
