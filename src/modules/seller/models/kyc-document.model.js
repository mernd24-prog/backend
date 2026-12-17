const { mongoose } = require('../../../infrastructure/mongo/mongo-client');
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  sellerId: { type: String, required: true, index: true },
  documentKey: { type: String, required: true },
  status: { type: String, enum: ['queued', 'processing', 'ready', 'failed'], required: true },
  content: { type: Buffer, select: false },
  mimeType: String,
  fileName: String,
  url: String,
  error: String,
  verificationStatus: { type: String, enum: ['matched', 'manual_review', 'not_required'] },
  expectedIdentity: { type: Object, select: false },
  identityResult: { type: Object, select: false },
  expiresAt: Date,
}, { timestamps: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ status: 1, updatedAt: 1 });
const KycDocumentModel = mongoose.models.KycDocument || mongoose.model('KycDocument', schema);
module.exports = { KycDocumentModel };
