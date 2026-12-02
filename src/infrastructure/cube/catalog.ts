import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const catalogSnapshotPath = fileURLToPath(new URL("../../../catalog/latest.json", import.meta.url));

const nonBlank = Type.String({ pattern: "\\S" });
const distinctStrings = Type.Array(nonBlank, { uniqueItems: true });
const requiredStrings = Type.Array(nonBlank, { minItems: 1, uniqueItems: true });
// Built-in Cube granularities. This model declares no custom granularities.
const granularities = ["second", "minute", "hour", "day", "week", "month", "quarter", "year"] as const;
const dimensionSchema = Type.Object({
  id: nonBlank,
  title: nonBlank,
  aliases: requiredStrings,
  groupMembers: requiredStrings,
  filterMember: nonBlank,
  members: Type.Array(Type.Object({ member: nonBlank, type: nonBlank }), { minItems: 1, uniqueItems: true }),
  granularities: Type.Array(Type.Union(granularities.map((unit) => Type.Literal(unit))), { uniqueItems: true }),
  values: Type.Optional(Type.Array(Type.Object({ id: nonBlank, label: nonBlank, aliases: distinctStrings }), { minItems: 1 })),
});
const metricSchema = Type.Object({
  id: nonBlank,
  view: Type.Optional(nonBlank),
  member: nonBlank,
  aliases: requiredStrings,
  unit: nonBlank,
  yearCalendars: Type.Optional(Type.Array(Type.Union([Type.Literal("calendar"), Type.Literal("fiscal")]), { minItems: 1, uniqueItems: true })),
  fiscalYearStartMonth: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
  allowedGroupBy: distinctStrings,
  allowedFilters: distinctStrings,
  requiredFilters: distinctStrings,
  accessTags: requiredStrings,
});
const catalogConfigSchema = Type.Object({
  timezone: nonBlank,
  metrics: Type.Array(metricSchema, { minItems: 1 }),
  dimensions: Type.Array(dimensionSchema),
});
type Dimension = Static<typeof dimensionSchema>;
type Metric = Static<typeof metricSchema>;

type DimensionMapping = Pick<Dimension, "groupMembers" | "filterMember" | "members">;

export function resolveDimension<T extends DimensionMapping>(dimension: T, view?: string): T {
  if (!view) return dimension;
  const qualify = (member: string) => view + "." + member;
  return { ...dimension, groupMembers: dimension.groupMembers.map(qualify), filterMember: qualify(dimension.filterMember),
    members: dimension.members.map(({ member, type }) => ({ member: qualify(member), type })) };
}
type CubeMetaMember = { name: string; type: string; title?: string; description?: string };
type CubeMeta = {
  cubes: { measures: CubeMetaMember[]; dimensions: CubeMetaMember[] }[];
};

function uniqueById(entries: (Metric | Dimension)[]) {
  const ids = new Set(entries.map(({ id }) => id));
  if (ids.size !== entries.length) {
    throw new Error("Catalog 配置含重复业务 ID");
  }
  return ids;
}

function requireMember(members: Map<string, CubeMetaMember>, name: string, type: string) {
  const member = members.get(name);
  if (!member || member.type !== type) {
    throw new Error("Cube 成员缺失或类型不匹配：" + name + "，预期 " + type);
  }
  return member;
}

