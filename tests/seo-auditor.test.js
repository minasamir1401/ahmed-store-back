const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  extractSupplementAttributes,
  buildProductSearchQueries,
  filterRelevantSearchSuggestions,
  filterRelevantWebReferences,
  buildSimilarProductsMap,
  auditSingleProduct,
  runCatalogSeoAudit,
  computeProjectedAudit,
  generateSeoSuggestionForProduct,
  getMaskedSeoSettings,
  validateApprovedSeoFields,
  applyApprovedSeoChanges,
  rollbackSeoModification,
} = require('../src/services/seoAuditorService');
const {
  scoreNihCandidate,
  extractStatementsByType,
  parseCertifications,
  autofillProductFromOpenSearch,
  normalizeBarcode,
} = require('../src/services/openProductAutofillService');
const {
  isPlaceholderBrand,
  normalizeSupplementTypos,
  areBrandsEquivalent,
  detectBrandAndOrigin,
  isBrandPresentInText,
  isSupplementDomainRelevant,
  checkVariantCompatibility,
  isExcipientFillerStatement,
  isNutritionOrSupplementText,
  normalizeArabicSupplementToEnglish,
  isTopicalProduct,
  validateLabelCandidateCompatibility,
  detectProductDataMismatches,
} = require('../src/services/trustedSupplementSources');

test('smart similarity distinguishes different strengths and pack sizes instead of falsely marking them duplicates', () => {
  const products = [
    {
      id: 'p1',
      title: 'ناو فيتامين د3 5000 وحدة دولية، 120 كبسولة هلامية',
      titleEn: 'NOW Vitamin D3 5000 IU 120 Softgels',
      price: 550,
      image: '/uploads/d3-5000.webp',
      categoryId: 'cat1',
      category: { id: 'cat1', name: 'فيتامينات ومعادن', nameEn: 'Vitamins' },
      brandId: 'b1',
      brand: { id: 'b1', name: 'NOW Foods', nameEn: 'NOW Foods' },
      ingredients: 'Vitamin D3 5000 IU',
    },
    {
      id: 'p2',
      title: 'ناو فيتامين د3 1000 وحدة دولية، 180 كبسولة هلامية',
      titleEn: 'NOW Vitamin D3 1000 IU 180 Softgels',
      price: 390,
      image: '/uploads/d3-1000.webp',
      categoryId: 'cat1',
      category: { id: 'cat1', name: 'فيتامينات ومعادن', nameEn: 'Vitamins' },
      brandId: 'b1',
      brand: { id: 'b1', name: 'NOW Foods', nameEn: 'NOW Foods' },
      ingredients: 'Vitamin D3 1000 IU',
    },
    {
      id: 'p3',
      title: 'ناو فيتامين د3 5000 وحدة دولية، 120 كبسولة هلامية',
      titleEn: 'NOW Vitamin D3 5000 IU 120 Softgels',
      price: 550,
      image: '/uploads/d3-5000-copy.webp',
      categoryId: 'cat1',
      category: { id: 'cat1', name: 'فيتامينات ومعادن', nameEn: 'Vitamins' },
      brandId: 'b1',
      brand: { id: 'b1', name: 'NOW Foods', nameEn: 'NOW Foods' },
      ingredients: 'Vitamin D3 5000 IU',
    },
  ];

  const attrs1 = extractSupplementAttributes(products[0]);
  assert.ok(attrs1.strengths.some((s) => s.includes('5000')));
  assert.ok(attrs1.packCounts.some((s) => s.includes('120')));

  const simMap = buildSimilarProductsMap(products);
  const p1Matches = simMap.get('p1');
  const variantMatch = p1Matches.find((m) => m.id === 'p2');
  const dupMatch = p1Matches.find((m) => m.id === 'p3');

  assert.equal(variantMatch?.relationType, 'variant_difference');
  assert.ok(variantMatch?.differences.length > 0);
  assert.equal(dupMatch?.relationType, 'potential_duplicate');
});

test('runCatalogSeoAudit computes accurate scores, issue flags, and summary metrics across 16 checks', () => {
  const products = [
    {
      id: 'good-1',
      title: 'ناو مغنيسيوم جلايسينات 200 ملغ، 180 قرص',
      titleEn: 'NOW Magnesium Glycinate 200 mg 180 Tablets',
      seoTitle: 'ناو مغنيسيوم جلايسينات 200 ملغ 180 قرص | NOW',
      seoDesc: 'تسوق ناو مغنيسيوم جلايسينات 200 ملغ بعبوة 180 قرص من NOW الأصلي في مصر لدعم استرخاء العضلات والنوم الصحي من The VitaHub.',
      seoKeywords: 'مغنيسيوم جلايسينات، ناو مغنيسيوم، NOW Magnesium Glycinate، مكملات مغنيسيوم مصر، سعر ناو مغنيسيوم',
      seoKeywordsEn: 'NOW Magnesium Glycinate, magnesium 200mg Egypt, buy magnesium glycinate',
      desc: 'يوفر ناو مغنيسيوم جلايسينات 200 ملغ تركيبة مغنيسيوم مرتبط بالحمض الأميني جلايسين لسهولة الامتصاص والراحة المعدية. عبوة 180 قرصاً تغطي استخداماً يومياً مريحاً لدعم العضلات والأعصاب والنوم الصحي مع شحن سريع داخل مصر.',
      features: '200 ملغ مغنيسيوم جلايسينات\n180 قرصاً',
      usage: 'قرصان يومياً مع الطعام',
      ingredients: 'Magnesium Bisglycinate 200 mg',
      image: '/uploads/mag.webp',
      imageAlt: 'عبوة ناو مغنيسيوم جلايسينات 200 ملغ 180 قرص الأصلية',
      price: 950,
      specifications: JSON.stringify([{ label: 'SKU', value: 'NOW-01289' }]),
      faqs: JSON.stringify([{ question_ar: 'كم عدد الأقراص؟', answer_ar: '180 قرص' }]),
      categoryId: 'cat1',
      category: { id: 'cat1', name: 'فيتامينات ومعادن' },
      brand: { id: 'b1', name: 'NOW Foods' },
    },
    {
      id: 'bad-1',
      title: 'منتج مكرر',
      price: 200,
      image: '/uploads/x.jpg',
      desc: 'منتج مكمل غذائي بالشكل والتركيز والعدد الموضح على العبوة. خيار عملي لمقارنة المنتج.',
      seoKeywords: Array.from({ length: 20 }, (_, i) => `كلمة${i}`).join('، '),
      categoryId: 'cat1',
      category: { id: 'cat1', name: 'فيتامينات ومعادن' },
      brand: null,
    },
  ];

  const audit = runCatalogSeoAudit(products, 'https://the-vitahub.com');
  assert.equal(audit.summary.totalProducts, 2);
  assert.equal(audit.summary.auditedProducts, 2);

  const goodRes = audit.results.find((r) => r.id === 'good-1');
  const badRes = audit.results.find((r) => r.id === 'bad-1');
  assert.ok(goodRes.score >= 85);
  assert.equal(goodRes.statusTier, 'excellent');
  assert.ok(badRes.score < 50);
  assert.ok(badRes.issueCodes.includes('missing_meta_desc'));
  assert.ok(badRes.issueCodes.includes('boilerplate_content'));
  assert.ok(badRes.issueCodes.includes('keyword_stuffing'));
});

