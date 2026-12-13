const crypto = require('crypto');

const DEFAULT_META_PIXEL_ID = '2785073648526058';
const META_GRAPH_API_VERSION = 'v21.0';
const DEFAULT_SITE_URL = 'https://the-vitahub.com';
const DEDUPE_TTL_MS = 5 * 60 * 1000;
const MAX_DEDUPE_ENTRIES = 1000;
const REQUEST_TIMEOUT_MS = 8000;

const ALLOWED_EVENTS = new Set([
  'PageView',
  'ViewContent',
  'Search',
  'AddToCart',
  'AddToWishlist',
  'InitiateCheckout',
  'Purchase',
]);

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function hashSha256(value) {
  const normalized = trimString(String(value ?? '')).toLowerCase();
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function normalizeAndHashEmail(email) {
  const clean = trimString(email).toLowerCase();
  if (!clean || !clean.includes('@')) return null;
  return hashSha256(clean);
}

function normalizeAndHashPhone(phone) {
  const primary = String(phone ?? '').split(/\s+-\s+|[,;\n/]+/)[0] || '';
  const digits = primary.replace(/\D+/g, '').replace(/^00+/, '');
  if (!digits) return null;
  const normalized = /^01[0125]\d{8}$/.test(digits) ? `2${digits}` : digits;
  return normalized.length >= 7 ? hashSha256(normalized) : null;
}

function parseMetaCookies(cookieHeader) {
  const result = { fbp: null, fbc: null };
  if (typeof cookieHeader !== 'string' || !cookieHeader) return result;

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!rawValue) continue;
    try {
      const value = decodeURIComponent(rawValue);
      if (key === '_fbp' && !result.fbp) result.fbp = value;
      if (key === '_fbc' && !result.fbc) result.fbc = value;
    } catch {
      if (key === '_fbp' && !result.fbp) result.fbp = rawValue;
      if (key === '_fbc' && !result.fbc) result.fbc = rawValue;
    }
  }
  return result;
}

