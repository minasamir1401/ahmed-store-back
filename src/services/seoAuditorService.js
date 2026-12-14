const crypto = require('node:crypto');
const Fuse = require('fuse.js');
const { slugify, getProductUrlParam } = require('../utils/slug');
const {
  isPlaceholderBrand,
  normalizeSupplementTypos,
  normalizeMatchText,
  detectBrandAndOrigin,
  areBrandsEquivalent,
  isBrandPresentInText,
  isSupplementDomainRelevant,
  detectDosageForm,
  detectProductDataMismatches,
  validateLabelCandidateCompatibility,
} = require('./trustedSupplementSources');

const AUDITOR_LOG_ACTION = 'SEO_AUDITOR_SNAPSHOT';
const ROLLBACK_LOG_ACTION = 'SEO_AUDITOR_ROLLBACK';

const SEO_SETTING_KEYS = [
  'seo_search_country',
  'seo_enable_google_web',
  'seo_enable_google_shop',
  'seo_enable_ddg',
  'seo_enable_yahoo',
  'seo_enable_wiki_news',
];

const SENSITIVE_SEO_SETTING_KEYS = new Set([
  'openrouter_api_key',
  'openai_api_key',
  'gemini_api_key',
  'apifree_api_key',
  'serper_api_key',
]);

