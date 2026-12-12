'use strict';

function cleanText(val) {
  return String(val || '').replace(/\s+/g, ' ').trim();
}

function normalizeMatchText(val) {
  return cleanText(val)
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Known manufacturer origin registry covering Egyptian/Arab local producers
 * and verified global supplement origins so local brands are never mislabeled as US imports.
 */
const BRAND_ORIGIN_ENTRIES = [
  // Egypt & regional manufacturers
  { patterns: ['infinity', 'infinity pharma', 'انفينيتي', 'إنفينيتي', 'انفنيتي'], brandDisplay: 'Infinity Pharma', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['limitless', 'limitless naturals', 'ليمتلس', 'ليميتلس'], brandDisplay: 'Limitless', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['eva pharma', 'eva', 'ايفا فارما', 'إيفا فارما'], brandDisplay: 'Eva Pharma', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['sanso', 'سانسو'], brandDisplay: 'Sanso', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['pharaonia', 'فارونيا', 'فرعونية'], brandDisplay: 'Pharaonia', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['marcyrl', 'مارسيريل'], brandDisplay: 'Marcyrl', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['sedico', 'سيديكو'], brandDisplay: 'Sedico', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['amoun', 'آمون', 'امون'], brandDisplay: 'Amoun', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['eipico', 'ايبيكو'], brandDisplay: 'EIPICO', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['biolux', 'بيولوكس'], brandDisplay: 'BioLux', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['shaan', 'شان'], brandDisplay: 'Shaan', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['starville', 'ستارفيل'], brandDisplay: 'Starville', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['bobai', 'بوباي'], brandDisplay: 'Bobai', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['clary', 'كلاري'], brandDisplay: 'Clary', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['penduline', 'بندولين'], brandDisplay: 'Penduline', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['kolagra', 'كولاجرا'], brandDisplay: 'Kolagra', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['cleo', 'كليو'], brandDisplay: 'Cleo', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  { patterns: ['alejon', 'اليجون', 'أليجون'], brandDisplay: 'Alejon', countryCode: 'EG', countryAr: 'جمهورية مصر العربية', countryEn: 'Egypt', isImported: false },
  // UK
  { patterns: ['vitabiotics', 'فيتابيوتكس'], brandDisplay: 'Vitabiotics', countryCode: 'GB', countryAr: 'المملكة المتحدة', countryEn: 'United Kingdom', isImported: true },
  { patterns: ['holland & barrett', 'holland and barrett', 'هولاند اند باريت'], brandDisplay: 'Holland & Barrett', countryCode: 'GB', countryAr: 'المملكة المتحدة', countryEn: 'United Kingdom', isImported: true },
  { patterns: ['natures aid', 'seven seas'], brandDisplay: 'Natures Aid / UK', countryCode: 'GB', countryAr: 'المملكة المتحدة', countryEn: 'United Kingdom', isImported: true },
  // Germany & France
  { patterns: ['doppelherz', 'دوبلهيرز', 'دوبي هيرز'], brandDisplay: 'Doppelherz', countryCode: 'DE', countryAr: 'ألمانيا', countryEn: 'Germany', isImported: true },
  { patterns: ['orthomol', 'اورثومول'], brandDisplay: 'Orthomol', countryCode: 'DE', countryAr: 'ألمانيا', countryEn: 'Germany', isImported: true },
  { patterns: ['arkopharma', 'اركوفارما'], brandDisplay: 'Arkopharma', countryCode: 'FR', countryAr: 'فرنسا', countryEn: 'France', isImported: true },
  // Canada
  { patterns: ['webber naturals', 'ويبر ناتشورالز'], brandDisplay: 'Webber Naturals', countryCode: 'CA', countryAr: 'كندا', countryEn: 'Canada', isImported: true },
  { patterns: ['jamieson', 'جاميسون'], brandDisplay: 'Jamieson', countryCode: 'CA', countryAr: 'كندا', countryEn: 'Canada', isImported: true },
  { patterns: ['natural factors', 'ناتشورال فاكتورز'], brandDisplay: 'Natural Factors', countryCode: 'CA', countryAr: 'كندا', countryEn: 'Canada', isImported: true },
  // USA
  { patterns: ['now foods', 'now', 'ناو فودز', 'ناو'], brandDisplay: 'NOW Foods', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['solgar', 'سولجار', 'سولغار'], brandDisplay: 'Solgar', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['solaray', 'سولاراي'], brandDisplay: 'Solaray', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['swanson', 'سوانسون'], brandDisplay: 'Swanson', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['natures way', 'nature way', 'نيتشرز واي'], brandDisplay: "Nature's Way", countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['natures bounty', 'نيتشرز باونتي'], brandDisplay: "Nature's Bounty", countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['nature made', 'نيتشر ميد'], brandDisplay: 'Nature Made', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['doctors best', 'دكتورز بيست'], brandDisplay: "Doctor's Best", countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['nordic naturals', 'نورديك ناتشورالز'], brandDisplay: 'Nordic Naturals', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['california gold nutrition', 'كاليفورنيا جولد'], brandDisplay: 'California Gold Nutrition', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['carlson', 'كارلسون'], brandDisplay: 'Carlson', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['life extension', 'لايف اكستنشن'], brandDisplay: 'Life Extension', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['jarrow formulas', 'جارو'], brandDisplay: 'Jarrow Formulas', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['garden of life', 'جاردن اوف لايف'], brandDisplay: 'Garden of Life', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['21st century', '21 سينشري'], brandDisplay: '21st Century', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['thorne', 'ثورن'], brandDisplay: 'Thorne', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
  { patterns: ['nutricost', 'نيوتريكوست'], brandDisplay: 'Nutricost', countryCode: 'US', countryAr: 'الولايات المتحدة الأمريكية', countryEn: 'United States', isImported: true },
];

const COMPETING_BRAND_SIGNATURES = BRAND_ORIGIN_ENTRIES.flatMap((entry) =>
  entry.patterns.filter((p) => p.length >= 3).map((p) => ({ pattern: p, group: entry.brandDisplay.toLowerCase() }))
);

function detectBrandAndOrigin(brandName, title = '', titleEn = '') {
  const brandNorm = normalizeMatchText(brandName);
  const titleNorm = normalizeMatchText(`${title} ${titleEn}`);

  const matchEntry = (targetText) => {
    if (!targetText) return null;
    for (const entry of BRAND_ORIGIN_ENTRIES) {
      for (const pat of entry.patterns) {
        const escaped = pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'i').test(targetText)) {
          return entry;
        }
      }
    }
    return null;
  };

  const matched = matchEntry(brandNorm) || matchEntry(titleNorm);
  if (matched) {
    return {
      detectedBrand: cleanText(brandName) || matched.brandDisplay,
      brandGroup: matched.brandDisplay.toLowerCase(),
      countryCode: matched.countryCode,
      countryAr: matched.countryAr,
      countryEn: matched.countryEn,
      isImported: matched.isImported,
      isEgyptianBrand: matched.countryCode === 'EG',
    };
  }

  return {
    detectedBrand: cleanText(brandName),
    brandGroup: brandNorm,
    countryCode: null,
    countryAr: '',
    countryEn: '',
    isImported: null,
    isEgyptianBrand: false,
  };
}

function isBrandPresentInText(text, brandName = '') {
  const normText = normalizeMatchText(text);
  const normBrand = normalizeMatchText(brandName);
  if (!normText || !normBrand) return false;
  if (normText.includes(normBrand)) return true;

  for (const entry of BRAND_ORIGIN_ENTRIES) {
    const matchesEntry = entry.patterns.some((p) => {
      const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\s)${esc}(?:\\s|$)`, 'i').test(normBrand);
    }) || entry.brandDisplay.toLowerCase() === normBrand;
    if (!matchesEntry) continue;
    if (entry.patterns.some((p) => {
      const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|\\s)${esc}(?:\\s|$)`, 'i').test(normText);
    })) {
      return true;
    }
  }
  return false;
}

