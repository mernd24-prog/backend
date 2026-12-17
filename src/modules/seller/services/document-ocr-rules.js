const { createHash } = require('node:crypto');
const { AppError } = require('../../../shared/errors/app-error');
const IDENTITY_KEYS = ['panDocumentUrl', 'aadhaarFrontUrl', 'aadhaarBackUrl'];
const hashIdentity = value => createHash('sha256').update(String(value).replace(/[^A-Z0-9]/gi, '').toUpperCase()).digest('hex');
function inspectIdentityText(text, key) {
  if (!IDENTITY_KEYS.includes(key)) return { status: 'not_required' };
  const normalized = String(text || '').toUpperCase();
  const compact = normalized.replace(/[^A-Z0-9]/g, '');
  if (key === 'panDocumentUrl') {
    const numbers = compact.match(/[A-Z]{5}\d{4}[A-Z]/g) || [];
    const authority = /INCOMETAX|PERMANENTACCOUNT|GOV(?:ERNMENT|T)OFINDIA/.test(compact);
    return { status: authority && numbers.length ? 'matched' : 'manual_review', numberHashes: numbers.map(hashIdentity), lastFourHashes: [] };
  }
  const authority = /AADHAAR|AADHAR|UIDAI|UNIQUEIDENTIFICATION|GOV(?:ERNMENT|T)OFINDIA/.test(compact);
  const numbers = [...normalized.matchAll(/(?<!\d)([2-9]\d{3})[\s-]*(\d{4})[\s-]*(\d{4})(?!\d)/g)].map(match => match[1] + match[2] + match[3]);
  const masked = [...normalized.matchAll(/(?:X|\*){4}[\s-]*(?:X|\*){4}[\s-]*(\d{4})(?!\d)/g)].map(match => match[1]);
  const details = key === 'aadhaarFrontUrl' ? /DOB|BIRTH|FEMALE|MALE|GENDER/.test(compact) : /ADDRESS|VID|PINCODE|\b[1-9]\d{5}\b/.test(normalized);
  return { status: authority && details && (numbers.length || masked.length) ? 'matched' : 'manual_review',
    numberHashes: numbers.map(hashIdentity), lastFourHashes: masked.map(hashIdentity) };
}
function assertIdentityMatches(result, key, expected = {}) {
  if (!IDENTITY_KEYS.includes(key)) return;
  const number = key === 'panDocumentUrl' ? expected.panNumber : expected.aadhaarNumber;
  if (!number && !expected.numberHash) return;
  const numberHash = expected.numberHash || hashIdentity(number);
  const lastFourHash = expected.lastFourHash || hashIdentity(String(number).slice(-4));
  const full = result?.numberHashes || [];
  const masked = result?.lastFourHashes || [];
  if ((full.length && !full.includes(numberHash)) ||
      (!full.length && masked.length && !masked.includes(lastFourHash))) {
    const message = `${key === 'panDocumentUrl' ? 'PAN' : 'Aadhaar'} document number does not match the number entered in the form.`;
    throw new AppError(message, 422, { fields: [{ field: key, message }] }, 'DOCUMENT_IDENTITY_MISMATCH');
  }
}
module.exports = { IDENTITY_KEYS, hashIdentity, inspectIdentityText, assertIdentityMatches };
