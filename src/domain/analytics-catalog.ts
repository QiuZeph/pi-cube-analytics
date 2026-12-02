export type Metric = {
  id: string;
  title: string;
  definition: string;
  aliases: string[];
  unit: string;
  allowedGroupBy: string[];
  allowedFilters: string[];
  requiredFilters: string[];
  accessTags: string[];
  yearCalendars?: YearCalendar[];
  fiscalYearStartMonth?: number;
};

export type DimensionValue = { id: string; label: string; aliases: string[] };

export type AnalyticsCatalog = {
  version: string;
  timezone: string;
  metrics: Metric[];
  dimensions: { id: string; title: string; aliases: string[]; granularities: string[]; values?: DimensionValue[] }[];
};
import type { YearCalendar } from "./query-state.ts";
