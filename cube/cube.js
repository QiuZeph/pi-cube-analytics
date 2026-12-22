const { createHash } = require('node:crypto');
const { CubejsHandlerError } = require('@cubejs-backend/api-gateway');
const salesCatalog = require('./catalog.sales.zh-CN.json');
const { createPlanBudget, guardedDriver } = require('./cost-guard.cjs');

const TENANT_RE = /^[a-z0-9_-]{1,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const regionDimension = salesCatalog.dimensions.find(({ id }) => id === 'region');
const timeDimension = salesCatalog.dimensions.find(({ id }) => id === 'order_date');
const regions = new Set(regionDimension.values.map(({ id }) => id));
const measures = new Map(salesCatalog.metrics.map((metric) => [metric.member, metric]));
const qualify = (view, member) => view + '.' + member;
const salesViews = new Set(salesCatalog.metrics.map(({ view }) => view));
const salesViewMembers = new Map(salesCatalog.metrics.map(({ member, view, allowedGroupBy, allowedFilters }) => [
  view,
  new Set([
    member,
    ...salesCatalog.dimensions
      .filter(({ id }) => allowedGroupBy.includes(id) || allowedFilters.includes(id))
      .flatMap(({ members }) => members.map(({ member: dimMember }) => qualify(view, dimMember))),
  ]),
]));
const members = new Set([...salesViewMembers.values()].flatMap((set) => [...set]));

const scanBudgetEnabled = Boolean(process.env.SALES_SCAN_BUDGET || process.env.SALES_PLAN_SCAN_BUDGET);
const singleScanBudget = scanBudgetEnabled ? Number(process.env.SALES_SCAN_BUDGET || 1000000) : undefined;
const planScanBudget = scanBudgetEnabled ? Number(process.env.SALES_PLAN_SCAN_BUDGET || 2000000) : undefined;
const sharedPlanBudget = scanBudgetEnabled ? createPlanBudget({ maxPlanRows: planScanBudget }) : undefined;

function deny() {
  throw new CubejsHandlerError(403, 'Forbidden', 'Cube access denied');
}

function isRestricted(context) {
  return Boolean(context && ['scope', 'sub', 'tenantId', 'regions', 'members'].some((key) => Object.hasOwn(context, key)));
}

function tenantOf(context) {
  if (context.tenantId === undefined) return 'default';
  if (typeof context.tenantId !== 'string' || !TENANT_RE.test(context.tenantId)) deny();
  return context.tenantId;
}

function validateScope(context) {
  if (!context || context.scope !== 'sales' || typeof context.sub !== 'string' || !context.sub.trim()
      || !Array.isArray(context.regions) || !context.regions.length || !context.regions.every((id) => regions.has(id))
      || !Array.isArray(context.members) || !context.members.some((member) => measures.has(member))
      || !context.members.every((member) => members.has(member))) deny();
  tenantOf(context);
}

function requestIdFromReq(req) {
  const raw = typeof req.get === 'function' ? req.get('x-request-id') : req.headers?.['x-request-id'];
  if (typeof raw !== 'string') return undefined;
  return raw.split(',')[0].trim();
}

function validatePlanBinding(req, context) {
  const load = req.method === 'POST' && req.path === '/cubejs-api/v1/load';
  const cancelMatch = req.method === 'DELETE' ? /^\/cubejs-api\/v1\/running-query\/([^/]+)$/.exec(req.path) : null;
  let cancelRequestId;
  if (cancelMatch) {
    try {
      cancelRequestId = decodeURIComponent(cancelMatch[1]);
    } catch {
      deny();
    }
  }
  const reqId = load ? requestIdFromReq(req) : cancelRequestId;
  const hasSignedPlan = Boolean(context && Object.hasOwn(context, 'planId') && context.planId !== undefined);
  if (hasSignedPlan) {
    if (typeof context.planId !== 'string' || !UUID_RE.test(context.planId)) deny();
    if (!load && !cancelMatch) deny();
    const expectedPrefix = 'plan-' + context.planId.toLowerCase() + '-';
    if (typeof reqId !== 'string' || !reqId.toLowerCase().startsWith(expectedPrefix) || reqId.length <= expectedPrefix.length) {
      deny();
    }
  } else if (typeof reqId === 'string' && /^plan-/i.test(reqId)) {
    deny();
  }
}

function orchestratorIdFor(securityContext) {
  if (!isRestricted(securityContext)) return 'STANDALONE';
  const tenant = typeof securityContext.tenantId === 'string' ? securityContext.tenantId : 'default';
  const sub = typeof securityContext.sub === 'string' ? securityContext.sub : '';
  return 'SALES_' + createHash('sha256').update(JSON.stringify([tenant, sub])).digest('hex');
}

function cubeNameOf(ref) {
  if (typeof ref !== 'string') return '';
  const dot = ref.indexOf('.');
  return dot > 0 ? ref.slice(0, dot) : ref;
}

function isTenantMember(member) {
  if (typeof member !== 'string') return false;
  const parts = member.split('.');
  return parts.length >= 2 && parts[1] === 'tenant_id';
}

function orderMembers(order) {
  if (order === undefined || order === null) return [];
  if (Array.isArray(order)) {
    return order.map((entry) => (Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0] : null));
  }
  if (typeof order === 'object') return Object.keys(order);
  return [null];
}

