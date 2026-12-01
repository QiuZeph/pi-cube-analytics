import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createPool, type PoolConnection, type ResultSetHeader, type RowDataPacket } from "mysql2/promise";
import type { Catalog } from "../cube/catalog.ts";
import {
  indexKinds, orderedValues, snapshotDigest, validateSnapshot,
  type CatalogRelease, type IndexBuilder, type IndexKind, type IndexState, type ReleaseSnapshot,
} from "./snapshot.ts";

type Head = { id: string | null; generation: number };
type ReleaseRow = RowDataPacket & {
  base_generation: number;
  source_version: string;
  digest: string;
  catalog_header: Omit<Catalog, "metrics" | "dimensions">;
  published: number;
};
type MemberRow = RowDataPacket & { kind: "metric" | "dimension"; document: unknown };
type IndexRow = RowDataPacket & {
  kind: IndexKind;
  status: IndexState["status"];
  attemptId: string | null;
  receipt: IndexState["receipt"];
  error: string | null;
};

export function openReleaseStore(url: string) {
  const pool = createPool(url);

  async function transaction<T>(operation: (db: PoolConnection) => Promise<T>): Promise<T> {
    const db = await pool.getConnection();
    try {
      await db.beginTransaction();
      const result = await operation(db);
      await db.commit();
      return result;
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  }

  async function readHead(db: typeof pool | PoolConnection, lock = false): Promise<Head> {
    const [[row]] = await db.query<(RowDataPacket & Head)[]>(
      "SELECT release_id AS id, generation FROM catalog_release_pointer WHERE slot=1" + (lock ? " FOR UPDATE" : ""),
    );
    if (!row) throw new Error("Catalog release migration is required");
    return { id: row.id, generation: row.generation };
  }

  async function readRelease(db: PoolConnection, id: string): Promise<CatalogRelease> {
    const [[release]] = await db.execute<ReleaseRow[]>("SELECT * FROM catalog_release WHERE release_id=?", [id]);
    if (!release) throw new Error("Unknown catalog release " + id);
    const [members] = await db.execute<MemberRow[]>(
      "SELECT kind, document FROM catalog_release_member WHERE release_id=? ORDER BY ordinal", [id],
    );
    const [values] = await db.execute<(RowDataPacket & ReleaseSnapshot["values"][number])[]>(
      "SELECT dimension_id AS dimensionId, value_id AS id, label, aliases FROM catalog_release_value WHERE release_id=?", [id],
    );
    const [indexes] = await db.execute<IndexRow[]>(
      "SELECT kind, status, attempt_id AS attemptId, receipt, error_message AS error FROM catalog_release_index WHERE release_id=?", [id],
    );
    const snapshot = {
      catalog: {
        ...release.catalog_header,
        metrics: members.filter(row => row.kind === "metric").map(row => row.document) as Catalog["metrics"],
        dimensions: members.filter(row => row.kind === "dimension").map(row => row.document) as Catalog["dimensions"],
      },
      sourceVersion: release.source_version,
      values: orderedValues(values),
    };
    if (snapshotDigest(snapshot) !== release.digest) throw new Error("Catalog snapshot digest mismatch for " + id);
    return {
      id, baseGeneration: release.base_generation, digest: release.digest, published: Boolean(release.published), snapshot,
      indexes: Object.fromEntries(indexes.map(({ kind, ...state }) => [kind, state])) as CatalogRelease["indexes"],
    };
  }

  function ensureReady(release: CatalogRelease) {
    if (!indexKinds.every(kind => release.indexes[kind]?.status === "ready" && release.indexes[kind].receipt)) {
      throw new Error("Both catalog indexes must be ready for release " + release.id);
    }
  }

  return {
    close: () => pool.end(),
    async migrate() {
      const sql = await readFile(new URL("../../../db/mysql/001-catalog-release.sql", import.meta.url), "utf8");
      for (const statement of sql.split(";").map(part => part.trim()).filter(Boolean)) await pool.query(statement);
    },
    head: () => readHead(pool),
    load: (id: string) => transaction(db => readRelease(db, id)),
    active: () => transaction(async db => {
      const head = await readHead(db);
      return head.id === null ? null : readRelease(db, head.id);
    }),

    async stage(id: string, snapshot: ReleaseSnapshot) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(id)) throw new Error("Invalid catalog release ID");
      const staged = structuredClone(snapshot);
      validateSnapshot(staged);
      const digest = snapshotDigest(staged);
      await transaction(async db => {
        const head = await readHead(db, true);
        const [[existing]] = await db.execute<ReleaseRow[]>("SELECT digest FROM catalog_release WHERE release_id=?", [id]);
        if (existing) {
          if (existing.digest !== digest) throw new Error("Catalog release snapshot is immutable: " + id);
          return;
        }
        const { metrics, dimensions, ...header } = staged.catalog;
        await db.execute(
          "INSERT INTO catalog_release(release_id, base_generation, source_version, digest, catalog_header) VALUES (?, ?, ?, ?, ?)",
          [id, head.generation, staged.sourceVersion, digest, JSON.stringify(header)],
        );
        for (const [kind, members] of [["metric", metrics], ["dimension", dimensions]] as const) {
          for (const [ordinal, member] of members.entries()) {
            await db.execute(
              "INSERT INTO catalog_release_member(release_id, kind, business_id, ordinal, document) VALUES (?, ?, ?, ?, ?)",
              [id, kind, member.id, ordinal, JSON.stringify(member)],
            );
          }
        }
        for (const value of staged.values) {
          await db.execute(
            "INSERT INTO catalog_release_value(release_id, dimension_id, value_id, label, aliases) VALUES (?, ?, ?, ?, ?)",
            [id, value.dimensionId, value.id, value.label, JSON.stringify(value.aliases)],
          );
        }
        await db.execute("INSERT INTO catalog_release_index(release_id, kind) VALUES (?, 'elasticsearch'), (?, 'milvus')", [id, id]);
      });
    },

    async buildIndex(id: string, kind: IndexKind, build: IndexBuilder) {
      if (!indexKinds.includes(kind)) throw new Error("Unknown catalog index " + kind);
      const attemptId = randomUUID();
      const [claim] = await pool.execute<ResultSetHeader>(
        "UPDATE catalog_release_index SET status='building', attempt_id=?, receipt=NULL, error_message=NULL WHERE release_id=? AND kind=? AND status<>'ready'",
        [attemptId, id, kind],
      );
      if (!claim.affectedRows) {
        return transaction(async db => (await readRelease(db, id)).indexes[kind].receipt);
      }

      let receipt;
      try {
        const release = await transaction(db => readRelease(db, id));
        receipt = await build(release.snapshot, id, attemptId);
        if (!receipt.artifact?.trim() || !Number.isSafeInteger(receipt.count) || receipt.count < 0
          || !/^[a-f0-9]{64}$/i.test(receipt.digest)) {
          throw new Error("Invalid catalog index receipt for " + kind);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await pool.execute(
          "UPDATE catalog_release_index SET status='failed', error_message=? WHERE release_id=? AND kind=? AND attempt_id=?",
          [Array.from(message).slice(0, 512).join(""), id, kind, attemptId],
        );
        throw error;
      }
      const [update] = await pool.execute<ResultSetHeader>(
        "UPDATE catalog_release_index SET status='ready', receipt=? WHERE release_id=? AND kind=? AND attempt_id=?",
        [JSON.stringify(receipt), id, kind, attemptId],
      );
      if (!update.affectedRows) throw new Error("Catalog index build was superseded: " + kind);
      return receipt;
    },

    async publish(id: string) {
      await transaction(async db => {
        const head = await readHead(db, true);
        if (head.id === id) return;
        const release = await readRelease(db, id);
        if (head.generation !== release.baseGeneration) throw new Error("Stale catalog release " + id);
        ensureReady(release);
        await db.execute("UPDATE catalog_release SET published=TRUE WHERE release_id=?", [id]);
        await db.execute("UPDATE catalog_release_pointer SET generation=generation+1, release_id=? WHERE slot=1", [id]);
      });
    },

    async rollback(id: string, expected: Head, verify: (snapshot: ReleaseSnapshot) => Promise<void>) {
      const release = await transaction(db => readRelease(db, id));
      if (!release.published) throw new Error("Rollback requires a previously published catalog release");
      ensureReady(release);
      await verify(release.snapshot);
      await transaction(async db => {
        const head = await readHead(db, true);
        if (head.generation !== expected.generation || head.id !== expected.id) throw new Error("Stale catalog rollback");
        if (head.id !== id) {
          await db.execute("UPDATE catalog_release_pointer SET generation=generation+1, release_id=? WHERE slot=1", [id]);
        }
      });
    },
  };
}
