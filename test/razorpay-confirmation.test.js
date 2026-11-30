const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const path = require('node:path');
function providerFixture({ mock = false, status = 'captured', ...details } = {}) {
  const filename = path.resolve(__dirname, '../src/infrastructure/payments/providers/razorpay.provider.js');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const payment = { order_id: 'order_real', amount: 200000, currency: 'INR', status, ...details };
  const requireMock = name => {
    if (name === '../../../config/env') return { env: { razorpay: { mock, live: !mock } } };
    if (name === '../razorpay-client') return {
      verifyRazorpaySignature: () => true,
      getRazorpayClient: () => ({ payments: { fetch: async () => payment } }),
    };
    return localRequire(name);
  };
  vm.runInNewContext(`(function(require,module,exports){${fs.readFileSync(filename, 'utf8')}\n})`)(requireMock, module, module.exports);
  return new module.exports.RazorpayProvider();
}
const payload = { razorpayOrderId: 'order_real', razorpayPaymentId: 'pay_real', amount: 2000, currency: 'INR' };
test('only actual gateway capture produces captured verification', async () => {
  assert.equal((await providerFixture().verifyPayment(payload)).status, 'captured');
  assert.equal((await providerFixture({ status: 'authorized' }).verifyPayment(payload)).status, 'authorized');
  assert.equal((await providerFixture({ status: 'failed' }).verifyPayment(payload)).status, 'failed');
});
test('mock verification cannot confirm customer payment', async () => {
  await assert.rejects(providerFixture({ mock: true }).verifyPayment(payload), /not been confirmed/);
});
for (const details of [{ order_id: 'another_order' }, { amount: 1 }, { currency: 'USD' }]) {
  test(`reject mismatched gateway details ${JSON.stringify(details)}`, async () => {
    await assert.rejects(providerFixture(details).verifyPayment(payload), /do not match/);
  });
}
test('created gateway payment remains pending', async () => {
  await assert.rejects(providerFixture({ status: 'created' }).verifyPayment(payload), /pending/);
});
