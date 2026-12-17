const { randomUUID } = require('node:crypto');
const { AppError } = require('../../../shared/errors/app-error');
const { KycDocumentModel } = require('../models/kyc-document.model');
const { storageService } = require('../../../shared/storage/storage-service');
const { createQueue } = require('../../../shared/queues/queue-factory');
const { verifyDocument } = require('./document-ocr.service');
const { IDENTITY_KEYS, hashIdentity, assertIdentityMatches } = require('./document-ocr-rules');
const { logger } = require('../../../shared/logger/logger');
let queue;
const getQueue = () => queue || (queue = createQueue('kyc-documents'));
const publicStatus = record => ({ documentId: record._id, documentKey: record.documentKey,
  status: record.status, documentsReady: record.status === 'ready',
  ...(record.verificationStatus ? { verificationStatus: record.verificationStatus } : {}),
  ...(record.status === 'ready' ? { url: record.url } : {}),
  ...(record.status === 'failed' ? { message: record.error || 'Document processing failed. Please upload again.' } : {}),
});

class KycDocumentService {
  constructor({ model = KycDocumentModel, storage = storageService, queueFactory = getQueue, verify = verifyDocument } = {}) {
    this.model = model; this.storage = storage; this.queueFactory = queueFactory;
    this.verify = verify;
  }
  async stage(documents, sellerId, identity = {}) {
    const entries = Object.entries(documents || {});
    if (entries.length !== 1) throw new AppError('Upload one document per request.', 400);
    const [documentKey, value] = entries[0];
    if (!this.storage.isUploadPayload(value)) throw new AppError('A document file is required.', 400);
    const document = this.storage.buildDataUri(value);
    this.storage.validateDocumentPayload(document);
    const number = documentKey === 'panDocumentUrl' ? identity.panNumber
      : ['aadhaarFrontUrl', 'aadhaarBackUrl'].includes(documentKey) ? identity.aadhaarNumber : null;
    const record = await this.model.create({ _id: randomUUID(), sellerId: String(sellerId), documentKey,
      status: 'queued', content: Buffer.from(document.base64, 'base64'), mimeType: document.mimeType,
      fileName: document.fileName,
      ...(number ? { expectedIdentity: { numberHash: hashIdentity(number), lastFourHash: hashIdentity(String(number).slice(-4)) } } : {}),
      expiresAt: new Date(Date.now() + 7 * 86400000) });
    try {
      this.queueFactory().add('process', { documentId: record._id }, { jobId: record._id, attempts: 3,
        backoff: { type: 'exponential', delay: 2000 } }).catch(() => {
        logger.warn({ documentId: record._id }, 'Saved document awaiting queue recovery');
      });
    } catch (error) {
      // The persisted queued record is recovered by the periodic dispatcher.
      logger.warn({ documentId: record._id }, 'Saved document awaiting queue recovery');
    }
    return { documents: { [documentKey]: publicStatus(record) } };
  }
  async status(documentId, sellerId) {
    const record = await this.model.findOne({ _id: documentId, sellerId: String(sellerId) }).lean();
    if (!record) throw new AppError('Document not found.', 404);
    return publicStatus(record);
  }
  async resolveReferences(documents, sellerId, identity = {}) {
    const entries = Object.entries(documents || {});
    const ids = entries.filter(([, value]) => value?.documentId).map(([, value]) => value.documentId);
    const urls = entries.filter(([key, value]) => IDENTITY_KEYS.includes(key) && typeof value === 'string' && /^https?:/.test(value)).map(([, value]) => value);
    if (!ids.length && !urls.length) return documents || {};
    const [idRecords, urlRecords] = await Promise.all([
      ids.length ? this.model.find({ _id: { $in: ids }, sellerId: String(sellerId) }).select('+identityResult').lean() : [],
      urls.length ? this.model.find({ url: { $in: urls }, sellerId: String(sellerId) }).select('+identityResult').lean() : [],
    ]);
    const records = [...idRecords, ...urlRecords];
    const byId = new Map(records.map(record => [record._id, record]));
    return Object.fromEntries(entries.map(([key, value]) => {
      const record = value?.documentId ? byId.get(value.documentId) : urlRecords.find(row => row.url === value);
      if (!value?.documentId && !record) return [key, value];
      if (!record || record.documentKey !== key) throw new AppError('Document does not belong to this seller or document field.', 400);
      if (record.status !== 'ready' || !record.url) throw new AppError('Documents are still processing or failed. Please check upload status.', 409,
        { documentId: record._id, status: record.status }, 'DOCUMENTS_NOT_READY');
      assertIdentityMatches(record.identityResult, key, identity);
      return [key, record.url];
    }));
  }
  async verifyInlineDocuments(documents, identity = {}) {
    // Compatibility for older clients. The current UI uses the queued endpoint
    // so OCR never runs in its upload/acknowledgement request.
    for (const [documentKey, value] of Object.entries(documents || {})) {
      if (!IDENTITY_KEYS.includes(documentKey) || !this.storage.isUploadPayload(value)) continue;
      const document = this.storage.buildDataUri(value);
      this.storage.validateDocumentPayload(document);
      const result = await this.verify({ content: Buffer.from(document.base64, 'base64'), mimeType: document.mimeType, documentKey });
      assertIdentityMatches(result, documentKey, identity);
    }
  }
  async process(job) {
    const record = await this.model.findById(job.data.documentId).select('+content +expectedIdentity');
    if (!record || record.status === 'ready' || record.status === 'failed') return;
    try {
      await this.model.updateOne({ _id: record._id }, { $set: { status: 'processing' } });
      if (!record.content?.length) throw new Error('Document source is unavailable');
      const identityResult = await this.verify({ content: record.content, mimeType: record.mimeType, documentKey: record.documentKey });
      assertIdentityMatches(identityResult, record.documentKey, record.expectedIdentity);
      const upload = await this.storage.uploadDocument({ contentBase64: record.content.toString('base64'),
        mimeType: record.mimeType, fileName: record.fileName }, {
        ownerType: 'sellers', ownerId: record.sellerId, documentKey: record.documentKey,
        folder: `ecommerce/kyc/sellers/${record.sellerId}`,
      });
      const url = upload.secure_url || upload.url;
      if (!url) throw new Error('Storage returned no URL');
      await this.model.updateOne({ _id: record._id }, {
        $set: { status: 'ready', url, verificationStatus: identityResult.status, identityResult },
        $unset: { content: 1, expectedIdentity: 1, error: 1, expiresAt: 1 },
      });
    } catch (error) {
      const invalid = error.code === 'DOCUMENT_IDENTITY_MISMATCH' || error.code === 'DOCUMENT_INVALID';
      const terminal = invalid || job.attemptsMade + 1 >= (job.opts.attempts || 1);
      await this.model.updateOne({ _id: record._id }, terminal ? {
        $set: { status: 'failed', error: invalid ? error.message : 'Document processing failed. Please upload a clear file again.', expiresAt: new Date(Date.now() + 86400000) },
        $unset: { content: 1, expectedIdentity: 1 },
      } : { $set: { status: 'queued' } });
      if (!invalid) throw error;
    }
  }
  async recover() {
    const records = await this.model.find({ status: { $in: ['queued', 'processing'] },
      updatedAt: { $lt: new Date(Date.now() - 60000) } }).select('_id').limit(50).lean();
    for (const record of records) {
      const pending = await this.queueFactory().getJob(record._id);
      if (!pending) await this.queueFactory().add('process', { documentId: record._id },
        { jobId: record._id, attempts: 3, backoff: { type: 'exponential', delay: 2000 } });
    }
    return { checked: records.length };
  }
}
const kycDocumentService = new KycDocumentService();
module.exports = { KycDocumentService, kycDocumentService };
