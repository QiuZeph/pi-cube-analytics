import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectDirectory = fileURLToPath(new URL("../", import.meta.url));
const launcher = fileURLToPath(new URL("../scripts/pi.mjs", import.meta.url));
const smokeExtension = fileURLToPath(new URL("./fixtures/phase0-smoke.ts", import.meta.url));

test("the project launcher loads one explicitly selected tool and returns its result", () => {
  const run = spawnSync(
    process.execPath,
    [
      launcher,
      "--mode", "json",
      "--no-session",
      "--extension", smokeExtension,
      "--tools", "phase0_echo",
      "--provider", "phase0",
      "--model", "local-smoke",
      "运行本地扩展验收",
    ],
    { cwd: projectDirectory, encoding: "utf8", timeout: 30000 },
  );

  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const events = run.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const assistantError = events.find(
    (event) => event.type === "message_end" && event.message.stopReason === "error",
  );
  assert.equal(assistantError, undefined, assistantError?.message?.errorMessage);
  const toolCalls = events.filter((event) => event.type === "tool_execution_start");
  assert.deepEqual(toolCalls.map((event) => event.toolName), ["phase0_echo"]);
  const toolResult = events.find((event) => event.type === "tool_execution_end");
  assert.equal(toolResult?.result?.content?.[0]?.text, "扩展收到：Cube");
  const finalMessage = events.findLast(
    (event) => event.type === "message_end" && event.message.role === "assistant",
  );
  assert.equal(finalMessage?.message?.content?.[0]?.text, "本地工具调用通过：扩展收到：Cube");
});
