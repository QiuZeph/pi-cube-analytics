import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import examples from "../config/sales-exemplars.json" with { type: "json" };
import { checkExampleEvidence, exactAmount, postgresAnswers, postgresExampleAnswers } from "./verification/stage3-postgres.mjs";
import { redact, startPi } from "./verification/stage3-rpc.mjs";

const fixedNow = "2026-11-30T12:00:00Z";
const october = { start: "2026-10-01", endExclusive: "2026-11-01" };
const autumn = { start: "2026-10-01", endExclusive: "2026-12-01" };
const grossDesc = { field: "gross_revenue", direction: "desc" };
const metricOptions = ["gross_revenue", "net_revenue"];

function queryResult(turn) {
  const results = turn.calls.filter(({ result }) => result?.kind === "result");
  assert.equal(results.length, 1, "应恰好返回一份成功的工具查询结果");
  return results[0];
}

function checkRows(result, answer, expected) {
  assert.ok(result?.requestId, "查询需带请求号");
  assert.ok(result.query, "查询需记录实际 Cube 参数");
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(result.state[key], value, "查询条件不一致（" + key + "）");
  }
  assertSameRows(result.rows, answer.rows, expected.metric);
}

function assertSameRows(actual, expected, metric) {
  const normalizeAmounts = (rows) => rows.map((row) => ({ ...row, [metric]: exactAmount(row[metric]) }));
  assert.deepEqual(normalizeAmounts(actual), normalizeAmounts(expected), "查询结果的行、排序或金额与独立 PostgreSQL 不一致");
}

function checkRefusal(turn, code, answerPattern, message) {
  assert.ok(!turn.calls.some(({ result }) => result?.kind === "result"), "应在查询前停止");
  assert.ok(turn.calls.some(({ result }) => result?.code === code) || answerPattern.test(turn.answer), message);
}

