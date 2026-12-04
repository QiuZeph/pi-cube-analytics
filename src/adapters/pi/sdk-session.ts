import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSessionEvent, type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Degradation } from "../../application/runtime-events.ts";
import type { ErrorResult } from "../../application/analytics.ts";
import type { AnalyticsIdentity } from "../../application/access-scope.ts";
import { registerAnalyticsExtension } from "./analytics-extension.ts";
import { degradedProgress, hostError, maxSummaryLength, publishOutcome, type HostEvent, type Outcome } from "./host-events.ts";

export type { HostEvent } from "./host-events.ts";

export type HostSession = {
  ask(question: string, emit: (event: HostEvent) => void): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
};

type ModelSelection = { provider: string; id: string };
type SessionOptions = {
  sessionId?: string;
  model?: ModelSelection;
  additionalFactories?: ExtensionFactory[];
};

const projectDirectory = fileURLToPath(new URL("../../../", import.meta.url));
const agentDirectory = join(projectDirectory, ".pi-local");
const promptPath = join(projectDirectory, "prompts", "analytics.md");
const tools = ["cube_search", "cube_ask", "cube_query"];

function getOutcome(details: unknown): Outcome | undefined {
  if (!details || typeof details !== "object" || !("kind" in details)) return;
  // These details originate in the three registered analytics tools or the application's own clarification event.
  if (details.kind === "result" || details.kind === "clarification" || details.kind === "error"
    || details.kind === "cancelled" || details.kind === "candidates") return details as Outcome;
}

async function chooseRuntime(explicit?: ModelSelection) {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDirectory, "auth.json"), modelsPath: join(agentDirectory, "models.json"),
  });
  if (explicit) return { runtime, model: explicit };
  const provider = process.env.ANALYTICS_MODEL_PROVIDER;
  const id = process.env.ANALYTICS_MODEL_ID;
  if (provider && id) return { runtime, model: { provider, id } };
  if (provider || id) throw new Error("需同时配置 ANALYTICS_MODEL_PROVIDER 和 ANALYTICS_MODEL_ID。");
  const endpoint = process.env.OPENAI_API_ENDPOINT?.replace(/\/$/, "");
  const deepSeekAlias = endpoint === "https://api.deepseek.com" || endpoint === "https://api.deepseek.com/v1";
  if (!process.env.DEEPSEEK_API_KEY && deepSeekAlias && process.env.OPENAI_API_KEY) {
    await runtime.setRuntimeApiKey("deepseek", process.env.OPENAI_API_KEY);
  }
  const model = process.env.DEEPSEEK_API_KEY || (deepSeekAlias && process.env.OPENAI_API_KEY)
    ? { provider: "deepseek", id: process.env.DEEPSEEK_MODEL || "deepseek-flash" } : undefined;
  return { runtime, model };
}