function isNutritionOrSupplementText(text, pageTitle = '') {
  const combined = cleanText(`${pageTitle} ${text}`).toLowerCase();
  if (!combined || combined.length < 40) return false;

  const nonSupplementNoise = /\b(band|musical|album|singer|song|discography|electro-industrial|synthpop|film|movie|television|video game|footballer|soccer|municipality|province|branch of statistics|biostatistics|biometry)\b|(?:فرقة موسيقية|ألبوم غنائي|مغني|فيلم|مسلسل|كرة قدم|بلدية|الإحصاء الحيوي|فرع من الإحصاء)/i;
  if (nonSupplementNoise.test(combined)) return false;

  const nutritionSignals = /\b(vitamin|mineral|dietary supplement|nutrient|amino acid|fatty acid|protein|herb|botanical extract|capsule|tablet|coenzyme|probiotic|digestive enzyme|deficiency|antioxidant|cholecalciferol|biotin|collagen|omega|zinc|magnesium|iron|calcium)\b|(?:فيتامين|مكمل غذائي|عنصر غذائي|أحماض أمينية|معدن|عشبة|مستخلص عشبي|كبسول|إنزيم|مضاد أكسدة|تغذية|بيوتين|معادن)/i;
  return nutritionSignals.test(combined);
}

const VARIANT_QUALIFIER_GROUPS = [
  {
    group: 'carnitine',
    variants: [
      { key: 'acetyl', pattern: /\b(?:acetyl[\s-]*l[\s-]*carnitine|acetylcarnitine|alcar)\b|أسيتيل/i, labelAr: 'أسيتيل إل-كارنيتين (ALCAR)' },
      { key: 'tartrate', pattern: /\b(?:l[\s-]*carnitine[\s-]*tartrate|tartrate)\b|طرطرات/i, labelAr: 'طرطرات إل-كارنيتين (Tartrate)' },
      { key: 'fumarate', pattern: /\bfumarate\b|فومارات/i, labelAr: 'فومارات إل-كارنيتين' },
    ],
  },
  {
    group: 'magnesium',
    variants: [
      { key: 'glycinate', pattern: /\b(?:bis)?glycinate\b|جلايسينات|بيسجلايسينات/i, labelAr: 'جلايسينات (Glycinate)' },
      { key: 'citrate', pattern: /\bcitrate\b|سترات/i, labelAr: 'سترات (Citrate)' },
      { key: 'oxide', pattern: /\boxide\b|أكسيد/i, labelAr: 'أكسيد (Oxide)' },
      { key: 'threonate', pattern: /\b(?:l[\s-]*)?threonate\b|ثريونات/i, labelAr: 'ثريونات (Threonate)' },
      { key: 'malate', pattern: /\bmalate\b|مالات/i, labelAr: 'مالات (Malate)' },
      { key: 'taurate', pattern: /\btaurate\b|تورات/i, labelAr: 'تورات (Taurate)' },
    ],
  },
  {
    group: 'coq10',
    variants: [
      { key: 'ubiquinol', pattern: /\bubiquinol\b|يوبيكوينول/i, labelAr: 'يوبيكوينول (Ubiquinol)' },
      { key: 'ubiquinone', pattern: /\bubiquinone\b|يوبيكوينون/i, labelAr: 'يوبيكوينون (Ubiquinone)' },
    ],
  },
  {
    group: 'b12',
    variants: [
      { key: 'methylcobalamin', pattern: /\bmethylcobalamin\b|ميثيل\s*كوبالامين/i, labelAr: 'ميثيل كوبالامين' },
      { key: 'cyanocobalamin', pattern: /\bcyanocobalamin\b|سيانوكوبالامين/i, labelAr: 'سيانوكوبالامين' },
    ],
  },
  {
    group: 'mineral_chelate',
    variants: [
      { key: 'picolinate', pattern: /\bpicolinate\b|بيكولينات/i, labelAr: 'بيكولينات (Picolinate)' },
      { key: 'gluconate', pattern: /\bgluconate\b|غلوكونات/i, labelAr: 'غلوكونات (Gluconate)' },
    ],
  },
  {
    group: 'folate',
    variants: [
      { key: 'folinic', pattern: /\bfolinic\s*acid\b|\bcalcium\s*folinate\b|حمض\s*الفولينيك/i, labelAr: 'حمض الفولينيك (Folinic Acid)' },
      { key: 'methylfolate', pattern: /\bmethylfolate\b|\bl[\s-]*5[\s-]*mthf\b|ميثيل\s*فولات/i, labelAr: 'ميثيل فولات (Methylfolate)' },
      { key: 'folic', pattern: /\bfolic\s*acid\b|حمض\s*الفوليك/i, labelAr: 'حمض الفوليك (Folic Acid)' },
    ],
  },
  {
    group: 'vitamin_d',
    variants: [
      { key: 'd3', pattern: /\b(?:vitamin\s*)?d[\s-]*3\b|\bcholecalciferol\b|فيتامين\s*د\s*3|كوليكالسيفيرول/i, labelAr: 'فيتامين د3 (Cholecalciferol)' },
      { key: 'd2', pattern: /\b(?:vitamin\s*)?d[\s-]*2\b|\bergocalciferol\b|فيتامين\s*د\s*2|إرغوكالسيفيرول/i, labelAr: 'فيتامين د2 (Ergocalciferol)' },
    ],
  },
];

