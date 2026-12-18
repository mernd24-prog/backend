// References only: amounts are supplied by the existing shipping calculator.
const shippingItemReference = (item = {}) => ({
  productId: String(item.productId || ''),
  variantId: String(item.variantId || ''),
  variantSku: String(item.variantSku || ''),
  title: item.title || item.productTitle || 'Product',
  quantity: Number(item.quantity || 1),
});

const completeShippingBreakdown = (total, lines = []) => {
  const remainder = Math.round((Number(total) - lines.reduce((sum, line) => sum + Number(line.amount || 0), 0)) * 100) / 100;
  return remainder > 0 ? [...lines, { type: 'seller', label: 'Seller delivery and handling', amount: remainder }] : lines;
};
module.exports = { shippingItemReference, completeShippingBreakdown };
