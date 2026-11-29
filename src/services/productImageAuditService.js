const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const XLSX = require('xlsx');
const { artworkKey, loadProductArtwork } = require('./productArtworkService');
const { UPLOADS_DIR, framedPath, localUploadName, readFrameAlias } = require('../utils/productFrameFiles');
const { parseProductImages } = require('../utils/productImages');
const { getProductUrlParam } = require('../utils/slug');

const REPORT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ISSUE = {
  missing: 'الصورة الرئيسية غير مضافة',
  banner: 'بانر قسم أو صورة ترويجية',
  missingFile: 'الملف المحلي غير موجود',
  unreadable: 'ملف الصورة غير قابل للقراءة',
  tooSmall: 'الدقة منخفضة (أقل من 300 بكسل)',
  invalid: 'رابط الصورة غير صالح أو غير مدعوم',
  shared: 'الصورة مشتركة بين منتجات مختلفة',
  external: 'رابط خارجي يحتاج تحقق',
};

function linkToImage(source, siteUrl) {
  if (!source || /^data:/i.test(source)) return '';
  try {
    const url = new URL(source, siteUrl + '/');
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

async function inspectFile(file) {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || !info.size) return { issue: ISSUE.unreadable };
    const { width, height } = await sharp(file, { limitInputPixels: 32_000_000 }).metadata();
    if (!width || !height) return { issue: ISSUE.unreadable };
    return { width, height, issue: Math.min(width, height) < 300 ? ISSUE.tooSmall : '' };
  } catch (error) {
    return { issue: error.code === 'ENOENT' ? ISSUE.missingFile : ISSUE.unreadable };
  }
}

async function inspectImage(source, siteUrl, uploadsDir, excludes) {
  if (!source) return { issue: ISSUE.missing };
  if (excludes(source)) return { issue: ISSUE.banner };
  const name = localUploadName(source);
  if (name) {
    const original = await inspectFile(path.join(uploadsDir, name));
    if (original.issue !== ISSUE.missingFile) return original;
    const target = await readFrameAlias(uploadsDir, name);
    if (target && excludes(target)) return { issue: ISSUE.banner };
    return target ? inspectFile(framedPath(target, uploadsDir)) : original;
  }
  const link = linkToImage(source, siteUrl);
  if (!link) return { issue: ISSUE.invalid };
  const url = new URL(link);
  const localHosts = [new URL(siteUrl).hostname, 'the-vitahub.com', 'api.the-vitahub.com', 'www.the-vitahub.com'];
  if (localHosts.includes(url.hostname)) {
    const file = framedPath(url.pathname, uploadsDir);
    return file ? inspectFile(file) : { issue: ISSUE.invalid };
  }
  return /^https?:\/\//i.test(source) ? { issue: ISSUE.external, review: true } : { issue: ISSUE.invalid };
}

const productColumns = [
  ['Company', p => p.brand?.name], ['English Title', p => p.titleEn], ['Arabic Title', p => p.title],
  ['Current Price (EGP)', p => p.price], ['Arabic Description', p => p.desc], ['English Description', p => p.descEn],
  ['Arabic Features', p => p.features], ['English Features', p => p.featuresEn], ['Arabic Use', p => p.usage],
  ['English Use', p => p.usageEn], ['Arabic Warnings', p => p.warnings], ['English Warnings', p => p.warningsEn],
  ['Key Info', p => p.keyInfo], ['Arabic Keywords', p => p.seoKeywords], ['English Keywords', p => p.seoKeywordsEn],
  ['Arabic Meta Description', p => p.seoDesc], ['English Meta Description', p => p.seoDescEn],
  ['Arabic Ingredients', p => p.ingredients], ['English Ingredients', p => p.ingredientsEn],
  ['Arabic Legal Cautions', p => p.disclaimer], ['English Legal Cautions', p => p.disclaimerEn],
  ['FAQs', p => p.faqs], ['Sizes', p => p.sizes], ['Size Options & Prices', p => p.sizeOptions],
  ['Supplement Facts', p => p.supplementFacts], ['Specifications', p => p.specifications],
  ['Packaging Expiry', p => p.expiryDate], ['Quality Certifications', p => p.certifications],
  ['Dosage Calculator', p => p.dosageCalculator], ['Category', p => p.category?.name],
  ['English Category', p => p.category?.nameEn], ['English Brand', p => p.brand?.nameEn],
  ['Old Price (EGP)', p => p.oldPrice], ['Discount Type', p => p.discountType], ['Discount Value', p => p.discountValue],
  ['Tag', p => p.tag], ['Product ID', p => p.id], ['Category ID', p => p.categoryId], ['Brand ID', p => p.brandId],
  ['Created At', p => p.createdAt], ['Updated At', p => p.updatedAt],
  ['Stored Main Image', p => p.image], ['Stored Gallery', p => p.images],
  ['Stored Image Width', p => p.imageWidth], ['Stored Image Height', p => p.imageHeight],
];

