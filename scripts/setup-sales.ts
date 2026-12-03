import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
execFileSync("docker", ["compose","--env-file",".env","-f","deploy/compose.yaml","exec","-T","mysql","sh","-c",
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4'],
  {input:readFileSync(new URL("../db/mysql/003-demo.sql",import.meta.url)),stdio:["pipe","inherit","inherit"]});
