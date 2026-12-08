const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { createRequire } = require("node:module");
const filename = path.resolve(__dirname, "../src/infrastructure/payouts/providers/razorpayx.provider.js");
const localRequire = createRequire(filename);
const env = { razorpayX: { enabled: true, mode: "test", keyId: "rzp_test_example", accountNumber: "source-original" } };
const loaded = { exports: {} };
vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
  module: loaded,
  require(id) {
    if (id.includes("config/env")) return { env };
    if (id.includes("logger/logger")) return { logger: { warn() {} } };
    return localRequire(id);
  },
}, { filename });
const { RazorpayXPayoutProvider } = loaded.exports;

test("payout retries preserve the exact saved provider body and key after config changes", async () => {
  const provider = new RazorpayXPayoutProvider();
  const request = { fundAccountId: "fa_test123", amount: "123.45", currency: "INR",
    referenceId: "seller-payout-1", idempotencyKey: "original-key", notes: { sellerPayoutId: "seller-payout-1" } };
  request.providerBody = provider.buildPayoutRequest(request);
  const saved = JSON.parse(JSON.stringify(request));
  const calls = [];
  provider.request = async (url, method, body, headers) => { calls.push({ body, headers }); return { id: "pout_test123" }; };
  await provider.createPayout(request);
  env.razorpayX.accountNumber = "source-changed";
  await provider.createPayout(saved);
  assert.equal(JSON.stringify(calls[0].body), JSON.stringify(calls[1].body));
  assert.equal(calls[1].body.account_number, "source-original");
  assert.equal(calls[1].body.amount, 12345);
  assert.equal(calls[1].headers["X-Payout-Idempotency"], "original-key");
});
