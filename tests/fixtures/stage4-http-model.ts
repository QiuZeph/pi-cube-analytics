import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

export default function stage4HttpModel(pi: ExtensionAPI) {
  const fixture = fauxProvider({
    provider: "stage4-http", api: "stage4-http", models: [{ id: "analytics-fixture", name: "HTTP 验收模型" }],
  });
  const respond: Parameters<typeof fixture.appendResponses>[0][number] = ({ messages }) => {
    fixture.appendResponses([respond]);
    const user = messages.findLast((message) => message.role === "user");
    const question = typeof user?.content === "string" ? user.content
      : user?.content.find((entry) => entry.type === "text")?.text;
    const month = question === "查询 2001 年 1 月销售额" ? "2001-01" : "2026-10";
    if (question?.includes("已找到指标，但尚未查询或保存澄清条件")) {
      return fauxAssistantMessage([fauxToolCall("cube_query", { mode: "new", metric: "gross_revenue" })], { stopReason: "toolUse" });
    }
    if (question === "授权区域的销售总额是多少？") {
      const index = messages.findLastIndex(message => message.role === "user");
      const lookup = messages.slice(index + 1).some(message => message.role === "toolResult" && message.toolName === "cube_search");
      if (!lookup) {
        return fauxAssistantMessage([fauxToolCall("cube_search", { term: "销售总额", kind: "metric" })], { stopReason: "toolUse" });
      }
      if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("已找到销售总额。");
      return fauxAssistantMessage([fauxToolCall("cube_query", { mode: "new", metric: "gross_revenue" })], { stopReason: "toolUse" });
    }
    if (question === "2026-10") {
      return fauxAssistantMessage([fauxToolCall("cube_query", { mode: "new", time: { month } })], { stopReason: "toolUse" });
    }
    if (question === "2026 年 10 月按销售总额从高到低列出授权区域内排名前五的商品。") {
      return fauxAssistantMessage([fauxToolCall("cube_query", {
        mode: "new", metric: "gross_revenue", time: { month }, groupBy: ["product"],
        sort: { field: "gross_revenue", direction: "desc" }, limit: 5,
      })], { stopReason: "toolUse" });
    }
    if (question === "查 2026 年 10 月华东键的净收入") {
      const last = messages.at(-1);
      if (last?.role !== "toolResult" || last.toolName !== "cube_search") {
        return fauxAssistantMessage([fauxToolCall("cube_search", { kind: "product", metric: "net_revenue", term: "键" })],
          { stopReason: "toolUse" });
      }
      const content = last.content.find(entry => entry.type === "text");
      const result = JSON.parse(content?.text ?? "{}");
      if (result.candidates?.length !== 1) throw new Error("验收需要唯一商品候选");
      return fauxAssistantMessage([fauxToolCall("cube_query", {
        mode: "new", metric: "net_revenue", region: "east", productId: result.candidates[0].id, time: { month },
      })], { stopReason: "toolUse" });
    }
    if (question === "按区域列出 2026 年 10 月的收入") {
      return fauxAssistantMessage([fauxToolCall("cube_ask", { mode: "new", field: "metric", groupBy: ["region"], time: { month } })],
        { stopReason: "toolUse" });
    }
    const draft: Parameters<typeof fauxToolCall>[1] = question === "销售总额" ? { mode: "new" }
      : question === "查 2026 年 10 月华东商品 p01 的净收入"
        ? { mode: "new", metric: "net_revenue", region: "east", productId: "p01", time: { month } }
      : question === "改查全部商品的净收入" ? { mode: "followup", productId: null }
      : question === "去掉区域筛选" || question === "改查全国" ? { mode: "followup", region: null }
        : { mode: "new", metric: "gross_revenue", groupBy: ["region"], time: { month },
          ...(question === "只查华南销售额" ? { region: "south" } : {}),
          ...(question === "只查华东销售额" ? { region: "east" } : {}) };
    return fauxAssistantMessage([{ type: "text", text: "销售额是 170 万元。" }, fauxToolCall("cube_query", draft)],
      { stopReason: "toolUse" });
  };
  fixture.setResponses([respond]);
  pi.registerProvider("stage4-http", {
    api: fixture.api, baseUrl: fixture.getModel().baseUrl, apiKey: "fixture-only",
    models: fixture.models, streamSimple: fixture.provider.streamSimple,
  });
}
