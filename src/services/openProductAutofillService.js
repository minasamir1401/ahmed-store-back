const crypto = require('node:crypto');
const { fetchOpenCatalogDetails } = require('./openProductCatalogSources');
const {
  extractSupplementAttributes,
  buildProductSearchQueries,
  auditSingleProduct,
  runCatalogSeoAudit,
  computeProjectedAudit,
  generateSeoSuggestionForProduct,
} = require('./seoAuditorService');
const {
  isPlaceholderBrand,
  normalizeSupplementTypos,
  detectBrandAndOrigin,
  areBrandsEquivalent,
  checkVariantCompatibility,
  isExcipientFillerStatement,
  inferSupplementDomainCategory,
  isCategoryContradictory,
  isBrandPresentInText,
  isSupplementDomainRelevant,
  isNutritionOrSupplementText,
  normalizeArabicSupplementToEnglish,
  isTopicalProduct,
  detectDosageForm,
  areDosageFormsCompatible,
  validateLabelCandidateCompatibility,
  hasAnimalIngredients,
  fetchPubChemCompoundOverview,
  fetchMedlinePlusTopic,
  fetchPubMedEvidence,
  fetchWikidataNutrientProfile,
  fetchDailyMedLabel,
} = require('./trustedSupplementSources');

function cleanText(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function normalizeBarcode(value) {
  const digits = cleanText(value).replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15)).replace(/[\s-]/g, '');
  if (!/^(?:\d{8}|\d{12,14})$/.test(digits) || /^0+$/.test(digits)) return '';
  const sum = [...digits].reverse().reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return sum % 10 === 0 ? digits : '';
}

function readProductBarcode(product) {
  try {
    const specs = typeof product?.specifications === 'string' ? JSON.parse(product.specifications) : product?.specifications;
    const entries = Array.isArray(specs)
      ? specs.map((row) => [row?.key || row?.label || row?.name, row?.value])
      : Object.entries(specs || {});
    return entries
      .filter(([key]) => /upc|gtin|ean|barcode|باركود/i.test(key))
      .map(([, value]) => normalizeBarcode(value))
      .find(Boolean) || '';
  } catch {
    return '';
  }
}

function extractNihOtherIngredientsText(otheringredients) {
  if (Array.isArray(otheringredients)) {
    return otheringredients.map((o) => cleanText(o?.name)).filter(Boolean).join(', ');
  }
  if (otheringredients && Array.isArray(otheringredients.ingredients)) {
    const names = otheringredients.ingredients.map((o) => cleanText(o?.name)).filter(Boolean).join(', ');
    return names || cleanText(otheringredients.text || '');
  }
  return cleanText(otheringredients?.text || '');
}

