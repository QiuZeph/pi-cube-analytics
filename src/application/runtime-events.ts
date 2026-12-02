export type RuntimeEvent =
  | { kind: "cube_retry" | "cube_continue_wait" | "cache_hit" | "cache_miss" | "cache_bypass"
      | "cache_read_error" | "cache_write_error"; requestId?: string }
  | { kind: "value_search_fallback" };
export type RecordRuntimeEvent = (event: RuntimeEvent) => void;
