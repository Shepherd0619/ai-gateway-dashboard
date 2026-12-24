import assert from 'node:assert/strict';
import test from 'node:test';
import { createUsageLoader, fetchUsage, GATEWAY_STORAGE_KEY, readActiveGateway, resolveUsageRange } from '../usage-api.js';

const gateway = { id: 'one', name: 'Test', baseUrl: 'https://gateway.example/prefix/', apiKey: 'admin-test' };
const query = { from: '2026-12-20T00:00:00.000Z', to: '2026-12-21T00:00:00.000Z', groupBy: 'alias', page: 2 };
const metrics = { requests: 2, inputTokens: null, outputTokens: 0, totalTokens: 0, tokenReportedRequests: 1 };
const report = { summary: metrics, providers: ['test'], trend: [{ date: '2026-12-20', ...metrics }],
  rows: [{ label: 'example', targets: [{ provider: 'test', model: null }], ...metrics }], page: 2, pageSize: 100, totalGroups: 101 };

test('reads only the selected gateway from console settings', () => {
  const storage = { getItem: key => {
    assert.equal(key, GATEWAY_STORAGE_KEY);
    return JSON.stringify({ activeGatewayId: 'one', gateways: [{ id: 'other' }, gateway] });
  } };
  assert.deepEqual(readActiveGateway(storage), gateway);
  assert.equal(readActiveGateway({ getItem: () => '{' }), null);
  assert.equal(readActiveGateway({ getItem: () => JSON.stringify({ gateways: [gateway] }) }), null);
});

test('rolling ranges use elapsed days ending at now', () => {
  const now = new Date('2026-12-24T13:00:00Z');
  assert.deepEqual(resolveUsageRange({ period: '7' }, now),
    { from: '2026-12-17T13:00:00.000Z', to: '2026-12-24T13:00:00.000Z' });
  assert.equal(resolveUsageRange({ period: '30' }, now).from, '2026-11-24T13:00:00.000Z');
});

