import assert from "node:assert/strict";
import test from "node:test";
import { registerAnalyticsTools } from "../src/adapters/pi/analytics-tools.ts";

test("Pi 拦截同一轮第九次工具调用，新一轮恢复计数", () => {
  const handlers = new Map();
  registerAnalyticsTools(
    { on: (event, handler) => handlers.set(event, handler), registerTool() {} },
    { beginTurn() {} },
    true,
  );
  const ctx = { sessionManager: { getBranch: () => [] } };
  const startTurn = () => handlers.get("message_start")({ message: { role: "user", content: "查询销售额" } });
  const invoke = (index) => handlers.get("tool_call")({ toolName: "cube_search", toolCallId: "search-" + index }, ctx);
  startTurn();
  for (let index = 1; index <= 8; index++) assert.equal(invoke(index), undefined);
  const ninth = invoke(9);
  assert.equal(ninth.block, true);
  assert.equal(ninth.terminate, true);
  assert.match(ninth.reason, /上限/u);
  startTurn();
  assert.equal(invoke(1), undefined);
});

test("销售回合停止重复检索，修改条件后可以继续", () => {
  const handlers = new Map();
  registerAnalyticsTools(
    { on: (event, handler) => handlers.set(event, handler), registerTool() {} }, { beginTurn() {} }, true,
  );
  const ctx = { sessionManager: { getBranch: () => [] } };
  const call = term => handlers.get("tool_call")({ toolName: "cube_search", input: { term } }, ctx);
  assert.equal(call(" 键盘 "), undefined);
  assert.match(call("键盘").reason, /重复检索/u);
  handlers.get("message_start")({ message: { role: "user", content: "查询另一商品" } });
  assert.equal(call("键盘"), undefined);
  assert.equal(call("鼠标"), undefined);
});

test("销售回合累计 Token 达到上限后阻止工具，下一轮恢复", () => {
  const handlers = new Map();
  registerAnalyticsTools(
    { on: (event, handler) => handlers.set(event, handler), registerTool() {} },
    { beginTurn() {} }, true, undefined, 100,
  );
  let aborted = 0;
  const ctx = { abort: () => { aborted++; }, sessionManager: { getBranch: () => [] } };
  const start = () => handlers.get("message_start")({ message: { role: "user", content: "查询销售额" } });
  const consume = (totalTokens) => handlers.get("message_end")({ message: { role: "assistant", usage: { totalTokens } } }, ctx);
  const invoke = () => handlers.get("tool_call")({ toolName: "cube_search", toolCallId: "search" }, ctx);
  start();
  consume(60);
  assert.equal(invoke(), undefined);
  consume(40);
  assert.equal(aborted, 1);
  assert.match(invoke().reason, /Token/u);
  start();
  assert.equal(invoke(), undefined);
});

for (const cause of ["tool_calls", "token_budget"]) {
  test("Pi reports " + cause + " as a non-retryable turn limit", () => {
    const handlers = new Map();
    const limits = [];
    registerAnalyticsTools(
      { on: (event, handler) => handlers.set(event, handler), registerTool() {} },
      { beginTurn() {} }, true, undefined, 100, outcome => limits.push(outcome),
    );
    const ctx = { abort() {}, sessionManager: { getBranch: () => [] } };
    if (cause === "token_budget") {
      handlers.get("message_end")({ message: { role: "assistant", usage: { totalTokens: 100 } } }, ctx);
    } else {
      for (let index = 0; index < 9; index++) handlers.get("tool_call")({ toolName: "cube_search" }, ctx);
    }
    assert.deepEqual(limits.map(({ code, stage, cause, retryable }) => [code, stage, cause, retryable]),
      [["TURN_LIMIT", cause === "token_budget" ? "plan" : "session", cause, false]]);
  });
}
