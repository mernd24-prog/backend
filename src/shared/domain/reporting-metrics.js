// Product sales use the order-created cohort and its current completed adjustments.
// Delivery/platform fees and seller payouts are separate measures, never product revenue.
const money = value => Math.round((Number(value) || 0) * 100) / 100;
const number = value => Math.max(Number(value) || 0, 0);
const delivered = status => ['delivered', 'fulfilled', 'completed'].includes(status);
const isSale = row => row.payment_provider !== 'replacement' &&
  !['pending_payment', 'payment_failed'].includes(row.order_status) &&
  (['captured', 'partially_refunded', 'refunded'].includes(row.payment_status) ||
    (row.payment_provider === 'cod' && row.payment_status === 'authorized' && delivered(row.order_status)));
const itemMetrics = (row, refund = {}) => {
  const quantity = number(row.quantity);
  const cancelled = Math.min(quantity, row.order_status === 'cancelled' ? quantity : number(row.cancelled_quantity));
  const paid = Math.max(number(row.line_total) - number(row.discount_amount) + number(row.additional_tax_amount), 0);
  if (!isSale(row) || !quantity) return { purchases: 0, revenue: 0, grossRevenue: 0, refundAmount: 0, cancelledQuantity: 0 };
  const cancelledAmount = money(paid * cancelled / quantity);
  // A fully refunded payment cannot leave product sales recognised, including
  // older orders whose per-item refund allocations were not persisted.
  if (row.payment_status === 'refunded') return {
    purchases: 0, revenue: 0, grossRevenue: money(paid),
    refundAmount: money(Math.max(paid - cancelledAmount, 0)), cancelledQuantity: cancelled,
  };

  const refundAmount = Math.min(Math.max(paid - cancelledAmount, 0), number(refund.amount));
  return {
    purchases: Math.max(quantity - cancelled - Math.min(number(refund.quantity), quantity - cancelled), 0),
    grossRevenue: money(paid),
    revenue: money(Math.max(paid - cancelledAmount - refundAmount, 0)),
    refundAmount: money(refundAmount),
    cancelledQuantity: cancelled,
  };
};
const rangeStart = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00+05:30` : value;
const rangeEnd = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T23:59:59.999+05:30` : value;
module.exports = { money, itemMetrics, isSale, rangeStart, rangeEnd };
