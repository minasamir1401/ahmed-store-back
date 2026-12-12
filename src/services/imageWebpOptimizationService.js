const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const sharp = require('sharp');
sharp.cache({ memory: 32, files: 0, items: 32 });
const { parseProductImages } = require('../utils/productImages');
const {
  UPLOADS_DIR,
  localUploadName,
  framedPath,
  resolveUploadTarget,
  aliasPath,
  readFrameAlias,
  writeAtomic,
} = require('../utils/productFrameFiles');
const { retainUnchangedImageCache } = require('./catalogImageService');
const { invalidateCatalogCache } = require('./catalogFeedService');

const WEBP_JOB_KEY = 'image-webp-opt:v1';
const WEBP_REVIEW_KEY = 'image-webp-opt-review:v1';
const BATCH_SIZE = 40;
const LEASE_MS = 120_000;
const MAX_INPUT_PIXELS = 32_000_000;
const FRAMED_MAX_WIDTH = 1139;
const FRAMED_MAX_HEIGHT = 1381;
const GENERAL_MAX_DIM = 1600;
const WEBP_OPTIONS = { quality: 84, effort: 4, smartSubsample: true };
const SKIP_FILENAMES = new Set(['logo-header.jpg', 'logo-footer.jpg']);
const STAGES = ['product', 'category', 'brand', 'offer', 'blog', 'medicalTip', 'hero'];
const HERO_IMAGE_FIELDS = [
  'image', 'side1Image', 'side2Image',
  'prod1Image', 'prod2Image', 'prod3Image', 'prod4Image',
];
const STAGE_LABELS = {
  product: 'منتج',
  category: 'قسم',
  brand: 'براند',
  offer: 'عرض',
  blog: 'مقال',
  medicalTip: 'نصيحة طبية',
  hero: 'واجهة المتجر',
};

class WebpConversionError extends Error {}
class RecordImagesChanged extends Error {}

function publicJob(record) {
  if (!record) return { status: 'idle', revision: null, limit: BATCH_SIZE };
  const {
    status,
    revision,
    attempted,
    converted,
    totalConverted,
    skipped,
    deleted,
    bytesSaved,
    passAttempted,
    passFailed,
    failures,
    cleanupPending,
    error,
  } = JSON.parse(record.value);
  return {
    status: status === 'running' && Date.now() - new Date(record.updatedAt).getTime() > LEASE_MS ? 'interrupted' : status,
    revision,
    limit: BATCH_SIZE,
    attempted,
    converted,
    totalConverted,
    skipped,
    deleted,
    bytesSaved: bytesSaved || 0,
    passAttempted,
    passFailed,
    failures,
    cleanupPending: (cleanupPending || []).length,
    error,
  };
}

function extractFramedStem(source) {
  if (typeof source !== 'string') return null;
  const trimmed = source.trim();
  if (!trimmed) return null;
  const directMatch = trimmed.match(/^\/uploads\/product-frames\/(v[2-9]-[a-f0-9]{64})\.jpg$/);
  if (directMatch) return directMatch[1];
  try {
    const site = 'https://the-vitahub.com';
    const url = new URL(trimmed, site);
    const ownHosts = [
      site,
      'https://www.the-vitahub.com',
      'https://api.the-vitahub.com',
      process.env.SITE_URL,
      process.env.PUBLIC_API_URL,
      process.env.BACKEND_URL,
    ]
      .filter(Boolean)
      .map(value => new URL(value, site).hostname);
    if (!ownHosts.includes(url.hostname)) return null;
    const pathMatch = url.pathname.match(/^\/uploads\/product-frames\/(v[2-9]-[a-f0-9]{64})\.jpg$/);
    return pathMatch ? pathMatch[1] : null;
  } catch {
    return null;
  }
}

async function verifyWebpFile(file) {
  if (!file) throw new Error('Invalid WebP target path.');
  const info = await fs.lstat(file);
  if (!info.isFile() || info.size < 100) {
    throw new Error('The saved WebP file is empty or invalid.');
  }
  const bytes = await fs.readFile(file);
  const metadata = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  if (metadata.format !== 'webp' || !metadata.width || !metadata.height) {
    throw new Error('The saved file is not a valid WebP image.');
  }
  return { width: metadata.width, height: metadata.height, size: info.size };
}

