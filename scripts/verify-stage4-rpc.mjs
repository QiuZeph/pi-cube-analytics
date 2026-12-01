import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { analyticsRpcProcess, PiRpcClient } from "../src/adapters/pi/rpc-client.ts";
import { exactAmount, postgresAnswers } from "./verification/stage3-postgres.mjs";
import { redact } from "./verification/stage3-rpc.mjs";

const questions = [
  { question: "上个月华东销售总额排名前五的商品有哪些？", region: "east" },
  { question: "只看华南。", region: "south" },
];

function normalizeAmounts(rows) {
  return rows.map((row) => ({ ...row, gross_revenue: exactAmount(row.gross_revenue) }));
}

async function verify() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || args.length === 1 && args[0] === "--live", "RPC 验收仅支持 --live 选项。");
  const live = args.includes("--live");
  const fixture = live ? undefined : {
    provider: "stage3-local", id: "analytics-fixture",
    extension: fileURLToPath(new URL("../tests/fixtures/stage3-model.ts", import.meta.url)),
  };
  const env = {
    ...process.env,
    ANALYTICS_PROFILE: "sales",
    ANALYTICS_FIXED_NOW: "2026-11-30T12:00:00Z",
    ANALYTICS_FEW_SHOT: "0",
    ANALYTICS_TRACE_PATH: fileURLToPath(new URL("../.pi-local/stage4-rpc-verification.jsonl", import.meta.url)),
  };
  const expected = postgresAnswers();
  const client = new PiRpcClient(analyticsRpcProcess(env, fixture));
  try {
    const { data: before, id: stateRequestId } = await client.command({ type: "get_state" });
    assert.ok(before.sessionId && before.model?.id, "Pi 必须有可用会话和模型。");
    assert.equal(before.sessionFile, undefined);
    assert.equal(before.messageCount, 0);
    if (fixture) assert.equal(before.model.provider, fixture.provider);
    else assert.notEqual(before.model.provider, "stage3-local");
    console.log(`Pi RPC 模型 ${before.model.provider}/${before.model.id}`);
    const requestIds = new Set([stateRequestId]);
    for (const { question, region } of questions) {
      const turn = await client.ask(question);
      assert.equal(turn.response.data.disposition, "started");
      assert.ok(!requestIds.has(turn.response.id), "Pi RPC 请求号必须唯一。");
      requestIds.add(turn.response.id);
      assert.deepEqual(turn.events.at(-1), { type: "agent_settled", aborted: false });
      const starts = turn.events.filter(({ type }) => type === "tool_execution_start");
      assert.ok(starts.length && starts.every(({ toolName }) => ["cube_search", "cube_query", "cube_ask"].includes(toolName)));
      const results = turn.events.filter((event) => event.type === "tool_execution_end" && event.result?.details?.kind === "result");
      assert.equal(results.length, 1, "本轮必须有一个成功的 Cube 结果。");
      const [query] = results;
      assert.equal(query.toolName, "cube_query");
      assert.equal(query.isError, false);
      assert.ok(starts.some(({ toolCallId }) => toolCallId === query.toolCallId));
      const result = query.result.details;
      assert.ok(result.requestId, "工具结果应有 Cube 请求号。");
      assert.equal(result.state.region, region);
      assert.deepEqual(result.state.time, { start: "2026-10-01", endExclusive: "2026-11-01" });
      assert.ok(expected[region].rows.length > 0, "PostgreSQL 基准销售数据为空。");
      assert.deepEqual(normalizeAmounts(result.rows), normalizeAmounts(expected[region].rows), "RPC 结果与独立 PostgreSQL 不一致。");
      console.log(`通过 ${question} Pi 请求 ${turn.response.id} · ${result.rows.length} 行与 PostgreSQL 一致`);
    }
    const { data: after } = await client.command({ type: "get_state" });
    assert.equal(after.sessionId, before.sessionId);
    assert.ok(after.messageCount > 0);
  } finally {
    await client.close();
  }
}

verify().catch((error) => {
  console.error(redact(error.message));
  process.exitCode = 1;
});