test('custom ranges round trip local dates and reject DST gaps, reversals, and excessive spans', () => {
  const original = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const range = (start, end) => resolveUsageRange({ period: 'custom', start, end });
    assert.deepEqual(range('2026-12-24T08:00', '2026-12-24T08:30'),
      { from: '2026-12-24T13:00:00.000Z', to: '2026-12-24T13:30:00.000Z' });
    assert.throws(() => range('2026-03-08T02:30', '2026-03-08T03:30'), /valid local/);
    assert.throws(() => range('2026-02-30T08:00', '2026-03-02T10:00'), /valid local/);
    assert.throws(() => range('2026-12-24T09:00', '2026-12-24T08:00'), /after/);
    assert.throws(() => range('2025-12-20T08:00', '2026-12-24T08:00'), /366/);
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test('encodes filters and sends the admin key only as a header to the configured gateway', async () => {
  const controller = new AbortController();
  const data = await fetchUsage(gateway, { ...query, provider: 'test + backup' }, {
    signal: controller.signal,
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://gateway.example');
      assert.equal(parsed.pathname, '/prefix/admin/usage');
      assert.deepEqual(Object.fromEntries(parsed.searchParams), { ...query, page: '2', provider: 'test + backup' });
      assert.ok(!url.includes(gateway.apiKey));
      assert.deepEqual(options, { headers: { 'x-admin-key': gateway.apiKey }, signal: controller.signal,
        redirect: 'error', cache: 'no-store', credentials: 'omit' });
      return Response.json(report);
    },
  });
  assert.equal(data.summary.inputTokens, null);
  assert.equal(data.summary.outputTokens, 0);
});

test('preserves token integers beyond Number.MAX_SAFE_INTEGER when the JSON parser exposes the source', async () => {
  const body = JSON.stringify(report).replace('"totalTokens":0', '"totalTokens":18446744073709551615');
  const result = await fetchUsage(gateway, query, { fetchImpl: async () => new Response(body) });
  const exposesSource = JSON.parse('1', (_, value, context) => context?.source ?? value) === '1';
  assert.equal(result.summary.totalTokens, exposesSource ? 18446744073709551615n : Number(18446744073709551615n));
});

test('resolves display names across key pages without showing GUIDs', async () => {
  const current = 'aaaaaaaa-0000-0000-0000-000000000000';
  const deleted = 'bbbbbbbb-0000-0000-0000-000000000000';
  const rows = [current, deleted, 'byok'].map(id => ({ ...metrics, id, label: `Key ${id}` }));
  const offsets = [];
  const result = await fetchUsage(gateway, { ...query, groupBy: 'key' }, { fetchImpl: async (url, options) => {
    const endpoint = new URL(url);
    assert.equal(endpoint.origin, 'https://gateway.example');
    assert.equal(options.headers['x-admin-key'], gateway.apiKey);
    assert.equal(options.redirect, 'error');
    if (endpoint.pathname === '/prefix/admin/usage') return Response.json({ ...report, rows });
    assert.equal(endpoint.pathname, '/prefix/admin/gateway-keys');
    const offset = Number(endpoint.searchParams.get('offset'));
    assert.equal(endpoint.searchParams.get('limit'), '100');
    offsets.push(offset);
    const keys = offset === 0
      ? Array.from({ length: 100 }, (_, i) => ({ id: String(i), name: 'Other key' }))
      : [{ id: current.toUpperCase(), name: 'Random Key' }];
    return Response.json({ keys, limit: 100, offset });
  } });
  assert.deepEqual(offsets, [0, 100]);
  assert.deepEqual(result.rows.map(row => row.label), ['Random Key', 'Unknown key', 'BYOK']);
  assert.deepEqual(result.rows.map(row => row.id), [current, deleted, 'byok']);
});

test('keeps usage available when key metadata is unavailable', async () => {
  const rows = [{ ...metrics, id: 'abc', label: 'Key abc' }];
  const result = await fetchUsage(gateway, { ...query, groupBy: 'key' }, {
    fetchImpl: async url => new URL(url).pathname.endsWith('/usage')
      ? Response.json({ ...report, rows }) : new Response(null, { status: 404 }),
  });
  assert.equal(result.rows[0].label, 'Unknown key');
  assert.deepEqual(result.summary, metrics);
});

test('distinguishes disabled, older gateways, authorization, network, and invalid reports', async () => {
  for (const [response, code] of [
    [Response.json({ code: 'usage_analytics_disabled' }, { status: 404 }), 'disabled'],
    [new Response('Not found', { status: 404 }), 'unavailable'],
    [new Response(null, { status: 401 }), 'unauthorized'],
    [new Response(null, { status: 503 }), 'http'],
    [Response.json({ ...report, summary: { ...metrics, tokenReportedRequests: 3 } }), 'invalid_response'],
  ]) {
    await assert.rejects(fetchUsage(gateway, query, { fetchImpl: async () => response }), { code });
  }
  await assert.rejects(fetchUsage(gateway, query, { fetchImpl: async () => { throw new Error(); } }), { code: 'network' });
  const noFetch = { fetchImpl: () => assert.fail('The request should be rejected before fetch') };
  await assert.rejects(fetchUsage(null, query, noFetch), { code: 'no_gateway' });
  await assert.rejects(fetchUsage({ ...gateway, apiKey: '' }, query, noFetch), { code: 'missing_key' });
  await assert.rejects(fetchUsage({ ...gateway, baseUrl: 'file:///tmp/usage' }, query, noFetch), { code: 'invalid_gateway' });
});

test('ignores older requests and clears data when a new request fails', async () => {
  const states = [];
  const pending = [];
  const loader = createUsageLoader({
    onState: state => states.push(state),
    fetchUsage: (_, __, { signal }) => new Promise((resolve, reject) => pending.push({ resolve, reject, signal })),
  });
  const first = loader.load(gateway, query);
  const second = loader.load({ ...gateway, id: 'two' }, query);
  assert.equal(pending[0].signal.aborted, true);
  pending[1].resolve(report);
  await second;
  pending[0].resolve(report);
  await first;
  assert.deepEqual(states.map(({ kind, gatewayId }) => [kind, gatewayId]),
    [['loading', 'one'], ['loading', 'two'], ['ready', 'two']]);
  const third = loader.load(gateway, query);
  pending[2].reject(new Error('Unavailable'));
  await third;
  assert.equal(states.at(-1).kind, 'error');
  assert.equal(states.at(-1).report, undefined);
  const empty = loader.load(gateway, query);
  pending[3].resolve({ summary: { requests: 0 } });
  await empty;
  assert.equal(states.at(-1).kind, 'empty');
});