function checkVariantCompatibility(targetText, candidateText) {
  const tStr = cleanText(targetText);
  const cStr = cleanText(candidateText);
  if (!tStr || !cStr) return { ok: true, reason: null, details: null };

  for (const grp of VARIANT_QUALIFIER_GROUPS) {
    const targetMatches = grp.variants.filter((v) => v.pattern.test(tStr));
    if (targetMatches.length === 0) continue;
    const candMatches = grp.variants.filter((v) => v.pattern.test(cStr));
    const targetKeys = targetMatches.map((v) => v.key);
    const conflicting = candMatches.filter((v) => !targetKeys.includes(v.key));
    if (conflicting.length > 0) {
      return {
        ok: false,
        reason: `variant_conflict:${grp.group}:${targetKeys.join(',')}_vs_${conflicting.map((v) => v.key).join(',')}`,
        expectedLabel: targetMatches.map((v) => v.labelAr).join(' / '),
        foundLabel: conflicting.map((v) => v.labelAr).join(' / '),
      };
    }
    if (candMatches.length === 0) {
      return {
        ok: false,
        reason: `variant_missing:${grp.group}:${targetKeys.join(',')}`,
        expectedLabel: targetMatches.map((v) => v.labelAr).join(' / '),
        foundLabel: '',
      };
    }
  }
  return { ok: true, reason: null, details: null };
}

function isExcipientFillerStatement(text) {
  const clean = cleanText(text);
  if (!clean) return false;
  const hasMechanism = /(mitochondria|blood[\s-]*brain|neurotransmitter|cellular energy|calcium absorption|immune system|الميتوكوندريا|الحاجز الدموي الدماغي|الناقل العصبي|امتصاص الكالسيوم|جهاز المناعة)/i.test(clean);
  if (hasMechanism) return false;
  return /(?:capsule\s+(?:shell\s+)?consists\s+of|other\s+ingredients\s*:|hydroxypropyl\s*methyl\s*cellulose|\bhpmc\b|hypromellose|vegetable\s+cellulose|microcrystalline\s+cellulose|magnesium\s+stearate|silicon\s+dioxide|تتكون\s+الكبسولة\s+من|هيدروكسي\s*بروبيل\s*ميثيل\s*السليلوز|ستيرات\s*المغنيسيوم|ثاني\s*أكسيد\s*السيليكون)/i.test(clean);
}

const VITEX_PATTERN = /\b(?:vitex|chaste[\s-]*(?:berry|tree)|agnus[\s-]*castus)\b|فيتكس|شجرة\s+العفة|كف\s+مريم/i;

function isVitexProduct(text) {
  return VITEX_PATTERN.test(text);
}

