const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
// Isolate actual service methods from database, Redis and delivery providers.
const source = fs.readFileSync(require.resolve('../src/modules/auth/services/auth.service'), 'utf8');
const method = (name, next) => source.slice(source.indexOf(`  async ${name}(`), source.search(new RegExp(`  (?:async )?${next}\\(`)));
function setup({ expired = false, invalid = false } = {}) {
  const calls = [], logs = [];
  let release;
  const walletReady = new Promise(resolve => { release = resolve; });
  const data = { email: 'seller@example.com', phone: '9876543210', password: 'secret', role: 'seller', profile: { firstName: 'Example' } };
  const Service = vm.runInNewContext(`(class { ${method('verifyRegistration', 'getAuthStatus')} ${method('makeOnboardingResponse', 'sanitizeAuthUser')} })`, {
    performance, ROLES: { SELLER: 'seller' }, AppError: Error,
    redis: { get: async () => expired ? null : JSON.stringify(data), del: async () => calls.push('delete') },
    hashText: async () => { calls.push('hash'); return 'hashed'; },
    makeOnboardingToken: () => 'token', logger: { info: x => logs.push(x), warn: x => logs.push(x) },
  });
  const service = new Service();
  Object.assign(service, {
    verifyOtp: async () => { calls.push('otp'); if (invalid) throw Error('Invalid OTP'); },
    assertSignupIdentityAvailable: async () => calls.push('identity'),
    normalizeSignupPhone: x => x, makeReferralCode: () => 'ref', makeInitialSellerProfile: () => ({}),
    authRepository: { createUser: async user => { calls.push('create'); assert.equal(user.passwordHash, 'hashed'); return { ...user, id: '1' }; } },
    walletService: { ensureWallet: async () => { calls.push('wallet'); await walletReady; calls.push('wallet-done'); } },
    assignDefaultRbacRole: async () => { calls.push('role'); release(); },
    referralService: { rewardReferral: async () => { assert.ok(calls.includes('wallet-done')); assert.ok(calls.includes('role')); calls.push('referral'); } },
    publishUserRegisteredEvent: async () => calls.push('event'),
    getAuthStatus: async (id, user) => { assert.equal(user.id, id); return { user: { id }, requiresOnboarding: true }; },
    getRegistrationSuccessMessage: () => 'Registered',
  });
  return { service, calls, logs };
}
test('parallel account setup preserves dependencies and reuses created user for onboarding', async () => {
  const { service, calls, logs } = setup();
  const result = await service.verifyRegistration({ email: 'seller@example.com', otp: '123456' });
  assert.equal(result.onboardingToken, 'token');
  assert.equal(result.requiresOnboarding, true);
  assert.ok(calls.indexOf('role') < calls.indexOf('wallet-done'));
  assert.ok(calls.indexOf('referral') < calls.indexOf('event'));
  assert.equal(logs[0].succeeded, true);
  for (const key of ['registrationSession', 'verifyOtp', 'identityCheck', 'passwordHash', 'createUser', 'wallet', 'assignRole', 'onboardingResponse']) assert.equal(typeof logs[0].timings[key], 'number');
  assert.ok(!JSON.stringify(logs).includes('secret'));
});
test('expired session stops before consuming OTP and logs failure', async () => {
  const { service, calls, logs } = setup({ expired: true });
  await assert.rejects(service.verifyRegistration({ email: 'seller@example.com' }), /session expired/);
  assert.deepEqual(calls, []);
  assert.equal(logs[0].succeeded, false);
});
test('invalid OTP stops before hashing or creating user', async () => {
  const { service, calls, logs } = setup({ invalid: true });
  await assert.rejects(service.verifyRegistration({ email: 'seller@example.com' }), /Invalid OTP/);
  assert.deepEqual(calls, ['otp']);
  assert.equal(logs[0].succeeded, false);
});