function allowedFilter(filter, allowed) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return false;
  const hasAnd = Object.hasOwn(filter, 'and');
  const hasOr = Object.hasOwn(filter, 'or');
  if (hasAnd || hasOr) {
    if (Object.hasOwn(filter, 'member') || Object.hasOwn(filter, 'dimension')) return false;
    if (hasAnd && (!Array.isArray(filter.and) || !filter.and.every((item) => allowedFilter(item, allowed)))) return false;
    if (hasOr && (!Array.isArray(filter.or) || !filter.or.every((item) => allowedFilter(item, allowed)))) return false;
    return true;
  }
  const hasMember = Object.hasOwn(filter, 'member');
  const hasDimension = Object.hasOwn(filter, 'dimension');
  if (!hasMember && !hasDimension) return false;
  if (hasMember && (typeof filter.member !== 'string' || !allowed.has(filter.member))) return false;
  if (hasDimension && (typeof filter.dimension !== 'string' || !allowed.has(filter.dimension))) return false;
  return true;
}

function collectFilterRefs(filter, out) {
  if (!filter || typeof filter !== 'object' || Array.isArray(filter)) {
    out.invalid = true;
    return;
  }
  let matched = false;
  if (Object.hasOwn(filter, 'and')) {
    matched = true;
    if (!Array.isArray(filter.and)) out.invalid = true;
    else filter.and.forEach((item) => collectFilterRefs(item, out));
  }
  if (Object.hasOwn(filter, 'or')) {
    matched = true;
    if (!Array.isArray(filter.or)) out.invalid = true;
    else filter.or.forEach((item) => collectFilterRefs(item, out));
  }
  if (Object.hasOwn(filter, 'member')) {
    matched = true;
    if (typeof filter.member === 'string') out.members.push(filter.member);
    else out.invalid = true;
  }
  if (Object.hasOwn(filter, 'dimension')) {
    matched = true;
    if (typeof filter.dimension === 'string') out.members.push(filter.dimension);
    else out.invalid = true;
  }
  if (!matched) out.invalid = true;
}

function collectQueryRefs(query) {
  const out = { members: [], invalid: false };
  const addList = (list) => {
    if (list === undefined || list === null) return;
    if (!Array.isArray(list)) { out.invalid = true; return; }
    for (const item of list) {
      if (typeof item === 'string') out.members.push(item);
      else out.invalid = true;
    }
  };
  addList(query.measures);
  addList(query.dimensions);
  addList(query.segments);
  if (query.timeDimensions !== undefined && query.timeDimensions !== null) {
    if (!Array.isArray(query.timeDimensions)) out.invalid = true;
    else {
      for (const td of query.timeDimensions) {
        if (td && typeof td === 'object' && typeof td.dimension === 'string') out.members.push(td.dimension);
        else out.invalid = true;
      }
    }
  }
  if (query.filters !== undefined && query.filters !== null) {
    if (!Array.isArray(query.filters)) out.invalid = true;
    else query.filters.forEach((filter) => collectFilterRefs(filter, out));
  }
  for (const member of orderMembers(query.order)) {
    if (typeof member === 'string') out.members.push(member);
    else out.invalid = true;
  }
  const addStrings = (val) => {
    if (typeof val === 'string') out.members.push(val);
    else if (Array.isArray(val)) val.forEach(addStrings);
  };
  if (query.joinHints) addStrings(query.joinHints);
  if (query.subqueryJoins) addStrings(query.subqueryJoins);
  return out;
}