function inferSupplementDomainCategory(title = '', titleEn = '', ingredients = '') {
  const combined = cleanText(`${title} ${titleEn} ${ingredients}`).toLowerCase();
  if (isVitexProduct(combined)) {
    return { domain: 'womens_health', labelAr: 'صحة المرأة والتوازن الهرموني', labelEn: "Women's Health & Hormonal Balance" };
  }
  if (/carnitine|كارنيتين|alcar|coq10|كوكيو|creatine|كرياتين|caffeine|ginseng|جينسنغ|ashwagandha|أشواغاندا|ginkgo|جنكو|citicoline|tyrosine|taurine|beta[\s-]*alanine|pqq|b[\s-]*12|ب12|methylcobalamin/i.test(combined)) {
    return { domain: 'energy_brain_fitness', labelAr: 'الطاقة وصحة الدماغ والأعصاب واللياقة البدنية', labelEn: 'Energy, Brain & Fitness Support' };
  }
  if (/glucosamine|غلوكوزامين|chondroitin|msm\b|joint|عظام|مفاصل/i.test(combined)) {
    return { domain: 'bones_joints', labelAr: 'صحة العظام والمفاصل', labelEn: 'Bone & Joint Support' };
  }
  if (/probiotic|بروبيوتيك|enzyme|إنزيم|إنزايم|bromelain|بروميلين|betaine|هضم|psyllium/i.test(combined)) {
    return { domain: 'digestive_enzymes', labelAr: 'دعم الهضم والإنزيمات وصحة المعدة', labelEn: 'Digestive & Enzyme Support' };
  }
  if (/biotin|بيوتين|collagen|كولاجين|keratin|كيراتين|hyaluronic|هيالورونيك|hair|skin|nails|بشرة|شعر/i.test(combined)) {
    return { domain: 'beauty_skin_hair', labelAr: 'صحة البشرة والشعر والأظافر', labelEn: 'Skin, Hair & Nails' };
  }
  return { domain: 'general_supplements', labelAr: 'المكملات الغذائية', labelEn: 'Dietary Supplements' };
}

function isCategoryContradictory(categoryName = '', title = '', titleEn = '', ingredients = '') {
  const cat = cleanText(categoryName).toLowerCase();
  if (!cat) return { mismatch: false };
  const combined = cleanText(`${title} ${titleEn} ${ingredients}`).toLowerCase();
  const isBeautyCat = /بشر(?:ة|ه)|شعر|أظافر|جلد|skin|hair|nail|beauty/i.test(cat);
  const hasBeautyActive = /biotin|بيوتين|collagen|كولاجين|keratin|كيراتين|hyaluronic|هيالورونيك|saw\s*palmetto|hair|شعر|skin|بشر/i.test(combined);
  const isEnergyBrainOnly = /carnitine|كارنيتين|alcar|creatine|كرياتين|coq10|caffeine|ashwagandha|ginkgo|citicoline|tyrosine/i.test(combined);

  const inferred = inferSupplementDomainCategory(title, titleEn, ingredients);
  const vitexCategoryMismatch = inferred.domain === 'womens_health' &&
    (isBeautyCat || /فيتامينات\s*(?:و\s*)?معادن|\bvitamins?\s*(?:&|and)?\s*minerals?\b/i.test(cat));

  if (vitexCategoryMismatch || (isBeautyCat && isEnergyBrainOnly && !hasBeautyActive)) {
    return {
      mismatch: true,
      currentCategory: cleanText(categoryName),
      suggestedCategory: inferred.labelAr,
      message: `تضارب التصنيف: المنتج مصنف تحت "${cleanText(categoryName)}" بينما مكوناته الفعالة مخصصة لفئة "${inferred.labelAr}"`,
    };
  }
  return { mismatch: false };
}

