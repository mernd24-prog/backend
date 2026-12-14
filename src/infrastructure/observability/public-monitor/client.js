let evidence;
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function table(target, headers, rows) {
  const container = document.getElementById(target);
  if (!rows.length) {
    container.replaceChildren(element('div', 'No completed API requests yet. Use the customer/admin app, then wait for the next refresh. This monitor does not generate load.', 'empty'));
    return;
  }
  const result = element('table');
  const head = element('thead'); const heading = element('tr');
  headers.forEach(value => heading.append(element('th', value)));
  head.append(heading); result.append(head);
  const body = element('tbody');
  rows.forEach(row => {
    const tr = element('tr');
    row.forEach(value => {
      const td = element('td');
      if (value === 'up' || value === 'unavailable') td.append(element('span', value === 'up' ? 'Healthy' : 'Unavailable', `badge ${value === 'up' ? 'up' : 'down'}`));
      else td.textContent = String(value);
      tr.append(td);
    });
    body.append(tr);
  });
  result.append(body); container.replaceChildren(result);
}
function attachTooltip(host, content) {
  host.classList.add('tooltip-host');
  host.tabIndex = 0;
  const tooltip = element('div', undefined, 'chart-tooltip');
  tooltip.setAttribute('role', 'tooltip'); tooltip.hidden = true;
  host.append(tooltip);
  const show = event => {
    const rect = host.getBoundingClientRect();
    const ratio = event?.clientX == null ? 1 : Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    tooltip.replaceChildren(...content(ratio)); tooltip.hidden = false;
  };
  host.addEventListener('pointermove', show);
  host.addEventListener('pointerdown', show);
  host.addEventListener('focus', () => show());
  host.addEventListener('pointerleave', () => { tooltip.hidden = true; });
  host.addEventListener('blur', () => { tooltip.hidden = true; });
  host.addEventListener('keydown', event => { if (event.key === 'Escape') tooltip.hidden = true; });
}
function trendChart(target, series, labels) {
  const container = document.getElementById(target);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 340 160'); svg.setAttribute('width', '100%');
  svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', series.map(s => s.name).join(', ') + ' sampled trend');
  const values = series.flatMap(s => s.values).filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!values.length) { container.replaceChildren(element('p', 'No measurements yet.', 'note')); return; }
  const max = Math.max(1, ...values);
  for (const fraction of [0, .5, 1]) {
    const y = 140 - fraction * 125;
    const line = document.createElementNS(ns, 'line');
    for (const [key, value] of Object.entries({x1: 12, x2: 328, y1: y, y2: y, stroke: '#2a3951', 'stroke-dasharray': '3 4'})) line.setAttribute(key, value);
    const text = document.createElementNS(ns, 'text'); text.setAttribute('x', '14'); text.setAttribute('y', String(Math.max(11, y - 4))); text.setAttribute('fill', '#94a8c3'); text.setAttribute('font-size', '9'); text.textContent = String(Math.round(max * fraction)); svg.append(line, text);
  }
  for (const item of series) {
    let previous = null;
    item.values.forEach((value, index) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) { previous = null; return; }
      const x = 12 + index * 316 / Math.max(1, labels.length - 1), y = 140 - value / max * 125;
      if (previous) {
        const line = document.createElementNS(ns, 'line');
        for (const [key, v] of Object.entries({ x1: previous.x, y1: previous.y, x2: x, y2: y, stroke: item.color, 'stroke-width': 2 })) line.setAttribute(key, String(v));
        svg.append(line);
      }
      const dot = document.createElementNS(ns, 'circle');
      dot.setAttribute('cx', x); dot.setAttribute('cy', y); dot.setAttribute('r', '3'); dot.setAttribute('fill', item.color);
      const title = document.createElementNS(ns, 'title'); title.textContent = `${labels[index]} · ${item.name}: ${value}`; dot.append(title); svg.append(dot);
      previous = { x, y };
    });
  }
  const plot = element('div', undefined, 'plot-area'); plot.append(svg);
  const unit = target === 'queue-chart' ? 'jobs' : 'ms';
  attachTooltip(plot, ratio => {
    const index = Math.max(0, Math.min(labels.length - 1, Math.round(((ratio * 340 - 12) / 316) * Math.max(0, labels.length - 1))));
    return [element('strong', labels[index]), ...series.map(item => {
      const value = item.values[index];
      const row = element('div', `${item.name}: ${typeof value === 'number' ? value + ' ' + unit : 'Unavailable / no sample'}`);
      row.style.color = item.color; return row;
    })];
  });
  container.replaceChildren(element('small', `Scale: 0–${Math.ceil(max)} · hover or tap to inspect`), plot);
  series.forEach(s => { const label = element('span', '● ' + s.name, 'legend-item'); label.style.color = s.color; container.append(label); });
  container.append(element('small', `${labels[0]} → ${labels[labels.length - 1]}`));
}
function renderCharts(data) {
  const history = data.history.slice(-30);
  const labels = history.map(h => new Date(h.at).toLocaleTimeString());
  trendChart('db-chart', ['PostgreSQL', 'MongoDB', 'Redis'].map((name, index) => ({ name, color: ['#73e0bf', '#87afff', '#ffce73'][index], values: history.map(h => { const s = h.services.find(s => s.name === name); return s?.status === 'up' ? s.latencyMs : null; }) })), labels);
  trendChart('queue-chart', [{ name: 'Pending + active + delayed + paused', color: '#bf9fff', values: history.map(h => h.queueBacklog ?? null) }], labels);
  const container = document.getElementById('api-chart'); container.replaceChildren();
  const apis = data.apis.slice().sort((a, b) => b.p95Ms - a.p95Ms).slice(0, 5);
  if (!apis.length) container.append(element('p', 'No API samples yet. Use the app to collect real requests.', 'note'));
  const max = Math.max(1, ...apis.map(a => a.p95Ms));
  apis.forEach(api => {
    const row = element('div'); row.append(element('p', `${api.route} · ${api.p95Ms} ms · ${api.recentSamples} samples`, 'meta'));
    const bar = element('div'); bar.style.cssText = `height:8px;border-radius:8px;background:#87afff;width:${Math.max(1, api.p95Ms / max * 100)}%`; row.append(bar);
    attachTooltip(row, () => [element('strong', api.route), element('div', `p50: ${api.p50Ms} ms · p95: ${api.p95Ms} ms · p99: ${api.p99Ms} ms`), element('div', `${api.recentSamples} latency samples · ${api.requests} requests`), element('div', `4xx: ${api.errors4xx} · 5xx: ${api.errors5xx}`)]);
    container.append(row);
  });
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  const units = [['TB', 1024 ** 4], ['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]];
  const unit = units.find(([, divisor]) => bytes >= divisor);
  if (!unit) return `${Math.round(bytes)} B`;
  return `${(bytes / unit[1]).toFixed(1)} ${unit[0]}`;
}
function renderHostMetrics(metrics) {
  const target = document.getElementById('host-metrics');
  if (!metrics || metrics.status !== 'ok') { target.replaceChildren(element('div', 'Host metrics unavailable.', 'empty')); return; }
  const values = [
    ['Server CPU', `${metrics.hostCpuPercent ?? '—'}%`, metrics.hostCpuPercent > 85 ? 'warning' : 'good'],
    ['Backend CPU', `${metrics.processCpuPercent ?? '—'}%`, metrics.processCpuPercent > 85 ? 'warning' : 'good'],
    ['Server RAM', `${metrics.ramUsedPercent}% · ${formatBytes(metrics.ramTotalBytes - metrics.ramFreeBytes)} / ${formatBytes(metrics.ramTotalBytes)}`, metrics.ramUsedPercent > 85 ? 'warning' : 'good'],
    ['Backend memory', formatBytes(metrics.processRssBytes), ''],
    ['Disk /', `${metrics.disk?.usedPercent ?? '—'}% used`, metrics.disk?.usedPercent > 85 ? 'warning' : 'good'],
    ['Load average', (metrics.loadAverage || []).map(v => Number(v).toFixed(2)).join(' · '), ''],
  ];
  target.replaceChildren(...values.map(([label, value, tone]) => { const card = element('div', undefined, 'metric'); card.append(element('small', label), element('strong', value, tone)); return card; }));
}
async function refresh() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const start = performance.now();
    const response = await fetch('/ops-live/data', { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const incoming = await response.json();
    if (!Array.isArray(incoming.history) || !Array.isArray(incoming.apis)) throw new Error('Unexpected monitoring response');
    evidence = incoming;
    renderHostMetrics(evidence.hostMetrics);
    document.getElementById('stop-recording').disabled = !evidence.recording;
    document.getElementById('resume-recording').disabled = evidence.recording;
    if (!evidence.history.length) {
      document.getElementById('status').textContent = evidence.recording ? 'Recording started. Waiting for first probe…' : 'Recording stopped. No samples in this capture.';
      return;
    }
    const latest = evidence.history[evidence.history.length - 1];
    renderCharts(evidence);
    const healthy = latest.services.every(s => s.status === 'up');
    const status = document.getElementById('status');
    status.className = `banner ${healthy ? 'up' : 'down'}`;
    status.textContent = `${healthy ? '● All database probes healthy' : '● Database probe needs attention'} · Updated ${new Date(latest.at).toLocaleTimeString()} · Monitor round trip ${Math.round(performance.now() - start)} ms · ${evidence.recording ? 'RECORDING · view refresh 2s' : 'STOPPED · capture frozen'}`;
    document.getElementById('services').replaceChildren(...latest.services.map(service => {
      const card = element('div', undefined, 'card');
      card.append(element('div', service.name), element('div', service.status === 'up' ? 'Healthy' : 'Unavailable', `value`), element('span', service.status === 'up' ? 'Probe passed' : 'Probe failed / timed out', `badge ${service.status === 'up' ? 'up' : 'down'}`), element('p', `Probe response: ${service.latencyMs === null ? 'pending / timed out' : service.latencyMs + ' ms'}`, 'meta'));
      return card;
    }));
    table('apis', ['Route', 'Requests', '4xx', '5xx', 'Samples', 'p50 ms', 'p95 ms', 'p99 ms'], evidence.apis.map(a => [a.route, a.requests, a.errors4xx, a.errors5xx, a.recentSamples, a.p50Ms, a.p95Ms, a.p99Ms]));
    const search = evidence.search || {};
    const searchPanel = document.getElementById('search');
    const metrics = element('div', undefined, 'metric-grid');
    for (const [label, value, tone] of [
      ['Search probe', search.status === 'up' ? 'Healthy' : search.status || 'Pending', search.status === 'up' ? 'good' : 'warning'],
      ['Cluster health', search.clusterStatus || 'Unknown', search.clusterStatus === 'green' ? 'good' : 'warning'],
      ['Indexed products', search.documents ?? '—'], ['Nodes', search.nodes ?? '—'],
      ['Unassigned shards', search.unassignedShards ?? '—'], ['Search round trip', search.latencyMs == null ? '—' : search.latencyMs + ' ms'],
      ['Engine execution', search.searchTookMs == null ? '—' : search.searchTookMs + ' ms']
    ]) {
      const metric = element('div', undefined, 'metric');
      metric.append(element('small', label), element('strong', value, tone)); metrics.append(metric);
    }
    searchPanel.replaceChildren(metrics);
    if (search.reason || search.clusterReason) searchPanel.append(element('p', [search.reason, search.clusterReason].filter(Boolean).join(' · '), 'warning note'));
    searchPanel.append(element('p', `Last check: ${search.at ? new Date(search.at).toLocaleString() : 'pending'}. Cluster health and query availability are separate checks.`, 'meta'));
    const dataset = evidence.dataset || {};
    const datasetPanel = document.getElementById('dataset'); datasetPanel.className = '';
    if (dataset.status === 'ok') {
      const cards = element('div', undefined, 'dataset-grid');
      for (const [label, value] of [['Stored users', dataset.users], ['MongoDB products', dataset.products]]) {
        const card = element('div', undefined, 'metric'); card.append(element('small', label), element('strong', value.toLocaleString())); cards.append(card);
      }
      datasetPanel.replaceChildren(cards, element('p', `Counted ${new Date(dataset.at).toLocaleString()} · Stored records, not concurrent users.`, 'meta'));
    } else datasetPanel.replaceChildren(element('p', `Dataset counts ${dataset.status || 'pending'}. Previous values may be stale.`, 'note'));
    const queues = evidence.queues || [];
    table('queues', ['Queue', 'Status', 'Waiting', 'Active', 'Delayed', 'Failed retained', 'Completed retained', 'Paused'], queues.map(q => [q.name, q.status, ...['wait', 'active', 'delayed', 'failed', 'completed', 'paused'].map(key => q.counts?.[key] ?? '—')]));
    const jobs = queues.flatMap(q => (q.jobs || []).map(job => [q.name, job.type, Math.round(job.ageMs / 1000) + 's', job.runningMs === null ? 'Not running' : Math.round(job.runningMs / 1000) + 's', job.attemptsMade]));
    if (jobs.length) table('jobs', ['Queue', 'Job type', 'Age', 'Running for', 'Attempts made'], jobs);
    else document.getElementById('jobs').replaceChildren(element('p', 'No pending/active job samples available. Completed API requests appear in the logs below.', 'note'));
    table('request-logs', ['Completed at', 'Route', 'HTTP status', 'Response ms'], (evidence.requestLogs || []).slice().reverse().map(log => [new Date(log.at).toLocaleString(), log.route, log.status, log.latencyMs]));
    table('history', ['Sample time', 'PostgreSQL', 'MongoDB', 'Redis'], evidence.history.slice(-30).reverse().map(h => [new Date(h.at).toLocaleString(), ...h.services.map(s => s.status)]));
    document.getElementById('meta').textContent = `Process observation start: ${new Date(evidence.startedAt).toLocaleString()} · Retained probe samples: ${evidence.history.length} · Times shown in your browser timezone.`;
    document.getElementById('export').disabled = false;
  } catch (error) {
    const status = document.getElementById('status'); status.className = 'banner down';
    status.textContent = `Live data unavailable (${error.name === 'AbortError' ? '8-second timeout' : error.message}). Retrying in 10s. ${evidence ? 'Displayed results are stale; check their timestamp.' : 'Check the raw data link below and browser Console/Network.'}`;
  } finally { clearTimeout(timer); setTimeout(refresh, 2000); }
}
document.getElementById('export').onclick = () => {
  if (!evidence) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = `monitor-${Date.now()}.json`; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
for (const action of ['start', 'stop', 'resume']) {
  document.getElementById(action === 'start' ? 'start-recording' : action === 'stop' ? 'stop-recording' : 'resume-recording').onclick = async () => {
    if (action === 'start' && evidence && !window.confirm('Clear existing monitor evidence and start fresh? Download first if needed.')) return;
    try {
      const response = await fetch(`/ops-live/recording/${action}`, { method: 'POST', headers: { 'X-Monitor-Control': '1' } });
      if (!response.ok) { const detail = await response.json().catch(() => ({})); throw new Error(`Control failed (HTTP ${response.status}): ${detail.error || 'restart backend and reload page'}`); }
      const state = await response.json();
      document.getElementById('status').textContent = state.recording ? 'Recording enabled; updating shortly…' : 'Recording stopped. New entries will not be captured. Load generator is unaffected.';
    } catch (error) { document.getElementById('status').textContent = error.message; }
  };
}
refresh();
