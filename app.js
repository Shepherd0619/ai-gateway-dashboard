import * as Routing from './routing.js?v=20261224.10';
import * as ModelDiscovery from './model-discovery.js?v=20261224.10';
import * as BackendTranslations from './backend-translations.js?v=20261224.10';
import * as BackendEndpoints from './backend-endpoints.js?v=20261224.10';
import * as CredentialManagement from './credential-management.js?v=20261224.10';
import { getBackendHealthRows, getHealthSummary, readApiResponse } from './health.js?v=20261224.10';

/* ═══════════════════════════════════════════════════════════
   AI GATEWAY · RUNTIME MAPPING CONSOLE — app logic
   Zero-dependency vanilla JS. Talks to the Admin API over CORS.
   All user data is rendered via textContent (no innerHTML injection).
   ═══════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* ── storage ──────────────────────────────────────────── */
  const STORAGE_KEY = 'aiGatewayAdmin.v1';

  const state = loadState();
  let currentRules = [];
  let classifierConfig = null;
  let liveBackends = [];
  let liveProxyServers = [];
  let editingPrefix = null;   // non-null => edit mode (original prefix)
  let editingGwId = null;     // non-null => editing an existing gateway
  let confirmCallback = null;
  let hardenFormat = 'json';  // 'json' | 'env'
  let credentialTab = 'keys';
  let modelDiscoveryDraft = null;
  let modelDiscoveryGatewayId = null;
  let modelDiscoveryBusy = false;
  let modelDiscoverySummary = null;

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s && Array.isArray(s.gateways)) return s;
      }
    } catch (e) { /* fall through to seed */ }

    const seed = {
      gateways: [{ id: uid(), name: 'Local', baseUrl: 'http://localhost:4000', apiKey: '' }],
      activeGatewayId: null,
    };
    seed.activeGatewayId = seed.gateways[0].id;
    persist(seed);
    return seed;
  }

  function persist(s) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); } catch (e) { /* ignore quota */ }
  }

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'gw-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  function activeGateway() {
    return state.gateways.find((g) => g.id === state.activeGatewayId) || null;
  }

  /* ── helpers ──────────────────────────────────────────── */
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function proxyDisplayValue(proxyServers) {
    if (proxyServers == null) return 'INHERIT';
    if (!Array.isArray(proxyServers) || proxyServers.length === 0) return 'DIRECT';
    return proxyServers.join(' → ');
  }

  class ApiError extends Error {
    constructor(message, status, kind) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.kind = kind;
    }
  }

  function friendlyError(err) {
    if (err && err.name === 'ApiError') {
      if (err.kind === 'nokey') return 'No API key configured. Enter one in “Manage Gateways”.';
      if (err.kind === 'nogateway') return 'No gateway selected.';
      if (err.status === 401) return 'Authentication failed: the API key is missing or invalid.';
      if (err.status === 404) return 'The Admin API is not enabled (Admin__ApiKey is not configured), or the resource does not exist.';
      return err.message || 'Request failed (' + err.status + ')';
    }
    return 'Unable to connect to the gateway. Check the base URL, backend availability, and whether CORS allows this page origin.';
  }

  function backendTranslationError(err) {
    if (err && err.status === 404 && err.backendTranslationEndpoint) {
      return 'This gateway does not support backend protocol translation settings. Upgrade to a newer gateway version with GET /admin/backend-translations.';
    }
    if (err && err.name === 'ApiError') return friendlyError(err);
    return (err && err.message) || friendlyError(err);
  }

  /* ── API client ───────────────────────────────────────── */
  async function api(method, path, opts) {
    opts = opts || {};
    const gw = activeGateway();
    if (!gw) throw new ApiError('No gateway selected', null, 'nogateway');

    const headers = { 'Content-Type': 'application/json' };
    if (opts.requireKey !== false) {
      if (!gw.apiKey) throw new ApiError('No API key configured', null, 'nokey');
      headers['x-admin-key'] = gw.apiKey;
    }

    let res;
    try {
      res = await fetch(gw.baseUrl.replace(/\/+$/, '') + path, {
        method: method,
        headers: headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch (e) {
      throw new ApiError('Network error: unable to connect to ' + gw.baseUrl, null, 'network');
    }

    const result = await readApiResponse(res, opts.allowNonOkStatus);
    if (!result.ok) {
      const msg = (result.data && result.data.error) ? result.data.error : ('HTTP ' + result.status);
      throw new ApiError(msg, result.status);
    }
    return result;
  }

  const backendTranslationApi = BackendTranslations.createBackendTranslationApi(api);

  const Api = {
    listMappings: () => api('GET', '/admin/mappings'),
    listBackends: () => api('GET', '/admin/backends'),
    ...backendTranslationApi,
    getModelDiscovery: () => api('GET', '/admin/model-discovery'),
    setModelDiscovery: (settings) => api('PUT', '/admin/model-discovery', { body: settings }),
    resetModelDiscovery: () => api('DELETE', '/admin/model-discovery'),
    health: () => api('GET', '/health', { requireKey: false, allowNonOkStatus: 503 }),
    proxyHealth: () => api('GET', '/admin/proxy-health'),
    upsert: (prefix, target, backend, proxyServers) =>
      api('PATCH', '/admin/mappings/' + encodeURIComponent(prefix), {
        body: Routing.buildMappingPatch({ target: target, backend: backend, proxyServers: proxyServers }),
      }),
    remove: (prefix) => api('DELETE', '/admin/mappings/' + encodeURIComponent(prefix)),
    replaceAll: (rules) => api('PUT', '/admin/mappings', { body: rules }),
    getClassifier: () => api('GET', '/admin/classifier'),
    setClassifier: (target, backend, proxyServers) => api('PUT', '/admin/classifier', {
      body: Routing.buildClassifierPut({ target: target, backend: backend, proxyServers: proxyServers }),
    }),
    deleteClassifier: () => api('DELETE', '/admin/classifier'),
  };

  const credentialApi = CredentialManagement.createCredentialApi(api);
  const credentialManager = CredentialManagement.createCredentialManager({
    api: credentialApi,
    getGatewayId: () => state.activeGatewayId,
    onChange: renderCredentials,
  });

  const backendTranslationManager = BackendTranslations.createBackendTranslationManager({
    api: Api,
    getGatewayId: () => state.activeGatewayId,
    normalize: Routing.normalizeBackendTranslationResponse,
    formatError: friendlyError,
    onChange: renderBackendTranslations,
  });

  /* ── rendering ────────────────────────────────────────── */
  function renderGatewaySelect() {
    const sel = document.getElementById('gateway-select');
    sel.replaceChildren();
    state.gateways.forEach((g) => {
      const opt = document.createElement('option');
      opt.value = g.id;
      opt.textContent = g.name;
      sel.appendChild(opt);
    });
    sel.value = state.activeGatewayId || '';
  }

  function renderGwList() {
    const list = document.getElementById('gw-list');
    list.replaceChildren();

    if (state.gateways.length === 0) {
      list.appendChild(el('div', 'gw-empty', 'No gateways yet. Add the first one below.'));
      return;
    }

    state.gateways.forEach((g) => {
      const item = el('div', 'gw-item' + (g.id === state.activeGatewayId ? ' active' : ''));

      const main = el('div', 'gw-item-main');
      main.appendChild(el('div', 'gw-item-name', g.name));
      main.appendChild(el('div', 'gw-item-url', g.baseUrl));

      const actions = el('div', 'gw-item-actions');
      if (g.id !== state.activeGatewayId) {
        const act = el('button', 'link-btn', 'Set Active');
        act.setAttribute('data-gw-activate', g.id);
        actions.appendChild(act);
      }
      const edit = el('button', 'link-btn', 'Edit');
      edit.setAttribute('data-gw-edit', g.id);
      const del = el('button', 'link-btn danger', 'Delete');
      del.setAttribute('data-gw-delete', g.id);
      actions.append(edit, del);

      item.append(main, actions);
      list.appendChild(item);
    });
  }

  function formatCredentialDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
  }

  function setCredentialStatus(id, message, isError) {
    const node = document.getElementById(id);
    node.textContent = message;
    node.className = 'credentials-status' + (isError ? ' error' : '');
  }

  function renderGatewayKeyRows(view, hasGateway) {
    const body = document.getElementById('gateway-keys-body');
    body.replaceChildren();
    if (!hasGateway) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', 'Select a gateway to load its keys.');
      cell.colSpan = 6;
      row.appendChild(cell);
      body.appendChild(row);
    } else if (view.keysLoading && view.keys.length === 0) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', 'Loading gateway keys…');
      cell.colSpan = 6;
      row.appendChild(cell);
      body.appendChild(row);
    } else if (!view.keys.length) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', view.keysError ? 'No key records are available.' : 'No gateway keys yet. Issue the first key above.');
      cell.colSpan = 6;
      row.appendChild(cell);
      body.appendChild(row);
    }

    view.keys.forEach((key) => {
      const status = CredentialManagement.getGatewayKeyStatus(key);
      const row = document.createElement('tr');
      row.appendChild(el('td', 'cell-prefix', key.name));
      row.appendChild(el('td', null, formatCredentialDate(key.createdAt)));
      row.appendChild(el('td', null, key.expiresAt ? formatCredentialDate(key.expiresAt) : 'Never'));

      const lastUsed = el('td', 'credential-last-used');
      if (key.lastUsedAt) {
        lastUsed.appendChild(document.createTextNode(formatCredentialDate(key.lastUsedAt)));
        if (key.lastUsedIp) lastUsed.appendChild(el('small', null, key.lastUsedIp));
      } else {
        lastUsed.textContent = 'Never used';
      }
      row.appendChild(lastUsed);

      const statusCell = el('td');
      statusCell.appendChild(el('span', 'credential-key-state ' + status, status[0].toUpperCase() + status.slice(1)));
      row.appendChild(statusCell);

      const actions = el('td', 'col-actions');
      if (status !== 'revoked') {
        const revoke = el('button', 'btn btn-danger-ghost', view.keyBusy === key.id ? 'Revoking…' : 'Revoke');
        revoke.type = 'button';
        revoke.setAttribute('data-credential-revoke', key.id);
        revoke.disabled = !hasGateway || !!view.keyBusy || view.keysLoading;
        actions.appendChild(revoke);
      } else {
        actions.textContent = '—';
      }
      row.appendChild(actions);
      body.appendChild(row);
    });

    const start = view.keys.length ? view.offset + 1 : 0;
    const end = view.offset + view.keys.length;
    document.getElementById('gateway-keys-page').textContent = view.keys.length ? 'Showing ' + start + '–' + end : 'No keys loaded';
    document.getElementById('gateway-keys-prev').disabled = !hasGateway || view.offset === 0 || view.keysLoading;
    document.getElementById('gateway-keys-next').disabled = !hasGateway || view.keysLoading || view.keys.length < view.limit;
  }

  function renderProviderRows(view, hasGateway) {
    const body = document.getElementById('provider-credentials-body');
    body.replaceChildren();
    if (!hasGateway) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', 'Select a gateway to load provider credentials.');
      cell.colSpan = 4;
      row.appendChild(cell);
      body.appendChild(row);
    } else if (view.providersLoading && view.backends.length === 0) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', 'Loading provider credentials…');
      cell.colSpan = 4;
      row.appendChild(cell);
      body.appendChild(row);
    } else if (!view.backends.length) {
      const row = el('tr');
      const cell = el('td', 'empty-sub', view.providersError ? 'Backend credential status is unavailable.' : 'No configured backends.');
      cell.colSpan = 4;
      row.appendChild(cell);
      body.appendChild(row);
    }

    view.backends.forEach((backend) => {
      const row = document.createElement('tr');
      row.setAttribute('data-provider-row', backend.name);
      row.appendChild(el('td', 'cell-prefix', backend.name));
      const status = el('td');
      const sourceText = backend.source === 'runtime' ? 'Runtime override' : backend.source === 'configuration' ? 'Configured' : 'Not configured';
      status.appendChild(el('span', 'credential-status-badge ' + backend.source, sourceText));
      row.appendChild(status);

      const inputCell = el('td');
      const input = document.createElement('input');
      input.type = 'password';
      input.autocomplete = 'new-password';
      input.className = 'credential-provider-input';
      input.placeholder = 'Enter a new provider key';
      input.setAttribute('aria-label', 'New provider key for ' + backend.name);
      input.setAttribute('data-provider-key', backend.name);
      input.value = '';
      inputCell.appendChild(input);
      row.appendChild(inputCell);

      const actions = el('td', 'col-actions');
      const save = el('button', 'btn btn-ghost', view.providerBusy === backend.name ? 'Saving…' : 'Save runtime key');
      save.type = 'button';
      save.setAttribute('data-provider-save', backend.name);
      save.disabled = !hasGateway || !!view.providerBusy || view.providersLoading;
      actions.appendChild(save);
      if (backend.source === 'runtime') {
        const reset = el('button', 'btn btn-ghost', view.providerBusy === backend.name ? 'Restoring…' : 'Restore configured');
        reset.type = 'button';
        reset.setAttribute('data-provider-reset', backend.name);
        reset.disabled = !hasGateway || !!view.providerBusy || view.providersLoading;
        actions.appendChild(reset);
      }
      row.appendChild(actions);
      body.appendChild(row);
    });
  }

  function renderCredentials(view) {
    if (!document.getElementById('credentials-modal')) return;
    view = view || credentialManager.getState();
    const hasGateway = !!activeGateway();

    const keyMessage = !hasGateway ? 'Select or add a gateway in Manage before using Gateway Keys.'
      : view.keysLoading ? 'Loading Gateway Key records…'
        : view.keysError ? view.keysError + (view.keys.length ? ' The table shows the last successful response.' : '')
          : 'Key management API is responding. Persistent key storage is managed by the gateway.';
    setCredentialStatus('gateway-key-status', keyMessage, !!view.keysError);

    const providerMessage = !hasGateway ? 'Select or add a gateway in Manage before managing provider credentials.'
      : view.providersLoading ? 'Loading backend credential status…'
        : view.providersError ? view.providersError + (view.backends.length ? ' The table shows the last successful response.' : '')
          : view.backends.length ? 'Backend credential status loaded. The API does not return stored key values.'
            : 'No backend credential status loaded yet.';
    setCredentialStatus('provider-credentials-status', providerMessage, !!view.providersError);

    const issueForm = document.getElementById('gateway-key-form');
    Array.from(issueForm.elements).forEach((control) => {
      if (control.id !== 'gateway-key-form-error') control.disabled = !hasGateway || view.keyBusy === 'issue';
    });
    document.getElementById('gateway-keys-refresh').disabled = !hasGateway || view.keysLoading;
    document.getElementById('provider-credentials-refresh').disabled = !hasGateway || view.providersLoading;

    const result = document.getElementById('issued-key-result');
    const keyValue = document.getElementById('issued-key-value');
    result.hidden = !view.issuedApiKey;
    keyValue.textContent = view.issuedApiKey || '';

    renderGatewayKeyRows(view, hasGateway);
    renderProviderRows(view, hasGateway);
  }

  function renderRules(rules, emptyMessage) {
    const tbody = document.getElementById('rules-body');
    const empty = document.getElementById('empty-state');
    tbody.replaceChildren();

    if (!rules || rules.length === 0) {
      empty.hidden = false;
      document.getElementById('empty-sub').textContent =
        emptyMessage || 'Click “Add Rule” to begin, or select / add a gateway in the top-right corner.';
      return;
    }

    empty.hidden = true;
    rules.forEach((r, i) => {
      const prefix = r.prefix == null ? '' : r.prefix;
      const target = r.target == null ? '' : r.target;
      const backend = r.backend || 'openrouter';
      const proxy = r.proxyServers;
      const catchall = Routing.isCatchAllPrefix(prefix);

      const tr = document.createElement('tr');
      tr.appendChild(el('td', 'col-idx cell-mono', String(i + 1)));

      const tdPrefix = el('td', 'cell-prefix cell-mono');
      if (catchall) {
        tdPrefix.appendChild(prefix ? document.createTextNode(prefix) : el('span', 'proxy-none', '(empty)'));
        tdPrefix.appendChild(document.createTextNode(' '));
        tdPrefix.appendChild(el('span', 'badge badge-catchall', 'CATCH-ALL'));
      } else {
        tdPrefix.textContent = prefix;
      }

      const tdTarget = el('td', 'cell-target cell-mono');
      if (target) tdTarget.textContent = target;
      else tdTarget.appendChild(el('span', 'proxy-none', '(no rewrite)'));

      const tdBackend = el('td', 'col-backend cell-mono', backend);

      const tdProxy = el('td', 'col-proxy cell-mono', proxyDisplayValue(proxy));
      if (proxy == null || proxy.length === 0) tdProxy.classList.add('proxy-none');

      const tdActions = el('td', 'col-actions');
      const rowActions = el('div', 'row-actions');

      const reorderGroup = el('div', 'reorder-group');
      const upBtn = el('button', 'reorder-btn', '↑');
      upBtn.setAttribute('data-move-up', String(i));
      upBtn.title = 'Move up';
      const downBtn = el('button', 'reorder-btn', '↓');
      downBtn.setAttribute('data-move-down', String(i));
      downBtn.title = 'Move down';

      const isLast = i === rules.length - 1;
      const belowIsCatchall =
        i + 1 < rules.length && Routing.isCatchAllPrefix(rules[i + 1].prefix);
      if (i === 0 || catchall) upBtn.disabled = true;
      if (isLast || catchall || belowIsCatchall) downBtn.disabled = true;
      reorderGroup.append(upBtn, downBtn);

      const editBtn = el('button', 'link-btn', 'Edit');
      editBtn.setAttribute('data-edit', String(i));
      const delBtn = el('button', 'link-btn danger', 'Delete');
      delBtn.setAttribute('data-delete', String(i));
      rowActions.append(reorderGroup, editBtn, delBtn);
      tdActions.appendChild(rowActions);

      tr.append(tdPrefix, tdTarget, tdBackend, tdProxy, tdActions);
      tbody.appendChild(tr);
    });
  }

  function normalizeRule(r) {
    return Routing.normalizeRule(r);
  }

  function populateSelect(id, values, selected, emptyLabel, allowEmpty) {
    const select = document.getElementById(id);
    if (!select) return;
    select.replaceChildren();
    if (allowEmpty) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = emptyLabel || 'Default / none';
      select.appendChild(option);
    }
    values.forEach((value) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value || emptyLabel || 'Direct / none';
      select.appendChild(option);
    });
    if (selected != null && values.indexOf(selected) === -1) {
      const option = document.createElement('option');
      option.value = selected;
      option.textContent = selected + ' (current)';
      select.appendChild(option);
    }
    select.value = selected == null ? '' : selected;
  }

  function populateProxyChoices(id, values) {
    const select = document.getElementById(id);
    if (!select) return;
    select.replaceChildren();

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Add configured proxy…';
    select.appendChild(placeholder);

    values.forEach((value) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = value;
      select.appendChild(option);
    });
    select.value = '';
  }

  function proxyChoicesFromSelect(selectId) {
    return Array.from(document.getElementById(selectId).options)
      .slice(1)
      .map((option) => option.value);
  }

  function readProxyQueue(queueId) {
    const queue = document.getElementById(queueId);
    try {
      const values = JSON.parse(queue.dataset.proxyServers || '[]');
      return Array.isArray(values) ? values : [];
    } catch {
      return [];
    }
  }

  function renderProxyQueue(queueId, proxyServers, candidates) {
    const queue = document.getElementById(queueId);
    const values = Array.isArray(proxyServers) ? proxyServers.slice() : [];
    const names = Array.isArray(candidates) ? candidates : [];
    queue.dataset.proxyServers = JSON.stringify(values);
    queue.replaceChildren();

    if (values.length === 0) {
      queue.appendChild(el('li', 'proxy-queue-empty', 'No proxies selected; use a direct connection.'));
      return;
    }

    values.forEach((proxyServer, index) => {
      const row = el('li', 'proxy-queue-item');
      row.appendChild(el('span', 'proxy-queue-priority', String(index + 1)));
      const name = el('span', 'proxy-queue-name cell-mono', proxyServer);
      if (names.indexOf(proxyServer) === -1) {
        name.appendChild(document.createElement('br'));
        name.appendChild(el('span', 'proxy-queue-unavailable', 'current, not in choices'));
      }
      row.appendChild(name);

      const actions = el('div', 'proxy-queue-actions');
      const up = el('button', 'reorder-btn', '↑');
      up.type = 'button';
      up.disabled = index === 0;
      up.title = 'Move ' + proxyServer + ' earlier';
      up.setAttribute('aria-label', 'Move ' + proxyServer + ' earlier in failover order');
      up.addEventListener('click', () => {
        renderProxyQueue(queueId, Routing.moveProxyServer(readProxyQueue(queueId), index, -1), names);
      });

      const down = el('button', 'reorder-btn', '↓');
      down.type = 'button';
      down.disabled = index === values.length - 1;
      down.title = 'Move ' + proxyServer + ' later';
      down.setAttribute('aria-label', 'Move ' + proxyServer + ' later in failover order');
      down.addEventListener('click', () => {
        renderProxyQueue(queueId, Routing.moveProxyServer(readProxyQueue(queueId), index, 1), names);
      });

      const remove = el('button', 'link-btn danger', 'Remove');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remove ' + proxyServer + ' from failover order');
      remove.addEventListener('click', () => {
        renderProxyQueue(queueId, Routing.removeProxyServerAt(readProxyQueue(queueId), index), names);
      });

      actions.append(up, down, remove);
      row.appendChild(actions);
      queue.appendChild(row);
    });
  }

  function addProxyChoice(selectId, queueId) {
    const select = document.getElementById(selectId);
    select.addEventListener('change', () => {
      const proxyServer = select.value;
      if (!proxyServer) return;
      const values = readProxyQueue(queueId);
      if (!values.includes(proxyServer)) values.push(proxyServer);
      renderProxyQueue(queueId, values, proxyChoicesFromSelect(selectId));
      select.value = '';
    });
  }

  function updateMappingProxyMode() {
    const inherit = document.getElementById('f-proxy-mode').value === 'inherit';
    document.getElementById('f-proxy-add').disabled = inherit;
    document.getElementById('f-proxy-queue').hidden = inherit;
  }

  function refreshRouteChoices() {
    const backends = Routing.collectBackendNames(currentRules, classifierConfig, liveBackends);
    const proxies = Routing.collectProxyNames(currentRules, classifierConfig, liveProxyServers);
    populateSelect('f-backend', backends, null, 'Backend default (openrouter)', true);
    populateProxyChoices('f-proxy-add', proxies);
    populateSelect('f-classifier-backend', backends, null, 'No backend', true);
    populateProxyChoices('f-classifier-proxy-add', proxies);
  }

  async function reorderRule(index, dir) {
    const j = index + dir;
    if (j < 0 || j >= currentRules.length) return;

    const tmp = currentRules[index];
    currentRules[index] = currentRules[j];
    currentRules[j] = tmp;
    currentRules = Routing.placeCatchAllRulesLast(currentRules);
    renderRules(currentRules);

    const list = currentRules.map(normalizeRule);
    try {
      await Api.replaceAll(list);
      toast('Order updated', 'success');
      await loadRules();
      await loadClassifier();
    } catch (err) {
      toast(friendlyError(err), 'error');
      await loadRules();
    }
  }

  function setHealth(stateName, text) {
    document.getElementById('health-led').className = 'led led-' + stateName;
    document.getElementById('health-text').textContent = text;
  }

  function setFoot(stateName, text) {
    const node = document.getElementById('foot-status');
    node.className = stateName;
    node.textContent = text;
  }

  function renderClassifier(config, errorMessage) {
    const body = document.getElementById('classifier-body');
    const resetBtn = document.getElementById('classifier-reset-btn');
    body.replaceChildren();

    if (errorMessage) {
      body.appendChild(el('div', 'classifier-error', errorMessage));
      resetBtn.hidden = true;
      return;
    }
    if (!config) {
      body.appendChild(el('div', 'classifier-loading', 'Loading…'));
      resetBtn.hidden = true;
      return;
    }

    const enabled = !!config.target;
    const status = el('div', 'classifier-status ' + (enabled ? 'enabled' : 'disabled'));
    status.appendChild(el('span', 'led ' + (enabled ? 'led-ok' : 'led-idle')));
    status.appendChild(el('span', null, enabled ? 'ENABLED' : 'DISABLED'));
    body.appendChild(status);

    const grid = el('div', 'classifier-grid');
    const rows = [
      ['TARGET', config.target || '(disabled)'],
      ['BACKEND', config.backend || '—'],
      ['PROXY FAILOVER', proxyDisplayValue(config.proxyServers)],
      ['SOURCE', (config.source || 'base').toUpperCase()],
    ];
    rows.forEach(([label, value]) => {
      const item = el('div', 'classifier-item');
      item.appendChild(el('div', 'field-label', label));
      item.appendChild(el('div', 'classifier-value cell-mono', value));
      grid.appendChild(item);
    });
    body.appendChild(grid);
    body.appendChild(el('p', 'classifier-note', enabled
      ? 'When the Claude Code auto mode signature is matched, the effective route above is used and the billing header is removed.'
      : 'The classifier-specific route is disabled; matching requests are still handled by regular ModelMapping.'));
    resetBtn.hidden = config.source !== 'runtime';
  }

  function renderBackendTranslations(view) {
    const body = document.getElementById('backend-translations-body');
    const status = document.getElementById('backend-translations-status');
    const error = document.getElementById('backend-translations-error');
    body.replaceChildren();

    error.textContent = view.error || '';
    error.hidden = !view.error;
    if (!view.gatewayId) status.textContent = 'Select a gateway to inspect effective backend settings.';
    else if (view.loading) status.textContent = 'Loading effective backend translation settings…';
    else if (view.error) status.textContent = 'Effective settings unavailable.';
    else status.textContent = view.names.length + ' configured backend' + (view.names.length === 1 ? '' : 's') + ' · showing effective values.';

    if (view.names.length === 0) {
      const row = document.createElement('tr');
      const cell = el('td', 'backend-translation-unavailable', view.error
        ? 'Backend settings cannot be shown until both backend names and effective translations load.'
        : (view.gatewayId ? 'No configured backends.' : 'No gateway selected.'));
      cell.colSpan = 6;
      row.appendChild(cell);
      body.appendChild(row);
      return;
    }

    view.names.forEach((name) => {
      const row = document.createElement('tr');
      row.setAttribute('data-translation-row', name);
      row.appendChild(el('td', 'cell-mono', name));

      const settings = Object.prototype.hasOwnProperty.call(view.effective, name) ? view.effective[name] : null;
      if (!settings) {
        const unavailable = el('td', 'backend-translation-unavailable', view.loading ? 'Loading…' : 'Effective settings unavailable.');
        unavailable.colSpan = 5;
        row.appendChild(unavailable);
        body.appendChild(row);
        return;
      }

      const draft = view.drafts.get(name) || settings;
      const busy = view.loading || view.saving.has(name);
      const enabledCell = document.createElement('td');
      const toggleLabel = el('label', 'translation-control');
      const enabled = document.createElement('input');
      enabled.type = 'checkbox';
      enabled.checked = draft.translateAnthropicToOpenAI;
      enabled.disabled = busy;
      enabled.setAttribute('data-translation-field', 'enabled');
      enabled.setAttribute('aria-label', 'Edit translation enabled for ' + name);
      toggleLabel.append(enabled, el('span', '', 'Enabled'));
      enabledCell.appendChild(toggleLabel);
      enabledCell.appendChild(el('span', 'translation-effective', 'Effective: ' + (settings.translateAnthropicToOpenAI ? 'Enabled' : 'Disabled')));
      row.appendChild(enabledCell);

      const protocolCell = document.createElement('td');
      const protocol = document.createElement('select');
      protocol.disabled = busy;
      protocol.setAttribute('data-translation-field', 'protocol');
      protocol.setAttribute('aria-label', 'Edit upstream protocol for ' + name);
      [['ChatCompletions', 'Chat Completions'], ['Responses', 'Responses']].forEach(([value, label]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        protocol.appendChild(option);
      });
      protocol.value = draft.openAIProtocol;
      protocolCell.appendChild(protocol);
      protocolCell.appendChild(el('span', 'translation-effective', 'Effective: ' + settings.openAIProtocol));
      row.appendChild(protocolCell);

      const reasoningCell = document.createElement('td');
      const reasoning = document.createElement('select');
      reasoning.disabled = busy;
      reasoning.setAttribute('data-translation-field', 'reasoning');
      reasoning.setAttribute('aria-label', 'Edit reasoning format for ' + name);
      [['OpenAI', 'OpenAI'], ['OpenRouter', 'OpenRouter']].forEach(([value, label]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        reasoning.appendChild(option);
      });
      reasoning.value = draft.reasoningFormat;
      reasoningCell.appendChild(reasoning);
      reasoningCell.appendChild(el('span', 'translation-effective', 'Effective: ' + settings.reasoningFormat));
      row.appendChild(reasoningCell);

      const sourceCell = document.createElement('td');
      sourceCell.appendChild(el('span', 'translation-source ' + settings.source, settings.source.toUpperCase()));
      row.appendChild(sourceCell);

      const actions = el('td', 'translation-actions');
      const save = el('button', 'btn btn-primary', 'Save');
      save.type = 'button';
      save.disabled = busy;
      save.setAttribute('data-backend-save', name);
      const reset = el('button', 'btn btn-ghost', 'Reset');
      reset.type = 'button';
      reset.disabled = busy || settings.source !== 'runtime';
      reset.title = 'Discard this runtime override and reload the base settings';
      reset.setAttribute('data-backend-reset', name);
      actions.append(save, reset);
      row.appendChild(actions);
      body.appendChild(row);
    });
  }

  function readBackendTranslationDraft(row) {
    return {
      translateAnthropicToOpenAI: row.querySelector('[data-translation-field="enabled"]').checked,
      openAIProtocol: row.querySelector('[data-translation-field="protocol"]').value,
      reasoningFormat: row.querySelector('[data-translation-field="reasoning"]').value,
    };
  }

  /* ── data loading ─────────────────────────────────────── */
  function normalizeConfiguredBackendNames(data) {
    let expectedCount;
    if (Array.isArray(data)) expectedCount = data.length;
    else if (data && Array.isArray(data.backends)) expectedCount = data.backends.length;
    else if (data && Array.isArray(data.Backends)) expectedCount = data.Backends.length;
    else if (data && data.Backends && typeof data.Backends === 'object') expectedCount = Object.keys(data.Backends).length;
    else throw new Error('The gateway returned an invalid backend names response.');

    const names = Routing.normalizeBackendNames(data);
    if (names.length !== expectedCount || names.some((name) => !name.trim())) {
      throw new Error('The gateway returned an invalid backend name.');
    }
    return names;
  }

  async function loadBackends() {
    const gatewayId = state.activeGatewayId;
    try {
      const { data } = await Api.listBackends();
      if (gatewayId !== state.activeGatewayId) return;
      liveBackends = normalizeConfiguredBackendNames(data);
      refreshRouteChoices();
      await backendTranslationManager.load(liveBackends, gatewayId);
    } catch (err) {
      if (gatewayId !== state.activeGatewayId) return;
      liveBackends = [];
      refreshRouteChoices();
      backendTranslationManager.setUnavailable(err, liveBackends, gatewayId);
    }
  }

  function normalizeConfiguredProxyNames(data) {
    if (!Array.isArray(data)) return [];
    const names = [];
    data.forEach((proxy) => {
      if (proxy && typeof proxy.name === 'string' && proxy.name.trim() && !names.includes(proxy.name)) {
        names.push(proxy.name);
      }
    });
    return names;
  }

  function updateConfiguredProxyNames(data, gatewayId) {
    if (gatewayId !== state.activeGatewayId) return;
    liveProxyServers = normalizeConfiguredProxyNames(data);
    refreshRouteChoices();
  }

  async function loadProxyServers() {
    const gatewayId = state.activeGatewayId;
    try {
      const { data } = await Api.proxyHealth();
      updateConfiguredProxyNames(data, gatewayId);
    } catch {
      if (gatewayId !== state.activeGatewayId) return;
      liveProxyServers = [];
      refreshRouteChoices();
    }
  }

  async function loadClassifier() {
    const gw = activeGateway();
    if (!gw) {
      classifierConfig = null;
      renderClassifier(null, 'Select or add a gateway in the top-right corner first.');
      return;
    }
    renderClassifier(null);
    try {
      const { data } = await Api.getClassifier();
      classifierConfig = Routing.normalizeClassifier(data);
      refreshRouteChoices();
      renderClassifier(classifierConfig);
    } catch (err) {
      classifierConfig = null;
      renderClassifier(null, friendlyError(err));
    }
  }

  function openClassifierForm() {
    const config = classifierConfig || {};
    refreshRouteChoices();
    document.getElementById('f-classifier-target').value = config.target || '';
    populateSelect('f-classifier-backend', Routing.collectBackendNames(currentRules, classifierConfig, liveBackends), config.backend || '', 'No backend', true);
    const proxies = Routing.collectProxyNames(currentRules, classifierConfig, liveProxyServers);
    populateProxyChoices('f-classifier-proxy-add', proxies);
    renderProxyQueue('f-classifier-proxy-queue', config.proxyServers || [], proxies);
    document.getElementById('classifier-form-error').hidden = true;
    openModal('classifier-modal');
    document.getElementById('f-classifier-target').focus();
  }

  async function handleClassifierSubmit(e) {
    e.preventDefault();
    const errEl = document.getElementById('classifier-form-error');
    const btn = document.getElementById('classifier-submit');
    const target = document.getElementById('f-classifier-target').value.trim();
    const backend = target ? (document.getElementById('f-classifier-backend').value || null) : null;
    const proxyServers = readProxyQueue('f-classifier-proxy-queue');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const { data } = await Api.setClassifier(target || null, backend, proxyServers);
      classifierConfig = Routing.normalizeClassifier(data);
      refreshRouteChoices();
      renderClassifier(classifierConfig);
      closeModal('classifier-modal');
      toast(target ? 'Classifier updated' : 'Classifier-specific route disabled', 'success');
    } catch (err) {
      showFormError(errEl, friendlyError(err));
    } finally {
      btn.disabled = false;
      btn.textContent = 'Save';
    }
  }

  function handleClassifierReset() {
    confirmModal({
      title: 'Restore Classifier Defaults',
      body: 'Delete the runtime override and restore the base classifier configuration from appsettings.json?',
      okText: 'Restore Default',
      danger: false,
      onConfirm: async () => {
        try {
          await Api.deleteClassifier();
          await loadClassifier();
          toast('Classifier restored to defaults', 'success');
        } catch (err) {
          toast(friendlyError(err), 'error');
        }
      },
    });
  }

  /* ── data loading ─────────────────────────────────────── */
  async function loadHealth() {
    const gw = activeGateway();
    if (!gw) { setHealth('idle', '—'); return; }
    setHealth('idle', '…');
    try {
      const { data } = await Api.health();
      const summary = getHealthSummary(data);
      setHealth(summary.state, summary.text);
    } catch (e) {
      setHealth('bad', 'CHECK FAILED');
    }
  }

  function proxyStatusLed(status) {
    return el('span', 'led led-' + (status === 'healthy' ? 'ok' : status === 'idle' ? 'idle' : 'bad'));
  }

  function renderHealthRows(rows, loading, errorMessage) {
    const tbody = document.getElementById('backend-health-body');
    const empty = document.getElementById('backend-health-empty');
    const error = document.getElementById('backend-health-error');
    tbody.replaceChildren();
    empty.hidden = true;
    error.hidden = !errorMessage;
    error.textContent = errorMessage || '';

    if (loading) {
      const tr = el('tr');
      const td = el('td', 'proxy-loading', 'Checking upstream network reachability…');
      td.colSpan = 5;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    if (errorMessage) return;

    if (!rows.length) {
      empty.hidden = false;
      return;
    }

    rows.forEach((backend) => {
      const tr = el('tr');
      tr.appendChild(el('td', 'cell-mono', backend.name));

      const upstream = el('td', 'backend-upstream cell-mono', backend.upstream || '—');
      upstream.title = backend.upstream || '';
      tr.appendChild(upstream);

      const statusCell = el('td', 'col-status');
      const status = el('span', 'proxy-status');
      status.appendChild(proxyStatusLed(backend.status));
      status.appendChild(el('span', null, backend.status === 'healthy' ? 'REACHABLE' : 'UNREACHABLE'));
      statusCell.appendChild(status);
      tr.appendChild(statusCell);

      tr.appendChild(el('td', 'col-latency cell-mono', backend.latency_ms != null ? backend.latency_ms + 'ms' : '—'));
      const errorCell = el('td', 'col-error', backend.error || '—');
      if (backend.error) errorCell.classList.add('proxy-err');
      tr.appendChild(errorCell);
      tbody.appendChild(tr);
    });
  }

  function renderProxyHealth(rows, emptyMessage) {
    const tbody = document.getElementById('proxy-body');
    const empty = document.getElementById('proxy-empty');
    tbody.replaceChildren();

    if (!rows || rows.length === 0) {
      empty.hidden = false;
      document.getElementById('proxy-empty-sub').textContent =
        emptyMessage || 'The backend has no ProxyServers configured (the ProxyServers section is empty).';
      return;
    }

    empty.hidden = true;
    rows.forEach((r) => {
      const tr = el('tr');
      tr.appendChild(el('td', 'cell-mono', r.name));

      const tdStatus = el('td', 'col-status');
      const wrap = el('span', 'proxy-status');
      wrap.appendChild(proxyStatusLed(r.status));
      wrap.appendChild(el('span', null, r.status === 'healthy' ? 'HEALTHY' : 'UNHEALTHY'));
      tdStatus.appendChild(wrap);
      tr.appendChild(tdStatus);

      tr.appendChild(el('td', 'col-latency cell-mono', r.latency_ms != null ? r.latency_ms + 'ms' : '—'));

      const tdErr = el('td', 'col-error');
      tdErr.textContent = r.error ? r.error : '—';
      if (r.error) tdErr.classList.add('proxy-err');
      tr.appendChild(tdErr);

      tbody.appendChild(tr);
    });
  }

  async function loadProxyHealth() {
    const gatewayId = state.activeGatewayId;
    renderHealthRows([], true);
    const proxyBody = document.getElementById('proxy-body');
    proxyBody.replaceChildren();
    const loadingRow = el('tr');
    const loadingCell = el('td', 'proxy-loading', 'Testing proxy servers…');
    loadingCell.colSpan = 4;
    loadingRow.appendChild(loadingCell);
    proxyBody.appendChild(loadingRow);

    const gw = activeGateway();
    if (!gw) {
      renderHealthRows([], false, 'Select a gateway first.');
      renderProxyHealth([], 'Select a gateway first.');
      return;
    }

    const [healthResult, proxyResult] = await Promise.allSettled([
      Api.health(),
      Api.proxyHealth(),
    ]);

    if (healthResult.status === 'fulfilled') {
      const health = healthResult.value.data;
      const summary = getHealthSummary(health);
      setHealth(summary.state, summary.text);
      const rows = getBackendHealthRows(health);
      renderHealthRows(rows);
      if (!rows.length) {
        document.getElementById('backend-health-empty-sub').textContent = 'No backends are configured for network reachability checks.';
      }
    } else {
      renderHealthRows([], false, friendlyError(healthResult.reason));
    }

    const proxies = proxyResult.status === 'fulfilled'
      ? (Array.isArray(proxyResult.value.data) ? proxyResult.value.data : [])
      : [{ name: 'Proxy', status: 'unhealthy', latency_ms: null, error: friendlyError(proxyResult.reason) }];
    if (proxyResult.status === 'fulfilled') updateConfiguredProxyNames(proxies, gatewayId);
    renderProxyHealth(proxies);

    if (proxyResult.status === 'fulfilled' && proxies.length === 0) {
      const hintTr = el('tr');
      const hintTd = el('td', 'proxy-empty-hint', 'No proxy servers are configured.');
      hintTd.colSpan = 4;
      hintTr.appendChild(hintTd);
      document.getElementById('proxy-body').appendChild(hintTr);
    }
  }

  async function loadRules() {
    const gw = activeGateway();
    if (!gw) {
      currentRules = [];
      renderRules([], 'Select or add a gateway in the top-right corner first.');
      renderClassifier(null, 'Select or add a gateway in the top-right corner first.');
      setFoot('offline', 'No gateway selected');
      return;
    }
    setFoot('', 'Loading…');
    try {
      const { data } = await Api.listMappings();
      currentRules = (Array.isArray(data) ? data : []).map(normalizeRule);
      refreshRouteChoices();
      renderRules(currentRules);
      setFoot('online', currentRules.length + '  rules · ' + gw.baseUrl);
    } catch (e) {
      currentRules = [];
      renderRules([], friendlyError(e));
      setFoot('offline', friendlyError(e));
    }
  }

  function loadAll() {
    if (hardenGatewayId && hardenGatewayId !== state.activeGatewayId) {
      hardenModelDiscovery = null;
      hardenBackendTranslations = null;
      hardenBackendEndpoints = null;
      hardenGatewayId = null;
      const hardenModal = document.getElementById('harden-modal');
      if (!hardenModal.hidden) {
        closeModal('harden-modal');
        toast('Gateway changed. Reopen Harden Configuration to load current settings.', 'warn');
      }
    }
    backendTranslationManager.beginGateway(state.activeGatewayId);
    loadRules();
    loadHealth();
    loadClassifier();
    loadBackends();
    loadProxyServers();
    loadModelDiscoverySummary();
  }

  async function loadModelDiscoverySummary() {
    const gwId = state.activeGatewayId;
    renderModelDiscoverySummary(null);
    if (!activeGateway()) {
      renderModelDiscoverySummary(null, 'No gateway selected');
      return;
    }
    try {
      const { data } = await Api.getModelDiscovery();
      if (gwId !== state.activeGatewayId) return;
      if (!ModelDiscovery.canApplyModelDiscoveryResponse(data)) throw new Error('Invalid catalog response');
      renderModelDiscoverySummary(ModelDiscovery.normalizeModelDiscovery(data));
    } catch (err) {
      if (gwId === state.activeGatewayId) renderModelDiscoverySummary(null, friendlyError(err));
    }
  }

  /* ── toasts ───────────────────────────────────────────── */
  function toast(msg, type) {
    type = type || 'info';
    const stack = document.getElementById('toast-stack');
    const node = el('div', 'toast ' + type, msg);
    stack.appendChild(node);
    setTimeout(() => {
      node.classList.add('out');
      setTimeout(() => node.remove(), 220);
    }, 4200);
  }

  /* ── modals ───────────────────────────────────────────── */
  function openModal(id) { document.getElementById(id).hidden = false; }
  function closeModal(id) {
    if (id === 'credentials-modal') {
      credentialManager.clearIssuedKey();
      document.getElementById('gateway-key-form').reset();
      document.getElementById('gateway-key-form-error').hidden = true;
    }
    document.getElementById(id).hidden = true;
  }

  function setCredentialTab(tab, load = true) {
    credentialTab = tab === 'providers' ? 'providers' : 'keys';
    const keysActive = credentialTab === 'keys';
    const keysTab = document.getElementById('credentials-tab-keys');
    const providersTab = document.getElementById('credentials-tab-providers');
    keysTab.classList.toggle('active', keysActive);
    providersTab.classList.toggle('active', !keysActive);
    keysTab.setAttribute('aria-selected', String(keysActive));
    providersTab.setAttribute('aria-selected', String(!keysActive));
    keysTab.tabIndex = keysActive ? 0 : -1;
    providersTab.tabIndex = keysActive ? -1 : 0;
    document.getElementById('gateway-keys-pane').hidden = !keysActive;
    document.getElementById('provider-credentials-pane').hidden = keysActive;
    if (!load || document.getElementById('credentials-modal').hidden) return;
    if (keysActive) credentialManager.loadKeys(credentialManager.getState().offset);
    else credentialManager.loadProviders();
  }

  function openCredentials() {
    credentialManager.clearIssuedKey();
    document.getElementById('gateway-key-form').reset();
    document.getElementById('gateway-key-form-error').hidden = true;
    setCredentialTab('keys', false);
    renderCredentials();
    openModal('credentials-modal');
    credentialManager.loadKeys(0);
  }

  async function handleGatewayKeyIssue(event) {
    event.preventDefault();
    const name = document.getElementById('gateway-key-name').value.trim();
    const expiryInput = document.getElementById('gateway-key-expires-at').value;
    const error = document.getElementById('gateway-key-form-error');
    error.hidden = true;
    if (!name) {
      showFormError(error, 'Enter a name for this Gateway Key.');
      return;
    }

    let expiresAt = null;
    if (expiryInput) {
      const expiry = new Date(expiryInput);
      if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
        showFormError(error, 'Choose an expiry time in the future.');
        return;
      }
      expiresAt = expiry.toISOString();
    }

    if (await credentialManager.issueGatewayKey(name, expiresAt)) {
      document.getElementById('gateway-key-form').reset();
      toast('Gateway Key issued. Copy and save it now.', 'success');
    } else {
      const message = credentialManager.getState().keysError;
      if (message) showFormError(error, message);
    }
  }

  async function copyIssuedGatewayKey() {
    const issuedApiKey = credentialManager.getState().issuedApiKey;
    if (!issuedApiKey) return;
    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('Clipboard access is unavailable.');
      await navigator.clipboard.writeText(issuedApiKey);
      toast('Gateway Key copied', 'success');
    } catch (error) {
      toast(error.message || 'Unable to copy the Gateway Key.', 'error');
    }
  }

  function showFormError(elNode, msg) { elNode.textContent = msg; elNode.hidden = false; }

  function confirmModal(opts) {
    document.getElementById('confirm-title').textContent = opts.title;
    document.getElementById('confirm-body').textContent = opts.body;
    const ok = document.getElementById('confirm-ok');
    ok.textContent = opts.okText || 'Confirm';
    ok.className = 'btn ' + (opts.danger === false ? 'btn-primary' : 'btn-danger');
    confirmCallback = opts.onConfirm || null;
    openModal('confirm-modal');
  }

  /* ── rule form ────────────────────────────────────────── */
  function openRuleForm(mode, rule) {
    editingPrefix = mode === 'edit' ? (rule.prefix == null ? '' : rule.prefix) : null;
    document.getElementById('rule-modal-title').textContent = mode === 'edit' ? 'Edit Rule' : 'Add Rule';
    document.getElementById('rule-form-error').hidden = true;

    document.getElementById('f-prefix').value = mode === 'edit' ? (rule.prefix == null ? '' : rule.prefix) : '';
    refreshRouteChoices();
    document.getElementById('f-target').value = mode === 'edit' ? (rule.target == null ? '' : rule.target) : '';
    populateSelect('f-backend', Routing.collectBackendNames(currentRules, classifierConfig, liveBackends), mode === 'edit' ? (rule.backend || 'openrouter') : 'openrouter', 'Backend default (openrouter)', true);
    const proxies = Routing.collectProxyNames(currentRules, classifierConfig, liveProxyServers);
    const proxyServers = mode === 'edit' ? rule.proxyServers : null;
    populateProxyChoices('f-proxy-add', proxies);
    document.getElementById('f-proxy-mode').value = proxyServers == null ? 'inherit' : 'explicit';
    renderProxyQueue('f-proxy-queue', proxyServers || [], proxies);
    updateMappingProxyMode();
    document.getElementById('f-index').value = '';

    const idxHint = document.getElementById('f-index-hint');
    if (mode === 'edit') {
      const i = currentRules.findIndex(
        (r) => (r.prefix == null ? '' : r.prefix).toLowerCase() === editingPrefix.toLowerCase()
      );
      idxHint.textContent = 'Current position: ' + (i + 1) + '. The first matching rule wins. Enter a position or leave it blank to keep the current order. Catch-all rules stay last.';
    } else {
      idxHint.textContent = 'The first matching rule wins. Enter a position or leave it blank to add the rule before any catch-all rules.';
    }

    openModal('rule-modal');
    document.getElementById('f-prefix').focus();
  }

  function setSubmitBusy(busy) {
    const btn = document.getElementById('rule-submit');
    btn.disabled = busy;
    btn.textContent = busy ? 'Saving…' : 'Save';
  }

  function readRuleForm() {
    return {
      prefix: document.getElementById('f-prefix').value.trim(),
      target: document.getElementById('f-target').value.trim(),
      backend: document.getElementById('f-backend').value || null,
      proxyServers: document.getElementById('f-proxy-mode').value === 'inherit'
        ? null
        : readProxyQueue('f-proxy-queue'),
    };
  }

  async function handleRuleSubmit(e) {
    e.preventDefault();
    const errEl = document.getElementById('rule-form-error');
    const f = readRuleForm();
    const rawIdx = document.getElementById('f-index').value.trim();
    const wantIndex = rawIdx === '' ? null : parseInt(rawIdx, 10);

    // Editing an existing rule must use full-list PUT even without an explicit
    // index: PATCH upserts runtime rules at the end and would change its order.
    // Use full-list PUT to place new rules before the catch-all rules.
    const hasCatchAll = currentRules.some(rule => Routing.isCatchAllPrefix(rule.prefix));
    if (editingPrefix !== null || hasCatchAll || Routing.isCatchAllPrefix(f.prefix) ||
        (wantIndex !== null && Number.isFinite(wantIndex))) {
      await saveWithOrder(f, wantIndex, errEl);
      return;
    }

    setSubmitBusy(true);
    try {
      const original = editingPrefix;
      if (original !== null && original.toLowerCase() !== f.prefix.toLowerCase()) {
        // prefix is the primary key; changing it = delete old + add new.
        await Api.remove(original);
        await Api.upsert(f.prefix, f.target, f.backend, f.proxyServers);
        toast('Deleted “' + original + '” and added “' + f.prefix + '”', 'success');
      } else {
        await Api.upsert(f.prefix, f.target, f.backend, f.proxyServers);
        toast(original === null ? 'Added “' + f.prefix + '”' : 'Updated “' + f.prefix + '”', 'success');
      }
      closeModal('rule-modal');
      await loadRules();
      await loadClassifier();
    } catch (err) {
      showFormError(errEl, friendlyError(err));
    } finally {
      setSubmitBusy(false);
    }
  }

  async function saveWithOrder(f, wantIndex, errEl) {
    setSubmitBusy(true);
    try {
      const list = currentRules.map(normalizeRule);
      let originalIndex = -1;

      // Editing: drop the original prefix so we can reposition cleanly.
      if (editingPrefix !== null) {
        originalIndex = list.findIndex((r) => r.prefix.toLowerCase() === editingPrefix.toLowerCase());
        if (originalIndex >= 0) list.splice(originalIndex, 1);
      }

      const entry = { prefix: f.prefix, target: f.target, backend: f.backend || 'openrouter', proxyServers: f.proxyServers };
      let pos;
      if (wantIndex !== null && Number.isFinite(wantIndex) && !Routing.isCatchAllPrefix(f.prefix)) {
        pos = Math.min(Math.max(wantIndex - 1, 0), list.length);
      } else if (originalIndex >= 0) {
        // Keep the original zero-based position after removing the entry.
        pos = Math.min(originalIndex, list.length);
      } else {
        pos = list.length; // append a new rule
      }
      list.splice(pos, 0, entry);

      const ordered = Routing.placeCatchAllRulesLast(list);
      await Api.replaceAll(ordered);

      let msg;
      if (Routing.isCatchAllPrefix(f.prefix)) {
        msg = 'Catch-all saved';
      } else if (wantIndex !== null && Number.isFinite(wantIndex)) {
        msg = 'Saved “' + f.prefix + '” at position ' + (ordered.indexOf(entry) + 1);
      } else {
        msg = (editingPrefix === null ? 'Added ' : 'Updated ') + '“' + f.prefix + '”';
      }
      toast(msg, 'success');
      closeModal('rule-modal');
      await loadRules();
      await loadClassifier();
    } catch (err) {
      showFormError(errEl, friendlyError(err));
    } finally {
      setSubmitBusy(false);
    }
  }

  /* ── delete ───────────────────────────────────────────── */
  function handleDelete(prefix) {
    confirmModal({
      title: 'Delete Rule',
      body: 'Delete rule “' + prefix + '”? If this prefix has a base default, deleting it will fall back to that default.',
      okText: 'Delete',
      onConfirm: async () => {
        try {
          await Api.remove(prefix);
          await loadRules();
          await loadClassifier();
          const stillThere = currentRules.some(
            (r) => (r.prefix == null ? '' : r.prefix).toLowerCase() === prefix.toLowerCase()
          );
          if (stillThere) {
            toast('“' + prefix + '” comes from the default configuration. The runtime override was deleted and the default is now active.', 'warn');
          } else {
            toast('Deleted “' + prefix + '”', 'success');
          }
        } catch (err) {
          toast(friendlyError(err), 'error');
        }
      },
    });
  }

  function handleResetAll() {
    confirmModal({
      title: 'Reset All Runtime Overrides',
      body: 'This clears all runtime overrides (PUT []) and falls back to the base defaults in appsettings.json. This action cannot be undone.',
      okText: 'Reset',
      onConfirm: async () => {
        try {
          await Api.replaceAll([]);
          toast('All runtime overrides reset', 'success');
          await loadRules();
          await loadClassifier();
        } catch (err) {
          toast(friendlyError(err), 'error');
        }
      },
    });
  }

  /* ── gateway management ───────────────────────────────── */
  function resetGwForm() {
    editingGwId = null;
    document.getElementById('g-name').value = '';
    document.getElementById('g-baseUrl').value = '';
    document.getElementById('g-apiKey').value = '';
    document.getElementById('gw-cancel-edit').hidden = true;
    document.getElementById('gw-save').textContent = 'Save Gateway';
    document.getElementById('gw-form-error').hidden = true;
  }

  function openGwFormForEdit(id) {
    const g = state.gateways.find((x) => x.id === id);
    if (!g) return;
    editingGwId = id;
    document.getElementById('g-name').value = g.name;
    document.getElementById('g-baseUrl').value = g.baseUrl;
    document.getElementById('g-apiKey').value = g.apiKey;
    document.getElementById('gw-cancel-edit').hidden = false;
    document.getElementById('gw-save').textContent = 'Save Changes';
    document.getElementById('gw-form-error').hidden = true;
  }

  function handleGwSave() {
    const name = document.getElementById('g-name').value.trim() || 'Unnamed';
    const baseUrl = document.getElementById('g-baseUrl').value.trim();
    const apiKey = document.getElementById('g-apiKey').value.trim();
    const errEl = document.getElementById('gw-form-error');

    if (!baseUrl) { showFormError(errEl, 'BASE URL cannot be empty.'); return; }
    if (!/^https?:\/\//i.test(baseUrl)) {
      showFormError(errEl, 'BASE URL must start with http:// or https://.');
      return;
    }

    if (editingGwId) {
      const g = state.gateways.find((x) => x.id === editingGwId);
      if (g) { g.name = name; g.baseUrl = baseUrl; g.apiKey = apiKey; }
    } else {
      const g = { id: uid(), name: name, baseUrl: baseUrl, apiKey: apiKey };
      state.gateways.push(g);
      if (!state.activeGatewayId) state.activeGatewayId = g.id;
    }

    persist(state);
    resetGwForm();
    renderGatewaySelect();
    renderGwList();
    credentialManager.gatewayChanged();
    loadAll();
    toast('Gateway saved', 'success');
  }

  function handleGwDelete(id) {
    const g = state.gateways.find((x) => x.id === id);
    confirmModal({
      title: 'Delete Gateway',
      body: 'Delete gateway “' + (g ? g.name : '') + '”? This only removes the browser record and does not affect the backend.',
      okText: 'Delete',
      onConfirm: () => {
        state.gateways = state.gateways.filter((x) => x.id !== id);
        if (state.activeGatewayId === id) {
          state.activeGatewayId = state.gateways.length ? state.gateways[0].id : null;
        }
        if (editingGwId === id) resetGwForm();
        persist(state);
        renderGatewaySelect();
        renderGwList();
        credentialManager.gatewayChanged();
        loadAll();
        toast('Gateway deleted', 'info');
      },
    });
  }

  /* ── harden / export ──────────────────────────────────── */
  let hardenModelDiscovery = null;
  let hardenBackendTranslations = null;
  let hardenBackendEndpoints = null;
  let hardenGatewayId = null;

  function buildHardenSnippet(modelDiscovery, backendTranslations, backendEndpoints) {
    const endpointMap = BackendEndpoints.buildBackendEndpointMap(backendEndpoints);
    return JSON.stringify(Routing.buildHardenConfig(currentRules, classifierConfig, modelDiscovery, backendTranslations, endpointMap), null, 2);
  }

  function buildHardenEnvSnippet(modelDiscovery, backendTranslations, backendEndpoints) {
    const endpointMap = BackendEndpoints.buildBackendEndpointMap(backendEndpoints);
    return ['environment:', ...Routing.buildHardenEnvLines(currentRules, classifierConfig, modelDiscovery, backendTranslations, endpointMap)].join('\n');
  }

  function renderHardenBackendEndpoints() {
    const body = document.getElementById('harden-backend-endpoints-body');
    body.replaceChildren();
    Object.keys(hardenBackendEndpoints || {}).forEach((name) => {
      const settings = hardenBackendEndpoints[name];
      const row = document.createElement('tr');
      row.setAttribute('data-harden-endpoint-row', name);
      row.appendChild(el('td', 'cell-mono', name));
      [
        ['baseUrl', 'Legacy BaseUrl'],
        ['openAIBaseUrl', 'OpenAI BaseUrl'],
        ['anthropicBaseUrl', 'Anthropic BaseUrl'],
      ].forEach(([field, label]) => {
        const cell = document.createElement('td');
        const input = document.createElement('input');
        input.type = 'text';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.className = 'backend-endpoint-input';
        input.value = settings[field] || '';
        input.placeholder = 'Not configured';
        input.setAttribute('aria-label', label + ' for ' + name);
        input.setAttribute('data-harden-endpoint-field', field);
        cell.appendChild(input);
        row.appendChild(cell);
      });
      body.appendChild(row);
    });
    document.getElementById('harden-backend-endpoints-empty').hidden = Object.keys(hardenBackendEndpoints || {}).length > 0;
  }

  function renderHarden() {
    const isJson = hardenFormat === 'json';
    const output = document.getElementById('harden-output');
    const error = document.getElementById('harden-error');
    const result = BackendTranslations.renderHardenOutput(hardenFormat, () => {
      if (!hardenBackendTranslations || hardenGatewayId !== state.activeGatewayId) {
        throw new Error('Effective backend translation settings are unavailable for the selected gateway. Reopen Harden Configuration to reload them.');
      }
      return buildHardenSnippet(hardenModelDiscovery, hardenBackendTranslations, hardenBackendEndpoints);
    }, () => {
      if (!hardenBackendTranslations || hardenGatewayId !== state.activeGatewayId) {
        throw new Error('Effective backend translation settings are unavailable for the selected gateway. Reopen Harden Configuration to reload them.');
      }
      return buildHardenEnvSnippet(hardenModelDiscovery, hardenBackendTranslations, hardenBackendEndpoints);
    });
    output.value = result.value;
    error.textContent = result.error || '';
    error.hidden = !result.error;
    document.getElementById('harden-copy').disabled = !!result.error;
    document.getElementById('harden-download').disabled = !!result.error;
    document.getElementById('harden-hint-json').hidden = !isJson;
    document.getElementById('harden-hint-env').hidden = isJson;

    const jsonBtn = document.getElementById('harden-fmt-json');
    const envBtn = document.getElementById('harden-fmt-env');
    jsonBtn.classList.toggle('active', isJson);
    jsonBtn.setAttribute('aria-pressed', String(isJson));
    envBtn.classList.toggle('active', !isJson);
    envBtn.setAttribute('aria-pressed', String(!isJson));

    document.getElementById('harden-download').textContent = isJson ? 'Download .json' : 'Download .yml';
  }

  async function openHardenModal() {
    const gatewayId = state.activeGatewayId;
    if (!activeGateway()) {
      toast('Select a gateway first', 'warn');
      return;
    }

    // Refresh before generating the snippet so a page refresh or a slow API
    // response cannot produce an export with missing configuration.
    await loadClassifier();
    if (gatewayId !== state.activeGatewayId) {
      toast('The selected gateway changed. Reopen Harden Configuration to export its current settings.', 'warn');
      return;
    }
    if (!currentRules.length && !classifierConfig) {
      toast('There is no configuration to harden', 'warn');
      return;
    }

    try {
      const [modelResponse, backendResponse, translationsResponse, healthResponse] = await Promise.all([
        Api.getModelDiscovery(),
        Api.listBackends(),
        Api.getBackendTranslations().catch((err) => {
          if (err && typeof err === 'object') err.backendTranslationEndpoint = true;
          throw err;
        }),
        Api.health(),
      ]);
      if (gatewayId !== state.activeGatewayId) {
        toast('The selected gateway changed. Reopen Harden Configuration to export its current settings.', 'warn');
        return;
      }
      if (!ModelDiscovery.canApplyModelDiscoveryResponse(modelResponse.data)) {
        throw new Error('The gateway returned invalid model discovery settings. Configuration export was canceled.');
      }
      const backendNames = normalizeConfiguredBackendNames(backendResponse.data);
      const backendTranslations = Routing.normalizeBackendTranslationResponse(translationsResponse.data);
      BackendTranslations.validateBackendTranslationNames(backendNames, backendTranslations);
      const backendEndpoints = BackendEndpoints.normalizeBackendEndpointSettings(backendNames, healthResponse.data);

      hardenModelDiscovery = ModelDiscovery.normalizeModelDiscovery(modelResponse.data);
      hardenBackendTranslations = backendTranslations;
      hardenBackendEndpoints = backendEndpoints;
      hardenGatewayId = gatewayId;
      renderHardenBackendEndpoints();
      renderHarden();
      openModal('harden-modal');
    } catch (err) {
      if (gatewayId !== state.activeGatewayId) {
        toast('The selected gateway changed. Reopen Harden Configuration to export its current settings.', 'warn');
        return;
      }
      const message = err && err.backendTranslationEndpoint
        ? backendTranslationError(err)
        : (err && err.name === 'ApiError' ? friendlyError(err) : ((err && err.message) || friendlyError(err)));
      toast(message, 'error');
    }
  }
  function downloadHarden() {
    const isJson = hardenFormat === 'json';
    const output = document.getElementById('harden-output');
    if (document.getElementById('harden-download').disabled || !output.value) return;
    const text = output.value;
    const blob = new Blob([text], { type: isJson ? 'application/json' : 'text/yaml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = isJson ? 'model-mapping-rules.json' : 'model-mapping-rules.env.yml';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copyHarden() {
    const ta = document.getElementById('harden-output');
    if (document.getElementById('harden-copy').disabled || !ta.value) return;
    try {
      await navigator.clipboard.writeText(ta.value);
      toast('Copied to clipboard', 'success');
    } catch (e) {
      ta.select();
      try {
        document.execCommand('copy');
        toast('Copied to clipboard', 'success');
      } catch (e2) {
        toast('Copy failed. Select and copy manually', 'error');
      }
    }
  }

  /* ── model discovery catalog ──────────────────────────── */
  function renderModelDiscoverySummary(value, error) {
    modelDiscoverySummary = error ? null : value;
    const summary = ModelDiscovery.summarizeModelDiscovery(modelDiscoverySummary);
    const status = document.getElementById('model-discovery-summary-status');
    status.textContent = error || summary.status;
    status.className = 'model-discovery-state ' + (error ? 'error' : summary.state);
    document.getElementById('model-discovery-summary-count').textContent = error ? '—' : summary.modelCount;
    document.getElementById('model-discovery-summary-source').textContent = error ? 'Unavailable' : summary.source;
  }

  function setModelDiscoveryStatus(message) {
    const status = document.getElementById('model-discovery-status');
    status.textContent = message || '';
    status.hidden = !message;
  }

  function setModelDiscoveryBusy(busy) {
    modelDiscoveryBusy = busy;
    const canEdit = ModelDiscovery.canEditModelDiscovery(modelDiscoveryDraft, busy);
    document.getElementById('model-discovery-save').disabled = !canEdit;
    document.getElementById('model-discovery-restore').disabled = !canEdit;
    document.getElementById('model-discovery-add').disabled = !canEdit;
    document.getElementById('model-discovery-enabled').disabled = !canEdit;
    document.querySelectorAll('#model-discovery-list input, #model-discovery-list button').forEach((control) => {
      control.disabled = !canEdit;
    });
  }

  function renderModelDiscovery() {
    const list = document.getElementById('model-discovery-list');
    list.replaceChildren();
    document.getElementById('model-discovery-enabled').checked = !!(modelDiscoveryDraft && modelDiscoveryDraft.enabled);
    const models = modelDiscoveryDraft ? modelDiscoveryDraft.models : [];
    if (modelDiscoveryDraft && models.length === 0) list.appendChild(el('div', 'model-discovery-empty', 'No model entries. Add a model or save an empty catalog.'));
    else if (!modelDiscoveryDraft) list.appendChild(el('div', 'model-discovery-empty', 'Catalog is unavailable until settings load successfully.'));

    models.forEach((model, index) => {
      const entry = el('section', 'model-entry');
      entry.setAttribute('data-model-index', String(index));
      const heading = el('div', 'model-entry-head');
      heading.appendChild(el('strong', '', 'Model ' + (index + 1)));
      const remove = el('button', 'link-btn danger', 'Remove');
      remove.type = 'button';
      remove.setAttribute('data-model-remove', String(index));
      heading.appendChild(remove);
      entry.appendChild(heading);

      const fields = el('div', 'model-entry-fields');
      const definitions = [
        ['id', 'ID', 'text', model.id, 'Required model identifier'],
        ['displayName', 'DISPLAY NAME', 'text', model.displayName || '', 'Optional public display name'],
        ['ownedBy', 'OWNED BY', 'text', model.ownedBy || '', 'Optional provider or organization'],
        ['createdAt', 'CREATED AT', 'datetime-local', ModelDiscovery.toLocalDateTimeInput(model.createdAt), 'Local time · blank uses current time on save'],
      ];
      definitions.forEach(([name, label, type, value, hint]) => {
        const field = el('label', 'model-entry-field');
        field.appendChild(el('span', 'field-label', label + (name === 'id' ? ' *' : '')));
        const input = document.createElement('input');
        input.type = type;
        input.name = name;
        input.value = value;
        input.autocomplete = 'off';
        if (name === 'id') input.required = true;
        field.appendChild(input);
        field.appendChild(el('span', 'field-hint', hint));
        fields.appendChild(field);
      });
      entry.appendChild(fields);
      list.appendChild(entry);
    });
    setModelDiscoveryBusy(modelDiscoveryBusy);
  }

  function readModelDiscoveryDraft() {
    const models = Array.from(document.querySelectorAll('#model-discovery-list [data-model-index]')).map((entry) => {
      const value = (name) => entry.querySelector(`[name="${name}"]`).value;
      return {
        id: value('id'),
        displayName: value('displayName'),
        ownedBy: value('ownedBy'),
        createdAt: value('createdAt'),
      };
    });
    return { enabled: document.getElementById('model-discovery-enabled').checked, models };
  }

  function showModelDiscoveryError(message) {
    const error = document.getElementById('model-discovery-error');
    error.textContent = message || '';
    error.hidden = !message;
  }

  async function loadModelDiscovery() {
    modelDiscoveryGatewayId = state.activeGatewayId;
    modelDiscoveryDraft = null;
    showModelDiscoveryError('');
    setModelDiscoveryStatus('Loading model discovery settings…');
    setModelDiscoveryBusy(true);
    renderModelDiscovery();
    openModal('model-discovery-modal');
    try {
      const { data } = await Api.getModelDiscovery();
      if (modelDiscoveryGatewayId !== state.activeGatewayId) throw new Error('The selected gateway changed. Close and reopen this dialog to load its catalog.');
      if (!ModelDiscovery.canApplyModelDiscoveryResponse(data)) throw new Error('The gateway returned an invalid model discovery response.');
      modelDiscoveryDraft = ModelDiscovery.normalizeModelDiscovery(data);
      renderModelDiscoverySummary(modelDiscoveryDraft);
      setModelDiscoveryStatus('Loaded effective catalog for ' + ((activeGateway() && activeGateway().name) || 'selected gateway') + '.');
      renderModelDiscovery();
    } catch (err) {
      modelDiscoveryDraft = null;
      renderModelDiscoverySummary(null, friendlyError(err));
      showModelDiscoveryError(err.name === 'ApiError' ? friendlyError(err) : err.message);
      setModelDiscoveryStatus('Unable to load catalog.');
      renderModelDiscovery();
      document.getElementById('model-discovery-save').disabled = true;
      document.getElementById('model-discovery-add').disabled = true;
      document.getElementById('model-discovery-enabled').disabled = true;
    } finally {
      setModelDiscoveryBusy(false);
      if (document.getElementById('model-discovery-error').hidden) renderModelDiscovery();
      else {
        document.getElementById('model-discovery-save').disabled = true;
        document.getElementById('model-discovery-add').disabled = true;
        document.getElementById('model-discovery-enabled').disabled = true;
      }
    }
  }

  async function handleModelDiscoverySave() {
    if (!ModelDiscovery.canEditModelDiscovery(modelDiscoveryDraft, modelDiscoveryBusy)) return;
    if (modelDiscoveryGatewayId !== state.activeGatewayId) {
      showModelDiscoveryError('The selected gateway changed. Close and reopen this dialog before saving.');
      return;
    }
    const draft = readModelDiscoveryDraft();
    const validationError = ModelDiscovery.validateModelDiscoveryDraft(draft.models);
    if (validationError) {
      showModelDiscoveryError(validationError);
      return;
    }
    modelDiscoveryDraft = draft;
    showModelDiscoveryError('');
    setModelDiscoveryStatus('Saving model discovery settings…');
    setModelDiscoveryBusy(true);
    try {
      const payload = ModelDiscovery.buildModelDiscoveryPut(draft);
      const { data } = await Api.setModelDiscovery(payload);
      if (!ModelDiscovery.canApplyModelDiscoveryResponse(data)) throw new Error('The gateway saved settings but returned an invalid model discovery response.');
      modelDiscoveryDraft = ModelDiscovery.normalizeModelDiscovery(data);
      renderModelDiscoverySummary(modelDiscoveryDraft);
      closeModal('model-discovery-modal');
      toast('Model discovery catalog saved', 'success');
    } catch (err) {
      showModelDiscoveryError(friendlyError(err));
      setModelDiscoveryStatus('Save failed.');
    } finally {
      setModelDiscoveryBusy(false);
    }
  }

  async function handleModelDiscoveryRestore() {
    if (!ModelDiscovery.canEditModelDiscovery(modelDiscoveryDraft, modelDiscoveryBusy)) return;
    if (modelDiscoveryGatewayId !== state.activeGatewayId) {
      showModelDiscoveryError('The selected gateway changed. Close and reopen this dialog before restoring.');
      return;
    }
    confirmModal({
      title: 'Restore Base Model Catalog',
      body: 'This discards the runtime model-discovery override for the selected gateway and restores its configured baseline. It does not delete baseline models.',
      okText: 'Restore Base',
      onConfirm: async () => {
        if (!ModelDiscovery.canEditModelDiscovery(modelDiscoveryDraft, modelDiscoveryBusy) || modelDiscoveryGatewayId !== state.activeGatewayId) {
          showModelDiscoveryError('The selected gateway changed. Close and reopen this dialog before restoring.');
          return;
        }
        showModelDiscoveryError('');
        setModelDiscoveryStatus('Restoring base configuration…');
        setModelDiscoveryBusy(true);
        try {
          await Api.resetModelDiscovery();
          const { data } = await Api.getModelDiscovery();
          if (!ModelDiscovery.canApplyModelDiscoveryResponse(data)) throw new Error('The gateway restored settings but returned an invalid model discovery response.');
          modelDiscoveryDraft = ModelDiscovery.normalizeModelDiscovery(data);
          renderModelDiscoverySummary(modelDiscoveryDraft);
          renderModelDiscovery();
          setModelDiscoveryStatus('Base configuration restored. Showing the effective catalog.');
          toast('Base model catalog restored', 'success');
        } catch (err) {
          modelDiscoveryDraft = null;
          renderModelDiscovery();
          showModelDiscoveryError(friendlyError(err));
          setModelDiscoveryStatus('Restore failed or could not be reloaded.');
        } finally {
          setModelDiscoveryBusy(false);
        }
      },
    });
  }

  /* ── event wiring ─────────────────────────────────────── */
  function init() {
    renderGatewaySelect();
    renderGwList();

    document.getElementById('gateway-select').addEventListener('change', (e) => {
      state.activeGatewayId = e.target.value || null;
      persist(state);
      credentialManager.gatewayChanged();
      renderGwList();
      loadAll();
      if (!document.getElementById('credentials-modal').hidden) setCredentialTab(credentialTab);
      if (!document.getElementById('model-discovery-modal').hidden) {
        modelDiscoveryDraft = null;
        showModelDiscoveryError('The selected gateway changed. Close and reopen this dialog to load its catalog.');
        setModelDiscoveryStatus('Catalog not loaded for the newly selected gateway.');
        setModelDiscoveryBusy(true);
      }
    });

    const translationBody = document.getElementById('backend-translations-body');
    translationBody.addEventListener('change', (event) => {
      if (!event.target.matches('[data-translation-field]')) return;
      const row = event.target.closest('[data-translation-row]');
      if (row) backendTranslationManager.updateDraft(row.getAttribute('data-translation-row'), readBackendTranslationDraft(row));
    });
    translationBody.addEventListener('click', async (event) => {
      const save = event.target.closest('[data-backend-save]');
      if (save) {
        const row = save.closest('[data-translation-row]');
        const name = save.getAttribute('data-backend-save');
        if (!row) return;
        const settings = readBackendTranslationDraft(row);
        backendTranslationManager.updateDraft(name, settings);
        if (await backendTranslationManager.save(name, settings)) toast('Backend translation settings saved', 'success');
        return;
      }

      const reset = event.target.closest('[data-backend-reset]');
      if (!reset) return;
      const name = reset.getAttribute('data-backend-reset');
      confirmModal({
        title: 'Reset Backend Translation',
        body: 'Discard the runtime translation override for “' + name + '” and reload its effective base settings?',
        okText: 'Reset to Base',
        danger: false,
        onConfirm: async () => {
          if (await backendTranslationManager.reset(name)) toast('Backend translation reset to base settings', 'success');
        },
      });
    });

    document.getElementById('model-discovery-btn').addEventListener('click', loadModelDiscovery);
    document.getElementById('model-discovery-add').addEventListener('click', () => {
      if (!modelDiscoveryDraft || modelDiscoveryBusy) return;
      modelDiscoveryDraft = readModelDiscoveryDraft();
      modelDiscoveryDraft.models.push({ id: '', displayName: '', ownedBy: '', createdAt: '' });
      showModelDiscoveryError('');
      renderModelDiscovery();
      const lastId = document.querySelector('#model-discovery-list [data-model-index]:last-child [name="id"]');
      if (lastId) lastId.focus();
    });
    document.getElementById('model-discovery-list').addEventListener('click', (event) => {
      const remove = event.target.closest('[data-model-remove]');
      if (!remove || !modelDiscoveryDraft || modelDiscoveryBusy) return;
      modelDiscoveryDraft = readModelDiscoveryDraft();
      modelDiscoveryDraft.models.splice(Number(remove.getAttribute('data-model-remove')), 1);
      renderModelDiscovery();
    });
    document.getElementById('model-discovery-list').addEventListener('input', () => {
      if (modelDiscoveryDraft && !modelDiscoveryBusy) {
        modelDiscoveryDraft = readModelDiscoveryDraft();
        showModelDiscoveryError('');
      }
    });
    document.getElementById('model-discovery-enabled').addEventListener('change', () => {
      if (modelDiscoveryDraft && !modelDiscoveryBusy) modelDiscoveryDraft.enabled = document.getElementById('model-discovery-enabled').checked;
    });
    document.getElementById('model-discovery-save').addEventListener('click', handleModelDiscoverySave);
    document.getElementById('model-discovery-restore').addEventListener('click', handleModelDiscoveryRestore);

    document.getElementById('manage-gateways-btn').addEventListener('click', () => {
      resetGwForm();
      renderGwList();
      openModal('gateway-modal');
    });
    document.getElementById('credentials-btn').addEventListener('click', openCredentials);
    document.getElementById('credentials-tab-keys').addEventListener('click', () => setCredentialTab('keys'));
    document.getElementById('credentials-tab-providers').addEventListener('click', () => setCredentialTab('providers'));
    document.getElementById('credentials-tabs').addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = credentialTab === 'keys' ? 'providers' : 'keys';
      document.getElementById(next === 'keys' ? 'credentials-tab-keys' : 'credentials-tab-providers').focus();
      setCredentialTab(next);
    });
    document.getElementById('gateway-key-form').addEventListener('submit', handleGatewayKeyIssue);
    document.getElementById('gateway-key-form').addEventListener('input', () => {
      document.getElementById('gateway-key-form-error').hidden = true;
    });
    document.getElementById('gateway-keys-refresh').addEventListener('click', () => credentialManager.loadKeys(credentialManager.getState().offset));
    document.getElementById('gateway-keys-prev').addEventListener('click', () => {
      const current = credentialManager.getState();
      credentialManager.loadKeys(Math.max(0, current.offset - current.limit));
    });
    document.getElementById('gateway-keys-next').addEventListener('click', () => {
      const current = credentialManager.getState();
      credentialManager.loadKeys(current.offset + current.limit);
    });
    document.getElementById('gateway-keys-body').addEventListener('click', (event) => {
      const revoke = event.target.closest('[data-credential-revoke]');
      if (!revoke) return;
      const id = revoke.getAttribute('data-credential-revoke');
      const key = credentialManager.getState().keys.find((item) => item.id === id);
      confirmModal({
        title: 'Revoke Gateway Key',
        body: 'Revoke “' + (key ? key.name : 'this key') + '”? New requests using this key will be rejected.',
        okText: 'Revoke key',
        onConfirm: async () => {
          if (await credentialManager.revokeGatewayKey(id)) toast('Gateway Key revoked', 'success');
        },
      });
    });
    document.getElementById('issued-key-copy').addEventListener('click', copyIssuedGatewayKey);
    document.getElementById('provider-credentials-refresh').addEventListener('click', () => credentialManager.loadProviders());
    document.getElementById('provider-credentials-body').addEventListener('input', (event) => {
      const input = event.target.closest('[data-provider-key]');
      if (!input) return;
      const row = input.closest('[data-provider-row]');
      const save = row && row.querySelector('[data-provider-save]');
      if (save) save.disabled = !input.value.trim() || !!credentialManager.getState().providerBusy;
    });
    document.getElementById('provider-credentials-body').addEventListener('click', async (event) => {
      const save = event.target.closest('[data-provider-save]');
      if (save) {
        const row = save.closest('[data-provider-row]');
        const input = row && row.querySelector('[data-provider-key]');
        const name = save.getAttribute('data-provider-save');
        if (!input || !input.value.trim()) return;
        if (await credentialManager.saveProviderCredential(name, input.value.trim())) toast('Provider key updated for this gateway session', 'success');
        return;
      }
      const reset = event.target.closest('[data-provider-reset]');
      if (!reset) return;
      const name = reset.getAttribute('data-provider-reset');
      confirmModal({
        title: 'Restore Configured Provider Key',
        body: 'Clear the runtime override for “' + name + '” and use the configured provider key again?',
        okText: 'Restore configured',
        danger: false,
        onConfirm: async () => {
          if (await credentialManager.resetProviderCredential(name)) toast('Configured provider key restored', 'success');
        },
      });
    });
    document.getElementById('gw-save').addEventListener('click', handleGwSave);
    document.getElementById('gw-cancel-edit').addEventListener('click', resetGwForm);

    document.getElementById('f-proxy-mode').addEventListener('change', updateMappingProxyMode);
    addProxyChoice('f-proxy-add', 'f-proxy-queue');
    addProxyChoice('f-classifier-proxy-add', 'f-classifier-proxy-queue');
    document.getElementById('add-btn').addEventListener('click', () => openRuleForm('add', null));
    document.getElementById('rule-form').addEventListener('submit', handleRuleSubmit);
    document.getElementById('classifier-edit-btn').addEventListener('click', openClassifierForm);
    document.getElementById('classifier-form').addEventListener('submit', handleClassifierSubmit);
    document.getElementById('classifier-reset-btn').addEventListener('click', handleClassifierReset);

    document.getElementById('refresh-btn').addEventListener('click', loadAll);
    document.getElementById('health').addEventListener('click', () => {
      openModal('proxy-modal');
      loadProxyHealth();
    });
    document.getElementById('proxy-refresh-btn').addEventListener('click', loadProxyHealth);
    document.getElementById('reset-btn').addEventListener('click', handleResetAll);
    document.getElementById('harden-btn').addEventListener('click', openHardenModal);
    document.getElementById('harden-copy').addEventListener('click', copyHarden);
    document.getElementById('harden-download').addEventListener('click', downloadHarden);
    document.getElementById('harden-fmt-json').addEventListener('click', () => {
      hardenFormat = 'json';
      renderHarden();
    });
    document.getElementById('harden-fmt-env').addEventListener('click', () => {
      hardenFormat = 'env';
      renderHarden();
    });
    document.getElementById('harden-backend-endpoints-body').addEventListener('input', (event) => {
      const input = event.target.closest('[data-harden-endpoint-field]');
      if (!input || !hardenBackendEndpoints || hardenGatewayId !== state.activeGatewayId) return;
      const row = input.closest('[data-harden-endpoint-row]');
      if (!row) return;
      const name = row.getAttribute('data-harden-endpoint-row');
      const field = input.getAttribute('data-harden-endpoint-field');
      const value = input.value;
      const update = { ...hardenBackendEndpoints[name], [field]: value };
      Object.defineProperty(hardenBackendEndpoints, name, {
        value: update, enumerable: true, configurable: true, writable: true,
      });
      renderHarden();
    });

    document.getElementById('confirm-ok').addEventListener('click', () => {
      closeModal('confirm-modal');
      const cb = confirmCallback;
      confirmCallback = null;
      if (cb) cb();
    });

    // delegated clicks: close buttons, row actions, gateway actions
    document.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-close]');
      if (closeBtn) { closeModal(closeBtn.getAttribute('data-close')); return; }

      const upBtn = e.target.closest('[data-move-up]');
      if (upBtn) { reorderRule(+upBtn.getAttribute('data-move-up'), -1); return; }

      const downBtn = e.target.closest('[data-move-down]');
      if (downBtn) { reorderRule(+downBtn.getAttribute('data-move-down'), 1); return; }

      const editBtn = e.target.closest('[data-edit]');
      if (editBtn) {
        const r = currentRules[+editBtn.getAttribute('data-edit')];
        if (r) openRuleForm('edit', r);
        return;
      }

      const delBtn = e.target.closest('[data-delete]');
      if (delBtn) {
        const r = currentRules[+delBtn.getAttribute('data-delete')];
        if (r) handleDelete(r.prefix == null ? '' : r.prefix);
        return;
      }

      const activateBtn = e.target.closest('[data-gw-activate]');
      if (activateBtn) {
        state.activeGatewayId = activateBtn.getAttribute('data-gw-activate');
        persist(state);
        renderGatewaySelect();
        renderGwList();
        credentialManager.gatewayChanged();
        loadAll();
        if (!document.getElementById('credentials-modal').hidden) setCredentialTab(credentialTab);
        if (!document.getElementById('model-discovery-modal').hidden) {
          modelDiscoveryDraft = null;
          modelDiscoveryGatewayId = state.activeGatewayId;
          showModelDiscoveryError('The selected gateway changed. Close and reopen this dialog to load its catalog.');
          setModelDiscoveryStatus('Catalog not loaded for the newly selected gateway.');
          setModelDiscoveryBusy(true);
        }
        return;
      }

      const gwEditBtn = e.target.closest('[data-gw-edit]');
      if (gwEditBtn) { openGwFormForEdit(gwEditBtn.getAttribute('data-gw-edit')); return; }

      const gwDelBtn = e.target.closest('[data-gw-delete]');
      if (gwDelBtn) { handleGwDelete(gwDelBtn.getAttribute('data-gw-delete')); return; }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        ['rule-modal', 'gateway-modal', 'confirm-modal', 'proxy-modal', 'model-discovery-modal', 'credentials-modal'].forEach(closeModal);
      }
    });

    loadAll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