test('applyApprovedSeoChanges validates, prevents duplicate saves, snapshots old values, and rolls back cleanly', async () => {
  const store = {
    products: new Map([
      ['p1', {
        id: 'p1',
        title: 'منتج أصلي',
        seoTitle: null,
        seoTitleEn: null,
        seoDesc: 'وصف قديم',
        seoDescEn: null,
        seoKeywords: 'قديم',
        seoKeywordsEn: null,
        desc: 'وصف تفصيلي قديم للمنتج',
        descEn: null,
        imageAlt: 'ALT قديم',
      }],
    ]),
    auditLogs: new Map(),
  };

  let logSeq = 1;
  const mockPrisma = {
    $transaction: async (cb) => cb({
      product: {
        findUnique: async ({ where }) => structuredClone(store.products.get(where.id) || null),
        update: async ({ where, data }) => {
          const cur = store.products.get(where.id);
          const next = { ...cur, ...data };
          store.products.set(where.id, next);
          return structuredClone(next);
        },
      },
      auditLog: {
        findUnique: async ({ where }) => structuredClone(store.auditLogs.get(where.id) || null),
        create: async ({ data }) => {
          const id = `log_${logSeq++}`;
          const row = { id, ...data, createdAt: new Date() };
          store.auditLogs.set(id, row);
          return structuredClone(row);
        },
        update: async ({ where, data }) => {
          const cur = store.auditLogs.get(where.id);
          const next = { ...cur, ...data };
          store.auditLogs.set(where.id, next);
          return structuredClone(next);
        },
      },
    }),
  };

  // Validation guard
  assert.equal(validateApprovedSeoFields({ seoTitle: 'x'.repeat(150) }).valid, false);

  // First apply succeeds and records snapshotBefore
  const res1 = await applyApprovedSeoChanges(
    mockPrisma,
    [{ productId: 'p1', seoTitle: 'عنوان SEO جديد', seoDesc: 'وصف ميتا جديد ومحسّن للمنتج الأصلي', imageAlt: 'ALT جديد' }],
    { id: 'admin1', email: 'admin@test.com' },
    '127.0.0.1'
  );
  assert.equal(res1.applied.length, 1);
  assert.equal(store.products.get('p1').seoDesc, 'وصف ميتا جديد ومحسّن للمنتج الأصلي');

  // Re-applying identical data prevents duplicate save
  const res2 = await applyApprovedSeoChanges(
    mockPrisma,
    [{ productId: 'p1', seoTitle: 'عنوان SEO جديد', seoDesc: 'وصف ميتا جديد ومحسّن للمنتج الأصلي', imageAlt: 'ALT جديد' }],
    { id: 'admin1', email: 'admin@test.com' },
    '127.0.0.1'
  );
  assert.equal(res2.applied.length, 0);
  assert.equal(res2.skipped.length, 1);

  // Rollback restores exact previous values and prevents double rollback
  const rb1 = await rollbackSeoModification(mockPrisma, res1.applied[0].logId, { id: 'admin1', email: 'admin@test.com' }, '127.0.0.1');
  assert.equal(rb1.restored.seoDesc, 'وصف قديم');
  assert.equal(rb1.restored.seoTitle, null);
  await assert.rejects(
    () => rollbackSeoModification(mockPrisma, res1.applied[0].logId, { id: 'admin1', email: 'admin@test.com' }, '127.0.0.1'),
    /مسبقاً/
  );
});

test('getMaskedSeoSettings exposes keyless Google open search toggles and query builder extracts concise terms', () => {
  const settings = getMaskedSeoSettings({
    seo_search_country: 'eg',
    seo_enable_google_web: true,
    seo_enable_google_shop: true,
    seo_enable_ddg: false,
    seo_enable_yahoo: true,
    seo_enable_wiki_news: true,
  });
  assert.equal(settings.searchMode, 'google_open_search');
  assert.equal(settings.seo_search_country, 'eg');
  assert.equal(settings.seo_enable_ddg, false);
  assert.equal('openrouter_api_key' in settings, false);

  const sampleProduct = {
    id: 'p_vitex',
    title: 'سولاراي فيتكس 400 ملغ، 100 كبسولة نباتية',
    titleEn: 'Solaray Vitex 400mg 100 VegCaps',
    brand: { id: 'b1', name: 'Solaray', nameEn: 'Solaray' },
    category: { id: 'c1', name: 'فيتامينات ومعادن' },
  };
  const attrs = extractSupplementAttributes(sampleProduct);
  const queries = buildProductSearchQueries(sampleProduct, attrs);
  assert.equal(queries.arTopic, 'فيتكس');
  assert.equal(queries.enBrandPlusCore, 'Solaray vitex');
  assert.ok(queries.arPriceQuery.includes('سعر'));

  const filtered = filterRelevantSearchSuggestions(
    ['حبوب فيتكس للحمل', 'حبوب vitix للبهاق', 'solaray vitex 400 mg'],
    sampleProduct,
    attrs
  );
  assert.equal(filtered.includes('حبوب vitix للبهاق'), false);
  assert.ok(filtered.includes('solaray vitex 400 mg'));

  const nowD3Product = {
    title: 'ناو فيتامين د3 5000 وحدة دولية، 120 كبسولة هلامية',
    titleEn: 'NOW Foods Vitamin D-3 5000 IU 120 Softgels',
    brand: { id: 'b2', name: 'NOW Foods', nameEn: 'NOW Foods' },
    category: { id: 'c1', name: 'فيتامينات ومعادن' },
  };
  const nowAttrs = extractSupplementAttributes(nowD3Product);
  const nowFiltered = filterRelevantSearchSuggestions(
    [
      'now foods vitamin d3 5000 iu',
      'now vitamin d3 50000 iu',
      'now vitamin d3 with k2',
      'vitamin d3 gummies 5000 iu',
      'solgar vitamin d3 5000',
      'فيتامين د3 اون تارجت',
      'vitamin d3 (cholecalciferol',
      'vitamin d3 5000 iu untuk apa',
      'vitamin d3 5000 iu nearby',
      'سعر فيتامين د3 5000 ناو',
    ],
    nowD3Product,
    nowAttrs
  );
  assert.ok(nowFiltered.includes('now foods vitamin d3 5000 iu'));
  assert.ok(nowFiltered.includes('سعر فيتامين د3 5000 ناو'));
  assert.equal(nowFiltered.includes('now vitamin d3 50000 iu'), false);
  assert.equal(nowFiltered.includes('now vitamin d3 with k2'), false);
  assert.equal(nowFiltered.includes('vitamin d3 gummies 5000 iu'), false);
  assert.equal(nowFiltered.includes('solgar vitamin d3 5000'), false);
  assert.equal(nowFiltered.includes('فيتامين د3 اون تارجت'), false);
  assert.equal(nowFiltered.includes('vitamin d3 (cholecalciferol'), false);
  assert.equal(nowFiltered.includes('vitamin d3 5000 iu untuk apa'), false);
  assert.equal(nowFiltered.includes('vitamin d3 5000 iu nearby'), false);
});

