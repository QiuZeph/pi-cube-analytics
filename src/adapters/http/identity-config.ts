import { createHash } from "node:crypto";
import catalogConfig from "../../../config/catalog.sales.zh-CN.json" with { type: "json" };
import { tenantOf, type AnalyticsIdentity } from "../../application/access-scope.ts";
import type { HttpAuth } from "./server.ts";

const allowedRegions = new Set(catalogConfig.dimensions.filter(d => d.id === "region").flatMap(({ values }) => values?.map(({ id }) => id) ?? []));
const allowedTags = new Set(catalogConfig.metrics.flatMap(({ accessTags }) => accessTags));

function textList(input: unknown, allowed: Set<string>, required: boolean): string[] | undefined {
  if (!Array.isArray(input) || (required && !input.length)
    || input.some((value) => typeof value !== "string" || !allowed.has(value))
    || new Set(input).size !== input.length) return;
  return [...input];
}

function decodeIdentity(subject: unknown, value: unknown) {
  if (typeof subject !== "string" || !subject.trim() || subject.length > 255
    || !value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("身份目录条目无效。");
  }
  const { regions, accessTags, tenantId, maskProductNames } = value as Record<string, unknown>;
  const regionIds = textList(regions, allowedRegions, true);
  const tags = textList(accessTags, allowedTags, false);
  if (!regionIds || !tags) throw new Error("身份目录的区域或权限标签无效。");
  if ((tenantId !== undefined && typeof tenantId !== "string")
    || (maskProductNames !== undefined && typeof maskProductNames !== "boolean")) throw Error("租户或脱敏配置无效");
  const identity = { subject, regions: regionIds, accessTags: tags,
    ...(tenantId !== undefined ? { tenantId } : {}), ...(maskProductNames !== undefined ? { maskProductNames } : {}) };
  tenantOf(identity);
  return identity;
}

function readConfig(source: string, name: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(name + " 必须是有效 JSON。");
  }
}

export function readDirectory(source: string, name = "ANALYTICS_HTTP_DIRECTORY") {
  const directory = readConfig(source, name);
  if (!directory || typeof directory !== "object" || Array.isArray(directory) || !Object.keys(directory).length) {
    throw new Error("身份目录至少需要一条授权。");
  }
  return new Map(Object.entries(directory).map(([subject, value]) => [subject, decodeIdentity(subject, value)]));
}

function fingerprint(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function createLocalAuth(source: string, name = "ANALYTICS_HTTP_LOCAL_USERS"): HttpAuth {
  const users = readConfig(source, name);
  if (!Array.isArray(users) || !users.length) throw new Error("本地身份至少需要一个授权账号。");
  const tokens = new Map<string, AnalyticsIdentity>();
  const subjects = new Set<string>();
  for (const user of users) {
    const identity = decodeIdentity(user?.subject, user);
    if (typeof user.token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/u.test(user.token)) {
      throw new Error("本地身份令牌需要 32 到 128 个 URL 安全字符。");
    }
    const key = fingerprint(user.token);
    const account = JSON.stringify([tenantOf(identity), identity.subject]);
    if (tokens.has(key) || subjects.has(account)) throw new Error("本地身份或令牌重复。");
    tokens.set(key, identity);
    subjects.add(account);
  }
  return {
    authenticate(request) {
      const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/iu.exec(request.headers.authorization ?? "")?.[1];
      if (!token) return;
      const authSessionId = fingerprint(token);
      const identity = tokens.get(authSessionId);
      return identity && { ...identity, authSessionId, isActive: () => tokens.has(authSessionId) };
    },
    dispose() { tokens.clear(); },
  };
}
