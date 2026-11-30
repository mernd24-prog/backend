const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { itemMetrics, rangeStart, rangeEnd } = require('../src/shared/domain/reporting-metrics');
const paid = { order_status: 'confirmed', payment_provider: 'razorpay', payment_status: 'captured', quantity: 2, line_total: 2000, discount_amount: 200 };
function load(relative, overrides) {
  const filename = path.resolve(__dirname, '..', relative);
  const local = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(`(function(require,module,exports){${fs.readFileSync(filename, 'utf8')}\n})`, { console, Date, Map, Set })(name => Object.hasOwn(overrides, name) ? overrides[name] : local(name), module, module.exports);
  return module.exports;
}

test('net sales handle discounts, partial cancellations, cash refunds and quantity caps', () => {
  assert.equal(itemMetrics(paid).revenue, 1800);
  assert.equal(itemMetrics({ ...paid, cancelled_quantity: 1 }).revenue, 900);
  const adjusted = itemMetrics({ ...paid, cancelled_quantity: 1 }, { amount: 300, quantity: 1 });
  assert.equal(adjusted.revenue, 600);
  assert.equal(adjusted.purchases, 0);
  assert.equal(itemMetrics({ ...paid, payment_status: 'refunded' }, { amount: 9999, quantity: 20 }).revenue, 0);
  assert.equal(itemMetrics({ ...paid, order_status: 'cancelled' }).revenue, 0);
});
for (const changes of [
  { payment_status: 'initiated' }, { payment_status: 'failed' }, { payment_status: 'authorized' },
  { order_status: 'pending_payment' }, { order_status: 'payment_failed' }, { payment_provider: 'replacement' },
  { payment_provider: 'cod', payment_status: 'authorized' },
]) test(`unpaid or replacement items never inflate sales: ${JSON.stringify(changes)}`, () => {
  assert.equal(itemMetrics({ ...paid, ...changes }).revenue, 0);
  assert.equal(itemMetrics({ ...paid, ...changes }).purchases, 0);
});
test('delivered COD and wallet payments count; inclusive tax is not added twice', () => {
  assert.equal(itemMetrics({ ...paid, payment_provider: 'cod', payment_status: 'authorized', order_status: 'delivered' }).revenue, 1800);
  assert.equal(itemMetrics({ ...paid, payment_provider: 'wallet_only' }).revenue, 1800);
  assert.equal(itemMetrics({ ...paid, tax_amount: 274.58 }).revenue, 1800);
  assert.equal(itemMetrics({ ...paid, additional_tax_amount: 90 }).revenue, 1890);
});
test('SQL and MongoDB share full India business-day boundaries', () => {
  assert.equal(new Date(rangeStart('2026-11-30')).toISOString(), '2026-11-29T18:30:00.000Z');
  assert.equal(new Date(rangeEnd('2026-11-30')).toISOString(), '2026-11-30T18:29:59.999Z');
});