test('openProductAutofillService ranks NIH candidates by brand, strength, pack count, and excludes combo formulas', () => {
  const exact120Softgel = {
    _source: {
      brandName: 'NOW',
      fullName: 'High Potency Vitamin D-3 5,000 IU',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Softgel Capsule' },
      netContents: [{ quantity: 120, unit: 'Softgel', display: '120 Softgels' }],
    },
  };
  const wrongCount240 = {
    _source: {
      brandName: 'NOW',
      fullName: 'Vitamin D-3 5,000 IU',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Softgel Capsule' },
      netContents: [{ quantity: 240, unit: 'Softgel', display: '240 Softgels' }],
    },
  };
  const comboWithMk7 = {
    _source: {
      brandName: 'NOW',
      fullName: 'Mega D-3 5,000 IU & MK-7',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Capsule' },
      netContents: [{ quantity: 120, unit: 'Capsule', display: '120 Capsules' }],
    },
  };
  const wrongBrand = { _source: { brandName: 'Nordic Naturals', fullName: 'Vitamin D3 5000', offMarket: 1 } };
  const wrongVitaminA = { _source: { brandName: 'NOW', fullName: 'Vitamin A 25,000 IU', offMarket: 0 } };

  const exactScore = scoreNihCandidate(exact120Softgel, 'NOW Foods', ['vitamin', 'd3'], ['5000'], ['120'], 'softgel', 'now foods vitamin d3 5000 iu 120 softgels');
  const count240Score = scoreNihCandidate(wrongCount240, 'NOW Foods', ['vitamin', 'd3'], ['5000'], ['120'], 'softgel', 'now foods vitamin d3 5000 iu 120 softgels');
  const comboScore = scoreNihCandidate(comboWithMk7, 'NOW Foods', ['vitamin', 'd3'], ['5000'], ['120'], 'softgel', 'now foods vitamin d3 5000 iu 120 softgels');
  const wrongScore = scoreNihCandidate(wrongBrand, 'NOW Foods', ['vitamin', 'd3'], ['5000'], ['120'], 'softgel', 'now foods vitamin d3 5000 iu 120 softgels');
  const wrongVitAScore = scoreNihCandidate(wrongVitaminA, 'NOW Foods', ['vitamin', 'd3'], ['5000'], ['120'], 'softgel', 'now foods vitamin d3 5000 iu 120 softgels');
  assert.ok(exactScore > count240Score, `Exact 120ct (${exactScore}) should outrank 240ct (${count240Score})`);
  assert.ok(comboScore < 0, `D3 + MK-7 combo should be disqualified when MK-7 is not in product title, got ${comboScore}`);
  assert.ok(exactScore > wrongScore);
  assert.ok(exactScore > 90 && wrongVitAScore < 0, `Vitamin A should be disqualified for D3 query, got ${wrongVitAScore}`);

  const st = extractStatementsByType([
    { type: 'Suggested/Recommended/Usage/Directions', notes: 'Take 1 capsule daily with a meal.' },
    { type: 'Precautions re: Children', notes: 'Keep out of reach of children.' },
  ]);
  assert.equal(st.directions.length, 1);
  assert.equal(st.warnings.length, 1);

  const certs = parseCertifications(
    { statements: [{ notes: 'Non-GMO and Vegetarian capsule' }], claims: [] },
    { labels_tags: ['en:gluten-free'] }
  );
  assert.equal(certs.nonGmo, true);
  assert.equal(certs.vegan, false);
  assert.equal(certs.glutenFree, true);
  assert.equal(certs.dairyFree, false);
});

test('Vitex matches the exact label UPC and keeps catalog categories, label facts and science consistent', async (t) => {
  const bottle = {
    id: 296307,
    brandName: 'Solaray',
    fullName: 'Vitex 400 mg',
    physicalState: { langualCodeDescription: 'Capsule' },
    netContents: [{ quantity: 100, unit: 'VegCap(s)', display: '100 VegCap(s)' }],
    servingSizes: [{ minQuantity: 1, maxQuantity: 1, minDailyServings: 2, maxDailyServings: 2, unit: 'VegCap(s)' }],
    servingsPerContainer: '100',
    ingredientRows: [{ name: 'Vitex', quantity: [{ quantity: 400, unit: 'mg' }] }],
    upcSku: '0 76280 01645 1',
    statements: [
      { type: 'General Statements: All Other Content', notes: "Since 1973, we've scoured the globe. Discussion: Vitex, also known as chaste tree, is a flowering shrub." },
      { type: 'Storage', notes: 'Store in a cool, dry place.' },
    ],
  };
  const wrongBarcode = '036000291452';
  const expectedUpc = '076280016451';
  const nihQueries = [];
  assert.equal(normalizeBarcode('٠ ٧٦٢٨٠ ٠١٦٤٥ ١'), '076280016451');
  assert.equal(normalizeBarcode('076280016452'), '');
  assert.deepEqual(extractStatementsByType(bottle.statements).discussion, ['Vitex, also known as chaste tree, is a flowering shrub.']);
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    if (url.hostname === 'api.ods.od.nih.gov' && url.pathname.endsWith('/search-filter')) {
      nihQueries.push(url.searchParams.get('q'));
      return Response.json({ hits: [{ _id: String(bottle.id), _source: bottle }] });
    }
    if (url.hostname === 'api.ods.od.nih.gov' && url.pathname.endsWith('/296307')) {
      return Response.json(bottle);
    }
    if (url.hostname === 'suggestqueries.google.com') {
      return Response.json(['', ['solaray vitex 400 mg 100 vegcaps', 'solaray vitex extract 225 mg', 'solaray vitex 400 mg 180 vegcaps']]);
    }
    if (['solaray.com', 'www.vitacost.com'].includes(url.hostname)) {
      if (url.pathname === '/search/suggest.json') {
        return Response.json({ resources: { results: { products: url.searchParams.get('q') === expectedUpc ? [{ handle: 'vitex' }] : [] } } });
      }
      return Response.json({
        id: 'vitex-variant',
        title: 'Solaray Vitex 400 mg 100 VegCaps',
        vendor: 'Solaray',
        variants: [{ barcode: expectedUpc, sku: 'VITEX-SKU', weight: url.hostname === 'www.vitacost.com' ? 81 : 0 }],
        description: '<h3>Description</h3><ul><li>Lab Verified</li><li>Non GMO Project Verified</li></ul><h3>Warnings</h3><p>Keep out of reach of children.</p>',
      });
    }
    if (url.hostname === 'www.target.com') {
      const dimensions = { depth: 2, width: 2, height: 4, dimension_unit_of_measure: 'INCH' };
      return new Response(JSON.stringify({ package_dimensions: dimensions, primary_barcode: expectedUpc }));
    }
    return new Response('', { status: 503 });
  });

  const input = {
    title: 'سولاراي فيتكس 400 ملغ، 100 كبسولة نباتية',
    titleEn: 'Solaray Vitex 400mg 100 VegCaps',
    brandName: 'Solaray',
    categoryName: 'البشرة والشعر',
  };
  const result = await autofillProductFromOpenSearch({ ...input, barcode: bottle.upcSku });
  assert.equal(result.matchedLabel.id, '296307');
  assert.equal(result.verification.matchedByBarcode, true);
  assert.equal(result.verification.categoryConflict, true);
  assert.equal(result.verification.suggestedCategory, 'صحة المرأة والتوازن الهرموني');
  assert.deepEqual(result.fields.supplementFacts.map(({ name, amount }) => [name, amount]), [['فيتكس', '400 mg']]);
  assert.deepEqual(result.fields.sizeOptions, [{ size: '100 كبسولة نباتية', sizeEn: '100 VegCaps' }]);
  assert.equal(result.fields.supplementFacts[0].amount_ar, '400 ملغ');
  assert.equal(result.fields.keyInfo.servingSize_en, '1 VegCap');
  assert.equal(result.fields.keyInfo.dailyServingSize_en, '2 VegCaps per day');
  assert.equal(result.fields.keyInfo.totalServings, '100');
  assert.equal(result.fields.keyInfo.bestBefore, undefined);
  assert.equal(result.fields.productSpecs.sku, 'VITEX-SKU');
  assert.equal(result.fields.productSpecs.upc, expectedUpc);
  assert.equal(result.fields.productSpecs.shippingWeight_en, '81 g');
  assert.equal(result.fields.productSpecs.dimensions_en, '5.1 × 5.1 × 10.2 cm');
  assert.equal(result.fields.certifications.labVerified, true);
  assert.equal(result.fields.certifications.nonGmo, true);
  assert.equal(result.fields.certifications.glutenFree, undefined);
  assert.match(result.fields.warningsEn, /Keep out of reach of children/);
  assert.match(result.fields.warnings, /الحمل أو الرضاعة/);
  assert.match(result.fields.seoDescEn, /400 mg per serving/);
  assert.ok(result.fields.desc.startsWith(input.title + '\n\nنظرة عامة\n\n'));
  assert.match(result.fields.desc, /حجم العبوة والشكل: 100 كبسولة نباتية \(VegCaps\)\n/);
  assert.match(result.fields.desc, /معلومات علمية مرجعية:\n\nالفيتكس \(Vitex\)، المعروف باسم شجرة العفة/);
  assert.match(result.fields.directions, /يُحفظ في مكان بارد وجاف\./);
  assert.doesNotMatch(result.fields.desc, /البشرة والشعر|Since 1973|منذ عام 1973|VegCap\(s\)/);
  assert.deepEqual(result.research.googleWebSuggestions, ['solaray vitex 400 mg 100 vegcaps']);
  assert.ok(result.research.openWebReferences.some((reference) => reference.link === 'https://dsld.od.nih.gov/label/296307'));

  const noMatch = await autofillProductFromOpenSearch({ ...input, categoryName: '', barcode: wrongBarcode });
  assert.deepEqual(nihQueries, ['076280016451', wrongBarcode]);
  assert.equal(noMatch.matchedLabel, null);
  assert.equal(noMatch.verification.matchedByBarcode, false);
  assert.equal(noMatch.verification.categoryConflict, false);
  assert.equal(noMatch.fields.keyInfo.totalServings, undefined);
  assert.equal(noMatch.fields.supplementFacts, undefined);
  assert.equal(noMatch.fields.productSpecs.shippingWeight, undefined);
  assert.equal(noMatch.research.openWebReferences.some((reference) => reference.source === 'NIH DSLD'), false);
});

