import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../../", import.meta.url));
const fixture = [
  "scripts/pi.mjs", "--mode", "rpc", "--no-session", "--no-approve",
  "--extension", "./.pi/extensions/analytics.ts", "--extension", "./tests/fixtures/stage3-model.ts",
  "--tools", "cube_search,cube_ask,cube_query", "--provider", "stage3-local", "--model", "analytics-fixture",
];

const secrets = Object.entries(process.env)
  .filter(([name, value]) => value?.length >= 6 && /(?:api.?key|password|secret|token|credential|authorization)/i.test(name))
  .map(([, value]) => value).sort((a, b) => b.length - a.length);

export function redact(message) {
  return secrets.reduce((safe, secret) => safe.replaceAll(secret, "[redacted]"), String(message))
    .replace(/(?:sk-[a-z\d_-]{6,}|bearer\s+[a-z\d._-]{8,})/gi, "[redacted]");
}

export function startPi({ live, fewShot, fixedNow, tracePath }) {
  const args = live ? ["scripts/ask.mjs", "--sales", "--rpc"] : fixture;
  const child = spawn(process.execPath, args, {
    cwd: project, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    env: {
      ...process.env, ANALYTICS_PROFILE: "sales", ANALYTICS_FIXED_NOW: fixedNow,
      ANALYTICS_FEW_SHOT: String(Number(fewShot)), ANALYTICS_TRACE_PATH: tracePath,
    },
  });
  const closed = once(child, "close").catch(() => []);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stream = lines[Symbol.asyncIterator]();
  let stderr = "";
  let commandId = 0;
  let expired = false;
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const deadline = setTimeout(() => {
    expired = true;
    child.stdin.end();
    lines.close();
    child.kill();
  }, live ? 300_000 : 45_000);

  function send(type, fields = {}) {
    const id = String(++commandId);
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + "\n");
    return id;
  }

  async function next() {
    const { value, done } = await stream.next();
    if (expired) throw new Error("第三阶段 Pi RPC 验收超时");
    if (done) throw new Error("Pi RPC 已退出。" + redact(stderr));
    try {
      return JSON.parse(value);
    } catch {
      throw new Error("Pi RPC 返回了无效 JSON。" + redact(stderr));
    }
  }

  async function command(type, fields) {
    const id = send(type, fields);
    while (true) {
      const event = await next();
      if (event.type === "response" && event.id === id) {
        assert.ok(event.success, redact(event.error));
        return event.data;
      }
    }
  }

  async function ask(question, sessionId) {
    const id = send("prompt", { message: question });
    const calls = [];
    const starts = new Map();
    const answers = [];
    let modelProblem;
    while (true) {
      const event = await next();
      if (event.type === "response" && event.id === id) {
        assert.ok(event.success, redact(event.error));
        assert.equal(event.data.disposition, "started", "Pi 未启动问数回合");
      }
      if (event.type === "tool_execution_start") starts.set(event.toolCallId, event.args);
      if (event.type === "tool_execution_end") {
        calls.push({
          tool: event.toolName, args: starts.get(event.toolCallId), result: event.result?.details,
          isError: event.isError, durationMs: event.durationMs,
        });
      }
      if (event.type === "message_end" && event.message?.role === "assistant") {
        if (event.message.errorMessage) modelProblem = redact(event.message.errorMessage);
        for (const block of event.message.content) if (block.type === "text") answers.push(redact(block.text));
      }
      if (event.type === "message_end" && event.message?.customType === "analytics-clarification") {
        calls.push({ tool: "应用兜底澄清", result: event.message.details });
      }
      if (event.type === "agent_settled") break;
    }
    if (modelProblem) throw new Error("模型请求失败。" + modelProblem);
    if (calls.some(({ result }) => result?.code === "CUBE_UNAVAILABLE")) throw new Error("Cube 查询失败，评测中止。");
    return { question, sessionId, calls, answer: answers.join("\n") };
  }

  async function close() {
    clearTimeout(deadline);
    child.stdin.end();
    lines.close();
    const [code] = await Promise.race([closed, delay(3000, [], { ref: false })]);
    if (code === undefined) child.kill();
  }

  return { command, ask, close };
}
