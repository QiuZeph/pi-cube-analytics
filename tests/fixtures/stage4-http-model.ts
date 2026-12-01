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
    const draft = question === "去掉区域筛选" ? { mode: "followup", region: null }
      : question === "改查全国" ? { mode: "followup", region: null }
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