test('refund summary uses completed cash refunds, includes cancellations and scopes multi-seller amounts', async () => {
  let mongoCalls = 0;
  const clauses = [];
  const cancelled = [{ items: [{ sellerId: 'a', refundAmount: 250 }, { sellerId: 'b', refundAmount: 750 }], refund_amount: 1000 }];
  const q = { where(...args) { clauses.push(args); return this; }, whereRaw(...args) { clauses.push(args); return this; }, modify(fn) { fn(this); return this; }, select: async () => cancelled };
  const request = { status: 'refunded', items: [{ sellerId: 'a', refundAmount: 300 }, { sellerId: 'b', refundAmount: 600 }], refund: { refundedAmount: 900 } };
  const { AnalyticsRepository } = load('src/modules/analytics/repositories/analytics.repository.js', {
    './report-sales.repository': {},
    '../models/analytics.model': {},
    '../../../infrastructure/postgres/postgres-client': { knex: () => q },
    '../../returns/models/return.model': { ReturnModel: { find: () => ({ select: () => ({ lean: async () => (++mongoCalls === 1 ? [request, { status: 'approved', refund: { requestedAmount: 9000, refundedAmount: 0 } }] : [request]) }) }) } },
    '../../user/models/user.model': {}, '../../product/models/product.model': {},
  });
  const result = await new AnalyticsRepository().getReturnSummary({ sellerId: 'a', fromDate: '2026-11-01', toDate: '2026-11-30' });
  assert.equal(result.returnCount, 2);
  assert.equal(result.refundedCount, 1);
  assert.equal(result.returnRefundAmount, 300);
  assert.equal(result.cancellationRefundAmount, 250);
  assert.equal(result.refundAmount, 550);
  assert.ok(clauses.some(values => values[0] === 'refund_status' && values[1] === 'completed'));
  assert.ok(clauses.some(values => String(values[0]).includes('sellerId')));
});
test('daily trends distinguish the same weekday in separate weeks and use the same net sales', async () => {
  class Sales {
    async getItems() { return [
      { order_id: 'a', order_date: '2026-11-02T09:00:00Z', report: { revenue: 100 } },
      { order_id: 'a', order_date: '2026-11-02T09:00:00Z', report: { revenue: 50 } },
      { order_id: 'b', order_date: '2026-11-09T09:00:00Z', report: { revenue: 200 } },
    ]; }
  }
  const { AnalyticsRepository } = load('src/modules/analytics/repositories/analytics.repository.js', {
    './report-sales.repository': { ReportSalesRepository: Sales },
    '../models/analytics.model': {}, '../../../infrastructure/postgres/postgres-client': {},
    '../../returns/models/return.model': {}, '../../user/models/user.model': {}, '../../product/models/product.model': {},
  });
  const rows = await new AnalyticsRepository().getOrderPerformance();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].orders, 1);
  assert.equal(rows[0].revenue, 150);
  assert.equal(rows[1].revenue, 200);
  assert.notEqual(rows[0].label, rows[1].label);
});
test('dashboard query keeps date-only boundaries intact and accepts full-report mode', () => {
  const { sellerDashboardSchema } = require('../src/modules/analytics/validation/analytics.validation');
  const { value, error } = sellerDashboardSchema.validate({ body: {}, params: {}, query: { fromDate: '2026-11-01', toDate: '2026-11-30', fullReport: 'true' } });
  assert.equal(error, undefined);
  assert.equal(value.query.fromDate, '2026-11-01');
  assert.equal(value.query.toDate, '2026-11-30');
  assert.equal(value.query.fullReport, true);
});

test('legacy fully refunded payments cannot retain revenue when item refund allocations are missing', () => {
  const result = itemMetrics({ ...paid, payment_status: 'refunded' });
  assert.equal(result.revenue, 0);
  assert.equal(result.purchases, 0);
  assert.equal(result.grossRevenue, 1800);
});
test('complete product reports keep inactive and zero-sale products beyond the ranking limit', async () => {
  const products = Array.from({ length: 65 }, (_, index) => ({ _id: `p${index}`, status: 'inactive', analytics: { revenue: 99999, purchases: 100, views: index } }));
  class Sales {
    async getItems() { return []; }
    summarize() { return { revenue: 0, purchases: 0, grossRevenue: 0, refundAmount: 0, saleOrderCount: 0 }; }
  }
  const { ProductRepository } = load('src/modules/product/repositories/product.repository.js', {
    '../models/product.model': { ProductModel: { find: () => ({ select: () => ({ lean: async () => products }) }) } },
    '../models/product-revision.model': {}, '../../../infrastructure/postgres/postgres-client': {}, '../services/sku-policy': {},
    '../../analytics/repositories/report-sales.repository': { ReportSalesRepository: Sales },
  });
  const repository = new ProductRepository();
  const all = await repository.getTopProducts(100, 'revenue', {}, { fullReport: true });
  assert.equal(all.length, 65);
  assert.equal(all.reduce((sum, row) => sum + row.analytics.revenue, 0), 0);
  assert.equal(all.reduce((sum, row) => sum + row.analytics.purchases, 0), 0);
  assert.equal((await repository.getTopProducts(10)).length, 10);
});