function validateLabelCandidateCompatibility({
  targetForm = 'other',
  targetBrandMeta = null,
  targetTitle = '',
  expectedCounts = [],
  candidateBrand = '',
  candidateTitle = '',
  candidateText = '',
  candidateNetCounts = [],
  candidateServings = null,
}) {
  const combinedCandidate = cleanText(`${candidateTitle} ${candidateText}`).toLowerCase();
  const candBrandNorm = normalizeMatchText(candidateBrand);

  if (targetBrandMeta?.brandGroup) {
    const targetWords = normalizeMatchText(targetBrandMeta.detectedBrand).split(' ').filter((w) => w.length >= 2);
    if (candBrandNorm && !targetWords.some((w) => candBrandNorm.includes(w))) {
      return { ok: false, reason: 'cross_brand_candidate' };
    }
    for (const sig of COMPETING_BRAND_SIGNATURES) {
      if (sig.group === targetBrandMeta.brandGroup) continue;
      const esc = sig.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|\\s)${esc}(?:\\s|$)`, 'i').test(normalizeMatchText(`${candidateTitle} ${candidateText}`))) {
        return { ok: false, reason: `competing_brand_mention:${sig.group}` };
      }
    }
  }

  // Enforce chemical variant parity (e.g. Acetyl L-Carnitine vs L-Carnitine Tartrate)
  if (targetTitle) {
    const variantCheck = checkVariantCompatibility(targetTitle, `${candidateTitle} ${candidateText}`);
    if (!variantCheck.ok) {
      return { ok: false, reason: variantCheck.reason };
    }
  }

  // Enforce exact bottle count matching when target specifies a pack count (e.g. 60 vs 100 / 180)
  const validExpectedCounts = (expectedCounts || []).map((c) => Number(String(c).replace(/[^\d]/g, ''))).filter((n) => n >= 10 && n <= 1000);
  if (validExpectedCounts.length > 0) {
    const netNums = (candidateNetCounts || []).map((n) => Number(String(n).replace(/[^\d]/g, ''))).filter((n) => n >= 10 && n <= 1000);
    if (netNums.length > 0 && !validExpectedCounts.some((exp) => netNums.includes(exp))) {
      return { ok: false, reason: `pack_count_mismatch:expected_${validExpectedCounts.join(',')}_got_${netNums.join(',')}` };
    }
    const maxExpected = Math.max(...validExpectedCounts);
    if (candidateServings && Number(candidateServings) > maxExpected) {
      return { ok: false, reason: `servings_exceeds_pack:expected_${maxExpected}_got_${candidateServings}` };
    }
  }

  // Enforce dosage-form safety so gummies never inherit "do not chew / softgel" instructions or vice versa
  if (targetForm === 'gummy') {
    if (/(do not chew|swallow whole|لا تمضغ|لا يُمضغ|تُبلع كاملة|كبسولة هلامية|كبسولات هلامية|\bsoftgels?\b)/i.test(combinedCandidate)) {
      return { ok: false, reason: 'gummy_vs_softgel_or_do_not_chew' };
    }
  } else if (targetForm === 'softgel' || targetForm === 'capsule' || targetForm === 'tablet') {
    if (/(\bgumm(?:y|ies)\b|علكة للمضغ|جاميز|chew\s+\d+\s*gumm)/i.test(combinedCandidate)) {
      return { ok: false, reason: 'capsule_vs_gummy_mismatch' };
    }
  }

  return { ok: true, reason: null };
}

function hasAnimalIngredients(text) {
  if (!text) return false;
  // Strip negations ("gelatin-free" / "خال من الجيلاتين") and enzymatic activity units ("GDU / هضم جيلاتيني")
  const sanitized = String(text)
    .replace(/(?:خالي|خالية|خالٍ)\s+من\s+[^.،\n]*(?:ال)?جيلاتين/gi, ' ')
    .replace(/\b(?:gelatin|bovine|dairy|beeswax)[- ]?free\b/gi, ' ')
    .replace(/(?:وحدة\s*هضم\s*جيلاتيني|gelatin\s*digesting\s*units?|gdu)/gi, ' ');

  return /(جيلاتين\s*بقري|كبسولة\s*جيلاتينية|\b(?:bovine\s*)?gelatin\b|\bbeeswax\b|شمع\s*(?:ال)?عسل|\box\s*bile\b|الصفراء\s*البقرية|\bfish\s*oil\b)/i.test(sanitized);
}

/**
 * Audits a product object (stored DB row or draft payload) for factual internal contradictions:
 * - Gummy/chewable products paired with "do not chew / softgel" usage
 * - Capsule/softgel products paired with gummy text
 * - Explicit Vegetarian/Vegan claims alongside bovine gelatin/beeswax/ox bile
 * - Egyptian local manufacturers mislabeled as Made in USA / Imported
 * - Competing brand names leaked inside description/usage
 */
function detectProductDataMismatches(product) {
  const title = cleanText(`${product.title || ''} ${product.titleEn || ''}`);
  const titleLow = title.toLowerCase();
  const brandRaw = cleanText(product.brand?.nameEn || product.brand?.name || product.brandName || '');
  const brandMeta = detectBrandAndOrigin(brandRaw, product.title, product.titleEn);

  const usageText = cleanText(`${product.usage || ''} ${product.usageEn || ''} ${product.directions || ''}`);
  const ingredientsText = cleanText(`${product.ingredients || ''} ${product.ingredientsEn || ''}`);
  const featuresText = cleanText(`${product.features || ''} ${product.featuresEn || ''}`);
  const descText = cleanText(`${product.desc || ''} ${product.descEn || ''}`);
  const bodyAll = cleanText(`${descText} ${usageText} ${ingredientsText} ${featuresText}`);

  let parsedKeyInfo = {};
  try {
    parsedKeyInfo = typeof product.keyInfo === 'string' ? JSON.parse(product.keyInfo) : (product.keyInfo || {});
  } catch {
    parsedKeyInfo = {};
  }
  let parsedCerts = {};
  try {
    parsedCerts = typeof product.certifications === 'string' ? JSON.parse(product.certifications) : (product.certifications || {});
  } catch {
    parsedCerts = {};
  }

  const originStr = cleanText(`${parsedKeyInfo.origin || ''} ${descText}`);
  const mismatches = [];

  const isGummyTitle = /\bgumm(?:y|ies)\b|علكة|جاميز|للمضغ/i.test(titleLow);
  const isSoftgelOrCapTitle = /كبسولة\s*هلامية|كبسول|softgels?|capsules?/i.test(titleLow);

  if (isGummyTitle && /(لا تمضغ|لا يُمضغ|do not chew|swallow whole|كبسولة هلامية|كبسولات هلامية|\bsoftgels?\b)/i.test(`${usageText} ${descText}`)) {
    mismatches.push({
      code: 'mismatch_form_usage',
      severity: 'critical',
      message: 'تضارب في الشكل الصيدلاني: المنتج علكة للمضغ (Gummies) بينما يحتوي الوصف أو طريقة الاستخدام على تعليمات كبسولات هلامية أو عبارة "لا تمضغ"',
    });
  } else if (isSoftgelOrCapTitle && /(\bgumm(?:y|ies)\b|علكة للمضغ|جاميز|chew\s+\d+\s*gumm)/i.test(`${usageText} ${descText}`)) {
    mismatches.push({
      code: 'mismatch_form_usage',
      severity: 'critical',
      message: 'تضارب في الشكل الصيدلاني: المنتج كبسولات بينما يتضمن الوصف أو الجرعة تعليمات خاصة بالعلكة القابلة للمضغ (Gummies)',
    });
  }

  const claimsVegan = /كبسول(?:ة|ات)\s*نباتي|veggie\s*caps?|vcaps?|مناسب\s*للنباتيين/i.test(`${titleLow} ${usageText} ${featuresText}`) || parsedCerts.vegan === true;
  if (claimsVegan && hasAnimalIngredients(ingredientsText)) {
    mismatches.push({
      code: 'mismatch_vegan_ingredients',
      severity: 'high',
      message: 'تضارب المكونات النباتية: المنتج موسوم كـ "نباتي" بينما تحتوي قائمة المكونات الفعلية على جيلاتين حيواني/شمع عسل أو صفراء بقرية',
    });
  }

  if (brandMeta.isEgyptianBrand && /(الولايات المتحدة الأمريكية|صُنع في أمريكا|made in (?:the )?usa|united states|\(عبوة مستوردة|مستورد من الخارج)/i.test(originStr)) {
    mismatches.push({
      code: 'mismatch_origin_country',
      severity: 'critical',
      message: `تضارب بلد المنشأ: العلامة التجارية (${brandMeta.detectedBrand}) مصرية بينما يذكر النص أنها صُنعت في الولايات المتحدة أو عبوة مستوردة`,
    });
  }

  if (brandMeta.brandGroup) {
    const bodyNorm = normalizeMatchText(`${descText} ${usageText}`);
    for (const sig of COMPETING_BRAND_SIGNATURES) {
      if (sig.group === brandMeta.brandGroup) continue;
      // Only flag unambiguous multi-word competitor brand signatures to prevent generic false alarms
      if (!sig.pattern.includes(' ')) continue;
      const esc = sig.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|\\s)${esc}(?:\\s|$)`, 'i').test(bodyNorm)) {
        mismatches.push({
          code: 'mismatch_cross_brand',
          severity: 'critical',
          message: `تداخل علامات تجارية: النص يحتوي على اسم علامة تجارية منافسة (${sig.group}) لا تطابق علامة المنتج (${brandMeta.detectedBrand})`,
        });
        break;
      }
    }
  }

  // Detect conflicting chemical salts/forms (strip inactive dioxide fillers & comparative "compared to..." prose first)
  const comparativeStrippedDesc = `${descText} ${featuresText}`
    .replace(/(?:ثاني\s*أكسيد\s*(?:السيليكون|التيتانيوم)|silicon\s*dioxide|titanium\s*dioxide)/gi, ' ')
    .replace(/(?:مقارنة\s*(?:ب|مع)|بخلاف|عكس|(?:تركز\s+)?أشكال\s*(?:المغنيسيوم|الزنك|الكارنيتين|[أ-ي]+)\s*الأخرى|الأشكال\s*(?:التقليدية|الأخرى)\s*مثل|compared\s+(?:to|with)|unlike|(?:more|better|higher)\s+(?:absorbed|efficient(?:ly)?|bioavailable)\s+(?:\w+\s+)?than|\w+\s+effect\s+(?:common|typical|found)\s+to|common\s+to\s+(?:other\s+)?(?:magnesium|zinc|carnitine))[^.!؟\n]*/gi, ' ');
  const cleanedIngredientsForVariant = ingredientsText
    .replace(/(?:ثاني\s*أكسيد\s*(?:السيليكون|التيتانيوم)|silicon\s*dioxide|titanium\s*dioxide)/gi, ' ');
  const variantAudit = checkVariantCompatibility(title, `${comparativeStrippedDesc} ${cleanedIngredientsForVariant}`);
  if (!variantAudit.ok && variantAudit.foundLabel) {
    mismatches.push({
      code: 'mismatch_chemical_variant',
      severity: 'critical',
      message: `تعارض الصورة الكيميائية للمكون: العنوان يحدد ${variantAudit.expectedLabel} بينما يذكر الوصف أو المكونات صورة مختلفة (${variantAudit.foundLabel})`,
    });
  }

  // Detect pack count vs servings count contradictions (e.g. 60 capsules vs 180 servings / 180 capsules)
  const titlePackMatch = title.match(/\b(\d{2,4})\s*(?:veg\s*(?:caps?|capsules?)|vcaps?|capsules?|softgels?|tablets?|tabs?|gumm(?:y|ies)|كبسول(?:ة|ات)(?:\s*(?:نباتية|هلامية))?|قرص|أقراص|علكة)(?=$|[\s،,.;:()|])/i);
  const titlePackCount = titlePackMatch ? Number(titlePackMatch[1]) : 0;
  if (titlePackCount >= 10) {
    const servingMatches = [
      ...(String(parsedKeyInfo.totalServings || '').match(/\d+/g) || []).map((n) => ({ val: Number(n), label: `${n} حصة` })),
      ...(`${descText} ${featuresText}`.match(/(?:حصص\s*لكل\s*حاوية|servings?\s*per\s*container|العبوة\s*تكفي\s*لـ|إجمالي\s*الحصص)\s*[:：]?\s*(\d{2,4})/gi) || [])
        .map((m) => ({ val: Number((m.match(/\d+/) || [0])[0]), label: m })),
    ];
    const invalidServings = servingMatches.find((s) => s.val > titlePackCount && s.val <= 1000);
    if (invalidServings) {
      mismatches.push({
        code: 'mismatch_pack_count_servings',
        severity: 'critical',
        message: `تناقض عدد الحصص وحجم العبوة: العبوة تحتوي على ${titlePackCount} وحدة فقط بينما تم تسجيل عدد الحصص (${invalidServings.val}) بأكثر من محتوى العبوة`,
      });
    } else {
      const explicitOtherCounts = (`${descText} ${featuresText}`.match(/\b(\d{2,4})\s*(?:veg\s*capsule|softgel|كبسول(?:ة|ات)(?:\s*(?:نباتية|هلامية))?)/gi) || [])
        .map((m) => Number((m.match(/\d+/) || [0])[0]))
        .filter((n) => n >= 20 && n <= 1000 && n !== titlePackCount);
      if (explicitOtherCounts.length > 0) {
        mismatches.push({
          code: 'mismatch_pack_count_servings',
          severity: 'high',
          message: `تضارب حجم العبوة: العنوان يشير إلى ${titlePackCount} كبسولة بينما يذكر النص ${explicitOtherCounts[0]} كبسولة`,
        });
      }
    }
  }

  // Detect category mismatches (e.g. Acetyl L-Carnitine placed under Skin & Hair)
  const catCheck = isCategoryContradictory(product.category?.name || '', product.title, product.titleEn, ingredientsText);
  if (catCheck.mismatch) {
    mismatches.push({
      code: 'mismatch_category',
      severity: 'high',
      message: catCheck.message,
    });
  }
  if (isVitexProduct(title) && /(?:التصنيف التغذوي|ضمن فئة)\s*:?\s*(?:صحة )?البشرة والشعر|معلومات علمية مرجعية\s*:\s*منذ (?:عام )?1973|scientific reference information\s*:\s*since 1973/i.test(descText)) {
    mismatches.push({
      code: 'mismatch_vitex_description',
      severity: 'high',
      message: 'وصف الفيتكس يتضمن تصنيفاً غير مطابق أو نص الشركة التسويقي في القسم العلمي.',
    });
  }

  return mismatches;
}

