const { roundMoney, prorateMoney } = require('./quantity-allocation');
const parse = value => {
  if (typeof value !== 'string') return value || {};
  try { return JSON.parse(value); } catch { return {}; }
};
const allocateMoney = (amount, weights) => {
  const positive = weights.map(value => Math.max(Number(value) || 0, 0));
  const total = positive.reduce((sum, value) => sum + value, 0);
  const paise = Math.round((Number(amount) || 0) * 100);
  let cumulative = 0;
  return positive.map(weight => {
    const before = total > 0 ? Math.round(paise * cumulative / total) : 0;
    cumulative += weight;
    return total > 0 ? (Math.round(paise * cumulative / total) - before) / 100 : 0;
  });
};
// Stable identity ordering prevents a different API/database row order moving a paise.
const allocateForItems = (amount, items, weights) => {
  const indexes = items.map((_, index) => index).sort((a, b) => String(items[a].id || '').localeCompare(String(items[b].id || '')));
  const sorted = allocateMoney(amount, indexes.map(index => weights[index]));
  const result = items.map(() => 0);
  indexes.forEach((index, position) => { result[index] = sorted[position]; });
  return result;
};
const shippingWeight = item => {
  const explicit = item.shipping_amount ?? item.shipping_fee_amount;
  if (explicit != null) return Math.max(Number(explicit) || 0, 0);
  const shipping = parse(item.product_snapshot || item.productSnapshot).shipping;
  if (!shipping) return null;
  if (shipping.freeShipping === true || shipping.free_shipping === true) return 0;
  const charge = shipping.shippingCharge ?? shipping.shipping_charge ?? shipping.additionalCost ?? shipping.additional_cost;
  return charge == null ? null : Math.max(Number(charge) || 0, 0);
};
const groupKey = item => `${item.seller_id || item.sellerId || ''}:${item.organization_id || item.organizationId || 'default'}`;
const allocateItemShipping = order => {
  const items = order.items || [];
  const metadata = parse(order.metadata);
  const groups = metadata.deliveryCharge?.sellers;
  const total = Number(order.shipping_fee_amount ?? order.summary?.shippingFeeAmount ?? 0);
  const weights = items.map(item => shippingWeight(item) ?? Math.max(Number(item.line_total) || 0, 1));
  if (!Array.isArray(groups) || !groups.length) return allocateForItems(total, items, weights);
  // Seller shipping is never assigned to another seller's products.
  const groupAmounts = allocateMoney(total, groups.map(group => group.chargeAmount));
  const result = items.map(() => 0);
  groups.forEach((group, index) => {
    const shares = allocateForItems(groupAmounts[index], items, items.map((item, i) => groupKey(item) === groupKey(group) ? weights[i] : 0));
    shares.forEach((amount, i) => { result[i] = roundMoney(result[i] + amount); });
  });
  return result;
};
const selectedItemComponent = (order, selectedItems, amount) => {
  const items = order.items || [];
  const allocations = allocateForItems(amount, items, items.map(item => Math.max(Number(item.line_total) || 0, 0)));
  return roundMoney(selectedItems.reduce((sum, selected) => {
    const index = items.findIndex(item => String(item.id) === String(selected.orderItemId));
    return index < 0 ? sum : sum + prorateMoney(allocations[index], selected.quantity, items[index].quantity);
  }, 0));
};
module.exports = { allocateMoney, allocateItemShipping, selectedItemComponent, shippingWeight };
