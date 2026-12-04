import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { loadSalesCases, reviewFailure, reviewsDirectory } from "./evaluation/sales.mjs";

const [path, id, reason, ...extras] = process.argv.slice(2);
assert.ok(path && id && reason && !extras.length, "用法：npm run eval:review -- 报告路径 题目编号 '人工复核原因'");
const { benchmark } = await loadSalesCases();
const item = benchmark.find(({ id: caseId }) => caseId === id);
assert.ok(item, "独立题库中找不到该题。");
const entry = reviewFailure(JSON.parse(await readFile(path, "utf8")), item, reason);
await mkdir(reviewsDirectory, { recursive: true });
await writeFile(new URL(entry.caseId + ".json", reviewsDirectory), JSON.stringify(entry, null, 2) + "\n", { flag: "wx" });
console.log("失败案例已进入回归集：" + entry.caseId);
console.log("审核人提供修正示例后可运行：node scripts/promote-failure-to-exemplar.mjs evaluation/reviewed/" + entry.caseId + ".json 修正示例.json");
