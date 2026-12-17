const sharp = require('sharp');
const { IDENTITY_KEYS, inspectIdentityText } = require('./document-ocr-rules');

// One reusable OCR worker keeps model loading out of API requests and bounds CPU.
let worker;
let tail = Promise.resolve();
async function withWorker(operation) {
  const task = tail.then(async () => {
    if (!worker) {
      const { createWorker } = require('tesseract.js');
      const { langPath } = require('@tesseract.js-data/eng');
      worker = await createWorker('eng', 1, { langPath, cacheMethod: 'none' });
    }
    let timer;
    try {
      return await Promise.race([operation(worker), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Document OCR timed out')), 45000);
      })]);
    } catch (error) {
      await worker.terminate().catch(() => {});
      worker = null;
      throw error;
    } finally { clearTimeout(timer); }
  });
  tail = task.catch(() => {});
  return task;
}
async function imageText(buffer, key, ocr) {
  const image = await sharp(buffer, { limitInputPixels: 40000000 }).rotate()
    .resize({ width: 2400, height: 2400, fit: 'inside' }).flatten({ background: '#fff' }).grayscale().normalize().png().toBuffer();
  const read = async (input, mode) => {
    await ocr.setParameters({ tessedit_pageseg_mode: mode });
    return (await ocr.recognize(input, { rotateAuto: true })).data.text;
  };
  const text = await read(image, '11');
  if (inspectIdentityText(text, key).status === 'matched') return text;
  const retry = await read(image, '6');
  if (inspectIdentityText(retry, key).status === 'matched') return retry;
  if (key !== 'aadhaarFrontUrl') return `${text}\n${retry}`;
  const { width, height } = await sharp(image).metadata();
  const parts = [];
  for (const [x, y, w, h] of [[0, 0, 1, .28], [.27, .2, .73, .4], [.15, .68, .65, .22]]) {
    const region = await sharp(image).extract({ left: Math.floor(width * x), top: Math.floor(height * y),
      width: Math.floor(width * w), height: Math.floor(height * h) }).png().toBuffer();
    parts.push(await read(region, '6'));
  }
  const regional = parts.join('\n');
  return inspectIdentityText(regional, key).status === 'matched' ? regional : `${text}\n${retry}\n${regional}`;
}
async function verifyDocument({ content, mimeType, documentKey }) {
  if (!IDENTITY_KEYS.includes(documentKey)) return { status: 'not_required' };
  return withWorker(async ocr => {
    if (mimeType !== 'application/pdf') return inspectIdentityText(await imageText(content, documentKey, ocr), documentKey);
    const canvas = require('@napi-rs/canvas');
    for (const name of ['DOMMatrix', 'ImageData', 'Path2D']) if (!globalThis[name]) globalThis[name] = canvas[name];
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    let pdf;
    try {
      pdf = await pdfjs.getDocument({ data: new Uint8Array(content), isEvalSupported: false, disableFontFace: true,
        standardFontDataUrl: require('node:path').join(require('node:path').dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts/') }).promise;
    } catch (error) {
      if (['PasswordException', 'InvalidPDFException'].includes(error.name)) {
        error.code = 'DOCUMENT_INVALID';
        error.message = 'Upload a readable, unlocked PDF document.';
      }
      throw error;
    }
    try {
      if (pdf.numPages > 2) {
        const error = new Error('Upload a card image or PDF containing at most two pages.');
        error.code = 'DOCUMENT_INVALID';
        throw error;
      }
      let text = '';
      for (let index = 1; index <= pdf.numPages; index++) {
        const page = await pdf.getPage(index);
        const viewport = page.getViewport({ scale: 1 });
        const scaled = page.getViewport({ scale: Math.min(2, 2400 / Math.max(viewport.width, viewport.height)) });
        const image = canvas.createCanvas(Math.ceil(scaled.width), Math.ceil(scaled.height));
        // OCR the rendered page even when embedded text exists: hidden PDF text
        // alone must not decide identity matching.
        await page.render({ canvasContext: image.getContext('2d'), viewport: scaled }).promise;
        const rendered = await imageText(image.toBuffer('image/png'), documentKey, ocr);
        text += `\n${rendered}`;
      }
      return inspectIdentityText(text, documentKey);
    } finally { await pdf.destroy(); }
  });
}
async function closeDocumentOcr() {
  await tail;
  if (worker) await worker.terminate();
  worker = null;
}
module.exports = { verifyDocument, closeDocumentOcr };