test('trustedSupplementSources blocks cross-origin US labels on Egyptian brands and catches data mismatches', () => {
  const egyptOrigin = detectBrandAndOrigin('', 'إنفينيتي بيوفيتا جاميز للشعر 60', 'Infinity Biovita Gummies 60');
  assert.equal(egyptOrigin.isEgyptianBrand, true);
  assert.equal(egyptOrigin.countryCode, 'EG');
  assert.equal(egyptOrigin.detectedBrand, 'Infinity Pharma');

  const ukOrigin = detectBrandAndOrigin('Vitabiotics', 'Vitabiotics Wellwoman 30 Tablets');
  assert.equal(ukOrigin.countryCode, 'GB');

  // Wikipedia music/movie/statistics garbage must fail nutrition filter
  assert.equal(
    isNutritionOrSupplementText(
      'Decoded Feedback is a Canadian musical project which incorporates styles of electro-industrial and aggrotech.',
      'Decoded Feedback'
    ),
    false
  );
  assert.equal(
    isNutritionOrSupplementText(
      'Biostatistics is the development and application of statistical methods to a wide range of topics in clinical medicine.',
      'Biostatistics'
    ),
    false
  );
  assert.equal(
    isNutritionOrSupplementText(
      'Biotin, also known as vitamin B7, is a water-soluble B-vitamin involved in metabolic processes.',
      'Biotin'
    ),
    true
  );

  // Softgel "do not chew" / competing Nature's Way Alive label must be rejected for Infinity Gummies
  const gummyVsSoftgel = validateLabelCandidateCompatibility({
    targetForm: 'gummy',
    targetBrandMeta: egyptOrigin,
    candidateBrand: "Nature's Way",
    candidateTitle: "Alive! Hair, Skin & Nails 60 Softgels",
    candidateText: 'Take 2 softgels daily. Swallow whole, do not chew. Gelatin and beeswax.',
  });
  assert.equal(gummyVsSoftgel.ok, false);

  const softgelVsGummy = validateLabelCandidateCompatibility({
    targetForm: 'softgel',
    targetBrandMeta: detectBrandAndOrigin('NOW Foods'),
    candidateBrand: 'NOW',
    candidateTitle: 'Vitamin D3 5000 IU Gummies',
    candidateText: 'Chew 2 gummies daily.',
  });
  assert.equal(softgelVsGummy.ok, false);

  // Audit check detects ALL 4 contradiction types simultaneously even on an otherwise filled product
  const corruptedProduct = {
    id: 'bad-infinity-biovita',
    price: 450,
    image: '/uploads/infinity-biovita.webp',
    title: 'إنفينيتي بيوفيتا جاميز للشعر والأظافر، 60 علكة للمضغ',
    titleEn: 'Infinity Biovita Hair Gummies 60',
    desc: 'وصف منسوخ من Nature\'s Way Alive صُنع في الولايات المتحدة الأمريكية عبوة مستوردة يحتوي على 2 كبسولة هلامية وكولاجين وهيالورونيك.',
    usage: 'تناول 2 كبسولة هلامية يومياً مع كوب ماء، لا تمضغ.',
    ingredients: 'بيوتين، جيلاتين بقري، شمع عسل.',
    features: 'مناسب للنباتيين وعلكة سهلة المضغ',
    seoTitle: 'إنفينيتي بيوفيتا جاميز للشعر 60 علكة',
    seoDesc: 'تسوق إنفينيتي بيوفيتا جاميز للشعر والأظافر 60 علكة للمضغ بتركيبة الفيتامينات الأصلية من Infinity في مصر عبر The VitaHub.',
    seoKeywords: 'إنفينيتي بيوفيتا جاميز، فيتامين للشعر، infinity biovita gummies',
    imageAlt: 'إنفينيتي بيوفيتا جاميز للشعر 60 علكة',
    specifications: JSON.stringify({ sku: 'INF-BIO-60' }),
    faqs: JSON.stringify([{ question_ar: 'ما عدد القطع؟', answer_ar: '60 علكة' }]),
    certifications: JSON.stringify({ vegan: true }),
    keyInfo: JSON.stringify({ origin: 'الولايات المتحدة الأمريكية' }),
    brand: { id: 'b-inf', name: 'Infinity', nameEn: 'Infinity' },
    category: { id: 'c-1', name: 'فيتامينات' },
  };
  const mismatches = detectProductDataMismatches(corruptedProduct);
  const codes = mismatches.map((m) => m.code);
  assert.ok(codes.includes('mismatch_form_usage'));
  assert.ok(codes.includes('mismatch_vegan_ingredients'));
  assert.ok(codes.includes('mismatch_origin_country'));
  assert.ok(codes.includes('mismatch_cross_brand'));

  const auditRes = runCatalogSeoAudit([corruptedProduct]);
  assert.equal(auditRes.results[0].statusTier, 'needs_review');

  // Verify GDU ("وحدة هضم جيلاتيني") & "خالية من الجيلاتين" do not false-positive
  const cleanBromelain = {
    id: 'clean-bromelain',
    title: 'ناو بروميلين 500 ملغ، 120 كبسولة نباتية',
    titleEn: 'Now Bromelain 500mg 120 Veg',
    desc: 'فعالية قياسية 2400 وحدة هضم جيلاتيني (2400 GDU/g) في كبسولة نباتية خالية من الجيلاتين الحيواني.',
    usage: 'تناول كبسولة نباتية واحدة مع الوجبات.',
    ingredients: 'بروميلين داخل كبسولة سليلوز نباتية خالية من الجيلاتين.',
    certifications: JSON.stringify({ vegan: true }),
    brand: { id: 'b-now', name: 'NOW Foods', nameEn: 'NOW Foods' },
  };
  assert.equal(detectProductDataMismatches(cleanBromelain).length, 0);
});

