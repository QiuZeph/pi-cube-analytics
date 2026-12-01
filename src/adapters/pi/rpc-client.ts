import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { JsonAgentSessionEvent, RpcCommand, RpcExtensionUIRequest, RpcResponse } from "@earendil-works/pi-coding-agent";

const sessionCommands = ["get_state", "get_messages", "get_last_assistant_text", "new_session", "set_session_name", "abort"] as const;
type SessionCommand = typeof sessionCommands[number];
type CommandName = SessionCommand | "prompt";
type Command<T extends CommandName> = { [Name in T]: Omit<Extract<RpcCommand, { type: Name }>, "id"> }[T];
type Response<T extends CommandName> = Extract<RpcResponse, { command: T; success: true }> & { id: string };
type WireResponse = RpcResponse & { id: string };

export type PiRpcEvent = JsonAgentSessionEvent | RpcExtensionUIRequest | {
  type: "extension_error";
  extensionPath: string;
  event: string;
  error: string;
};

export type PiRpcRecord = PiRpcEvent | WireResponse;

export interface PiRpcClientOptions {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onRecord?: (record: PiRpcRecord) => void;
  onStderr?: (chunk: string) => void;
}

export interface PiRpcTurn {
  response: Response<"prompt">;
  events: PiRpcEvent[];
  answer: string;
  aborted: boolean;
}

