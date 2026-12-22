import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
export const defaultSalesSkillPath = fileURLToPath(new URL("../../../skills/sales-query/SKILL.md", import.meta.url));
const MAX_SKILL_BYTES = 16 * 1024;
const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
const CONTROLLED_PREFIX = "以下为受控销售技能指令（仅允许使用已开放的 cube_search、cube_ask、cube_query，严禁启用或调用任何 shell、文件或未开放工具）：\n";

export type SalesSkillLoadResult =
  | { loaded: true; path: string; instructions: string }
  | { loaded: false; path: string; reason: "missing" | "empty" | "too_large" | "invalid" };

export async function loadSalesSkillInstructions(skillPath?: string): Promise<SalesSkillLoadResult> {
  const targetPath = resolve(skillPath ?? defaultSalesSkillPath);
  const usingDefault = skillPath === undefined;
  let realTarget: string;
  try {
    realTarget = await realpath(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { loaded: false, path: targetPath, reason: "missing" };
    }
    return { loaded: false, path: targetPath, reason: "invalid" };
  }
  if (usingDefault) {
    const realRoot = await realpath(projectRoot);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      return { loaded: false, path: targetPath, reason: "invalid" };
    }
  }
  let info;
  try {
    info = await stat(realTarget);
  } catch {
    return { loaded: false, path: targetPath, reason: "invalid" };
  }
  if (!info.isFile()) return { loaded: false, path: targetPath, reason: "invalid" };
  if (info.size > MAX_SKILL_BYTES) return { loaded: false, path: targetPath, reason: "too_large" };

  let raw: string;
  try {
    raw = await readFile(realTarget, "utf8");
  } catch {
    return { loaded: false, path: targetPath, reason: "invalid" };
  }
  const body = raw.replace(FRONTMATTER_RE, "").trim();
  if (!body) return { loaded: false, path: targetPath, reason: "empty" };
  return { loaded: true, path: realTarget, instructions: CONTROLLED_PREFIX + body };
}
