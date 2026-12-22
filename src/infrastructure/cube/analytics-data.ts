import type { AnalyticsData, AnalyticsTable, RequestOptions } from "../../application/analytics-data.ts";
import type { AnalyticsCatalog } from "../../domain/analytics-catalog.ts";
import { QueryError } from "../../domain/query-state.ts";
import { resolveDimension, type Catalog } from "./catalog.ts";
import type { CubeQuery } from "./client.ts";
import { buildQueryPlan } from "./query-plan.ts";

type Load = (query: CubeQuery, options: RequestOptions) => Promise<Record<string, unknown>[]>;

function cell(value: unknown, unit?: string) {
  if (unit !== undefined && value !== null && value !== undefined) {
    const validNumber = typeof value === "number" && (unit === "%" ? Number.isFinite(value) : Number.isSafeInteger(value));
    if (typeof value !== "string" && !validNumber) {
      throw new QueryError("CUBE_UNAVAILABLE", unit === "%" ? "Cube 比率未以有效数值返回" : "Cube 金额未以可精确表示的格式返回");
    }
    return String(value);
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
}

export function createCubeAnalytics(snapshot: Catalog, load: Load): AnalyticsData & { catalog: AnalyticsCatalog } {
  const catalog: AnalyticsCatalog = {
    version: snapshot.version,
    timezone: snapshot.timezone,
    metrics: snapshot.metrics.map(({ id, title, definition, aliases, unit, allowedGroupBy, allowedFilters, requiredFilters, accessTags, yearCalendars, fiscalYearStartMonth }) =>
      ({ id, title, definition, aliases, unit, allowedGroupBy, allowedFilters, requiredFilters, accessTags, yearCalendars, fiscalYearStartMonth })),
    dimensions: snapshot.dimensions.map(({ id, title, aliases, granularities, values }) => ({
      id, title, aliases, granularities, ...(values ? { values } : {}),
    })),
  };
  const customer = snapshot.dimensions.find(({ id }) => id === "customer");
  const customerId = customer?.filterMember;
  const customerName = customer?.groupMembers.find((member) => member !== customerId);

  return {
    catalog,
    async lookupCustomers(term, options) {
      if (options.allowedRegions) throw new QueryError("FORBIDDEN", "当前身份无权查询客户");
      if (!customer) throw new QueryError("INVALID_INPUT", "目录未开放客户维度");
      if (!customerId || !customerName) throw new QueryError("INVALID_INPUT", "目录未配置客户名称成员");
      const rows = await load({
        measures: [],
        dimensions: customer.groupMembers,
        filters: [{ member: /^\d+$/.test(term) ? customerId : customerName, operator: "equals", values: [term] }],
        order: { [customerId]: "asc" },
        limit: 8,
        timezone: catalog.timezone,
      }, options);
      return rows.map((row) => ({
        id: String(row[customerId]), label: String(row[customerName]) + "（" + row[customerId] + "）",
      }));
    },
    async execute(state, options): Promise<AnalyticsTable> {
      const { allowedRegions } = options;
      const metric = snapshot.metrics.find(({ id }) => id === state.metric)!;
      const dimensions = snapshot.dimensions.map((dimension) => resolveDimension(dimension, metric.view));
      const regionId = dimensions.find(({ id }) => id === "region")?.filterMember;
      if (allowedRegions && (!allowedRegions.length || !regionId || (state.region && !allowedRegions.includes(state.region)))) {
        throw new QueryError("FORBIDDEN", "当前身份无权查询该区域");
      }
      const query = buildQueryPlan(state, snapshot);
      if (allowedRegions && regionId && !state.region) {
        (query.filters ??= []).push({ member: regionId, operator: "equals", values: [...allowedRegions] });
      }
      // The restricted name must never enter the SQL result or the Redis payload.
      const projectionFields = query.dimensions;
      if (options.maskProductNames && query.dimensions) {
        query.dimensions = query.dimensions.filter(member => !member.endsWith(".product_name"));
      }
      const rows = await load(query, options);
      options.signal.throwIfAborted();
      const projection = [
        ...(projectionFields ?? []).map((source) => {
          const dimension = dimensions.find(({ groupMembers }) => groupMembers.includes(source))!;
          if (source === customerId) return { source, key: "customer.id", title: "客户 ID" };
          if (source === customerName) return { source, key: "customer.name", title: dimension.title };
          const position = dimension.groupMembers.indexOf(source);
          const isId = source === dimension.filterMember;
          const labelMember = dimension.groupMembers.find((member) => member !== dimension.filterMember);
          if (["region", "product"].includes(dimension.id) && (isId || source === labelMember)) {
            return {
              source, key: dimension.id + (isId ? ".id" : ".name"),
              title: dimension.title + (isId ? " ID" : ""),
            };
          }
          return { source, key: dimension.id + "." + (position + 1), title: dimension.title };
        }),
        ...(query.timeDimensions ?? []).map(({ dimension, granularity }) =>
          ({ source: dimension + "." + granularity, key: "order_date", title: "下单时间" })),
        { source: metric.member, key: metric.id, title: metric.aliases[0] },
      ];
      return {
        columns: projection.map(({ key, title }) => ({ key, title })),
        rows: rows.slice(0, state.limit).map((row) =>
          Object.fromEntries(projection.map(({ source, key }) => [key, options.maskProductNames && key === "product.name" ? "已脱敏" : cell(row[source], source === metric.member ? metric.unit : undefined)]))),
        truncated: rows.length > state.limit,
        query,
        cubeQuery: query,
      };
    },
  };
}
