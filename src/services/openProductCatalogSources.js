const MANUFACTURER_DOMAINS = { solaray: 'https://solaray.com' };
const PACKAGE_REFERENCE_PATHS = { '00076280016451': '/p/-/A-1002538701' };

async function fetchCatalog(url, format = 'json') {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4500), redirect: 'error' });
    if (!res.ok) return null;
    return await (format === 'json' ? res.json() : res.text());
  } catch {
    return null;
  }
}

function barcodeKey(value) {
  const digits = String(value || '').replace(/[\s-]/g, '');
  return /^\d{8,14}$/.test(digits) ? digits.padStart(14, '0') : '';
}

async function fetchExactStoreProduct(origin, barcode) {
  const query = new URLSearchParams({
    q: barcode,
    'resources[type]': 'product',
    'resources[limit]': '4',
  });
  const result = await fetchCatalog(origin + '/search/suggest.json?' + query);
  const handles = (result?.resources?.results?.products || [])
    .map((item) => item.handle)
    .filter((handle) => /^[a-z0-9][a-z0-9-]{0,150}$/.test(handle))
    .slice(0, 4);
  const candidates = await Promise.all(handles.map(async (handle) => {
    const link = origin + '/products/' + handle;
    const product = await fetchCatalog(link + '.js');
    const variant = product?.variants?.find((entry) => barcodeKey(entry.barcode) === barcodeKey(barcode));
    return variant ? { product, variant, link } : null;
  }));
  return candidates.find(Boolean) || null;
}

function textFromHtml(html) {
  return String(html || '')
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&(?:#39|apos);/gi, "'")
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ').trim();
}

function extractRetailLabel(description) {
  const sections = new Map();
  for (const match of String(description || '').matchAll(/<h[234]\b[^>]*>([^<]+)<\/h[234]>([\s\S]*?)(?=<h[234]\b|$)/gi)) {
    sections.set(textFromHtml(match[1]).toLowerCase(), match[2]);
  }
  const paragraphs = (heading) => [...String(sections.get(heading) || '').matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => textFromHtml(match[1])).filter(Boolean);
  const badges = [...String(sections.get('description') || '').matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((match) => textFromHtml(match[1]));
  const warnings = paragraphs('warnings');
  const factsTable = [...String(description || '').matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)]
    .map(([, table]) => table).find((table) => /\bsupplement facts\b/i.test(table)) || '';
  const facts = [...factsTable.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].flatMap(([, row]) => {
    const [name, amount, dv] = [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => textFromHtml(match[1]));
    if (!name || !/^[<>≤≥]?\s*\d[\d.,]*(?:\s*[a-zμµ%]+)?$/i.test(amount || '')) return [];
    return [{ name, name_en: name, amount, dv: /^\s*[<>≤≥]?\s*\d+(?:\.\d+)?\s*%$/.test(dv || '') ? dv : '—' }];
  });
  return {
    directions: paragraphs('suggested use').concat(paragraphs('directions')),
    warnings: warnings.filter((text) => !/^(?:Store|Storage)\b/i.test(text)),
    storage: warnings.filter((text) => /^(?:Store|Storage)\b/i.test(text)),
    badges,
    facts,
  };
}

async function fetchPackageReference(barcode) {
  const path = PACKAGE_REFERENCE_PATHS[barcodeKey(barcode)];
  if (!path) return null;
  const link = 'https://www.target.com' + path;
  const html = await fetchCatalog(link, 'text');
  for (const match of String(html || '').matchAll(/"package_dimensions"\s*:\s*(\{[^{}]+\})\s*,\s*"primary_barcode"\s*:\s*"(\d+)"/g)) {
    if (barcodeKey(match[2]) !== barcodeKey(barcode)) continue;
    try {
      const { depth, width, height, dimension_unit_of_measure: unit } = JSON.parse(match[1]);
      if (![depth, width, height].every((value) => Number.isFinite(value) && value > 0)) continue;
      if (unit !== 'INCH' && unit !== 'CENTIMETER') continue;
      const cm = [depth, width, height].map((value) => Number((value * (unit === 'INCH' ? 2.54 : 1)).toFixed(1))).join(' × ');
      return { link, dimensions: cm + ' سم', dimensions_en: cm + ' cm' };
    } catch {
      continue;
    }
  }
  return null;
}

async function fetchOpenCatalogDetails(barcode, brand) {
  if (!barcode) return {};
  const manufacturerDomain = MANUFACTURER_DOMAINS[String(brand || '').trim().toLowerCase()];
  const [retail, maker, packageReference] = await Promise.all([
    fetchExactStoreProduct('https://www.vitacost.com', barcode),
    manufacturerDomain ? fetchExactStoreProduct(manufacturerDomain, barcode) : null,
    fetchPackageReference(barcode),
  ]);
  const retailLabel = retail ? extractRetailLabel(retail.product.description) : null;
  const shippingGrams = Number(retail?.variant.weight);
  return {
    retail,
    maker,
    packageReference,
    retailLabel,
    shippingGrams: shippingGrams > 0 ? shippingGrams : null,
  };
}

module.exports = { fetchOpenCatalogDetails };
