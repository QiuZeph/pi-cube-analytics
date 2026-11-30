import { createHmac } from "node:crypto";

export type CubeQuery = {
  measures: string[];
  dimensions?: string[];
  timeDimensions?: { dimension: string; dateRange: [string, string] }[];
  filters?: { member: string; operator: "equals" | "afterOrOnDate" | "beforeDate"; values: string[] }[];
  timezone: string;
};

export function createLocalCubeClient() {
  const port = Number(process.env.CUBE_PORT ?? 4000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CUBE_PORT 必须是有效端口");
  }
  const secret = process.env.CUBEJS_API_SECRET;
  if (!secret) {
    throw new Error("请在 .env 中设置 CUBEJS_API_SECRET");
  }
  const baseUrl = "http://127.0.0.1:" + port + "/cubejs-api/v1";

  async function request(path: "/meta" | "/load", query?: CubeQuery): Promise<unknown> {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 300 })).toString("base64url");
    const unsigned = header + "." + payload;
    const signature = createHmac("sha256", secret!).update(unsigned).digest("base64url");
    const response = await fetch(baseUrl + path, {
      method: query ? "POST" : "GET",
      headers: { Authorization: unsigned + "." + signature, "Content-Type": "application/json" },
      body: query ? JSON.stringify({ query }) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      throw new Error("Cube " + path + " 返回 HTTP " + response.status + "：" + await response.text());
    }
    const result = await response.json();
    if (result?.error) {
      throw new Error("Cube " + path + "：" + result.error);
    }
    return result;
  }

  return {
    meta: () => request("/meta"),
    async load(query: CubeQuery) {
      const response = await request("/load", query) as { data?: Record<string, unknown>[] };
      if (!Array.isArray(response?.data)) {
        throw new Error("Cube /load 返回值缺少 data 数组");
      }
      return response.data;
    },
  };
}