function sanitizeEventUrl(rawUrl, siteUrl = DEFAULT_SITE_URL) {
  const fallback = trimString(siteUrl).replace(/\/+$/, '') || DEFAULT_SITE_URL;
  const candidate = trimString(rawUrl);
  if (!candidate) return fallback;
  try {
    const parsed = new URL(candidate, `${fallback}/`);
    return /^https?:$/.test(parsed.protocol) ? parsed.href : fallback;
  } catch {
    return fallback;
  }
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toPositiveQty(value) {
  const q = Number.parseInt(value, 10);
  return Number.isFinite(q) && q > 0 ? q : 1;
}

function extractItemRows(metadata) {
  if (!metadata || typeof metadata !== 'object') return [];

  if (Array.isArray(metadata.items) && metadata.items.length > 0) {
    return metadata.items
      .map((item) => ({
        id: String(item?.productId || item?.id || '').trim(),
        quantity: toPositiveQty(item?.quantity),
        item_price: toFiniteNumber(item?.price ?? item?.item_price, 0),
        title: trimString(item?.title || item?.content_name),
      }))
      .filter((item) => item.id);
  }

  if (Array.isArray(metadata.cart) && metadata.cart.length > 0) {
    return metadata.cart
      .map((item) => ({
        id: String(item?.productId || item?.id || '').trim(),
        quantity: toPositiveQty(item?.quantity),
        item_price: toFiniteNumber(item?.price ?? item?.item_price, 0),
        title: trimString(item?.title || item?.content_name),
      }))
      .filter((item) => item.id);
  }

  const singleId = String(metadata.id || metadata.productId || '').trim();
  if (!singleId) return [];
  return [{
    id: singleId,
    quantity: toPositiveQty(metadata.quantity),
    item_price: toFiniteNumber(metadata.price ?? metadata.item_price, 0),
    title: trimString(metadata.title || metadata.content_name),
  }];
}

function extractCustomData(eventName, metadata) {
  const data = metadata && typeof metadata === 'object' ? metadata : {};

  if (eventName === 'PageView') {
    return undefined;
  }

  if (eventName === 'Search') {
    const searchString = trimString(data.search_string || data.query || data.search);
    return searchString ? { search_string: searchString } : undefined;
  }

  const rows = extractItemRows(data);
  if (rows.length === 0) return undefined;

  const contentIds = rows.map((row) => row.id);
  const contents = rows.map((row) => ({
    id: row.id,
    quantity: row.quantity,
    item_price: row.item_price,
  }));
  const numItems = rows.reduce((sum, row) => sum + row.quantity, 0);
  const computedValue = rows.reduce((sum, row) => sum + row.item_price * row.quantity, 0);
  const explicitValue = data.total !== undefined && data.total !== null
    ? toFiniteNumber(data.total, computedValue)
    : data.value !== undefined && data.value !== null
      ? toFiniteNumber(data.value, computedValue)
      : computedValue;

  const customData = {
    content_ids: contentIds,
    content_type: 'product',
    contents,
    currency: 'EGP',
    value: Number(explicitValue.toFixed(2)),
  };

  if (rows.length === 1 && rows[0].title) {
    customData.content_name = rows[0].title;
  }

  if (eventName === 'InitiateCheckout' || eventName === 'Purchase') {
    customData.num_items = numItems;
  }

  if (eventName === 'Purchase') {
    const orderId = trimString(data.orderNumber || data.order_id || (data.items ? data.id : ''));
    if (orderId) customData.order_id = orderId;
  }

  return customData;
}

function normalizeClientIp(rawIp) {
  const ip = trimString(rawIp).split(',')[0].trim().replace(/^::ffff:/i, '');
  return ip;
}

function buildUserData(userData = {}) {
  const out = {};
  const ip = normalizeClientIp(userData.clientIp || userData.ip);
  const ua = trimString(userData.userAgent || userData.ua);
  const fbp = trimString(userData.fbp);
  const fbc = trimString(userData.fbc);

  if (ip) out.client_ip_address = ip;
  if (ua) out.client_user_agent = ua;
  if (fbp) out.fbp = fbp;
  if (fbc) out.fbc = fbc;

  const em = normalizeAndHashEmail(userData.email);
  const ph = normalizeAndHashPhone(userData.phone);
  const fn = hashSha256(String(userData.firstName || userData.name || '').trim().split(/\s+/)[0]);
  const externalId = hashSha256(userData.externalId || userData.userId);

  if (em) out.em = [em];
  if (ph) out.ph = [ph];
  if (fn) out.fn = [fn];
  if (externalId) out.external_id = [externalId];
  if (Object.keys(out).length > 0) {
    out.country = [hashSha256('eg')];
  }

  return out;
}

function buildMetaCapiEvent({
  eventName,
  eventId,
  eventTime,
  url,
  metadata,
  userData,
  siteUrl = DEFAULT_SITE_URL,
}) {
  const cleanName = trimString(eventName);
  if (!ALLOWED_EVENTS.has(cleanName)) return null;

  const resolvedUserData = buildUserData({
    ...userData,
    email: userData?.email || metadata?.customerEmail,
    phone: userData?.phone || metadata?.customerPhone,
    firstName: userData?.firstName || metadata?.customerName,
    externalId: userData?.externalId || metadata?.userId,
  });

  const payload = {
    event_name: cleanName,
    event_time: Number.isFinite(eventTime) ? Math.floor(eventTime) : Math.floor(Date.now() / 1000),
    action_source: 'website',
    event_source_url: sanitizeEventUrl(url, siteUrl),
    user_data: resolvedUserData,
  };

  const cleanEventId = trimString(eventId);
  if (cleanEventId) {
    payload.event_id = cleanEventId;
  }

  const customData = extractCustomData(cleanName, metadata);
  if (customData) {
    payload.custom_data = customData;
  }

  return payload;
}

function resolveMetaCapiConfig(env = process.env) {
  const pixelId = trimString(env.META_PIXEL_ID) || trimString(env.NEXT_PUBLIC_FACEBOOK_PIXEL_ID) || DEFAULT_META_PIXEL_ID;
  const accessToken = trimString(env.META_ACCESS_TOKEN) || trimString(env.META_CONVERSIONS_API_TOKEN);
  const testEventCode = trimString(env.META_TEST_EVENT_CODE);
  return {
    pixelId,
    accessToken,
    testEventCode,
    apiVersion: META_GRAPH_API_VERSION,
    enabled: Boolean(pixelId && accessToken),
  };
}

function createMetaCapiDispatcher({ fetchImpl = globalThis.fetch, env = process.env, logger = console } = {}) {
  const recentEvents = new Map();

  function pruneDedupe(now) {
    for (const [key, expiresAt] of recentEvents.entries()) {
      if (expiresAt <= now) recentEvents.delete(key);
    }
    while (recentEvents.size >= MAX_DEDUPE_ENTRIES) {
      const oldestKey = recentEvents.keys().next().value;
      if (!oldestKey) break;
      recentEvents.delete(oldestKey);
    }
  }

  function getStatus() {
    const config = resolveMetaCapiConfig(env);
    return {
      enabled: config.enabled,
      pixelId: config.pixelId,
      testMode: Boolean(config.testEventCode),
    };
  }

  async function sendEvent(params) {
    const config = resolveMetaCapiConfig(env);
    if (!config.enabled) {
      return { sent: false, reason: 'missing_token', pixelId: config.pixelId };
    }
    if (typeof fetchImpl !== 'function') {
      return { sent: false, reason: 'missing_fetch', pixelId: config.pixelId };
    }

    const eventPayload = buildMetaCapiEvent({
      ...params,
      siteUrl: params?.siteUrl || env.SITE_URL || env.NEXT_PUBLIC_SITE_URL || DEFAULT_SITE_URL,
    });
    if (!eventPayload) {
      return { sent: false, reason: 'unsupported_event', pixelId: config.pixelId };
    }

    const now = Date.now();
    const dedupeKey = eventPayload.event_id ? `${eventPayload.event_name}:${eventPayload.event_id}` : '';
    if (dedupeKey) {
      pruneDedupe(now);
      const existing = recentEvents.get(dedupeKey);
      if (existing && existing > now) {
        return { sent: false, reason: 'duplicate_event', pixelId: config.pixelId };
      }
      recentEvents.set(dedupeKey, now + DEDUPE_TTL_MS);
    }

    const endpoint = `https://graph.facebook.com/${config.apiVersion}/${encodeURIComponent(config.pixelId)}/events`;
    const body = {
      data: [eventPayload],
      access_token: config.accessToken,
      ...(config.testEventCode ? { test_event_code: config.testEventCode } : {}),
    };

    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        : undefined;
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (!response.ok) {
        if (dedupeKey) recentEvents.delete(dedupeKey);
        const text = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
        logger.error?.(`[Meta CAPI] ${eventPayload.event_name} failed (${response.status}): ${text.slice(0, 300)}`);
        return { sent: false, reason: 'http_error', status: response.status, pixelId: config.pixelId };
      }
      const result = typeof response.json === 'function' ? await response.json().catch(() => ({})) : {};
      return {
        sent: true,
        pixelId: config.pixelId,
        eventsReceived: result?.events_received ?? 1,
      };
    } catch (error) {
      if (dedupeKey) recentEvents.delete(dedupeKey);
      logger.error?.(`[Meta CAPI] ${eventPayload.event_name} request error: ${error?.message || 'unknown error'}`);
      return { sent: false, reason: 'network_error', pixelId: config.pixelId };
    }
  }

  return {
    sendEvent,
    getStatus,
    isEnabled: () => resolveMetaCapiConfig(env).enabled,
    getPixelId: () => resolveMetaCapiConfig(env).pixelId,
  };
}

module.exports = {
  DEFAULT_META_PIXEL_ID,
  META_GRAPH_API_VERSION,
  hashSha256,
  normalizeAndHashEmail,
  normalizeAndHashPhone,
  parseMetaCookies,
  extractCustomData,
  buildMetaCapiEvent,
  resolveMetaCapiConfig,
  createMetaCapiDispatcher,
};