function cleanText(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function getCategoryUrlParam(category) {
  if (!category?.id) return '';
  const slug = slugify(category.nameEn || category.name || '');
  return slug ? `${slug}-${category.id}` : category.id;
}

function getBrandUrlParam(brand) {
  if (!brand?.id) return '';
  const slug = slugify(brand.nameEn || brand.name || '');
  return slug ? `${slug}-${brand.id}` : brand.id;
}

function parseKeywordsList(raw) {
  return String(raw || '')
    .split(/[,،\n|]+/)
    .map((k) => cleanText(k))
    .filter(Boolean);
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function computeContentHash(obj) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(obj))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Extracts structured supplement attributes so similar names with different
 * strengths, pack sizes, weights, or forms are NOT falsely treated as duplicates.
 */
function extractSupplementAttributes(product) {
  const titleArNorm = normalizeSupplementTypos(product.title || '');
  const titleEnNorm = normalizeSupplementTypos(product.titleEn || '');
  const titleText = `${titleArNorm} ${titleEnNorm} ${product.sizes || ''}`;
  const lower = titleText.toLowerCase();

  // Concentrations / strengths (mg, mcg, iu, g per dose, %)
  const strengthMatches = lower.match(/\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|ug|iu|g|gm|ml|%)\b|(?:ملغ|ملجم|مكجم|ميكروجرام|وحدة دولية|جم)\s*\d+|\d+\s*(?:ملغ|ملجم|مكجم|ميكروجرام|وحدة دولية|جم)/g) || [];
  const strengths = Array.from(new Set(strengthMatches.map((s) => s.replace(/\s+/g, ' ').trim()))).sort();

  // Pack sizes / counts (tablets, capsules, softgels, gummies, servings, weights)
  const countMatches = lower.match(/\b\d+\s*(?:tabs?|tablets?|veg(?:gie)?(?:\s*caps?(?:ules?)?)?|vcaps?|veg\b|caps?(?:ules?)?|softgels?|gumm(?:y|ies)|lozenges|chews|servings?|oz|lb|kg|مل|قرص|أقراص|كبسول(?:ة|ات)(?:\s*(?:نباتية|هلامية))?|علك(?:ة|ات)|كيس)(?=$|[\s،,.;:()|])/gi) || [];
  const packCounts = Array.from(new Set(countMatches.map((s) => s.replace(/\s+/g, ' ').trim()))).sort();

  const form = detectDosageForm(lower);

  const rawBrandName = cleanText(product.brand?.nameEn || product.brand?.name || '');
  const brandMeta = detectBrandAndOrigin(rawBrandName, titleArNorm, titleEnNorm);
  const brandName = isPlaceholderBrand(rawBrandName) ? brandMeta.detectedBrand : rawBrandName;
  const canonicalBrand = brandMeta.brandGroup || brandName.toLowerCase();
  const categoryName = cleanText(product.category?.nameEn || product.category?.name || '');
  const ingredientsText = cleanText(`${product.ingredients || ''} ${product.ingredientsEn || ''}`);

  // Strip numbers, brand/alias variants, units, and dosage forms to isolate active ingredient tokens
  let core = `${titleEnNorm} ${titleArNorm}`.toLowerCase();
  for (const stripTarget of [rawBrandName, brandName, canonicalBrand]) {
    if (!stripTarget || isPlaceholderBrand(stripTarget)) continue;
    const escapedBrand = stripTarget.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    core = core.replace(new RegExp(escapedBrand, 'g'), ' ');
  }
  core = core
    .replace(/\b(?:dr\.?\s*best|doctor'?s\s*best|blue\s*bonnet|bluebonnet|solaray|solari|now\s*foods|other)\b/gi, ' ')
    .replace(/(?:دكتورز\s*بي?ست|بلو\s*بونيت|سولاراي|ناو\s*فودز)/g, ' ')
    .replace(/\b\d+(?:[.,]\d+)?\b/g, ' ')
    .replace(/\b(?:mg|mcg|ug|iu|gm|ml|oz|lb|kg|tabs?|tablets?|caps?|capsules?|vcaps?|vegcaps?|veg|softgels?|gummies|lozenges|for|with|and|the|vitahub|in|of|original)\b/g, ' ')
    .replace(/\b(?:ملغ|ملجم|مكجم|ميكروجرام|وحدة|دولية|قرص|أقراص|كبسولة|كبسولات|هلامية|نباتية|جم|أصلي|في|مصر|من)\b/g, ' ')
    .replace(/[^\w\u0600-\u06FF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    brandNormalized: canonicalBrand,
    brandDisplay: brandName,
    canonicalBrand,
    brandOriginMeta: brandMeta,
    categoryNormalized: categoryName.toLowerCase(),
    categoryDisplay: categoryName,
    strengths,
    packCounts,
    form,
    ingredientsText,
    coreTokens: core,
  };
}

function tokenOverlapSimilarity(aTokensStr, bTokensStr) {
  const aSet = new Set(String(aTokensStr || '').split(/\s+/).filter((w) => w.length >= 2));
  const bSet = new Set(String(bTokensStr || '').split(/\s+/).filter((w) => w.length >= 2));
  if (aSet.size === 0 || bSet.size === 0) return 0;
  let shared = 0;
  for (const t of aSet) {
    if (bSet.has(t)) shared++;
  }
  return Math.round(((2 * shared) / (aSet.size + bSet.size)) * 100);
}

function buildSimilarProductsMap(products) {
  const docs = products.map((p) => {
    const attrs = extractSupplementAttributes(p);
    return {
      id: p.id,
      product: p,
      attrs,
      title: `${p.title || ''} ${p.titleEn || ''}`,
      coreTokens: attrs.coreTokens,
      brand: attrs.brandNormalized,
      category: attrs.categoryNormalized,
      ingredients: attrs.ingredientsText.slice(0, 300),
    };
  });

  const fuse = new Fuse(docs, {
    includeScore: true,
    threshold: 0.6,
    ignoreLocation: true,
    minMatchCharLength: 2,
    keys: [
      { name: 'coreTokens', weight: 0.5 },
      { name: 'title', weight: 0.25 },
      { name: 'ingredients', weight: 0.15 },
      { name: 'category', weight: 0.1 },
    ],
  });

  const docsById = new Map(docs.map((d) => [d.id, d]));
  const resultMap = new Map();

  for (const doc of docs) {
    // Keep Fuse search query concise (<= 28 chars) so Bitap scoring stays accurate.
    const shortQuery = doc.coreTokens.split(/\s+/).filter((w) => w.length >= 2).slice(0, 4).join(' ').slice(0, 28);
    const fuseHits = shortQuery ? fuse.search(shortQuery).filter((h) => h.item.id !== doc.id).slice(0, 10) : [];

    const candidateScores = new Map();
    for (const hit of fuseHits) {
      const fScore = Math.max(0, Math.min(100, Math.round((1 - (hit.score ?? 1)) * 100)));
      candidateScores.set(hit.item.id, fScore);
    }

    // Supplement with structured token overlap so long bilingual Arabic+English titles are never missed.
    for (const other of docs) {
      if (other.id === doc.id) continue;
      const dice = tokenOverlapSimilarity(doc.coreTokens, other.coreTokens);
      if (dice >= 45 || candidateScores.has(other.id)) {
        const prev = candidateScores.get(other.id) || 0;
        candidateScores.set(other.id, Math.max(prev, dice));
      }
    }

    const sortedCandidates = Array.from(candidateScores.entries())
      .filter(([, score]) => score >= 45)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);

    const matches = [];
    for (const [otherId, similarityScore] of sortedCandidates) {
      const other = docsById.get(otherId);
      if (!other) continue;

      const sameBrand = Boolean(
        (doc.attrs.canonicalBrand && doc.attrs.canonicalBrand === other.attrs.canonicalBrand) ||
        areBrandsEquivalent(doc.attrs.brandDisplay, other.attrs.brandDisplay, `${doc.title} ${other.title}`)
      );
      const bothUnbranded = !doc.attrs.canonicalBrand && !other.attrs.canonicalBrand;
      const sameCategory = doc.product.categoryId === other.product.categoryId;
      const strengthOverlap = doc.attrs.strengths.filter((s) => other.attrs.strengths.includes(s));
      const sameStrength = doc.attrs.strengths.length > 0 && other.attrs.strengths.length > 0 &&
        strengthOverlap.length === Math.max(doc.attrs.strengths.length, other.attrs.strengths.length);
      const differentStrength = doc.attrs.strengths.length > 0 && other.attrs.strengths.length > 0 && !sameStrength;

      const docCountNums = doc.attrs.packCounts.map((c) => Number(c.match(/\d+/)?.[0] || 0)).filter(Boolean);
      const otherCountNums = other.attrs.packCounts.map((c) => Number(c.match(/\d+/)?.[0] || 0)).filter(Boolean);
      const sameCountNumber = docCountNums.length > 0 && otherCountNums.length > 0 &&
        docCountNums.some((n) => otherCountNums.includes(n));
      const differentSize = docCountNums.length > 0 && otherCountNums.length > 0 && !sameCountNumber;
      const differentForm = doc.attrs.form !== 'other' && other.attrs.form !== 'other' && doc.attrs.form !== other.attrs.form;

      const docToks = doc.coreTokens.split(/\s+/).filter((w) => w.length >= 2);
      const otherToks = other.coreTokens.split(/\s+/).filter((w) => w.length >= 2);
      const smallerSet = docToks.length <= otherToks.length ? docToks : otherToks;
      const largerSet = new Set(docToks.length <= otherToks.length ? otherToks : docToks);
      const isCoreContained = smallerSet.length >= 2 && smallerSet.every((t) => largerSet.has(t));

      let relationType = 'related_alternative';
      const differences = [];

      if (!sameBrand) differences.push(`ماركة مختلفة (${other.attrs.brandDisplay || 'غير محددة'})`);
      if (!sameCategory) differences.push(`تصنيف مختلف (${other.attrs.categoryDisplay || 'أخرى'})`);
      if (differentStrength) differences.push(`تركيز مختلف (${other.attrs.strengths.join(' / ')} مقابل ${doc.attrs.strengths.join(' / ')})`);
      if (differentSize) differences.push(`حجم/عدد مختلف (${other.attrs.packCounts.join(' / ')} مقابل ${doc.attrs.packCounts.join(' / ')})`);
      if (differentForm) differences.push(`شكل صيدلاني مختلف (${other.attrs.form} مقابل ${doc.attrs.form})`);

      const isDuplicate =
        !differentStrength &&
        !differentSize &&
        !differentForm &&
        (
          (sameBrand && (similarityScore >= 72 || (isCoreContained && similarityScore >= 58))) ||
          (bothUnbranded && similarityScore >= 85)
        );

      if (isDuplicate) {
        relationType = 'potential_duplicate';
      } else if ((differentStrength || differentSize || differentForm) && similarityScore >= 52) {
        relationType = 'variant_difference';
      }

      matches.push({
        id: other.id,
        title: other.product.title,
        titleEn: other.product.titleEn,
        brand: other.attrs.brandDisplay,
        category: other.attrs.categoryDisplay,
        price: other.product.price,
        url: `/product/${getProductUrlParam(other.product)}`,
        similarityScore,
        relationType,
        tag: isDuplicate ? 'duplicate_warning' : (relationType === 'variant_difference' ? 'variant_difference' : 'similar_product'),
        duplicateWarning: isDuplicate,
        sameBrand,
        sameCategory,
        strengths: other.attrs.strengths,
        packCounts: other.attrs.packCounts,
        form: other.attrs.form,
        differences,
      });
    }

    resultMap.set(doc.id, matches);
  }

  return resultMap;
}

function buildRenderedMetaTitle(product) {
  let title = cleanText(product.seoTitle || product.title)
    .replace(/\s*\|\s*The\s*VitaHub/gi, '')
    .replace(/\s*\|\s*ذا\s*فيتا\s*هوب/g, '')
    .replace(/\s*\|\s*Other\s*$/i, '')
    .trim();
  const rawBrand = cleanText(product.brand?.name || '');
  const detectedMeta = detectBrandAndOrigin(rawBrand, product.title, product.titleEn);
  const brandName = isPlaceholderBrand(rawBrand) ? detectedMeta.detectedBrand : rawBrand;
  if (brandName && !isBrandPresentInText(title, brandName)) {
    title = `${title} | ${brandName}`;
  }
  return title;
}

function normalizeFingerprint(text) {
  return cleanText(text)
    .toLowerCase()
    .replace(/[^\w\u0600-\u06FF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function auditSingleProduct(product, duplicateCounters, similarProducts, siteUrl) {
  const attrs = extractSupplementAttributes(product);
  const issues = [];
  const issueCodes = new Set();
  let score = 100;

  const addIssue = (code, severity, area, penalty, message) => {
    issueCodes.add(code);
    score -= penalty;
    issues.push({ code, severity, area, penalty, message });
  };

  // 1 & 10. Meta Title + Duplicate Title
  const metaTitle = buildRenderedMetaTitle(product);
  const fullTitleTag = `${metaTitle} | The VitaHub`;
  const cleanTitle = cleanText(product.title);
  if (!metaTitle) {
    addIssue('missing_meta_title', 'critical', 'Meta Title', 18, 'عنوان SEO / المنتج مفقود بالكامل');
  } else {
    if (metaTitle.length < 25) addIssue('weak_meta_title', 'high', 'Meta Title', 10, `Meta Title قصير جداً (${metaTitle.length} حرف)؛ يوصى بـ 35–60 حرفاً`);
    if (fullTitleTag.length > 72) addIssue('long_meta_title', 'medium', 'Meta Title', 6, `عنوان المتصفح الكامل طويل (${fullTitleTag.length} حرف) وقد يُقتطع في نتائج Google`);
    if (attrs.brandDisplay && !isBrandPresentInText(cleanTitle, attrs.brandDisplay) && !isBrandPresentInText(metaTitle, attrs.brandDisplay)) {
      addIssue('title_missing_brand', 'low', 'Meta Title', 3, 'العنوان لا يتضمن اسم العلامة التجارية');
    }
  }
  if ((duplicateCounters.titleCounts.get(normalizeFingerprint(cleanTitle)) || 0) > 1) {
    addIssue('duplicate_title', 'critical', 'العناوين المكررة', 14, 'يوجد منتج آخر بنفس العنوان الرئيسي في قاعدة البيانات');
  }
  if (product.seoTitle && (duplicateCounters.seoTitleCounts.get(normalizeFingerprint(product.seoTitle)) || 0) > 1) {
    addIssue('duplicate_meta_title', 'high', 'العناوين المكررة', 10, 'Meta Title مكرر مع منتج آخر');
  }

  // 2 & 11. Meta Description + Duplicate Description
  const seoDesc = cleanText(product.seoDesc);
  const rawSeoDesc = String(product.seoDesc || '');
  if (!seoDesc) {
    addIssue('missing_meta_desc', 'critical', 'Meta Description', 16, 'وصف Meta Description غير موجود');
  } else {
    if (rawSeoDesc.includes('\n')) addIssue('multiline_meta_desc', 'medium', 'Meta Description', 5, 'وصف Meta Description يحتوي على أسطر مكررة متلاصقة');
    if (seoDesc.length < 100) addIssue('short_meta_desc', 'high', 'Meta Description', 9, `Meta Description قصير (${seoDesc.length} حرف)؛ الأفضل 120–155 حرفاً`);
    else if (seoDesc.length > 165) addIssue('long_meta_desc', 'medium', 'Meta Description', 6, `Meta Description طويل (${seoDesc.length} حرف) وسيتعرض للاقتطاع في Google`);
  }
  if (seoDesc && (duplicateCounters.seoDescCounts.get(normalizeFingerprint(seoDesc)) || 0) > 1) {
    addIssue('duplicate_meta_desc', 'critical', 'الأوصاف المكررة', 12, 'Meta Description مكرر مع منتج آخر');
  }

  // 3 & 13. SEO Keywords + Keyword Stuffing / Inappropriate Keywords
  const kwAr = parseKeywordsList(product.seoKeywords);
  const kwEn = parseKeywordsList(product.seoKeywordsEn);
  if (kwAr.length === 0) {
    addIssue('missing_seo_keywords', 'high', 'SEO Keywords', 9, 'الكلمات المفتاحية العربية مفقودة');
  } else {
    const uniqueLower = new Set(kwAr.map((k) => k.toLowerCase()));
    if (kwAr.length > 15) {
      addIssue('keyword_stuffing', 'high', 'حشو الكلمات', 9, `تكدس كلمات مفتاحية (${kwAr.length} كلمة)؛ يجب الاكتفاء بـ 6–10 كلمات مركزة`);
    } else if (uniqueLower.size < kwAr.length) {
      addIssue('duplicate_keywords', 'medium', 'حشو الكلمات', 5, 'توجد كلمات مفتاحية مكررة داخل الحقل نفسه');
    }
    const brandLow = attrs.brandNormalized;
    const categoryLow = attrs.categoryNormalized;
    const refCorpus = `${cleanTitle} ${product.titleEn || ''} ${product.descEn || ''} ${product.features || ''} ${attrs.coreTokens}`.toLowerCase();
    const stripArPrefix = (tok) => tok.replace(/^(?:وال|بال|كال|فال|ال|و|ب|ل)/, '');
    const corpusWords = refCorpus.split(/\s+/).filter((w) => w.length >= 3).flatMap((w) => [w, stripArPrefix(w)]);
    const corpusSet = new Set(corpusWords.filter((w) => w.length >= 3));
    const hasRelevantMatch = kwAr.some((k) => {
      const kl = k.toLowerCase();
      if ((brandLow && isBrandPresentInText(kl, brandLow)) || (categoryLow && kl.includes(categoryLow))) return true;
      return kl.split(/\s+/).some((tok) => tok.length >= 3 && (corpusSet.has(tok) || corpusSet.has(stripArPrefix(tok))));
    });
    if (!hasRelevantMatch && attrs.coreTokens) {
      addIssue('irrelevant_keywords', 'medium', 'كلمات غير مناسبة', 6, 'الكلمات المفتاحية لا تطابق اسم المنتج أو مكوّنه النشط');
    }
  }
  if (kwEn.length === 0) {
    addIssue('missing_seo_keywords_en', 'low', 'SEO Keywords', 2, 'الكلمات المفتاحية الإنجليزية غير مضافة');
  } else if (kwEn.length > 15) {
    addIssue('keyword_stuffing_en', 'medium', 'حشو الكلمات', 4, `تكدس كلمات مفتاحية إنجليزية (${kwEn.length} كلمة)`);
  }

  // 4, 9 & 12. Product Description + Duplicate Content + Weak/Thin Content
  const desc = cleanText(product.desc);
  const isBoilerplate = desc.includes('خيار عملي لمقارنة المنتج') || desc.includes('مكمل غذائي بالشكل والتركيز والعدد الموضح');
  if (!desc) {
    addIssue('missing_product_desc', 'critical', 'وصف المنتج', 16, 'وصف المنتج الرئيسي فارغ');
  } else {
    if (isBoilerplate) {
      addIssue('boilerplate_content', 'critical', 'ضعف المحتوى', 18, 'الوصف عام ومكرر بصيغة قالب افتراضي غير فريد للمنتج');
    } else if (desc.length < 180) {
      addIssue('weak_content', 'high', 'ضعف المحتوى', 10, `وصف المنتج قصير (${desc.length} حرف) ويفتقر للتفاصيل المفيدة للمشتري`);
    }
    const descFp = normalizeFingerprint(desc).slice(0, 220);
    if (descFp && (duplicateCounters.descCounts.get(descFp) || 0) > 1) {
      addIssue('duplicate_content', 'critical', 'المحتوى المكرر', 15, 'يوجد تطابق كبير في وصف المنتج مع منتج آخر');
    }
  }
  if (!cleanText(product.features)) {
    addIssue('missing_features', 'medium', 'ضعف المحتوى', 5, 'مميزات المنتج (Features) غير مضافة');
  }
  if (!cleanText(product.usage)) {
    addIssue('missing_usage', 'low', 'ضعف المحتوى', 3, 'طريقة الاستخدام والجرعة غير مضافة');
  }
  if (!cleanText(product.ingredients)) {
    addIssue('missing_ingredients', 'low', 'ضعف المحتوى', 3, 'المكونات النشطة غير مضافة');
  }

  // 5. H1 check
  if (!cleanTitle) {
    addIssue('missing_h1', 'critical', 'H1', 10, 'عنوان H1 الرئيسي غير موجود');
  } else if (cleanTitle.length > 110) {
    addIssue('long_h1', 'low', 'H1', 3, `عنوان H1 طويل (${cleanTitle.length} حرف)`);
  } else if (/^(test|product|#|\d+)$/i.test(cleanTitle)) {
    addIssue('weak_h1', 'critical', 'H1', 12, 'عنوان H1 غير وصفي');
  }

  // 6. Image ALT
  const imageAlt = cleanText(product.imageAlt);
  if (!imageAlt) {
    addIssue('missing_image_alt', 'high', 'Image ALT', 8, 'نص ALT التوضيحي للصورة الرئيسية غير موجود');
  } else if (imageAlt.length < 15 || /,/.test(imageAlt)) {
    addIssue('weak_image_alt', 'medium', 'Image ALT', 4, `نص ALT ضعيف أو بصيغة وسوم (${imageAlt})`);
  }

  // 7. Canonical URL & Slug
  const urlParam = getProductUrlParam(product);
  const canonicalUrl = `${siteUrl}/product/${urlParam}`;
  if (urlParam === product.id || urlParam.length < product.id.length + 3) {
    addIssue('weak_canonical_slug', 'medium', 'Canonical URL', 5, 'الرابط الدائم (Slug) يفتقر لكلمات وصفية قبل المعرّف');
  }

  // 8. Structured Data (Schema.org readiness)
  const specsParsed = parseJsonSafe(product.specifications);
  const hasSpecs = Array.isArray(specsParsed) ? specsParsed.length > 0 : Boolean(specsParsed && Object.keys(specsParsed).length > 0);
  const faqsParsed = parseJsonSafe(product.faqs);
  const hasFaqs = Array.isArray(faqsParsed) && faqsParsed.length > 0;
  const schemaMissing = [];
  if (!product.brand?.name) schemaMissing.push('Brand');
  if (!product.price || Number(product.price) <= 0) schemaMissing.push('Offer.price');
  if (!cleanText(product.image)) schemaMissing.push('Image');
  if (!hasSpecs) schemaMissing.push('SKU/MPN Specs');
  if (!hasFaqs) schemaMissing.push('FAQPage Schema');
  if (schemaMissing.length > 0) {
    const criticalSchema = !product.brand?.name || !product.price || !cleanText(product.image);
    addIssue(
      'incomplete_structured_data',
      criticalSchema ? 'high' : 'low',
      'Structured Data',
      criticalSchema ? 8 : 3,
      `بيانات Schema المنظمة ناقصة: ${schemaMissing.join('، ')}`
    );
  }

  // 14. Missing SEO completely
  const noSeoAtAll = !seoDesc && kwAr.length === 0 && !imageAlt;
  if (noSeoAtAll) {
    issueCodes.add('missing_seo');
  }

  // 15. Similar / Duplicate catalog check via Fuse.js + Attributes
  const potentialDuplicates = similarProducts.filter((s) => s.relationType === 'potential_duplicate');
  if (potentialDuplicates.length > 0) {
    addIssue(
      'potential_duplicate_product',
      'high',
      'منتجات متطابقة محتملة',
      8,
      `احتمال تكرار مع: ${potentialDuplicates[0].title} (${potentialDuplicates[0].similarityScore}%)`
    );
  }

  // 16. Keyword Improvement Opportunities
  const opportunities = [];
  const joinedKw = kwAr.join(' ').toLowerCase();
  if (attrs.strengths.length > 0 && !attrs.strengths.some((s) => joinedKw.includes(s.split(' ')[0]))) {
    opportunities.push(`إضافة التركيز الفعلي (${attrs.strengths.join(' / ')}) في الكلمات المفتاحية`);
  }
  if (attrs.brandDisplay && !joinedKw.includes(attrs.brandNormalized)) {
    opportunities.push(`ربط اسم الماركة (${attrs.brandDisplay}) مع نية الشراء في مصر`);
  }
  if (!/سعر|شراء|أصل|مصر/.test(joinedKw)) {
    opportunities.push('إضافة كلمات بحث تجارية طويلة الذيل (سعر / شراء / أصلي في مصر)');
  }
  if (!product.seoTitle) {
    opportunities.push('تخصيص Meta Title مستقل لا يؤثر على عنوان العرض الأساسي');
  }
  if (opportunities.length >= 2) {
    issueCodes.add('keyword_opportunity');
  }

  // 17. Data Mismatch & Form/Origin/Dietary Contradiction Guard
  const dataMismatches = detectProductDataMismatches(product);
  for (const mm of dataMismatches) {
    addIssue(
      mm.code,
      mm.severity,
      'تطابق البيانات ومنع الخلط',
      mm.severity === 'critical' ? 18 : 10,
      mm.message
    );
  }

  const finalScore = Math.max(0, Math.min(100, score));
  let statusTier = 'excellent';
  if (noSeoAtAll) statusTier = 'missing_seo';
  else if (finalScore < 50 || issues.some((i) => i.severity === 'critical')) statusTier = 'needs_review';
  else if (finalScore < 85) statusTier = 'needs_improvement';

  return {
    id: product.id,
    title: product.title,
    titleEn: product.titleEn || '',
    seoTitle: product.seoTitle || '',
    seoTitleEn: product.seoTitleEn || '',
    renderedMetaTitle: metaTitle,
    price: product.price,
    image: product.image,
    categoryId: product.categoryId,
    categoryName: product.category?.name || '',
    brandId: product.brandId || '',
    brandName: product.brand?.name || '',
    canonicalUrl,
    score: finalScore,
    statusTier,
    issues,
    issueCodes: Array.from(issueCodes),
    similarProducts,
    opportunities,
    attributes: attrs,
    currentSeo: {
      seoTitle: product.seoTitle || '',
      seoTitleEn: product.seoTitleEn || '',
      title: product.title || '',
      titleEn: product.titleEn || '',
      seoDesc: product.seoDesc || '',
      seoDescEn: product.seoDescEn || '',
      seoKeywords: product.seoKeywords || '',
      seoKeywordsEn: product.seoKeywordsEn || '',
      desc: product.desc || '',
      descEn: product.descEn || '',
      imageAlt: product.imageAlt || '',
      features: product.features || '',
    },
    schemaSummary: {
      type: product.sizes && String(product.sizes).startsWith('[') ? 'ProductGroup + Product' : 'Product',
      hasBrand: Boolean(product.brand?.name),
      hasSpecs,
      hasFaqs,
      missing: schemaMissing,
    },
  };
}

function runCatalogSeoAudit(products, siteUrl = 'https://the-vitahub.com') {
  const duplicateCounters = {
    titleCounts: new Map(),
    seoTitleCounts: new Map(),
    seoDescCounts: new Map(),
    descCounts: new Map(),
  };

  for (const p of products) {
    const tFp = normalizeFingerprint(p.title);
    if (tFp) duplicateCounters.titleCounts.set(tFp, (duplicateCounters.titleCounts.get(tFp) || 0) + 1);

    if (p.seoTitle) {
      const stFp = normalizeFingerprint(p.seoTitle);
      duplicateCounters.seoTitleCounts.set(stFp, (duplicateCounters.seoTitleCounts.get(stFp) || 0) + 1);
    }

    const sdFp = normalizeFingerprint(p.seoDesc);
    if (sdFp) duplicateCounters.seoDescCounts.set(sdFp, (duplicateCounters.seoDescCounts.get(sdFp) || 0) + 1);

    const dFp = normalizeFingerprint(p.desc).slice(0, 220);
    if (dFp) duplicateCounters.descCounts.set(dFp, (duplicateCounters.descCounts.get(dFp) || 0) + 1);
  }

  const similarityMap = buildSimilarProductsMap(products);
  const results = products.map((product) =>
    auditSingleProduct(product, duplicateCounters, similarityMap.get(product.id) || [], siteUrl)
  );

  const summary = {
    totalProducts: results.length,
    auditedProducts: results.length,
    excellentProducts: results.filter((r) => r.statusTier === 'excellent').length,
    needsImprovementProducts: results.filter((r) => r.statusTier === 'needs_improvement').length,
    missingSeoProducts: results.filter((r) => r.issueCodes.includes('missing_seo')).length,
    duplicateContentProducts: results.filter((r) =>
      r.issueCodes.includes('duplicate_content') ||
      r.issueCodes.includes('duplicate_meta_desc') ||
      r.issueCodes.includes('boilerplate_content') ||
      r.issueCodes.includes('potential_duplicate_product')
    ).length,
    weakTitleProducts: results.filter((r) =>
      r.issueCodes.includes('weak_meta_title') ||
      r.issueCodes.includes('long_meta_title') ||
      r.issueCodes.includes('missing_meta_title') ||
      r.issueCodes.includes('duplicate_title') ||
      r.issueCodes.includes('duplicate_meta_title')
    ).length,
    needsReviewProducts: results.filter((r) =>
      r.statusTier === 'needs_review' ||
      r.issues.some((i) => i.severity === 'critical')
    ).length,
    averageScore: results.length
      ? Math.round(results.reduce((acc, r) => acc + r.score, 0) / results.length)
      : 0,
  };

  return { auditedAt: new Date().toISOString(), summary, results };
}

/**
 * Queries real keyword suggestions from Google Autocomplete (Arabic / English)
 * without paid APIs or fabricated search volumes.
 */
async function fetchGoogleAutocomplete(query, { hl = 'ar', gl = 'eg', ds = '' } = {}) {
  if (!query || query.length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const dsParam = ds ? `&ds=${encodeURIComponent(ds)}` : '';
    const url = `https://suggestqueries.google.com/complete/search?client=firefox${dsParam}&hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl)}&q=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.[1]) ? json[1].map(cleanText).filter(Boolean).slice(0, 10) : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDuckDuckGoSuggest(query) {
  if (!query || query.length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const url = `https://duckduckgo.com/ac/?q=${encodeURIComponent(query)}&type=list`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.[1]) ? json[1].map(cleanText).filter(Boolean).slice(0, 8) : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahooSuggest(query) {
  if (!query || query.length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const url = `https://ff.search.yahoo.com/gossip?output=fxjson&command=${encodeURIComponent(query)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.[1]) ? json[1].map(cleanText).filter(Boolean).slice(0, 8) : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function fetchGoogleNewsRss(query, { hl = 'ar', gl = 'EG' } = {}) {
  if (!query || query.length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const ceid = `${gl.toUpperCase()}:${hl}`;
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=${encodeURIComponent(hl)}&gl=${encodeURIComponent(gl.toUpperCase())}&ceid=${encodeURIComponent(ceid)}`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [];
    const matches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
    for (const match of matches) {
      const block = match[1];
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const linkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
      const title = cleanText(decodeXmlEntities(titleMatch?.[1] || ''));
      const link = cleanText(decodeXmlEntities(linkMatch?.[1] || ''));
      if (title && link) {
        items.push({ title, link, source: 'Google News' });
      }
      if (items.length >= 4) break;
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWikipediaOpenSearch(query, lang = 'ar') {
  if (!query || query.length < 2) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const host = lang === 'en' ? 'en.wikipedia.org' : 'ar.wikipedia.org';
    const url = `https://${host}/w/api.php?action=opensearch&search=${encodeURIComponent(query)}&limit=4&format=json`;
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'TheVitaHub-SEO-Auditor/1.0' },
    });
    if (!res.ok) return [];
    const data = await res.json();
    const titles = Array.isArray(data?.[1]) ? data[1] : [];
    const links = Array.isArray(data?.[3]) ? data[3] : [];
    return titles
      .map((t, i) => ({ title: cleanText(t), link: cleanText(links[i] || ''), source: `Wikipedia (${lang.toUpperCase()})` }))
      .filter((x) => x.title && x.link);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function buildProductSearchQueries(product, attrs) {
  const rawBrand = cleanText(attrs.brandDisplay);
  const resolvedMeta = detectBrandAndOrigin(rawBrand, product.title, product.titleEn);
  const brand = isPlaceholderBrand(rawBrand) ? resolvedMeta.detectedBrand : rawBrand;
  const titleAr = normalizeSupplementTypos(cleanText(product.title));
  const titleEn = normalizeSupplementTypos(cleanText(product.titleEn || ''));

  const enStopWords = new Set([
    'veg', 'veggie', 'veggies', 'vegetarian', 'vegan', 'vegcap', 'vegcaps', 'vcaps', 'caps', 'capsule', 'capsules',
    'tablet', 'tablets', 'tabs', 'softgel', 'softgels', 'gelatin', 'gel', 'chewable', 'gummy',
    'gummies', 'powder', 'liquid', 'drops', 'count', 'ct', 'pcs', 'pieces', 'pack', 'plus',
    'with', 'and', 'for', 'the', 'original', 'other',
  ]);
  const enTokens = titleEn
    .toLowerCase()
    .replace(/\b([abcdek])\s*[-–_]\s*(\d{1,2})\b/gi, '$1$2')
    .replace(/\bvitamin\s+([abcdek])\s+(\d{1,2})\b/gi, 'vitamin $1$2')
    .replace(/\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|ug|iu|g|gm|ml|%|tabs?|tablets?|caps?|capsules?|vcaps?|veg\s*caps?|softgels?|gummies|lozenges|chews|oz|lb|kg)\b/g, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => (w.length >= 2 || /^[abcdek]\d{0,2}$/i.test(w)) && !/^\d+$/.test(w) && !enStopWords.has(w));

  const brandEnTokens = new Set([
    ...brand.toLowerCase().split(/\s+/),
    ...(resolvedMeta.brandGroup ? resolvedMeta.brandGroup.split(/\s+/) : []),
    'dr', 'doctors', 'best',
  ].filter(Boolean));
  const nonBrandEn = enTokens.filter((t) => !brandEnTokens.has(t));
  const enIngredient = nonBrandEn.slice(0, 2).join(' ') || enTokens.slice(0, 2).join(' ');
  const enBrandPlusCore = cleanText(`${brand} ${enIngredient}`).slice(0, 48);
  const firstStrength = attrs.strengths[0] || '';
  const enStrengthQuery = cleanText(`${enIngredient} ${firstStrength}`).slice(0, 48);

  const vitaminPhraseMatch = titleAr.match(/(?:فيتامين|أوميجا|اوميجا)\s+(?:د\s*3|دال|د|ب\s*\d*|ك\s*\d*|سي|هـ|أ|3)/i);
  const arStopWords = new Set([
    'ملغ', 'ملجم', 'مكجم', 'ميكروجرام', 'وحدة', 'دولية', 'جم', 'كبسولة', 'كبسولات',
    'قرص', 'أقراص', 'اقراص', 'هلامية', 'نباتية', 'مضغ', 'سائل', 'بودرة', 'مسحوق',
    'قطرات', 'من', 'في', 'على', 'مع', 'عبوة', 'الأصلي', 'أصلي', 'الأصلية', 'حبة', 'حبات',
  ]);
  const arBrandWords = new Set(['سولاراي', 'سولاري', 'سولجار', 'ناو', 'فودز', 'بلو', 'بونيت', 'بلوبونيت', 'دكتورز', 'بيست', 'بست', 'كاليفورنيا', 'جولد', 'ثورن']);
  const arTokens = titleAr
    .replace(/[,،()]+/g, ' ')
    .split(/[\s\-–|]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && /[\u0600-\u06FF]/.test(w) && !arStopWords.has(w) && !arBrandWords.has(w) && !/^\d+$/.test(w));

  // Preserve exact named vitamin/omega qualifiers (e.g. فيتامين د3, أوميجا 3) before falling back to noun pair
  const vitexName = titleAr.match(/فيتكس|شجرة\s+العفة|كف\s+مريم/i)?.[0];
  const arCoreWords = vitexName || (vitaminPhraseMatch
    ? cleanText(vitaminPhraseMatch[0]).replace(/\s+/g, ' ')
    : arTokens.slice(0, 2).join(' '));
  const arFallback = arTokens.slice(0, 2).join(' ') || titleAr.slice(0, 25);
  const arTopic = cleanText(arCoreWords || arFallback);

  const rawAnchors = Array.from(new Set([
    ...(vitaminPhraseMatch ? [cleanText(vitaminPhraseMatch[0]).replace(/\s+3/, '3').toLowerCase(), arTopic.toLowerCase()] : arTopic.toLowerCase().split(/\s+/)),
    ...enIngredient.toLowerCase().split(/\s+/),
    ...(enIngredient.toLowerCase().includes('vitamin ') ? [enIngredient.toLowerCase()] : []),
  ]));
  const genericAnchorStop = new Set(['فيتامين', 'vitamin', 'حبوب', 'كبسولات', 'مكمل', 'مكملات']);
  const specificAnchors = rawAnchors.filter((t) => !genericAnchorStop.has(t) && (t.length >= 3 || /^[abcdek]\d{1,2}$/i.test(t) || /^[\u0621-\u064A]\d$/i.test(t) || /^[a-z]{2}-?\d[a-z]?$/i.test(t)));

  // Keep vitamin+letter compound match like "فيتامين د" when specific token is single Arabic letter
  if (/فيتامين\s+د/i.test(arTopic)) {
    specificAnchors.push('فيتامين د', 'فيتامين دال', 'vitamin d');
  }

  const formAnchorEn = attrs.form === 'tablet' ? 'tablets' : attrs.form === 'softgel' ? 'softgels' : 'capsules';
  const formAnchorAr = attrs.form === 'tablet' ? 'أقراص' : 'كبسولات';
  const hasContextWordEn = /\b(?:supplement|vitamin|vitamins|capsule|capsules|tablet|tablets|softgel|softgels)\b/i.test(enBrandPlusCore);
  const enAutocompleteQuery = cleanText(
    hasContextWordEn ? enBrandPlusCore : `${enBrandPlusCore} supplement ${formAnchorEn}`
  ).slice(0, 65);
  const arAutocompleteQuery = cleanText(
    /(?:مكمل|فيتامين|كبسول|قرص|أقراص)/.test(arTopic) ? `سعر ${arTopic}` : `مكمل ${arTopic} ${formAnchorAr}`
  ).slice(0, 65);
  const arNewsQuery = cleanText(`${brand ? `${brand} ` : ''}${arTopic} مكمل غذائي`).slice(0, 65);
  const enWikiQuery = cleanText(
    /\b(?:vitamin|magnesium|chasteberry|vitex|carnitine|multimineral)\b/i.test(enIngredient)
      ? enIngredient
      : `${enIngredient} supplement`
  ).slice(0, 55);

  return {
    arTopic,
    arBroadQuery: arTopic.split(' ').length === 1 ? `حبوب ${arTopic}` : arTopic,
    arAutocompleteQuery,
    arPriceQuery: `سعر ${arTopic}`,
    arBenefitsQuery: `فوائد ${arTopic}`,
    arUsageQuery: `متى يؤخذ ${arTopic}`,
    arNewsQuery,
    enWikiQuery,
    enBrandPlusCore,
    enAutocompleteQuery,
    enIngredient,
    enStrengthQuery,
    anchorTokens: specificAnchors.length > 0 ? Array.from(new Set(specificAnchors)) : rawAnchors.filter((t) => t.length >= 2),
  };
}

function filterRelevantSearchSuggestions(list, product, attrs, anchorTokens = []) {
  const titleLower = normalizeSupplementTypos(
    `${product.title || ''} ${product.titleEn || ''} ${attrs.brandDisplay || ''} ${product.ingredients || ''} ${product.category?.name || ''}`
  ).toLowerCase();
  const isVitex = /\bvitex\b|فيتكس/.test(titleLower);
  const isVitD = /\bvitamin\s*d|\bd3\b|فيتامين\s*د/i.test(titleLower);
  const hasK2InProduct = /\bk2\b|\bmk[\s-]*7\b|ك\s*2|ك٢/i.test(titleLower);
  const productNumbers = new Set(
    (attrs.strengths || [])
      .map((s) => String(s).replace(/,/g, '').match(/\d+/)?.[0])
      .filter(Boolean)
  );
  const packNumbers = new Set(attrs.packCounts.map((count) => count.match(/\d+/)?.[0]).filter(Boolean));
  const productBrandDisplay = cleanText(attrs.brandDisplay || '');
  const productBrandMeta = detectBrandAndOrigin(productBrandDisplay, product.title, product.titleEn);
  const fallbackAnchors = anchorTokens.length ? anchorTokens : buildProductSearchQueries(product, attrs).anchorTokens;

  const wrongForms = [];
  if (attrs.form === 'softgel' || attrs.form === 'capsule') {
    wrongForms.push('gummy', 'gummies', 'chewable', 'liquid', 'drops', 'syrup', 'powder', 'tablet', 'tablets', 'علكة', 'شراب', 'قطرات', 'بودرة', 'مسحوق', 'مضغ', 'فوار');
  } else if (attrs.form === 'tablet') {
    wrongForms.push('gummy', 'gummies', 'liquid', 'drops', 'syrup', 'softgel', 'علكة', 'شراب', 'قطرات');
  }

  const knownCompetingBrands = [
    'solaray', 'solari', 'now foods', 'doctors best', "doctor's best", 'dr best', 'dr. best',
    'dr tobias', 'dr. tobias', 'dr whitaker', 'dr. whitaker', 'bluebonnet', 'blue bonnet',
    "nature's bounty", "nature's way", 'nature made', 'carlson', 'nordic naturals', 'solgar', 'california gold',
  ];

  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const val = cleanText(raw);
    if (!val || val.length < 3 || val.length > 75) continue;
    // Drop truncated / malformed autocomplete fragments like unclosed parens
    if ((val.includes('(') && !val.includes(')')) || (val.includes(')') && !val.includes('('))) continue;
    const lower = val.toLowerCase();

    if (!isSupplementDomainRelevant(val)) continue;
    if (isVitex && (lower.includes('vitix') || lower.includes('بهاق'))) continue;
    if (isVitex && /\bextract\b|مستخلص/i.test(lower) && !/\bextract\b|مستخلص/i.test(titleLower)) continue;
    if (isVitex && /\b(?:fertility|infertility|pregnan\w*|ovulation|conceive)\b|للحمل|للعقم|للخصوبة|للتبويض/i.test(lower)) continue;
    if (isVitD && /(فيتامين\s*(?:سي|c|a|e|b\d*|ب\d*)|vitamin\s*(?:c|a|e|b\d*)|\bb12\b|\bb1\b|\bb2\b)/i.test(lower)) continue;
    if (!hasK2InProduct && /\bk2\b|\bmk[\s-]*7\b|ك\s*2|ك٢|d3k2|d3\s*\+\s*k/i.test(lower)) continue;

    // Reject competitor storefronts, unrelated local brands, foreign marketplace noise & location placeholders
    if (/(عالم حواء|النهدي|امازون|أمازون|amazon|walmart|iherb|noon|نون|صيدلية|بتوأم|بتوام|اون تارجت|ليمتلس|limitless|sanso|سانسو|chemist warehouse|boots|walgreens|cvs|costco|\bnearby\b|\bnear\s*me\b|untuk\s+apa|cara\s+minum|manfaat|harga|apakah|di\s+apotik|kegunaan|adalah|shopee|tokopedia|lazada|blibli|alodokter|halodoc)/i.test(lower)) continue;

    // Reject conflicting strengths (e.g., 1000 / 10000 / 50000 when bottle is 5000)
    const suggestionAttrs = extractSupplementAttributes({ title: lower });
    const suggestionPacks = suggestionAttrs.packCounts.map((count) => count.match(/\d+/)?.[0]).filter(Boolean);
    if (packNumbers.size > 0 && suggestionPacks.some((n) => !packNumbers.has(n))) continue;
    const sugNums = lower.replace(/(\d),(\d)/g, '$1$2').match(/(?<!\d)\d{3,6}(?!\d)/g) || [];
    if (productNumbers.size > 0 && sugNums.some((n) => !productNumbers.has(n) && !suggestionPacks.includes(n))) continue;
    if (productNumbers.size > 0 && suggestionAttrs.strengths.some((s) => !productNumbers.has(s.replace(/,/g, '').match(/\d+/)?.[0]))) continue;

    // Reject conflicting dosage forms (e.g., gummies / liquid when bottle is softgels)
    if (wrongForms.some((f) => lower.includes(f))) continue;

    // Reject competing supplement brands while accepting canonical aliases of the product's own brand
    if (productBrandMeta.brandGroup) {
      const lowerNorm = normalizeMatchText(val);
      const mentionedBrand = knownCompetingBrands.find((b) => lowerNorm.includes(normalizeMatchText(b)));
      if (mentionedBrand && !areBrandsEquivalent(productBrandMeta.detectedBrand || productBrandDisplay, mentionedBrand)) {
        continue;
      }
    }

    if (fallbackAnchors.length > 0 && !fallbackAnchors.some((tok) => lower.includes(tok))) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(val);
  }
  return out;
}

function filterRelevantWebReferences(refs, product = null, attrs = null) {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const resolvedAttrs = attrs || (product ? extractSupplementAttributes(product) : {});
  const brandDisplay = cleanText(resolvedAttrs?.brandDisplay || '');
  const brandMeta = detectBrandAndOrigin(brandDisplay, product?.title, product?.titleEn);

  const out = [];
  const seen = new Set();
  for (const item of refs) {
    const title = cleanText(item?.title || item);
    if (!title || !isSupplementDomainRelevant(title)) continue;
    if (brandMeta.brandGroup) {
      const candMeta = detectBrandAndOrigin('', title, title);
      if (candMeta.isCanonical && candMeta.brandGroup !== brandMeta.brandGroup) continue;
    }
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(typeof item === 'string' ? { title } : item);
  }
  return out;
}

async function resolveSeoSettings(prisma) {
  const rows = await prisma.setting.findMany({ where: { key: { in: SEO_SETTING_KEYS } } });
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const parseBool = (val, defaultTrue = true) => {
    if (val === undefined || val === null || val === '') return defaultTrue;
    return String(val).toLowerCase() === 'true';
  };

  return {
    seo_search_country: cleanText(map.seo_search_country).toLowerCase() || 'eg',
    seo_enable_google_web: parseBool(map.seo_enable_google_web, true),
    seo_enable_google_shop: parseBool(map.seo_enable_google_shop, true),
    seo_enable_ddg: parseBool(map.seo_enable_ddg, true),
    seo_enable_yahoo: parseBool(map.seo_enable_yahoo, true),
    seo_enable_wiki_news: parseBool(map.seo_enable_wiki_news, true),
  };
}

function getMaskedSeoSettings(settings) {
  const resolved = settings || {};
  return {
    seo_search_country: resolved.seo_search_country || 'eg',
    seo_enable_google_web: resolved.seo_enable_google_web !== false,
    seo_enable_google_shop: resolved.seo_enable_google_shop !== false,
    seo_enable_ddg: resolved.seo_enable_ddg !== false,
    seo_enable_yahoo: resolved.seo_enable_yahoo !== false,
    seo_enable_wiki_news: resolved.seo_enable_wiki_news !== false,
    searchMode: 'google_open_search',
  };
}

function buildInternalLinksSuggestions(product, similarProducts, blogs = []) {
  const links = [];
  if (product.category?.id) {
    links.push({
      type: 'category',
      url: `/categories/${getCategoryUrlParam(product.category)}`,
      title: product.category.name,
      anchor: `تصفح المزيد من ${product.category.name}`,
    });
  }
  if (product.brand?.id) {
    links.push({
      type: 'brand',
      url: `/brands/${getBrandUrlParam(product.brand)}`,
      title: product.brand.name,
      anchor: `جميع منتجات ${product.brand.name} الأصلية`,
    });
  }
  for (const sim of (similarProducts || []).slice(0, 2)) {
    links.push({
      type: sim.relationType === 'potential_duplicate' || sim.tag === 'duplicate_warning'
        ? 'duplicate_warning'
        : (sim.relationType === 'variant_difference' ? 'variant_product' : 'similar_product'),
      url: sim.url,
      title: sim.title,
      anchor: sim.differences?.length
        ? `${sim.title} (${sim.differences[0]})`
        : sim.title,
    });
  }
  if (Array.isArray(blogs) && blogs.length > 0) {
    const prodTokens = `${product.title || ''} ${product.titleEn || ''} ${product.category?.name || ''}`
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length >= 3);
    const rankedBlog = blogs
      .map((b) => {
        const hay = `${b.title || ''} ${b.category || ''}`.toLowerCase();
        const hits = prodTokens.filter((tok) => hay.includes(tok)).length;
        return { blog: b, hits };
      })
      .sort((a, b) => b.hits - a.hits)[0];
    if (rankedBlog?.blog?.id) {
      links.push({
        type: 'health_tip',
        url: `/health-tips/${rankedBlog.blog.id}`,
        title: rankedBlog.blog.title,
        anchor: `مقال طبي ذو صلة: ${rankedBlog.blog.title}`,
      });
    }
  }
  return links;
}

function isPublicReferenceUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    const oct = host.match(/^172\.(\d+)\./);
    if (oct && Number(oct[1]) >= 16 && Number(oct[1]) <= 31) return false;
    return true;
  } catch {
    return false;
  }
}

async function fetchCustomReferenceUrls(customUrlsText = '') {
  const lines = String(customUrlsText || '')
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(isPublicReferenceUrl)
    .slice(0, 3);
  if (lines.length === 0) return [];

  const results = [];
  for (const url of lines) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(4500),
        headers: { 'User-Agent': 'TheVitaHub-SEO-Analyzer/1.0' },
      });
      if (!res.ok) continue;
      const html = await res.text();
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const title = cleanText((titleMatch?.[1] || '').replace(/<[^>]+>/g, ' '));
      if (title) {
        results.push({ title: title.slice(0, 120), link: url, source: 'Custom URL' });
      }
    } catch {
      continue;
    }
  }
  return results;
}

