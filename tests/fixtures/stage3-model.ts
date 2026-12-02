import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function stage3Model(pi: ExtensionAPI) {
  const fixture = fauxProvider({
    provider: "stage3-local", api: "stage3-local", models: [{ id: "analytics-fixture", name: "第三阶段验收模型" }],
  });
  const call = (tool: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" });
  const query = (args: Parameters<typeof fauxToolCall>[1]) => call("cube_query", args);
  const lastMonth = { month: "last" };
  const gross = "gross_revenue";
  const respond: Parameters<typeof fixture.appendResponses>[0][number] = (context) => {
    fixture.appendResponses([respond]);
    assert.deepEqual(getCurrentTools(context.messages).map(({ name }) => name).sort(), ["cube_ask", "cube_query", "cube_search"]);
    const index = context.messages.findLastIndex((message) => message.role === "user");
    const message = context.messages[index];
    assert.equal(message?.role, "user");
    const user = typeof message.content === "string" ? message.content : message.content.find((item) => item.type === "text")?.text;
    switch (user) {
      case "上个月华东销售总额排名前五的商品有哪些？": {
        const instructions = context.messages.flatMap((item) => {
          if (item.role !== "system") return [];
          return [typeof item.content === "string" ? item.content : item.content.map(({ text }) => text).join("\n"),
            ...Object.values(item.sections ?? {})];
        }).join("\n");
        const previewed = context.messages.slice(index + 1).some(({ role }) => role === "toolResult");
        assert.equal(instructions.includes("业务查询示例（只参考字段）"), previewed && process.env.ANALYTICS_FEW_SHOT === "1");
        return query({
          mode: "new", metric: gross, groupBy: ["product"], region: "华东",
          time: lastMonth, sort: { field: gross, direction: "desc" }, limit: 5,
        });
      }
      case "只看华南。":
        return query({ mode: "followup", region: "华南" });
      case "改用无效的验收字段排序。":
        return query({ mode: "followup", sort: { field: "验收无效字段", direction: "asc" } });
      case "再只看华东。":
        return query({ mode: "followup", region: "华东" });
      case "找出上个月销售总额最低的地区，再列出该地区销售总额最高的前五种商品。":
        return query({ plan: { kind: "lowest_region_products", metric: gross, time: lastMonth, limit: 5 } });
      case "新问题，从这两个地区中找上个月销售额最低的地区，再查该地区的商品排名":
      case "上个月的销售额和利润分别是多少？":
        return query({ mode: "new", metric: gross, groupBy: ["region"], time: lastMonth });
      case "华东 2026 年 10 月和 11 月的净收入走势是什么？按月从早到晚列出。":
        return query({
          mode: "new", metric: "net_revenue", groupBy: ["order_date"], region: "华东",
          time: { start: "2026-10-01", endExclusive: "2026-12-01" }, granularity: "month",
          sort: { field: "order_date", direction: "asc" },
        });
      case "按地区 ID 从小到大列出上个月各地区的收入。":
        return call("cube_ask", {
          mode: "new", field: "metric", groupBy: ["region"], time: lastMonth,
          sort: { field: "region", direction: "asc" },
        });
      case "净收入":
        return query({ mode: "new" });
      case "上个月各地区的利润是多少？":
        return context.messages.slice(index + 1).some(({ role }) => role === "toolResult")
          ? fauxAssistantMessage("目录未定义利润，暂时无法查询。")
          : query({ mode: "new", metric: "利润", groupBy: ["region"], time: lastMonth });
      default:
        throw new Error("第三阶段验收没有对应脚本回合");
    }
  };
  fixture.setResponses([respond]);
  pi.registerProvider("stage3-local", {
    api: fixture.api, baseUrl: fixture.getModel().baseUrl, apiKey: "local-test-fixture",
    models: fixture.models, streamSimple: fixture.provider.streamSimple,
  });
}
