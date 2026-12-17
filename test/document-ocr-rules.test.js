const { test } = require('node:test');
const assert = require('node:assert/strict');
const { inspectIdentityText, assertIdentityMatches } = require('../src/modules/seller/services/document-ocr-rules');

test('readable front and back require their own document details', () => {
  const front = inspectIdentityText('Government of India DOB Female 2345 6789 0123', 'aadhaarFrontUrl');
  assert.equal(front.status, 'matched');
  assertIdentityMatches(front, 'aadhaarFrontUrl', { aadhaarNumber: '234567890123' });
  assert.throws(() => assertIdentityMatches(front, 'aadhaarFrontUrl', { aadhaarNumber: '345678901234' }), error => error.code === 'DOCUMENT_IDENTITY_MISMATCH');
  assert.equal(inspectIdentityText('UIDAI Address Example Road 2345 6789 0123', 'aadhaarBackUrl').status, 'matched');
  assert.equal(inspectIdentityText('UIDAI DOB Female 2345 6789 0123', 'aadhaarBackUrl').status, 'manual_review');
});
test('unreadable text is manual review rather than verified or rejected', () => {
  const result = inspectIdentityText('Unreadable heading', 'aadhaarFrontUrl');
  assert.equal(result.status, 'manual_review');
  assertIdentityMatches(result, 'aadhaarFrontUrl', { aadhaarNumber: '234567890123' });
});
test('PAN and masked Aadhaar retain matching enforcement without storing OCR text', () => {
  const pan = inspectIdentityText('INCOME TAX DEPARTMENT ABCDE1234F', 'panDocumentUrl');
  assertIdentityMatches(pan, 'panDocumentUrl', { panNumber: 'ABCDE1234F' });
  assert.throws(() => assertIdentityMatches(pan, 'panDocumentUrl', { panNumber: 'ZYXWV9876A' }));
  assert.ok(!JSON.stringify(pan).includes('ABCDE1234F'));
  const masked = inspectIdentityText('UIDAI DOB Female XXXX XXXX 0123', 'aadhaarFrontUrl');
  assert.equal(masked.status, 'matched');
  assertIdentityMatches(masked, 'aadhaarFrontUrl', { aadhaarNumber: '234567890123' });
  assert.throws(() => assertIdentityMatches(masked, 'aadhaarFrontUrl', { aadhaarNumber: '345678901234' }));
});
