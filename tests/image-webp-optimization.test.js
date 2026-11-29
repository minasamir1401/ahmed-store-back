const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const sharp = require('sharp');
const {
  WEBP_JOB_KEY,
  WebpConversionError,
  convertLocalImageToWebp,
  removeConvertedOriginals,
  verifyWebpFile,
  createImageWebpOptimizationService,
} = require('../src/services/imageWebpOptimizationService');
const { loadProductArtwork } = require('../src/services/productArtworkService');
const { framedPath, readFrameAlias, retiredUploadHandler } = require('../src/utils/productFrameFiles');
const { createHash } = require('node:crypto');

async function makeTempUploads(t) {
  const root = path.resolve(os.tmpdir());
  const dir = await fs.mkdtemp(path.join(root, 'vitahub-webp-test-'));
  const uploads = path.join(dir, 'uploads');
  await fs.mkdir(path.join(uploads, 'product-frames'), { recursive: true });
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return uploads;
}

test('framed v3 JPEG converts to verified WebP (1139x1381), keeps old JPEG URL serving WebP, and skips logo-header.jpg', async t => {
  const uploads = await makeTempUploads(t);
  const stem = `v3-${'a'.repeat(64)}`;
  const framedUrl = `/uploads/product-frames/${stem}.jpg`;
  const framedFile = path.join(uploads, 'product-frames', `${stem}.jpg`);

  await sharp({ create: { width: 2278, height: 2762, channels: 3, background: '#2e7d5e' } })
    .jpeg({ quality: 97, chromaSubsampling: '4:4:4' })
    .toFile(framedFile);
  await sharp({ create: { width: 400, height: 300, channels: 3, background: '#ffffff' } })
    .jpeg({ quality: 90 })
    .toFile(path.join(uploads, 'logo-header.jpg'));

  const converted = await convertLocalImageToWebp(framedUrl, uploads);
  assert.equal(converted.url, `/uploads/product-frames/${stem}.webp`);
  assert.deepEqual([converted.width, converted.height], [1139, 1381]);
  assert.ok(converted.newSize < converted.oldSize);
  await verifyWebpFile(framedPath(converted.url, uploads));

  const skippedLogo = await convertLocalImageToWebp('/uploads/logo-header.jpg', uploads);
  assert.equal(skippedLogo.skipped, true);

  // Verify retiredUploadHandler serves WebP bytes when an old .jpg framed URL is requested after cleanup.
  const prismaMock = {
    $queryRaw: async () => [],
  };
  const cleanup = await removeConvertedOriginals(prismaMock, [converted.original], uploads);
  assert.equal(cleanup.deleted, 1);
  await assert.rejects(fs.access(framedFile), { code: 'ENOENT' });

  const app = express();
  app.use('/uploads', express.static(uploads), retiredUploadHandler(uploads));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${framedUrl}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal((await sharp(bytes).metadata()).format, 'webp');
  } finally {
    await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  }
});

test('general upload converts to WebP, creates retired alias, and never deletes still-referenced files', async t => {
  const uploads = await makeTempUploads(t);
  const origPath = path.join(uploads, 'banner-hero.png');
  await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#123456' } })
    .png()
    .toFile(origPath);

  const result = await convertLocalImageToWebp('/uploads/banner-hero.png', uploads);
  assert.match(result.url, /^\/uploads\/banner-hero-w[a-f0-9]{12}\.webp$/);
  assert.deepEqual([result.width, result.height], [1200, 600]);

  // Referenced in another table: must NOT delete original.
  const kept = await removeConvertedOriginals({ $queryRaw: async () => [{ name: 'banner-hero.png' }] }, [result.original], uploads);
  assert.equal(kept.deleted, 0);
  await fs.access(origPath);

  // Once no longer referenced: alias written, original deleted, old URL still serves 200 WebP.
  const cleaned = await removeConvertedOriginals({ $queryRaw: async () => [] }, [result.original], uploads);
  assert.equal(cleaned.deleted, 1);
  await assert.rejects(fs.access(origPath), { code: 'ENOENT' });
  assert.equal(await readFrameAlias(uploads, 'banner-hero.png'), result.url);

  const app = express();
  app.use('/uploads', express.static(uploads), retiredUploadHandler(uploads));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/uploads/banner-hero.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/webp');
    await res.arrayBuffer();
  } finally {
    await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  }
});

