import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { subQuestions } from "../src/adapters/pi/analytics-tools.ts";
import { readDirectory } from "../src/adapters/http/identity-config.ts";
import type { AnalyticsIdentity } from "../src/application/access-scope.ts";
import { createAnalytics } from "../src/application/analytics.ts";
import type { AnalyticsData } from "../src/application/analytics-data.ts";
import type { AnalyticsCatalog } from "../src/domain/analytics-catalog.ts";
import { QueryAborted, type DynamicPlan, type QueryState } from "../src/domain/query-state.ts";
import { createCubeAnalytics } from "../src/infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../src/infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../src/infrastructure/cube/client.ts";

const MAX_STDIN_BYTES = 16 * 1024;
const ALLOWED_IDENTITY_KEYS = new Set(["subject", "regions", "accessTags", "tenantId", "maskProductNames"]);

export const planEnvelopeSchema: TSchema = subQuestions;

export type CliMode = "check" | "execute";

export type CliResult =
  | {
    ok: true;
    mode: "check";
    executed: false;
    catalogVersion: string;
    subject: string;
    identitySource: "env" | "default-check-scope";
    plan: {
      kind: "subquestions";
      time?: QueryState["time"];
      steps: DynamicPlan["steps"];
    };
  }
  | {
    ok: true;
    mode: "execute";
    executed: true;
    catalogVersion: string;
    subject: string;
    requestId: string;
    metric: { id: string; title: string; definition: string; unit: string };
    timezone: string;
    regionLabel?: string;
    productLabel?: string;
    columns: { key: string; title: string }[];
    rows: Record<string, unknown>[];
    truncated: boolean;
    steps: {
      id: string;
      dependsOn?: string;
      requestId: string;
      rowCount: number;
      state: QueryState;
    }[];
  }
  | {
    ok: false;
    mode: CliMode;
    executed: boolean;
    code: string;
    message: string;
  };

class CliError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function parseArgs(argv: readonly string[]): { mode: CliMode; help: boolean } {
  let mode: CliMode = "check";
  let help = false;
  for (const arg of argv) {
    if (arg === "--execute") {
      if (mode === "execute") throw new CliError("INVALID_INPUT", "重复参数：--execute");
      mode = "execute";
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new CliError("INVALID_INPUT", "不支持的命令行参数；仅允许默认检查模式或 --execute，禁止传入 SQL、命令或身份参数。");
    }
  }
  return { mode, help };
}

function resolveNow(env: NodeJS.ProcessEnv): () => Date {
  const fixed = env.ANALYTICS_FIXED_NOW;
  if (!fixed) return () => new Date();
  const parsed = new Date(fixed);
  if (!Number.isFinite(parsed.getTime())) {
    throw new CliError("INVALID_CONFIG", "ANALYTICS_FIXED_NOW 日期无效。");
  }
  return () => new Date(parsed.getTime());
}

export function resolveTrustedIdentity(
  env: NodeJS.ProcessEnv,
  mode: CliMode,
  catalog: AnalyticsCatalog,
): { identity: AnalyticsIdentity; source: "env" | "default-check-scope" } {
  const rawIdentity = env.ANALYTICS_PLAN_IDENTITY?.trim();
  const subjectName = env.ANALYTICS_PLAN_SUBJECT?.trim();
  if (rawIdentity && subjectName) {
    throw new CliError("INVALID_IDENTITY", "请只配置 ANALYTICS_PLAN_IDENTITY 或 ANALYTICS_PLAN_SUBJECT 其中之一。");
  }
  if (rawIdentity) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawIdentity);
    } catch {
      throw new CliError("INVALID_IDENTITY", "ANALYTICS_PLAN_IDENTITY 必须是有效 JSON 对象。");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError("INVALID_IDENTITY", "ANALYTICS_PLAN_IDENTITY 必须是 JSON 对象。");
    }
    const record = parsed as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ALLOWED_IDENTITY_KEYS.has(key)) {
        throw new CliError("INVALID_IDENTITY", "ANALYTICS_PLAN_IDENTITY 包含未允许的字段（严禁在身份配置中放入密码、令牌或未知字段）。");
      }
    }
    const { subject, ...rest } = record;
    if (typeof subject !== "string" || !subject.trim()) {
      throw new CliError("INVALID_IDENTITY", "ANALYTICS_PLAN_IDENTITY 缺少有效的 subject。");
    }
    try {
      const directory = readDirectory(JSON.stringify({ [subject]: rest }), "ANALYTICS_PLAN_IDENTITY");
      return { identity: directory.get(subject)!, source: "env" };
    } catch (error) {
      throw new CliError("INVALID_IDENTITY", error instanceof Error ? error.message : "受信身份配置无效。");
    }
  }
  if (subjectName) {
    const directorySource = env.ANALYTICS_HTTP_DIRECTORY?.trim();
    if (!directorySource) {
      throw new CliError("INVALID_IDENTITY", "配置 ANALYTICS_PLAN_SUBJECT 时必须提供受信环境中的 ANALYTICS_HTTP_DIRECTORY。");
    }
    try {
      const directory = readDirectory(directorySource, "ANALYTICS_HTTP_DIRECTORY");
      const identity = directory.get(subjectName);
      if (!identity) throw new CliError("FORBIDDEN", "受信身份目录中不存在指定的 ANALYTICS_PLAN_SUBJECT。");
      return { identity, source: "env" };
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new CliError("INVALID_IDENTITY", error instanceof Error ? error.message : "受信身份目录无效。");
    }
  }
  if (mode === "execute") {
    throw new CliError(
      "IDENTITY_REQUIRED",
      "使用 --execute 执行前，必须在受信环境中配置 ANALYTICS_PLAN_IDENTITY（或 ANALYTICS_PLAN_SUBJECT 与 ANALYTICS_HTTP_DIRECTORY）。",
    );
  }
  const regionIds = catalog.dimensions.find((dimension) => dimension.id === "region")?.values?.map(({ id }) => id) ?? [];
  return {
    identity: {
      subject: "local-plan-check",
      accessTags: ["sales"],
      regions: regionIds,
    },
    source: "default-check-scope",
  };
}

