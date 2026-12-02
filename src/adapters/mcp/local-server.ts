import { loadReleasedSearch } from "../../infrastructure/search/released-values.ts";
import { withSalesResultCache } from "../../infrastructure/cache/sales-results.ts";
import { createAnalytics } from "../../application/analytics.ts";
import { createCubeAnalytics } from "../../infrastructure/cube/analytics-data.ts";
import { catalogProfile } from "../../infrastructure/cube/catalog-profile.ts";
import { readVerifiedCatalog } from "../../infrastructure/cube/catalog.ts";
import { createLocalCubeClient } from "../../infrastructure/cube/client.ts";
import { createLocalAuth } from "../http/identity-config.ts";
import type { McpAuth } from "./auth.ts";
import { createMcpHttpServer, type McpTrace } from "./http.ts";

export async function createLocalMcpServer(users: string, publicOrigin?: string) {
  return createAuthenticatedMcpServer(createLocalAuth(users, "ANALYTICS_MCP_LOCAL_USERS"), publicOrigin);
}

export async function createAuthenticatedMcpServer(auth: McpAuth, publicOrigin?: string, recordTrace?: (trace: McpTrace) => void) {
  const { config, snapshotPath } = catalogProfile("sales");
  const cube = createLocalCubeClient();
  const initial = await loadReleasedSearch(cube.meta);
  const snapshot = initial.catalog ?? await readVerifiedCatalog(snapshotPath, config, await cube.meta());
  return createMcpHttpServer({
    auth, publicOrigin, readiness: cube.ready, recordTrace,
    async createApp(identity, onRuntimeEvent) {
      const search = await loadReleasedSearch(cube.meta, onRuntimeEvent);
      const current = search.catalog ?? snapshot;
      const load = withSalesResultCache(createLocalCubeClient(identity).load, identity, search.releaseDigest ?? current.version);
      const data = createCubeAnalytics(current, (query, options) => load(query, { ...options, onRuntimeEvent }));
      return createAnalytics({ catalog: data.catalog, data, ...search, identity, accessTags: identity.accessTags, now: () => new Date() });
    },
  });
}
