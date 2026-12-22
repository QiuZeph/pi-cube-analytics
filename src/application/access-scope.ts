export type AnalyticsIdentity = {
  tenantId?: string;
  maskProductNames?: boolean;
  isActive?: () => boolean;
  subject: string;
  accessTags: readonly string[];
  regions: readonly string[];
};

export function tenantOf(scope: AnalyticsIdentity): string {
  if (scope.tenantId === undefined) return "default";
  if (typeof scope.tenantId !== "string" || !/^[a-z0-9_-]{1,40}$/.test(scope.tenantId)) throw Error("租户编号无效");
  return scope.tenantId;
}

export function policyKey(scope: AnalyticsIdentity) {
  return JSON.stringify([tenantOf(scope), scope.subject, !!scope.maskProductNames,
    [...scope.accessTags].sort(), [...scope.regions].sort()]);
}
