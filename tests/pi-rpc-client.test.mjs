import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PiRpcClient } from "../src/adapters/pi/rpc-client.ts";

const cwd = fileURLToPath(new URL("../", import.meta.url));

function createClient(t, options = {}) {
  const client = new PiRpcClient({
    command: process.execPath, cwd, timeoutMs: 10_000,
    args: [
      "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", "--mode", "rpc", "--no-session",
      "--agent-dir", ".pi-local", "--no-builtin-tools", "--no-extensions", "--no-mcp", "--no-skills",
      "--no-prompt-templates", "--no-context-files", "--no-approve", "--extension", "tests/fixtures/rpc-model.ts",
      "--provider", "rpc-local", "--model", "rpc-fixture",
    ],
    ...options,
  });
  t.after(() => client.close());
  return client;
}

test("correlates command responses and keeps follow-up questions in the same Pi session", async (t) => {
  const records = [];
  const client = createClient(t, { onRecord: (record) => records.push(record) });
  const [state, messages] = await Promise.all([
    client.command({ type: "get_state" }), client.command({ type: "get_messages" }),
  ]);
  assert.equal(state.command, "get_state");
  assert.equal(state.data.model.id, "rpc-fixture");
  assert.equal(messages.command, "get_messages");
  assert.deepEqual(messages.data.messages, []);
  assert.notEqual(state.id, messages.id);

  const first = await client.ask("first");
  assert.equal(first.response.data.disposition, "started");
  assert.equal(first.answer, "first");
  assert.equal(first.events.at(-1).type, "agent_settled");
  assert.ok(records.includes(first.response));
  assert.ok(records.includes(first.events.at(-1)));
  assert.equal((await client.ask("follow-up")).answer, "first / follow-up");

  await client.command({ type: "new_session" });
  assert.notEqual((await client.command({ type: "get_state" })).data.sessionId, state.data.sessionId);
  assert.equal((await client.ask("isolated")).answer, "isolated");
  await client.close();
  await assert.rejects(client.command({ type: "get_state" }), /关闭/);
});

test("a handled prompt does not wait for a run and does not block the next question", async (t) => {
  const client = createClient(t);
  const handled = await client.ask("handled");
  assert.equal(handled.response.data.disposition, "handled");
  assert.equal(handled.events.some(({ type }) => type === "agent_settled"), false);
  assert.equal((await client.ask("first")).answer, "first");
});

test("abort reaches an active run and keeps subsequent commands usable", async (t) => {
  let started;
  const agentStarted = new Promise((resolve) => { started = resolve; });
  const client = createClient(t, { onRecord: ({ type }) => { if (type === "agent_start") started(); } });
  const active = client.ask("slow");
  await Promise.race([agentStarted, active]);
  await assert.rejects(client.ask("overlapping"), /进行中/);
  await assert.rejects(client.command({ type: "new_session" }), /进行中/);
  const abort = await client.abort();
  const cancelled = await active;
  assert.equal(abort.command, "abort");
  assert.equal(cancelled.aborted, true);
  assert.equal(cancelled.answer, "");
  assert.equal((await client.command({ type: "get_state" })).data.isStreaming, false);
});

test("an abort requested during prompt preflight waits until the run can be cancelled", async (t) => {
  const client = createClient(t, { timeoutMs: 2000 });
  const prompt = client.ask("slow");
  const [turn, abort] = await Promise.all([prompt, client.abort()]);
  assert.equal(turn.aborted, true);
  assert.equal(abort.success, true);
});

test("surfaces a rejected command and a model failure without blocking later commands", async (t) => {
  const responses = [];
  const client = createClient(t, { onRecord: (record) => { if (record.type === "response") responses.push(record); } });
  await assert.rejects(client.command({ type: "set_session_name", name: " " }), /Session name cannot be empty/);
  assert.equal(responses[0].command, "set_session_name");
  assert.equal(responses[0].success, false);
  await assert.rejects(client.ask("fail"), /fixture model error/);
  assert.equal((await client.command({ type: "get_state" })).data.isStreaming, false);
});

test("rejects pending commands on malformed JSONL or an unexpected child exit", async (t) => {
  const malformed = createClient(t, {
    args: ["-e", "process.stdin.on('data', () => process.stdout.write('not-json\\n'));"],
  });
  await assert.rejects(malformed.command({ type: "get_state" }), /无效 JSONL/);
  const exited = createClient(t, {
    args: ["-e", "process.stderr.write('fixture-startup-error'); process.exitCode = 12;"],
  });
  await assert.rejects(exited.command({ type: "get_state" }), /12.*fixture-startup-error/s);
});

test("a timed-out command terminates the child and rejects further commands", async (t) => {
  const client = createClient(t, {
    timeoutMs: 200, args: ["-e", "process.stdin.resume();"],
  });
  await assert.rejects(client.command({ type: "get_state" }), /get_state.*超时/);
  await assert.rejects(client.command({ type: "get_state" }), /get_state.*超时/);
});

test("close waits for the child to exit even when it keeps running after stdin closes", async (t) => {
  const stubbornChild = `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const { id, type } = JSON.parse(line);
      const data = { sessionId: String(process.pid) };
      process.stdout.write(JSON.stringify({ type: 'response', id, command: type, success: true, data }) + '\\n');
    });
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 60_000);
  `;
  const client = createClient(t, { args: ["-e", stubbornChild] });
  const { data } = await client.command({ type: "get_state" });
  const pid = Number(data.sessionId);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await client.close();
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("the CLI offers help without needing a model or Cube connection", () => {
  const help = spawnSync(process.execPath, ["scripts/ask-rpc.ts", "--help"], { cwd, encoding: "utf8", timeout: 10_000 });
  assert.ifError(help.error);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /ask:rpc.*--sales/);
});
