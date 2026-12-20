import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditDemoIndependentSeparation } from "./evaluation/sales.mjs";

export async function main() {
  const summary = await auditDemoIndependentSeparation();
  console.log(JSON.stringify({ ok: true, ...summary }));
}

const isEntry = process.argv[1] && (process.platform === "win32"
  ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
  : resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isEntry) await main();
