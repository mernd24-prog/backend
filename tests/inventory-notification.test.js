const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveNotificationContent, normalizeNotificationPayload } = require('../src/modules/notification/services/notification-content');
const { notificationIdentity } = require('../src/modules/notification/services/notification-policy');
const { renderEmailTemplate } = require('../src/modules/notification/services/email-template-catalog');
const { deliveryDecision } = require('../src/modules/notification/services/delivery-preferences');
const event = 'inventory.low_stock.v1';
const base = { sellerId: 'seller-1', productId: 'product-1', variantSku: 'blue', threshold: 5 };

test('actual zero/negative availability selects out-of-stock email; positive selects low-stock', () => {
  for (const [available, expected] of [[0, 'N058'], [-1, 'N058'], [1, 'N057'], [5, 'N057']]) {
    const payload = normalizeNotificationPayload(event, { ...base, available });
    const content = resolveNotificationContent(event, payload, 'seller');
    assert.equal(content.useCaseId, expected);
    if (expected === 'N058') {
      assert.equal(content.templateKey, 'usecase_out_of_stock');
      const mail = renderEmailTemplate({ ...content, message: content.message, recipientType: 'seller', payload });
      assert.match(mail.html, /Product out of stock/);
      assert.match(mail.html, /Review inventory and product availability/);
    }
  }
  assert.equal(resolveNotificationContent(event, { available: 0, availableStock: 3 }, 'seller').useCaseId, 'N058');
  assert.equal(resolveNotificationContent(event, { availableStock: 0 }, 'seller').useCaseId, 'N058');
});

test('low-stock cannot suppress out-of-stock; duplicate severity is scoped per seller/product/variant/day', () => {
  const time = Date.UTC(2026, 11, 7, 10);
  const key = (patch, at = time) => notificationIdentity(event, { ...base, available: 0, ...patch }, at);
  assert.notEqual(key({ available: 2 }), key({ available: 0 }));
  assert.equal(key({ available: 0 }), key({ available: -1 }));
  assert.notEqual(key({}), key({ variantSku: 'red' }));
  assert.notEqual(key({}), key({ productId: 'product-2' }));
  assert.notEqual(key({}), key({ sellerId: 'seller-2' }));
  assert.notEqual(key({}), key({}, time + 86400000));
});

test('inventory emails respect existing opt-out and frequency preferences', () => {
  assert.equal(deliveryDecision(null, { eventName: event, channel: 'email' }).allowed, true);
  assert.equal(deliveryDecision({ channels: { email: false } }, { eventName: event, channel: 'email' }).allowed, false);
  assert.equal(deliveryDecision({ frequency: 'never' }, { eventName: event, channel: 'email' }).allowed, false);
  assert.equal(deliveryDecision({ frequency: 'daily' }, { eventName: event, channel: 'email' }).delay, 86400000);
});