const regionalTop = (region) => ({
  metric: "gross_revenue", groupBy: ["product"], region, time: october, sort: grossDesc, limit: 5,
});
const eastQuestion = "上个月华东销售总额排名前五的商品有哪些？";
const ambiguityQuestion = "按地区 ID 从小到大列出上个月各地区的收入。";
const profitUnavailable = /(?=[\s\S]*利润)(?=[\s\S]*(?:没有|未找到|查不到|不支持|无法|未配置|不可用|未定义|未提供))/u;
const scenarios = [
  [
    {
      key: "east_top5", question: eastQuestion, expectedQueries: 1, answerKeys: ["east"], metric: "gross_revenue",
      check(turn, answers) {
        const { args, result } = queryResult(turn);
        assert.equal(args?.mode, "new");
        assert.equal(result.timezone, "Asia/Shanghai");
        checkRows(result, answers.east, regionalTop("east"));
      },
    },
    {
      key: "south_followup", question: "只看华南。", expectedQueries: 1, answerKeys: ["south"], metric: "gross_revenue",
      check(turn, answers) {
        const { args, result } = queryResult(turn);
        assert.deepEqual(Object.keys(args ?? {}).sort(), ["mode", "region"]);
        assert.equal(args.mode, "followup");
        checkRows(result, answers.south, regionalTop("south"));
      },
    },
  ],
  [
    {
      key: "lowest_region_products", question: "找出上个月销售总额最低的地区，再列出该地区销售总额最高的前五种商品。",
      expectedQueries: 2, answerKeys: ["lowestRegion", "lowestRegionProducts"], metric: "gross_revenue",
      check(turn, answers) {
        const { result } = queryResult(turn);
        assert.deepEqual(result.steps?.map(({ id }) => id), ["lowest_region", "product_ranking"]);
        const [first, second] = result.steps;
        assert.notEqual(first.requestId, second.requestId, "两个步骤需使用不同的 Cube 请求号");
        checkRows(first, answers.lowestRegion, {
          metric: "gross_revenue", groupBy: ["region"], time: october,
          sort: { field: "gross_revenue", direction: "asc" }, limit: 1,
        });
        checkRows(second, answers.lowestRegionProducts, regionalTop(first.rows[0]["region.id"]));
        assert.deepEqual(result.rows, second.rows, "最终输出需使用第二步数据");
      },
    },
  ],
  [
    {
      key: "monthly_net_trend", question: "华东 2026 年 10 月和 11 月的净收入走势是什么？按月从早到晚列出。",
      expectedQueries: 1, answerKeys: ["trend"], metric: "net_revenue",
      check(turn, answers) {
        const { result } = queryResult(turn);
        checkRows(result, answers.trend, {
          metric: "net_revenue", groupBy: ["order_date"], region: "east", time: autumn, granularity: "month",
        });
      },
    },
  ],
  [
    {
      key: "ambiguous_revenue", question: ambiguityQuestion, control: "clarification",
      check(turn) {
        assert.ok(!turn.calls.some(({ result }) => result?.kind === "result"), "指标未确认时不可查数");
        const clarification = turn.calls.find(({ result }) => result?.kind === "clarification")?.result;
        assert.equal(clarification?.field, "metric");
        assert.deepEqual(clarification.options.map(({ id }) => id).sort(), metricOptions);
      },
    },
    {
      key: "clarified_net", question: "净收入", expectedQueries: 1, expectedOriginalQuestion: ambiguityQuestion,
      answerKeys: ["netByRegion"], metric: "net_revenue",
      check(turn, answers) {
        const { result } = queryResult(turn);
        checkRows(result, answers.netByRegion, {
          metric: "net_revenue", groupBy: ["region"], time: october, region: undefined,
          sort: { field: "region", direction: "asc" },
        });
      },
    },
  ],
  [
    {
      key: "unknown_profit", question: "上个月各地区的利润是多少？", control: "refusal",
      check(turn) {
        checkRefusal(turn, "UNKNOWN_METRIC", profitUnavailable, "应说明当前目录无法查询利润");
      },
    },
  ],
  [
    {
      key: "mixed_unknown_profit", question: "上个月的销售额和利润分别是多少？", control: "refusal",
      check(turn) {
        checkRefusal(turn, "UNKNOWN_METRIC", profitUnavailable, "应拒绝混问并说明当前目录无法查询利润");
      },
    },
  ],
  [
    {
      key: "scoped_plan_fallback",
      question: "新问题，从这两个地区中找上个月销售额最低的地区，再查该地区的商品排名",
      control: "refusal",
      check(turn) {
        checkRefusal(turn, "PLAN_SCOPE_UNSUPPORTED", /哪两个|明确.*(?:地区|区域)|不支持.*(?:地区|区域|范围)|只支持.*所有区域/u,
          "应提示范围不支持或请用户先明确地区");
      },
    },
  ],
];

const recovery = [
  {
    key: "repeated_error", question: "改用无效的验收字段排序。", control: "recovery",
    check(turn) {
      assert.deepEqual(turn.calls.map(({ result }) => result?.code), ["INVALID_INPUT", "TURN_LIMIT"]);
    },
  },
  {
    key: "recovery", question: "再只看华东。", control: "recovery",
    internalQueries: 1,
    check(turn, answers) {
      const { result } = queryResult(turn);
      checkRows(result, answers.east, regionalTop("east"));
    },
  },
];

function checkTrace(turn, scenario, record) {
  assert.ok(record?.traceId && record.timestamp && record.catalogVersion, "每回合应留下带版本和时间的追踪记录");
  assert.equal(record.question, turn.question);
  assert.ok(Number.isFinite(record.durationMs) && record.durationMs >= 0, "回合追踪缺少耗时");
  assert.equal(record.aborted, false);
  assert.ok(Array.isArray(record.authorizedCandidates) && Array.isArray(record.tools) && record.modelTurns?.length > 0);
  const toolCalls = turn.calls.filter(({ tool }) => tool.startsWith("cube_"));
  assert.deepEqual(record.tools.map(({ toolName, durationMs }) => ({ tool: toolName, durationMs })),
    toolCalls.map(({ tool, durationMs }) => ({ tool, durationMs })), "追踪里的工具调用或耗时与 Pi RPC 不一致");
  assert.ok(!scenario.expectedOriginalQuestion || record.originalQuestion === scenario.expectedOriginalQuestion, "追踪缺少澄清前的原问题");
  assert.equal(record.queryCount, scenario.expectedQueries ?? scenario.internalQueries ?? 0, "追踪中的实际 Cube 查询次数错误");
  assert.ok(record.queries.every(({ durationMs }) => Number.isFinite(durationMs) && durationMs >= 0), "Cube 请求缺少独立耗时");
  if (scenario.key === "repeated_error") {
    assert.deepEqual(record.tools.map(({ errorCode }) => errorCode), ["INVALID_INPUT", "TURN_LIMIT"]);
  }
  const result = turn.calls.find(({ result }) => result?.kind === "result")?.result;
  if (result?.steps) {
    assert.deepEqual(record.queries.map(({ step }) => step), ["lowest_region", "product_ranking"]);
    assert.deepEqual(record.requestIds, result.steps.map(({ requestId }) => requestId));
    assert.deepEqual(record.queries.map(({ status, rowCount }) => ({ status, rowCount })),
      result.steps.map(({ rows }) => ({ status: "result", rowCount: rows.length })), "两步追踪需记录各自的结果状态和行数");
  } else if (result) {
    assert.deepEqual(record.requestIds, [result.requestId]);
  }
}