function computeProjectedAudit(product, suggestion, siteUrl = 'https://the-vitahub.com') {
  const merged = {
    ...product,
    seoTitle: suggestion.seoTitle || product.seoTitle,
    seoTitleEn: suggestion.seoTitleEn || product.seoTitleEn,
    seoDesc: suggestion.seoDesc || product.seoDesc,
    seoDescEn: suggestion.seoDescEn || product.seoDescEn,
    seoKeywords: suggestion.seoKeywords || product.seoKeywords,
    seoKeywordsEn: suggestion.seoKeywordsEn || product.seoKeywordsEn,
    imageAlt: suggestion.imageAlt || product.imageAlt,
    desc: suggestion.needsDescUpdate !== false && suggestion.desc ? suggestion.desc : product.desc,
    descEn: suggestion.descEn || product.descEn,
    features: suggestion.features || product.features,
    usage: suggestion.usage || product.usage,
    ingredients: suggestion.ingredients || product.ingredients,
    warnings: suggestion.warnings || product.warnings,
    dosageCalculator: suggestion.dosageCalculator
      ? (typeof suggestion.dosageCalculator === 'string' ? suggestion.dosageCalculator : JSON.stringify(suggestion.dosageCalculator))
      : product.dosageCalculator,
    faqs: suggestion.faqs
      ? (typeof suggestion.faqs === 'string' ? suggestion.faqs : JSON.stringify(suggestion.faqs))
      : product.faqs,
  };
  const emptyCounters = { titleCounts: new Map(), seoTitleCounts: new Map(), seoDescCounts: new Map(), descCounts: new Map() };
  const projected = auditSingleProduct(merged, emptyCounters, [], siteUrl);
  return {
    score: projected.score,
    statusTier: projected.statusTier,
    remainingIssuesCount: projected.issues.length,
    issues: projected.issues,
  };
}

