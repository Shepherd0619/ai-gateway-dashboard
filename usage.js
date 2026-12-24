import { createUsageLoader, GATEWAY_STORAGE_KEY, readActiveGateway, resolveUsageRange } from './usage-api.js?v=20261224.10';

const byId = id => document.getElementById(id);
const period = byId('period-filter');
const provider = byId('provider-filter');
const startDateTime = byId('start-datetime');
const endDateTime = byId('end-datetime');
const rangeError = byId('custom-range-error');
const chartFrame = byId('usage-chart');
const chart = byId('usage-chart-plot');
const chartTooltip = byId('usage-chart-tooltip');
const tableHead = byId('usage-table-head');
const tableBody = byId('usage-table-body');
const status = byId('usage-status');
const statusText = byId('usage-status-text');
const retry = byId('usage-retry');
const pagination = byId('usage-pagination');
const previous = byId('usage-prev');
const next = byId('usage-next');
const tabs = [...document.querySelectorAll('.usage-tab')];
const number = new Intl.NumberFormat('en-US');
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const shortDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'UTC' });
const svgNamespace = 'http://www.w3.org/2000/svg';
const tokenLabel = value => value == null ? 'Not reported' : number.format(value);
let gateway;
let dimension = 'alias';
let page = 1;
let range = resolveUsageRange({ period: period.value });
const loader = createUsageLoader({ onState: renderState });