async function readStrictJsonStdin(): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new CliError("INVALID_INPUT", "标准输入超过 16 KiB 限制。");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new CliError("INVALID_INPUT", "请通过 stdin 提供严格 JSON 计划对象。");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError("INVALID_INPUT", "标准输入必须是严格 JSON，不接受 SQL、命令或纯文本。");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliError("INVALID_INPUT", "标准输入顶层必须是 JSON 对象。");
  }
  return parsed;
}

function validateEnvelope(payload: unknown): DynamicPlan {
  if (!Value.Check(planEnvelopeSchema, payload)) {
    const [issue] = Value.Errors(planEnvelopeSchema, payload);
    const path = issue?.instancePath || "/";
    throw new CliError("INVALID_INPUT", `计划结构不符合受限 Schema（${path}）：${issue?.message ?? "包含未知字段或参数越界"}`);
  }
  return (payload as { plan: DynamicPlan }).plan;
}

function buildPlanTurnText(plan: DynamicPlan, catalog: AnalyticsCatalog): string {
  const knownMetricIds = new Set(catalog.metrics.map(({ id }) => id));
  const parts = [...new Set(plan.steps.map((step) => step.metric).filter((id) => knownMetricIds.has(id)))];
  if ("year" in plan.time && plan.time.basis) {
    parts.push(plan.time.basis === "fiscal" ? "财年" : "自然年");
  }
  return parts.join(" ");
}

async function loadLocalSalesCatalog(): Promise<AnalyticsCatalog> {
  const { config, snapshotPath } = catalogProfile("sales");
  try {
    const raw = await readFile(snapshotPath, "utf8");
    const parsed = JSON.parse(raw) as AnalyticsCatalog;
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.metrics) && Array.isArray(parsed.dimensions)) {
      return parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CliError("INVALID_CONFIG", "本地销售目录快照读取失败。");
    }
  }
  return {
    version: "local-config",
    timezone: config.timezone,
    metrics: config.metrics.map((metric) => ({
      ...metric,
      title: metric.aliases[0],
      definition: metric.id,
    })),
    dimensions: config.dimensions.map((dimension) => ({
      id: dimension.id,
      title: dimension.title,
      aliases: dimension.aliases,
      granularities: dimension.granularities,
      ...("values" in dimension && dimension.values ? { values: dimension.values } : {}),
    })),
  };
}

export async function runCheckOnly(
  plan: DynamicPlan,
  catalog: AnalyticsCatalog,
  identity: AnalyticsIdentity,
  identitySource: "env" | "default-check-scope",
  now: () => Date,
): Promise<CliResult> {
  const ctrl = new AbortController();
  let validated = false;
  let firstState: QueryState | undefined;
  const dryRunData: AnalyticsData = {
    async lookupCustomers() {
      throw new Error("check-only mode must not query customers");
    },
    async execute(state) {
      validated = true;
      firstState = state;
      ctrl.abort();
      throw new QueryAborted("dry-run-check", "not_found");
    },
  };
  const app = createAnalytics({
    catalog,
    accessTags: identity.accessTags,
    identity,
    now,
    data: dryRunData,
  });
  app.beginTurn(buildPlanTurnText(plan, catalog));
  const outcome = await app.runPlan(plan, ctrl.signal);
  if (validated && outcome.kind === "cancelled") {
    return {
      ok: true,
      mode: "check",
      executed: false,
      catalogVersion: catalog.version,
      subject: identity.subject,
      identitySource,
      plan: {
        kind: plan.kind,
        time: firstState?.time,
        steps: plan.steps,
      },
    };
  }
  if (outcome.kind === "error") {
    return {
      ok: false,
      mode: "check",
      executed: false,
      code: outcome.code,
      message: outcome.message,
    };
  }
  return {
    ok: false,
    mode: "check",
    executed: false,
    code: "INVALID_INPUT",
    message: "计划校验未通过。",
  };
}

