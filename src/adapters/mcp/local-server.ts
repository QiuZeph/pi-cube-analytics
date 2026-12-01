import { loadValueLookup } from "../../infrastructure/search/released-values.ts";
import { createAnalytics } from "../../application/analytics.ts";
import { createCubeAnalytics } from "../../infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../infrastructure/cube/client.ts";
import { createLocalAuth } from "../http/identity-config.ts";
import { createMcpHttpServer } from "./http.ts";

export async function createLocalMcpServer(users: string, publicOrigin?: string) {
  const auth = createLocalAuth(users, "ANALYTICS_MCP_LOCAL_USERS");
  const { config, snapshotPath } = catalogProfile("sales");
  const cube = createLocalCubeClient();
  const snapshot = await readVerifiedCatalog(snapshotPath, config, await cube.meta());
  const lookupValues = await loadValueLookup(snapshot.version);
  return createMcpHttpServer({
    auth, publicOrigin, readiness: cube.ready,
    createApp(identity) {
      const data = createCubeAnalytics(snapshot, createLocalCubeClient(identity).load);
      return createAnalytics({ catalog: data.catalog, data, lookupValues, identity, accessTags: identity.accessTags, now: () => new Date() });
    },
  });
}