function cellValue(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value.slice(0, 32767);
  return value ?? '';
}

function makeSheet(rows, widths) {
  const sheet = XLSX.utils.aoa_to_sheet(rows.map(row => row.map(cellValue)));
  sheet['!cols'] = widths.map(wch => ({ wch }));
  sheet['!autofilter'] = { ref: sheet['!ref'] };
  return sheet;
}

async function generateProductImageAudit(prisma, { siteUrl, uploadsDir = UPLOADS_DIR }) {
  const [products, artwork] = await Promise.all([
    prisma.product.findMany({
      include: { category: { select: { name: true, nameEn: true } }, brand: { select: { name: true, nameEn: true } } },
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    }),
    loadProductArtwork(prisma, { uploadsDir }),
  ]);
  const entries = products.map(product => ({
    product,
    images: [product.image, ...parseProductImages(product.images)],
    productUrl: `${siteUrl}/product/${encodeURIComponent(getProductUrlParam(product))}`,
  }));
  const owners = new Map();
  for (const { product, images } of entries) for (const image of images) {
    const key = artworkKey(image);
    if (!key) continue;
    if (!owners.has(key)) owners.set(key, new Set());
    owners.get(key).add(product.id);
  }

  const productRows = [[
    'No.', ...productColumns.slice(0, 4).map(([title]) => title), 'Image Status', 'Image Issues',
    'Front Image URL', 'Back Image URL', 'Front Image Alt', 'Live Product URL', 'Dashboard Edit URL',
    ...productColumns.slice(4).map(([title]) => title),
  ]];
  const issueRows = [[
    'Product ID', 'English Title', 'Arabic Title', 'Category', 'Image Slot', 'Image URL',
    'Result', 'Details', 'Width', 'Height', 'Live Product URL', 'Dashboard Edit URL',
  ]];
  const checked = new Map();
  let affected = 0;
  let reviewOnly = 0;
  for (const [index, { product, images, productUrl }] of entries.entries()) {
    const editUrl = `${siteUrl}/admin?tab=products&edit=${encodeURIComponent(product.id)}`;
    const issues = [];
    for (const [slot, source] of images.entries()) {
      if (!checked.has(source)) checked.set(source, await inspectImage(source, siteUrl, uploadsDir, artwork.excludes));
      const info = checked.get(source);
      const copies = owners.get(artworkKey(source))?.size || 0;
      const reasons = info.issue ? [info.issue] : [];
      if (copies > 1 && (!info.issue || info.review)) reasons.push(ISSUE.shared);
      if (!reasons.length) continue;
      const review = !info.issue || info.review;
      const label = slot === 0 ? 'الصورة الرئيسية' : `صورة المعرض ${slot}`;
      const details = reasons.join(' / ');
      issues.push({ details: `${label} — ${details}`, review });
      issueRows.push([
        product.id, product.titleEn, product.title, product.category?.name, label,
        linkToImage(source, siteUrl), review ? 'مراجعة' : 'مشكلة', details, info.width, info.height, productUrl, editUrl,
      ]);
    }
    const hasIssue = issues.some(issue => !issue.review);
    if (hasIssue) affected++;
    else if (issues.length) reviewOnly++;
    productRows.push([
      index + 1, ...productColumns.slice(0, 4).map(([, read]) => read(product)),
      hasIssue ? 'مشكلة' : issues.length ? 'مراجعة' : 'سليمة حسب الفحص المحلي', issues.map(issue => issue.details).join('\n'),
      linkToImage(images[0], siteUrl), linkToImage(images[1], siteUrl), product.imageAlt, productUrl, editUrl,
      ...productColumns.slice(4).map(([, read]) => read(product)),
    ]);
  }

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, makeSheet(productRows, [
    7, 20, 44, 44, 19, 22, 55, 52, 52, 35, 54, 54, ...productColumns.slice(4).map(() => 33),
  ]), 'Products');
  XLSX.utils.book_append_sheet(workbook, makeSheet(issueRows, [29, 43, 43, 25, 23, 57, 16, 55, 11, 11, 55, 55]), 'Image review');
  return { buffer: XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true }), total: products.length, affected, reviewOnly };
}

module.exports = { generateProductImageAudit, REPORT_TYPE };
