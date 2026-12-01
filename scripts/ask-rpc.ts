import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { analyticsRpcProcess, PiRpcClient } from "../src/adapters/pi/rpc-client.ts";

const usage = '用法  npm run ask:rpc -- [--sales] "问题" ["追问" ...]';

function redactor(env: NodeJS.ProcessEnv) {
  const secrets = Object.entries(env).flatMap(([key, value]) =>
    value && value.length >= 6 && /api.?key|password|secret|token|credential|authorization/iu.test(key) ? [value] : []);
  secrets.sort((left, right) => right.length - left.length);
  return (message: string) => secrets.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), message);
}

async function main() {
  const { values, positionals: questions } = parseArgs({
    options: { sales: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (!questions.length || questions.some((question) => !question.trim())) throw new Error(usage);

  const envFile = fileURLToPath(new URL("../.env", import.meta.url));
  if (existsSync(envFile)) loadEnvFile(envFile);
  const env = { ...process.env };
  if (values.sales) env.ANALYTICS_PROFILE = "sales";
  const redact = redactor(env);

  let interrupted = false;
  let prompting = false;
  let abortResult: Promise<Error | undefined> | undefined;
  const interrupt = () => {
    interrupted = true;
    process.exitCode = 130;
    if (prompting) abortResult ??= client.abort().then(() => undefined, (error: Error) => error);
  };
  const client = new PiRpcClient({
    ...analyticsRpcProcess(env),
    onRecord(record) {
      const line = JSON.stringify(record, (key, value: unknown) =>
        typeof value === "string" && key !== "type" && key !== "command" && key !== "id" ? redact(value) : value);
      process.stdout.write(line + "\n");
    },
    onStderr: (chunk) => process.stderr.write(redact(chunk)),
  });
  process.on("SIGINT", interrupt);
  try {
    await client.command({ type: "get_state" });
    for (const question of questions) {
      if (interrupted) break;
      prompting = true;
      await client.ask(question);
      prompting = false;
    }
    const abortError = await abortResult;
    if (abortError) throw abortError;
  } finally {
    await client.close();
    process.off("SIGINT", interrupt);
  }
}

main().catch((error: Error) => {
  console.error(redactor(process.env)(error.message));
  process.exitCode ||= 1;
});