async function runExecute(
  plan: DynamicPlan,
  identity: AnalyticsIdentity,
  now: () => Date,
): Promise<CliResult> {
  let loadCalled = false;
  try {
    const { config, snapshotPath } = catalogProfile("sales");
    const metaClient = createLocalCubeClient();
    const catalogSnapshot = await readVerifiedCatalog(snapshotPath, config, await metaClient.meta());
    const scopedClient = createLocalCubeClient(identity);
    const adapter = createCubeAnalytics(catalogSnapshot, (query, options) => {
      loadCalled = true;
      return scopedClient.load(query, { ...options, fresh: true });
    });
    const app = createAnalytics({
      catalog: adapter.catalog,
      accessTags: identity.accessTags,
      identity,
      now,
      data: adapter,
    });
    app.beginTurn(buildPlanTurnText(plan, adapter.catalog));
    const outcome = await app.runPlan(plan);
    if (outcome.kind === "result") {
      return {
        ok: true,
        mode: "execute",
        executed: true,
        catalogVersion: outcome.catalogVersion,
        subject: identity.subject,
        requestId: outcome.requestId,
        metric: outcome.metric,
        timezone: outcome.timezone,
        ...(outcome.regionLabel ? { regionLabel: outcome.regionLabel } : {}),
        ...(outcome.productLabel ? { productLabel: outcome.productLabel } : {}),
        columns: outcome.columns,
        rows: outcome.rows,
        truncated: outcome.truncated,
        steps: (outcome.steps ?? []).map((step) => ({
          id: step.id,
          ...(step.dependsOn ? { dependsOn: step.dependsOn } : {}),
          requestId: step.requestId,
          rowCount: step.rows.length,
          state: step.state,
        })),
      };
    }
    if (outcome.kind === "error") {
      return {
        ok: false,
        mode: "execute",
        executed: loadCalled,
        code: outcome.code,
        message: outcome.message,
      };
    }
    return {
      ok: false,
      mode: "execute",
      executed: loadCalled,
      code: "CANCELLED",
      message: outcome.message,
    };
  } catch (error) {
    const safe = sanitizeErrorMessage(error);
    return {
      ok: false,
      mode: "execute",
      executed: loadCalled,
      code: safe.code,
      message: safe.message,
    };
  }
}

function sanitizeErrorMessage(error: unknown): { code: string; message: string } {
  if (error instanceof CliError) {
    return { code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : "执行失败。";
  if (/CUBEJS_API_SECRET|MYSQL_|PASSWORD|TOKEN|API_KEY/i.test(message)) {
    return { code: "CONFIG_ERROR", message: "本地 Cube 或受信环境配置缺失或无效，请检查服务端环境变量。" };
  }
  return { code: "EXECUTION_ERROR", message };
}

function printUsage() {
  const lines = [
    "用法: node scripts/sales-plan.ts [--execute]",
    "",
    "说明:",
    "  - 仅从 stdin 读取严格 JSON（格式与 cube_query 的 subquestions 计划一致）。",
    "  - 默认仅校验计划结构、依赖链、步数、行数、时间与权限，不触碰数据库或 Cube。",
    "  - 显式传入 --execute 时，使用受信环境中的 ANALYTICS_PLAN_IDENTITY（或 ANALYTICS_PLAN_SUBJECT + ANALYTICS_HTTP_DIRECTORY）在本地受限执行。",
    "  - 禁止通过命令行或 stdin 传入 SQL、命令、密码或身份字段。",
  ];
  process.stdout.write(lines.join("\n") + "\n");
}

async function main() {
  let mode: CliMode = "check";
  try {
    const parsed = parseArgs(process.argv.slice(2));
    mode = parsed.mode;
    if (parsed.help) {
      printUsage();
      return;
    }
    const now = resolveNow(process.env);
    const payload = await readStrictJsonStdin();
    const plan = validateEnvelope(payload);
    const localCatalog = await loadLocalSalesCatalog();
    const { identity, source } = resolveTrustedIdentity(process.env, mode, localCatalog);
    // Always run the shared dry-run validation first without touching the database.
    const checked = await runCheckOnly(plan, localCatalog, identity, source, now);
    if (!checked.ok || mode === "check") {
      const output = mode === "execute" && !checked.ok ? { ...checked, mode: "execute" as const } : checked;
      process.stdout.write(JSON.stringify(output, null, 2) + "\n");
      process.exitCode = output.ok ? 0 : 1;
      return;
    }
    const executed = await runExecute(plan, identity, now);
    process.stdout.write(JSON.stringify(executed, null, 2) + "\n");
    process.exitCode = executed.ok ? 0 : 1;
  } catch (error) {
    const safe = sanitizeErrorMessage(error);
    const result: CliResult = {
      ok: false,
      mode,
      executed: false,
      code: safe.code,
      message: safe.message,
    };
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  await main();
}