test('autofillProductFromOpenSearch respects Egyptian origin and gummy dosage form for Infinity Biovita', async () => {
  const res = await autofillProductFromOpenSearch({
    title: 'إنفينيتي بيوفيتا جاميز للشعر 60',
    titleEn: 'Infinity Biovita Gummies 60',
    brandName: '',
    translateFn: async (t) => t,
  });
  assert.equal(res.matchedLabel, null);
  assert.equal(res.verification?.isEgyptianBrand, true);
  assert.equal(res.verification?.originCode, 'EG');
  assert.ok((res.fields?.keyInfo?.origin || '').includes('مصر'));
  assert.equal(/الولايات المتحدة|United States|Decoded Feedback|لا تمضغ|كبسولة هلامية/i.test(`${res.fields?.desc} ${res.fields?.descEn}`), false);
});

test('strict pack-count, chemical-variant, excipient-filter, and category-domain protections prevent Carnitine/count mismatches', async () => {
  // 1. Chemical variant firewall: Acetyl L-Carnitine must reject Tartrate & Magnesium Glycinate must reject Oxide
  assert.equal(
    checkVariantCompatibility('Acetyl L-Carnitine 500mg 60 Veg', 'L-Carnitine Tartrate 500mg').ok,
    false
  );
  assert.equal(
    checkVariantCompatibility('Magnesium Glycinate 400mg', 'Magnesium Oxide 400mg').ok,
    false
  );

  // 2. Pack count hard gate in scoreNihCandidate: 100ct / 180ct must be disqualified (-100) for 60ct SKU
  const carnitine100Hit = {
    _source: {
      brandName: 'NOW',
      fullName: 'Acetyl-L-Carnitine 500 mg',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Capsule' },
      netContents: [{ quantity: 100, unit: 'Veg Capsule', display: '100 Veg Capsule(s)' }],
    },
  };
  const carnitine60Score = scoreNihCandidate(
    carnitine100Hit,
    'NOW Foods',
    ['acetyl', 'carnitine'],
    ['500'],
    ['60'],
    'capsule',
    'now foods acetyl l-carnitine 500mg 60 veg capsules'
  );
  assert.ok(carnitine60Score < 0, `100ct bottle should be disqualified for 60ct request, got ${carnitine60Score}`);

  // 3. Excipient filter rejects capsule shell statements from scientific reference
  assert.equal(isExcipientFillerStatement('تتكون الكبسولة من هيدروكسي بروبيل ميثيل السليلوز'), true);
  assert.equal(
    isExcipientFillerStatement('Acetyl-L-carnitine facilitates movement of acetyl-CoA into the mitochondria.'),
    false
  );

  // 4. Data Mismatch Auditor detects count contradiction (60 vs 180), variant contradiction (Acetyl vs Tartrate), and wrong category (Skin & Hair)
  const mismatchedAlcar = {
    id: 'bad-alcar',
    price: 780,
    image: '/uploads/alcar.webp',
    title: 'أسيتيل إل-كارنيتين 500 ملغ، 60 كبسولة نباتية',
    titleEn: 'Acetyl L-Carnitine 500mg 60 Veg Capsules',
    desc: 'مكمل ضمن فئة البشرة والشعر. ل-كارنيتين 500 في صورة طرطرات ل-كارنيتين (L-Carnitine Tartrate). حصص لكل حاوية: 180.',
    features: 'حجم الحصة: 1 كبسولة — حصص لكل حاوية: 180',
    ingredients: 'L-Carnitine Tartrate 500mg, Hydroxypropyl methylcellulose',
    seoTitle: 'أسيتيل إل-كارنيتين 500 ملغ 60 كبسولة',
    seoDesc: 'تسوق أسيتيل إل-كارنيتين 500 ملغ 60 كبسولة نباتية لدعم الطاقة والتركيز في مصر من The VitaHub.',
    seoKeywords: 'أسيتيل إل-كارنيتين، acetyl l-carnitine',
    imageAlt: 'أسيتيل إل-كارنيتين 500 ملغ',
    keyInfo: JSON.stringify({ totalServings: '180' }),
    brand: { id: 'b-now', name: 'NOW Foods', nameEn: 'NOW Foods' },
    category: { id: 'c-skin', name: 'البشرة والشعر' },
  };
  const mmCodes = detectProductDataMismatches(mismatchedAlcar).map((m) => m.code);
  assert.ok(mmCodes.includes('mismatch_chemical_variant'));
  assert.ok(mmCodes.includes('mismatch_pack_count_servings'));
  assert.ok(mmCodes.includes('mismatch_category'));

  // 5. Autofill for NOW Acetyl L-Carnitine 500mg 60 Veg with conflicting "البشرة والشعر" category:
  //    Never mounts 100ct/180ct/50 servings, fixes category domain in copy, uses scientific Acetylcarnitine ref
  const autoAlcar = await autofillProductFromOpenSearch({
    title: 'أسيتيل إل-كارنيتين 500 ملغ، 60 كبسولة نباتية',
    titleEn: 'NOW Foods Acetyl L-Carnitine 500mg 60 Veg Capsules',
    brandName: 'NOW Foods',
    categoryName: 'البشرة والشعر',
    translateFn: async (t) => t,
  });
  assert.equal(autoAlcar.matchedLabel, null);
  assert.equal(autoAlcar.fields?.keyInfo?.totalServings, undefined);
  assert.equal(autoAlcar.fields?.certifications?.vegan, undefined);
  assert.equal(autoAlcar.verification?.categoryConflict, true);
  assert.equal(/البشرة والشعر|Tartrate|طرطرات|180|50\s*servings/i.test(`${autoAlcar.fields?.desc} ${autoAlcar.fields?.descEn}`), false);
  assert.ok(/60/.test(autoAlcar.fields?.desc || ''));

  // 6. Smart Dosage Calculator auto-populated with domain goals, exact serving unit & bilingual fields
  const calc = autoAlcar.fields?.dosageCalculator;
  assert.equal(calc?.enabled, true);
  assert.equal(calc?.genderTarget, 'both');
  assert.ok(Array.isArray(calc?.rules) && calc.rules.length === 2);
  assert.ok(/كبسولة نباتية/.test(calc.rules[0].maleCapsules));
  assert.ok(/Veg Capsule/i.test(calc.rules[0].maleCapsules_en));

  // 7. Arabic chemical normalization ("استيل ل-كرنتين" -> Acetyl L-Carnitine, never "Estel"), topical & Egyptian derm brands, and comparative-prose immunity
  const normAlcar = normalizeArabicSupplementToEnglish('استيل ل-كرنتين 60 كبسولة نباتية 500 ملجم');
  assert.ok(normAlcar.includes('Acetyl L-Carnitine') && normAlcar.includes('60 Veg Capsules') && normAlcar.includes('500 mg'));
  assert.equal(isTopicalProduct('شان كريم مرطب للبشرة 100 مل'), true);
  assert.equal(detectBrandAndOrigin('', 'شان كريم مرطب').isEgyptianBrand, true);

  const validComparisonMg = {
    id: 'clean-mg-citrate',
    title: 'ناو سترات المغنيسيوم 200 ملغ، 250 قرص',
    titleEn: 'NOW Magnesium Citrate 200mg 250 Tablets',
    desc: 'امتصاص أفضل مقارنة بأكسيد المغنيسيوم التقليدي.',
    ingredients: 'سترات المغنيسيوم، سليلوز، ثاني أكسيد السيليكون، ستيرات المغنيسيوم.',
    brand: { id: 'b-now', name: 'NOW Foods', nameEn: 'NOW Foods' },
    category: { id: 'c-bones', name: 'عظام ومفاصل' },
  };
  assert.equal(detectProductDataMismatches(validComparisonMg).length, 0);

  // 8. Gummy dosage calculator must use chewable gummy unit rather than capsules
  const infGummyAuto = await autofillProductFromOpenSearch({
    title: 'إنفينيتي بيوفيتا جاميز للشعر 60 علكة',
    titleEn: 'Infinity Biovita Gummies 60',
    brandName: 'Infinity Pharma',
    translateFn: async (t) => t,
  });
  assert.equal(infGummyAuto.fields?.dosageCalculator?.enabled, true);
  assert.ok(/علكة/.test(infGummyAuto.fields?.dosageCalculator?.rules?.[0]?.maleCapsules || ''));
  assert.equal(/كبسولة/.test(JSON.stringify(infGummyAuto.fields?.dosageCalculator || {})), false);
});

