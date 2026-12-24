export const GATEWAY_STORAGE_KEY = 'aiGatewayAdmin.v1';
const dayMs = 86_400_000;
const tokenFields = ['inputTokens', 'outputTokens', 'totalTokens'];

export function readActiveGateway(storage) {
  try {
    const settings = JSON.parse((storage ?? globalThis.localStorage).getItem(GATEWAY_STORAGE_KEY));
    const gateway = settings?.gateways?.find(item => item?.id === settings.activeGatewayId);
    if (typeof gateway?.id !== 'string') return null;
    return {
      id: gateway.id,
      name: typeof gateway.name === 'string' && gateway.name ? gateway.name : 'Active gateway',
      baseUrl: typeof gateway.baseUrl === 'string' ? gateway.baseUrl : '',
      apiKey: typeof gateway.apiKey === 'string' ? gateway.apiKey : '',
    };
  } catch {
    return null;
  }
}

function parseLocalDateTime(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error('Choose a start and end date and time.');
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const date = new Date(value);
  if (year < 1 || date.getFullYear() !== year || date.getMonth() + 1 !== month ||
      date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) {
    throw new Error('Choose a valid local date and time.');
  }
  return date;
}

export function resolveUsageRange({ period, start, end }, now = new Date()) {
  if (period === '7' || period === '30') {
    return { from: new Date(now.getTime() - Number(period) * dayMs).toISOString(), to: now.toISOString() };
  }

  const from = parseLocalDateTime(start);
  const to = parseLocalDateTime(end);
  if (to <= from) throw new Error('The end time must be after the start time.');
  if (to - from > 366 * dayMs) throw new Error('Choose a range of 366 days or less.');
  return { from: from.toISOString(), to: to.toISOString() };
}

export class UsageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function reportNumber(key, value, context) {
  // Preserve exact large token totals in browsers that expose the JSON source.
  if (tokenFields.includes(key) && typeof value === 'number' && !Number.isSafeInteger(value) &&
      /^\d+$/.test(context?.source ?? '')) return BigInt(context.source);
  return value;
}

function validReport(report, groupBy) {
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const token = value => value === null || (Number.isInteger(value) && value >= 0) ||
    (typeof value === 'bigint' && value >= 0n);
  const metrics = item => item && count(item.requests) && count(item.tokenReportedRequests) &&
    item.tokenReportedRequests <= item.requests && tokenFields.every(field => token(item[field]));
  const nullableString = value => value === null || typeof value === 'string';
  return metrics(report?.summary) && Array.isArray(report.providers) &&
    report.providers.every(name => typeof name === 'string' && name.length > 0) &&
    Array.isArray(report.trend) && report.trend.every(day => metrics(day) &&
      typeof day.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.date) &&
      Number.isFinite(Date.parse(day.date))) &&
    Array.isArray(report.rows) && report.rows.every(row => metrics(row) && typeof row.label === 'string' &&
      (groupBy !== 'model' || typeof row.provider === 'string') &&
      (groupBy !== 'alias' || (Array.isArray(row.targets) &&
        row.targets.every(target => target && typeof target.provider === 'string' && nullableString(target.model))))) &&
    count(report.totalGroups) && count(report.page) && report.page > 0 && count(report.pageSize) && report.pageSize > 0;
}

