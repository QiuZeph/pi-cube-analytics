import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import baseline from "../evaluation/october-east.json" with { type: "json" };
import { businessReader } from "./verification/mysql.ts";

const sql = await readFile(new URL("../evaluation/october-east.sql", import.meta.url), "utf8");
const fixture = await readFile(new URL("../db/mysql/003-demo.sql", import.meta.url), "utf8");
const db = businessReader();
const [rows] = await db.query(sql).finally(() => db.end());
const keyboard = rows.filter(row => row.product_id === baseline.productId);
const total = (items, key) => {
  const cents = items.reduce((n,row) => n + BigInt(row[key].replace(".", "")),0n);
  return (cents / 100n).toString() + "." + (cents % 100n).toString().padStart(2,"0");
};
const actual = {role: rows[0]?.reader_role, keyboardGross: total(keyboard,"gross"), keyboardNet: total(keyboard,"net"),
  allProductsNet: total(rows,"net"), keyboardItems: keyboard.map(row=>[row.order_id,row.item_id,row.net])};
assert.deepEqual(actual, baseline.expected, "十月华东标准 SQL 结果与固定样本不一致");

const digest = (text) => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
const directory = new URL("../.pi-local/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL("sales-baseline.json", directory), JSON.stringify({
  ...baseline, sql, actual, fixtureSha256: digest(fixture), sqlSha256: digest(sql),
}, null, 2) + "\n");
console.log("固定样本通过：键盘总额 %s，净收入 %s；华东全部商品净收入 %s 元。",
  actual.keyboardGross, actual.keyboardNet, actual.allProductsNet);