test('finance cards use net sales, issued invoices, completed refunds and net platform GST', async () => {
  const values = {
    'orders as o': { orders: 2, invoice_value: 99999 },
    'order_items as oi': { units: 999, gmv: 99999 },
    'payments as p': { collections: 1000, razorpay_captured: 1000 },
    'seller_commissions as sc': { commission: 10, refunds: 99999 },
    'seller_payouts as sp': { paid: 200, outstanding: 300 },
    'tax_invoices as ti': { cgst: 20, sgst: 20, igst: 10, amount: 1000 },
    'tax_credit_notes as cn': { cgst: 2, sgst: 2, igst: 1 },
  };
  const knex = table => {
    const q = { select: () => q, sum: () => q, join: () => q, where: () => q, whereIn: () => q, whereExists: () => q,
      modify(fn) { fn(q); return q; }, first: () => q, then(resolve, reject) { return Promise.resolve(values[table] || {}).then(resolve, reject); } };
    return q;
  };
  knex.raw = value => value;
  class Sales { async getItems() { return []; } summarize() { return { revenue: 500, grossRevenue: 800, purchases: 1 }; } }
  class Analytics { async getReturnSummary() { return { refundAmount: 130 }; } async getAdminFinanceSummary() { return { platformRevenueAmount: 80 }; } }
  const { CaAnalyticsService } = load('src/modules/admin/services/ca-analytics.service.js', {
    '../../analytics/repositories/report-sales.repository': { ReportSalesRepository: Sales },
    '../../analytics/repositories/analytics.repository': { AnalyticsRepository: Analytics },
    '../../../infrastructure/postgres/postgres-client': { knex },
    '../../../shared/services/document-renderer.service': {}, '../../user/models/user.model': {},
  });
  const service = new CaAnalyticsService();
  const summary = await service.getSummary({ fromDate: '2026-11-01', toDate: '2026-11-30' });
  assert.equal(summary.cards.netMerchandiseValue, 500);
  assert.equal(summary.cards.unitsSold, 1);
  assert.equal(summary.cards.customerInvoiceValue, 1000);
  assert.equal(summary.cards.refundsCompleted, 130);
  assert.equal(summary.cards.platformRevenue, 80);
  assert.equal(summary.cards.outputGstLiability, 45);
  const scoped = await service.getSummary({}, { sellerId: 'seller-a' });
  assert.equal(scoped.cards.customerCollections, null);
  assert.equal(scoped.cards.razorpayCaptured, null);
  assert.equal(service.normalizeQuery({ sellerId: 'attacker' }, { sellerId: 'seller-a' }).sellerId, 'seller-a');
  assert.throws(() => service.normalizeQuery({ basis: 'payment_date' }), /Unsupported accounting basis/);
});
test('operations exports do not call requested or approved refunds completed money', () => {
  const { OperationsReportService } = load('src/modules/admin/services/operations-report.service.js', {
    '../../analytics/repositories/report-sales.repository': {},
    '../../../infrastructure/postgres/postgres-client': {}, '../../product/models/product.model': {},
    '../../inventory/models/inventory-transaction.model': {}, '../../returns/models/return.model': {},
    '../../user/models/user.model': {}, '../../../shared/services/document-renderer.service': {},
  });
  const service = new OperationsReportService();
  assert.equal(service.returnRefundAmount({ refundAmount: 9000, refund: { approvedAmount: 9000 } }), 0);
  assert.equal(service.returnRefundAmount({ refundAmount: 9000, refund: { refundedAmount: 123.45 } }), 123.45);
});
test('Last 7/30/90 day presets contain exactly that many inclusive dates', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../Admin/src/pages/Reports/ReportShell.jsx'), 'utf8');
  class FixedDate extends Date { constructor(...args) { super(...(args.length ? args : [2026, 10, 30, 12])); } }
  const dateSource = source.slice(source.indexOf('const toIsoDate ='), source.indexOf('const parseInputDate ='));
  const rangeSource = source.slice(source.indexOf('const rangeToDates ='), source.indexOf('const queryDateRange ='));
  const context = { Date: FixedDate };
  vm.runInNewContext(dateSource + rangeSource + ';globalThis.range = rangeToDates;', context);
  for (const count of [7, 30, 90]) {
    const range = context.range(`Last ${count} days`);
    assert.equal((Date.parse(range.toDate) - Date.parse(range.fromDate)) / 86400000 + 1, count);
  }
});
