import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

const run = process.env.ANALYTICS_SDK_INTEGRATION === "1";

test("同一进程内的 SDK 只发布工具事实，追问状态按会话隔离", { skip: !run }, async (t) => {
  const { createAnalyticsSession } = await import("../src/adapters/pi/sdk-session.ts");
  const pid = process.pid;
  let modelTurns = 0;
  const preflightReached = Promise.withResolvers();
  const releasePreflight = Promise.withResolvers();
  const model = { provider: "stage4-sdk-test", id: "analytics-fixture" };
  function fixture(pi) {
    pi.on("input", async ({ text }) => {
      if (text === "在预处理阶段取消") {
        preflightReached.resolve();
        await releasePreflight.promise;
      }
    });
    const provider = fauxProvider({ provider: model.provider, api: model.provider, models: [{ id: model.id, name: "SDK fixture" }] });
    const respond = (context) => {
      assert.equal(process.pid, pid);
      modelTurns++;
      assert.deepEqual(getCurrentTools(context.messages).map(({ name }) => name).sort(), ["cube_ask", "cube_query", "cube_search"]);
      provider.appendResponses([respond]);
      const message = context.messages.findLast(({ role }) => role === "user");
      const text = typeof message?.content === "string" ? message.content : message?.content[0]?.text;
      if (text === "没有工具事实") return fauxAssistantMessage("本期销售总额高达 987654321 万元。保密模型胡编内容");
      const draft = text === "只看华东。" ? { mode: "followup", region: "east" }
        : { mode: "new", metric: "gross_revenue", time: { month: "2026-10" }, groupBy: ["product"],
          region: "east", sort: { field: "gross_revenue", direction: "desc" }, limit: 5 };
      if (context.messages.at(-1)?.role === "toolResult") {
        return fauxAssistantMessage("金额为 987654321 万元。保密模型胡编内容");
      }
      return fauxAssistantMessage([fauxText("未经校验的 987654321 万元"), fauxToolCall("cube_query", draft)], { stopReason: "toolUse" });
    };
    provider.setResponses([respond]);
    pi.registerProvider(model.provider, {
      api: provider.api, baseUrl: provider.getModel().baseUrl, apiKey: "sdk-fixture-credential",
      models: provider.models, streamSimple: provider.provider.streamSimple,
    });
  }
  const open = async (subject) => {
    const sessionId = randomUUID();
    const principal = createHash("sha256").update(subject).digest("hex");
    const directory = new URL(`../.pi-local/host/${principal}/${sessionId}/`, import.meta.url);
    const session = await createAnalyticsSession({ subject, accessTags: ["sales"], regions: ["east"] }, {
      sessionId, model, additionalFactories: [fixture],
    });
    t.after(() => session.dispose());
    return { session, directory };
  };
  const { session: first, directory: firstDirectory } = await open("sdk-tests/first");
  const { session: second, directory: secondDirectory } = await open("sdk-tests/second");
  const ask = async (session, question) => {
    const events = [];
    await session.ask(question, (event) => events.push(event));
    assert.equal(events[0]?.type, "progress");
    assert.equal(events.at(-1)?.type, "done");
    assert.equal(events.filter(({ type }) => type === "done").length, 1);
    assert.doesNotMatch(JSON.stringify(events), /987654321|万元|保密|未经校验|credential|sales_items/u);
    return events;
  };
  const events = await ask(first, "2026 年 10 月华东销售总额排名前五的商品有哪些？");
  const result = events.find(({ type }) => type === "result");
  assert.equal(result?.rows.length, 5, JSON.stringify(events));
  assert.equal(result.metric.unit, "CNY");
  assert.equal(result.regionLabel, "华东");
  const firstFollowup = await ask(first, "只看华东。");
  assert.deepEqual(firstFollowup.find(({ type }) => type === "result")?.rows, result.rows);
  const secondFollowup = await ask(second, "只看华东。");
  assert.equal(secondFollowup.some(({ type }) => type === "result"), false);
  const unsupported = await ask(second, "没有工具事实");
  assert.equal(unsupported.find(({ type }) => type === "error")?.code, "NO_RESULT");
  assert.ok(modelTurns >= 4);

  const beforeCancellation = modelTurns;
  const pending = ask(second, "在预处理阶段取消");
  await preflightReached.promise;
  const aborting = second.abort();
  releasePreflight.resolve();
  assert.equal((await pending).find(({ type }) => type === "error")?.code, "CANCELLED");
  await aborting;
  assert.equal(modelTurns, beforeCancellation);

  async function privateSessionFiles(directory) {
    const files = await readdir(directory);
    assert.equal(files.filter((file) => file.endsWith(".jsonl")).length, 2);
    const entries = (await Promise.all(files.map((file) => readFile(new URL(file, directory), "utf8")))).join("\n");
    assert.equal(entries.includes("sdk-fixture-credential"), false);
    assert.equal(entries.includes(process.env.CUBEJS_API_SECRET), false);
    assert.equal(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u.test(entries), false);
    return entries;
  }
  const firstFiles = await privateSessionFiles(firstDirectory);
  const secondFiles = await privateSessionFiles(secondDirectory);
  assert.equal(firstFiles.includes("没有工具事实"), false);
  assert.equal(secondFiles.includes("2026 年 10 月华东销售总额排名前五的商品有哪些？"), false);
});