test('brand deduplication, comparative comma immunity, health-tips linking, and projectedAudit score work cleanly', async () => {
  assert.equal(isBrandPresentInText('سولاراي فيتكس 400 ملغ', 'Solaray'), true);
  assert.equal(isBrandPresentInText('ناو ماغتين مغنيسيوم إل-ثريونات', 'NOW Foods'), true);

  const mgCommaComparison = {
    id: 'mg-threonate-comma',
    title: 'ناو ماغتين مغنيسيوم إل-ثريونات 90 كبسولة نباتية',
    titleEn: 'NOW Magtein Magnesium L-Threonate 90 Veg Capsules',
    desc: 'صيغة عابرة للدماغ بينما تركز أشكال المغنيسيوم الأخرى مثل السترات أو الأكسيد، على الجهاز الهضمي.',
    descEn: 'Crosses blood-brain barrier unlike basic magnesium oxide or citrate.',
    featuresEn: 'Gentle on digestion without the laxative effect common to magnesium citrate or oxide',
    ingredients: 'مغنيسيوم إل-ثريونات (Magtein)، هيدروكسي بروبيل ميثيل السليلوز.',
    brand: { id: 'b-now', name: 'NOW Foods', nameEn: 'NOW Foods' },
    category: { id: 'c-brain', name: 'الطاقة والأعصاب' },
  };
  assert.equal(detectProductDataMismatches(mgCommaComparison).length, 0);

  const vitexProduct = {
    id: 'vitex-check',
    title: 'سولاراي فيتكس 400 ملغ، 100 كبسولة نباتية',
    titleEn: 'Solaray Vitex Chasteberry 400 mg 100 VegCaps',
    price: 650,
    image: '/uploads/vitex.webp',
    categoryId: 'cat-women',
    category: { id: 'cat-women', name: 'صحة المرأة', nameEn: 'Women Health' },
    brandId: 'b-sol',
    brand: { id: 'b-sol', name: 'Solaray', nameEn: 'Solaray' },
    desc: 'مكمل عشبي يدعم التوازن الهرموني للمرأة وصحة الدورة الشهرية.',
    descEn: 'Herbal hormonal balance supplement supporting women wellness and chasteberry vitality.',
    features: 'دعم هرموني طبيعي|كبسولات نباتية|جودة Solaray',
    seoTitle: 'Vitex',
    seoDesc: 'قصير',
    seoKeywords: 'الفيتكس, التوازن الهرموني, hormonal balance supplement',
  };

  const auditRes = runCatalogSeoAudit([vitexProduct]);
  const auditedItem = auditRes.results[0];
  assert.equal(
    auditedItem.issueCodes.includes('irrelevant_keywords'),
    false
  );

  const res = await generateSeoSuggestionForProduct(
    vitexProduct,
    auditedItem,
    {
      seo_enable_google_web: false,
      seo_enable_google_shop: false,
      seo_enable_ddg: false,
      seo_enable_yahoo: false,
      seo_enable_wiki_news: false,
    },
    {
      blogs: [
        { id: 'blog-vitex-guide', title: 'دليل نبتة كف مريم والفيتكس لتوازن الهرمونات', titleEn: 'Vitex guide' },
      ],
    }
  );

  assert.equal(/\|\s*Solaray/i.test(res.suggestion.seoTitle), false);
  assert.ok(
    res.internalLinks.some((link) => link.type === 'health_tip' && link.url === '/health-tips/blog-vitex-guide')
  );
  assert.ok(res.projectedAudit && res.projectedAudit.score > auditedItem.score);

  const manualProjected = computeProjectedAudit(
    { ...vitexProduct, seoTitle: '', seoDesc: '', seoKeywords: '', imageAlt: '' },
    res.suggestion
  );
  assert.ok(manualProjected.score >= 70);
});

