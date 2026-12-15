const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

// Load business rules without opening database/provider connections or reading secrets.
function load(relativePath, overrides) {
  const filename = path.resolve(__dirname, relativePath);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module, exports: module.exports, Date, Buffer,
    require: (name) => Object.hasOwn(overrides, name) ? overrides[name] : localRequire(name),
  }, { filename });
  return module.exports;
}

const { BankVerificationService } = load("../src/modules/seller/services/bank-verification.service.js", {
  "../repositories/bank-verification.repository": { BankVerificationRepository: class {} },
  "../repositories/seller-organization.repository": { SellerOrganizationRepository: class {} },
  "../../../infrastructure/payouts/providers/razorpayx.provider": { RazorpayXPayoutProvider: class {} },
  "../../../config/env": { env: { razorpayX: {}, staticBankVerification: false } },
});
const onboarding = load("../src/shared/domain/seller-onboarding.js", {
  "../../config/env": { env: { staticBankVerification: false } },
});
const { verificationFingerprint } = require("../src/shared/domain/bank-verification");

function setup() {
  const organization = {
    id: "org-1", sellerId: "seller-1", kycStatus: "verified", legalBusinessName: "Example Business", pan: "ABCDE1234F",
    bankDetails: { accountHolderName: "Example Business", accountNumber: "12345678901", ifscCode: "ABCD0123456", bankName: "Example Bank" },
    documents: { bankProofUrl: "https://example.test/bank-proof.pdf" },
  };
  const records = [];
  const repository = {
    withLock: async (_, callback) => callback(),
    find: async (org, fingerprint, mode) => records.find(r => r.organization_id === org && r.bank_fingerprint === fingerprint && r.mode === mode),
    create: async (seller, org, fingerprint, mode) => {
      const record = { id: `record-${records.length}`, seller_id: seller, organization_id: org, bank_fingerprint: fingerprint, mode };
      records.push(record); return record;
    },
    update: async (id, patch) => Object.assign(records.find(r => r.id === id), patch),
    publishResult: async () => {},
  };
  const provider = new Proxy({}, { get: () => () => { throw new Error("Manual onboarding must not call a live provider"); } });
  const service = new BankVerificationService({ repository, organizations: {
    findById: async () => organization, listBySeller: async () => [organization],
  }, provider, config: { mode: "disabled", enabled: false, live: false, mock: false }, staticMode: false });
  return { service, organization, records, actor: { userId: "seller-1" } };
}

test("manual proof submission works with provider disabled and survives a status reload", async () => {
  const { service, actor, organization, records } = setup();
  const result = await service.submitManual({ organizationId: organization.id }, actor);
  assert.equal(result.mode, "manual");
  assert.equal(result.status, "review_required");
  assert.equal((await service.status({}, actor)).stage, "manual_submitted");
  await service.submitManual({}, actor);
  assert.equal(records.length, 1);
});

test("manual submission requires proof and the owning seller", async () => {
  const { service, actor, organization } = setup();
  delete organization.documents.bankProofUrl;
  await assert.rejects(service.submitManual({}, actor), { code: "BANK_PROOF_REQUIRED" });
  await assert.rejects(service.submitManual({ organizationId: organization.id }, { userId: "another-seller" }), /Save your business/);
});

test("pending manual proof permits submission but cannot pass admin approval or live payouts", async () => {
  const { service, actor, organization } = setup();
  await service.submitManual({}, actor);
  const record = await service.assertOnboardingVerified(organization, { allowPendingManual: true });
  assert.equal(record.status, "review_required");
  await assert.rejects(service.assertOnboardingVerified(organization), /Verify the current bank/);
  await assert.rejects(service.assertPayoutVerified(organization), /Verify the current bank/);
});

