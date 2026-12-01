import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import baseline from "../evaluation/october-east.json" with { type: "json" };
import { runPostgres } from "./verification/postgres.ts";

const sql = await readFile(new URL("../evaluation/october-east.sql", import.meta.url), "utf8");
const fixture = await readFile(new URL("../db/fixtures/003-sales.sql", import.meta.url), "utf8");
const actual = JSON.parse(runPostgres(sql, true));
assert.deepEqual(actual, baseline.expected, "十月华东标准 SQL 结果与固定样本不一致");

const digest = (text) => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
const directory = new URL("../.pi-local/", import.meta.url);
await mkdir(directory, { recursive: true });
await writeFile(new URL("sales-baseline.json", directory), JSON.stringify({
  ...baseline, sql, actual, fixtureSha256: digest(fixture), sqlSha256: digest(sql),
}, null, 2) + "\n");
console.log("固定样本通过：键盘总额 %s，净收入 %s；华东全部商品净收入 %s 元。",
  actual.keyboardGross, actual.keyboardNet, actual.allProductsNet);