function trimAtSentence(text, maxLen = 480) {
  const clean = cleanText(text);
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastDot = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('! '), slice.lastIndexOf('؟ '));
  return lastDot >= 120 ? slice.slice(0, lastDot + 1).trim() : slice.trim();
}

async function fetchPubChemCompoundOverview(compoundQuery) {
  const clean = cleanText(compoundQuery);
  if (!clean || !/^[a-zA-Z0-9\s-]{3,45}$/.test(clean)) return null;
  try {
    const res = await fetch(`https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encodeURIComponent(clean)}/description/JSON`, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'TheVitaHub/1.0' },
    });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null;
    const data = await res.json();
    const list = data?.InformationList?.Information || [];
    const descItem = list.find((item) => item.Description && item.Description.length >= 60);
    if (!descItem) return null;
    return {
      source: 'NIH PubChem',
      title: descItem.Title || clean,
      description: trimAtSentence(descItem.Description, 480),
    };
  } catch {
    return null;
  }
}

async function fetchWikidataNutrientProfile(query, lang = 'ar') {
  const clean = cleanText(query);
  if (!clean || clean.length < 3) return null;
  try {
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(clean)}&language=${lang}&format=json&limit=4`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4500), headers: { 'User-Agent': 'TheVitaHub/1.0' } });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null;
    const data = await res.json();
    const hits = Array.isArray(data?.search) ? data.search : [];
    const matched = hits.find((h) => h.description && isNutritionOrSupplementText(`${h.label || ''} ${h.description}`, h.label));
    if (!matched) return null;
    return {
      source: lang === 'ar' ? 'Wikidata Arabic' : 'Wikidata Global',
      id: matched.id,
      label: matched.label,
      description: matched.description,
    };
  } catch {
    return null;
  }
}

async function fetchDailyMedLabel(query, targetBrandMeta, targetForm) {
  if (!query || targetBrandMeta?.isEgyptianBrand || (targetBrandMeta?.countryCode && targetBrandMeta.countryCode !== 'US')) {
    return null;
  }
  try {
    const url = `https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json?drug_name=${encodeURIComponent(query)}&pagesize=10`;
    const res = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'TheVitaHub/1.0' } });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null;
    const json = await res.json();
    const rows = Array.isArray(json?.data) ? json.data : [];
    const brandWords = targetBrandMeta?.detectedBrand
      ? normalizeMatchText(targetBrandMeta.detectedBrand).split(' ').filter((w) => w.length >= 2)
      : [];
    if (brandWords.length === 0) return null;

    const matched = rows.find((row) => {
      const titleNorm = normalizeMatchText(row.title || '');
      if (!brandWords.some((w) => titleNorm.includes(w))) return false;
      const check = validateLabelCandidateCompatibility({
        targetForm,
        targetBrandMeta,
        candidateBrand: targetBrandMeta.detectedBrand,
        candidateTitle: row.title || '',
        candidateText: row.title || '',
      });
      return check.ok;
    });

    if (!matched) return null;
    return {
      source: 'DailyMed (NIH NLM)',
      setid: matched.setid,
      title: cleanText(matched.title),
      publishedDate: matched.published_date || '',
    };
  } catch {
    return null;
  }
}

const ARABIC_TO_ENGLISH_CHEMICAL_MAP = [
  [/[أاإ]ستيل\s*(?:إل|ال|ل)?[\s-]*ك(?:ا)?رني?تين/gi, 'Acetyl L-Carnitine'],
  [/(?:إل|ال|ل)[\s-]*ك(?:ا)?رني?تين/gi, 'L-Carnitine'],
  [/طرطرات/gi, 'Tartrate'],
  [/ثريونات|ثريونين/gi, 'L-Threonate'],
  [/جلايسينات|غليسينات|بيسجلايسينات/gi, 'Glycinate'],
  [/بيكولينات/gi, 'Picolinate'],
  [/كوليكالسيفيرول/gi, 'Cholecalciferol'],
  [/فيتامين\s*د\s*3|فيتامين\s*د٣/gi, 'Vitamin D3'],
  [/فيتامين\s*سي/gi, 'Vitamin C'],
  [/أشواغاندا|اشواجندا/gi, 'Ashwagandha'],
  [/بروميلين|بروملين/gi, 'Bromelain'],
  [/إنزيم|انزايم|إنزايم/gi, 'Enzyme'],
  [/فيتكس|كف مريم/gi, 'Vitex Chasteberry'],
  [/بيوفيتا/gi, 'Biovita'],
  [/هيالورونيك/gi, 'Hyaluronic Acid'],
  [/كولاجين/gi, 'Collagen'],
  [/بيوتين/gi, 'Biotin'],
  [/كروميوم/gi, 'Chromium'],
  [/كولين/gi, 'Choline'],
  [/مغنيسيوم|ماغنيسيوم/gi, 'Magnesium'],
  [/سترات/gi, 'Citrate'],
  [/كبسول(?:ة|ات)\s*نباتي(?:ة)?/gi, 'Veg Capsules'],
  [/كبسول(?:ة|ات)\s*هلامي(?:ة)?/gi, 'Softgels'],
  [/كبسول(?:ة|ات)/gi, 'Capsules'],
  [/علك(?:ة|ات)|جاميز/gi, 'Gummies'],
  [/أقراص|قرص/gi, 'Tablets'],
  [/وحدة\s*دولية/gi, 'IU'],
  [/ميكروغرام|مكجم/gi, 'mcg'],
  [/ملجم|ملغ/gi, 'mg'],
];

function normalizeArabicSupplementToEnglish(text) {
  let out = cleanText(text);
  if (!out) return '';
  for (const [pattern, replacement] of ARABIC_TO_ENGLISH_CHEMICAL_MAP) {
    out = out.replace(pattern, ` ${replacement} `);
  }
  return cleanText(out);
}

function isTopicalProduct(text) {
  return /\b(?:cream|serum|lotion|shampoo|cleanser|wash|Conditioner|spray|ointment|topical)\b|كريم|سيروم|لوشن|غسول|شامبو|بلسم|بخاخ|موضعي/i.test(cleanText(text));
}

async function fetchMedlinePlusTopic(queryEn) {
  const cleanQ = cleanText(queryEn);
  if (!cleanQ || cleanQ.length < 3) return null;
  try {
    const url = `https://wsearch.nlm.nih.gov/ws/query?db=healthTopics&term=${encodeURIComponent(cleanQ)}&retmax=4`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5500), headers: { 'User-Agent': 'TheVitaHub/1.0' } });
    if (!res.ok) return null;
    const xml = await res.text();
    const docs = xml.match(/<document\b[\s\S]*?<\/document>/gi) || [];
    for (const docXml of docs) {
      const titleMatch = docXml.match(/<content\s+name="title">([\s\S]*?)<\/content>/i);
      const summaryMatch = docXml.match(/<content\s+name="FullSummary">([\s\S]*?)<\/content>/i);
      const title = cleanText((titleMatch?.[1] || '').replace(/<[^>]+>/g, ' '));
      const summary = cleanText((summaryMatch?.[1] || '').replace(/<[^>]+>/g, ' '));
      if (!title || !summary || summary.length < 60) continue;
      if (/newborn\s*screening|genetic\s*testing|autism\s*screening/i.test(title)) continue;
      if (!isNutritionOrSupplementText(`${title} ${summary}`, title)) continue;
      return {
        source: 'NIH MedlinePlus',
        title,
        summary: trimAtSentence(summary, 520),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchPubMedEvidence(queryEn) {
  const cleanQ = cleanText(queryEn);
  if (!cleanQ || cleanQ.length < 3) return null;
  try {
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${encodeURIComponent(cleanQ)}&retmode=json&retmax=3`;
    const res = await fetch(url, { signal: AbortSignal.timeout(5500), headers: { 'User-Agent': 'TheVitaHub/1.0' } });
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null;
    const data = await res.json();
    const count = Number(data?.esearchresult?.count || 0);
    if (!count || count < 1) return null;
    return {
      source: 'NIH PubMed',
      studyCount: count,
    };
  } catch {
    return null;
  }
}

module.exports = {
  BRAND_ORIGIN_ENTRIES,
  detectBrandAndOrigin,
  isBrandPresentInText,
  checkVariantCompatibility,
  isExcipientFillerStatement,
  inferSupplementDomainCategory,
  isVitexProduct,
  isCategoryContradictory,
  isNutritionOrSupplementText,
  normalizeArabicSupplementToEnglish,
  isTopicalProduct,
  validateLabelCandidateCompatibility,
  hasAnimalIngredients,
  detectProductDataMismatches,
  fetchPubChemCompoundOverview,
  fetchMedlinePlusTopic,
  fetchPubMedEvidence,
  fetchWikidataNutrientProfile,
  fetchDailyMedLabel,
};