test('service keeps exact product-image association, preserves gallery order, and protects against concurrent edits', async t => {
  const uploads = await makeTempUploads(t);
  const stemA = `v3-${'b'.repeat(64)}`;
  const stemB = `v3-${'c'.repeat(64)}`;
  const stemG = `v2-${'d'.repeat(64)}`;
  for (const [stem, w, h, color] of [
    [stemA, 2278, 2762, '#ff0000'],
    [stemB, 2278, 2762, '#00ff00'],
    [stemG, 1139, 1381, '#0000ff'],
  ]) {
    await sharp({ create: { width: w, height: h, channels: 3, background: color } })
      .jpeg({ quality: 90 })
      .toFile(path.join(uploads, 'product-frames', `${stem}.jpg`));
  }

  const products = [
    {
      id: 'prod-1',
      title: 'Product One',
      image: `/uploads/product-frames/${stemA}.jpg`,
      images: JSON.stringify([`/uploads/product-frames/${stemG}.jpg`, 'https://cdn.example/keep.jpg']),
      imageWidth: 2278,
      imageHeight: 2762,
      updatedAt: new Date('2026-10-01T00:00:00Z'),
    },
    {
      id: 'prod-2',
      title: 'Product Two (concurrent)',
      image: `/uploads/product-frames/${stemB}.jpg`,
      images: null,
      imageWidth: 2278,
      imageHeight: 2762,
      updatedAt: new Date('2026-10-01T00:00:00Z'),
    },
  ];
  const settings = new Map();

  const dbApi = {
    setting: {
      findUnique: async ({ where }) => settings.get(where.key) || null,
      findMany: async ({ where }) =>
        where.key.in.map(k => settings.get(k)).filter(Boolean),
      create: async ({ data }) => {
        if (settings.has(data.key)) throw Object.assign(new Error('dup'), { code: 'P2002' });
        const rec = { ...data, updatedAt: new Date() };
        settings.set(data.key, rec);
        return rec;
      },
      updateMany: async ({ where, data }) => {
        const rec = settings.get(where.key);
        if (!rec || (where.value !== undefined && rec.value !== where.value)) return { count: 0 };
        Object.assign(rec, data, { updatedAt: new Date() });
        return { count: 1 };
      },
      upsert: async ({ where, create, update }) => {
        const rec = settings.get(where.key);
        if (rec) {
          Object.assign(rec, update, { updatedAt: new Date() });
          return rec;
        }
        const created = { ...create, updatedAt: new Date() };
        settings.set(where.key, created);
        return created;
      },
    },
    product: {
      findMany: async ({ where }) => {
        const gt = where?.id?.gt;
        const gte = where?.id?.gte;
        return products.filter(p => (gt ? p.id > gt : gte ? p.id >= gte : true));
      },
      updateMany: async ({ where, data }) => {
        // Simulate concurrent admin edit on prod-2 so its update must be rejected safely.
        if (where.id === 'prod-2') return { count: 0 };
        const p = products.find(x => x.id === where.id && x.image === where.image && x.images === where.images);
        if (!p) return { count: 0 };
        Object.assign(p, data);
        return { count: 1 };
      },
    },
    category: { findMany: async () => [] },
    brand: { findMany: async () => [] },
    offer: { findMany: async () => [] },
    blog: { findMany: async () => [] },
    medicalTip: { findMany: async () => [] },
    hero: { findMany: async () => [] },
    $queryRaw: async () => {
      // prod-2 still references stemB.jpg
      return [{ name: `${stemB}.jpg` }];
    },
  };
  dbApi.$transaction = async fn => {
    const snapshot = new Map([...settings.entries()].map(([k, v]) => [k, { ...v }]));
    try {
      return await fn(dbApi);
    } catch (err) {
      settings.clear();
      for (const [k, v] of snapshot.entries()) settings.set(k, v);
      throw err;
    }
  };

  const service = createImageWebpOptimizationService(dbApi, { uploadsDir: uploads });
  const initial = await service.start(null, true);
  assert.equal(initial.status, 'running');

  let final;
  for (let i = 0; i < 60; i++) {
    final = await service.status();
    if (final.status !== 'running') break;
    await new Promise(r => setTimeout(r, 50));
  }

  assert.equal(final.status, 'retry');
  assert.equal(final.totalConverted, 2);
  assert.equal(final.passFailed, 1);
  assert.equal(final.deleted, 2);

  // prod-1 got its exact converted WebP files and preserved external gallery entry order.
  assert.equal(products[0].image, `/uploads/product-frames/${stemA}.webp`);
  assert.deepEqual(JSON.parse(products[0].images), [
    `/uploads/product-frames/${stemG}.webp`,
    'https://cdn.example/keep.jpg',
  ]);
  assert.deepEqual([products[0].imageWidth, products[0].imageHeight], [1139, 1381]);

  // prod-2 was untouched and its original JPEG was NOT deleted.
  assert.equal(products[1].image, `/uploads/product-frames/${stemB}.jpg`);
  await fs.access(path.join(uploads, 'product-frames', `${stemB}.jpg`));

  assert.ok(settings.has(WEBP_JOB_KEY));
});

test('productArtworkService also blocks .webp variants of category banners', async t => {
  const uploads = await makeTempUploads(t);
  await sharp({ create: { width: 420, height: 270, channels: 3, background: '#10fc10' } })
    .png()
    .toFile(path.join(uploads, 'category.png'));
  const template = await fs.readFile(path.join(__dirname, '../assets/frame.png'));
  const banner = await fs.readFile(path.join(uploads, 'category.png'));
  const hash = createHash('sha256')
    .update(createHash('sha256').update(template).digest())
    .update(banner)
    .digest('hex');

  const artwork = await loadProductArtwork({
    category: { findMany: async () => [{ image: '/uploads/category.png' }] },
    hero: { findUnique: async () => null },
  }, { uploadsDir: uploads });

  assert.equal(artwork.excludes(`/uploads/product-frames/v3-${hash}.webp`), true);
  assert.equal(artwork.excludes(`/uploads/product-frames/v2-${hash}.webp`), true);
  await assert.rejects(convertLocalImageToWebp('/uploads/does-not-exist.png', uploads), WebpConversionError);
});