function trimWordBoundary(text, maxLen) {
  const clean = cleanText(text);
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen).trim();
  const lastSpace = slice.lastIndexOf(' ');
  const cut = (lastSpace > Math.floor(maxLen * 0.6) ? slice.slice(0, lastSpace) : slice).replace(/[،,\-–|:]+$/, '').trim();
  return cut.replace(/\s+(?:من|مع|في|على|إلى|و|by|with|in|at|for|from)$/i, '').trim();
}

function buildOpenSearchSeoSuggestion(product, auditItem, research) {
  const attrs = auditItem.attributes;
  const rawBrand = cleanText(attrs.brandDisplay);
  const brandOriginMeta = detectBrandAndOrigin(rawBrand, product.title, product.titleEn);
  const brand = isPlaceholderBrand(rawBrand) ? brandOriginMeta.detectedBrand : rawBrand;
  const cleanTitle = cleanText(product.title)
    .replace(/\s*\|\s*The\s*VitaHub\s*$/i, '')
    .replace(/\s*-\s*The\s*VitaHub\s*$/i, '')
    .replace(/\s*\|\s*Other\s*$/i, '');
  const cleanTitleEn = cleanText(product.titleEn || cleanTitle)
    .replace(/\s*\|\s*Other\s*$/i, '');

  // Storefront appends " | Brand" (if missing from seoTitle) + " | The VitaHub" (14 chars), keep total <= 62 core title
  const needsBrandSuffix = Boolean(brand && !isBrandPresentInText(cleanTitle, brand));
  const reservedBrandLen = needsBrandSuffix ? brand.length + 3 : 0;
  const maxSeoTitleLen = Math.max(32, Math.min(62, 70 - 14 - reservedBrandLen));

  let seoTitle = cleanText(product.seoTitle || cleanTitle);
  const googleArLead = research.googleWebSuggestions.find((k) => /[\u0600-\u06FF]/.test(k) && k.length <= 28);
  if (!product.seoTitle && googleArLead && !seoTitle.toLowerCase().includes(googleArLead.toLowerCase()) && seoTitle.length + googleArLead.length + 3 <= maxSeoTitleLen) {
    seoTitle = `${seoTitle} - ${googleArLead}`;
  }
  if (seoTitle.length > maxSeoTitleLen) {
    seoTitle = trimWordBoundary(seoTitle, maxSeoTitleLen);
  }

  let seoTitleEn = cleanText(product.seoTitleEn || cleanTitleEn);
  if (seoTitleEn.length > maxSeoTitleLen) seoTitleEn = trimWordBoundary(seoTitleEn, maxSeoTitleLen);

  const brandSuffixAr = brand && !isBrandPresentInText(cleanTitle, brand) ? ` من ${brand}` : '';
  const brandSuffixEn = brand && !isBrandPresentInText(cleanTitleEn, brand) ? ` by ${brand}` : '';
  const facts = parseJsonSafe(product.supplementFacts);
  const factRows = Array.isArray(facts) ? facts : facts?.rows;
  const firstFact = factRows?.find((fact) => {
    const amount = cleanText(fact?.amount_en || fact?.amount);
    return /^\d+(?:[.,]\d+)?\s*(?:mg|mcg|g|iu|ml)\b/i.test(amount);
  });
  const factTextCombined = (Array.isArray(factRows) ? factRows : [])
    .map((r) => `${r?.name_en || r?.name || ''} ${r?.amount_en || r?.amount || ''}`)
    .join(' ');
  const expectedCounts = attrs.packCounts.map((c) => c.match(/\d+/)?.[0]).filter(Boolean);
  let factsCompatible = Boolean(firstFact) && research?.factsVerified !== false;
  if (factsCompatible && firstFact) {
    const factCompat = validateLabelCandidateCompatibility({
      targetForm: attrs.form,
      targetBrandMeta: brandOriginMeta,
      targetTitle: `${cleanTitle} ${cleanTitleEn}`,
      expectedCounts,
      candidateTitle: cleanTitleEn,
      candidateText: `${factTextCombined} ${facts?.servingSize || ''} ${facts?.servingsPerContainer || ''}`,
      candidateServings: facts?.servingsPerContainer || null,
      candidateServingSize: facts?.servingSize || null,
      requireStrictMatch: false,
    });
    if (!factCompat.ok) {
      factsCompatible = false;
    }
  }
  const factAr = factsCompatible && firstFact
    ? cleanText(`${firstFact.name_ar || firstFact.name || ''} ${firstFact.amount_ar || firstFact.amount}`)
    : '';
  const factEn = factsCompatible && firstFact
    ? cleanText(`${firstFact.name_en || firstFact.name || ''} ${firstFact.amount_en || firstFact.amount}`)
    : '';

  let seoDesc = cleanText(
    factAr && factAr.length <= 36
      ? `${cleanTitle}${brandSuffixAr} في The VitaHub مصر. الحصة تحتوي على ${factAr}. اطّلع على الاستخدام والمحاذير.`
      : `تسوّق ${cleanTitle}${brandSuffixAr} من The VitaHub في مصر. راجع حجم العبوة ومعلومات المنتج.`
  );
  if (seoDesc.length > 158) {
    seoDesc = `${trimWordBoundary(seoDesc, 155)}.`;
  }

  let seoDescEn = cleanText(
    factEn && factEn.length <= 36
      ? `${cleanTitleEn}${brandSuffixEn} at The VitaHub Egypt. ${factEn} per serving. See directions and precautions.`
      : `Shop ${cleanTitleEn}${brandSuffixEn} at The VitaHub in Egypt. See the pack size, strength and product details.`
  );
  if (seoDescEn.length > 156) {
    seoDescEn = `${trimWordBoundary(seoDescEn, 153)}.`;
  }

  const normalizeKeywordList = (candidates, stripPattern, maxCount = 13) => {
    const out = [];
    const seenKeys = new Set();
    for (const k of candidates) {
      const clean = cleanText(String(k || '').replace(stripPattern, ' '));
      if (clean.length < 3 || clean.length > 60 || seenKeys.has(clean.toLowerCase())) continue;
      seenKeys.add(clean.toLowerCase());
      out.push(clean);
      if (out.length >= maxCount) break;
    }
    return out;
  };

  const existingKw = parseKeywordsList(product.seoKeywords);
  const uniqueAr = normalizeKeywordList([
    research.primaryKeyword,
    cleanTitle,
    factAr,
    ...research.googleWebSuggestions,
    ...research.secondaryKeywords,
    ...research.longTailKeywords,
    ...research.relatedQuestions,
    ...existingKw,
  ].filter(Boolean), /[،,؟?]/g);

  const brandFirstWord = brand ? brand.toLowerCase().split(' ')[0] : '';
  const hasBrandPrefixEn = brandFirstWord && cleanTitleEn.toLowerCase().startsWith(brandFirstWord);
  const uniqueEn = normalizeKeywordList([
    cleanTitleEn,
    brand && !hasBrandPrefixEn ? `${brand} ${cleanTitleEn}` : '',
    factEn,
    ...research.googleShoppingSuggestions,
    ...research.otherOpenSuggestions,
    ...research.googleWebSuggestions.filter((k) => !/[\u0600-\u06FF]/.test(k)),
    ...research.longTailKeywords.filter((k) => !/[\u0600-\u06FF]/.test(k)),
    ...parseKeywordsList(product.seoKeywordsEn),
    `buy ${cleanTitleEn} Egypt`,
  ].filter(Boolean), /[,،]/g);

  const existingDesc = cleanText(product.desc);
  const hasIssueMismatch = Array.isArray(auditItem.issues) && auditItem.issues.some((iss) =>
    iss.code?.startsWith('mismatch_') || iss.code === 'boilerplate_content' || iss.code === 'weak_content'
  );
  const isWeakDesc =
    !existingDesc ||
    existingDesc.length < 260 ||
    existingDesc.includes('خيار عملي لمقارنة المنتج') ||
    hasIssueMismatch;
  const ingredientsSummary = cleanText(product.ingredients);
  const usageSummary = cleanText(product.usage);

  const originLabel = brandOriginMeta.isEgyptianBrand
    ? 'منتج مصري أصلي'
    : brandOriginMeta.countryAr
      ? `مكمل غذائي أصلي مستورد (${brandOriginMeta.countryAr})`
      : 'مكمل غذائي أصلي';

  const fallbackRichDesc = [
    `${cleanTitle}${brandSuffixAr} — ${originLabel} في قسم ${product.category?.name || 'المكملات الغذائية'} مطابق للمواصفات الرسمية المدونة على العبوة.`,
    '',
    'أبرز مواصفات وتركيبة العبوة:',
    `- التركيز والحجم الموثق: ${attrs.strengths.length ? attrs.strengths.join(' / ') : 'بحسب ملصق العبوة الرسمي'}${attrs.packCounts.length ? ` — ${attrs.packCounts[0]}` : ''}.`,
    ingredientsSummary ? `- المكونات الفعالة: ${ingredientsSummary}` : null,
    usageSummary ? `- طريقة الاستخدام الموصى بها: ${usageSummary}` : '- طريقة الاستخدام: يُرجى اتباع الجرعة المدونة على ملصق العبوة الأصلي واستشارة المختص عند الحاجة.',
    '',
    'الجودة والتخزين:',
    `يتوفر ${cleanTitle} بأصالة مضمونة 100% وتخزين آمن وفق شروط الحفظ القياسية مع توصيل سريع لجميع محافظات مصر عبر The VitaHub.`,
  ]
    .filter((line) => line !== null)
    .join('\n');

  const suggestedDesc = isWeakDesc ? fallbackRichDesc : String(product.desc || existingDesc).trim();
  const altBase = `عبوة ${cleanTitle}${brandSuffixAr}`;

  return {
    seoTitle,
    seoTitleEn,
    seoDesc,
    seoDescEn,
    seoKeywords: uniqueAr.join('، '),
    seoKeywordsEn: uniqueEn.join(', '),
    desc: suggestedDesc,
    imageAlt: cleanText(product.imageAlt).length >= 18 && !/,/.test(product.imageAlt) ? product.imageAlt : altBase,
    needsDescUpdate: isWeakDesc,
  };
}

