import { createAnalytics } from "../../application/analytics.ts";
import { createCubeAnalytics } from "../../infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../infrastructure/cube/client.ts";
import { createLocalAuth } from "../http/identity-config.ts";
import { createMcpHttpServer } from "./http.ts";

export async function createLocalMcpServer(users: string) {
  const auth = createLocalAuth(users, "ANALYTICS_MCP_LOCAL_USERS");
  const { config, snapshotPath } = catalogProfile("sales");
  const snapshot = await readVerifiedCatalog(snapshotPath, config, await createLocalCubeClient().meta());
  return createMcpHttpServer({
    auth,
    createApp(identity) {
      const data = createCubeAnalytics(snapshot, createLocalCubeClient(identity).load);
      return createAnalytics({ catalog: data.catalog, data, identity, accessTags: identity.accessTags, now: () => new Date() });
    },
  });
}