function isConvertibleSource(source) {
  if (typeof source !== 'string') return false;
  const trimmed = source.trim();
  if (!trimmed || /^data:/i.test(trimmed)) return false;
  if (extractFramedStem(trimmed)) return true;
  const name = localUploadName(trimmed);
  if (!name) return false;
  const lower = name.toLowerCase();
  if (lower.endsWith('.webp') || SKIP_FILENAMES.has(lower)) return false;
  return true;
}

async function convertLocalImageToWebp(source, uploadsDir = UPLOADS_DIR) {
  if (typeof source !== 'string') return { skipped: true };
  const trimmed = source.trim();
  if (!trimmed || /^data:/i.test(trimmed)) return { skipped: true };

  const framedStem = extractFramedStem(trimmed);
  if (framedStem) {
    const sourceAbs = path.join(uploadsDir, 'product-frames', `${framedStem}.jpg`);
    const targetUrl = `/uploads/product-frames/${framedStem}.webp`;
    const targetAbs = path.join(uploadsDir, 'product-frames', `${framedStem}.webp`);

    const sourceInfo = await fs.lstat(sourceAbs).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });

    const existingTarget = await verifyWebpFile(targetAbs).catch(() => null);
    if (existingTarget) {
      return {
        url: targetUrl,
        width: existingTarget.width,
        height: existingTarget.height,
        oldSize: sourceInfo?.size || 0,
        newSize: existingTarget.size,
        original: sourceInfo?.isFile()
          ? {
              kind: 'framed',
              name: `${framedStem}.jpg`,
              absPath: sourceAbs,
              url: targetUrl,
              size: sourceInfo.size,
              modified: sourceInfo.mtimeMs,
              newSize: existingTarget.size,
            }
          : null,
      };
    }

    if (!sourceInfo?.isFile()) {
      throw new WebpConversionError('ملف الصورة المدمجة الأصلي غير موجود على السيرفر.');
    }

    const input = await fs.readFile(sourceAbs);
    let encoded;
    try {
      encoded = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .toColourspace('srgb')
        .resize({ width: FRAMED_MAX_WIDTH, height: FRAMED_MAX_HEIGHT, fit: 'inside', withoutEnlargement: true })
        .webp(WEBP_OPTIONS)
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new WebpConversionError('تعذر قراءة أو تحويل ملف الصورة.');
    }

    await writeAtomic(targetAbs, encoded.data);
    const verified = await verifyWebpFile(targetAbs);
    return {
      url: targetUrl,
      width: verified.width,
      height: verified.height,
      oldSize: sourceInfo.size,
      newSize: verified.size,
      original: {
        kind: 'framed',
        name: `${framedStem}.jpg`,
        absPath: sourceAbs,
        url: targetUrl,
        size: sourceInfo.size,
        modified: sourceInfo.mtimeMs,
        newSize: verified.size,
      },
    };
  }

  const origName = localUploadName(trimmed);
  if (!origName) return { skipped: true };
  const lower = origName.toLowerCase();
  if (lower.endsWith('.webp') || SKIP_FILENAMES.has(lower)) return { skipped: true };

  const sourceAbs = path.join(uploadsDir, origName);
  const sourceInfo = await fs.lstat(sourceAbs).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });

  if (!sourceInfo) {
    const aliasTarget = await readFrameAlias(uploadsDir, origName);
    if (aliasTarget) {
      const resolvedAlias = resolveUploadTarget(aliasTarget, uploadsDir);
      const verifiedAlias = resolvedAlias && resolvedAlias.endsWith('.webp')
        ? await verifyWebpFile(resolvedAlias).catch(() => null)
        : null;
      if (verifiedAlias) {
        return {
          url: aliasTarget,
          width: verifiedAlias.width,
          height: verifiedAlias.height,
          oldSize: 0,
          newSize: verifiedAlias.size,
          original: null,
        };
      }
      if (framedPath(aliasTarget, uploadsDir)?.endsWith('.jpg')) {
        return convertLocalImageToWebp(aliasTarget, uploadsDir);
      }
    }
    throw new WebpConversionError('ملف الصورة الأصلي غير موجود محليًا.');
  }

  if (!sourceInfo.isFile()) {
    throw new WebpConversionError('ملف الصورة الأصلي غير صالح.');
  }

  const input = await fs.readFile(sourceAbs);
  let metadata;
  try {
    metadata = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw new WebpConversionError('تعذر قراءة بيانات الصورة الأصلية.');
  }
  if (metadata.pages && metadata.pages > 1) {
    return { skipped: true };
  }

  const digest = createHash('sha256').update(input).digest('hex').slice(0, 12);
  const baseStem = path.parse(origName).name.replace(/-w[a-f0-9]{12}$/i, '').slice(0, 180) || 'image';
  const targetName = `${baseStem}-w${digest}.webp`;
  const targetUrl = `/uploads/${targetName}`;
  const targetAbs = path.join(uploadsDir, targetName);

  const existingTarget = await verifyWebpFile(targetAbs).catch(() => null);
  if (!existingTarget) {
    let encoded;
    try {
      encoded = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .toColourspace('srgb')
        .resize({ width: GENERAL_MAX_DIM, height: GENERAL_MAX_DIM, fit: 'inside', withoutEnlargement: true })
        .webp(WEBP_OPTIONS)
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new WebpConversionError('تعذر تحويل الصورة إلى صيغة WebP.');
    }
    await writeAtomic(targetAbs, encoded.data);
  }

  const verified = await verifyWebpFile(targetAbs);
  return {
    url: targetUrl,
    width: verified.width,
    height: verified.height,
    oldSize: sourceInfo.size,
    newSize: verified.size,
    original: {
      kind: 'upload',
      name: origName,
      absPath: sourceAbs,
      url: targetUrl,
      size: sourceInfo.size,
      modified: sourceInfo.mtimeMs,
      newSize: verified.size,
    },
  };
}