function rewriteUnrestrictedQuery(query) {
  if (!query || typeof query !== 'object') return query;
  const refs = collectQueryRefs(query);
  const touchedSalesViews = new Set();
  const touchedOtherSales = new Set();
  const touchedNonSales = new Set();
  for (const ref of refs.members) {
    const prefix = cubeNameOf(ref);
    if (salesViews.has(prefix)) touchedSalesViews.add(prefix);
    else if (prefix.startsWith('sales_')) touchedOtherSales.add(prefix);
    else if (prefix) touchedNonSales.add(prefix);
  }
  // Keep non-sales queries (e.g., public demo orders/customers) untouched.
  if (touchedSalesViews.size === 0 && touchedOtherSales.size === 0) return query;

  // Any unrestricted local query touching a sales view must target a single sales view,
  // forbid selecting/filtering/sorting tenant_id, and enforce tenant_id = 'default'.
  if (refs.invalid || touchedOtherSales.size > 0 || touchedNonSales.size > 0 || touchedSalesViews.size !== 1) deny();
  const [view] = touchedSalesViews;
  const allowed = salesViewMembers.get(view);
  if (!allowed) deny();
  const timeMember = qualify(view, timeDimension.filterMember);
  const tenantMember = qualify(view, 'tenant_id');
  const canSort = (member) => allowed.has(member)
    || (allowed.has(timeMember) && timeDimension.granularities.some((unit) => member === timeMember + '.' + unit));

  if (refs.members.some((member) => isTenantMember(member))
      || query.measures?.some((member) => !allowed.has(member))
      || query.dimensions?.some((member) => !allowed.has(member))
      || query.timeDimensions?.some(({ dimension }) => !allowed.has(dimension))
      || query.filters?.some((filter) => !allowedFilter(filter, allowed))
      || orderMembers(query.order).some((member) => !member || !canSort(member))
      || query.segments?.length || query.joinHints?.length || query.subqueryJoins?.length || query.ungrouped) deny();

  // New top-level filter is ANDed with every supplied filter, including nested OR groups.
  query.filters = [
    ...(query.filters ?? []),
    { member: tenantMember, operator: 'equals', values: ['default'] },
  ];
  return query;
}

module.exports = {
  ...(scanBudgetEnabled ? {
    driverFactory: ({ securityContext }) => {
      const Driver = require('@cubejs-backend/mysql-driver');
      const Guard = guardedDriver(Driver, singleScanBudget, {
        planBudget: sharedPlanBudget,
        scopeKey: orchestratorIdFor(securityContext),
        requireRequestId: true,
      });
      return new Guard();
    },
  } : {}),
  jwt: { algorithms: ['HS256'] },
  extendContext(req) {
    const context = req.securityContext;
    validatePlanBinding(req, context);
    if (!isRestricted(context)) return {};
    validateScope(context);
    // Cube SQL uses a different query path. Sales tokens are valid only for JSON load and cancellation.
    const load = req.method === 'POST' && req.path === '/cubejs-api/v1/load';
    const cancel = req.method === 'DELETE' && /^\/cubejs-api\/v1\/running-query\/[^/]+$/.test(req.path);
    if (!load && !cancel) deny();
    return {};
  },
  contextToApiScopes: (context, defaults) => isRestricted(context) ? ['data'] : defaults,
  // Cancellation and orchestrator isolation bind both tenantId and sub.
  contextToOrchestratorId: ({ securityContext }) => orchestratorIdFor(securityContext),
  queryRewrite(query, { securityContext }) {
    if (!isRestricted(securityContext)) return rewriteUnrestrictedQuery(query);
    validateScope(securityContext);
    const tenantId = tenantOf(securityContext);
    const metric = measures.get(query.measures?.[0]);
    if (!metric || query.measures.length !== 1) deny();
    const allowed = new Set(securityContext.members.filter((member) => member.startsWith(metric.view + '.')));
    const timeMember = qualify(metric.view, timeDimension.filterMember);
    const regionMember = qualify(metric.view, regionDimension.filterMember);
    const tenantMember = qualify(metric.view, 'tenant_id');
    const canSort = (member) => allowed.has(member)
      || (allowed.has(timeMember) && timeDimension.granularities.some((unit) => member === timeMember + '.' + unit));
    if (!allowed.has(metric.member) || !allowed.has(regionMember)
        || query.dimensions?.some((member) => !allowed.has(member))
        || query.timeDimensions?.some(({ dimension }) => !allowed.has(dimension))
        || query.filters?.some((filter) => !allowedFilter(filter, allowed))
        || orderMembers(query.order).some((member) => !member || !canSort(member))
        || query.segments?.length || query.joinHints?.length || query.subqueryJoins?.length || query.ungrouped) deny();

    // New top-level filters are ANDed with every supplied filter, including nested OR groups.
    query.filters = [
      ...(query.filters ?? []),
      { member: tenantMember, operator: 'equals', values: [tenantId] },
      { member: regionMember, operator: 'equals', values: securityContext.regions },
    ];
    return query;
  },
  logger(message, params = {}) {
    // Keep request correlation without persisting SQL literals, bind values, tokens or row data.
    const { requestId, duration, method, status } = params;
    const fingerprint = typeof params.query === 'string'
      ? createHash('sha256').update(params.query).digest('hex').slice(0, 20) : undefined;
    console.log(JSON.stringify({ message, requestId, duration, method, status, fingerprint }));
  },
};