export async function createAnalyticsSession(identity: AnalyticsIdentity, options: SessionOptions = {}): Promise<HostSession> {
  const id = options.sessionId ?? randomUUID();
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error("无效的问数会话编号。");
  }
  const principal = createHash("sha256").update(identity.subject).digest("hex");
  const principalDirectory = join(agentDirectory, "host", principal);
  const directory = join(principalDirectory, id);
  const scope = { subject: identity.subject, accessTags: [...identity.accessTags], regions: [...identity.regions] };
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
  });
  let onDegraded: ((event: Degradation) => void) | undefined;
  let onLimit: ((outcome: ErrorResult) => void) | undefined;
  let onDeadline: (() => void) | undefined;
  const loader = new DefaultResourceLoader({
    cwd: projectDirectory, agentDir: agentDirectory, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true,
    disabledBuiltinExtensions: ["mcp", "codemode"],
    systemPrompt: await readFile(promptPath, "utf8"),
    extensionFactories: [
      (pi) => registerAnalyticsExtension(pi, {
        profile: "sales", identity: scope, tracePath: join(directory, "trace.jsonl"),
        onDegraded: event => onDegraded?.(event), onLimit: outcome => onLimit?.(outcome), onDeadline: () => onDeadline?.(),
      }),
      ...(options.additionalFactories ?? []),
    ],
  });
  await loader.reload();
  if (loader.getExtensions().errors.length) throw new Error("无法装载 Pi 问数扩展，请检查销售目录和服务配置。");
  const { runtime, model } = await chooseRuntime(options.model);
  await mkdir(principalDirectory, { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const sessionManager = options.sessionId ? SessionManager.create(projectDirectory, directory, { id })
    : SessionManager.inMemory(projectDirectory, { id });
  const { session } = await createAgentSession({
    cwd: projectDirectory, agentDir: agentDirectory, modelRuntime: runtime, settingsManager,
    resourceLoader: loader, sessionManager, noTools: "builtin", tools, thinkingLevel: "off",
  });
  try {
    if (model) {
      const selected = runtime.getModel(model.provider, model.id);
      if (!selected) throw new Error("指定的 Pi 模型不可用。");
      await session.setModel(selected);
    }
    if (!session.model) throw new Error("请配置可用的 Pi 模型。");
    session.setThinkingLevel("off");
  } catch (error) {
    session.dispose();
    throw error;
  }

  let active: { aborted: boolean; done: Promise<void> } | undefined;
  let disposed = false;

  async function ask(question: string, emit: (event: HostEvent) => void) {
    if (disposed || active) throw new Error("问数会话不可用。");
    const turn = { aborted: false, done: Promise.resolve().then(run) };
    active = turn;
    try {
      await turn.done;
    } finally {
      active = undefined;
    }

    async function run() {
      let outcome: Outcome | undefined;
      let settled = false;
      let sdkAborted = false;
      let timedOut = false;
      let limit: ErrorResult | undefined;
      let degraded: true | undefined;
      onDegraded = event => {
        degraded = true;
        emit(degradedProgress(event));
      };
      onLimit = outcome => { limit ??= outcome; };
      onDeadline = () => { timedOut = true; };
      function timeLimit() {
        return hostError("TIME_LIMIT", { stage: "session", cause: "turn_timeout", retryable: true, degraded });
      }
      let modelFailed = false;
      let bufferedText = "";
      function receive(event: AgentSessionEvent) {
        if (event.type === "tool_execution_start" && tools.includes(event.toolName)) {
          emit({ type: "progress", message: "正在处理查询条件与数据。" });
        }
        if (event.type === "tool_execution_end" && tools.includes(event.toolName)) {
          outcome = getOutcome(event.result?.details) ?? outcome;
        }
        if (event.type === "message_end") {
          const { message } = event;
          if (message.role === "custom" && message.customType === "analytics-clarification") {
            outcome = getOutcome(message.details) ?? outcome;
          }
          if (message.role === "assistant") {
            modelFailed = message.stopReason === "error";
            bufferedText = "";
            if (message.stopReason !== "stop") return;
            for (const item of message.content) {
              if (item.type !== "text") continue;
              if (bufferedText.length + item.text.length + (bufferedText ? 1 : 0) > maxSummaryLength) {
                bufferedText = "";
                break;
              }
              bufferedText += (bufferedText ? "\n" : "") + item.text;
            }
          }
        }
        if (event.type === "agent_settled") {
          settled = true;
          sdkAborted = event.aborted;
        }
      }

      const unsubscribe = session.subscribe(receive);
      try {
        emit({ type: "progress", message: "正在处理问数请求。" });
        if (!turn.aborted) {
          await session.prompt(question, {
            expandPromptTemplates: false,
            preflightResult(disposition) {
              if (turn.aborted && disposition === "started") void session.abort().catch(() => {});
            },
          });
        }
        if (turn.aborted) emit(hostError("CANCELLED"));
        else if (limit) emit(publishOutcome(limit, "", degraded));
        else if (sdkAborted || timedOut) emit(timeLimit());
        else if (settled && outcome) emit(publishOutcome(outcome, bufferedText, degraded));
        else emit(hostError(modelFailed ? "QUERY_FAILED" : "NO_RESULT", { degraded }));
      } catch {
        if (turn.aborted) emit(hostError("CANCELLED"));
        else if (limit) emit(publishOutcome(limit, "", degraded));
        else if (timedOut) emit(timeLimit());
        else emit(hostError("QUERY_FAILED", { degraded }));
      } finally {
        onDegraded = onLimit = onDeadline = undefined;
        unsubscribe();
        emit({ type: "done" });
      }
    }
  }

  async function abort() {
    const turn = active;
    if (!turn) return;
    turn.aborted = true;
    await session.abort();
    await turn.done;
  }

  return {
    ask,
    abort,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (active) void abort().finally(() => session.dispose()).catch(() => {});
      else session.dispose();
    },
  };
}
