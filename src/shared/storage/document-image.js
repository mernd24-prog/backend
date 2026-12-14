const sharp = require('sharp');
const { AppError } = require('../errors/app-error');

async function optimizeDocumentImage(document) {
  if (!document.mimeType.startsWith('image/')) return document;
  const input = Buffer.from(document.base64, 'base64');
  try {
    const image = sharp(input, { limitInputPixels: 40000000, animated: false, failOn: 'warning' });
    const metadata = await image.metadata();
    if (metadata.pages > 1) throw new Error('Multi-page image');
    if (metadata.width < 300 || metadata.height < 200) {
      throw new Error('Image too small');
    }
    const output = await image.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true }).toBuffer();
    if (output.length >= input.length) return document;
    const base64 = output.toString('base64');
    return { ...document, mimeType: 'image/jpeg', base64, dataUri: `data:image/jpeg;base64,${base64}` };
  } catch {
    throw new AppError('Upload a readable, single-page document image (at least 300 × 200 pixels, maximum 40 megapixels).', 400);
  }
}
module.exports = { optimizeDocumentImage };
