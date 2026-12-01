import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function registerRpcModel(pi: ExtensionAPI) {
  const fixture = fauxProvider({
    provider: "rpc-local", api: "rpc-local", models: [{ id: "rpc-fixture", name: "RPC fixture" }],
  });
  const respond: Parameters<typeof fixture.appendResponses>[0][number] = async (context, options) => {
    fixture.appendResponses([respond]);
    const questions = context.messages.flatMap((message) => {
      if (message.role !== "user") return [];
      return typeof message.content === "string" ? [message.content]
        : message.content.flatMap((block) => block.type === "text" ? [block.text] : []);
    });
    if (questions.at(-1) === "slow") await delay(30_000, undefined, { signal: options?.signal });
    if (questions.at(-1) === "fail") throw new Error("fixture model error");
    return fauxAssistantMessage(questions.join(" / "));
  };
  fixture.setResponses([respond]);
  pi.on("input", ({ text }) => text === "handled" ? { action: "handled" } : undefined);
  pi.registerProvider("rpc-local", {
    api: fixture.api, baseUrl: fixture.getModel().baseUrl, apiKey: "local-test-fixture",
    models: fixture.models, streamSimple: fixture.provider.streamSimple,
  });
}
