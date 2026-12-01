import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const arguments_ = process.argv.slice(2);
assert.ok(!arguments_.length || arguments_.length === 1 && arguments_[0] === "--live", "用法：npm run verify:stage4 [-- --live]");
const cwd = fileURLToPath(new URL("../", import.meta.url));
const checks = [
  ["--test", "tests/stage4-http.test.mjs", "tests/stage4-oidc.test.mjs", "tests/pi-host-events.test.mjs", "tests/pi-sdk-session.test.mjs"],
  ["scripts/verification/stage4-permissions.mjs"],
  ["scripts/verify-stage4-http.mjs"],
  ["scripts/verify-stage4-rpc.mjs"],
];
if (arguments_.includes("--live")) checks.push(["scripts/verify-stage4-rpc.mjs", "--live"]);

for (const args of checks) {
  const result = spawnSync(process.execPath, args, {
    cwd, env: { ...process.env, ANALYTICS_SDK_INTEGRATION: "1" },
    stdio: "inherit", windowsHide: true, timeout: 90_000,
  });
  if (result.error || result.status !== 0) {
    if (result.error) console.error("第四阶段验收进程失败：" + result.error.code);
    process.exitCode = result.status || 1;
    break;
  }
}
if (!process.exitCode) console.log("第四阶段本地验收通过。");
