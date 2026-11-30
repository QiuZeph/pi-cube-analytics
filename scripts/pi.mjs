import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectDirectory = fileURLToPath(new URL("../", import.meta.url));
const agentDirectory = fileURLToPath(new URL("../.pi-local/", import.meta.url));
const prompt = fileURLToPath(new URL("../prompts/analytics.md", import.meta.url));
const cli = fileURLToPath(
  new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url),
);

const result = spawnSync(
  process.execPath,
  [
    cli,
    "--agent-dir", agentDirectory,
    "--no-builtin-tools",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-context-files",
    "--system-prompt", prompt,
    ...process.argv.slice(2),
  ],
  { cwd: projectDirectory, stdio: "inherit" },
);

if (result.error) {
  console.error(result.error.message);
}
process.exitCode = result.status ?? 1;