function normalizeForMatch(val) {
  return cleanText(normalizeSupplementTypos(val))
    .toLowerCase()
    .replace(/(\d),(\d)/g, '$1$2')
    .replace(/\b([abcdek])\s*[-–_]\s*(\d{1,2})\b/gi, '$1$2')
    .replace(/\bvitamin\s+([abcdek])\s+(\d{1,2})\b/gi, 'vitamin $1$2')
    .replace(/[-–_/]+/g, ' ')
    .replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripUnitTokensEn(val) {
  return normalizeForMatch(val)
    .replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ug|iu|g|gm|ml|%|veg|veggie|veggies|vegetarian|vcaps|caps|capsules|tablets|tabs|softgels|gelatin|gel|chewable|gummies|powder|liquid|drops|count|ct|pcs)\b/g, ' ')
    .replace(/\b(?:gelatin|capsules|capsule|softgels|softgel|tablets|tablet|veggie|veg|vegcaps?|vcaps|powder|liquid|drops|chewable|gummies)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_NIH_TOKENS = new Set([
  'vitamin', 'vitamins', 'mineral', 'minerals', 'supplement', 'supplements',
  'complex', 'formula', 'plus', 'extra', 'strength', 'super', 'ultra', 'natural', 'herbal',
]);

function hasWholeWord(haystack, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(haystack);
}

function scoreNihCandidate(hit, expectedBrand, ingredientTokens, expectedNumbers, expectedCounts = [], expectedForm = 'other', titleLower = '') {
  const src = hit?._source || {};
  const fullNorm = normalizeForMatch(src.fullName || '');
  const brandNorm = normalizeForMatch(src.brandName || '');
  const expBrandNorm = normalizeForMatch(expectedBrand || '');
  const stateNorm = normalizeForMatch(src.physicalState?.langualCodeDescription || '');
  const netText = normalizeForMatch(
    (src.netContents || []).map((n) => `${n.quantity || ''} ${n.unit || ''} ${n.display || ''}`).join(' ')
  );

  let score = 0;

  if (expBrandNorm) {
    if (areBrandsEquivalent(expectedBrand, src.brandName || '', titleLower)) {
      score += brandNorm === expBrandNorm ? 55 : 48;
    } else {
      return -100;
    }
  }

  // Reject combination formulas (e.g. D3 + MK-7 / K2) when the user requested a single-ingredient bottle
  const hasComboExtra = /\b(?:mk\s*7|k\s*2|k2|mk7|calcium|magnesium|zinc)\b/i.test(fullNorm);
  if (hasComboExtra && !/\b(?:mk\s*7|k\s*2|k2|mk7|calcium|magnesium|zinc)\b/i.test(titleLower)) {
    return -100;
  }

  // Reject conflicting chemical salts/forms (e.g. Acetyl L-Carnitine vs L-Carnitine Tartrate)
  if (/\bvitex\b/i.test(titleLower) && /\bextract\b/.test(fullNorm) !== /\bextract\b/i.test(titleLower)) return -100;
  const variantCheck = checkVariantCompatibility(titleLower, `${fullNorm} ${src.brandName || ''}`);
  if (!variantCheck.ok) {
    return -100;
  }

  const distinguishing = ingredientTokens.filter((t) => !GENERIC_NIH_TOKENS.has(t));
  let matchedSpecific = 0;

  for (const tok of ingredientTokens) {
    const matched = hasWholeWord(fullNorm, tok) || (tok.length >= 4 && fullNorm.includes(tok));
    if (matched) {
      if (GENERIC_NIH_TOKENS.has(tok)) {
        score += 6;
      } else {
        score += 38;
        matchedSpecific += 1;
      }
    } else if (!GENERIC_NIH_TOKENS.has(tok)) {
      score -= 35;
    }
  }

  if (distinguishing.length > 0 && matchedSpecific === 0) {
    return -100;
  }

  for (const num of expectedNumbers) {
    if (hasWholeWord(fullNorm, num)) {
      score += 35;
    } else {
      const fullStrengthNums = fullNorm.match(/\b\d{2,6}\b/g) || [];
      if (fullStrengthNums.some((n) => n !== num)) return -100;
      score -= 25;
    }
  }

  // Strictly match bottle pack count and serving-size math (Total Count % Serving Size === 0)
  if (expectedCounts.length > 0) {
    const expNums = expectedCounts.map((c) => Number(String(c).replace(/[^\d]/g, ''))).filter((n) => n >= 10 && n <= 1000);
    const fullCountMatches = (fullNorm.match(/\b(\d{2,4})\s*(?:veg\s*(?:caps?|capsules?)|vcaps?|capsules?|caps?|softgels?|tablets?|tabs?|gumm(?:y|ies))\b/gi) || [])
      .map((m) => String((m.match(/\d+/) || [''])[0]))
      .filter(Boolean);
    const netQuantities = [
      ...(src.netContents || []).map((n) => String(n.quantity || '').replace(/[^\d]/g, '')),
      ...fullCountMatches,
    ].filter(Boolean);
    const countMatched = expectedCounts.some((c) => hasWholeWord(netText, c) || netQuantities.includes(c));
    if (countMatched) {
      score += 55;
    } else if (netQuantities.length > 0 || netText) {
      return -100;
    }

    const servingAmt = Number(src.servingSizes?.[0]?.minQuantity || src.servingSizes?.[0]?.quantity || 0);
    const servingsNum = Number(String(src.servingsPerContainer || '').match(/\d+/)?.[0] || 0);
    if (expNums.length > 0 && servingAmt >= 1 && Number.isInteger(servingAmt)) {
      if (!expNums.some((exp) => exp % servingAmt === 0)) return -100;
      if (servingsNum >= 5 && !expNums.some((exp) => exp === servingsNum * servingAmt)) return -100;
    }
  }

  // Strictly match dosage form (never mix capsules/vegcaps with tablets or softgels)
  if (expectedForm && expectedForm !== 'other') {
    const candForm = detectDosageForm(`${stateNorm} ${fullNorm} ${netText} ${src.servingSizes?.[0]?.unit || ''}`);
    if (!areDosageFormsCompatible(expectedForm, candForm, false)) {
      return -100;
    }
    if (candForm === expectedForm) {
      score += expectedForm === 'softgel' ? 25 : 20;
    }
  }

  if (src.offMarket === 0) score += 8;
  return score;
}

async function fetchNihSupplementLabel(queryEn, brandName, strengths, packCounts = [], form = 'other', targetBrandMeta = null, barcode = '') {
  const safeInputBrand = isPlaceholderBrand(brandName) ? '' : cleanText(brandName);
  const cleanQuery = normalizeSupplementTypos(cleanText(queryEn));
  const brandMeta = targetBrandMeta || detectBrandAndOrigin(safeInputBrand, cleanQuery, cleanQuery);
  const effectiveBrand = cleanText(safeInputBrand || brandMeta.detectedBrand);
  // Skip US NIH DSLD for topical products, unbranded SKUs, and Egyptian/non-US regional producers
  if ((!effectiveBrand && !barcode) || isTopicalProduct(cleanQuery) || brandMeta.isEgyptianBrand || (brandMeta.countryCode && brandMeta.countryCode !== 'US')) {
    return null;
  }
  if (!cleanQuery || cleanQuery.length < 3) return null;

  const expectedNumbers = Array.from(
    new Set(
      (strengths || [])
        .map((s) => String(s).replace(/,/g, '').match(/\d+/)?.[0])
        .filter(Boolean)
    )
  );
  const expectedCounts = Array.from(
    new Set(
      (packCounts || [])
        .map((c) => String(c).replace(/,/g, '').match(/\d+/)?.[0])
        .filter(Boolean)
    )
  );
  const brandWords = normalizeForMatch(effectiveBrand).split(' ').filter((w) => w.length >= 2);
  const ingredientTokens = stripUnitTokensEn(cleanQuery)
    .split(' ')
    .filter((w) => (w.length >= 3 || /^[a-z]\d?$/i.test(w)) && !brandWords.includes(w) && !/^\d+$/.test(w))
    .slice(0, 6);

  const searchQuery = cleanText(`${ingredientTokens.slice(0, 3).join(' ')} ${expectedNumbers[0] || ''}`) || cleanQuery;
  // DSLD hyphenates vitamin D-3/K-2 and formats 5,000 with commas, so query root family for brand search
  const brandQueryRoot = cleanText(ingredientTokens.slice(0, 2).join(' ').replace(/\b([abcdek])\d{1,2}\b/gi, '$1')) || cleanQuery;

  const urls = [`https://api.ods.od.nih.gov/dsld/v9/search-filter?q=${encodeURIComponent(barcode || searchQuery)}&size=${barcode ? 10 : 25}`];
  if (effectiveBrand && !barcode) {
    const queryBrand = cleanText(brandMeta.detectedBrand || effectiveBrand);
    if (queryBrand.length >= 2) {
      urls.push(
        `https://api.ods.od.nih.gov/dsld/v9/search-filter?q=${encodeURIComponent(brandQueryRoot)}&brand=${encodeURIComponent(queryBrand)}&size=50`
      );
    }
  }

  const allHits = [];
  const seenIds = new Set();

  const responses = await Promise.all(
    urls.map((u) =>
      fetch(u, { signal: AbortSignal.timeout(7000), headers: { 'User-Agent': 'TheVitaHub/1.0' } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)
    )
  );

  for (const resData of responses) {
    for (const hit of resData?.hits || []) {
      if (!hit?._id || seenIds.has(hit._id)) continue;
      seenIds.add(hit._id);
      allHits.push(hit);
    }
  }

  if (allHits.length === 0) return null;

  const queryLower = cleanQuery.toLowerCase();
  const minThreshold = barcode ? 0 : (effectiveBrand ? 45 : 30);
  const rankedHits = allHits.map((hit) => ({
    hit,
    score: scoreNihCandidate(hit, effectiveBrand, ingredientTokens, expectedNumbers, expectedCounts, form, queryLower),
  })).filter(({ score }) => score >= minThreshold).sort((a, b) => b.score - a.score);

  const labels = await Promise.all(rankedHits.slice(0, 4).map(async ({ hit }) => {
    try {
      const detailRes = await fetch(`https://api.ods.od.nih.gov/dsld/v9/label/${encodeURIComponent(hit._id)}`, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': 'TheVitaHub/1.0' },
      });
      if (!detailRes.ok || !(detailRes.headers.get('content-type') || '').includes('application/json')) return null;
      const label = await detailRes.json();
      if (!label || !label.id || (barcode && normalizeBarcode(label.upcSku).padStart(14, '0') !== barcode.padStart(14, '0'))) return null;

      const labelServing = label.servingSizes?.[0];
      const servingAmtStr = labelServing?.minQuantity || labelServing?.quantity
        ? cleanText(`${labelServing.minQuantity || labelServing.quantity} ${labelServing.unit || ''}`)
        : null;
      const labelText = [
        label.fullName || '',
        label.physicalState?.langualCodeDescription || '',
        ...(label.statements || []).map((s) => s?.notes || ''),
        extractNihOtherIngredientsText(label.otheringredients),
      ].join(' ');
      const compat = validateLabelCandidateCompatibility({
        targetForm: form,
        targetBrandMeta: brandMeta,
        targetTitle: cleanQuery,
        expectedCounts,
        candidateBrand: label.brandName || '',
        candidateForm: label.physicalState?.langualCodeDescription || '',
        candidateTitle: label.fullName || '',
        candidateText: labelText,
        candidateNetCounts: (label.netContents || []).map((n) => n.quantity).filter(Boolean),
        candidateServings: label.servingsPerContainer || null,
        candidateServingSize: servingAmtStr,
        requireStrictMatch: !barcode,
      });
      return compat.ok ? label : null;
    } catch {
      return null;
    }
  }));
  return labels.find(Boolean) || null;
}

async function fetchOpenFoodFactsProduct(queryEn, brandName, form = 'other', targetBrandMeta = null, expectedCounts = [], barcode = '') {
  const cleanQuery = cleanText(queryEn);
  if (!cleanQuery || cleanQuery.length < 3) return null;
  const brandMeta = targetBrandMeta || detectBrandAndOrigin(brandName, queryEn, queryEn);
  const expBrand = normalizeForMatch(brandMeta.detectedBrand || brandName || '');
  // Require a specific brand so generic searches never mount unrelated commercial products
  if (!expBrand) return null;
  const hosts = brandMeta.isEgyptianBrand
    ? ['https://eg.openfoodfacts.org', 'https://world.openfoodfacts.org']
    : ['https://world.openfoodfacts.org'];

  const brandWords = expBrand.split(' ').filter((w) => w.length >= 2);
  const tokens = stripUnitTokensEn(cleanQuery)
    .split(' ')
    .filter((w) => w.length >= 3 && !brandWords.includes(w));

  for (const host of hosts) {
    try {
      const url = `${host}/cgi/search.pl?search_terms=${encodeURIComponent(cleanQuery)}&search_simple=1&action=process&json=1&page_size=6`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4500), headers: { 'User-Agent': 'TheVitaHub/1.0' } });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) continue;
      const data = await res.json();
      const products = Array.isArray(data?.products) ? data.products : [];

      for (const p of products) {
        if (barcode && normalizeBarcode(p.code).padStart(14, '0') !== barcode.padStart(14, '0')) continue;
        const textNorm = normalizeForMatch(`${p.product_name || ''} ${p.brands || ''}`);
        const brandOk = areBrandsEquivalent(expBrand, p.brands || '', cleanQuery);
        const matchedCount = tokens.filter((t) => textNorm.includes(t)).length;
        if (!brandOk || (tokens.length > 0 && matchedCount < 1)) continue;

        const compat = validateLabelCandidateCompatibility({
          targetForm: form,
          targetBrandMeta: brandMeta,
          targetTitle: cleanQuery,
          expectedCounts,
          candidateBrand: p.brands || '',
          candidateTitle: p.product_name || '',
          candidateText: `${p.ingredients_text || ''} ${p.categories || ''} ${p.quantity || ''}`,
          candidateNetCounts: (String(p.quantity || '').match(/\d{2,4}/g) || []),
          requireStrictMatch: !barcode,
        });
        if (compat.ok) return p;
      }
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchWikipediaIntro(query, lang = 'en') {
  const cleanQ = cleanText(query);
  if (!cleanQ || cleanQ.length < 2) return null;
  const host = lang === 'ar' ? 'ar.wikipedia.org' : 'en.wikipedia.org';
  try {
    const searchUrl = `https://${host}/w/api.php?action=opensearch&search=${encodeURIComponent(cleanQ)}&limit=3&format=json`;
    const searchRes = await fetch(searchUrl, {
      signal: AbortSignal.timeout(7000),
      headers: { 'User-Agent': 'TheVitaHub/1.0' },
    });
    if (!searchRes.ok || !(searchRes.headers.get('content-type') || '').includes('application/json')) return null;
    const opensearch = await searchRes.json();
    const candidates = Array.isArray(opensearch?.[1]) ? opensearch[1] : [];
    const queryTokens = normalizeForMatch(cleanQ).split(' ').filter((w) => w.length >= 3);
    for (const pageTitle of candidates.slice(0, 2)) {
      const queryUrl = `https://${host}/w/api.php?action=query&prop=extracts&exintro=true&explaintext=true&exchars=1400&titles=${encodeURIComponent(pageTitle)}&format=json&redirects=1`;
      const queryRes = await fetch(queryUrl, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': 'TheVitaHub/1.0' },
      });
      if (!queryRes.ok || !(queryRes.headers.get('content-type') || '').includes('application/json')) continue;
      const qData = await queryRes.json();
      const pages = Object.values(qData?.query?.pages || {});
      const page = pages[0];
      const resolvedTitle = cleanText(page?.title || pageTitle);
      const resolvedTitleNorm = normalizeForMatch(resolvedTitle);
      if (queryTokens.length > 0 && !queryTokens.some((tok) => resolvedTitleNorm.includes(tok))) continue;

      const extract = String(page?.extract || '').replace(/\n{3,}/g, '\n\n').trim();
      if (!isNutritionOrSupplementText(extract, resolvedTitle) || !isSupplementDomainRelevant(extract, resolvedTitle)) continue;

      return {
        title: cleanText(page?.title || pageTitle),
        extract: extract.slice(0, 1400),
        url: `https://${host}/wiki/${encodeURIComponent(String(page?.title || pageTitle).replace(/\s+/g, '_'))}`,
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function safeTranslate(text, from, to, translateFn) {
  const cleaned = cleanText(text);
  if (!cleaned || typeof translateFn !== 'function') return '';
  try {
    const result = await translateFn(cleaned, from, to);
    return cleanText(result);
  } catch {
    return '';
  }
}

function isCleanBottleStatement(notes) {
  const lower = cleanText(notes).toLowerCase();
  if (!lower || lower.length < 10) return false;
  if (/^(softgel size|please recycle|natural color variation|code \d|family owned since|triangle k|gmp quality assured$|non-gmo$)/.test(lower)) {
    return false;
  }
  return !/\b(?:we(?:'|’)ve|we|our|scoured the globe|highest quality ingredients|live brighter|since \d{4})\b/i.test(lower);
}

function extractStatementsByType(statements = []) {
  const grouped = {
    directions: [],
    warnings: [],
    disclaimer: [],
    discussion: [],
    highlights: [],
    allergens: [],
    formulation: [],
    storage: [],
  };

  for (const st of statements || []) {
    const type = String(st?.type || '').toLowerCase();
    const notes = cleanText(st?.notes);
    if (!notes) continue;
    if (type.includes('directions') || type.includes('usage') || type.includes('suggested')) {
      grouped.directions.push(notes.replace(/^(?:Suggested Usage|Directions):\s*/i, '').trim());
    } else if (type.includes('allerg')) {
      grouped.allergens.push(notes);
    } else if (type.includes('does not contain') && notes.length > 15) {
      grouped.allergens.push(notes);
    } else if (type.includes('precaution') || type.includes('warning')) {
      grouped.warnings.push(notes.replace(/^(?:Caution|Warning):\s*/i, '').trim());
    } else if (type.includes('disclaimer')) {
      grouped.disclaimer.push(notes.replace(/^\*/, '').trim());
    } else if (type.includes('general statement') || type.includes('formula re: contains')) {
      const discussion = notes.match(/\bDiscussion:\s*(.+)/i)?.[1];
      if (discussion) {
        const factualSentences = discussion.split(/(?<=[.!?])\s+/)
          .filter((sentence) => isCleanBottleStatement(sentence) && !/\*/.test(sentence) && !isExcipientFillerStatement(sentence));
        if (factualSentences.length) grouped.discussion.push(factualSentences.join(' '));
      } else if (isCleanBottleStatement(notes) && (notes.includes('~') || /\*/.test(notes))) {
        grouped.highlights.push(notes.replace(/[~*]/g, ' - ').replace(/\s+/g, ' ').trim());
      }
    } else if (type.includes('storage')) {
      grouped.storage.push(notes);
    } else if (type.includes('formulation') || type.includes('seals')) {
      grouped.formulation.push(notes);
    }
  }
  return grouped;
}

function parseCertifications(nihLabel, offProduct, badges = []) {
  const rawBlob = [
    ...(nihLabel?.statements || []).map((s) => s?.notes || ''),
    ...(nihLabel?.claims || []).map((c) => c?.langualCodeDescription || ''),
    ...(offProduct?.labels_tags || []),
    cleanText(offProduct?.labels),
    ...badges,
  ]
    .join(' ')
    .toLowerCase();

  return {
    glutenFree: /gluten[\s-]*free/.test(rawBlob),
    dairyFree: /dairy[\s-]*free/.test(rawBlob),
    soyFree: /soy[\s-]*free/.test(rawBlob),
    treeNutFree: /\b(?:tree[\s-]*)?nut[\s-]*free\b/.test(rawBlob),
    nonGmo: /non[\s-]*gmo/.test(rawBlob),
    organic: /\b(?:usda|certified)\s+organic\b|(?:^|\s)en:organic(?:\s|$)/.test(rawBlob),
    vegan: /\bvegan\b/.test(rawBlob) && !/\bnot\s+(?:certified\s+)?vegan\b/.test(rawBlob),
    labVerified: /\blab[\s-]+verified\b/.test(rawBlob),
  };
}

function mapNihIngredientRows(nihLabel) {
  const rows = [];
  for (const row of nihLabel?.ingredientRows || []) {
    const nameEn = cleanText(row.name || row.ingredientGroup);
    if (!nameEn) continue;
    const qtyObj = Array.isArray(row.quantity) ? row.quantity[0] : row.quantity;
    const formatOperator = (operator) => operator && operator !== '=' ? operator : '';
    const amount = qtyObj?.quantity != null ? cleanText(`${formatOperator(qtyObj.operator)}${qtyObj.quantity} ${qtyObj.unit || ''}`) : '';
    const dailyValue = qtyObj?.dailyValueTargetGroup?.find((group) => group.percent != null) || row.dv?.[0];
    const dvVal = dailyValue?.percent != null ? `${formatOperator(dailyValue.operator)}${dailyValue.percent}%` : '';
    rows.push({
      name: nameEn,
      name_en: nameEn,
      amount: amount || '—',
      dv: dvVal || '—',
    });
  }
  return rows;
}

async function autofillProductFromOpenSearch({
  title = '',
  titleEn = '',
  brandName = '',
  categoryName = '',
  barcode = '',
  price,
  existingProduct = null,
  settings = null,
  translateFn = null,
}) {
  let cleanArTitle = normalizeSupplementTypos(cleanText(title));
  let cleanEnTitle = normalizeSupplementTypos(cleanText(titleEn));

  const hasArabic = (s) => /[\u0600-\u06FF]/.test(s);
  const hasLatin = (s) => /[a-zA-Z]{2,}/.test(s);

  if (!cleanEnTitle && cleanArTitle) {
    if (hasArabic(cleanArTitle)) {
      const preNormalized = normalizeArabicSupplementToEnglish(cleanArTitle);
      const translated = hasArabic(preNormalized)
        ? await safeTranslate(preNormalized, 'ar', 'en', translateFn)
        : preNormalized;
      cleanEnTitle = normalizeSupplementTypos(cleanText(translated || preNormalized || cleanArTitle));
    } else if (hasLatin(cleanArTitle)) {
      cleanEnTitle = cleanArTitle;
    }
  }

  if ((!cleanArTitle || !hasArabic(cleanArTitle)) && cleanEnTitle) {
    const translatedAr = await safeTranslate(cleanEnTitle, 'en', 'ar', translateFn);
    if (translatedAr) cleanArTitle = normalizeSupplementTypos(translatedAr);
  }

  const rawBrandInput = cleanText(
    isPlaceholderBrand(brandName)
      ? (isPlaceholderBrand(existingProduct?.brand?.name) ? '' : existingProduct?.brand?.name)
      : brandName
  );
  const brandMeta = detectBrandAndOrigin(rawBrandInput, cleanArTitle, cleanEnTitle);
  const resolvedBrandName = cleanText(rawBrandInput || brandMeta.detectedBrand);

  const syntheticProd = {
    ...(existingProduct || {}),
    id: existingProduct?.id || 'draft-product',
    title: cleanArTitle || cleanEnTitle,
    titleEn: cleanEnTitle || cleanArTitle,
    price: Number(price) || Number(existingProduct?.price) || 0,
    brand: resolvedBrandName
      ? { id: existingProduct?.brandId || '', name: resolvedBrandName, nameEn: resolvedBrandName }
      : null,
    category: categoryName ? { id: existingProduct?.categoryId || '', name: categoryName, nameEn: categoryName } : existingProduct?.category || null,
  };

  const attrs = extractSupplementAttributes(syntheticProd);
  const queries = buildProductSearchQueries(syntheticProd, attrs);
  const lookupBrand = attrs.brandDisplay || resolvedBrandName;
  const requestedBarcode = normalizeBarcode(barcode) || readProductBarcode(existingProduct);

  const expectedPackNumbers = attrs.packCounts
    .map((c) => String(c).replace(/[^\d]/g, ''))
    .filter(Boolean);

  const [nihLabel, dailyMedLabel, offProduct] = await Promise.all([
    fetchNihSupplementLabel(cleanEnTitle || queries.enBrandPlusCore, lookupBrand, attrs.strengths, attrs.packCounts, attrs.form, brandMeta, requestedBarcode),
    requestedBarcode ? null : fetchDailyMedLabel(queries.enBrandPlusCore || cleanEnTitle, brandMeta, attrs.form),
    fetchOpenFoodFactsProduct(queries.enBrandPlusCore || cleanEnTitle, lookupBrand, attrs.form, brandMeta, expectedPackNumbers, requestedBarcode),
  ]);
  const labelBarcode = normalizeBarcode(nihLabel?.upcSku || offProduct?.code);
  const candidateCatalog = await fetchOpenCatalogDetails(labelBarcode || requestedBarcode, brandMeta.detectedBrand || lookupBrand);
  const candidateProduct = (candidateCatalog.retail || candidateCatalog.maker)?.product;
  const matchesDraft = candidateProduct && (() => {
    if (!lookupBrand || !isBrandPresentInText(candidateProduct.vendor, lookupBrand)) return false;
    const candidateTitle = normalizeForMatch(candidateProduct.title);
    const terms = stripUnitTokensEn(queries.enIngredient).split(' ').filter((term) => term.length >= 3 && !GENERIC_NIH_TOKENS.has(term));
    if (!terms.length || !terms.every((term) => hasWholeWord(candidateTitle, term))) return false;
    const candidateAttrs = extractSupplementAttributes({ titleEn: candidateProduct.title });
    const draftStrengths = attrs.strengths.filter((strength) => /[a-z]/i.test(strength)).map((strength) => strength.replace(/[\s,]/g, ''));
    const candidateStrengths = candidateAttrs.strengths.map((strength) => strength.replace(/[\s,]/g, ''));
    const candidateCounts = candidateAttrs.packCounts.map((count) => count.match(/\d+/)?.[0]);
    return draftStrengths.every((strength) => candidateStrengths.includes(strength)) &&
      expectedPackNumbers.every((count) => candidateCounts.includes(count)) &&
      (attrs.form === 'other' || attrs.form === candidateAttrs.form) &&
      checkVariantCompatibility(cleanEnTitle, candidateProduct.title).ok;
  })();
  const catalog = labelBarcode || matchesDraft ? candidateCatalog : {};
  const skuBarcode = labelBarcode || (matchesDraft ? requestedBarcode : '');

  const sourcesUsed = [];
  if (brandMeta.countryCode) sourcesUsed.push(`Brand Origin Registry (${brandMeta.countryCode})`);
  if (nihLabel) sourcesUsed.push(`NIH Supplement Labels DSLD (#${nihLabel.id})`);
  if (dailyMedLabel) sourcesUsed.push(dailyMedLabel.source);
  if (offProduct) sourcesUsed.push(brandMeta.isEgyptianBrand ? 'OpenFoodFacts Egypt/Global' : 'OpenFoodFacts Catalog');
  if (catalog.retail) sourcesUsed.push('Vitacost');
  if (catalog.maker) sourcesUsed.push(`${catalog.maker.product.vendor || lookupBrand} Official Catalog`);
  if (catalog.packageReference) sourcesUsed.push('Target Packaging Specifications');

  const st = extractStatementsByType(nihLabel?.statements);
  const retailLabel = catalog.retailLabel;
  if (!st.directions.length) st.directions = retailLabel?.directions || [];
  if (!st.storage.length) st.storage = retailLabel?.storage || [];
  if (!st.warnings.length) st.warnings = retailLabel?.warnings || [];
  const labelFacts = mapNihIngredientRows(nihLabel);
  const supplementFacts = labelFacts.length ? labelFacts : (retailLabel?.facts || []);

  const activeIngredientsEn = cleanText(
    supplementFacts.length
      ? supplementFacts.map((r) => (r.amount && r.amount !== '—' ? `${r.name_en} (${r.amount})` : r.name_en)).join(', ')
      : offProduct?.ingredients_text || existingProduct?.ingredientsEn || ''
  );
  const otherIngredientsStr = extractNihOtherIngredientsText(nihLabel?.otheringredients);
  const ingredientsEn = cleanText(
    activeIngredientsEn
      ? `${activeIngredientsEn}${otherIngredientsStr ? `. Other ingredients: ${otherIngredientsStr}` : ''}`
      : ''
  );

  const usageEn = cleanText(
    [...st.directions, ...st.storage].join(' ') || existingProduct?.usageEn || ''
  );

  const labelWarningsEn = st.warnings.join(' ');

  const disclaimerEn = cleanText(
    st.disclaimer.join(' ') ||
      'This product is a dietary supplement and is not intended to diagnose, treat, cure, or prevent any disease. Always consult your healthcare practitioner before use and review the bottle label.'
  );

  const allergenEn = cleanText(Array.from(new Set(st.allergens)).join(' '));
  const bottleHighlightsEn = cleanText(Array.from(new Set(st.highlights)).join(' '));
  const bottleDiscussionEn = cleanText(Array.from(new Set(st.discussion)).join(' '));
  const inferredDomain = inferSupplementDomainCategory(cleanArTitle, cleanEnTitle, activeIngredientsEn);
  const isVitex = inferredDomain.domain === 'womens_health';
  const vitexReference = isVitex ? {
    source: 'NIH NCCIH',
    title: 'Chasteberry: Usefulness and Safety',
    link: 'https://www.nccih.nih.gov/health/chasteberry',
    summaryAr: 'الفيتكس (Vitex)، المعروف باسم شجرة العفة، نبات اسمه العلمي Vitex agnus-castus. بحثت دراسات تأثير ثماره على بعض أعراض ما قبل الحيض، وما زالت الأدلة محدودة.',
    summaryEn: 'Vitex (Vitex agnus-castus), also known as chaste tree, is the plant that produces chasteberry. Its fruit has been studied for some premenstrual symptoms, but the evidence remains limited.',
    safetyAr: 'تنبيه بخصوص الفيتكس: قد لا يكون آمنًا أثناء الحمل أو الرضاعة أو مع الحالات الحساسة للهرمونات. استشيري الطبيب قبل الاستخدام إذا كنتِ تتناولين أدوية.',
    safetyEn: 'Chasteberry may be unsafe during pregnancy, while breastfeeding, or for people with hormone-sensitive conditions. Consult a health care professional before use if you take medicines.',
  } : null;

  // Query global & Arabic verified scientific databases strictly on active compound (excluding excipients/commercial lines)
  let wikiFallbackEn = null;
  let wikiFallbackAr = null;
  let pubChemRef = null;
  let medlinePlusRef = null;
  let pubMedRef = null;
  let wikidataArRef = null;
  const cleanCompoundQ = cleanText(queries.enIngredient.replace(/\b([abcdek])\d{1,2}\b/gi, '$1'));
  let compoundSlug = cleanCompoundQ;
  if (/\bacetyl[\s-]*l[\s-]*carnitine\b/i.test(cleanEnTitle)) compoundSlug = 'Acetylcarnitine';
  else if (/\bl[\s-]*carnitine\b/i.test(cleanEnTitle)) compoundSlug = 'Carnitine';
  const arTopicQ = cleanText(queries.arTopic).replace(/استيل\s*ل[\s-]*كرنتين/gi, 'كارنيتين');

  const [wikiEn, wikiAr, pc, ml, pm, wdAr] = isVitex ? [] : await Promise.all([
    !bottleDiscussionEn && compoundSlug ? fetchWikipediaIntro(compoundSlug, 'en') : Promise.resolve(null),
    arTopicQ ? fetchWikipediaIntro(arTopicQ, 'ar') : Promise.resolve(null),
    !bottleDiscussionEn && compoundSlug ? fetchPubChemCompoundOverview(compoundSlug) : Promise.resolve(null),
    compoundSlug ? fetchMedlinePlusTopic(compoundSlug) : Promise.resolve(null),
    compoundSlug ? fetchPubMedEvidence(compoundSlug) : Promise.resolve(null),
    arTopicQ ? fetchWikidataNutrientProfile(arTopicQ, 'ar') : Promise.resolve(null),
  ]);

  if (wikiEn && checkVariantCompatibility(cleanEnTitle, `${wikiEn.title} ${wikiEn.extract}`).ok) wikiFallbackEn = wikiEn;
  if (wikiAr && checkVariantCompatibility(`${cleanArTitle} ${cleanEnTitle}`, `${wikiAr.title} ${wikiAr.extract}`).ok) wikiFallbackAr = wikiAr;
  if (pc && checkVariantCompatibility(cleanEnTitle, `${pc.title} ${pc.description}`).ok) pubChemRef = pc;
  if (ml && checkVariantCompatibility(cleanEnTitle, `${ml.title} ${ml.summary}`).ok) medlinePlusRef = ml;
  pubMedRef = pm;
  wikidataArRef = wdAr;

  if (medlinePlusRef) sourcesUsed.push(medlinePlusRef.source);
  if (pubMedRef) sourcesUsed.push(pubMedRef.source);
  if (pubChemRef) sourcesUsed.push(pubChemRef.source);
  if (wikiFallbackEn) sourcesUsed.push('Wikipedia Medical EN');
  if (wikiFallbackAr) sourcesUsed.push('Wikipedia Arabic Medical');
  if (wikidataArRef) sourcesUsed.push(wikidataArRef.source);
  if (vitexReference) sourcesUsed.push(vitexReference.source);

  const scientificReferenceEn = cleanText(
    vitexReference?.summaryEn ||
      (medlinePlusRef?.summary || '') ||
      (wikiFallbackEn?.extract ? wikiFallbackEn.extract.slice(0, 560) : '') ||
      (pubChemRef?.description || '') ||
      bottleDiscussionEn
  ).slice(0, 750);

  const factualOverviewEn = cleanText(
    [bottleHighlightsEn, scientificReferenceEn].filter(Boolean).join(' ')
  ).slice(0, 1400);

  const suppliedCategory = cleanText(categoryName || existingProduct?.category?.name);
  const categoryConflict = isCategoryContradictory(suppliedCategory, cleanArTitle, cleanEnTitle, activeIngredientsEn);
  const safeCategoryAr = isVitex || categoryConflict.mismatch ? inferredDomain.labelAr : (suppliedCategory || inferredDomain.labelAr);
  const safeCategoryEn = inferredDomain.labelEn;

  // Translate genuine sections separately so active/other ingredients and scientific ref never bleed into each other
  const [activeIngredientsAr, otherIngredientsAr, translatedUsageAr, labelWarningsAr, disclaimerAr, highlightsArFromEn, scientificArFromEn, allergenAr] = await Promise.all([
    activeIngredientsEn ? safeTranslate(activeIngredientsEn, 'en', 'ar', translateFn) : Promise.resolve(''),
    otherIngredientsStr ? safeTranslate(otherIngredientsStr, 'en', 'ar', translateFn) : Promise.resolve(''),
    st.directions.length || existingProduct?.usageEn
      ? safeTranslate(st.directions.join(' ') || existingProduct.usageEn, 'en', 'ar', translateFn) : Promise.resolve(''),
    labelWarningsEn ? safeTranslate(labelWarningsEn, 'en', 'ar', translateFn) : Promise.resolve(''),
    disclaimerEn ? safeTranslate(disclaimerEn, 'en', 'ar', translateFn) : Promise.resolve(''),
    bottleHighlightsEn ? safeTranslate(bottleHighlightsEn, 'en', 'ar', translateFn) : Promise.resolve(''),
    vitexReference?.summaryAr || (scientificReferenceEn ? safeTranslate(scientificReferenceEn, 'en', 'ar', translateFn) : ''),
    allergenEn ? safeTranslate(allergenEn, 'en', 'ar', translateFn) : Promise.resolve(''),
  ]);
  const storageAr = st.storage.map((text) => /^store in a cool,? dry place\.?$/i.test(text)
    ? 'يُحفظ في مكان بارد وجاف.'
    : safeTranslate(text, 'en', 'ar', translateFn));
  const usageAr = [translatedUsageAr, ...await Promise.all(storageAr)].filter(Boolean).join(' ');
  const warningsEn = [labelWarningsEn || existingProduct?.warningsEn, vitexReference?.safetyEn].filter(Boolean).join('\n\n');
  const warningsAr = [
    labelWarningsAr.replace(/(?:الدعامة|المقترح)\s*65/g, 'تحذير كاليفورنيا (Prop 65)') || existingProduct?.warnings,
    vitexReference?.safetyAr,
  ].filter(Boolean).join('\n\n');

  const ingredientsAr = cleanText(
    activeIngredientsAr
      ? `${activeIngredientsAr}${otherIngredientsAr ? `. المكونات الأخرى: ${otherIngredientsAr}` : ''}`
      : existingProduct?.ingredients || ''
  );

  syntheticProd.category = { id: syntheticProd.categoryId || '', name: safeCategoryAr, nameEn: safeCategoryEn };
  syntheticProd.ingredientsEn = ingredientsEn;
  syntheticProd.ingredients = ingredientsAr;
  syntheticProd.usageEn = usageEn;
  syntheticProd.usage = usageAr || existingProduct?.usage || '';
  syntheticProd.descEn = factualOverviewEn || cleanEnTitle;
  syntheticProd.desc = cleanText(scientificArFromEn || highlightsArFromEn || cleanArTitle);

  const cleanAuditSettings = {
    ...(settings || {}),
    seo_enable_ddg: false,
    seo_enable_yahoo: false,
    seo_enable_wiki_news: false,
  };
  const rawNetDisplay = cleanText(nihLabel?.netContents?.[0]?.display || '');
  const isVegCapsule = /\bveg(?:gie)?(?:\s*cap|\b)|نباتي/i.test(`${rawNetDisplay} ${cleanArTitle} ${cleanEnTitle}`) &&
    (attrs.form === 'capsule' || /\bvegcaps?/i.test(rawNetDisplay));
  const requestedPackCountNum = expectedPackNumbers.map(Number).find((n) => n >= 10 && n <= 1000) || 0;
  const labelServing = nihLabel?.servingSizes?.[0];
  const servingAmount = labelServing?.minQuantity || labelServing?.quantity;
  const servingQty = servingAmount ? cleanText(`${servingAmount} ${isVegCapsule ? (Number(servingAmount) === 1 ? 'كبسولة نباتية' : 'كبسولات نباتية') : (labelServing.unit || '')}`) : '';
  const servingQtyEn = servingAmount ? cleanText(`${servingAmount} ${isVegCapsule ? (Number(servingAmount) === 1 ? 'VegCap' : 'VegCaps') : (labelServing.unit || '')}`) : '';
  const minDailyQty = Number(servingAmount) * Number(labelServing?.minDailyServings);
  const maxDailyQty = Number(labelServing?.maxQuantity || servingAmount) * Number(labelServing?.maxDailyServings || labelServing?.minDailyServings);
  const dailyQty = minDailyQty > 0 ? (maxDailyQty > minDailyQty ? `${minDailyQty}–${maxDailyQty}` : String(minDailyQty)) : '';
  const dailyServingAr = dailyQty ? cleanText(`${dailyQty} ${isVegCapsule ? 'كبسولة نباتية' : labelServing.unit || ''} يوميًا`) : '';
  const dailyServingEn = dailyQty ? cleanText(`${dailyQty} ${isVegCapsule ? (dailyQty === '1' ? 'VegCap' : 'VegCaps') : labelServing.unit || ''} per day`) : '';
  const vegPackCount = isVegCapsule ? (nihLabel?.netContents?.[0]?.quantity || requestedPackCountNum) : 0;
  const netQtyDisplay = vegPackCount ? `${vegPackCount} كبسولة نباتية (VegCaps)` : (rawNetDisplay || attrs.packCounts[0] || '');
  const stockPrice = price == null || String(price).trim() === '' ? existingProduct?.price : price;
  const storePrice = Number(stockPrice);
  const hasStorePrice = stockPrice != null && String(stockPrice).trim() !== '' && Number.isFinite(storePrice) && storePrice >= 0;
  const sizeOptions = [];
  for (const net of nihLabel?.netContents || []) {
    const count = Number(net.quantity);
    if (!count) continue;
    const english = vegPackCount && /veg\s*cap/i.test(net.unit || '')
      ? `${count} VegCaps`
      : cleanText(net.display || `${count} ${net.unit || ''}`);
    const arabic = /veg\s*cap/i.test(net.unit || '') ? `${count} كبسولة نباتية` : ({
      capsule: `${count} كبسولة`,
      softgel: `${count} كبسولة هلامية`,
      gummy: `${count} علكة`,
      tablet: `${count} قرص`,
    }[attrs.form] || await safeTranslate(english, 'en', 'ar', translateFn) || english);
    if (sizeOptions.some((option) => option.sizeEn === english)) continue;
    sizeOptions.push({
      size: arabic,
      sizeEn: english,
      ...(hasStorePrice ? { price: storePrice } : {}),
    });
  }
  if (!sizeOptions.length && attrs.packCounts.length) {
    const size = attrs.packCounts.find(hasArabic);
    const sizeEn = attrs.packCounts.find((pack) => !hasArabic(pack));
    const arabic = size || await safeTranslate(sizeEn, 'en', 'ar', translateFn);
    const english = sizeEn || normalizeArabicSupplementToEnglish(size) || '';
    if (arabic && english) sizeOptions.push({
      size: arabic, sizeEn: english,
      ...(hasStorePrice ? { price: storePrice } : {}),
    });
  }
  const rawServingsNum = nihLabel?.servingsPerContainer ? Number(nihLabel.servingsPerContainer) : 0;
  const servingAmtNum = Number(servingAmount || 0);
  const validServingMath = !requestedPackCountNum || !rawServingsNum || (
    rawServingsNum <= requestedPackCountNum &&
    (!servingAmtNum || !Number.isInteger(servingAmtNum) || (requestedPackCountNum % servingAmtNum === 0 && rawServingsNum * servingAmtNum === requestedPackCountNum))
  );
  // Never output servings exceeding bottle count or failing Total Count / Serving Size math
  const servingsCount = rawServingsNum && validServingMath ? String(rawServingsNum) : '';

  const originCountry = brandMeta.countryAr || '';
  const brandOriginAr = originCountry ? `بلد العلامة التجارية: ${originCountry}` : '';
  const brandOriginEn = brandMeta.countryEn ? `Brand country: ${brandMeta.countryEn}` : '';

  const certifications = parseCertifications(nihLabel, offProduct, retailLabel?.badges);
  if (hasAnimalIngredients(`${ingredientsEn} ${ingredientsAr}`)) {
    certifications.vegan = false;
  }
  // Translate ingredient names for Supplement Facts cleanly
  const translatedFacts = await Promise.all(
    supplementFacts.map(async (row) => {
    const arName = /^vitex$/i.test(row.name_en) ? 'فيتكس' : await safeTranslate(row.name_en, 'en', 'ar', translateFn);
      const amountAr = row.amount.replace(/\b(?:mg|mcg|g|iu|ml)\b/gi, (unit) => ({ mg: 'ملغ', mcg: 'مكغ', g: 'غ', iu: 'وحدة دولية', ml: 'مل' })[unit.toLowerCase()]);
      return { ...row, name: arName || row.name_en, amount_ar: amountAr, amount_en: row.amount };
    })
  );

  const factsVerified = Boolean(nihLabel || (catalog.retail && matchesDraft) || (catalog.maker && matchesDraft) || offProduct);
  if (translatedFacts.length) {
    syntheticProd.supplementFacts = translatedFacts;
  } else if (!factsVerified) {
    delete syntheticProd.supplementFacts;
  }
  const fullAudit = runCatalogSeoAudit([syntheticProd], 'https://the-vitahub.com');
  const auditItem = fullAudit.results[0] || auditSingleProduct(syntheticProd, { titleCounts: new Map(), seoTitleCounts: new Map(), seoDescCounts: new Map(), descCounts: new Map() }, [], 'https://the-vitahub.com');
  const seoResult = await generateSeoSuggestionForProduct(syntheticProd, auditItem, cleanAuditSettings, { factsVerified });
  for (const source of seoResult.sourcesUsed || []) {
    if (!sourcesUsed.includes(source)) sourcesUsed.push(source);
  }

  const certLabelsAr = [
    certifications.nonGmo ? 'خالٍ من الكائنات المعدلة وراثياً (Non-GMO)' : '',
    certifications.vegan ? 'مناسب للنباتيين / كبسولات نباتية' : '',
    certifications.glutenFree ? 'خالٍ من الجلوتين (Gluten-Free)' : '',
    certifications.dairyFree ? 'خالٍ من الألبان' : '',
    certifications.soyFree ? 'خالٍ من الصويا' : '',
    certifications.organic ? 'مكونات عضوية موثقة' : '',
    certifications.labVerified ? 'مُتحقق منه مخبريًا بحسب الملصق' : '',
  ].filter(Boolean);

  const certLabelsEn = [
    certifications.nonGmo ? 'Non-GMO' : '',
    certifications.vegan ? 'Vegetarian / Vegan' : '',
    certifications.glutenFree ? 'Gluten-Free' : '',
    certifications.dairyFree ? 'Dairy-Free' : '',
    certifications.soyFree ? 'Soy-Free' : '',
    certifications.organic ? 'Organic' : '',
    certifications.labVerified ? 'Lab Verified' : '',
  ].filter(Boolean);

  const featuresListAr = [];
  const featuresListEn = [];
  if (attrs.strengths.length) {
    featuresListAr.push(`التركيز ${nihLabel ? 'المدوّن على العبوة' : 'المذكور في اسم المنتج'}: ${attrs.strengths.join(' / ')}`);
    featuresListEn.push(`Strength ${nihLabel ? 'on label' : 'in product title'}: ${attrs.strengths.join(' / ')}`);
  }
  if (translatedFacts.length > 0) {
    const leadIng = translatedFacts.slice(0, 3).map((r) => `${r.name} (${r.amount})`).join('، ');
    featuresListAr.push(`جدول الحقائق الغذائية (${labelFacts.length ? 'NIH' : 'Vitacost'}): ${leadIng}`);
    featuresListEn.push(`Verified Supplement Facts formula: ${supplementFacts.slice(0, 3).map((r) => `${r.name_en} (${r.amount})`).join(', ')}`);
  }
  if (servingsCount) {
    featuresListAr.push(`عدد الحصص الإجمالي: ${servingsCount} حصة في العبوة لتغطية استخدام منتظم ومستمر`);
    featuresListEn.push(`Total servings per container: ${servingsCount} servings for consistent daily routine`);
  }
  if (servingQty) {
    featuresListAr.push(`حجم الحصة القياسية: ${servingQty}`);
    featuresListEn.push(`Standard serving size: ${servingQty}`);
  }
  if (attrs.form && attrs.form !== 'other') {
    const formMapAr = {
      softgel: 'كبسولات هلامية (Softgels)',
      capsule: isVegCapsule ? 'كبسولات نباتية (VegCaps)' : 'كبسولات',
      tablet: 'أقراص',
      gummy: 'علكات',
      powder: 'مسحوق',
      liquid: 'تركيبة سائلة',
    };
    featuresListAr.push(`الشكل الصيدلاني: ${formMapAr[attrs.form] || attrs.form}`);
    featuresListEn.push(`Dosage form: ${attrs.form}`);
  }
  for (let i = 0; i < certLabelsAr.length; i++) {
    featuresListAr.push(`معايير الجودة المعتمدة: ${certLabelsAr[i]}`);
    featuresListEn.push(`Quality attribute: ${certLabelsEn[i]}`);
  }
  if (skuBarcode) {
    featuresListAr.push(`باركود العبوة: ${skuBarcode}`);
    featuresListEn.push(`Package barcode: ${skuBarcode}`);
  }

  const safeFormUsageAr = 'يُرجى مراجعة إرشادات الاستخدام والتخزين المدونة على ملصق العبوة.';
  const safeFormUsageEn = 'See the package label for directions and storage instructions.';

  const formatFactBullet = (name, amount, dv, dvSuffix) =>
    `- ${name}: ${amount}${dv && dv !== '—' ? ` (${dv} ${dvSuffix})` : ''}`;

  const factsBulletsAr = translatedFacts.slice(0, 8).map((r) =>
    formatFactBullet(r.name, r.amount, r.dv, 'من الاحتياج اليومي')
  );
  const factsBulletsEn = supplementFacts.slice(0, 8).map((r) =>
    formatFactBullet(r.name_en, r.amount, r.dv, 'Daily Value')
  );

  const formLabelAr = {
    softgel: 'كبسولات هلامية (Softgels)',
    capsule: isVegCapsule ? 'كبسولات نباتية (VegCaps)' : 'كبسولات',
    tablet: 'أقراص مضغوطة (Tablets)',
    gummy: 'علكات للمضغ (Gummies)',
    powder: 'مسحوق (Powder)',
    liquid: 'سائل / قطرات (Liquid)',
  }[attrs.form] || attrs.form;

  const strengthEnOnly = attrs.strengths.filter((s) => /[a-z]/i.test(s) && !/[\u0600-\u06FF]/.test(s)).join(' / ')
    || normalizeArabicSupplementToEnglish(attrs.strengths.join(' / '))
    || 'Per official bottle label';
  const strengthArOnly = attrs.strengths.filter((s) => /[\u0600-\u06FF]/.test(s)).join(' / ')
    || attrs.strengths.join(' / ')
    || 'وفق ملصق العبوة الرسمي';
  const packCountEnOnly = vegPackCount ? `${vegPackCount} VegCaps` : rawNetDisplay || normalizeArabicSupplementToEnglish(attrs.packCounts[0] || '') || 'As labeled';
  const finalScientificAr = scientificArFromEn || (wikiFallbackAr?.extract ? wikiFallbackAr.extract.slice(0, 420) : '');
  const finalScientificEn = scientificReferenceEn;
  const brandSuffixAr = lookupBrand && !isBrandPresentInText(cleanArTitle, lookupBrand) ? ` من ${lookupBrand}` : '';
  const brandSuffixEn = lookupBrand && !isBrandPresentInText(cleanEnTitle, lookupBrand) ? ` by ${lookupBrand}` : '';

  const richDescAr = [
    cleanArTitle,
    'نظرة عامة',
    `${cleanArTitle}${brandSuffixAr} ضمن فئة ${safeCategoryAr} في متجر The VitaHub.`,
    highlightsArFromEn || '',
    '',
    'المواصفات والتركيز الفعّال:',
    `• التركيز المدون: ${strengthArOnly}`,
    `• حجم العبوة والشكل: ${vegPackCount ? netQtyDisplay : [netQtyDisplay, formLabelAr].filter(Boolean).join(' — ')}`,
    `• التصنيف التغذوي: ${safeCategoryAr}`,
    brandOriginAr ? `• ${brandOriginAr}` : '',
    servingQty || servingsCount
      ? `• حجم الحصة وعدد الحصص: ${servingQty || 'حسب الملصق'}${servingsCount ? ` — (العبوة تكفي لـ ${servingsCount} حصة)` : ''}`
      : '',
    certLabelsAr.length ? `• خصائص ومعايير الجودة: ${certLabelsAr.join(' · ')}` : '',
    skuBarcode ? `• رمز التحقق الأصلي للعبوة (UPC): ${skuBarcode}` : '',
    '',
    'المكونات والتركيب:',
    factsBulletsAr.length > 0
      ? `المكونات النشطة:\n${factsBulletsAr.map((b) => b.replace(/^- /, '• ')).join('\n')}`
      : activeIngredientsAr
        ? `• المكونات النشطة: ${activeIngredientsAr}`
        : '',
    otherIngredientsAr ? `• المكونات الأخرى: ${otherIngredientsAr}` : '',
    allergenAr ? `• معلومات الحساسية: ${allergenAr}` : '',
    ...(finalScientificAr
      ? ['', 'معلومات علمية مرجعية:', finalScientificAr]
      : []),
    '',
    'إرشادات الاستخدام الموصى بها:',
    `• طريقة الاستخدام: ${usageAr || safeFormUsageAr}`,
    warningsAr ? `• تنبيهات الاستخدام: ${warningsAr}` : '',
  ]
    .filter((line) => line !== undefined && line !== null && line !== '')
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const richDescEn = [
    cleanEnTitle,
    'Overview',
    `${cleanEnTitle}${brandSuffixEn} is listed under ${safeCategoryEn} at The VitaHub.`,
    bottleHighlightsEn || '',
    '',
    'Specifications & Potency:',
    `• Labeled Potency: ${strengthEnOnly}`,
    `• Bottle Count & Form: ${packCountEnOnly}`,
    `• Category & Purpose: ${safeCategoryEn}`,
    brandOriginEn ? `• ${brandOriginEn}` : '',
    servingQtyEn || servingsCount
      ? `• Serving Profile: ${servingQtyEn}${servingsCount ? ` (${servingsCount} servings per container)` : ''}`
      : '',
    certLabelsEn.length ? `• Verified Standards: ${certLabelsEn.join(' | ')}` : '',
    skuBarcode ? `• Official Bottle UPC: ${skuBarcode}` : '',
    '',
    'Ingredients & Composition:',
    factsBulletsEn.length > 0
      ? `Active Ingredients:\n${factsBulletsEn.map((b) => b.replace(/^- /, '• ')).join('\n')}`
      : activeIngredientsEn
        ? `• Active Ingredients: ${activeIngredientsEn}`
        : '',
    otherIngredientsStr ? `• Other Ingredients: ${otherIngredientsStr}` : '',
    allergenEn ? `• Allergen Info: ${allergenEn}` : '',
    ...(finalScientificEn
      ? ['', 'Scientific Reference Information:', finalScientificEn]
      : []),
    '',
    'Suggested Usage & Precautions:',
    `• Directions: ${usageEn || safeFormUsageEn}`,
    warningsEn ? `• Warnings: ${warningsEn}` : '',
  ]
    .filter((line) => line !== undefined && line !== null && line !== '')
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Only emit genuine FAQs grounded directly in verified bottle statements
  const faqs = [
    ...(usageAr || usageEn
      ? [{
          question_ar: `ما هي الجرعة الموصى بها وطريقة تناول ${cleanArTitle}؟`,
          answer_ar: usageAr || usageEn,
          question_en: `What is the suggested usage on the bottle of ${cleanEnTitle}?`,
          answer_en: usageEn || usageAr,
        }]
      : []),
    ...(ingredientsAr || ingredientsEn
      ? [{
          question_ar: `ما هي مكونات ${cleanArTitle} وحجم الحصة؟`,
          answer_ar: `${ingredientsAr || ingredientsEn}${servingQty ? ` (حجم الحصة: ${servingQty}${netQtyDisplay ? `، حجم العبوة: ${netQtyDisplay}` : ''})` : ''}.`,
          question_en: `What are the ingredients and serving size of ${cleanEnTitle}?`,
          answer_en: `${ingredientsEn || ingredientsAr}${servingQtyEn ? ` (Serving size: ${servingQtyEn}${packCountEnOnly ? `, Net contents: ${packCountEnOnly}` : ''})` : ''}.`,
        }]
      : []),
    ...(warningsAr || warningsEn
      ? [{
          question_ar: `ما هي محاذير الاستخدام المذكورة على عبوة ${cleanArTitle}؟`,
          answer_ar: warningsAr || warningsEn,
          question_en: `What are the label warnings for ${cleanEnTitle}?`,
          answer_en: warningsEn || warningsAr,
        }]
      : []),
    ...(allergenAr || certLabelsAr.length > 0
      ? [{
          question_ar: `هل يحتوي ${cleanArTitle} على الجلوتين أو مسببات الحساسية؟`,
          answer_ar: `${allergenAr ? `${allergenAr} ` : ''}${certLabelsAr.length ? `المعايير الموثقة على العبوة: ${certLabelsAr.join('، ')}.` : ''}`.trim(),
          question_en: `Is ${cleanEnTitle} allergen-free or Non-GMO?`,
          answer_en: `${allergenEn ? `${allergenEn} ` : ''}${certLabelsEn.length ? `Label seals: ${certLabelsEn.join(', ')}.` : ''}`.trim(),
        }]
      : []),
  ];

  const noticeParts = [];
  if (categoryConflict.mismatch) {
    noticeParts.push(categoryConflict.message);
  }
  if (requestedBarcode && !skuBarcode) {
    noticeParts.push(`لم نجد عبوة تتطابق مع الباركود ${requestedBarcode} ومواصفات المنتج.`);
  } else if (!nihLabel && !offProduct && !catalog.retail && !catalog.maker) {
    if (brandMeta.isEgyptianBrand) {
      noticeParts.push(`تم التعرف على العلامة التجارية المصرية (${brandMeta.detectedBrand}) بنجاح دون سحب أي بيانات لمنتجات أمريكية بديلة؛ يرجى مراجعة مكونات وجرعة العبوة المطبوعة فعلياً قبل النشر.`);
    } else if (!lookupBrand) {
      noticeParts.push('لم يُحدد اسم العلامة التجارية بعد، لذا لم يتم ربط ملصق تجاري لبراند آخر؛ تم الاعتماد على بيانات المنتج الأساسية والمراجع العلمية الموثقة فقط.');
    } else {
      noticeParts.push(`لم تتوفر نشرة مطابقة بالاسم والتركيز والعدد (${attrs.packCounts[0] || 'نفس الحجم'}) لعلامة ${lookupBrand}؛ تم الاعتماد على المواصفات الأساسية والمرجع العلمي للمكون دون سحب عبوة بحجم مختلف.`);
    }
  }
  const verificationNotice = noticeParts.length > 0 ? noticeParts.join(' | ') : null;

  const buildSmartDosageCalculator = () => {
    if (isTopicalProduct(`${cleanArTitle} ${cleanEnTitle}`)) {
      return {
        enabled: false,
        title: `حاسبة الجرعة — ${cleanArTitle}`,
        title_en: `Dosage Calculator — ${cleanEnTitle}`,
        genderTarget: 'both',
        icon: 'Sparkles',
        optionsLabel: 'الهدف الأساسي:',
        optionsLabel_en: 'Primary Goal:',
        rules: [],
      };
    }

    const formUnitAr = attrs.form === 'gummy'
      ? 'علكة للمضغ'
      : attrs.form === 'softgel'
        ? 'كبسولة هلامية'
        : isVegCapsule
          ? 'كبسولة نباتية'
          : attrs.form === 'tablet'
            ? 'قرص'
            : attrs.form === 'liquid'
              ? 'مل / قطرة'
              : 'كبسولة';

    const formUnitEn = attrs.form === 'gummy'
      ? 'gummy(ies)'
      : attrs.form === 'softgel'
        ? 'softgel(s)'
        : isVegCapsule
          ? 'veg capsule(s)'
          : attrs.form === 'tablet'
            ? 'tablet(s)'
            : attrs.form === 'liquid'
              ? 'ml / drops'
              : 'capsule(s)';

    const baseDoseAr = strengthArOnly !== 'وفق ملصق العبوة الرسمي' ? strengthArOnly : 'حسب ملصق العبوة الرسمي';
    const baseDoseEn = strengthEnOnly !== 'Per official bottle label' ? strengthEnOnly : 'Per official bottle label';
    const baseCapAr = servingQty || `${formUnitAr} حسب تعليمات العبوة`;
    const baseCapEn = servingQtyEn || `${formUnitEn} as directed on the label`;
    const tipAr = cleanText(usageAr || safeFormUsageAr).slice(0, 180);
    const tipEn = cleanText(usageEn || safeFormUsageEn).slice(0, 180);

    const genderTarget = isVitex || /\b(black cohosh|shatavari|prenatal|women)\b|للنساء|للحمل|انقطاع الطمث/i.test(`${cleanArTitle} ${cleanEnTitle}`)
      ? 'female'
      : /\b(prostate|mens|men's)\b|للرجال|البروستاتا/i.test(`${cleanArTitle} ${cleanEnTitle}`)
        ? 'male'
        : 'both';

    const domainPresets = {
      energy_brain_fitness: {
        icon: 'Flame',
        titleAr: `حاسبة وتوصيات الجرعة الذكية — ${inferredDomain.labelAr}`,
        titleEn: `Smart Dosage Recommendations — ${inferredDomain.labelEn}`,
        goals: [
          {
            value: 'mental_focus',
            icon: 'Activity',
            labelAr: 'دعم التركيز والطاقة الذهنية',
            labelEn: 'Mental Focus & Cellular Energy',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
          {
            value: 'physical_fitness',
            icon: 'Dumbbell',
            labelAr: 'النشاط البدني والأداء الرياضي',
            labelEn: 'Physical Activity & Endurance',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
        ],
      },
      beauty_skin_hair: {
        icon: 'Sparkles',
        titleAr: `حاسبة وتوصيات الجرعة الذكية — ${inferredDomain.labelAr}`,
        titleEn: `Smart Dosage Recommendations — ${inferredDomain.labelEn}`,
        goals: [
          {
            value: 'hair_nails',
            icon: 'Sparkles',
            labelAr: 'العناية بالشعر وتقوية الأظافر',
            labelEn: 'Hair & Nail Support',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
          {
            value: 'skin_radiance',
            icon: 'Sun',
            labelAr: 'الاستخدام اليومي لنضارة البشرة',
            labelEn: 'Daily Skin Care Routine',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
        ],
      },
      bones_joints: {
        icon: /vitamin\s*d|د\s*3/i.test(`${cleanArTitle} ${cleanEnTitle}`) ? 'Sun' : 'Moon',
        titleAr: `حاسبة وتوصيات الجرعة الذكية — ${inferredDomain.labelAr}`,
        titleEn: `Smart Dosage Recommendations — ${inferredDomain.labelEn}`,
        goals: [
          {
            value: 'daily_structural',
            icon: /vitamin\s*d|د\s*3/i.test(`${cleanArTitle} ${cleanEnTitle}`) ? 'Sun' : 'Activity',
            labelAr: 'الدعم اليومي المعتاد والعظام',
            labelEn: 'Daily Bone & Structural Maintenance',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
          {
            value: 'active_comfort',
            icon: 'Moon',
            labelAr: 'الاستخدام المنتظم والاسترخاء العضلي',
            labelEn: 'Consistent Wellness Support',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
        ],
      },
      digestive_enzymes: {
        icon: 'Droplet',
        titleAr: `حاسبة وتوصيات الجرعة الذكية — ${inferredDomain.labelAr}`,
        titleEn: `Smart Dosage Recommendations — ${inferredDomain.labelEn}`,
        goals: [
          {
            value: 'meal_digestion',
            icon: 'Droplet',
            labelAr: 'تيسير الهضم مع الوجبات',
            labelEn: 'Mealtime Digestive Support',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
          {
            value: 'daily_balance',
            icon: 'Activity',
            labelAr: 'التوازن الهضمي اليومي',
            labelEn: 'Daily Digestive Balance',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
        ],
      },
      general_supplements: {
        icon: 'Activity',
        titleAr: `حاسبة وتوصيات الجرعة الذكية — ${cleanArTitle}`,
        titleEn: `Smart Dosage Recommendations — ${cleanEnTitle}`,
        goals: [
          {
            value: 'daily_maintenance',
            icon: 'Activity',
            labelAr: 'الدعم الغذائي اليومي المعتاد',
            labelEn: 'Daily Nutritional Maintenance',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
          {
            value: 'active_wellness',
            icon: 'Flame',
            labelAr: 'تعزيز النشاط والعافية العامة',
            labelEn: 'Active Wellness Support',
            tipSuffixAr: tipAr,
            tipSuffixEn: tipEn,
          },
        ],
      },
    };

    const preset = domainPresets[inferredDomain.domain] || domainPresets.general_supplements;
    return {
      enabled: true,
      title: preset.titleAr,
      title_en: preset.titleEn,
      genderTarget,
      icon: preset.icon,
      optionsLabel: 'الهدف الأساسي:',
      optionsLabel_en: 'Primary Goal:',
      rules: preset.goals.map((g) => ({
        value: g.value,
        label: g.labelAr,
        label_ar: g.labelAr,
        label_en: g.labelEn,
        icon: g.icon,
        maleDose: baseDoseAr,
        maleDose_ar: baseDoseAr,
        maleDose_en: baseDoseEn,
        maleCapsules: baseCapAr,
        maleCapsules_ar: baseCapAr,
        maleCapsules_en: baseCapEn,
        maleTip: g.tipSuffixAr,
        maleTip_ar: g.tipSuffixAr,
        maleTip_en: g.tipSuffixEn,
        femaleDose: baseDoseAr,
        femaleDose_ar: baseDoseAr,
        femaleDose_en: baseDoseEn,
        femaleCapsules: baseCapAr,
        femaleCapsules_ar: baseCapAr,
        femaleCapsules_en: baseCapEn,
        femaleTip: g.tipSuffixAr,
        femaleTip_ar: g.tipSuffixAr,
        femaleTip_en: g.tipSuffixEn,
      })),
    };
  };

  const dosageCalculator = buildSmartDosageCalculator();
  const openWebReferences = [
    ...(nihLabel ? [{ title: `${nihLabel.brandName} ${nihLabel.fullName}`, link: `https://dsld.od.nih.gov/label/${nihLabel.id}`, source: 'NIH DSLD' }] : []),
    ...(vitexReference ? [{ title: vitexReference.title, link: vitexReference.link, source: vitexReference.source }] : []),
    ...(offProduct ? [{ title: offProduct.product_name, link: `https://world.openfoodfacts.org/product/${encodeURIComponent(offProduct.code || offProduct._id)}`, source: 'OpenFoodFacts' }] : []),
    ...(catalog.maker ? [{ title: catalog.maker.product.title, link: catalog.maker.link, source: catalog.maker.product.vendor || lookupBrand }] : []),
    ...(catalog.retail ? [{ title: catalog.retail.product.title, link: catalog.retail.link, source: 'Vitacost' }] : []),
    ...(catalog.packageReference ? [{ title: 'Package dimensions', link: catalog.packageReference.link, source: 'Target' }] : []),
    ...(dailyMedLabel ? [{ title: dailyMedLabel.title, link: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(dailyMedLabel.setid)}`, source: dailyMedLabel.source }] : []),
    ...[wikiFallbackEn, wikiFallbackAr].filter(Boolean).map((ref) => ({ title: ref.title, link: ref.url, source: 'Wikipedia' })),
    ...seoResult.research.openWebReferences,
  ];

  return {
    searchMode: 'google_open_search',
    sourcesUsed,
    verification: {
      matchedOfficialBottle: Boolean(nihLabel || catalog.maker),
      matchedByBarcode: Boolean(requestedBarcode && skuBarcode),
      originCode: brandMeta.countryCode || (nihLabel ? 'US' : null),
      originCountry,
      isEgyptianBrand: brandMeta.isEgyptianBrand,
      dosageForm: attrs.form,
      suggestedCategory: safeCategoryAr,
      ...(isVitex ? { catalogCategoryNames: [inferredDomain.labelAr, 'صحة المرأة', inferredDomain.labelEn, "Women's Health", 'مكملات عشبية', 'Herbal Supplements'] } : {}),
      categoryConflict: categoryConflict.mismatch,
      notice: verificationNotice,
    },
    matchedLabel: nihLabel
      ? {
          source: 'NIH DSLD',
          id: String(nihLabel.id),
          brand: nihLabel.brandName || '',
          fullName: nihLabel.fullName || '',
          upcSku: nihLabel.upcSku || '',
          pdfUrl: nihLabel.pdf || '',
        }
      : offProduct
        ? {
            source: 'OpenFoodFacts',
            id: String(offProduct._id || ''),
            brand: offProduct.brands || '',
            fullName: offProduct.product_name || '',
            upcSku: offProduct.code || '',
          }
        : (catalog.maker || catalog.retail)
          ? {
              source: catalog.maker ? 'Manufacturer Catalog' : 'Vitacost',
              id: String((catalog.maker || catalog.retail).product.id),
              brand: candidateProduct.vendor,
              fullName: candidateProduct.title,
              upcSku: skuBarcode,
            }
          : null,
    fields: {
      title: cleanArTitle || cleanEnTitle,
      titleEn: cleanEnTitle || cleanArTitle,
      desc: richDescAr || seoResult.suggestion.desc || syntheticProd.desc,
      descEn: richDescEn,
      features: featuresListAr.join('\n'),
      featuresEn: featuresListEn.join('\n'),
      productSpecs: {
        ...(skuBarcode ? { barcode: skuBarcode, upc: skuBarcode } : {}),
        ...(skuBarcode ? { sku: cleanText(catalog.maker?.variant.sku) || `VH-${skuBarcode}` } : {}),
        ...(catalog.shippingGrams ? { shippingWeight: `${catalog.shippingGrams} غ`, shippingWeight_en: `${catalog.shippingGrams} g` } : {}),
        ...(catalog.packageReference ? { dimensions: catalog.packageReference.dimensions, dimensions_en: catalog.packageReference.dimensions_en } : {}),
        ...(attrs.form && attrs.form !== 'other' ? { form: attrs.form } : {}),
      },
      keyInfo: {
        ...(servingQty ? { servingSize: servingQty, servingSize_en: servingQtyEn } : {}),
        ...(dailyServingAr ? { dailyServingSize: dailyServingAr, dailyServingSize_en: dailyServingEn } : {}),
        ...(servingsCount ? { totalServings: servingsCount, totalServings_en: servingsCount } : {}),
        ...(brandOriginAr ? { origin: brandOriginAr, origin_en: brandOriginEn } : {}),
        ...(existingProduct?.expiryDate ? { bestBefore: existingProduct.expiryDate, bestBefore_en: existingProduct.expiryDate } : {}),
      },
      sizeOptions,
      certifications: Object.fromEntries(Object.entries(certifications).filter(([, proven]) => proven)),
      warnings: warningsAr || existingProduct?.warnings || '',
      warningsEn,
      directions: usageAr || existingProduct?.usage || '',
      usageEn,
      ingredients: ingredientsAr || existingProduct?.ingredients || '',
      ingredientsEn,
      disclaimer: disclaimerAr || existingProduct?.disclaimer || '',
      disclaimerEn,
      supplementFacts: translatedFacts.length > 0 ? translatedFacts : undefined,
      dosageCalculator,
      seoTitle: seoResult.suggestion.seoTitle,
      seoTitleEn: seoResult.suggestion.seoTitleEn,
      seoDesc: seoResult.suggestion.seoDesc,
      seoDescEn: seoResult.suggestion.seoDescEn,
      seoKeywords: seoResult.suggestion.seoKeywords,
      seoKeywordsEn: seoResult.suggestion.seoKeywordsEn,
      imageAlt: seoResult.suggestion.imageAlt,
      faqs: faqs.length > 0 ? faqs : undefined,
    },
    research: { ...seoResult.research, openWebReferences },
  };
}

async function enrichAuditorSuggestion(baseGenerated, product, auditItem, settings, translateFn) {
  const issueCodes = new Set(auditItem?.issueCodes || []);
  const hasMismatch = Array.from(issueCodes).some((c) => c.startsWith('mismatch_'));
  const needsDeepEnrichment =
    hasMismatch ||
    Boolean(baseGenerated?.suggestion?.needsDescUpdate) ||
    issueCodes.has('weak_content') ||
    issueCodes.has('boilerplate_content') ||
    issueCodes.has('missing_features') ||
    issueCodes.has('missing_usage') ||
    issueCodes.has('missing_ingredients') ||
    issueCodes.has('incomplete_structured_data') ||
    !cleanText(product?.dosageCalculator);

  if (!needsDeepEnrichment) {
    return baseGenerated;
  }

  const autofill = await autofillProductFromOpenSearch({
    title: product.title || '',
    titleEn: product.titleEn || '',
    brandName: isPlaceholderBrand(product.brand?.nameEn || product.brand?.name) ? '' : (product.brand?.nameEn || product.brand?.name || ''),
    categoryName: product.category?.name || '',
    price: product.price || 0,
    existingProduct: product,
    settings,
    translateFn,
  });

  const f = autofill.fields || {};
  const shouldRepairDesc = hasMismatch || Boolean(baseGenerated?.suggestion?.needsDescUpdate) || issueCodes.has('weak_content') || issueCodes.has('boilerplate_content');
  const nextSuggestion = {
    ...baseGenerated.suggestion,
    seoTitle: f.seoTitle || baseGenerated.suggestion.seoTitle,
    seoTitleEn: f.seoTitleEn || baseGenerated.suggestion.seoTitleEn,
    seoDesc: f.seoDesc || baseGenerated.suggestion.seoDesc,
    seoDescEn: f.seoDescEn || baseGenerated.suggestion.seoDescEn,
    seoKeywords: f.seoKeywords || baseGenerated.suggestion.seoKeywords,
    seoKeywordsEn: f.seoKeywordsEn || baseGenerated.suggestion.seoKeywordsEn,
    imageAlt: f.imageAlt || baseGenerated.suggestion.imageAlt,
    desc: shouldRepairDesc && f.desc ? f.desc : baseGenerated.suggestion.desc,
    descEn: shouldRepairDesc && f.descEn ? f.descEn : (product.descEn || f.descEn || ''),
    needsDescUpdate: shouldRepairDesc,
    ...(f.features && (!cleanText(product.features) || hasMismatch) ? { features: f.features, featuresEn: f.featuresEn } : {}),
    ...(f.directions && (!cleanText(product.usage) || hasMismatch) ? { usage: f.directions, usageEn: f.usageEn } : {}),
    ...(f.ingredients && (!cleanText(product.ingredients) || hasMismatch) ? { ingredients: f.ingredients, ingredientsEn: f.ingredientsEn } : {}),
    ...(f.warnings && (!cleanText(product.warnings) || hasMismatch) ? { warnings: f.warnings, warningsEn: f.warningsEn } : {}),
    ...(f.dosageCalculator && !cleanText(product.dosageCalculator) ? { dosageCalculator: f.dosageCalculator } : {}),
    ...(Array.isArray(f.faqs) && f.faqs.length > 0 && (!cleanText(product.faqs) || hasMismatch) ? { faqs: f.faqs } : {}),
  };

  const mergedSources = Array.from(new Set([...(baseGenerated.sourcesUsed || []), ...(autofill.sourcesUsed || [])]));
  const openWebReferences = Array.from(new Map([
    ...(autofill.research?.openWebReferences || []),
    ...(baseGenerated.research?.openWebReferences || []),
  ].map((ref) => [ref.link, ref])).values());
  const suggestionHash = crypto.createHash('sha256').update(JSON.stringify(nextSuggestion)).digest('hex').slice(0, 16);
  const projectedAudit = computeProjectedAudit(product, nextSuggestion);

  return {
    ...baseGenerated,
    sourcesUsed: mergedSources,
    matchedLabel: autofill.matchedLabel || null,
    verification: autofill.verification || null,
    research: { ...baseGenerated.research, openWebReferences },
    suggestion: nextSuggestion,
    suggestionHash,
    projectedAudit,
  };
}

module.exports = {
  scoreNihCandidate,
  fetchNihSupplementLabel,
  fetchOpenFoodFactsProduct,
  fetchWikipediaIntro,
  extractStatementsByType,
  normalizeBarcode,
  parseCertifications,
  autofillProductFromOpenSearch,
  enrichAuditorSuggestion,
};
