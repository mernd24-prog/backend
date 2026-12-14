const assert = require('node:assert/strict');
const { test } = require('node:test');
const sharp = require('sharp');
const { optimizeDocumentImage } = require('../src/shared/storage/document-image');

test('large images are resized, compressed and rotated with valid output metadata', async () => {
  const buffer = await sharp({ create: { width: 3600, height: 2400, channels: 3, background: '#eeeeee' } }).png({ compressionLevel: 0 }).toBuffer();
  const result = await optimizeDocumentImage({ mimeType: 'image/png', base64: buffer.toString('base64') });
  const output = Buffer.from(result.base64, 'base64');
  const metadata = await sharp(output).metadata();
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(metadata.width, 2400);
  assert.equal(metadata.height, 1600);
  assert.ok(output.length < buffer.length);
  assert.ok(result.dataUri.startsWith('data:image/jpeg;base64,'));
});
test('PDF stays byte-for-byte unchanged', async () => {
  const pdf = { mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.7').toString('base64') };
  assert.equal(await optimizeDocumentImage(pdf), pdf);
});
test('corrupt and low resolution images are rejected', async () => {
  await assert.rejects(optimizeDocumentImage({ mimeType: 'image/jpeg', base64: 'aW52YWxpZA==' }), /readable/);
  const tiny = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
  await assert.rejects(optimizeDocumentImage({ mimeType: 'image/png', base64: tiny.toString('base64') }), /readable/);
});
test('already compact images are retained when recompression would increase size', async () => {
  const buffer = await sharp({ create: { width: 600, height: 400, channels: 3, background: '#fff' } }).webp({ quality: 80 }).toBuffer();
  const original = { mimeType: 'image/webp', base64: buffer.toString('base64') };
  assert.equal(await optimizeDocumentImage(original), original);
});

test('document batches upload concurrently with at most two active storage requests', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const source = fs.readFileSync(require.resolve('../src/shared/storage/storage-service'), 'utf8');
  const body = source.slice(source.indexOf('  async uploadKycDocuments('), source.indexOf('\n}\n\nconst storageService'));
  const Service = vm.runInNewContext(`(class { ${body} })`, { sanitizePathSegment: value => value });
  const service = new Service();
  let active = 0, maxActive = 0;
  service.isUploadPayload = value => typeof value === 'object';
  service.uploadDocument = async (value, options) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { secure_url: `https://example.com/${options.documentKey}` };
  };
  const result = await service.uploadKycDocuments({ front: {}, back: {}, pan: {}, existing: 'https://example.com/existing' });
  assert.equal(maxActive, 2);
  assert.equal(result.pan, 'https://example.com/pan');
  assert.equal(result.existing, 'https://example.com/existing');
});