async function generateSeoSuggestionForProduct(product, auditItem, settings, options = {}) {
  const attrs = auditItem.attributes;
  const brand = attrs.brandDisplay;
  const cleanTitle = cleanText(product.title);
  const queries = buildProductSearchQueries(product, attrs);
  const gl = cleanText(settings?.seo_search_country) || 'eg';

  const enableGoogleWeb = settings?.seo_enable_google_web !== false;
  const enableGoogleShop = settings?.seo_enable_google_shop !== false;
  const enableDdg = settings?.seo_enable_ddg !== false;
  const enableYahoo = settings?.seo_enable_yahoo !== false;
  const enableWikiNews = settings?.seo_enable_wiki_news !== false;

  const exactProductQuery = normalizeSupplementTypos(cleanText(product.titleEn || product.title)).slice(0, 100);
  const [
    gExactProduct,
    gArMain,
    gArContext,
    gArPrice,
    gArBenefits,
    gArUsage,
    gEnBrand,
    gEnContext,
    gEnStrength,
    gShopping,
    ddgList,
    yahooList,
    newsRssRaw,
    wikiArRaw,
    wikiEnRaw,
    customRefs,
  ] = await Promise.all([
    enableGoogleWeb ? fetchGoogleAutocomplete(exactProductQuery, { hl: /[\u0600-\u06FF]/.test(exactProductQuery) ? 'ar' : 'en', gl }) : Promise.resolve([]),
    enableGoogleWeb ? fetchGoogleAutocomplete(queries.arBroadQuery, { hl: 'ar', gl }) : Promise.resolve([]),
    enableGoogleWeb && queries.arAutocompleteQuery !== queries.arBroadQuery
      ? fetchGoogleAutocomplete(queries.arAutocompleteQuery, { hl: 'ar', gl })
      : Promise.resolve([]),
    enableGoogleWeb ? fetchGoogleAutocomplete(queries.arPriceQuery, { hl: 'ar', gl }) : Promise.resolve([]),
    enableGoogleWeb ? fetchGoogleAutocomplete(queries.arBenefitsQuery, { hl: 'ar', gl }) : Promise.resolve([]),
    enableGoogleWeb ? fetchGoogleAutocomplete(queries.arUsageQuery, { hl: 'ar', gl }) : Promise.resolve([]),
    enableGoogleWeb ? fetchGoogleAutocomplete(queries.enBrandPlusCore, { hl: 'en', gl }) : Promise.resolve([]),
    enableGoogleWeb && queries.enAutocompleteQuery !== queries.enBrandPlusCore
      ? fetchGoogleAutocomplete(queries.enAutocompleteQuery, { hl: 'en', gl })
      : Promise.resolve([]),
    enableGoogleWeb && queries.enStrengthQuery !== queries.enIngredient
      ? fetchGoogleAutocomplete(queries.enStrengthQuery, { hl: 'en', gl })
      : Promise.resolve([]),
    enableGoogleShop ? fetchGoogleAutocomplete(queries.enAutocompleteQuery || queries.enStrengthQuery || queries.enBrandPlusCore, { hl: 'en', gl, ds: 'sh' }) : Promise.resolve([]),
    enableDdg ? fetchDuckDuckGoSuggest(queries.enAutocompleteQuery || queries.enStrengthQuery || queries.enBrandPlusCore) : Promise.resolve([]),
    enableYahoo ? fetchYahooSuggest(queries.enAutocompleteQuery || queries.enBrandPlusCore) : Promise.resolve([]),
    enableWikiNews ? fetchGoogleNewsRss(queries.arNewsQuery || queries.arTopic, { hl: 'ar', gl: gl.toUpperCase() }) : Promise.resolve([]),
    enableWikiNews ? fetchWikipediaOpenSearch(queries.arTopic, 'ar') : Promise.resolve([]),
    enableWikiNews ? fetchWikipediaOpenSearch(queries.enWikiQuery || queries.enIngredient, 'en') : Promise.resolve([]),
    options?.customUrlsText ? fetchCustomReferenceUrls(options.customUrlsText) : Promise.resolve([]),
  ]);

  const newsRss = filterRelevantWebReferences(newsRssRaw, product, attrs);
  const wikiAr = filterRelevantWebReferences(wikiArRaw, product, attrs);
  const wikiEn = filterRelevantWebReferences(wikiEnRaw, product, attrs);

  const googleWebSuggestions = filterRelevantSearchSuggestions(
    [...gExactProduct, ...gArMain, ...gArContext, ...gEnBrand, ...gEnContext, ...gEnStrength, ...gArPrice],
    product,
    attrs,
    queries.anchorTokens
  ).slice(0, 12);

  const googleShoppingSuggestions = filterRelevantSearchSuggestions(gShopping, product, attrs, queries.anchorTokens).slice(0, 8);
  const ddgFiltered = filterRelevantSearchSuggestions(ddgList, product, attrs, queries.anchorTokens);
  const yahooFiltered = filterRelevantSearchSuggestions(yahooList, product, attrs, queries.anchorTokens);
  const otherOpenSuggestions = Array.from(new Set([...ddgFiltered, ...yahooFiltered])).slice(0, 8);
  const filteredPriceQueries = filterRelevantSearchSuggestions(gArPrice, product, attrs, queries.anchorTokens);

  const questionSuggestions = filterRelevantSearchSuggestions([...gArBenefits, ...gArUsage], product, attrs, queries.anchorTokens)
    .slice(0, 6);

  const sourcesUsed = [];
  if (googleWebSuggestions.length || questionSuggestions.length) sourcesUsed.push('Google Search Suggest');
  if (googleShoppingSuggestions.length) sourcesUsed.push('Google Shopping Suggest');
  if (ddgFiltered.length) sourcesUsed.push('DuckDuckGo Suggest');
  if (yahooFiltered.length) sourcesUsed.push('Yahoo Search Suggest');
  if (newsRss.length) sourcesUsed.push('Google News RSS');
  if (wikiAr.length || wikiEn.length) sourcesUsed.push('Wikipedia OpenSearch');
  if (customRefs.length) sourcesUsed.push('Custom Reference URLs');
  if (auditItem.similarProducts?.length) sourcesUsed.push('Catalog Database (Fuse.js)');

  const primaryKeyword = cleanText(`${brand ? `${brand} ` : ''}${queries.arTopic}`).slice(0, 55);
  const secondaryKeywords = Array.from(new Set([
    attrs.strengths.length ? `${queries.arTopic} ${attrs.strengths[0]}`.trim() : '',
    product.category?.name || '',
    brand ? `مكملات ${brand}` : '',
    ...googleWebSuggestions.slice(0, 4),
  ].map(cleanText).filter(Boolean))).slice(0, 6);

  const longTailKeywords = Array.from(new Set([
    ...filteredPriceQueries.slice(0, 2),
    `سعر ${primaryKeyword} في مصر`,
    `شراء ${primaryKeyword} أصلي`,
    googleShoppingSuggestions[0] ? `${googleShoppingSuggestions[0]} egypt` : `buy ${queries.enBrandPlusCore} egypt`,
  ].map(cleanText).filter(Boolean))).slice(0, 6);

  const parsedFaqs = parseJsonSafe(product.faqs);
  const productQuestions = Array.isArray(parsedFaqs)
    ? parsedFaqs.map((f) => f.question_ar || f.question).filter(Boolean).slice(0, 4)
    : [];

  const openWebReferences = [...customRefs, ...wikiAr, ...wikiEn, ...newsRss].slice(0, 6);
  const realAutocompleteKeywords = Array.from(
    new Set([...googleWebSuggestions, ...googleShoppingSuggestions, ...otherOpenSuggestions])
  ).slice(0, 14);

  const research = {
    factsVerified: options?.factsVerified,
    primaryKeyword,
    secondaryKeywords,
    longTailKeywords,
    searchIntent: 'شرائية / تجارية (Transactional & Commercial Investigation)',
    googleWebSuggestions,
    googleShoppingSuggestions,
    otherOpenSuggestions,
    realAutocompleteKeywords,
    competingCatalogPages: (auditItem.similarProducts || []).map((s) => ({
      id: s.id,
      title: s.title,
      url: s.url,
      relationType: s.relationType,
      differences: s.differences,
    })),
    openWebReferences,
    serpCompetitors: [],
    relatedQuestions: Array.from(new Set([...questionSuggestions, ...productQuestions])).slice(0, 6),
    searchSourcesUsed: sourcesUsed,
    dataSourceNote: sourcesUsed.length
      ? 'اقتراحات البحث المعروضة واردة من المصادر المدونة. الكلمات الرئيسية وطويلة الذيل توصيات SEO مبنية على بيانات المنتج.'
      : 'لم تُرجع مصادر البحث نتائج مطابقة. توصيات SEO مبنية على بيانات المنتج.',
  };

  const internalLinks = buildInternalLinksSuggestions(product, auditItem.similarProducts, options?.blogs);
  const suggestion = buildOpenSearchSeoSuggestion(product, auditItem, research);
  const projectedAudit = computeProjectedAudit(product, suggestion, options?.siteUrl);

  return {
    productId: product.id,
    searchMode: 'google_open_search',
    sourcesUsed,
    suggestion,
    suggestionHash: computeContentHash(suggestion),
    internalLinks,
    research,
    projectedAudit,
  };
}

