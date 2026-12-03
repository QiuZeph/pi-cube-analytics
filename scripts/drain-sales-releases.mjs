import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function sql(statement) {
  return execFileSync("docker", ["compose","--env-file",".env","-f","deploy/compose.yaml","exec","-T","mysql","sh","-c",
    'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --batch --raw --skip-column-names -uroot sales'],
    {input:statement,encoding:"utf8"}).trim();
}
for (;;) {
  const raw = sql("SELECT JSON_OBJECT('seq',CAST(seq AS CHAR),'previous_revision',previous_revision,'revision',revision,'months',months) FROM release_pending WHERE delivered_at IS NULL ORDER BY seq LIMIT 1");
  if (!raw) break;
  const event = JSON.parse(raw);
  if (!/^[1-9]\d*$/.test(event.seq)) throw Error("Invalid release sequence");
  execFileSync(process.execPath, [fileURLToPath(new URL("./publish-sales-months.mjs", import.meta.url)),
    event.previous_revision, event.revision, ...event.months], { stdio: "inherit" });
  sql("UPDATE release_pending SET delivered_at=UTC_TIMESTAMP(6) WHERE seq="+event.seq+" AND delivered_at IS NULL");
}