function element(name, text, className) {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function renderMetrics(summary) {
  for (const [id, value] of [
    ['metric-total', summary?.totalTokens], ['metric-input', summary?.inputTokens],
    ['metric-output', summary?.outputTokens], ['metric-requests', summary?.requests],
  ]) {
    const metric = byId(id);
    const known = value != null;
    metric.textContent = known ? compact.format(value) : '—';
    metric.title = known ? number.format(value) : '';
  }
  byId('metric-total-detail').textContent = summary ? 'Total of reported input and output' : '—';
  byId('metric-coverage').textContent = summary
    ? `Tokens reported for ${number.format(summary.tokenReportedRequests)} of ${number.format(summary.requests)} requests`
    : '—';
}

function renderProviders(options) {
  const selected = provider.value;
  provider.replaceChildren(new Option('All providers', ''),
    ...options.map(name => new Option(name, name)));
  if (selected) {
    if (!options.includes(selected)) provider.add(new Option(selected, selected));
    provider.value = selected;
  }
  provider.disabled = !options.length && !selected;
}

const dimensions = {
  alias: ['Client alias', 'Mapped upstream model'],
  key: ['API key'],
  provider: ['Provider'],
  model: ['Upstream model', 'Provider'],
};
const metrics = ['Requests', 'Input tokens', 'Output tokens', 'Total tokens'];

function renderTable(report, message) {
  const labels = dimensions[dimension];
  const header = element('tr');
  for (const label of labels) header.append(element('th', label));
  for (const label of metrics) header.append(element('th', label, 'text-end'));
  header.childNodes.forEach(cell => { cell.scope = 'col'; });
  tableHead.replaceChildren(header);
  byId('table-count').textContent = dimension === 'alias' ? 'Ranked by requests' : 'Ranked by total tokens';

  const rows = report?.rows ?? [];
  if (!rows.length) {
    const row = element('tr');
    const cell = element('td', message || 'No groups on this page.', 'usage-empty');
    cell.colSpan = labels.length + metrics.length;
    row.append(cell);
    tableBody.replaceChildren(row);
    return;
  }

  tableBody.replaceChildren(...rows.map(row => {
    const tr = element('tr');
    const identity = element('td', undefined, 'usage-identity');
    if (dimension === 'key') {
      const name = element('span', row.label, 'usage-key-name');
      name.title = typeof row.id === 'string' && row.id && row.id !== 'byok'
        ? `${row.label} (${row.id})`
        : row.label;
      identity.append(name);
    } else {
      identity.textContent = row.label;
    }
    tr.append(identity);
    if (dimension === 'alias') {
      const targets = element('td');
      for (const target of row.targets) {
        const item = element('span', target.model ?? 'Unknown upstream model', 'usage-target');
        item.append(element('span', target.provider, 'usage-secondary'));
        targets.append(item);
      }
      tr.append(targets);
    }
    if (dimension === 'model') tr.append(element('td', row.provider));
    for (const value of [row.requests, row.inputTokens, row.outputTokens, row.totalTokens]) {
      tr.append(element('td', tokenLabel(value), value == null ? 'usage-unreported' : 'usage-number'));
    }
    return tr;
  }));
}

function svgElement(tag, attributes, label) {
  const node = document.createElementNS(svgNamespace, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (label !== undefined) node.textContent = label;
  return node;
}

function renderChart(trend, message) {
  chartTooltip.hidden = true;
  if (!trend?.some(day => day.totalTokens !== null)) {
    chart.replaceChildren(element('p', message || 'No token counts were reported in this range.', 'usage-chart-message'));
    return;
  }

  const width = 900, height = 238, left = 65, right = 18, top = 12, bottom = 34;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  const svg = svgElement('svg', { viewBox: `0 0 ${width} ${height}`, role: 'group', 'aria-label': 'Daily token usage in UTC' });
  const max = Math.max(1, ...trend.map(day => Number(day.totalTokens ?? 0)));
  for (let i = 0; i <= 4; i++) {
    const y = top + plotHeight * i / 4;
    svg.append(svgElement('line', { class: 'chart-grid', x1: left, y1: y, x2: width - right, y2: y }),
      svgElement('text', { class: 'chart-axis-label', x: left - 9, y: y + 4, 'text-anchor': 'end' },
        i === 4 ? '0' : compact.format(max * (1 - i / 4))));
  }

  const step = plotWidth / trend.length;
  const barWidth = Math.min(48, step * .58);
  const labels = new Set();
  const tickCount = Math.min(6, trend.length);
  for (let i = 0; i < tickCount; i++)
    labels.add(tickCount === 1 ? 0 : Math.round((trend.length - 1) * i / (tickCount - 1)));
  trend.forEach((day, i) => {
    const x = left + step * i + (step - barWidth) / 2;
    if (day.totalTokens !== null) {
      const value = Number(day.totalTokens);
      const barHeight = Math.max(2, value / max * plotHeight);
      const description = `${fullDate.format(new Date(day.date))} · ${number.format(day.totalTokens)} tokens`;
      const rect = svgElement('rect', {
        class: 'chart-bar', 'aria-label': description, 'data-description': description,
        tabindex: 0, role: 'img', x, y: top + plotHeight - barHeight, width: barWidth, height: barHeight, rx: 3,
      });
      svg.append(rect);
    }
    if (labels.has(i)) svg.append(svgElement('text',
      { class: 'chart-axis-label', x: x + barWidth / 2, y: height - 10, 'text-anchor': 'middle' },
      shortDate.format(new Date(day.date))));
  });
  chart.replaceChildren(svg);
}

function showChartTooltip(bar, clientX, clientY) {
  const bounds = chartFrame.getBoundingClientRect();
  chartTooltip.textContent = bar.dataset.description;
  chartTooltip.hidden = false;
  const left = Math.max(6, Math.min(bounds.width - chartTooltip.offsetWidth - 6, clientX - bounds.left + 12));
  const top = Math.max(4, clientY - bounds.top - chartTooltip.offsetHeight - 10);
  chartTooltip.style.left = `${left}px`;
  chartTooltip.style.top = `${top}px`;
}

chartFrame.addEventListener('pointermove', event => {
  const bar = event.target.closest?.('.chart-bar');
  if (bar) showChartTooltip(bar, event.clientX, event.clientY);
  else chartTooltip.hidden = true;
});
chartFrame.addEventListener('pointerleave', () => { chartTooltip.hidden = true; });
chartFrame.addEventListener('focusin', event => {
  const bar = event.target.closest?.('.chart-bar');
  if (bar) {
    const bounds = bar.getBoundingClientRect();
    showChartTooltip(bar, bounds.left + bounds.width / 2, bounds.top);
  }
});
chartFrame.addEventListener('focusout', event => {
  if (!event.relatedTarget?.closest?.('.chart-bar')) chartTooltip.hidden = true;
});

function renderPagination(report) {
  const pages = report ? Math.ceil(report.totalGroups / report.pageSize) : 0;
  pagination.hidden = !report || (pages <= 1 && report.page === 1);
  previous.disabled = !report || report.page <= 1;
  next.disabled = !report || report.page >= pages;
  byId('usage-page-info').textContent = report && !pagination.hidden
    ? `Page ${number.format(report.page)} · ${number.format(report.totalGroups)} groups` : '';
}

function renderState({ kind, report, error }) {
  status.hidden = kind === 'ready';
  status.dataset.kind = kind;
  const message = {
    loading: 'Loading usage…',
    empty: 'No requests in this range.',
    error: error?.message || 'Could not load usage.',
  }[kind] ?? '';
  statusText.textContent = message;
  retry.hidden = kind !== 'error' || !['network', 'http', 'invalid_response'].includes(error?.code);
  if (report) renderProviders(report.providers);
  renderMetrics(report?.summary);
  renderTable(report, kind === 'error' ? 'Usage unavailable.' : message);
  renderChart(report?.trend, kind === 'error' ? 'Usage unavailable.' : message);
  renderPagination(report);
}

function load() {
  const { from, to } = range;
  byId('chart-subtitle').textContent = 'DAILY TOTAL · UTC';
  byId('chart-subtitle').title = `${from} to ${to} (exclusive)`;
  return loader.load(gateway, { from, to, provider: provider.value, groupBy: dimension, page });
}

function sameGateway(a, b) {
  return a?.id === b?.id && a?.name === b?.name && a?.baseUrl === b?.baseUrl && a?.apiKey === b?.apiKey;
}

function syncGateway(refresh = false) {
  const current = readActiveGateway();
  if (sameGateway(current, gateway) && !refresh) return;
  if (!sameGateway(current, gateway)) {
    provider.value = '';
    renderProviders([]);
  }
  gateway = current;
  byId('usage-gateway').textContent = gateway ? `Gateway: ${gateway.name}` : 'Select a gateway';
  page = 1;
  if (period.value !== 'custom') range = resolveUsageRange({ period: period.value });
  load();
}

function selectTab(tab) {
  if (tab.dataset.dimension === dimension) return;
  dimension = tab.dataset.dimension;
  for (const button of tabs) {
    const active = button === tab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  }
  byId('usage-rows').setAttribute('aria-labelledby', tab.id);
  page = 1;
  load();
}
tabs.forEach((tab, index) => {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    const target = {
      ArrowLeft: tabs[(index - 1 + tabs.length) % tabs.length],
      ArrowRight: tabs[(index + 1) % tabs.length],
      Home: tabs[0],
      End: tabs.at(-1),
    }[event.key];
    if (!target) return;
    event.preventDefault();
    target.focus();
    selectTab(target);
  });
});

