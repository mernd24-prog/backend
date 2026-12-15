const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Exercise actual stage rules in isolation from database connections.
const source = fs.readFileSync(path.join(__dirname, '../src/modules/seller/services/seller-organization.service.js'), 'utf8');
const start = source.indexOf('  buildStageReviewPatch(');
const end = source.indexOf('\n  buildSnapshot(', start);
const Rules = vm.runInNewContext(`(class { ${source.slice(start, end)} })`, {
  Date, APPROVED_STATUSES: new Set(['approved', 'active']),
  AppError: class extends Error { constructor(message, status) { super(message); this.status = status; } },
});
const rules = new Rules();
rules.assertBankDetailsComplete = () => {};
rules.validateCreatePayload = () => {};
const approved = { kycStatus: 'verified', bankVerificationStatus: 'verified', approvalStatus: 'approved', goLiveStatus: 'live' };

test('bank and store cannot skip their prerequisites', () => {
  assert.throws(() => rules.buildStageReviewPatch({ ...approved, kycStatus: 'rejected' }, { bankVerificationStatus: 'verified' }), /KYC must be verified/);
  assert.throws(() => rules.buildStageReviewPatch({ ...approved, bankVerificationStatus: 'submitted' }, { approvalStatus: 'approved' }), /KYC and bank/);
});
test('store and go-live require separate decisions', () => {
  const existing = { ...approved, approvalStatus: 'pending_review', goLiveStatus: 'pending' };
  assert.throws(() => rules.buildStageReviewPatch(existing, { approvalStatus: 'approved', goLiveStatus: 'live' }), /approved before go-live/);
  const patch = rules.buildStageReviewPatch(existing, { approvalStatus: 'approved' });
  assert.equal(patch.goLiveStatus, 'ready');
  assert.equal(rules.buildStageReviewPatch({ ...existing, ...patch }, { goLiveStatus: 'live' }).goLiveStatus, 'live');
});
test('rejecting KYC or bank invalidates later approvals', () => {
  const kyc = rules.buildStageReviewPatch(approved, { kycStatus: 'rejected' });
  assert.equal(kyc.bankVerificationStatus, 'submitted');
  assert.equal(kyc.approvalStatus, 'rejected');
  assert.equal(kyc.goLiveStatus, 'pending');
  const bank = rules.buildStageReviewPatch(approved, { bankVerificationStatus: 'rejected' });
  assert.equal(bank.approvalStatus, 'rejected');
  assert.equal(bank.goLiveStatus, 'pending');
});
test('revoking go-live preserves the completed store review', () => {
  const patch = rules.buildStageReviewPatch(approved, { goLiveStatus: 'rejected' });
  assert.equal(patch.approvalStatus, undefined);
  assert.equal(patch.goLiveApprovedAt, null);
  assert.equal(rules.buildStageReviewPatch({ ...approved, ...patch }, { goLiveStatus: 'live' }).goLiveStatus, 'live');
});

const ui = fs.readFileSync(path.join(__dirname, '../../Admin/src/pages/UserManagement/UserDetails/UserDetails.js'), 'utf8');
const actionStart = ui.indexOf('const getOrgContextActions =');
const actionEnd = ui.indexOf('// ─── main component', actionStart);
const actions = vm.runInNewContext(`${ui.slice(actionStart, actionEnd)}; getOrgContextActions`);
test('admin actions follow stage prerequisites and approval/rejection state', () => {
  const ids = org => Array.from(actions(org), action => action.id);
  assert.ok(!ids({ ...approved, kycStatus: 'rejected' }).includes('bank_approve'));
  assert.ok(!ids({ ...approved, kycStatus: 'rejected' }).includes('golive_approve'));
  assert.ok(ids({ ...approved, bankVerificationStatus: 'rejected' }).includes('bank_approve'));
  assert.ok(!ids({ ...approved, bankVerificationStatus: 'rejected' }).includes('bank_reject'));
  const verified = { ...approved, metadata: { bankVerification: { mode: 'manual', status: 'verified', stage: 'manual_reviewed' } } };
  assert.ok(!ids(verified).includes('bank_approve'));
  assert.ok(ids(verified).includes('bank_reject'));
  assert.ok(!ids(verified).includes('org_approve'));
  assert.ok(ids(verified).includes('org_reject'));
});

const lifeStart = source.indexOf('  buildLifecyclePatch(');
const lifeEnd = source.indexOf('\n  validateCreatePayload(', lifeStart);
const Lifecycle = vm.runInNewContext(`(class { ${source.slice(lifeStart, lifeEnd)} })`, {
  Date, APPROVED_STATUSES: new Set(['approved', 'active']), verificationFingerprint: () => 'same-bank',
});
const lifecycle = new Lifecycle();
lifecycle.buildVerificationEvent = () => ({ type: 'admin-review' });
lifecycle.mergeOrganizationPatch = (existing, patch) => ({ ...existing, ...patch });
test('store rejection stops live status and clears approval timestamps', () => {
  const patch = lifecycle.buildLifecyclePatch(approved, { approvalStatus: 'rejected' });
  assert.equal(patch.goLiveStatus, 'pending');
  assert.equal(patch.goLiveApprovedAt, null);
  assert.equal(patch.goLiveApprovedBy, null);
});
test('upstream reset invalidates bank evidence without deleting submitted details', () => {
  const patch = lifecycle.buildLifecyclePatch(approved, { kycStatus: 'rejected' });
  assert.ok(patch.metadata.bankApprovalRevokedAt);
  assert.equal(patch.metadata.bankAdminApproval, null);
  assert.equal(Object.hasOwn(patch, 'bankDetails'), false);
});