function validateApprovedSeoFields(payload) {
  const errors = [];
  const data = {};

  if (payload.seoTitle !== undefined) {
    const val = cleanText(payload.seoTitle);
    if (val.length > 120) errors.push('Meta Title العربي يتجاوز 120 حرفاً');
    else data.seoTitle = val || null;
  }
  if (payload.seoTitleEn !== undefined) {
    const val = cleanText(payload.seoTitleEn);
    if (val.length > 120) errors.push('Meta Title الإنجليزي يتجاوز 120 حرفاً');
    else data.seoTitleEn = val || null;
  }
  if (payload.seoDesc !== undefined) {
    const val = cleanText(payload.seoDesc);
    if (val && val.length > 320) errors.push('Meta Description العربي طويل جداً (الحد الأقصى 320)');
    else data.seoDesc = val || null;
  }
  if (payload.seoDescEn !== undefined) {
    const val = cleanText(payload.seoDescEn);
    if (val && val.length > 320) errors.push('Meta Description الإنجليزي طويل جداً (الحد الأقصى 320)');
    else data.seoDescEn = val || null;
  }
  if (payload.seoKeywords !== undefined) {
    const list = parseKeywordsList(payload.seoKeywords);
    if (list.length > 20) errors.push('عدد الكلمات المفتاحية العربية كبير جداً (الحد الأقصى 20)');
    else data.seoKeywords = list.join('، ') || null;
  }
  if (payload.seoKeywordsEn !== undefined) {
    const list = parseKeywordsList(payload.seoKeywordsEn);
    if (list.length > 20) errors.push('عدد الكلمات المفتاحية الإنجليزية كبير جداً (الحد الأقصى 20)');
    else data.seoKeywordsEn = list.join(', ') || null;
  }
  if (payload.desc !== undefined) {
    const val = String(payload.desc || '').trim();
    if (val.length > 15000) errors.push('وصف المنتج يتجاوز الحد المسموح');
    else if (val) data.desc = val;
  }
  if (payload.descEn !== undefined) {
    const val = String(payload.descEn || '').trim();
    if (val.length > 15000) errors.push('الوصف الإنجليزي يتجاوز الحد المسموح');
    else data.descEn = val || null;
  }
  if (payload.imageAlt !== undefined) {
    const val = cleanText(payload.imageAlt);
    if (val.length > 200) errors.push('نص ALT يتجاوز 200 حرف');
    else data.imageAlt = val || null;
  }

  // Optional enriched fields when user approves full data/mismatch repair in Optimizer
  const optionalTextFields = [
    ['features', 'features', 6000],
    ['featuresEn', 'featuresEn', 6000],
    ['usage', 'usage', 4000],
    ['usageEn', 'usageEn', 4000],
    ['ingredients', 'ingredients', 6000],
    ['ingredientsEn', 'ingredientsEn', 6000],
    ['warnings', 'warnings', 4000],
    ['warningsEn', 'warningsEn', 4000],
  ];
  for (const [srcKey, destKey, maxLen] of optionalTextFields) {
    if (payload[srcKey] !== undefined) {
      const val = String(payload[srcKey] || '').trim();
      if (val.length > maxLen) errors.push(`الحقل ${srcKey} يتجاوز الحد المسموح (${maxLen})`);
      else if (val) data[destKey] = val;
    }
  }

  for (const jsonKey of ['dosageCalculator', 'faqs']) {
    if (payload[jsonKey] !== undefined && payload[jsonKey] !== null && payload[jsonKey] !== '') {
      try {
        const serialized = typeof payload[jsonKey] === 'string'
          ? (JSON.parse(payload[jsonKey]), payload[jsonKey])
          : JSON.stringify(payload[jsonKey]);
        if (serialized.length <= 25000) data[jsonKey] = serialized;
      } catch {
        errors.push(`صيغة JSON غير صالحة في الحقل ${jsonKey}`);
      }
    }
  }

  return { valid: errors.length === 0, errors, data };
}