export function analyticsRpcProcess(sourceEnv: NodeJS.ProcessEnv, model?: { provider: string; id: string; extension: string }) {
  const project = new URL("../../../", import.meta.url);
  const path = (relative: string) => fileURLToPath(new URL(relative, project));
  const env = { ...sourceEnv };
  const endpoint = env.OPENAI_API_ENDPOINT?.replace(/\/$/, "");
  if (!env.DEEPSEEK_API_KEY && (endpoint === "https://api.deepseek.com" || endpoint === "https://api.deepseek.com/v1")) {
    env.DEEPSEEK_API_KEY = env.OPENAI_API_KEY;
  }
  const modelArgs = model ? ["--extension", model.extension, "--provider", model.provider, "--model", model.id]
    : env.DEEPSEEK_API_KEY ? ["--provider", "deepseek", "--model", env.DEEPSEEK_MODEL || "deepseek-flash", "--thinking", "off"] : [];

  // Own the actual Pi process so shutdown can reach it directly.
  return {
    command: process.execPath, cwd: fileURLToPath(project), env,
    args: [
      path("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
      "--agent-dir", path(".pi-local/"), "--system-prompt", path("prompts/analytics.md"),
      "--no-builtin-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates",
      "--no-context-files", "--no-approve", "--mode", "rpc", "--no-session",
      "--extension", path(".pi/extensions/analytics.ts"), "--tools", "cube_search,cube_ask,cube_query",
      ...modelArgs,
    ],
  } satisfies PiRpcClientOptions;
}

type SettledEvent = Extract<PiRpcEvent, { type: "agent_settled" }>;
type PendingCommand = {
  type: CommandName;
  receive: (response: WireResponse) => void;
  reject: (error: Error) => void;
};
type ActiveTurn = {
  accepted: Promise<Response<"prompt">>;
  events: PiRpcEvent[];
  settle: (event?: SettledEvent) => void;
  reject: (error: Error) => void;
};

export class PiRpcClient {
  #child: ChildProcessWithoutNullStreams;
  #exited: Promise<void>;
  #closing?: Promise<void>;
  #failure?: Error;
  #stderr = "";
  #requestId = 0;
  #pending = new Map<string, PendingCommand>();
  #turn?: ActiveTurn;
  #aborting?: Promise<Response<"abort">>;
  #resetting = false;
  #timeoutMs: number;

  constructor(options: PiRpcClientOptions) {
    this.#timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs < 1 || this.#timeoutMs > 2_147_483_647) {
      throw new Error("Pi RPC 超时应为有效的毫秒数。");
    }
    const child = this.#child = spawn(options.command, options.args, {
      cwd: options.cwd, env: options.env, stdio: "pipe", windowsHide: true,
      // A terminal SIGINT should reach the CLI, which sends the Pi abort command.
      detached: process.platform !== "win32",
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.#receive(line, options.onRecord));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-4000);
      try {
        options.onStderr?.(chunk);
      } catch (error) {
        this.#fail(new Error("Pi RPC stderr 回调失败。", { cause: error }));
      }
    });
    this.#exited = new Promise((resolve) => {
      child.once("close", (code, signal) => {
        lines.close();
        if (!this.#closing) this.#rejectPending(this.#diagnostic(`Pi RPC 已退出（${code ?? signal}）。`));
        resolve();
      });
    });
    child.on("error", (error) => this.#fail(this.#diagnostic(`Pi RPC 子进程错误。${error.message}`)));
    child.stdin.on("error", (error) => this.#fail(this.#diagnostic(`Pi RPC 写入失败。${error.message}`)));
    lines.on("error", (error) => this.#fail(this.#diagnostic(`Pi RPC 读取失败。${error.message}`)));
  }

  async command<T extends SessionCommand>(command: Command<T>): Promise<Response<T>> {
    if (!sessionCommands.includes(command.type)) throw new Error("Pi RPC 客户端不支持此命令。");
    if (command.type === "abort") return this.abort() as Promise<Response<T>>;
    if (command.type !== "new_session") return this.#send<T>(command);
    this.#requireIdle();
    this.#resetting = true;
    try {
      return await this.#send<T>(command);
    } finally {
      this.#resetting = false;
    }
  }

  async ask(message: string): Promise<PiRpcTurn> {
    this.#requireIdle();
    const events: PiRpcEvent[] = [];
    const accepted = this.#send<"prompt">({ type: "prompt", message }).then((response) => {
      if (response.data?.disposition === "handled") this.#turn?.settle();
      else if (response.data?.disposition !== "started") {
        const error = this.#diagnostic("Pi RPC 返回了意外的 prompt 状态。");
        this.#fail(error);
        throw error;
      }
      return response;
    });
    const settled = new Promise<SettledEvent | undefined>((resolve, reject) => {
      this.#turn = { accepted, events, settle: resolve, reject };
    });
    const timer = setTimeout(() => this.#fail(this.#diagnostic("Pi RPC 问数回合超时。")), this.#timeoutMs);
    try {
      const [response, terminal] = await Promise.all([accepted, settled]);
      const final = events.findLast((event) => event.type === "message_end" && event.message.role === "assistant");
      const assistant = final?.type === "message_end" && final.message.role === "assistant" ? final.message : undefined;
      const aborted = terminal?.aborted === true;
      if (!aborted && assistant?.stopReason === "error") {
        throw this.#diagnostic("Pi RPC 模型请求失败。" + (assistant.errorMessage ?? ""));
      }
      const answer = aborted ? "" : assistant?.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("") ?? "";
      return { response, events, answer, aborted };
    } finally {
      clearTimeout(timer);
      this.#turn = undefined;
    }
  }

  abort(): Promise<Response<"abort">> {
    if (this.#resetting) return Promise.reject(new Error("Pi RPC 正在处理进行中的会话操作。"));
    const accepted = this.#turn?.accepted;
    return this.#aborting ??= Promise.resolve(accepted)
      .then(() => this.#send<"abort">({ type: "abort" }))
      .finally(() => { this.#aborting = undefined; });
  }

  close(): Promise<void> {
    return this.#closing ??= this.#shutdown();
  }

  #requireIdle(): void {
    if (this.#turn || this.#resetting || this.#aborting) throw new Error("Pi RPC 正在处理进行中的会话操作。");
  }

  async #send<T extends CommandName>(command: Command<T>): Promise<Response<T>> {
    if (this.#failure) throw this.#failure;
    const id = String(++this.#requestId);
    const line = JSON.stringify({ ...command, id }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.#fail(this.#diagnostic(`Pi RPC 命令 ${command.type} 超时。`)), this.#timeoutMs);
      this.#pending.set(id, {
        type: command.type,
        receive: (response) => {
          clearTimeout(timer);
          if (response.success) resolve(response as Response<T>);
          else reject(new Error(`Pi RPC 命令 ${command.type} 失败。${response.error}`));
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.#child.stdin.write(line);
    });
  }

  #receive(line: string, onRecord?: PiRpcClientOptions["onRecord"]): void {
    if (this.#failure) return;
    let record: PiRpcRecord;
    try {
      record = JSON.parse(line) as PiRpcRecord;
      if (!record || typeof record.type !== "string") throw new Error();
    } catch {
      this.#fail(this.#diagnostic("Pi RPC 返回了无效 JSONL。"));
      return;
    }
    try {
      onRecord?.(record);
    } catch (error) {
      this.#fail(new Error("Pi RPC 记录回调失败。", { cause: error }));
      return;
    }
    if (record.type === "response") {
      const pending = this.#pending.get(record.id);
      if (!pending || pending.type !== record.command || typeof record.success !== "boolean") {
        this.#fail(this.#diagnostic("Pi RPC 返回了无法匹配的命令响应。"));
        return;
      }
      this.#pending.delete(record.id);
      pending.receive(record);
      return;
    }
    this.#turn?.events.push(record);
    if (record.type === "agent_settled") this.#turn?.settle(record);
  }

  #diagnostic(message: string): Error {
    const stderr = this.#stderr.trim();
    return new Error(stderr ? `${message}\n${stderr}` : message);
  }

  #rejectPending(error: Error): void {
    this.#failure ??= error;
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
    this.#pending.clear();
    this.#turn?.reject(this.#failure);
  }

  #fail(error: Error): void {
    this.#rejectPending(error);
    void this.close();
  }

  async #shutdown(): Promise<void> {
    this.#rejectPending(new Error("Pi RPC 客户端已关闭。"));
    this.#child.stdin.end();
    const terminate = setTimeout(() => this.#child.kill("SIGTERM"), 2000);
    const kill = setTimeout(() => this.#child.kill("SIGKILL"), 3000);
    try {
      await this.#exited;
    } finally {
      clearTimeout(terminate);
      clearTimeout(kill);
    }
  }
}
