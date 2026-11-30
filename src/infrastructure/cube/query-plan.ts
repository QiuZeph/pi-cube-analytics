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
  return {
    measures: [metric.member],
    ...(grouped.length ? { dimensions: grouped } : {}),
    ...(timeDimensions ? { timeDimensions } : {}),
    ...(filters.length ? { filters } : {}),
    ...(sortKey && state.sort ? { order: { [sortKey]: state.sort.direction } } : {}),
    limit: state.limit + 1,
    timezone: catalog.timezone,
  };
}