async function applyApprovedSeoChanges(prisma, approvals, operator, ipAddress) {
  const batchId = crypto.randomUUID();
  const applied = [];
  const skipped = [];
  const failed = [];

  for (const item of approvals) {
    const productId = cleanText(item?.productId);
    if (!productId) {
      failed.push({ productId: '', error: 'معرّف المنتج مفقود' });
      continue;
    }

    const { valid, errors, data } = validateApprovedSeoFields(item);
    if (!valid || Object.keys(data).length === 0) {
      failed.push({ productId, error: errors.join('؛ ') || 'لا توجد حقول صالحة للتحديث' });
      continue;
    }

    try {
      const result = await prisma.$transaction(async (tx) => {
        const current = await tx.product.findUnique({ where: { id: productId } });
        if (!current) throw new Error('المنتج غير موجود');

        const snapshotBefore = {};
        const appliedAfter = {};
        const changedFields = [];

        for (const [key, nextVal] of Object.entries(data)) {
          const prevVal = current[key] ?? null;
          const normalizedPrev = prevVal === '' ? null : prevVal;
          const normalizedNext = nextVal === '' ? null : nextVal;
          if (normalizedPrev !== normalizedNext) {
            snapshotBefore[key] = prevVal;
            appliedAfter[key] = nextVal;
            changedFields.push(key);
          }
        }

        if (changedFields.length === 0) {
          return { status: 'skipped', reason: 'لم تتغير البيانات عن المحفوظة حالياً (تم منع الحفظ المكرر)' };
        }

        const updated = await tx.product.update({
          where: { id: productId },
          data: appliedAfter,
        });

        const log = await tx.auditLog.create({
          data: {
            userId: operator?.id || null,
            action: AUDITOR_LOG_ACTION,
            resource: productId,
            ipAddress: ipAddress || null,
            details: JSON.stringify({
              batchId,
              productTitle: current.title,
              operatorEmail: operator?.email || 'admin',
              changedFields,
              snapshotBefore,
              appliedAfter,
              reverted: false,
            }),
          },
        });

        return { status: 'applied', logId: log.id, changedFields, product: updated };
      });

      if (result.status === 'skipped') skipped.push({ productId, reason: result.reason });
      else applied.push({ productId, logId: result.logId, changedFields: result.changedFields });
    } catch (err) {
      failed.push({ productId, error: err.message });
    }
  }

  return { batchId, applied, skipped, failed };
}