async function removeConvertedOriginals(prisma, pending, uploadsDir) {
  if (!pending.length) return { deleted: 0, bytesSaved: 0 };
  const unique = new Map(pending.map(entry => [entry.absPath, entry]));
  const candidates = [...unique.values()].map(entry => ({
    name: entry.name,
    encoded: encodeURIComponent(entry.name),
  }));

  // Keep files still referenced anywhere in active storefront content; OrderItem and User.cart are served via retired aliases.
  const inUse = await prisma.$queryRaw`
    WITH candidates AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(candidates)}::jsonb) AS items(name text, encoded text)
    ), refs AS (
      SELECT concat_ws(' ', image, images, "desc", "descEn", features, "featuresEn") AS value FROM "Product"
      UNION ALL SELECT image FROM "Category"
      UNION ALL SELECT image FROM "Brand"
      UNION ALL SELECT image FROM "Offer"
      UNION ALL SELECT concat_ws(' ', image, content, excerpt) FROM "Blog"
      UNION ALL SELECT concat_ws(' ', image, content, "contentEn") FROM "MedicalTip"
      UNION ALL SELECT concat_ws(' ', image, "side1Image", "side2Image", "prod1Image", "prod2Image", "prod3Image", "prod4Image", slides) FROM "Hero"
      UNION ALL SELECT value FROM "Setting" WHERE key NOT IN (${WEBP_JOB_KEY}, ${WEBP_REVIEW_KEY}, 'product-frame:v2', 'product-frame-review:v1')
    )
    SELECT DISTINCT candidates.name FROM refs JOIN candidates
    ON strpos(lower(refs.value), lower(candidates.name)) > 0
    OR strpos(lower(refs.value), lower(candidates.encoded)) > 0
  `;
  const referenced = new Set(inUse.map(row => row.name));

  let deleted = 0;
  let bytesSaved = 0;
  for (const entry of unique.values()) {
    if (referenced.has(entry.name)) continue;
    if (entry.kind === 'upload' && localUploadName(`/uploads/${encodeURIComponent(entry.name)}`) !== entry.name) continue;
    try {
      const targetAbs = resolveUploadTarget(entry.url, uploadsDir);
      await verifyWebpFile(targetAbs);
      const info = await fs.lstat(entry.absPath);
      if (!info.isFile() || info.size !== entry.size || info.mtimeMs !== entry.modified) continue;
      if (entry.kind === 'upload') {
        await writeAtomic(aliasPath(uploadsDir, entry.name), entry.url);
      }
      await fs.unlink(entry.absPath);
      deleted++;
      bytesSaved += Math.max(0, entry.size - (entry.newSize || 0));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { deleted, bytesSaved };
}

function parseLocalizedEntries(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.keys(parsed)
          .filter(key => typeof parsed[key] === 'string' && parsed[key].trim())
          .map(key => ({ kind: 'json', key, value: parsed[key], parsed }));
      }
    } catch {}
  }
  return [{ kind: 'plain', key: null, value: raw, parsed: null }];
}

