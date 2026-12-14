const path = require('path');
const { performance } = require('node:perf_hooks');
const os = require('node:os');
const fs = require('node:fs');
const { sendMail } = require('../../mail/mailer');

function registerPublicMonitor(app, { postgresPool, mongoose, redis }) {
  const base = '/ops-live';
  let startedAt = new Date().toISOString();
  let recording = true;
  let generation = 0;
  const history = [];
  const endpoints = new Map();
  const requestLogs = [];
  const alertCooldowns = new Map();
  let dataset = { status: 'pending' };
  let hostMetrics = { status: 'pending' };
  let previousCpu = process.cpuUsage();
  let previousCpuAt = process.hrtime.bigint();
  function readHostMetrics() {
    const nowCpu = process.cpuUsage();
    const nowAt = process.hrtime.bigint();
    const elapsedMicros = Number(nowAt - previousCpuAt) / 1000;
    const processMicros = (nowCpu.user - previousCpu.user) + (nowCpu.system - previousCpu.system);
    previousCpu = nowCpu; previousCpuAt = nowAt;
    const cpus = os.cpus();
    const total = cpus.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
    const idle = cpus.reduce((sum, cpu) => sum + cpu.times.idle, 0);
    let disk = {};
    try { const stat = fs.statfsSync('/'); const totalBytes = Number(stat.blocks) * Number(stat.bsize); const freeBytes = Number(stat.bavail) * Number(stat.bsize); disk = { totalBytes, freeBytes, usedPercent: totalBytes ? Math.round((1 - freeBytes / totalBytes) * 1000) / 10 : null }; } catch { disk = {}; }
    hostMetrics = { status: 'ok', at: new Date().toISOString(), hostCpuPercent: total ? Math.round((1 - idle / total) * 1000) / 10 : null, processCpuPercent: elapsedMicros > 0 ? Math.round((processMicros / elapsedMicros) * 1000) / 10 : null, ramTotalBytes: os.totalmem(), ramFreeBytes: os.freemem(), ramUsedPercent: Math.round((1 - os.freemem() / os.totalmem()) * 1000) / 10, processRssBytes: process.memoryUsage().rss, processHeapUsedBytes: process.memoryUsage().heapUsed, disk, loadAverage: os.loadavg(), cpuCount: cpus.length };
    return hostMetrics;
  }
  let datasetPending = false;
  let datasetChecked = 0;
  let queues = [];
  let extrasPending = false;
  let extrasChecked = 0;
  function safeSearchReason(error) {
    if (!error) return null;
    const status = error.meta?.statusCode;
    if (status === 401) return 'Authentication rejected (401)';
    if (status === 403) return 'Permission denied (403)';
    if (status === 404) return 'Product index or endpoint missing (404)';
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'Connection/request timeout';
    if (error.name === 'ConnectionError') {
      const detail = String(error.message || '') + ' ' + String(error.cause?.code || '');
      for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'EPERM', 'EACCES', 'ERR_SSL_WRONG_VERSION_NUMBER', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']) {
        if (detail.includes(code)) return `Connection failed (${code})`;
      }
      if (/fingerprint/i.test(detail)) return 'TLS certificate fingerprint mismatch';
      if (/certificate|TLS|SSL/i.test(detail)) return 'TLS handshake/certificate failure';
      return 'Connection failed: inspect Node client diagnostic';
    }
    return status ? `Elasticsearch HTTP ${status}` : 'Request failed: check server logs and connectivity';
  }
  let search = { status: 'pending' };
  let searchPending = false;
  function maybeEmailAlert(apiRows) {
    const recipient = String(process.env.MONITOR_ALERT_EMAIL || '').trim();
    if (!recipient) return;
    const now = Date.now();
    const alerts = [];
    for (const row of apiRows) {
      if (row.recentSamples < 10) continue;
      const errorRate = (row.errors5xx / row.requests) * 100;
      const payment = /payments\/initiate|\/initiate$/.test(row.route);
      const order = /orders\//.test(row.route);
      const critical = errorRate >= 5 || (payment && row.p95Ms >= 20000) || (order && row.p95Ms >= 10000);
      if (!critical) continue;
      const key = `${row.route}:critical`;
      if (now - (alertCooldowns.get(key) || 0) < 15 * 60 * 1000) continue;
      alertCooldowns.set(key, now);
      alerts.push(`${row.route}: ${row.errors5xx}/${row.requests} 5xx (${errorRate.toFixed(1)}%), p95 ${row.p95Ms} ms`);
    }
    if (!alerts.length) return;
    void sendMail({
      to: recipient,
      type: 'general',
      subject: `[CRITICAL] SamGlobal API load alert (${new Date().toISOString()})`,
      text: `Stop the load test and reconcile operation keys.\n\n${alerts.join('\n')}`,
      html: `<h2>Critical API load alert</h2><p>Stop the load test and reconcile operation keys.</p><pre>${alerts.join('\n')}</pre>`,
    }).catch(() => {});
  }
  async function readSearch() {
    if (searchPending) return;
    const { elasticsearchClient: client, isElasticsearchEnabled } = require('../../../shared/search/elasticsearch-client');
    if (!isElasticsearchEnabled()) { search = { status: 'disabled' }; return; }
    searchPending = true;
    const start = performance.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      let searchLatencyMs = null;
      const results = await Promise.allSettled([
        client.search({ index: 'samglobal_products', size: 0, track_total_hits: true, timeout: '1s', query: { match_all: {} } }, { requestTimeout: 1800, maxRetries: 0, signal: controller.signal }).finally(() => { searchLatencyMs = Math.round((performance.now() - start) * 100) / 100; }),
        client.cluster.health({}, { requestTimeout: 1800, maxRetries: 0, signal: controller.signal }),
      ]);
      const rawResult = results[0].status === 'fulfilled' ? results[0].value : null;
      const result = rawResult?.body ?? rawResult;
      const rawCluster = results[1].status === 'fulfilled' ? results[1].value : null;
      const cluster = rawCluster?.body ?? rawCluster;
      search = { status: result?.hits && !result.timed_out && !result._shards?.failed ? 'up' : 'unavailable',
        at: new Date().toISOString(), latencyMs: searchLatencyMs,
        documents: typeof result?.hits?.total === 'number' ? result.hits.total : result?.hits?.total?.value ?? null, searchTookMs: result?.took ?? null,
        clusterStatus: cluster?.status || 'unknown', nodes: cluster?.number_of_nodes ?? null,
        unassignedShards: cluster?.unassigned_shards ?? null,
        reason: results[0].status === 'rejected' ? safeSearchReason(results[0].reason) : result?.timed_out ? 'Search timed out' : result?._shards?.failed ? 'Search shard failure' : null,
        clusterReason: results[1].status === 'rejected' ? safeSearchReason(results[1].reason) : null };
    } catch { search = { status: 'unavailable', at: new Date().toISOString() }; }
    finally { clearTimeout(timeout); searchPending = false; }
  }
  async function readExtras() {
    if (!datasetPending && Date.now() - datasetChecked > 60000) {
      datasetPending = true;
      datasetChecked = Date.now();
      const { UserModel } = require('../../../modules/user/models/user.model');
      const { ProductModel } = require('../../../modules/product/models/product.model');
      void Promise.all([
        UserModel.countDocuments({}).maxTimeMS(2000),
        ProductModel.countDocuments({}).maxTimeMS(2000),
      ]).then(([users, products]) => {
        dataset = { status: 'ok', users, products, at: new Date().toISOString() };
      }).catch(() => { dataset = { ...dataset, status: 'unavailable' }; })
        .finally(() => { datasetPending = false; });
    }
    if (redis.status !== 'ready') { queues = [{ name: 'Queue monitoring', status: 'unavailable' }]; return; }
    const { observedQueues } = require('../../../shared/queues/queue-factory');
    queues = await Promise.all([...observedQueues].map(async ([name, queue]) => {
      let timer;
      try {
        const result = await Promise.race([(async () => {
          // Counts are the primary signal; job details are best-effort so a
          // slow Redis scan cannot hide the queue backlog during load tests.
          const counts = await queue.getJobCounts('wait', 'active', 'delayed', 'failed', 'completed', 'paused');
          let jobs = [];
          try { jobs = await queue.getJobs(['active', 'wait', 'delayed'], 0, 9, true); } catch { /* counts remain useful */ }
          return { name, status: 'ok', counts, jobs: jobs.map(job => ({
            type: job.name, ageMs: Math.max(0, Date.now() - job.timestamp),
            runningMs: job.processedOn && !job.finishedOn ? Math.max(0, Date.now() - job.processedOn) : null,
            attemptsMade: job.attemptsMade,
          })) };
        })(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 5000); })]);
        return result;
      } catch { return { name, status: 'timeout', reason: 'Redis queue metrics exceeded 5s probe deadline', counts: null, jobs: [] }; }
      finally { clearTimeout(timer); }
    }));
  }
  let pending;
  let last;
  const active = new Set();
  async function probe(name, run) {
    const start = performance.now();
    if (active.has(name)) return { name, status: 'unavailable', latencyMs: null };
    active.add(name);
    let timer;
    const work = Promise.resolve().then(run).finally(() => active.delete(name));
    try {
      await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), 2000);
      })]);
      return { name, status: 'up', latencyMs: Math.round((performance.now() - start) * 100) / 100 };
    } catch {
      return { name, status: 'unavailable', latencyMs: Math.round((performance.now() - start) * 100) / 100 };
    } finally { clearTimeout(timer); }
  }
  async function sample() {
    if (!recording) return last;
    if (last && Date.now() - Date.parse(last.at) < 10000) return last;
    if (pending) return pending;
    const sampleGeneration = generation;
    pending = (async () => {
      const services = await Promise.all([
        probe('PostgreSQL', () => postgresPool.query({ text: 'SELECT 1', query_timeout: 1800 })),
        probe('MongoDB', () => {
          if (mongoose.connection.readyState !== 1) throw new Error('not connected');
          return mongoose.connection.db.admin().command({ ping: 1 }, { timeoutMS: 1800 });
        }),
        probe('Redis', () => {
          if (redis.status !== 'ready') throw new Error('not ready');
          return redis.ping();
        }),
      ]);
      // Optional diagnostics must never delay core health or API metrics.
      if (!extrasPending && Date.now() - extrasChecked >= 10000) {
        extrasPending = true;
        extrasChecked = Date.now();
        void Promise.resolve().then(readExtras).catch(() => {
          queues = [{ name: 'Queue monitoring', status: 'unavailable' }];
        }).finally(() => { extrasPending = false; });
      }
      void Promise.resolve().then(readSearch).catch(() => {
        search = { status: 'unavailable', at: new Date().toISOString() };
      });
      if (!recording || generation !== sampleGeneration) return last;
      last = { at: new Date().toISOString(), services, queueBacklog: queues.some(q => q.status !== 'ok') || !queues.length ? null : queues.reduce((sum, q) => sum + (q.counts?.wait || 0) + (q.counts?.active || 0) + (q.counts?.delayed || 0) + (q.counts?.paused || 0), 0) };
      history.push(last);
      if (history.length > 360) history.shift();
      return last;
    })().finally(() => { pending = null; });
    return pending;
  }
  app.get(base, (_req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  app.get(`${base}/client.js`, (_req, res) => { res.set('Cache-Control', 'no-store'); res.sendFile(path.join(__dirname, 'client.js')); });
  app.post(`${base}/recording/:action`, (req, res) => {
    // HTTP LAN IPs may omit Fetch Metadata; validate the browser Origin too.
    let originMatches = false;
    try { originMatches = new URL(req.get('Origin')).host === req.get('Host'); } catch {}
    const fetchSite = req.get('Sec-Fetch-Site');
    if ((!originMatches && fetchSite !== 'same-origin') ||
        (fetchSite && fetchSite !== 'same-origin') || req.get('X-Monitor-Control') !== '1') {
      return res.status(403).json({ error: 'Same-origin monitor control required' });
    }
    const action = req.params.action;
    if (!['start', 'stop', 'resume'].includes(action)) return res.status(400).json({ error: 'Unknown action' });
    generation++;
    if (action === 'start') {
      history.length = 0; requestLogs.length = 0; endpoints.clear(); last = null;
      startedAt = new Date().toISOString();
    }
    recording = action !== 'stop';
    res.set('Cache-Control', 'no-store');
    return res.json({ recording, startedAt });
  });
  app.get(`${base}/data`, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await sample();
      const apis = [...endpoints.entries()].map(([route, item]) => {
        const sorted = [...item.times].sort((a, b) => a - b);
        const percentile = p => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] || 0;
        return { route, requests: item.requests, errors4xx: item.errors4xx, errors5xx: item.errors5xx,
          recentSamples: sorted.length, p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) };
      });
      maybeEmailAlert(apis);
      res.json({ startedAt, recording, intervalSeconds: 10, history, requestLogs, dataset, queues, search, apis, hostMetrics: readHostMetrics() });
    } catch { res.status(503).json({ error: 'Monitoring unavailable' }); }
  });
  app.use((req, res, next) => {
    const requestGeneration = generation;
    const start = performance.now();
    res.once('finish', () => {
      if (!recording || generation !== requestGeneration) return;
      if (!req.route || typeof req.route.path !== 'string' || req.path.startsWith(base)) return;
      const route = `${req.method} ${req.baseUrl || ''}${req.route.path}`;
      if (!endpoints.has(route) && endpoints.size >= 300) return;
      const item = endpoints.get(route) || { requests: 0, errors4xx: 0, errors5xx: 0, times: [] };
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      requestLogs.push({ at: new Date().toISOString(), route, status: res.statusCode, latencyMs });
      if (requestLogs.length > 500) requestLogs.shift();
      item.requests++;
      if (res.statusCode >= 500) item.errors5xx++;
      else if (res.statusCode >= 400) item.errors4xx++;
      item.times.push(latencyMs);
      if (item.times.length > 1000) item.times.shift();
      endpoints.set(route, item);
    });
    next();
  });
}
module.exports = { registerPublicMonitor };
