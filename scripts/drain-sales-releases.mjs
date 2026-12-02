import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runPostgres } from "./verification/postgres.ts";

// Concurrent drainers may deliver the same event. Redis compares versions before updating.
for (;;) {
  const raw = runPostgres("SELECT row_to_json(e) FROM (SELECT seq, previous_revision, revision, months FROM sales_release.pending WHERE delivered_at IS NULL ORDER BY seq LIMIT 1) e");
  if (!raw) break;
  const event = JSON.parse(raw);
  const seq = String(event.seq);
  if (!/^[1-9]\d*$/.test(seq)) throw Error("Invalid release sequence");
  execFileSync(process.execPath, [fileURLToPath(new URL("./publish-sales-months.mjs", import.meta.url)),
    event.previous_revision, event.revision, ...event.months], { stdio: "inherit" });
  runPostgres("UPDATE sales_release.pending SET delivered_at=now() WHERE seq=" + seq + " AND delivered_at IS NULL");
}
