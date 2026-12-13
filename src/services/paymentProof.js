const sharp = require('sharp');

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_STORED_BYTES = 200 * 1024;
const IMAGE_OPTIONS = { limitInputPixels: 24_000_000 };

async function compressPaymentProof(input) {
  try {
    if (!Buffer.isBuffer(input) || input.length > MAX_UPLOAD_BYTES) throw new Error();
    const metadata = await sharp(input, IMAGE_OPTIONS).metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages || 1) > 1) {
      throw new Error();
    }
    for (const { size, quality } of [
      { size: 1600, quality: 84 },
      { size: 1440, quality: 72 },
      { size: 1200, quality: 64 },
    ]) {
      const image = await sharp(input, IMAGE_OPTIONS)
        .rotate()
        .flatten({ background: '#ffffff' })
        .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true })
        .webp({ quality })
        .toBuffer();
      if (image.length <= MAX_STORED_BYTES) return image;
    }
  } catch {
    // Reject invalid or unsupported uploads using the same customer-facing error.
  }
  throw Object.assign(new Error('ارفع صورة JPG أو PNG أو WebP واضحة بحجم لا يتجاوز 8 ميجابايت.'), { status: 400 });
}

function isValidProofDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) {
    return false;
  }
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

module.exports = { MAX_UPLOAD_BYTES, MAX_STORED_BYTES, compressPaymentProof, isValidProofDate };
