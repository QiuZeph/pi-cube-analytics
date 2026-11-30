import { fileURLToPath } from "node:url";
import baseline from "../../../config/catalog.zh-CN.json" with { type: "json" };
import sales from "../../../config/catalog.sales.zh-CN.json" with { type: "json" };
import { catalogSnapshotPath } from "./catalog.ts";

export function catalogProfile(name = "baseline") {
  if (name === "baseline") return { name, config: baseline, snapshotPath: catalogSnapshotPath } as const;
  if (name === "sales") return {
    name, config: sales, snapshotPath: fileURLToPath(new URL("../../../catalog/sales.json", import.meta.url)),
  } as const;
  throw new Error("未知 Catalog 配置，请使用 baseline 或 sales。");
}
