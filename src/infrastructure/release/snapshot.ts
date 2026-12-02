import { createHash } from "node:crypto";
import type { Catalog } from "../cube/catalog.ts";

export const indexKinds = ["elasticsearch", "milvus"] as const;
export type IndexKind = typeof indexKinds[number];
export type ReleaseValue = { dimensionId: string; id: string; label: string; aliases: string[] };
export type ReleaseSnapshot = { catalog: Catalog; sourceVersion: string; values: ReleaseValue[] };
export type IndexReceipt = {
  artifact: string;
  count: number;
  digest: string;
  embedding?: { model: string; revision: string; dimensions: number };
};
export type IndexState = {
  status: "pending" | "building" | "ready" | "failed";
  attemptId: string | null;
  receipt: IndexReceipt | null;
  error: string | null;
};
export type CatalogRelease = {
  id: string;
  baseGeneration: number;
  digest: string;
  published: boolean;
  snapshot: ReleaseSnapshot;
  indexes: Record<IndexKind, IndexState>;
};
export type IndexBuilder = (snapshot: ReleaseSnapshot, releaseId: string, attemptId: string) => Promise<IndexReceipt>;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b)).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}

function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }

export function orderedValues(values: ReleaseValue[]) {
  return [...values].sort((a, b) => compare(a.dimensionId, b.dimensionId) || compare(a.id, b.id));
}

export function snapshotDigest(snapshot: ReleaseSnapshot) {
  const { generatedAt: _, ...catalog } = snapshot.catalog;
  return createHash("sha256").update(JSON.stringify(canonical({
    sourceVersion: snapshot.sourceVersion, catalog, values: orderedValues(snapshot.values),
  }))).digest("hex");
}

export function makeReleaseSnapshot(catalog: Catalog, sourceVersion: string, products: {id: string; label: string}[]): ReleaseSnapshot {
  const values = catalog.dimensions.flatMap(dimension =>
    (dimension.values ?? []).map(value => ({ ...value, dimensionId: dimension.id })));
  values.push(...products.map(product => ({ ...product, dimensionId: "product", aliases: [] })));
  const snapshot = { catalog, sourceVersion, values: orderedValues(values) };
  validateSnapshot(snapshot);
  return snapshot;
}

export function validateSnapshot(snapshot: ReleaseSnapshot) {
  if (!snapshot.sourceVersion?.trim() || !snapshot.catalog.version || !snapshot.catalog.metrics.length) {
    throw new Error("Missing catalog or Cube model version");
  }
  const dimensions = new Set(snapshot.catalog.dimensions.map(d => d.id));
  const keys = new Set<string>();
  for (const value of snapshot.values) {
    if (!dimensions.has(value.dimensionId) || !value.id?.trim() || !value.label?.trim()
      || !Array.isArray(value.aliases) || value.aliases.some(a => typeof a !== "string" || !a.trim())) {
      throw new Error("Invalid catalog dimension value");
    }
    const key = JSON.stringify([value.dimensionId, value.id]);
    if (keys.has(key)) throw new Error("Duplicate dimension value ID: " + value.id);
    keys.add(key);
  }
}