test("admin ownership review enables onboarding approval without live verification", async () => {
  const { service, actor, organization } = setup();
  await service.submitManual({}, actor);
  await assert.rejects(service.review({ action: "manual_approve", note: "short" }, actor.userId, { userId: "admin-1" }), /review note/);
  const result = await service.review({ action: "manual_approve", note: "Reviewed bank proof and account ownership" }, actor.userId, { userId: "admin-1" });
  assert.equal(result.status, "verified");
  const approved = await service.assertOnboardingVerified(organization);
  assert.equal(approved.reviewed_by, "admin-1");
  assert.equal(approved.stage, "manual_reviewed");
  organization.metadata = { bankVerification: { mode: "manual" } };
  await assert.rejects(service.assertPayoutVerified(organization), /Complete live bank verification/);
});

test("bank or legal identity changes cannot reuse a manual approval", async () => {
  const { service, actor, organization } = setup();
  await service.submitManual({}, actor);
  await service.review({ action: "manual_approve", note: "Reviewed current bank proof and ownership" }, actor.userId, { userId: "admin-1" });
  const previous = verificationFingerprint(organization);
  organization.legalBusinessName = "Different Business";
  assert.notEqual(verificationFingerprint(organization), previous);
  await assert.rejects(service.assertOnboardingVerified(organization, { allowPendingManual: true }), /Verify the current bank/);
  assert.equal((await service.status({}, actor)).status, "not_submitted");
});

test("admin can approve previously uploaded proof without a manual submission record", async () => {
  const { service, organization, records, actor } = setup();
  const approved = await service.review({ action: "manual_approve", note: "Checked uploaded cheque and account ownership" }, actor.userId, { userId: "admin-1" });
  assert.equal(approved.status, "verified");
  assert.equal(records.length, 1);
  assert.equal(records[0].reviewed_by, "admin-1");
  assert.equal((await service.assertOnboardingVerified(organization)).mode, "manual");
});

test("admin approval without proof or a meaningful note cannot create evidence", async () => {
  const { service, organization, records, actor } = setup();
  await assert.rejects(service.review({ action: "manual_approve", note: "short" }, actor.userId, { userId: "admin-1" }), /review note/);
  delete organization.documents.bankProofUrl;
  await assert.rejects(service.review({ action: "manual_approve", note: "Checked ownership document" }, actor.userId, { userId: "admin-1" }), /proof is missing/);
  assert.equal(records.length, 0);
});

test("live approval path remains available and still requires provider evidence", async () => {
  const { service, organization, records } = setup();
  records.push({ id: "live-1", organization_id: organization.id, bank_fingerprint: verificationFingerprint(organization), mode: "live", status: "verified", fund_account_id: "fa_real", validation_id: "fav_real" });
  assert.equal((await service.assertOnboardingVerified(organization)).id, "live-1");
  delete records[0].validation_id;
  await assert.rejects(service.assertOnboardingVerified(organization), /Verify the current bank/);
});

test("pending manual review completes the bank step but stays under review", () => {
  const checklist = { profileCompleted: true, kycSubmitted: true, bankLinked: true, billingAddressCompleted: true, documentsSubmitted: true, bankReviewPending: true };
  assert.equal(onboarding.getSellerOnboardingStatus(checklist, "verified"), "under_review");
  assert.equal(onboarding.getSellerOnboardingStatus({ ...checklist, bankReviewPending: false }, "verified"), "ready_for_go_live");
  const calculated = onboarding.makeSellerOnboardingChecklist({ sellerProfile: {
    bankDetails: setup().organization.bankDetails,
    bankVerificationStatus: "submitted",
    bankVerification: { mode: "manual", status: "review_required", stage: "manual_submitted" },
  } });
  assert.equal(calculated.bankLinked, true);
  assert.equal(calculated.bankReviewPending, true);
});