function localInput(date) {
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

period.addEventListener('change', () => {
  const custom = period.value === 'custom';
  byId('custom-range').hidden = !custom;
  rangeError.hidden = true;
  if (custom) {
    if (!startDateTime.value) startDateTime.value = localInput(new Date(range.from));
    if (!endDateTime.value) endDateTime.value = localInput(new Date(range.to));
    return;
  }
  range = resolveUsageRange({ period: period.value });
  page = 1;
  load();
});
byId('apply-custom-range').addEventListener('click', () => {
  try {
    range = resolveUsageRange({ period: 'custom', start: startDateTime.value, end: endDateTime.value });
  } catch (error) {
    rangeError.textContent = error.message;
    rangeError.hidden = false;
    return;
  }
  rangeError.hidden = true;
  page = 1;
  load();
});
provider.addEventListener('change', () => { page = 1; load(); });
previous.addEventListener('click', () => { page--; load(); });
next.addEventListener('click', () => { page++; load(); });
retry.addEventListener('click', load);
window.addEventListener('storage', event => {
  if (event.key === GATEWAY_STORAGE_KEY || event.key === null) syncGateway();
});
window.addEventListener('pagehide', () => loader.cancel());
window.addEventListener('pageshow', event => { if (event.persisted) syncGateway(true); });
syncGateway(true);
