import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const live = process.argv.includes("--live");
const project = fileURLToPath(new URL("../", import.meta.url));
const args = live ? ["scripts/ask.mjs", "--rpc"] : [
  "scripts/pi.mjs", "--mode", "rpc", "--session-dir", ".pi-local/stage2-sessions",
  "--extension", "./.pi/extensions/analytics.ts", "--extension", "./tests/fixtures/stage2-model.ts",
  "--tools", "cube_search,cube_ask,cube_query", "--provider", "stage2-local", "--model", "analytics-fixture",
];
const child = spawn(process.execPath, args, { cwd: project, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
const stream = lines[Symbol.asyncIterator]();
let stderr = "";
child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-2500); });
let commandId = 0;

function send(type, fields = {}) {
  const id = String(++commandId);
  child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
  return id;
}

async function next() {
  const { value, done } = await stream.next();
  if (done) throw new Error("Pi RPC 已退出：" + stderr.replace(/sk-[^\s"']+/g, "[redacted]"));
  return JSON.parse(value);
}

async function command(type, fields) {
  const id = send(type, fields);
  while (true) {
    const event = await next();
    if (event.type === "response" && event.id === id) {
      assert.ok(event.success, event.error);
      return event.data;
    }
  }
}

const history = [];
async function ask(message) {
  const id = send("prompt", { message });
  const calls = [];
  let problem;
  while (true) {
    const event = await next();
    if (event.type === "response" && event.id === id) assert.ok(event.success, event.error);
    if (event.type === "tool_execution_end") {
      calls.push({ tool: event.toolName, result: event.result?.details, isError: event.isError, executed: event.durationMs !== undefined });
    }
    if (event.type === "message_end" && event.message?.role === "assistant" && event.message.errorMessage) {
      problem = event.message.errorMessage;
    }
    if (event.type === "message_end" && event.message?.customType === "analytics-clarification") {
      calls.push({ tool: "应用兜底澄清", result: event.message.details });
    }
    if (event.type === "agent_settled") break;
  }
  if (problem) throw new Error("模型请求失败：" + String(problem).replace(/sk-[^\s"']+/g, "[redacted]"));
  history.push({ message, calls });
  console.log(message + " → " + calls.map(({ tool, result }) =>
    tool + "/" + (result?.kind === "error" ? result.code + "（" + result.message + "）" : result?.kind ?? "拦截")).join(", "));
  return calls;
}

function values(calls, expected, verify) {
  const result = calls.findLast(({ result }) => result?.kind === "result")?.result;
  assert.ok(result, "Pi 未返回工具查询结果");
  const amounts = result.rows.map((row) => row[result.columns.at(-1).key]).sort();
  assert.deepEqual(amounts, [...expected].sort());
  verify?.(result);
}

function customerAmounts(result, expected) {
  const amount = result.columns.at(-1).key;
  const rows = result.rows.map((row) => [String(row["customer.id"]), row["customer.name"], row[amount]])
    .sort((left, right) => left[0].localeCompare(right[0]));
  assert.deepEqual(rows, expected);
}

const deadline = setTimeout(() => {
  console.error("阶段二验收超时");
  child.stdin.end();
  lines.close();
  child.kill();
}, live ? 180000 : 30000);
try {
  const { model } = await command("get_state");
  const first = await ask("每个客户的收入是多少");
  assert.ok(first.some(({ result }) => result?.kind === "clarification"), "系统应要求确认收入口径");
  assert.ok(!first.some(({ result }) => result?.kind === "result"), "待确认时不可查数");
  if (!live) assert.ok(first.some(({ tool, isError, executed }) => tool === "cube_query" && isError && !executed), "同批次查数应被拦截");
  values(await ask("净收入"), ["170.00", "55.00"], (result) => {
    assert.deepEqual(result.state.groupBy, ["customer"]);
    customerAmounts(result, [["101", "张三", "170.00"], ["102", "李四", "55.00"]]);
  });
  values(await ask("只看张三"), ["170.00"], (result) => assert.equal(result.state.customer, "101"));
  values(await ask("只看 2026 年 10 月"), ["90.00"], (result) => {
    assert.deepEqual(result.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
    assert.ok(result.query.filters.some(({ operator }) => operator === "beforeDate"));
  });
  values(await ask("去掉客户筛选"), ["90.00", "55.00"], (result) => {
    assert.equal(result.state.customer, undefined);
    customerAmounts(result, [["101", "张三", "90.00"], ["102", "李四", "55.00"]]);
  });
  values(await ask("新问题，销售总额是多少"), ["240.00"], (result) => assert.equal(result.state.time, undefined));
  if (!live) {
    assert.ok((await ask("查一个不存在的指标")).some(({ result }) => result?.code === "UNKNOWN_METRIC"));
    values(await ask("请重新查销售总额"), ["240.00"]);
    const { sessionFile } = await command("get_state");
    const entries = (await readFile(sessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "analytics-query-state"
      && entry.data.last?.customer === "101" && entry.data.last?.time?.start === "2026-10-01"), "Pi JSONL 应保存已成功的查询状态");
    const { messages } = await command("get_fork_messages");
    const previous = messages.find(({ text }) => text === "只看张三");
    assert.ok(previous, "应能找到添加客户筛选前的分支位置");
    assert.equal((await command("fork", { entryId: previous.entryId })).cancelled, false);
    values(await ask("按客户拆分"), ["170.00", "55.00"], (result) => {
      assert.equal(result.state.time, undefined);
      assert.equal(result.state.customer, undefined);
    });
    await command("new_session");
    values(await ask("销售总额是多少"), ["240.00"]);
    await command("new_session");
    const reversed = await ask("每个客户的收入是多少，先确认口径");
    assert.ok(reversed.some(({ tool, isError, executed }) => tool === "cube_query" && isError && !executed));
    assert.ok(reversed.some(({ result }) => result?.kind === "clarification"));
  }
  const report = new URL(live ? "../.pi-local/stage2-live.json" : "../.pi-local/stage2-verification.json", import.meta.url);
  await mkdir(new URL("../.pi-local/", import.meta.url), { recursive: true });
  await writeFile(report, JSON.stringify({ pi: "1.7.0", cube: "1.8.35", model: model?.id, history }, null, 2) + "\n");
  console.log("阶段二验收通过，工具调用和查询结果已保存。");
} finally {
  clearTimeout(deadline);
  child.stdin.end();
  lines.close();
  await closed;
}
