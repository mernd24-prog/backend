const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
// Isolate service rules from database connections and event infrastructure.
const sandbox = { module: { exports: {} }, require: (name) => name === "crypto" ? require("node:crypto") : ({ AppError: class extends Error {} }) };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/modules/referral/services/referral.service.js'), 'utf8'), sandbox);
const { ReferralService } = sandbox.module.exports;
function setup(product = { price: 1500 }) {
  const saved = [];
  const referralRepository = {
    getProductForPool: async () => product,
    upsertProductAmount: async (payload) => { saved.push(payload); return payload; },
    listProductAmountsForItems: async () => [{productId:'p', amountType:'fixed_amount', amountValue:1600, active:true}],
  };
  return { service: new ReferralService({referralRepository, walletService:{}}), saved };
}
const payload = {productId:'p', amountType:'fixed_amount', amountValue:1600};
test('rejects fixed pool above selling price without saving', async () => {
  const {service,saved} = setup();
  await assert.rejects(service.upsertProductAmount(payload), /cannot exceed/);
  assert.equal(saved.length,0);
});
test('uses special price and cheapest active variant', async () => {
  const {service} = setup({variants:[{price:1500,salePrice:899},{price:800},{price:1,status:'inactive'}]});
  await assert.rejects(service.upsertProductAmount({...payload,amountValue:850}), /₹800/);
  assert.equal((await service.upsertProductAmount({...payload,amountValue:800})).amountValue,800);
});
test('allows zero, equality and disabling a legacy oversized pool', async () => {
  const {service} = setup();
  for (const amountValue of [0,1500]) assert.equal((await service.upsertProductAmount({...payload,amountValue})).amountValue,amountValue);
  assert.equal((await service.upsertProductAmount({...payload,active:false})).active,false);
});
test('rejects missing, negative, nonfinite, overly precise and percentage values above 100', async () => {
  const {service} = setup();
  for (const amountValue of ['',null,undefined,-1,Infinity,NaN,1.001]) await assert.rejects(service.upsertProductAmount({...payload,amountValue}));
  await assert.rejects(service.upsertProductAmount({...payload,amountType:'percentage',amountValue:101}), /between 0 and 100/);
  assert.equal((await service.upsertProductAmount({...payload,amountType:'percentage',amountValue:100})).amountValue,100);
});
test('rejects missing products and activation without a valid price', async () => {
  await assert.rejects(setup(null).service.upsertProductAmount(payload), /not found/);
  await assert.rejects(setup({}).service.upsertProductAmount(payload), /valid selling price/);
});
test('checkout caps legacy oversized pools after a price drop, once per product', async () => {
  const {service} = setup();
  const items=[{productId:'p',quantity:2,lineTotal:3000},{productId:'p',quantity:1,lineTotal:899}];
  assert.equal(await service.calculateReferralPoolWithProductAmounts(items,{},3899),1500);
  assert.equal(await service.calculateReferralPoolWithProductAmounts(items.slice(1),{},899),899);
  assert.equal(await service.calculateReferralPoolWithProductAmounts(items,{},500),500);
});

test('new or cleared configuration generates SAM plus four digits', async () => {
  for (const rule of [null, {}]) {
    const service = new ReferralService({ walletService: {}, referralRepository: {
      getActiveCommissionRule: async () => rule,
      getReferralCodeByCode: async () => null,
      findReferrerByCode: async () => null,
    }});
    const code = await service.makeUniqueCode();
    assert.match(code, /^SAM[0-9]{4}$/);
    assert.equal(await service.validateConfiguredCode(code), code);
    await assert.rejects(service.validateConfiguredCode('SAMABCD'));
    await assert.rejects(service.validateConfiguredCode('SAM12345'));
    await assert.rejects(service.validateConfiguredCode('REF1234'));
  }
});
test('preserves custom prefixes, lengths, character sets and optional empty prefix', async () => {
  for (const [prefix, length, charset, pattern] of [
    ['SHOP', 8, 'alphabetic', /^SHOP[A-Z]{8}$/],
    ['REF', 6, 'alphanumeric', /^REF[A-Z0-9]{6}$/],
    ['', 4, 'numeric', /^[0-9]{4}$/],
  ]) {
    const service = new ReferralService({ walletService: {}, referralRepository: {
      getActiveCommissionRule: async () => ({referralCodePrefix:prefix,referralCodeRandomLength:length,referralCodeCharacterSet:charset}),
      getReferralCodeByCode: async () => null,
      findReferrerByCode: async () => null,
    }});
    const code = await service.makeUniqueCode();
    assert.match(code, pattern);
    assert.equal(await service.validateConfiguredCode(code), code);
  }
});
test('code collisions cannot generate codes outside the configured format', async () => {
  let attempts = 0;
  const service = new ReferralService({ walletService: {}, referralRepository: {
    getActiveCommissionRule: async () => null,
    getReferralCodeByCode: async () => { attempts++; return {}; },
    findReferrerByCode: async () => null,
  }});
  await assert.rejects(service.makeUniqueCode(), /increase the random character length/);
  assert.equal(attempts, 10);
});
