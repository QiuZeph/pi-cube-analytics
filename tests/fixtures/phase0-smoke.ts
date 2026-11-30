import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function registerSmokeExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "phase0_echo",
    label: "阶段 0 回显",
    description: "将收到的文字作为扩展验收结果返回。",
    parameters: Type.Object({ text: Type.String() }),
    async execute(_toolCallId, { text }) {
      return { content: [{ type: "text", text: "扩展收到：" + text }], details: undefined };
    },
  });

  const faux = fauxProvider({
    provider: "phase0",
    api: "phase0-local",
    models: [{ id: "local-smoke", name: "阶段 0 本地测试模型" }],
  });
  faux.setResponses([
    (context) => {
      assert.deepEqual(getCurrentTools(context.messages).map((tool) => tool.name), ["phase0_echo"]);
      assert.ok(context.messages.some((message) => message.role === "user"));
      assert.ok(
        context.messages.some(
          (message) => message.role === "system" && getSystemMessageText(message).includes("业务指标以 Cube 的定义为准"),
        ),
        "缺少项目问数提示词",
      );
      return fauxAssistantMessage(fauxToolCall("phase0_echo", { text: "Cube" }), {
        stopReason: "toolUse",
      });
    },
    (context) => {
      const toolResult = context.messages.findLast((message) => message.role === "toolResult");
      const content = toolResult?.content[0];
      assert.ok(content?.type === "text");
      return fauxAssistantMessage("本地工具调用通过：" + content.text);
    },
  ]);
  pi.registerProvider("phase0", {
    api: faux.api,
    baseUrl: faux.getModel().baseUrl,
    apiKey: "local-test-fixture",
    models: faux.models,
    streamSimple: faux.provider.streamSimple,
  });
}
