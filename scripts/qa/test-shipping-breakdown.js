// Exercise the actual calculator with isolated settings/profile adapters. No DB or providers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.resolve(__dirname, '../../src/modules/seller/services/seller-charge-settings.service.js');
const stubProfiles = { assertProfileBelongsToSeller() {}, checkPincodeAgainstProfile() { return { allowed: true }; } };
const sandbox = { module: { exports: {} }, require(id) {
  if (id.endsWith('/shipping-breakdown')) return require('../../src/shared/domain/shipping-breakdown');
  if (id.endsWith('/postgres-client')) return { knex() { throw new Error('Unexpected DB access'); } };
  if (id.endsWith('/app-error')) return { AppError: class extends Error {} };
  if (id.endsWith('/shipping-profiles.service')) return { ShippingProfilesService: class { constructor() { return stubProfiles; } } };
  throw new Error(`Unexpected import: ${id}`);
} };
vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
const { SellerChargeSettingsService } = sandbox.module.exports;
const item = (productId, sellerId, charge, quantity = 1, shipping = {}) => ({ productId, sellerId, title: productId, quantity, lineTotal: quantity * 200, shipping: { ...(charge == null ? {} : { shippingCharge: charge }), ...shipping } });
async function quote(items, delivery = {}, profiles = new Map()) {
  const service = new SellerChargeSettingsService();
  service.getSettingsMap = async groups => new Map(groups.map(g => [service.scopeKey(g.sellerId, g.organizationId), service.withSellerId(g.sellerId, { delivery }, g.organizationId)]));
  service.loadShippingProfileMap = async () => profiles;
  const result = await service.calculateDeliveryCharges(items, { postalCode: '110001' });
  assert.equal(result.amount, result.breakup.sellers.reduce((sum, seller) => sum + seller.chargeAmount, 0));
  for (const seller of result.breakup.sellers) assert.equal(Math.round(seller.chargeLines.reduce((sum, line) => sum + line.amount, 0) * 100), Math.round(seller.chargeAmount * 100));
  return result;
}
(async () => {
  let result = await quote([item('a', 's1', 100), item('b', 's1', 50), item('c', 's2', 50), item('d', 's2', null)]);
  assert.equal(result.amount, 200);
  assert.deepEqual(Array.from(result.breakup.sellers[0].chargeLines, x => x.amount), [100, 50]);
  assert.equal(result.breakup.sellers[1].chargeLines.length, 1);
  result = await quote([item('a', 's1', 100, 2), item('b', 's1', 50)]);
  assert.equal(result.amount, 250);
  assert.deepEqual(Array.from(result.breakup.sellers[0].chargeLines, x => x.amount), [200, 50]);
  result = await quote([item('a', 's1', 100), item('b', 's1', 50)], { mode: 'flat', chargeAmount: 49, handlingCharge: 10 });
  assert.equal(result.amount, 59);
  assert.equal(result.breakup.sellers[0].chargeLines[0].type, 'seller');
  const profiles = new Map([['p', { id: 'p', name: 'Shared profile', shippingCharge: 49 }]]);
  result = await quote([item('a', 's1', null, 1, { shippingProfileId: 'p' }), item('b', 's1', null, 1, { shippingProfileId: 'p' })], {}, profiles);
  assert.equal(result.amount, 49);
  assert.equal(result.breakup.sellers[0].chargeLines.length, 1);
  assert.equal(result.breakup.sellers[0].chargeLines[0].items.length, 2);
  profiles.get('p').freeShippingThreshold = 100;
  result = await quote([item('a', 's1', null, 1, { shippingProfileId: 'p' }), item('b', 's1', 50)], {}, profiles);
  assert.equal(result.amount, 50);
  assert.equal(result.breakup.sellers[0].chargeLines[0].amount, 0);
  result = await quote([item('a', 's1', 100, 1, { freeShipping: true })]);
  assert.equal(result.amount, 0);
  for (const mode of ['order', 'region']) {
    result = await quote([item('a', 's1', 100)], { mode, chargeAmount: 29 });
    assert.equal(result.amount, 29);
    assert.equal(result.breakup.sellers[0].chargeLines[0].type, 'seller');
  }
  result = await quote([item('a', 's1', 100)], { mode: 'free_over_amount', chargeAmount: 49, freeDeliveryMinOrderAmount: 100 });
  assert.equal(result.amount, 0);
  result = await quote([item('a', 's1', 100, 2, { handlingCharge: 5 })], { mode: 'product', handlingCharge: 10 });
  assert.equal(result.amount, 220);
  assert.equal(result.breakup.sellers[0].chargeLines[0].amount, 210);
  assert.equal(result.breakup.sellers[0].chargeLines[1].amount, 10);
  console.log('Shipping calculator: seller totals, quantities, flat/handling, shared profiles, mixed profiles and free thresholds passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
