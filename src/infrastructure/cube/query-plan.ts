import type { QueryState } from "../../domain/query-state.ts";
import type { Catalog } from "./catalog.ts";
import type { CubeQuery } from "./client.ts";

export function buildQueryPlan(state: QueryState, catalog: Catalog): CubeQuery {
  const metric = catalog.metrics.find(({ id }) => id === state.metric)!;
  const dimensions = new Map(catalog.dimensions.map((dimension) => [dimension.id, dimension]));
  const grouped = state.groupBy.filter((id) => id !== "order_date").flatMap((id) => dimensions.get(id)!.groupMembers);
  const filters: NonNullable<CubeQuery["filters"]> = [];
  if (state.customer) {
    filters.push({ member: dimensions.get("customer")!.filterMember, operator: "equals", values: [state.customer] });
  }
  if (state.region) {
    filters.push({ member: dimensions.get("region")!.filterMember, operator: "equals", values: [state.region] });
  }
  const time = dimensions.get("order_date");
  if (state.time) {
    filters.push(
      { member: time!.filterMember, operator: "afterOrOnDate", values: [state.time.start + "T00:00:00.000"] },
      { member: time!.filterMember, operator: "beforeDate", values: [state.time.endExclusive + "T00:00:00.000"] },
    );
  }
  const granularity = state.granularity;
  const timeDimensions = granularity ? [{ dimension: time!.groupMembers[0], granularity }] : undefined;
  const sortKey = !state.sort ? undefined
    : state.sort.field === state.metric ? metric.member
      : state.sort.field === "order_date" ? time!.groupMembers[0] + "." + granularity
        : dimensions.get(state.sort.field)!.groupMembers[0];
  const order: CubeQuery["order"] = sortKey && state.sort ? { [sortKey]: state.sort.direction } : undefined;
  if (order) {
    for (const id of state.groupBy) {
      if (id === "product" || id === "region") order[dimensions.get(id)!.groupMembers[0]] ??= "asc";
    }
  }
  return {
    measures: [metric.member],
    ...(grouped.length ? { dimensions: grouped } : {}),
    ...(timeDimensions ? { timeDimensions } : {}),
    ...(filters.length ? { filters } : {}),
    ...(order ? { order } : {}),
    limit: state.limit + 1,
    timezone: catalog.timezone,
  };
}