test('edge case 1: Dr. Best Magnesium Glycinate 120 Veg enforces brand alias map, 40-char negation, strict form/count lock, and clean fallback', async (t) => {
  assert.equal(areBrandsEquivalent('Dr. Best', "Doctor's Best"), true);
  assert.equal(areBrandsEquivalent('Dr. Best', 'دكتورز بست'), true);
  assert.equal(areBrandsEquivalent('Dr. Best', 'Dr. Tobias'), false);

  // Negation-aware chemical variant check: "بدون أكسيد" / "without oxide" must NOT incur -18 penalty
  const drBestClean = {
    id: 'dr-best-mg-120',
    title: 'دكتورز بيست مغنيسيوم جلايسينات 105 ملغ، 120 كبسولة نباتية',
    titleEn: 'Dr. Best Magnesium Glycinate 105mg 120 Veg',
    desc: 'مغنيسيوم عالي الامتصاص من Doctor\'s Best (دكتورز بست) بصيغة بيسجلايسينات لطيفة على المعدة وبدون أكسيد المغنيسيوم أو مواد مالئة.',
    descEn: 'High absorption chelated magnesium bisglycinate free of magnesium oxide or unnecessary fillers.',
    usage: 'تناول كبسولتين يومياً (120 كبسولة تكفي لـ 60 حصة).',
    ingredients: 'مغنيسيوم بيسجلايسينات (خالي من أكسيد المغنيسيوم).',
    keyInfo: JSON.stringify({ servingSize: '2 VegCaps', totalServings: '60' }),
    seoTitle: 'دكتورز بيست مغنيسيوم جلايسينات 120 كبسولة نباتية',
    seoDesc: 'تسوق دكتورز بيست مغنيسيوم جلايسينات 105 ملغ 120 كبسولة نباتية في مصر من The VitaHub.',
    seoKeywords: 'دكتورز بيست مغنيسيوم، مغنيسيوم جلايسينات، Dr. Best Magnesium',
    imageAlt: 'عبوة دكتورز بيست مغنيسيوم جلايسينات 120 كبسولة',
    brand: { id: 'b-drbest', name: 'Dr. Best', nameEn: "Doctor's Best" },
    category: { id: 'c-min', name: 'فيتامينات ومعادن' },
  };
  const noFalseMismatches = detectProductDataMismatches(drBestClean);
  assert.equal(noFalseMismatches.length, 0, `Expected 0 mismatches with negation + brand alias, got: ${JSON.stringify(noFalseMismatches)}`);

  // True unnegated oxide inside Glycinate product MUST still be flagged
  const trueOxideConflict = detectProductDataMismatches({
    ...drBestClean,
    ingredients: 'Magnesium Glycinate, Magnesium Oxide 200mg',
  });
  assert.ok(trueOxideConflict.some((m) => m.code === 'mismatch_chemical_variant'));

  // Strict NIH DSLD 3-attribute lock rejects Dr. Tobias (wrong brand), 200mg/1 tablet (wrong form), and 60ct (wrong count)
  const drTobiasHit = {
    _source: {
      brandName: 'Dr. Tobias',
      fullName: 'Magnesium Glycinate 120 VegCaps',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Capsule' },
      netContents: [{ quantity: 120, unit: 'VegCap', display: '120 VegCaps' }],
    },
  };
  const tablet200Hit = {
    _source: {
      brandName: "Doctor's Best",
      fullName: 'High Absorption Magnesium 200 mg',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Tablet' },
      netContents: [{ quantity: 120, unit: 'Tablet', display: '120 Tablets' }],
      servingSizes: [{ minQuantity: 1, unit: 'Tablet' }],
      servingsPerContainer: '120',
    },
  };
  const count60Hit = {
    _source: {
      brandName: "Doctor's Best",
      fullName: 'Magnesium Glycinate 105 mg',
      offMarket: 0,
      physicalState: { langualCodeDescription: 'Capsule' },
      netContents: [{ quantity: 60, unit: 'VegCap', display: '60 VegCaps' }],
    },
  };
  const titleEnTarget = "doctor's best magnesium glycinate 105mg 120 veg capsules";
  assert.ok(scoreNihCandidate(drTobiasHit, 'Dr. Best', ['magnesium', 'glycinate'], ['105'], ['120'], 'capsule', titleEnTarget) < 0);
  assert.ok(scoreNihCandidate(tablet200Hit, 'Dr. Best', ['magnesium', 'glycinate'], ['105'], ['120'], 'capsule', titleEnTarget) < 0);
  assert.ok(scoreNihCandidate(count60Hit, 'Dr. Best', ['magnesium', 'glycinate'], ['105'], ['120'], 'capsule', titleEnTarget) < 0);

  // Serving math validation: Total Count % Serving Size === 0 and servings * servingSize === count
  assert.equal(
    validateLabelCandidateCompatibility({
      targetForm: 'capsule',
      targetBrandMeta: detectBrandAndOrigin('Dr. Best'),
      targetTitle: titleEnTarget,
      expectedCounts: ['120'],
      candidateBrand: "Doctor's Best",
      candidateForm: 'Capsule',
      candidateTitle: "Doctor's Best Magnesium Glycinate 105mg",
      candidateNetCounts: [120],
      candidateServings: 60,
      candidateServingSize: '2 VegCaps',
      requireStrictMatch: true,
    }).ok,
    true
  );
  assert.equal(
    validateLabelCandidateCompatibility({
      targetForm: 'capsule',
      targetBrandMeta: detectBrandAndOrigin('Dr. Best'),
      targetTitle: titleEnTarget,
      expectedCounts: ['120'],
      candidateBrand: "Doctor's Best",
      candidateForm: 'Capsule',
      candidateTitle: "Doctor's Best Magnesium Glycinate 105mg",
      candidateNetCounts: [120],
      candidateServings: 60,
      candidateServingSize: '7 Caps',
      requireStrictMatch: true,
    }).ok,
    false
  );

  // When NIH DSLD returns only conflicting tablet / cross-brand candidates, Meta Description uses clean fallback without unverified mg dosage
  t.mock.method(globalThis, 'fetch', async (input) => {
    const u = new URL(input);
    if (u.hostname === 'api.ods.od.nih.gov' && u.pathname.endsWith('/search-filter')) {
      return Response.json({
        hits: [
          { _id: 'tobias-1', ...drTobiasHit },
          { _id: 'tablet-200', ...tablet200Hit },
        ],
      });
    }
    return new Response('', { status: 503 });
  });

  const fallbackRes = await autofillProductFromOpenSearch({
    title: drBestClean.title,
    titleEn: drBestClean.titleEn,
    brandName: 'Dr. Best',
    existingProduct: {
      ...drBestClean,
      supplementFacts: [{ name_en: 'Magnesium', name_ar: 'مغنيسيوم', amount_en: '200 mg', amount_ar: '200 ملغ' }],
    },
    translateFn: async (txt) => txt,
  });
  assert.equal(fallbackRes.matchedLabel, null);
  assert.equal(/الحصة تحتوي على|200\s*mg per serving|200\s*ملغ/i.test(`${fallbackRes.fields.seoDesc} ${fallbackRes.fields.seoDescEn}`), false);
});

test('edge case 2: Solaray SP-7C 180 Caps (Brand: Other) strips Other, auto-corrects typos, omits من Other, and emits duplicate_warning', async () => {
  assert.equal(isPlaceholderBrand('Other'), true);
  assert.equal(normalizeSupplementTypos('Solari SP-7C Chilled Lutemaz'), 'Solaray SP-7C Chelated Lutemax');

  const sp7cOther = {
    id: 'sp7c-other',
    title: 'سولاراي SP-7C، 180 كبسولة',
    titleEn: 'Solari SP-7C 180 Caps',
    price: 920,
    image: '/uploads/sp7c-1.webp',
    categoryId: 'cat-herbs',
    category: { id: 'cat-herbs', name: 'أعشاب طبيعية' },
    brandId: 'b-other',
    brand: { id: 'b-other', name: 'Other', nameEn: 'Other' },
    ingredients: 'Proprietary Herbal Blend',
  };
  const sp7cSolaray = {
    ...sp7cOther,
    id: 'sp7c-solaray',
    title: 'سولاراي SP-7C، 180 كبسولة نباتية',
    titleEn: 'Solaray SP-7C 180 Capsules',
    brandId: 'b-solaray',
    brand: { id: 'b-solaray', name: 'Solaray', nameEn: 'Solaray' },
  };
  const unbrandedOther = {
    id: 'female-other',
    title: 'فيميل هرمون بالانس 60 كبسولة',
    titleEn: 'Female Hormone Balance 60 Caps',
    price: 450,
    image: '/uploads/female.webp',
    categoryId: 'cat-women',
    category: { id: 'cat-women', name: 'صحة المرأة' },
    brandId: 'b-other',
    brand: { id: 'b-other', name: 'Other', nameEn: 'Other' },
  };

  const attrsSp7c = extractSupplementAttributes(sp7cOther);
  assert.equal(attrsSp7c.brandDisplay, 'Solaray');
  const qSp7c = buildProductSearchQueries(sp7cOther, attrsSp7c);
  assert.equal(/\bother\b|\bsolari\b/i.test(`${qSp7c.arTopic} ${qSp7c.enBrandPlusCore} ${qSp7c.enAutocompleteQuery}`), false);
  assert.ok(/solaray/i.test(qSp7c.enBrandPlusCore));

  // Unbranded "Brand: Other" must NEVER emit "Other ..." queries or "من Other" / "by Other" in templates
  const attrsUnbranded = extractSupplementAttributes(unbrandedOther);
  assert.equal(attrsUnbranded.brandDisplay, '');
  const qUnbranded = buildProductSearchQueries(unbrandedOther, attrsUnbranded);
  assert.equal(/\bother\b/i.test(`${qUnbranded.arTopic} ${qUnbranded.enBrandPlusCore} ${qUnbranded.arNewsQuery}`), false);

  const auditRes = runCatalogSeoAudit([sp7cOther, sp7cSolaray, unbrandedOther]);
  const simOther = auditRes.results[0].similarProducts.find((s) => s.id === 'sp7c-solaray');
  assert.ok(simOther, 'Duplicate Solaray SP-7C across Brand: Other and Solaray should be matched');
  assert.equal(simOther.tag, 'duplicate_warning');
  assert.equal(simOther.duplicateWarning, true);

  const noNetSettings = {
    seo_enable_google_web: false,
    seo_enable_google_shop: false,
    seo_enable_ddg: false,
    seo_enable_yahoo: false,
    seo_enable_wiki_news: false,
  };
  const sugOther = await generateSeoSuggestionForProduct(unbrandedOther, auditRes.results[2], noNetSettings);
  assert.equal(/(?:من|by|\|)\s*Other\b/i.test(`${sugOther.suggestion.seoTitle} ${sugOther.suggestion.seoDesc} ${sugOther.suggestion.seoDescEn} ${sugOther.suggestion.desc}`), false);

  const sugSp7c = await generateSeoSuggestionForProduct(sp7cOther, auditRes.results[0], noNetSettings);
  assert.ok(sugSp7c.internalLinks.some((lnk) => lnk.type === 'duplicate_warning' && lnk.url.includes('sp7c-solaray')));
});

