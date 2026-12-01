const { createHash } = require('node:crypto');
const { CubejsHandlerError } = require('@cubejs-backend/api-gateway');
const salesCatalog = require('./catalog.sales.zh-CN.json');

const regionDimension = salesCatalog.dimensions.find(({ id }) => id === 'region');
const timeDimension = salesCatalog.dimensions.find(({ id }) => id === 'order_date');
const regions = new Set(regionDimension.values.map(({ id }) => id));
const measures = new Map(salesCatalog.metrics.map((metric) => [metric.member, metric]));
const qualify = (view, member) => view + '.' + member;
const members = new Set(salesCatalog.metrics.flatMap(({ member, view, allowedGroupBy, allowedFilters }) => [
  member, ...salesCatalog.dimensions
    .filter(({ id }) => allowedGroupBy.includes(id) || allowedFilters.includes(id))
    .flatMap(({ members }) => members.map(({ member }) => qualify(view, member))),
]));

function deny() {
  throw new CubejsHandlerError(403, 'Forbidden', 'Cube access denied');
}

function isRestricted(context) {
  return context && ['scope', 'sub', 'regions', 'members'].some((key) => Object.hasOwn(context, key));
}

function validateScope(context) {
  if (context.scope !== 'sales' || typeof context.sub !== 'string' || !context.sub.trim()
      || !Array.isArray(context.regions) || !context.regions.length || !context.regions.every((id) => regions.has(id))
      || !Array.isArray(context.members) || !context.members.some((member) => measures.has(member))
      || !context.members.every((member) => members.has(member))) deny();
}

function allowedFilter(filter, allowed) {
  if (Array.isArray(filter.and)) return filter.and.every((item) => allowedFilter(item, allowed));
  if (Array.isArray(filter.or)) return filter.or.every((item) => allowedFilter(item, allowed));
  return allowed.has(filter.member);
}

module.exports = {
  jwt: { algorithms: ['HS256'] },
  extendContext(req) {
    const context = req.securityContext;
    if (!isRestricted(context)) return {};
    validateScope(context);
    // Cube SQL uses a different query path. Sales tokens are valid only for JSON load and cancellation.
    const load = req.method === 'POST' && req.path === '/cubejs-api/v1/load';
    const cancel = req.method === 'DELETE' && /^\/cubejs-api\/v1\/running-query\/[^/]+$/.test(req.path);
    if (!load && !cancel) deny();
    return {};
  },
  contextToApiScopes: (context, defaults) => isRestricted(context) ? ['data'] : defaults,
  // Cancellation looks up the request ID in its orchestrator's queue.
  contextToOrchestratorId: ({ securityContext }) => isRestricted(securityContext)
    ? 'SALES_' + createHash('sha256').update(securityContext.sub).digest('hex') : 'STANDALONE',
  queryRewrite(query, { securityContext }) {
    if (!isRestricted(securityContext)) return query;
    validateScope(securityContext);
    const metric = measures.get(query.measures?.[0]);
    if (!metric || query.measures.length !== 1) deny();
    const allowed = new Set(securityContext.members.filter((member) => member.startsWith(metric.view + '.')));
    const timeMember = qualify(metric.view, timeDimension.filterMember);
    const regionMember = qualify(metric.view, regionDimension.filterMember);
    const canSort = (member) => allowed.has(member)
      || (allowed.has(timeMember) && timeDimension.granularities.some((unit) => member === timeMember + '.' + unit));
    if (!allowed.has(metric.member) || !allowed.has(regionMember)
        || query.dimensions?.some((member) => !allowed.has(member))
        || query.timeDimensions?.some(({ dimension }) => !allowed.has(dimension))
        || query.filters?.some((filter) => !allowedFilter(filter, allowed))
        || query.order?.some(([member]) => !canSort(member))
        || query.segments?.length || query.joinHints?.length || query.subqueryJoins?.length || query.ungrouped) deny();

    // A new top-level filter is ANDed with every supplied filter, including nested OR groups.
    query.filters = [...(query.filters ?? []), {
      member: regionMember, operator: 'equals', values: securityContext.regions,
    }];
    return query;
  },
  logger(message, params = {}) {
    // Cube's authentication error event includes the raw rejected token by default.
    const { token, ...safe } = params;
    for (const key of ['path', 'url']) {
      if (typeof safe[key] === 'string') safe[key] = safe[key].split('?', 1)[0];
    }
    console.log(JSON.stringify({ message, ...safe }));
  },
};
