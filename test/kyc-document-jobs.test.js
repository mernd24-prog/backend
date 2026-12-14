const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const { AppError } = require('../src/shared/errors/app-error');
const source = fs.readFileSync(require.resolve('../src/modules/seller/services/kyc-document.service'), 'utf8');
const sandbox = { module: { exports: {} }, Buffer, Date, Map,
  require: name => {
    if (name === 'node:crypto') return require('node:crypto');
    if (name.endsWith('app-error')) return { AppError };
    if (name.endsWith('kyc-document.model')) return { KycDocumentModel: {} };
    if (name.endsWith('storage-service')) return { storageService: {} };
    return { createQueue: () => ({}) };
  },
};
vm.runInNewContext(source, sandbox);
const { KycDocumentService } = sandbox.module.exports;
function setup() {
  const records = new Map(), jobs = new Map();
  const filter = (record, query) => Object.entries(query).every(([key, value]) => {
    if (key === 'updatedAt') return true;
    if (value?.$in) return value.$in.includes(record[key]);
    return record[key] === value;
  });
  const chain = rows => ({ select() { return this; }, limit() { return this; }, lean: async () => rows });
  const model = {
    create: async record => { records.set(record._id, { ...record }); return record; },
    findOne: query => ({ lean: async () => [...records.values()].find(record => filter(record, query)) || null }),
    find: query => chain([...records.values()].filter(record => filter(record, query))),
    findById: id => ({ select: async () => records.get(id) }),
    updateOne: async (query, update) => {
      const record = records.get(query._id);
      Object.assign(record, update.$set || {});
      Object.keys(update.$unset || {}).forEach(key => delete record[key]);
    },
  };
  let uploads = 0;
  const storage = {
    isUploadPayload: value => !!value.contentBase64,
    buildDataUri: value => ({ base64: value.contentBase64, mimeType: value.mimeType }),
    validateDocumentPayload: () => {},
    uploadDocument: async () => { uploads++; return { secure_url: 'https://storage.example/card.jpg' }; },
  };
  const queue = { add: async (name, data, opts) => jobs.set(opts.jobId, { data, opts, attemptsMade: 0 }), getJob: async id => jobs.get(id) };
  return { service: new KycDocumentService({ model, storage, queueFactory: () => queue }), records, jobs, storage, uploads: () => uploads };
}
const payload = { panDocumentUrl: { contentBase64: Buffer.from('sample').toString('base64'), mimeType: 'image/jpeg' } };
async function stage(context) {
  const response = await context.service.stage(payload, 'seller-1');
  return response.documents.panDocumentUrl.documentId;
}
test('upload ack persists source and queues only an ID without running storage processing', async () => {
  const context = setup();
  const id = await stage(context);
  assert.equal(context.uploads(), 0);
  assert.equal(context.records.get(id).status, 'queued');
  assert.deepEqual(Object.keys(context.jobs.get(id).data), ['documentId']);
  const status = await context.service.status(id, 'seller-1');
  assert.equal(status.documentsReady, false);
  assert.ok(!JSON.stringify(status).includes('content'));
  await assert.rejects(context.service.status(id, 'other-seller'), error => error.statusCode === 404);
});
test('worker marks ready, deletes source, and KYC resolves matching owned references', async () => {
  const context = setup(); const id = await stage(context);
  await context.service.process(context.jobs.get(id));
  assert.equal(context.uploads(), 1);
  assert.equal(context.records.get(id).content, undefined);
  const state = await context.service.status(id, 'seller-1');
  assert.equal(state.status, 'ready');
  const docs = await context.service.resolveReferences({ panDocumentUrl: { documentId: id } }, 'seller-1');
  assert.equal(docs.panDocumentUrl, 'https://storage.example/card.jpg');
  await context.service.process(context.jobs.get(id));
  assert.equal(context.uploads(), 1);
});
test('KYC rejects pending, wrong-owner and wrong-field references', async () => {
  const context = setup(); const id = await stage(context);
  await assert.rejects(context.service.resolveReferences({ panDocumentUrl: { documentId: id } }, 'seller-1'), error => error.statusCode === 409);
  await assert.rejects(context.service.resolveReferences({ panDocumentUrl: { documentId: id } }, 'other-seller'), error => error.statusCode === 400);
  await context.service.process(context.jobs.get(id));
  await assert.rejects(context.service.resolveReferences({ aadhaarFrontUrl: { documentId: id } }, 'seller-1'), error => error.statusCode === 400);
});
test('transient worker failure retains source; exhausted retry fails and deletes source', async () => {
  const context = setup(); const id = await stage(context);
  context.storage.uploadDocument = async () => { throw Error('storage unavailable'); };
  const job = context.jobs.get(id);
  await assert.rejects(context.service.process(job));
  assert.equal(context.records.get(id).status, 'queued');
  assert.ok(context.records.get(id).content);
  job.attemptsMade = 2;
  await assert.rejects(context.service.process(job));
  assert.equal(context.records.get(id).status, 'failed');
  assert.equal(context.records.get(id).content, undefined);
  assert.ok(!JSON.stringify(await context.service.status(id, 'seller-1')).includes('storage unavailable'));
});
test('dispatcher recovers a staged document whose enqueue was interrupted', async () => {
  const context = setup(); const id = await stage(context);
  context.jobs.delete(id);
  await context.service.recover();
  assert.ok(context.jobs.has(id));
  assert.equal(context.uploads(), 0);
});
test('document IDs are opt-in to KYC submit validation', () => {
  const { makeKycDocumentsSchema } = require('../src/shared/validation/document-upload');
  const input = { panDocumentUrl: { documentId: require('node:crypto').randomUUID() } };
  assert.ok(makeKycDocumentsSchema(['panDocumentUrl']).validate(input).error);
  assert.equal(makeKycDocumentsSchema(['panDocumentUrl'], { allowDocumentIds: true }).validate(input).error, undefined);
});