export async function fetchUsage(gateway, { from, to, provider, groupBy, page }, {
  signal, fetchImpl = globalThis.fetch,
} = {}) {
  if (!gateway) throw new UsageError('no_gateway', 'Select a gateway in Console to view usage.');
  if (!gateway.apiKey.trim()) throw new UsageError('missing_key', 'Save an Admin key for this gateway in Console.');
  let endpoint;
  try {
    endpoint = new URL(gateway.baseUrl);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username ||
        endpoint.password || endpoint.search || endpoint.hash) throw new Error();
  } catch {
    throw new UsageError('invalid_gateway', 'Set a valid HTTP or HTTPS Base URL in Console.');
  }
  endpoint.pathname = endpoint.pathname.replace(/\/+$/, '') + '/admin/usage';
  endpoint.search = new URLSearchParams({ from, to, groupBy, page });
  if (provider) endpoint.searchParams.set('provider', provider);

  const requestOptions = {
    headers: { 'x-admin-key': gateway.apiKey },
    signal, redirect: 'error', cache: 'no-store', credentials: 'omit',
  };
  let response;
  try {
    response = await fetchImpl(endpoint.href, requestOptions);
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new UsageError('network', 'Could not reach the usage API. Check the gateway URL and CORS settings, then retry.');
  }

  if (response.status === 401 || response.status === 403)
    throw new UsageError('unauthorized', 'The gateway rejected the Admin key. Update it in Console.');
  if (response.status === 404) {
    const body = await response.json().catch(() => null);
    if (body?.code === 'usage_analytics_disabled')
      throw new UsageError('disabled', 'Usage analytics is disabled on this gateway. Enable UsageAnalytics__Enabled on the gateway.');
    throw new UsageError('unavailable', 'This gateway did not expose the usage API. Check that Admin is enabled and the gateway supports usage analytics.');
  }
  if (!response.ok)
    throw new UsageError('http', `The usage API returned HTTP ${response.status}. Check the gateway and retry.`);

  const invalid = () => new UsageError('invalid_response', 'The gateway returned an invalid usage report.');
  let report;
  try {
    report = JSON.parse(await response.text(), reportNumber);
  } catch {
    throw invalid();
  }
  if (!validReport(report, groupBy)) throw invalid();
  if (groupBy === 'key') {
    const names = await lookupKeyNames(report.rows, endpoint, fetchImpl, requestOptions);
    report.rows = report.rows.map(row => ({
      ...row,
      label: row.id === 'byok' ? 'BYOK' : names.get(keyId(row.id)) ?? 'Unknown key',
    }));
  }
  return report;
}

function keyId(value) {
  return typeof value === 'string' ? value.toLowerCase() : null;
}

async function lookupKeyNames(rows, usageEndpoint, fetchImpl, options) {
  const remaining = new Set(rows.map(row => keyId(row.id)).filter(id => id && id !== 'byok'));
  const names = new Map();
  const endpoint = new URL(usageEndpoint);
  endpoint.pathname = endpoint.pathname.replace(/\/usage$/, '/gateway-keys');
  const limit = 100;

  // Key metadata is optional. Keep usage visible if the keys API is unavailable
  // or a historical usage row references a key that no longer exists.
  try {
    for (let offset = 0; remaining.size > 0 && !options.signal?.aborted; offset += limit) {
      endpoint.search = new URLSearchParams({ limit, offset });
      const response = await fetchImpl(endpoint.href, options);
      if (!response.ok) break;
      const data = await response.json();
      if (!Array.isArray(data?.keys) || data.offset !== offset || data.limit !== limit) break;
      for (const key of data.keys) {
        const id = keyId(key?.id);
        if (remaining.delete(id) && typeof key.name === 'string' && key.name.trim())
          names.set(id, key.name);
      }
      if (data.keys.length < limit) break;
    }
  } catch {
    // Preserve any names already found.
  }
  return names;
}

export function createUsageLoader({ fetchUsage: request = fetchUsage, onState }) {
  let active;
  function cancel() {
    const previous = active;
    active = undefined;
    previous?.abort();
  }
  return {
    cancel,
    async load(gateway, query) {
      cancel();
      const controller = new AbortController();
      active = controller;
      const gatewayId = gateway?.id ?? null;
      onState({ kind: 'loading', gatewayId });
      let report;
      try {
        report = await request(gateway, query, { signal: controller.signal });
      } catch (error) {
        if (active === controller) onState({ kind: 'error', gatewayId, error });
        return;
      }
      if (active === controller) onState({
        kind: report.summary.requests ? 'ready' : 'empty', gatewayId, report,
      });
    },
  };
}
