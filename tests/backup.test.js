const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const AdmZip = require('adm-zip');
const { Prisma } = require('@prisma/client');
const { generateFullStoreBackup, streamFullStoreBackup, restoreFullStoreBackup } = require('../src/services/backupService');

const models = Prisma.dmmf.datamodel.models;
const delegate = name => name[0].toLowerCase() + name.slice(1);

function temporaryUploads(t) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'vitahub-backup-test-'));
  t.after(() => {
    const target = path.resolve(folder);
    assert.ok(target.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`));
    assert.ok(path.basename(target).startsWith('vitahub-backup-test-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  return folder;
}

function fixtures() {
  const rows = Object.fromEntries(models.map(model => [delegate(model.name), []]));
  const productModel = models.find(model => model.name === 'Product');
  const product = Object.fromEntries(productModel.fields.filter(field => field.kind !== 'object').map(field => [field.name,
    field.type === 'DateTime' ? new Date('2026-01-02T03:04:05Z')
      : ['Int', 'Float'].includes(field.type) ? 12 : `بيانات ${field.name}`
  ]));
  Object.assign(product, {
    id: 'product-fixture', title: 'منتج تجريبي', desc: 'وصف كامل '.repeat(1000),
    categoryId: 'category-fixture', brandId: 'brand-fixture', oldPrice: 0, discountValue: 0,
    image: '/uploads/front.jpg', images: '["/uploads/back.jpg"]',
    supplementFacts: JSON.stringify({ servingSize: '1 capsule', rows: [{ label: 'Vitamin C', amount: '100 mg', dv: '111%' }] }),
    dosageCalculator: JSON.stringify({ enabled: true, rules: [{ label: 'rule', dose: 1 }] }),
    faqs: JSON.stringify([{ question_ar: 'سؤال', answer_ar: 'إجابة' }]),
  });
  rows.product = [product];
  rows.category = [{ id: 'category-fixture', name: 'قسم', createdAt: new Date('2026-01-01') }];
  rows.brand = [{ id: 'brand-fixture', name: 'ماركة', createdAt: new Date('2026-01-01') }];
  rows.user = [{ id: 'user-fixture', email: 'fixture@example.test', password: 'fixture-hash', role: 'customer', createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01') }];
  rows.order = [{ id: 'order-fixture', orderNumber: 'TEST-1', userId: 'user-fixture', customerName: 'عميل', customerPhone: 'fixture-phone', governorate: 'fixture-region', district: 'fixture-district', address: 'fixture-address', total: 12 }];
  rows.orderItem = [{ id: 'item-fixture', orderId: 'order-fixture', productId: product.id, title: product.title, price: 12, quantity: 1 }];
  rows.setting = [{ key: 'test_setting', value: '{"enabled":true}', updatedAt: new Date('2026-01-01') }];
  rows.auditLog = [{ id: 'audit-fixture', action: 'fixture-action', userId: 'user-fixture', details: 'fixture-details', createdAt: new Date('2026-01-01') }];
  rows.revokedToken = [{ id: 'revoked-fixture', tokenHash: 'fixture-hash', expiresAt: new Date('2030-01-01'), createdAt: new Date('2026-01-01') }];
  rows.pixelEvent = Array.from({ length: 2005 }, (_, i) => ({ id: `pixel-${i}`, eventName: 'PageView', createdAt: new Date('2026-01-01') }));
  rows.indexingLog = Array.from({ length: 1005 }, (_, i) => ({ id: `index-${i}`, url: 'https://example.test/product', action: 'URL_UPDATED', status: 'success', createdAt: new Date('2026-01-01') }));
  return rows;
}

function database(rows) {
  const inserted = {};
  const transactions = [];
  const prisma = Object.fromEntries(Object.entries(rows).map(([name, records]) => [name, {
    async findMany(args) { return structuredClone(args?.take ? records.slice(0, args.take) : records); },
    async deleteMany() { inserted[name] = []; },
    async createMany({ data }) { (inserted[name] ??= []).push(...data); },
    async create({ data }) { (inserted[name] ??= []).push(data); },
  }]));
  prisma.$transaction = async (callback, options) => { transactions.push(options); return callback(prisma); };
  return { prisma, inserted, transactions };
}

test('data ZIP contains every product field and all records, with readable table files', async t => {
  const rows = fixtures();
  rows.additionalModel = [{ id: 'extra-fixture', value: 'extra-data' }];
  const db = database(rows);
  const uploads = temporaryUploads(t);
  fs.writeFileSync(path.join(uploads, 'front.jpg'), 'fixture-image');
  const zip = new AdmZip(await generateFullStoreBackup(db.prisma, uploads, { includeMedia: false }));
  const data = JSON.parse(zip.readAsText('database.json'));
  const manifest = JSON.parse(zip.readAsText('manifest.json'));
  assert.deepEqual(data, JSON.parse(JSON.stringify(rows)));
  assert.deepEqual(JSON.parse(zip.readAsText('tables/product.json')), data.product);
  assert.equal(data.pixelEvent.length, 2005);
  assert.equal(data.indexingLog.length, 1005);
  assert.equal(data.additionalModel[0].value, 'extra-data');
  assert.equal(manifest.complete, true);
  assert.deepEqual(manifest.fields.product.sort(), Object.keys(rows.product[0]).sort());
  assert.equal(manifest.totalRecords, Object.values(rows).reduce((sum, records) => sum + records.length, 0));
  assert.equal(manifest.uploadedFilesCount, 0);
  assert.ok(!zip.getEntries().some(entry => entry.entryName.startsWith('uploads/')));
  assert.match(zip.readAsText('README.txt'), /tables\/product.json/);
  assert.equal(db.transactions[0].isolationLevel, 'RepeatableRead');
});

test('full ZIP has the same complete database plus uploaded files', async t => {
  const rows = fixtures();
  const uploads = temporaryUploads(t);
  fs.mkdirSync(path.join(uploads, 'nested'));
  fs.writeFileSync(path.join(uploads, 'front.jpg'), 'fixture-image');
  fs.writeFileSync(path.join(uploads, 'nested', 'back.jpg'), 'fixture-back-image');
  const zip = new AdmZip(await generateFullStoreBackup(database(rows).prisma, uploads));
  assert.deepEqual(JSON.parse(zip.readAsText('database.json')), JSON.parse(JSON.stringify(rows)));
  assert.equal(zip.readAsText('uploads/nested/back.jpg'), 'fixture-back-image');
  assert.equal(JSON.parse(zip.readAsText('manifest.json')).uploadedFilesCount, 2);
});

test('a database query failure rejects the backup rather than exporting an empty table', async t => {
  const db = database(fixtures());
  db.prisma.product.findMany = async () => { throw new Error('fixture database error'); };
  await assert.rejects(generateFullStoreBackup(db.prisma, temporaryUploads(t), { includeMedia: false }), /reading table "product"/);
});

test('export and restore preserve every product field, order links and audit records', async t => {
  const rows = fixtures();
  const uploads = temporaryUploads(t);
  const archive = await generateFullStoreBackup(database(rows).prisma, uploads, { includeMedia: false });
  const target = database(fixtures());
  await restoreFullStoreBackup(target.prisma, archive, uploads);
  assert.deepEqual(JSON.parse(JSON.stringify(target.inserted.product)), JSON.parse(JSON.stringify(rows.product)));
  assert.equal(target.inserted.order[0].userId, 'user-fixture');
  assert.equal(target.inserted.auditLog[0].details, 'fixture-details');
  assert.equal(target.inserted.revokedToken[0].tokenHash, 'fixture-hash');
});

test('incomplete and inconsistent ZIPs are rejected before restoring any database rows', async t => {
  const target = database(fixtures());
  const uploads = temporaryUploads(t);
  const missing = new AdmZip();
  missing.addFile('database.json', Buffer.from('{}'));
  await assert.rejects(restoreFullStoreBackup(target.prisma, missing.toBuffer(), uploads), /required database tables/);
  const inconsistent = new AdmZip();
  inconsistent.addFile('database.json', Buffer.from(JSON.stringify(fixtures())));
  inconsistent.addFile('manifest.json', Buffer.from(JSON.stringify({ tables: { product: 50 } })));
  await assert.rejects(restoreFullStoreBackup(target.prisma, inconsistent.toBuffer(), uploads), /record count mismatch/);
  assert.equal(target.transactions.length, 0);
});

function assertValidEocd(buffer) {
  assert.ok(buffer.length >= 22);
  assert.equal(buffer.readUInt32LE(0), 0x04034b50);
  const tailStart = Math.max(0, buffer.length - 65_557);
  const tail = buffer.subarray(tailStart);
  let valid = false;
  for (let offset = tail.length - 22; offset >= 0; offset--) {
    if (tail.readUInt32LE(offset) !== 0x06054b50) continue;
    if (offset + 22 + tail.readUInt16LE(offset + 20) !== tail.length) continue;
    const directorySize = tail.readUInt32LE(offset + 12);
    const directoryOffset = tail.readUInt32LE(offset + 16);
    if (directorySize && directoryOffset + directorySize === tailStart + offset) {
      valid = true;
      break;
    }
  }
  assert.equal(valid, true, 'Expected valid ZIP EOCD matching frontend backup validator');
}

test('streamFullStoreBackup streams valid EOCD ZIP, skips catalog-cache and temp files, and round-trips restore', async t => {
  const { PassThrough } = require('node:stream');
  const rows = fixtures();
  const uploads = temporaryUploads(t);
  fs.mkdirSync(path.join(uploads, 'product-frames'), { recursive: true });
  fs.mkdirSync(path.join(uploads, 'catalog-cache'), { recursive: true });
  fs.writeFileSync(path.join(uploads, 'front.jpg'), 'fixture-front');
  fs.writeFileSync(path.join(uploads, 'product-frames', 'v3-sample.webp'), 'fixture-webp');
  fs.writeFileSync(path.join(uploads, 'catalog-cache', 'cached.jpg'), 'disposable-cache');
  fs.writeFileSync(path.join(uploads, 'product-frames', '.in-progress.tmp'), 'temp-file');
  fs.writeFileSync(path.join(uploads, 'import-leftover.xlsx'), 'leftover-spreadsheet');

  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', chunk => chunks.push(chunk));
  let announcedLength = 0;
  await streamFullStoreBackup(database(rows).prisma, uploads, stream, {
    includeMedia: true,
    onReady: ({ contentLength }) => { announcedLength = contentLength; },
  });
  stream.end();
  await new Promise(resolve => stream.on('end', resolve));

  const buffer = Buffer.concat(chunks);
  assert.equal(announcedLength, buffer.length, 'Content-Length must match exact streamed byte count');
  assertValidEocd(buffer);

  const zip = new AdmZip(buffer);
  const names = zip.getEntries().map(entry => entry.entryName);
  assert.ok(names.includes('uploads/front.jpg'));
  assert.ok(names.includes('uploads/product-frames/v3-sample.webp'));
  assert.ok(!names.some(name => name.includes('catalog-cache')));
  assert.ok(!names.some(name => name.endsWith('.tmp')));
  assert.ok(!names.some(name => name.endsWith('.xlsx')));
  assert.equal(JSON.parse(zip.readAsText('manifest.json')).uploadedFilesCount, 2);

  const restoreDir = temporaryUploads(t);
  const target = database(fixtures());
  const result = await restoreFullStoreBackup(target.prisma, buffer, restoreDir);
  assert.equal(result.imagesExtracted, 2);
  assert.equal(fs.readFileSync(path.join(restoreDir, 'product-frames', 'v3-sample.webp'), 'utf8'), 'fixture-webp');
});

test('backupJobService builds full ZIP on disk and serves HTTP 206 Range requests with reusable ticket', async t => {
  const { once } = require('node:events');
  const express = require('express');
  const { createBackupJobService } = require('../src/services/backupJobService');

  const rows = fixtures();
  const uploads = temporaryUploads(t);
  const backupDir = temporaryUploads(t);
  fs.mkdirSync(path.join(uploads, 'product-frames'), { recursive: true });
  fs.mkdirSync(path.join(uploads, 'catalog-cache'), { recursive: true });
  const bigImage = Buffer.alloc(64 * 1024, 0x5a);
  fs.writeFileSync(path.join(uploads, 'product-frames', 'v3-big.webp'), bigImage);
  fs.writeFileSync(path.join(uploads, 'catalog-cache', 'skip.jpg'), 'cache');
  fs.writeFileSync(path.join(uploads, 'import-old.xlsx'), 'spreadsheet');

  const jobs = createBackupJobService(database(rows).prisma, uploads, { backupDir });
  const initial = await jobs.startBackupJob({ type: 'full', userId: 'admin-1' });
  assert.equal(initial.status, 'building');

  let current = initial;
  for (let i = 0; i < 60; i++) {
    current = jobs.getBackupJob(initial.id);
    if (current.status !== 'building') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(current.status, 'ready');
  assert.equal(current.totalFiles, 1);
  assert.ok(current.totalBytes > bigImage.length);
  assert.ok(current.ticket);

  const app = express();
  app.get('/download/:id', async (req, res) => {
    const resolved = await jobs.resolveDownloadJob(req.params.id, req.query.ticket);
    if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
    res.setHeader('Content-Type', 'application/zip');
    res.sendFile(resolved.job.filePath, { acceptRanges: true, lastModified: true, etag: true });
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/download/${current.id}?ticket=${current.ticket}`;
    const rangeRes = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal((await rangeRes.arrayBuffer()).byteLength, 1024);

    // Reusable ticket allows full resume download after Range probe.
    const fullRes = await fetch(url);
    assert.equal(fullRes.status, 200);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(fullBuf.length, current.totalBytes);
    assertValidEocd(fullBuf);
    const zip = new AdmZip(fullBuf);
    assert.deepEqual(zip.readFile('uploads/product-frames/v3-big.webp'), bigImage);
    assert.ok(!zip.getEntries().some(e => e.entryName.endsWith('.xlsx') || e.entryName.includes('catalog-cache')));
  } finally {
    await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
  }
});
