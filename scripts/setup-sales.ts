import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
for (const file of ["003-demo.sql","005-attributes.sql","006-demo-attributes.sql"]) execFileSync("docker", ["compose","--env-file",".env","-f","deploy/compose.yaml","exec","-T","mysql","sh","-c",
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql -uroot --default-character-set=utf8mb4'],
  {input:readFileSync(new URL("../db/mysql/"+file,import.meta.url)),stdio:["pipe","inherit","inherit"]});
