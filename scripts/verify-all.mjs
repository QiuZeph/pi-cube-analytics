import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== "--live")) {
  console.error("用法：npm run verify:all [-- --live]");
  process.exit(2);
}

const live = args.includes("--live");
const checks = [
  { label: "TypeScript 类型检查", args: ["node_modules/typescript/bin/tsc", "--project", "tsconfig.json"], timeout: 120_000 },
  { label: "自动化测试", args: ["--test"], timeout: 120_000 },
  { label: "阶段一：Cube 与 PostgreSQL 对账", args: ["--env-file=.env", "scripts/verify-stage1.ts"], timeout: 120_000 },
  { label: "销售十月独立 SQL 基线", args: ["--env-file=.env", "scripts/verify-sales-baseline.mjs"], timeout: 30_000 },
  { label: "阶段二：终端问数与多轮状态", args: ["--env-file=.env", "scripts/verify-stage2.mjs"], timeout: 120_000 },
  { label: "阶段三：销售分析与 Few-shot 评测", args: ["--env-file=.env", "scripts/verify-stage3.mjs"], timeout: 180_000 },
  { label: "阶段四：HTTP/SSE、RPC 与权限", args: ["--env-file=.env", "scripts/verify-stage4.mjs"], timeout: 420_000 },
  { label: "MCP 查询与区域权限", args: ["--env-file=.env", "scripts/verify-mcp.mjs"], timeout: 120_000 },
  { label: "销售独立评测基准", args: ["--env-file=.env", "scripts/evaluate-sales.mjs"], timeout: 120_000 },
  { label: "销售回归基准", args: ["--env-file=.env", "scripts/evaluate-sales.mjs", "--suite", "regression"], timeout: 120_000 },
];

if (live) {
  checks.push(
    { label: "阶段二：DeepSeek 联调", args: ["--env-file=.env", "scripts/verify-stage2.mjs", "--live"], timeout: 240_000 },
    { label: "阶段三：DeepSeek Few-shot 对比", args: ["--env-file=.env", "scripts/verify-stage3.mjs", "--live"], timeout: 660_000 },
    { label: "阶段四：DeepSeek RPC 联调", args: ["--env-file=.env", "scripts/verify-stage4.mjs", "--live"], timeout: 180_000 },
    { label: "DeepSeek HTTP/SSE 与 MCP 对账", args: ["--env-file=.env", "scripts/verify-mcp.mjs", "--live"], timeout: 180_000 },
  );
}

for (const [index, check] of checks.entries()) {
  console.log(`\n[${index + 1}/${checks.length}] ${check.label}`);
  const result = spawnSync(process.execPath, check.args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
    timeout: check.timeout,
  });

  if (result.error || result.status !== 0) {
    if (result.error?.code === "ETIMEDOUT") {
      console.error(`${check.label} 超过 ${Math.round(check.timeout / 1000)} 秒，已停止后续验收。`);
    } else if (result.error) {
      console.error(`${check.label} 启动失败：${result.error.message}`);
    } else {
      console.error(`${check.label} 失败，退出码：${result.status ?? "unknown"}。已停止后续验收。`);
    }
    process.exit(result.status && result.status > 0 ? result.status : 1);
  }
}

console.log(`\n全部${live ? "本地与真实模型" : "本地"}验收通过。`);
