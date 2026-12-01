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
