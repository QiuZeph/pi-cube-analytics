import type { QueryState } from "../domain/query-state.ts";

export type RequestOptions = { planId?: string; maskProductNames?: boolean; requestId: string; signal: AbortSignal; allowedRegions?: readonly string[] };
export type QueryReceipt = {
  requestId: string;
  step?: "lowest_region" | "top_region" | "product_ranking" | `sq_${string}`;
  scope: QueryState | { customer: string };
  durationMs: number;
  status: "result" | "error" | "cancelled";
  rowCount?: number;
  errorCode?: string;
};

export type AnalyticsTable = {
  columns: { key: string; title: string }[];
  rows: Record<string, string | number | boolean | null>[];
  truncated: boolean;
  // Retained for verification. Business rules do not inspect the underlying request.
  query?: unknown;
  // The Cube adapter sets this from the query it submitted to load.
  cubeQuery?: import("../infrastructure/cube/client.ts").CubeQuery;
};

export type AnalyticsData = {
  lookupCustomers(term: string, options: RequestOptions): Promise<{ id: string; label: string }[]>;
  execute(state: QueryState, options: RequestOptions): Promise<AnalyticsTable>;
};