export function buildCatalog(config: unknown, metadata: unknown) {
  if (!Value.Check(catalogConfigSchema, config)) {
    const [issue] = Value.Errors(catalogConfigSchema, config);
    throw new Error("Catalog 配置无效 " + (issue.instancePath || "/") + "：" + issue.message);
  }
  try {
    if (/^[+-]/.test(config.timezone)) {
      throw new RangeError();
    }
    new Intl.DateTimeFormat("en", { timeZone: config.timezone });
  } catch (error) {
    throw new Error("Catalog 配置 timezone 必须是有效的命名时区：" + config.timezone, { cause: error });
  }

  const response = metadata as CubeMeta | null;
  if (!Array.isArray(response?.cubes)) {
    throw new Error("Cube /meta 返回值缺少 cubes 数组");
  }
  const measures = new Map(response.cubes.flatMap((cube) =>
    cube.measures.map((member) => [member.name, member] as const)));
  const dimensions = new Map(response.cubes.flatMap((cube) =>
    cube.dimensions.map((member) => [member.name, member] as const)));
  const dimensionIds = uniqueById(config.dimensions);
  uniqueById(config.metrics);

  for (const dimension of config.dimensions) {
    if (dimension.values && new Set(dimension.values.map(({ id }) => id)).size !== dimension.values.length) {
      throw new Error("Catalog 维度配置含重复的 values ID：" + dimension.id);
    }
    const declared = new Map(dimension.members.map(({ member, type }) => [member, type]));
    const mapped = [...dimension.groupMembers, dimension.filterMember];
    if (mapped.some((member) => !declared.has(member))) {
      throw new Error("Catalog 维度配置含未声明的成员：" + dimension.id);
    }
    if (dimension.granularities.length && mapped.some((member) => declared.get(member) !== "time")) {
      throw new Error("Catalog 配置 granularities 只能用于时间维度：" + dimension.id);
    }
  }

  const metrics = config.metrics.map((metric) => {
    if (Boolean(metric.yearCalendars?.includes("fiscal")) !== (metric.fiscalYearStartMonth !== undefined)) {
      throw new Error("Catalog 指标的财年口径与起始月份必须同时配置：" + metric.id);
    }
    const member = requireMember(measures, metric.member, "number");
    if (!member.title?.trim() || !member.description?.trim()) {
      throw new Error("Cube 指标缺少标题或口径：" + metric.member);
    }
    if ([...metric.allowedGroupBy, ...metric.allowedFilters].some((id) => !dimensionIds.has(id)) ||
        metric.requiredFilters.some((id) => !metric.allowedFilters.includes(id))) {
      throw new Error("Catalog 指标引用了无效维度：" + metric.id);
    }
    if (metric.view && !metric.member.startsWith(metric.view + ".")) {
      throw new Error("Catalog 指标成员不属于指定 View：" + metric.id);
    }
    const metricDimensions = new Set([...metric.allowedGroupBy, ...metric.allowedFilters]);
    for (const dimension of config.dimensions) {
      if (metric.view && !metricDimensions.has(dimension.id)) continue;
      for (const { member, type } of resolveDimension(dimension, metric.view).members) {
        requireMember(dimensions, member, type);
      }
    }
    return { ...metric, title: member.title, definition: member.description };
  });
  const entries = { timezone: config.timezone, metrics, dimensions: config.dimensions };
  const version = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
  return { version, generatedAt: new Date().toISOString(), ...entries };
}

export type Catalog = ReturnType<typeof buildCatalog>;

export async function writeCatalogSnapshot(path: string, config: unknown, metadata: unknown) {
  const catalog = buildCatalog(config, metadata);
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = path + "." + randomUUID() + ".tmp";
  await writeFile(temporaryPath, JSON.stringify(catalog, null, 2) + "\n", { flag: "wx" });
  try {
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath);
    throw error;
  }
  return catalog;
}

export async function readVerifiedCatalog(path: string, config: unknown, metadata: unknown) {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Catalog 快照不存在，请先运行 npm run catalog:build：" + path, { cause: error });
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("Catalog 快照包含无效 JSON：" + path, { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Catalog 快照必须是 JSON 对象：" + path);
  }

  const catalog = parsed as Catalog;
  const { generatedAt, ...entries } = catalog;
  const { generatedAt: _generatedAt, ...expected } = buildCatalog(config, metadata);
  if (entries.version !== expected.version) {
    throw new Error("Catalog 快照版本与当前配置或 Cube /meta 不一致，请运行 npm run catalog:build：" + path);
  }
  if (typeof generatedAt !== "string" || !Number.isFinite(Date.parse(generatedAt)) || !isDeepStrictEqual(entries, expected)) {
    throw new Error("Catalog 快照内容与当前配置和 Cube /meta 不一致，请运行 npm run catalog:build：" + path);
  }
  return catalog;
}