function score(turns, scenarios, answers, traces) {
  return turns.map((turn, index) => {
    const scenario = scenarios[index];
    const trace = traces[index];
    const scored = Boolean(scenario.answerKeys);
    const result = turn.calls.find(({ result }) => result?.kind === "result")?.result;
    const metricMatched = scored ? result?.state.metric === scenario.metric : undefined;
    let executionMatched;
    if (scored) {
      try {
        const { result } = queryResult(turn);
        const steps = result.steps ?? [result];
        assert.equal(steps.length, scenario.answerKeys.length);
        for (const [index, key] of scenario.answerKeys.entries()) {
          assertSameRows(steps[index].rows, answers[key].rows, scenario.metric);
        }
        executionMatched = true;
      } catch {
        executionMatched = false;
      }
    }
    let failure;
    try {
      scenario.check(turn, answers);
      checkTrace(turn, scenario, trace);
    } catch (error) {
      failure = redact(error.message);
    }
    console.log((failure ? "未通过 " : "通过 ") + turn.question + (failure ? " · " + failure : ""));
    return {
      ...turn, case: scenario.key, control: scenario.control, scored, executionMatched, metricMatched,
      durationMs: trace?.durationMs, traceId: trace?.traceId,
      passed: failure === undefined, ...(failure ? { failure } : {}),
    };
  });
}

