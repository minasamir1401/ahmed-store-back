const assert = require('node:assert/strict');
const { test } = require('node:test');
const { generateFacebookXmlFeed, generateGoogleMerchantXmlFeed, generateFacebookCsvFeed, invalidateCatalogCache } = require('../src/services/catalogFeedService');

test('catalog XML feed outputs clean entity-escaped URLs and IDs without CDATA wrappers', async () => {
  const mockPrisma = {
    product: {
      findMany: async () => [
        {
          id: 'prod_123',
          title: 'Vitamin D3 & K2 <Extra>',
          desc: 'High potency formula & immune support',
          seoDesc: null,
          price: 450,
          oldPrice: 500,
          image: '/uploads/vit-d3.jpg',
          images: '["/uploads/vit-d3-back.jpg"]',
          createdAt: new Date(),
          category: { name: 'فيتامينات', nameEn: 'Vitamins' },
          brand: { name: 'VitaHub Care', nameEn: 'VitaHub Care' },
        },
      ],
    },
  };

  const xml = await generateFacebookXmlFeed(mockPrisma, 'https://the-vitahub.com');

  // Verify IDs and URLs are direct XML elements, not wrapped in CDATA
  assert.match(xml, /<g:id>prod_123<\/g:id>/);
  assert.match(xml, /<g:link>https:\/\/the-vitahub\.com\/product\/.*prod_123<\/g:link>/);
  assert.match(xml, /<g:image_link>https:\/\/the-vitahub\.com\/api\/catalog\/image\/prod_123\.jpg\?format=square-v2&amp;meta_image_rev=2<\/g:image_link>/);
  assert.doesNotMatch(xml, /<g:additional_image_link>/);
  assert.match(xml, /<g:item_group_id>prod_123<\/g:item_group_id>/);

  // Negative assertion: g:id and image links must NEVER have CDATA
  assert.doesNotMatch(xml, /<g:id><!\[CDATA\[/);
  assert.doesNotMatch(xml, /<g:image_link><!\[CDATA\[/);
  assert.doesNotMatch(xml, /<g:link><!\[CDATA\[/);

  // Verify text fields use CDATA
  assert.match(xml, /<g:title><!\[CDATA\[Vitamin D3 & K2 \| The VitaHub\]\]><\/g:title>/);
});

test('catalog CSV feed generates properly formatted columns for Meta', async () => {
  const mockPrisma = {
    product: {
      findMany: async () => [
        {
          id: 'prod_csv_1',
          title: 'Omega 3 Fish Oil',
          desc: '1000mg EPA/DHA',
          seoDesc: null,
          price: 600,
          oldPrice: 0,
          image: '/uploads/omega.jpg',
          images: null,
          createdAt: new Date(),
          category: { name: 'أوميجا', nameEn: 'Omega' },
          brand: null,
        },
      ],
    },
  };

  const csv = await generateFacebookCsvFeed(mockPrisma, 'https://the-vitahub.com');
  const lines = csv.split('\n');

  assert.ok(lines.length >= 2);
  assert.match(lines[0], /^id,title,description,availability/);
  assert.match(lines[1], /"prod_csv_1"/);
  assert.match(lines[1], /https:\/\/the-vitahub\.com\/api\/catalog\/image\/prod_csv_1\.jpg/);
});

test('serveCatalogProductImage attaches CORS and CORP headers on fallback and valid responses', async () => {
  const { serveCatalogProductImage } = require('../src/services/catalogImageService');
  const headers = {};
  const mockRes = {
    setHeader: (k, v) => {
      headers[k.toLowerCase()] = v;
    },
    status: (code) => ({
      send: (buf) => ({ code, buf }),
    }),
    sendFile: (p) => ({ file: p }),
  };

  const mockReq = {
    params: { productId: 'non_existent_product' },
  };

  const mockPrisma = {
    product: {
      findUnique: async () => null,
    },
  };

  await serveCatalogProductImage(mockReq, mockRes, mockPrisma);

  assert.equal(headers['access-control-allow-origin'], '*');
  assert.equal(headers['cross-origin-resource-policy'], 'cross-origin');
  assert.equal(headers['content-type'], 'image/jpeg');
});

test('XML and CSV emit only the primary product image without gallery duplicates', async () => {
  invalidateCatalogCache();
  const product = { id: 'legacy', title: 'Legacy product', price: 200, image: '/uploads/front.jpg', images: '/uploads/back.avif, /uploads/side.jpg' };
  const prisma = { product: { findMany: async () => [product] } };
  const xml = await generateFacebookXmlFeed(prisma);
  const csv = await generateFacebookCsvFeed(prisma);
  assert.ok(xml.includes('<g:image_link>https://the-vitahub.com/api/catalog/image/legacy.jpg?format=square-v2&amp;meta_image_rev=2</g:image_link>'));
  assert.ok(!xml.includes('<g:additional_image_link>'));
  assert.ok(!xml.includes('/gallery/'));
  assert.ok(csv.includes('https://the-vitahub.com/api/catalog/image/legacy.jpg?format=square-v2&meta_image_rev=2"'));
  assert.ok(!csv.includes('/gallery/'));
  invalidateCatalogCache();
});

test('a CSV refresh cannot extend an expired XML image revision', async (t) => {
  invalidateCatalogCache();
  t.after(invalidateCatalogCache);
  const start = Date.parse('2026-12-13T09:00:00Z');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const product = { id: 'nac', title: 'NAC', price: 100, updatedAt: new Date(start) };
  const prisma = { product: { findMany: async () => [product] } };
  assert.ok((await generateFacebookXmlFeed(prisma)).includes('v=' + start));
  now += 9 * 60 * 1000;
  product.updatedAt = new Date(now);
  await generateFacebookCsvFeed(prisma);
  now += 2 * 60 * 1000;
  const xml = await generateFacebookXmlFeed(prisma);
  assert.ok(xml.includes('v=' + product.updatedAt.getTime()));
});

test('a pending feed read cannot restore stale images after invalidation', async (t) => {
  invalidateCatalogCache();
  t.after(invalidateCatalogCache);
  let finishRead;
  const pending = new Promise(resolve => { finishRead = resolve; });
  const oldFeed = generateFacebookXmlFeed({ product: { findMany: () => pending } });
  invalidateCatalogCache();
  const product = { id: 'nac', title: 'NAC', price: 100, updatedAt: new Date(2000) };
  const prisma = { product: { findMany: async () => [product] } };
  await generateFacebookXmlFeed(prisma);
  finishRead([{ ...product, updatedAt: new Date(1000) }]);
  await oldFeed;
  assert.ok((await generateFacebookXmlFeed(prisma)).includes('v=2000'));
});

test('gallery parser preserves commas inside JSON-encoded image URLs', () => {
  const { parseProductImages } = require('../src/utils/productImages');
  const url = 'https://images.example/f_auto,q_auto/product.jpg';
  assert.deepEqual(parseProductImages(JSON.stringify([url, ' /uploads/back.jpg '])), [url, '/uploads/back.jpg']);
  assert.deepEqual(parseProductImages(null), []);
});

test('feed image revisions change when a saved product is updated without changing product IDs', async () => {
  invalidateCatalogCache();
  const product = { id: 'versioned', title: 'Updated photo', price: 200, image: '/uploads/new.jpg', images: '["/uploads/back.jpg"]', updatedAt: new Date('2026-10-24') };
  const xml = await generateFacebookXmlFeed({ product: { findMany: async () => [product] } });
  const revision = product.updatedAt.getTime();
  assert.ok(xml.includes(`<g:id>versioned</g:id>`));
  assert.ok(xml.includes(`/api/catalog/image/versioned.jpg?format=square-v2&amp;v=${revision}&amp;meta_image_rev=2</g:image_link>`));
  assert.ok(!xml.includes(`<g:additional_image_link>`));
  invalidateCatalogCache();
});

test('Google Merchant XML feed emits clean manufacturer brand, gtin/mpn from specs, and valid availability', async () => {
  invalidateCatalogCache();
  const product = {
    id: 'gmc_prod_1',
    title: 'NOW Vitamin D3 5000 IU',
    seoDesc: 'Original Vitamin D3 softgels in Egypt.',
    price: 450,
    oldPrice: 520,
    image: '/uploads/vitd3.jpg',
    specifications: JSON.stringify([{ label: 'Barcode / GTIN', value: '733739003737' }, { label: 'SKU', value: 'NOW-00373' }]),
    createdAt: new Date('2026-12-01'),
    updatedAt: new Date('2026-12-06'),
    category: { name: 'فيتامينات ومعادن', nameEn: 'Vitamins' },
    brand: { name: 'NOW Foods', nameEn: 'NOW Foods' },
  };
  const xml = await generateGoogleMerchantXmlFeed({ product: { findMany: async () => [product] } }, 'https://the-vitahub.com');
  assert.doesNotMatch(xml, /meta_image_rev/);
  assert.match(xml, /<g:brand><!\[CDATA\[NOW Foods\]\]><\/g:brand>/);
  assert.doesNotMatch(xml, /The VitaHub - NOW Foods/);
  assert.match(xml, /<g:gtin>733739003737<\/g:gtin>/);
  assert.match(xml, /<g:mpn>NOW-00373<\/g:mpn>/);
  assert.match(xml, /<g:identifier_exists>true<\/g:identifier_exists>/);
  assert.match(xml, /<g:availability>in_stock<\/g:availability>/);
  invalidateCatalogCache();
});
