export type ServiceMode = 'unknown' | 'mock' | 'live';

export type SessionStatusKind = 'init' | 'ready' | 'busy' | 'auth' | 'error';

export type FailureStage = 'plan' | 'retrieve' | 'compile' | 'execute' | 'format' | 'session';

export interface DateRange {
  start?: string;
  endExclusive?: string;
}

export interface QuerySort {
  field?: string;
  direction?: string;
}

export interface QueryScope {
  metric?: string;
  groupBy?: string[];
  customer?: string;
  region?: string;
  productId?: string;
  brand?: string;
  category?: string;
  time?: DateRange;
  granularity?: string;
  sort?: QuerySort;
  limit?: number;
}

export interface ResultColumn {
  key: string;
  title?: string;
}

export interface ResultMetric {
  id?: string;
  title?: string;
  definition?: string;
  unit?: string;
}

export type ChartHint =
  | { type: 'table' }
  | {
      type: 'bar' | 'line';
      xKey?: string;
      yKey?: string;
      seriesLabel?: string;
    };

export interface ResultStep {
  metric?: string;
  groupBy?: string[];
  rowCount?: number;
  id?: string;
  requestId?: string;
  dependsOn?: string;
  region?: {
    id?: string;
    label?: string;
  };
  value?: string | number | null;
}

export interface ProgressEvent {
  type: 'progress';
  message?: string;
  stage?: FailureStage | string;
  degraded?: boolean;
}

export interface ResultEvent {
  type: 'result';
  message?: string;
  columns?: ResultColumn[];
  rows?: Record<string, unknown>[];
  metric?: ResultMetric;
  time?: DateRange;
  scope?: QueryScope;
  chartHint?: ChartHint;
  cubeQuery?: unknown;
  requestId?: string;
  catalogVersion?: string;
  timezone?: string;
  regionLabel?: string;
  productLabel?: string;
  truncated?: boolean;
  steps?: ResultStep[];
}

export interface ClarificationOption {
  id?: string;
  label?: string;
  title?: string;
}

export interface ClarificationEvent {
  type: 'clarification';
  field?: string;
  message?: string;
  options?: ClarificationOption[];
  scope?: QueryScope;
}

export interface ErrorAuditStep {
  id: string;
  requestId: string;
  dependsOn?: string;
}

export interface ErrorAuditEvidence {
  requestId: string;
  catalogVersion: string;
  steps?: ErrorAuditStep[];
}

export interface ErrorEvent {
  type: 'error';
  code?: string;
  message?: string;
  stage?: string;
  cause?: string;
  retryable?: boolean;
  degraded?: boolean;
  incomplete?: boolean;
  audit?: ErrorAuditEvidence;
}

export interface DoneEvent {
  type: 'done';
}

export type HostEvent =
  | ProgressEvent
  | ResultEvent
  | ClarificationEvent
  | ErrorEvent
  | DoneEvent;

export type TurnStatus =
  | 'streaming'
  | 'done'
  | 'clarification'
  | 'error'
  | 'disconnected'
  | 'cancelled';

export interface TimelineStep {
  id: number;
  timestamp: string;
  stageLabel: string;
  degraded: boolean;
  message: string;
}

export interface TurnNotice {
  tone: 'error' | 'warn' | 'neutral';
  message: string;
  allowManualRetry: boolean;
}

export interface TurnRecord {
  id: number;
  question: string;
  status: TurnStatus;
  progressOpen: boolean;
  progressHidden: boolean;
  progressLabel: string;
  degraded: boolean;
  steps: TimelineStep[];
  result: ResultEvent | null;
  clarification: ClarificationEvent | null;
  pickedClarificationKey: string | null;
  error: ErrorEvent | null;
  notice: TurnNotice | null;
  flashing: boolean;
}

export interface NoticeAction {
  label: string;
  variant?: 'primary' | 'secondary' | 'ghost';
  onClick: () => unknown;
}

export interface GlobalNotice {
  text: string;
  tone: 'info' | 'warn' | 'error';
  actions: NoticeAction[];
}

export interface ChartPoint {
  index: number;
  rawX: unknown;
  fullX: string;
  axisX: string;
  isTimeLike: boolean;
  rawY: unknown;
  numY: number | null;
  displayY: string;
}

export interface ChartModel {
  recommendedType: 'bar' | 'line';
  xKey: string;
  yKey: string;
  seriesLabel: string;
  unit: string;
  points: ChartPoint[];
  validValues: number[];
}

export interface SingleValueSpotlight {
  label: string;
  valueText: string;
  isNull: boolean;
  unit: string;
  chips: string[];
}
