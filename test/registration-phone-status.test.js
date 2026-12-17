const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/modules/auth/services/auth.service'), 'utf8');
test('registration delivery records mobile verification eligibility for live SMS only, including resends', async () => {
  for (const scenario of ['sms', 'fallback', 'static']) {
    const writes = new Map();
    const Service = vm.runInNewContext(`(class { ${source.slice(source.indexOf('  async sendOtp('), source.indexOf('  async verifyOtp('))} })`, {
      process: { env: {} }, randomUUID: () => 'id', AppError: Error,
      env: { auth: { otpMode: scenario === 'static' ? 'static' : 'live', staticOtp: '123456' }, sms: { templateIds: {} } },
      ROLES: { SELLER: 'seller', BUYER: 'buyer' }, getOtpChannelOverride: () => 'sms', createOtp: () => '123456',
      SMS_TEMPLATE_KEYS: {}, logger: { info() {}, warn() {} },
      redis: { setex: async (key, ttl, value) => writes.set(key, value), del: async key => writes.delete(key) },
      sendSmsOtp: async () => { if (scenario === 'fallback') throw Error('failed'); return { requestId: 'sms-id' }; },
      eventPublisher: { publish: async () => {} }, makeEvent: () => ({}), DOMAIN_EVENTS: {},
    });
    const service = new Service();
    Object.assign(service, {
      authRepository: { findUserByEmail: async () => null, findUserByPhone: async () => null },
      getSignupRoleLabel: () => 'Seller', assertAndConsumeDailyOtpQuota: async () => 'quota',
      makeOtpKey: () => 'otp-key', sendOtpEmail: async () => ({ requestId: 'email-id' }),
    });
    // Simulate a previous SMS delivery; a resend/fallback must overwrite it.
    writes.set('otp-key:delivery', JSON.stringify({ phoneVerified: true }));
    await service.sendOtp({ email: 'seller@example.com', mobile: '9876543210', role: 'seller', purpose: 'registration' });
    const delivery = JSON.parse(writes.get('otp-key:delivery'));
    assert.equal(delivery.phoneVerified, scenario === 'sms');
    assert.equal(delivery.phone, '9876543210');
  }
});