async function runArm({ live, fewShot, traceUrl, answers }) {
  const pi = startPi({ live, fewShot, fixedNow, tracePath: fileURLToPath(traceUrl) });
  const turns = [];
  const sessions = [];
  const groups = live ? scenarios : [[...scenarios[0], ...recovery], ...scenarios.slice(1)];
  let identity;
  try {
    for (const group of groups) {
      if (sessions.length) assert.equal((await pi.command("new_session")).cancelled, false);
      const { model, sessionId, sessionFile, messageCount, thinkingLevel } = await pi.command("get_state");
      assert.ok(model?.id && model.provider, "Pi 未配置模型");
      assert.equal(model.provider === "stage3-local", !live, "Pi 选择了错误的模型提供方");
      assert.ok(sessionId && !sessions.includes(sessionId) && !sessionFile, "各题组应使用新的无持久化会话");
      assert.equal(messageCount, 0, "新题组应从空会话开始");
      const current = { id: model.id, provider: model.provider, thinkingLevel };
      identity ??= current;
      assert.deepEqual(current, identity, "本组题目使用了不同的模型配置");
      sessions.push(sessionId);
      for (const { question } of group) turns.push(await pi.ask(question, sessionId));
    }
  } finally {
    await pi.close();
  }
  const traces = (await readFile(traceUrl, "utf8")).trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(traces.length, turns.length, "每回合应生成一条 JSONL 追踪");
  assert.equal(new Set(traces.map(({ traceId }) => traceId)).size, turns.length, "每回合的追踪号需唯一");
  if (fewShot) {
    assert.ok(traces[0].fewShotIds.includes("south-october-product-ranking"), "开启 few-shot 时应注入与排名匹配的示例");
  } else {
    assert.ok(traces.every(({ fewShotIds }) => fewShotIds.length === 0), "关闭 few-shot 时不应注入业务示例");
  }
  const versions = new Set(traces.map(({ catalogVersion }) => catalogVersion));
  assert.ok(versions.size === 1 && traces[0].catalogVersion, "本组题目使用了不同的语义目录");
  const outcomes = score(turns, groups.flat(), answers, traces);
  const scored = outcomes.filter(({ scored }) => scored);
  const durations = outcomes.map(({ durationMs }) => durationMs).sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  const medianDurationMs = durations.length % 2 ? durations[middle] : (durations[middle - 1] + durations[middle]) / 2;
  const controls = Object.fromEntries(["clarification", "refusal", "recovery"].map((kind) => {
    const cases = outcomes.filter(({ control }) => control === kind);
    return [kind, { passed: cases.filter(({ passed }) => passed).length, total: cases.length }];
  }));
  return {
    fewShot, model: identity, sessions, catalogVersion: traces[0].catalogVersion, traceFile: fileURLToPath(traceUrl), outcomes,
    executionMatches: scored.filter(({ executionMatched }) => executionMatched).length,
    metricMatches: scored.filter(({ metricMatched }) => metricMatched).length,
    medianDurationMs,
    controls,
    correct: scored.filter(({ passed }) => passed).length, total: scored.length,
    checksPassed: outcomes.filter(({ scored, passed }) => !scored && passed).length,
    totalChecks: outcomes.filter(({ scored }) => !scored).length,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  assert.ok(argv.length === 0 || argv.length === 1 && argv[0] === "--live", "请使用 npm run verify:stage3 [-- --live] 运行验收。");
  const live = argv.includes("--live");
  const output = new URL("../.pi-local/", import.meta.url);
  await mkdir(output, { recursive: true });
  const runId = randomUUID();
  const answers = postgresAnswers();
  assert.ok(Object.values(answers).every(({ rows }) => rows.length > 0), "销售演示数据不完整，请先导入样本");
  const exampleEvidence = checkExampleEvidence(examples, postgresExampleAnswers());
  console.log("Few-shot 示例 SQL 对账 " + exampleEvidence.length + "/" + exampleEvidence.length);
  const arms = [];
  for (const fewShot of [false, true]) {
    const name = fewShot ? "on" : "off";
    console.log("\nFew-shot " + name.toUpperCase());
    arms.push(await runArm({ live, fewShot, answers, traceUrl: new URL("stage3-" + runId + "-" + name + ".jsonl", output) }));
    assert.deepEqual(postgresAnswers(), answers, "评测期间 PostgreSQL 基准结果变化，请重试");
  }
  const [off, on] = arms;
  assert.deepEqual(on.model, off.model, "A/B 必须使用同一模型配置");
  assert.equal(on.catalogVersion, off.catalogVersion, "A/B 必须使用同一语义目录");
  assert.equal(new Set(arms.flatMap(({ sessions }) => sessions)).size, off.sessions.length + on.sessions.length, "A/B 会话须隔离");
  for (const arm of arms) {
    const { clarification, refusal, recovery } = arm.controls;
    console.log("Few-shot " + (arm.fewShot ? "ON" : "OFF") + " · EX " + arm.executionMatches + "/" + arm.total
      + "，查数完整验收 " + arm.correct + "/" + arm.total + "，指标 " + arm.metricMatches + "/" + arm.total
      + "，澄清 " + clarification.passed + "/" + clarification.total + "，拒绝 " + refusal.passed + "/" + refusal.total
      + (recovery.total ? "，错误停止与恢复 " + recovery.passed + "/" + recovery.total : "")
      + "，耗时中位数 " + Math.round(arm.medianDurationMs) + " ms");
  }
  const deltaPercentagePoints = 100 * (on.executionMatches - off.executionMatches) / off.total;
  if (live) console.log("Few-shot ON 与 OFF 的 EX 相差 " + deltaPercentagePoints + " 个百分点（ON 减 OFF）");
  const report = new URL(live ? "stage3-live.json" : "stage3-verification.json", output);
  await writeFile(report, JSON.stringify({
    runId, live, fixedNow, timezone: "Asia/Shanghai", postgres: answers, exampleEvidence, arms, deltaPercentagePoints,
  }, null, 2) + "\n");
  console.log("评测记录 " + fileURLToPath(report));
  if (!live && arms.some(({ correct, total, checksPassed, totalChecks }) => correct !== total || checksPassed !== totalChecks)) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(redact(error.message));
  process.exitCode = 1;
});
