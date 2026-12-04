export type FailureStage = "plan" | "retrieve" | "compile" | "execute" | "format" | "session";
export type FailureDetails = { stage?: FailureStage; cause?: string; retryable?: boolean; degraded?: boolean };
export type Degradation = {
  kind: "degraded";
  stage: "retrieve" | "execute";
  cause: "milvus_keyword_fallback" | "es_snapshot_fallback" | "redis_origin_fallback" | "redis_write_error";
};

export type RuntimeEvent =
  | Degradation
  | { kind: "failure"; code: "TURN_LIMIT" | "TIME_LIMIT"; stage: FailureStage; cause: string; retryable: boolean }
  | { kind: "cube_retry" | "cube_continue_wait" | "cache_hit" | "cache_miss" | "cache_bypass"
      | "cache_read_error" | "cache_write_error"; requestId?: string }
  | { kind: "value_search_fallback" };
export type RecordRuntimeEvent = (event: RuntimeEvent) => void;