function applyLocalizedReplacement(raw, entry, newUrl) {
  if (entry.kind === 'plain') return newUrl;
  const parsed = JSON.parse(raw);
  parsed[entry.key] = newUrl;
  return JSON.stringify(parsed);
}

function createImageWebpOptimizationService(prisma, { uploadsDir = UPLOADS_DIR } = {}) {
  let active = false;
  const where = { key: WEBP_JOB_KEY };
  const getRecord = () => prisma.setting.findUnique({ where });

  async function start(expectedRevision, autoContinue) {
    const previous = await getRecord();
    const current = publicJob(previous);
    if (active || current.status === 'running' || expectedRevision !== current.revision) return current;
    const saved = previous ? JSON.parse(previous.value) : null;
    const keepBatch = Boolean(saved?.reviewId && current.status === 'interrupted');
    const keepPass = keepBatch || Boolean(saved?.reviewId && current.status === 'ready');
    const job = {
      status: 'running',
      revision: randomUUID(),
      reviewId: keepPass && saved.reviewId ? saved.reviewId : randomUUID(),
      autoContinue: autoContinue ?? Boolean(keepBatch && saved.autoContinue),
      cursor: keepPass ? saved.cursor : { stageIndex: 0, id: null, slot: 0 },
      attempted: keepBatch ? saved.attempted : 0,
      converted: keepBatch ? saved.converted : 0,
      totalConverted: saved?.totalConverted || 0,
      skipped: saved?.skipped || 0,
      deleted: saved?.deleted || 0,
      bytesSaved: saved?.bytesSaved || 0,
      passAttempted: keepPass ? saved.passAttempted || 0 : 0,
      passFailed: keepPass ? saved.passFailed : 0,
      failures: keepBatch ? saved.failures : [],
      cleanupPending: saved?.cleanupPending || [],
    };
    let savedValue = JSON.stringify(job);
    if (previous) {
      const claim = await prisma.setting.updateMany({ where: { ...where, value: previous.value }, data: { value: savedValue } });
      if (claim.count !== 1) return publicJob(await getRecord());
    } else {
      try {
        await prisma.setting.create({ data: { ...where, value: savedValue } });
      } catch (error) {
        if (error.code !== 'P2002') throw error;
        return publicJob(await getRecord());
      }
    }
    active = true;
    const initial = publicJob({ value: savedValue, updatedAt: new Date() });

    async function save(next, dbOp, reviewBatch) {
      const value = JSON.stringify(next);
      async function commit(db) {
        const result = await db.setting.updateMany({ where: { ...where, value: savedValue }, data: { value } });
        if (result.count !== 1) throw new Error('The WebP optimization batch lease was lost.');
        if (reviewBatch?.length) {
          const reviewWhere = { key: WEBP_REVIEW_KEY };
          const record = await db.setting.findUnique({ where: reviewWhere });
          const previousReview = record && JSON.parse(record.value);
          const entries = previousReview?.reviewId === next.reviewId ? previousReview.entries : [];
          const review = JSON.stringify({ reviewId: next.reviewId, entries: [...entries, ...reviewBatch] });
          await db.setting.upsert({ where: reviewWhere, create: { ...reviewWhere, value: review }, update: { value: review } });
        }
        if (dbOp) await dbOp(db);
      }
      if (dbOp || reviewBatch?.length) await prisma.$transaction(commit);
      else await commit(prisma);
      savedValue = value;
    }

    async function run() {
      let state = job;
      let heartbeat;
      try {
        // Keep libvips memory bounded and avoid holding file descriptors open on Windows/Linux containers.
        sharp.cache({ memory: 32, files: 0, items: 32 });
        sharp.concurrency(2);
        heartbeat = setInterval(() => {
          prisma.setting.updateMany({ where: { ...where, value: savedValue }, data: { updatedAt: new Date() } })
            .catch(error => console.error('WebP optimization batch heartbeat:', error));
        }, 15_000);

        do {
          const convertedBeforeBatch = state.totalConverted;
          let productChangedInBatch = false;
          let hasMore = false;

          stageLoop: for (let stageIndex = state.cursor?.stageIndex || 0; stageIndex < STAGES.length; stageIndex++) {
            const stage = STAGES[stageIndex];
            let after = stageIndex === state.cursor?.stageIndex ? state.cursor?.id : null;
            let inclusive = Boolean(after);

            while (true) {
              const findWhere = after ? { id: { [inclusive ? 'gte' : 'gt']: after } } : {};
              let rows = [];
              if (stage === 'product') {
                rows = await prisma.product.findMany({
                  where: findWhere,
                  orderBy: { id: 'asc' },
                  take: BATCH_SIZE,
                  select: { id: true, title: true, image: true, images: true, updatedAt: true },
                });
              } else if (stage === 'category' || stage === 'brand') {
                rows = await prisma[stage].findMany({
                  where: findWhere,
                  orderBy: { id: 'asc' },
                  take: BATCH_SIZE,
                  select: { id: true, name: true, image: true },
                });
              } else if (stage === 'offer' || stage === 'blog' || stage === 'medicalTip') {
                rows = await prisma[stage].findMany({
                  where: findWhere,
                  orderBy: { id: 'asc' },
                  take: BATCH_SIZE,
                  select: { id: true, title: true, image: true },
                });
              } else if (stage === 'hero') {
                rows = await prisma.hero.findMany({
                  where: findWhere,
                  orderBy: { id: 'asc' },
                  take: 10,
                });
              }

              if (!rows.length) break;

              for (const row of rows) {
                const startSlot =
                  state.cursor?.stageIndex === stageIndex && state.cursor?.id === row.id
                    ? state.cursor.slot || 0
                    : 0;

                if (stage === 'product') {
                  const slots = [row.image, ...parseProductImages(row.images)];
                  for (let slot = startSlot; slot < slots.length; slot++) {
                    const source = slots[slot];
                    if (!isConvertibleSource(source)) continue;
                    if (state.attempted >= BATCH_SIZE) {
                      hasMore = true;
                      break stageLoop;
                    }
                    const progress = {
                      ...state,
                      cursor: { stageIndex, id: row.id, slot: slot + 1 },
                      attempted: state.attempted + 1,
                      passAttempted: state.passAttempted + 1,
                    };
                    try {
                      const result = await convertLocalImageToWebp(source, uploadsDir);
                      if (result.skipped) {
                        const skippedState = { ...progress, skipped: state.skipped + 1 };
                        await save(skippedState);
                        state = skippedState;
                        continue;
                      }
                      const replacement = slot === 0
                        ? { image: result.url, imageWidth: result.width, imageHeight: result.height }
                        : { images: JSON.stringify(slots.slice(1).map((entry, idx) => (idx === slot - 1 ? result.url : entry))) };
                      await retainUnchangedImageCache(row, { ...row, ...replacement }, slot, uploadsDir);
                      const success = {
                        ...progress,
                        converted: state.converted + 1,
                        totalConverted: state.totalConverted + 1,
                        cleanupPending: result.original ? [...state.cleanupPending, result.original] : state.cleanupPending,
                      };
                      await save(success, async db => {
                        const updated = await db.product.updateMany({
                          where: { id: row.id, image: row.image, images: row.images },
                          data: replacement,
                        });
                        if (updated.count !== 1) throw new RecordImagesChanged();
                      });
                      state = success;
                      Object.assign(row, replacement);
                      slots[slot] = result.url;
                      productChangedInBatch = true;
                    } catch (error) {
                      if (!(error instanceof WebpConversionError || error instanceof RecordImagesChanged)) throw error;
                      const failure = {
                        productId: row.id,
                        title: `${STAGE_LABELS[stage]}: ${row.title}`,
                        slot,
                        message: error.message || 'تغيّرت صور المنتج أثناء التحويل. أعد المحاولة.',
                      };
                      const failed = {
                        ...progress,
                        passFailed: state.passFailed + 1,
                        failures: [...state.failures, failure].slice(-BATCH_SIZE),
                      };
                      await save(failed);
                      state = failed;
                      if (error instanceof RecordImagesChanged) break;
                    }
                    await delay(10);
                  }
                } else if (stage === 'category' || stage === 'brand' || stage === 'offer' || stage === 'blog' || stage === 'medicalTip') {
                  const entries = parseLocalizedEntries(row.image);
                  for (let slot = startSlot; slot < entries.length; slot++) {
                    const entry = entries[slot];
                    if (!isConvertibleSource(entry.value)) continue;
                    if (state.attempted >= BATCH_SIZE) {
                      hasMore = true;
                      break stageLoop;
                    }
                    const progress = {
                      ...state,
                      cursor: { stageIndex, id: row.id, slot: slot + 1 },
                      attempted: state.attempted + 1,
                      passAttempted: state.passAttempted + 1,
                    };
                    try {
                      const result = await convertLocalImageToWebp(entry.value, uploadsDir);
                      if (result.skipped) {
                        const skippedState = { ...progress, skipped: state.skipped + 1 };
                        await save(skippedState);
                        state = skippedState;
                        continue;
                      }
                      const nextImage = applyLocalizedReplacement(row.image, entry, result.url);
                      const success = {
                        ...progress,
                        converted: state.converted + 1,
                        totalConverted: state.totalConverted + 1,
                        cleanupPending: result.original ? [...state.cleanupPending, result.original] : state.cleanupPending,
                      };
                      await save(success, async db => {
                        const updated = await db[stage].updateMany({
                          where: { id: row.id, image: row.image },
                          data: { image: nextImage },
                        });
                        if (updated.count !== 1) throw new RecordImagesChanged();
                      });
                      state = success;
                      row.image = nextImage;
                    } catch (error) {
                      if (!(error instanceof WebpConversionError || error instanceof RecordImagesChanged)) throw error;
                      const label = row.title || row.name || row.id;
                      const failure = {
                        productId: `${stage}:${row.id}`,
                        title: `${STAGE_LABELS[stage]}: ${label}`,
                        slot,
                        message: error.message || 'تغيّرت الصورة أثناء التحويل. أعد المحاولة.',
                      };
                      const failed = {
                        ...progress,
                        passFailed: state.passFailed + 1,
                        failures: [...state.failures, failure].slice(-BATCH_SIZE),
                      };
                      await save(failed);
                      state = failed;
                      if (error instanceof RecordImagesChanged) break;
                    }
                    await delay(10);
                  }
                } else if (stage === 'hero') {
                  const heroTargets = [];
                  for (const field of HERO_IMAGE_FIELDS) {
                    for (const entry of parseLocalizedEntries(row[field])) {
                      heroTargets.push({ kind: 'field', field, entry });
                    }
                  }
                  if (row.slides) {
                    try {
                      const slides = JSON.parse(row.slides);
                      if (Array.isArray(slides)) {
                        slides.forEach((slide, slideIdx) => {
                          if (slide && typeof slide.image === 'string') {
                            for (const entry of parseLocalizedEntries(slide.image)) {
                              heroTargets.push({ kind: 'slide', slideIdx, entry });
                            }
                          }
                        });
                      }
                    } catch {}
                  }
                  for (let slot = startSlot; slot < heroTargets.length; slot++) {
                    const target = heroTargets[slot];
                    if (!isConvertibleSource(target.entry.value)) continue;
                    if (state.attempted >= BATCH_SIZE) {
                      hasMore = true;
                      break stageLoop;
                    }
                    const progress = {
                      ...state,
                      cursor: { stageIndex, id: row.id, slot: slot + 1 },
                      attempted: state.attempted + 1,
                      passAttempted: state.passAttempted + 1,
                    };
                    try {
                      const result = await convertLocalImageToWebp(target.entry.value, uploadsDir);
                      if (result.skipped) {
                        const skippedState = { ...progress, skipped: state.skipped + 1 };
                        await save(skippedState);
                        state = skippedState;
                        continue;
                      }
                      let fieldName;
                      let previousVal;
                      let nextVal;
                      if (target.kind === 'field') {
                        fieldName = target.field;
                        previousVal = row[fieldName];
                        nextVal = applyLocalizedReplacement(previousVal, target.entry, result.url);
                      } else {
                        fieldName = 'slides';
                        previousVal = row.slides;
                        const slides = JSON.parse(previousVal);
                        slides[target.slideIdx].image = applyLocalizedReplacement(
                          slides[target.slideIdx].image,
                          target.entry,
                          result.url
                        );
                        nextVal = JSON.stringify(slides);
                      }
                      const success = {
                        ...progress,
                        converted: state.converted + 1,
                        totalConverted: state.totalConverted + 1,
                        cleanupPending: result.original ? [...state.cleanupPending, result.original] : state.cleanupPending,
                      };
                      await save(success, async db => {
                        const updated = await db.hero.updateMany({
                          where: { id: row.id, [fieldName]: previousVal },
                          data: { [fieldName]: nextVal },
                        });
                        if (updated.count !== 1) throw new RecordImagesChanged();
                      });
                      state = success;
                      row[fieldName] = nextVal;
                    } catch (error) {
                      if (!(error instanceof WebpConversionError || error instanceof RecordImagesChanged)) throw error;
                      const failure = {
                        productId: `hero:${row.id}`,
                        title: STAGE_LABELS.hero,
                        slot,
                        message: error.message || 'تغيّرت صور الواجهة أثناء التحويل. أعد المحاولة.',
                      };
                      const failed = {
                        ...progress,
                        passFailed: state.passFailed + 1,
                        failures: [...state.failures, failure].slice(-BATCH_SIZE),
                      };
                      await save(failed);
                      state = failed;
                      if (error instanceof RecordImagesChanged) break;
                    }
                    await delay(10);
                  }
                }
              }

              after = rows.at(-1).id;
              inclusive = false;
              if (rows.length < BATCH_SIZE) break;
            }
          }

          const cleanup = await removeConvertedOriginals(prisma, state.cleanupPending, uploadsDir);
          const keepGoing = hasMore && state.autoContinue;
          const next = {
            ...state,
            ...(keepGoing ? { attempted: 0, converted: 0, failures: [] } : {}),
            status: keepGoing ? 'running' : hasMore ? 'ready' : state.passFailed ? 'retry' : 'complete',
            deleted: state.deleted + cleanup.deleted,
            bytesSaved: (state.bytesSaved || 0) + cleanup.bytesSaved,
            cleanupPending: [],
          };
          await save(next, null, state.failures);
          if (productChangedInBatch || state.totalConverted !== convertedBeforeBatch) invalidateCatalogCache();
          if (!keepGoing) break;
          state = next;
        } while (true);
      } catch (error) {
        console.error('Image WebP optimization batch error:', error);
        await save({ ...state, status: 'interrupted', error: 'توقفت الدفعة. اضغط لاستكمالها من آخر صورة محفوظة.' })
          .catch(saveError => console.error('Could not save WebP optimization progress:', saveError));
      } finally {
        clearInterval(heartbeat);
        if (state.totalConverted !== job.totalConverted) invalidateCatalogCache();
        active = false;
      }
    }

    setImmediate(run);
    return initial;
  }

  async function review(page) {
    const records = await prisma.setting.findMany({ where: { key: { in: [WEBP_JOB_KEY, WEBP_REVIEW_KEY] } } });
    const job = JSON.parse(records.find(record => record.key === WEBP_JOB_KEY)?.value || 'null');
    const saved = JSON.parse(records.find(record => record.key === WEBP_REVIEW_KEY)?.value || 'null');
    const pending = job?.failures || [];
    const entries = job?.reviewId && saved?.reviewId === job.reviewId ? saved.entries : [];
    const all = entries.length && !['running', 'interrupted'].includes(job.status) ? entries : [...entries, ...pending];
    const pages = Math.max(1, Math.ceil(all.length / BATCH_SIZE));
    const currentPage = Math.min(page, pages);
    return {
      page: currentPage,
      pages,
      recorded: all.length,
      total: job?.passFailed || 0,
      entries: all.slice((currentPage - 1) * BATCH_SIZE, currentPage * BATCH_SIZE),
    };
  }

  return { status: async () => publicJob(await getRecord()), start, review };
}

module.exports = {
  WEBP_JOB_KEY,
  WEBP_REVIEW_KEY,
  WebpConversionError,
  convertLocalImageToWebp,
  verifyWebpFile,
  removeConvertedOriginals,
  createImageWebpOptimizationService,
};
