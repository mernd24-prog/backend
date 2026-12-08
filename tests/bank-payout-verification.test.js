const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const path = require("node:path");

// Load the service without starting database clients or reading local credentials.
const filename = path.resolve(__dirname, "../src/modules/seller/services/bank-verification.service.js");
const localRequire = createRequire(filename);
const loaded = { exports: {} };
vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
  module: loaded,
  require(id) {
    if (id.includes("repository")) return {};
    if (id.includes("razorpayx.provider")) return {};
    if (id.includes("config/env")) return { env: {} };
    return localRequire(id);
  },
}, { filename });
const { BankVerificationService } = loaded.exports;
const { verificationFingerprint } = localRequire("../../../shared/domain/bank-verification");
const organization = { id: "org-1", bankDetails: { accountNumber: "123456789" },
  metadata: { bankVerification: { mode: "static" } } };
const beneficiary = { mode: "static", status: "verified", stage: "static_verified",
  contact_id: "cont_test123", fund_account_id: "fa_test123" };

function service({ record = beneficiary, config = {}, staticMode = true } = {}) {
  return new BankVerificationService({
    config: { mode: "test", enabled: true, mock: false, live: false, keyId: "rzp_test_example", ...config },
    staticMode, organizations: {}, provider: {},
    repository: { async find(id, fingerprint, mode) {
      assert.equal(id, organization.id);
      assert.equal(fingerprint, verificationFingerprint(organization));
      assert.equal(mode, config.mode === "live" ? "live" : "static");
      return record;
    } },
  });
}

test("test payouts reuse a verified test beneficiary for the current bank fingerprint", async () => {
  assert.equal(await service().assertPayoutVerified(organization), beneficiary);
});

test("test payouts reject missing, incomplete, failed and mock beneficiaries", async () => {
  for (const record of [null, { ...beneficiary, fund_account_id: null },
    { ...beneficiary, contact_id: null }, { ...beneficiary, status: "failed" },
    { ...beneficiary, stage: "fund_account_submitting" },
    { ...beneficiary, fund_account_id: "fa_mock_123" }]) {
    await assert.rejects(service({ record }).assertPayoutVerified(organization), /Verify the current bank account again/);
  }
});

test("test payouts reject live credentials, mock configuration and disabled static verification", async () => {
  for (const options of [{ config: { keyId: "rzp_live_example" } },
    { config: { mock: true } }, { config: { enabled: false } },
    { config: { live: true } }, { staticMode: false }]) {
    await assert.rejects(service(options).assertPayoutVerified(organization), /Test payouts require/);
  }
});

test("live payouts continue to reject static verification", async () => {
  await assert.rejects(service({ config: { mode: "live" } }).assertPayoutVerified(organization), /Complete live bank verification/);
});

test("live payouts still require live validation evidence", async () => {
  const liveOrganization = { ...organization, metadata: {} };
  await assert.rejects(service({ config: { mode: "live" }, record: null }).assertPayoutVerified(liveOrganization), /Verify the current bank account/);
  const record = { ...beneficiary, mode: "live", validation_id: "fav_live123" };
  assert.equal(await service({ config: { mode: "live" }, record }).assertPayoutVerified(liveOrganization), record);
});