test("SQL publication keeps submission pending and marks only admin-reviewed proof verified", async () => {
  const { organization } = setup();
  let patch;
  const org = { id: organization.id, seller_id: organization.sellerId,
    bank_details: organization.bankDetails, legal_business_name: organization.legalBusinessName,
    pan: organization.pan, kyc_status: "verified", metadata: {}, bank_verification_status: "submitted" };
  const trx = () => ({
    where() { return this; }, forUpdate() { return this; },
    first: async () => org,
    update: async (value) => { patch = value; },
  });
  trx.raw = (sql, bindings) => ({ sql, bindings });
  trx.fn = { now: () => new Date() };
  const { BankVerificationRepository } = load("../src/modules/seller/repositories/bank-verification.repository.js", {
    "../../../infrastructure/postgres/postgres-client": { knex: { transaction: async callback => callback(trx) }, postgresPool: {} },
    "../../user/models/user.model": { UserModel: {} },
    "../../../contracts/events/event": { makeEvent: () => ({}) },
    "../../../infrastructure/postgres/outbox.repository": { OutboxRepository: class { async enqueue() {} } },
  });
  const repository = new BankVerificationRepository();
  const record = { id: "manual-1", seller_id: organization.sellerId, organization_id: organization.id,
    bank_fingerprint: verificationFingerprint(organization), mode: "manual", status: "review_required", stage: "manual_submitted" };
  await repository.publishResult(record);
  assert.equal(patch.bank_verification_status, "submitted");
  assert.equal(JSON.parse(patch.metadata.bindings[0]).bankVerification.stage, "manual_submitted");
  await repository.publishResult({ ...record, status: "verified", stage: "manual_reviewed", reviewed_by: "admin-1" });
  assert.equal(patch.bank_verification_status, "verified");
  const metadata = JSON.parse(patch.metadata.bindings[0]);
  assert.equal(metadata.bankAdminApproval.verificationId, record.id);
  assert.equal(metadata.bankAdminApproval.approvedBy, "admin-1");
  patch = null;
  org.kyc_status = "rejected";
  await repository.publishResult({ ...record, status: "verified", stage: "manual_reviewed", reviewed_by: "admin-1" });
  assert.equal(patch, null, "old approval cannot override rejected KYC");
  org.kyc_status = "verified";
  org.metadata = { bankApprovalRevokedAt: "2021-01-01T00:00:00Z" };
  await repository.publishResult({ ...record, status: "verified", stage: "manual_reviewed", reviewed_by: "admin-1", verified_at: "2020-01-01T00:00:00Z" });
  assert.equal(patch, null, "old approval cannot override a later reset");
});

test("repeating an already approved manual review republishes organization approval metadata", async () => {
  const { service, actor } = setup();
  let publications = 0;
  service.repository.publishResult = async () => { publications += 1; };
  const payload = { action: "manual_approve", note: "Reviewed uploaded proof and ownership" };
  await service.review(payload, actor.userId, { userId: "admin-1" });
  await service.review(payload, actor.userId, { userId: "admin-1" });
  assert.equal(publications, 2);
});


test("admin bank approval requires approved KYC without changing manual submission", async () => {
  const { service, actor, organization, records } = setup();
  organization.kycStatus = "rejected";
  await service.submitManual({}, actor);
  assert.equal(records[0].stage, "manual_submitted");
  await assert.rejects(service.review({ action: "manual_approve", note: "Reviewed account ownership" }, actor.userId, { userId: "admin-1" }), /KYC must be verified/);
  assert.equal(records[0].status, "review_required");
});

test("a reset bank approval requires a fresh admin decision", async () => {
  const { service, actor, organization, records } = setup();
  await service.review({ action: "manual_approve", note: "Reviewed account ownership" }, actor.userId, { userId: "admin-1" });
  records[0].verified_at = new Date("2020-01-01");
  organization.metadata = { bankApprovalRevokedAt: "2021-01-01T00:00:00Z" };
  await service.review({ action: "manual_approve", note: "Reviewed proof again after reset" }, actor.userId, { userId: "admin-2" });
  assert.equal(records[0].reviewed_by, "admin-2");
  assert.ok(records[0].verified_at > new Date(organization.metadata.bankApprovalRevokedAt));
});
