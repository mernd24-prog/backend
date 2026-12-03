const { knex } = require('../../../infrastructure/postgres/postgres-client');
const { ReturnModel } = require('../../returns/models/return.model');
const { itemMetrics, money, rangeStart, rangeEnd } = require('../../../shared/domain/reporting-metrics');

class ReportSalesRepository {
  async getItems({ sellerId, organizationId, productIds, itemIds, fromDate, toDate } = {}) {
    if (Array.isArray(itemIds) && itemIds.length === 0) return [];
    const rows = await knex('order_items as oi').join('orders as o', 'o.id', 'oi.order_id')
      .modify(query => {
        if (sellerId) query.where('oi.seller_id', String(sellerId));
        if (organizationId) query.where('oi.organization_id', String(organizationId));
        if (productIds) query.whereIn('oi.product_id', productIds);
        if (itemIds) query.whereIn('oi.id', itemIds);
        if (fromDate) query.where('o.created_at', '>=', rangeStart(fromDate));
        if (toDate) query.where('o.created_at', '<=', rangeEnd(toDate));
      })
      .select('oi.*', 'o.status as order_status', 'o.payment_status', 'o.payment_provider', 'o.created_at as order_date', 'o.order_number', 'o.currency');
    const ids = [...new Set(rows.map(row => String(row.order_id)))];
    const returns = ids.length ? await ReturnModel.find({ orderId: { $in: ids }, resolution: { $nin: ['replacement', 'exchange'] } })
      .select('items refund refundAmount refundBreakup status').lean() : [];
    const credits = new Map();
    for (const request of returns) {
      // Requested/approved amounts are not evidence that money was refunded.
      const actual = Number(request.refund?.refundedAmount || 0);
      if (actual <= 0) continue;
      const allocated = (request.items || []).reduce((sum, item) => sum + Number(item.refundAmount || 0), 0);
      if (allocated <= 0) continue;
      const ratio = Math.min(actual / allocated, 1);
      for (const item of request.items || []) {
        const id = String(item.orderItemId || '');
        const previous = credits.get(id) || { amount: 0, quantity: 0 };
        credits.set(id, {
          amount: previous.amount + Number(item.refundAmount || 0) * ratio,
          quantity: previous.quantity + Number(item.receivedQuantity ?? item.approvedQuantity ?? item.quantity ?? 0),
        });
      }
    }
    const cancellations = ids.length ? await knex('order_cancellations')
      .whereIn('order_id', ids).where('refund_status', 'completed').select('items', 'refund_amount') : [];
    const cancellationCredits = new Map();
    for (const request of cancellations) {
      let items = request.items || [];
      if (typeof items === 'string') { try { items = JSON.parse(items); } catch { items = []; } }
      const total = items.reduce((sum, item) => sum + Number(item.refundAmount || 0), 0);
      if (total <= 0 || Number(request.refund_amount || 0) <= 0) continue;
      const fraction = Math.min(Number(request.refund_amount) / total, 1);
      for (const item of items) {
        const id = String(item.orderItemId || item.order_item_id || '');
        cancellationCredits.set(id, (cancellationCredits.get(id) || 0) + Number(item.refundAmount || 0) * fraction);
      }
    }
    return rows.map(row => {
      let tax = row.tax_breakup || {};
      if (typeof tax === 'string') { try { tax = JSON.parse(tax); } catch { tax = {}; } }
      const metrics = itemMetrics({ ...row, additional_tax_amount: tax.taxPayableAmount }, credits.get(String(row.id)));
      // Cancellation quantities have already reduced net sales; do not subtract
      // their cash refund a second time. Refund columns still show actual money.
      metrics.refundAmount = money(Math.min(metrics.grossRevenue, metrics.refundAmount + (cancellationCredits.get(String(row.id)) || 0)));
      return { ...row, report: metrics };
    });
  }
  summarize(rows = []) {
    const orders = new Set(rows.map(row => String(row.order_id)));
    const saleOrders = new Set(rows.filter(row => row.report.revenue > 0 || row.report.purchases > 0).map(row => String(row.order_id)));
    const totals = rows.reduce((sum, row) => {
      for (const key of ['revenue', 'purchases', 'grossRevenue', 'refundAmount']) sum[key] += row.report[key];
      return sum;
    }, { revenue: 0, purchases: 0, grossRevenue: 0, refundAmount: 0 });
    return { ...totals, revenue: money(totals.revenue), grossRevenue: money(totals.grossRevenue), refundAmount: money(totals.refundAmount), orderCount: orders.size, saleOrderCount: saleOrders.size };
  }
}
module.exports = { ReportSalesRepository };
