import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function stage2Model(pi: ExtensionAPI) {
  const faux = fauxProvider({
    provider: "stage2-local", api: "stage2-local", models: [{ id: "analytics-fixture", name: "阶段二验收模型" }],
  });
  const query = (args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall("cube_query", args), { stopReason: "toolUse" });
  let askFirst = false;
  let confirmation: "customer" | "month" | undefined;
  faux.setResponses([
    (context) => {
      assert.deepEqual(getCurrentTools(context.messages).map((tool) => tool.name).sort(), ["cube_ask", "cube_query", "cube_search"]);
      const message = context.messages.findLast((item) => item.role === "user")?.content;
      const user = typeof message === "string" ? message : message?.find((item) => item.type === "text")?.text;
      if (user === "按客户拆分") return query({ mode: "followup", groupBy: ["customer"] });
      if (user === "销售总额是多少") return query({ mode: "new", metric: "gross_revenue" });
      const duplicate = user?.match(/只查(同名验收客户\d+)的十月净收入/u);
      if (duplicate) {
        confirmation = "customer";
        return query({ mode: "new", customer: duplicate[1], time: { month: "2026-10" } });
      }
      if (user === "按下单时间查 2026 年 10 月净收入") {
        confirmation = "month";
        return query({ mode: "new", groupBy: ["order_date"], time: { month: "2026-10" } });
      }
      if (user === "验收取消查询，查 2001 年 1 月净收入") {
        return query({ mode: "new", time: { month: "2001-01" } });
      }
      askFirst = user?.endsWith("，先确认口径") ?? false;
      return fauxAssistantMessage(fauxToolCall("cube_search", { term: "收入" }), { stopReason: "toolUse" });
    },
    (context) => {
      if (confirmation) return query({ mode: "new" });
      const found = context.messages.findLast((message) => message.role === "toolResult");
      assert.equal(found?.toolName, "cube_search");
      return fauxAssistantMessage("请先选择收入口径。");
    },
    () => {
      const draft = { mode: "new", groupBy: ["customer"] };
      const calls = [
        fauxToolCall("cube_query", { ...draft, metric: "net_revenue" }),
        fauxToolCall("cube_ask", { ...draft, field: "metric" }),
      ];
      return fauxAssistantMessage(askFirst ? calls.reverse() : calls, { stopReason: "toolUse" });
    },
    () => query({ mode: "new", metric: "gross_revenue" }),
    () => query({ mode: "followup", customer: "张三" }),
    () => query({ mode: "followup", time: { month: "2026-10" } }),
    () => query({ mode: "followup", customer: null }),
    () => query({ mode: "new", metric: "gross_revenue" }),
    () => query({ mode: "new", metric: "missing" }),
    () => fauxAssistantMessage("没有这个指标。"),
    () => query({ mode: "new", metric: "gross_revenue" }),
  ]);
  pi.registerProvider("stage2-local", {
    api: faux.api, baseUrl: faux.getModel().baseUrl, apiKey: "local-test-fixture",
    models: faux.models, streamSimple: faux.provider.streamSimple,
  });
}
