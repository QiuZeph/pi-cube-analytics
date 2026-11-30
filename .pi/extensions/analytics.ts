import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import config from "../../config/catalog.zh-CN.json" with { type: "json" };
import { registerAnalyticsTools } from "../../src/adapters/pi/analytics-tools.ts";
import { createAnalytics } from "../../src/application/analytics.ts";
import { catalogSnapshotPath, readVerifiedCatalog } from "../../src/infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../src/infrastructure/cube/client.ts";

export default async function analyticsExtension(pi: ExtensionAPI) {
  const client = createLocalCubeClient();
  const catalog = await readVerifiedCatalog(catalogSnapshotPath, config, await client.meta());
  const analytics = createAnalytics({ catalog, load: client.load, accessTags: ["sales"], now: () => new Date() });
  registerAnalyticsTools(pi, analytics);
}