test('edge case 3: Bluebonnet Chelated Multiminerals 120 Caps filters scraper noise, enforces GMP-in-Egypt audit, and normalizes Chilled typo', async (t) => {
  const product = {
    id: 'bluebonnet-120',
    title: 'بلو بونيت معادن متعددة مخلبة 120 كبسولة',
    titleEn: 'Bluebonnet Chilled Multiminerals 120 Caps',
    price: 890,
    image: '/uploads/bluebonnet.webp',
    categoryId: 'cat-minerals',
    category: { id: 'cat-minerals', name: 'فيتامينات ومعادن' },
    brandId: 'b-blue',
    brand: { id: 'b-blue', name: 'Blue Bonnet', nameEn: 'Bluebonnet' },
    seoTitle: 'بلو بونيت معادن متعددة مخلبة 120 كبسولة',
    seoDesc: 'تسوق بلو بونيت معادن متعددة مخلبة 120 كبسولة في مصر من The VitaHub لدعم التغذية اليومية والمعادن.',
    seoKeywords: 'بلو بونيت، معادن متعددة، Bluebonnet Multiminerals',
    imageAlt: 'عبوة بلو بونيت معادن متعددة مخلبة 120 كبسولة',
    desc: 'مكمل غذائي بلو بونيت معادن متعددة مخلبة 120 كبسولة يدعم صحة العظام والمعادن الأساسية في الجسم بجودة عالية وصُنع وفق معايير GMP في مصر مع تغليف محكم وشحن سريع لضمان ثبات الفعالية التغذوية اليومية للبالغين تحت إشراف المختصين وعناية فائقة بالتفاصيل الموثوقة.',
  };

  const attrs = extractSupplementAttributes(product);
  const queries = buildProductSearchQueries(product, attrs);
  assert.equal(queries.enBrandPlusCore.toLowerCase().includes('chelated'), true);
  assert.equal(queries.enBrandPlusCore.toLowerCase().includes('chilled'), false);
  assert.ok(/\b(?:supplement|capsules)\b/i.test(queries.enAutocompleteQuery));

  // Domain Relevance Filter rejects non-supplement noise ("butter", "ford", cars, cyclist biographies)
  assert.equal(isSupplementDomainRelevant('blue bonnet butter recipe'), false);
  assert.equal(isSupplementDomainRelevant('bluebonnet ford dealership texas'), false);
  assert.equal(isSupplementDomainRelevant('أستون مارتن فاليانت الرياضية الجديدة'), false);
  assert.equal(isSupplementDomainRelevant('بيتر لوتينبيرجير دراج نمساوي'), false);
  assert.equal(isSupplementDomainRelevant('Bluebonnet Chelated Multiminerals 120 Capsules'), true);

  const webFiltered = filterRelevantWebReferences([
    { title: 'أستون مارتن فاليانت - سيارة رياضية', link: 'https://news.example/car', source: 'Google News' },
    { title: 'بيتر لوتينبيرجير', link: 'https://ar.wikipedia.org/wiki/Peter', source: 'Wikipedia (AR)' },
    { title: 'Bluebonnet Chelated Multiminerals supplement 120 capsules', link: 'https://en.wikipedia.org/wiki/Chelated', source: 'Wikipedia (EN)' },
  ], product, attrs);
  assert.equal(webFiltered.length, 1);
  assert.ok(webFiltered[0].title.includes('Multiminerals'));

  t.mock.method(globalThis, 'fetch', async (input) => {
    const u = new URL(input);
    if (u.hostname === 'suggestqueries.google.com') {
      return Response.json(['', [
        'blue bonnet butter',
        'bluebonnet ford',
        'bluebonnet chelated multiminerals 120 capsules',
        'سعر مكمل بلو بونيت معادن 120 كبسولة',
      ]]);
    }
    if (u.hostname === 'news.google.com') {
      return new Response('<rss><channel><item><title>أستون مارتن فاليانت</title><link>https://news.example/valiant</link></item></channel></rss>', { status: 200 });
    }
    if (u.hostname === 'ar.wikipedia.org') {
      return Response.json(['', ['بيتر لوتينبيرجير'], [], ['https://ar.wikipedia.org/wiki/Peter']]);
    }
    if (u.hostname === 'en.wikipedia.org') {
      return Response.json(['', ['Bluebonnet (car)', 'Chelated mineral supplement'], [], ['https://en.wikipedia.org/wiki/Car', 'https://en.wikipedia.org/wiki/Mineral']]);
    }
    return Response.json([]);
  });

  // Blacklisted "صُنع وفق معايير GMP في مصر" on imported US brand triggers mismatch & prevents marking desc valid ("مطابق للحالي")
  const auditRes = runCatalogSeoAudit([product]);
  const audited = auditRes.results[0];
  assert.ok(audited.issueCodes.includes('mismatch_origin_country'));
  assert.equal(audited.statusTier, 'needs_review');

  const suggestionRes = await generateSeoSuggestionForProduct(product, audited, {
    seo_enable_google_web: true,
    seo_enable_google_shop: false,
    seo_enable_ddg: false,
    seo_enable_yahoo: false,
    seo_enable_wiki_news: true,
  });
  assert.equal(suggestionRes.suggestion.needsDescUpdate, true);
  assert.equal(/معايير\s*GMP\s*في\s*مصر/i.test(suggestionRes.suggestion.desc), false);
  assert.equal(suggestionRes.research.googleWebSuggestions.includes('blue bonnet butter'), false);
  assert.equal(suggestionRes.research.googleWebSuggestions.includes('bluebonnet ford'), false);
  assert.equal(suggestionRes.research.openWebReferences.some((r) => /أستون مارتن|لوتينبيرجير/.test(r.title)), false);
});