async function getSeoModificationHistory(prisma, limit = 50) {
  const logs = await prisma.auditLog.findMany({
    where: { action: { in: [AUDITOR_LOG_ACTION, ROLLBACK_LOG_ACTION] } },
    take: limit,
    orderBy: { createdAt: 'desc' },
  });

  return logs.map((l) => {
    const details = parseJsonSafe(l.details) || {};
    return {
      id: l.id,
      action: l.action,
      productId: l.resource,
      productTitle: details.productTitle || l.resource,
      operatorEmail: details.operatorEmail || 'admin',
      batchId: details.batchId || null,
      changedFields: details.changedFields || [],
      snapshotBefore: details.snapshotBefore || {},
      appliedAfter: details.appliedAfter || {},
      reverted: Boolean(details.reverted),
      revertedAt: details.revertedAt || null,
      createdAt: l.createdAt,
    };
  });
}

async function rollbackSeoModification(prisma, logId, operator, ipAddress) {
  return await prisma.$transaction(async (tx) => {
    const entry = await tx.auditLog.findUnique({ where: { id: logId } });
    if (!entry || entry.action !== AUDITOR_LOG_ACTION) {
      throw new Error('سجل التعديل غير موجود');
    }
    const details = parseJsonSafe(entry.details) || {};
    if (details.reverted) {
      throw new Error('تم استرجاع هذا التعديل مسبقاً');
    }
    const snapshotBefore = details.snapshotBefore;
    if (!snapshotBefore || typeof snapshotBefore !== 'object' || Object.keys(snapshotBefore).length === 0) {
      throw new Error('لا توجد نسخة سابقة صالحة للاسترجاع');
    }

    const current = await tx.product.findUnique({ where: { id: entry.resource } });
    if (!current) {
      throw new Error('المنتج غير موجود حالياً في قاعدة البيانات');
    }

    const restored = await tx.product.update({
      where: { id: entry.resource },
      data: snapshotBefore,
    });

    const revertedAt = new Date().toISOString();
    await tx.auditLog.update({
      where: { id: logId },
      data: {
        details: JSON.stringify({ ...details, reverted: true, revertedAt }),
      },
    });

    await tx.auditLog.create({
      data: {
        userId: operator?.id || null,
        action: ROLLBACK_LOG_ACTION,
        resource: entry.resource,
        ipAddress: ipAddress || null,
        details: JSON.stringify({
          revertedLogId: logId,
          productTitle: current.title,
          operatorEmail: operator?.email || 'admin',
          restoredFields: Object.keys(snapshotBefore),
          restoredAt: revertedAt,
        }),
      },
    });

    return { productId: entry.resource, restored, restoredFields: Object.keys(snapshotBefore) };
  });
}

module.exports = {
  SEO_SETTING_KEYS,
  SENSITIVE_SEO_SETTING_KEYS,
  extractSupplementAttributes,
  buildProductSearchQueries,
  filterRelevantSearchSuggestions,
  filterRelevantWebReferences,
  buildSimilarProductsMap,
  auditSingleProduct,
  runCatalogSeoAudit,
  computeProjectedAudit,
  resolveSeoSettings,
  getMaskedSeoSettings,
  generateSeoSuggestionForProduct,
  validateApprovedSeoFields,
  applyApprovedSeoChanges,
  getSeoModificationHistory,
  rollbackSeoModification,
};
