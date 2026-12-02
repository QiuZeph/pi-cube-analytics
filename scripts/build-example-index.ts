import { buildExampleIndex } from "../src/infrastructure/search/few-shot-vectors.ts";

console.log(JSON.stringify(await buildExampleIndex()));
