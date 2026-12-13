const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const compression = require('compression');
require('dotenv').config();
const fs = require('fs');
const crypto = require('crypto');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { initWhatsApp, logoutWhatsApp, sendWhatsAppMessage, getStatus } = require('./src/services/whatsappService');
const { notifyGoogleIndexing } = require('./src/services/googleIndexingService');
const { sendOrderConfirmationEmail, sendAdminOrderNotificationEmail } = require('./src/services/emailService');
const { MAX_UPLOAD_BYTES, compressPaymentProof, isValidProofDate } = require('./src/services/paymentProof');
const {
  generateFacebookXmlFeed,
  generateGoogleMerchantXmlFeed,
  generateFacebookCsvFeed,
  getCatalogFeedStats,
  invalidateCatalogCache,
} = require('./src/services/catalogFeedService');
const { slugify, getProductUrlParam } = require('./src/utils/slug');
const { serveCatalogProductImage } = require('./src/services/catalogImageService');
const { BANNER_IMAGE_ERROR, createProductArtworkGuard, hideProductArtwork } = require('./src/services/productArtworkService');
const { parseProductImages } = require('./src/utils/productImages');
const { FRAME_JOB_KEY, FRAME_REVIEW_KEY, FrameSourceError, createProductFrameService, frameUploadedProductImage } = require('./src/services/productFrameService');
const { createImageWebpOptimizationService } = require('./src/services/imageWebpOptimizationService');
const { retiredUploadHandler } = require('./src/utils/productFrameFiles');
const { createMetaCapiDispatcher, parseMetaCookies } = require('./src/services/metaCapiService');
const {
  SEO_SETTING_KEYS,
  SENSITIVE_SEO_SETTING_KEYS,
  auditSingleProduct,
  runCatalogSeoAudit,
  resolveSeoSettings,
  getMaskedSeoSettings,
  generateSeoSuggestionForProduct,
  applyApprovedSeoChanges,
  getSeoModificationHistory,
  rollbackSeoModification,
} = require('./src/services/seoAuditorService');
const { autofillProductFromOpenSearch, enrichAuditorSuggestion, normalizeBarcode } = require('./src/services/openProductAutofillService');

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  throw new Error('JWT_SECRET must be configured');
}
if (JWT_SECRET.length < 32) {
  console.warn('WARNING: JWT_SECRET should be at least 32 characters for production security.');
}

if (!fs.existsSync(path.join(__dirname, 'uploads'))) {
  fs.mkdirSync(path.join(__dirname, 'uploads'), { recursive: true });
}

const app = express();
app.use(compression());
app.set('trust proxy', 1);
const prisma = new PrismaClient();
const productFrames = createProductFrameService(prisma);
const imageWebpOptimizer = createImageWebpOptimizationService(prisma);
const getProductArtwork = createProductArtworkGuard(prisma);
const metaCapi = createMetaCapiDispatcher();
if (!metaCapi.isEnabled()) {
  console.warn('[Meta CAPI] Disabled: set META_ACCESS_TOKEN (or META_CONVERSIONS_API_TOKEN) to enable server-side event forwarding.');
}

async function hasProductBanner(image, images) {
  const { excludes } = await getProductArtwork();
  return excludes(image) || parseProductImages(images).some(source => source !== '/logo-header.jpg' && excludes(source));
}
const PORT = process.env.PORT || 5000;
const LISTEN_HOST = process.env.VITAHUB_LISTEN_HOST || '0.0.0.0';
const SITE_URL = (process.env.SITE_URL || 'https://the-vitahub.com').replace(/\/+$/, '');

const publicUserSelect = { id: true, email: true, name: true, phone: true, role: true };
const GOOGLE_TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';

const signToken = (user, expiresIn = process.env.JWT_EXPIRES_IN || '2h') => jwt.sign(
  { id: user.id, email: user.email, role: user.role },
  JWT_SECRET,
  { expiresIn, algorithm: 'HS256' }
);

const verifyGoogleIdToken = async (credential) => {
  const googleClientId = process.env.GOOGLE_CLIENT_ID;
  if (!googleClientId) {
    const error = new Error('Google sign-in is not configured');
    error.status = 503;
    throw error;
  }

  const response = await fetch(`${GOOGLE_TOKENINFO_URL}?id_token=${encodeURIComponent(credential)}`);
  if (!response.ok) {
    const error = new Error('Invalid Google credential');
    error.status = 401;
    throw error;
  }

  const payload = await response.json();
  if (payload.aud !== googleClientId || payload.email_verified !== 'true' || !payload.email) {
    const error = new Error('Invalid Google account');
    error.status = 401;
    throw error;
  }

  return {
    email: normalizeString(payload.email, 254).toLowerCase(),
    name: normalizeString(payload.name || payload.email, 120)
  };
};

const asyncHandler = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const normalizeString = (value, maxLength = 1000) => {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
};

function validateStrongPassword(password) {
  if (typeof password !== 'string') return false;
  if (password.length < 10) return false;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasDigit = /[0-9]/.test(password);
  const hasSpecial = /[^A-Za-z0-9]/.test(password);
  return hasUpper && hasLower && hasDigit && hasSpecial;
}

function isSafeDomain(domain) {
  if (!domain || typeof domain !== 'string') return false;
  const d = domain.toLowerCase().trim();
  if (['localhost', '127.0.0.1', '0.0.0.0'].includes(d)) return false;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|169\.254\.)/.test(d)) return false;
  if (!/^([a-z0-9]+(-[a-z0-9]+)*\.)+[a-z]{2,24}$/.test(d)) return false;
  return true;
}

function sanitizeSafeLink(link) {
  if (!link || typeof link !== 'string') return '';
  const trimmed = link.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('#')) {
    return trimmed.slice(0, 500);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString().slice(0, 500);
    }
  } catch {}
  return '';
}

function sendSafeError(res, error, defaultMessage = 'حدث خطأ غير متوقع في الخادم') {
  console.error(defaultMessage, error);
  const status = error && error.status ? error.status : 500;
  const message = (status < 500 && error && error.message) ? error.message : defaultMessage;
  return res.status(status).json({ error: message });
}

const revokedTokensCache = new Set();

async function isTokenRevoked(tokenHash) {
  if (revokedTokensCache.has(tokenHash)) return true;
  try {
    const record = await prisma.revokedToken.findUnique({
      where: { tokenHash }
    });
    if (record) {
      revokedTokensCache.add(tokenHash);
      return true;
    }
  } catch (err) {
    console.error('Error checking revoked token:', err.message);
  }
  return false;
}

async function revokeToken(token, exp) {
  if (!token) return;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = exp ? new Date(exp * 1000) : new Date(Date.now() + 24 * 60 * 60 * 1000);
  revokedTokensCache.add(tokenHash);
  try {
    await prisma.revokedToken.upsert({
      where: { tokenHash },
      create: { tokenHash, expiresAt },
      update: { expiresAt }
    });
  } catch (err) {
    console.error('Failed to persist revoked token:', err.message);
  }
}

async function logAudit(action, { userId = null, resource = null, details = null, ip = null } = {}) {
  try {
    const cleanIp = typeof ip === 'string' ? ip.slice(0, 45) : null;
    await prisma.auditLog.create({
      data: {
        action: String(action).slice(0, 100),
        userId: userId ? String(userId).slice(0, 100) : null,
        resource: resource ? String(resource).slice(0, 100) : null,
        details: typeof details === 'string' ? details.slice(0, 2000) : (details ? JSON.stringify(details).slice(0, 2000) : null),
        ipAddress: cleanIp
      }
    });
  } catch (err) {
    console.error('AuditLog creation error:', err.message);
  }
}

const slugifyFileName = (value, fallback = 'product-image') => {
  const ascii = normalizeString(value, 120)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u060C\u061B\u061F\u066A-\u066D]/g, '-')
    .replace(/[^a-zA-Z0-9\u0600-\u06FF]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  return ascii || fallback;
};

const resolveImageAlt = (body = {}, file = {}) => {
  return normalizeString(body.altText || body.imageAlt || body.title || file.originalname || 'Product image', 180);
};

const toImageUrl = (id, variant = 'full') => variant === 'thumb' ? `/api/images/${id}/thumb` : `/api/images/${id}`;

const parseDbImageUrl = (url) => {
  if (typeof url !== 'string') return null;
  const match = url.match(/\/api\/images\/([^/?#]+)(?:\/thumb)?/);
  return match ? match[1] : null;
};

const isDbImageUrl = (url) => Boolean(parseDbImageUrl(url));

const optimizeImage = async (file, type) => {
  const extension = path.extname(file.originalname).replace('.', '') || 'jpg';
  
  let detectedMime = file.mimetype;
  const hex = file.buffer.toString('hex', 0, 8);
  for (const [mime, prefixes] of allowedImageTypes.entries()) {
    if (prefixes.some(p => hex.startsWith(p))) {
      detectedMime = mime;
      break;
    }
  }

  let finalBuffer = file.buffer;
  let finalWidth = null;
  let finalHeight = null;

  if (type === 'side-banner') {
    try {
      console.log('Resizing uploaded side-banner image to 800x400 using sharp...');
      finalBuffer = await sharp(file.buffer)
        .resize(800, 400, {
          fit: 'cover',
          position: 'center'
        })
        .toBuffer();
      finalWidth = 800;
      finalHeight = 400;
    } catch (sharpError) {
      console.error('Failed to resize image with sharp:', sharpError);
    }
  } else if (type === 'slider') {
    try {
      console.log('Resizing uploaded slider image to 1200x600 using sharp...');
      finalBuffer = await sharp(file.buffer)
        .resize(1200, 600, {
          fit: 'cover',
          position: 'center'
        })
        .toBuffer();
      finalWidth = 1200;
      finalHeight = 600;
    } catch (sharpError) {
      console.error('Failed to resize slider image with sharp:', sharpError);
    }
  }

  return {
    data: finalBuffer,
    thumbnailData: null, // Let it fallback to full image for speed
    mimeType: detectedMime,
    width: finalWidth,
    height: finalHeight,
    size: finalBuffer.length,
    extension: extension.toLowerCase()
  };
};

const parsePositiveInt = (value, fallback, max) => {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
};

const toPositiveNumber = (value, fieldName) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    const error = new Error(`${fieldName} must be a positive number`);
    error.status = 400;
    throw error;
  }
  return parsed;
};

const pick = (source, allowedKeys) => {
  const result = {};
  for (const key of allowedKeys) {
    if (source[key] !== undefined) result[key] = source[key];
  }
  return result;
};

const optionalSizePrice = (value, fallback) => {
  if (value == null || String(value).trim() === '') return fallback;
  const price = Number(value);
  return Number.isFinite(price) && price >= 0 ? price : fallback;
};

// ── Auth Middlewares ──────────────────────────────────────────
const authenticate = asyncHandler(async (req, res, next) => {
  let token = null;
  const header = req.headers.authorization || '';
  const [scheme, bearerToken] = header.split(' ');
  if (scheme === 'Bearer' && bearerToken) {
    token = bearerToken;
  } else if (req.query?.token && typeof req.query.token === 'string') {
    token = req.query.token.trim();
  }

  if (!token) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const revoked = await isTokenRevoked(tokenHash);
    if (revoked) return res.status(401).json({ error: 'تم إلغاء صلاحية الجلسة، يرجى تسجيل الدخول مجدداً' });

    const user = await prisma.user.findUnique({ where: { id: decoded.id }, select: publicUserSelect });
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { ...user, exp: decoded.exp };
    req.token = token;
    req.tokenHash = tokenHash;
    next();
  } catch (err) {
    res.status(401).json({ error: 'Invalid token' });
  }
});

const optionalAuthenticate = asyncHandler(async (req, res, next) => {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return next();

  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const revoked = await isTokenRevoked(tokenHash);
    if (!revoked) {
      const user = await prisma.user.findUnique({ where: { id: decoded.id }, select: publicUserSelect });
      if (user) {
        req.user = { ...user, exp: decoded.exp };
        req.token = token;
        req.tokenHash = tokenHash;
      }
    }
  } catch (err) {}
  next();
});

const adminAuthenticate = asyncHandler(async (req, res, next) => {
  await authenticate(req, res, () => {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'صلاحيات غير كافية - للمسؤولين فقط' });
    }
    next();
  });
});

// Test connection
prisma.$connect()
  .then(async () => {
    console.log('Successfully connected to database');
    try {
      const adminExists = await prisma.user.findFirst({ where: { role: 'admin' } });
      if (!adminExists) {
        const initPassword = process.env.ADMIN_INIT_PASSWORD;
        if (!initPassword || initPassword.length < 12) {
          throw new Error('ADMIN_INIT_PASSWORD must be set in environment with at least 12 characters before first run.');
        }
        console.log('No admin user found. Creating default admin from ADMIN_INIT_PASSWORD...');
        const hashedPassword = await bcrypt.hash(initPassword, 12);
        await prisma.user.create({
          data: {
            email: process.env.ADMIN_INIT_EMAIL || 'admin@the-vitahub.com',
            password: hashedPassword,
            name: 'المدير العام',
            phone: process.env.ADMIN_INIT_PHONE || '201000000000',
            role: 'admin'
          }
        });
        console.log('Default admin user created. CHANGE PASSWORD IMMEDIATELY.');
      }

      const defaultSettings = [
        { key: 'resend_api_key', value: process.env.RESEND_API_KEY || '' },
        { key: 'from_email', value: process.env.RESEND_FROM_EMAIL || 'orders@the-vitahub.com' },
        { key: 'from_name', value: 'The VitaHub' },
        { key: 'whatsapp_number', value: '01201450111' },
        { key: 'receiving_number', value: '01009596452' },
        { key: 'admin_notification_email', value: process.env.ADMIN_NOTIFICATION_EMAIL || 'the.vitaminshub@gmail.com' }
      ];

      for (const setting of defaultSettings) {
        const exists = await prisma.setting.findUnique({ where: { key: setting.key } });
        if (!exists) {
          await prisma.setting.create({ data: setting });
          console.log(`Seeded default setting: ${setting.key}`);
        }
      }
    } catch (err) {
      console.error('Error seeding default admin/settings:', err);
    }
  })
  .catch((err) => console.error('Failed to connect to database:', err));

// ── CORS ───────────────────────────────────────────────────────
const defaultOrigins = process.env.NODE_ENV === 'production'
  ? ['https://the-vitahub.com', 'https://api.the-vitahub.com']
  : ['https://the-vitahub.com', 'http://the-vitahub.com', 'https://api.the-vitahub.com', 'http://localhost:3000', 'http://localhost:5000'];

const allowedOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean);

const isTrustedCrawlerOrigin = (origin) => {
  if (!origin) return false;
  return /^https?:\/\/([a-zA-Z0-9-]+\.)*(facebook\.com|fbcdn\.net|instagram\.com|google\.com|googleusercontent\.com)$/i.test(origin);
};

const corsOptions = {
  origin: (origin, callback) => {
    const origins = allowedOrigins.length > 0 ? allowedOrigins : defaultOrigins;
    const isLocalhost = /^https?:\/\/localhost(:\d+)?$/.test(origin);
    const allowLocalhost = process.env.NODE_ENV !== 'production';
    if (!origin || origins.includes(origin) || (allowLocalhost && isLocalhost) || isTrustedCrawlerOrigin(origin)) {
      return callback(null, true);
    }
    callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-requested-with'],
  credentials: true,
  optionsSuccessStatus: 200,
};

// Public catalog and uploads middleware - ensures feeds and images are accessible to external crawlers and Commerce Manager
app.use((req, res, next) => {
  if (req.path.startsWith('/api/catalog') || req.path.startsWith('/uploads')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    return next();
  }
  cors(corsOptions)(req, res, next);
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "https://images.unsplash.com", "https://res.cloudinary.com", "https://placehold.co"],
      connectSrc: ["'self'", "https://api.the-vitahub.com", "http://localhost:5000"]
    }
  },
  crossOriginResourcePolicy: { policy: 'cross-origin' }
}));

// HTTPS Enforcement in production (bypassed for internal Docker container traffic)
if (process.env.NODE_ENV === 'production' && process.env.ENFORCE_HTTPS !== 'false') {
  app.use((req, res, next) => {
    const host = (req.headers.host || '').toLowerCase();
    const isInternal =
      host.includes(':5000') ||
      host.includes('localhost') ||
      host.includes('127.0.0.1') ||
      !host.includes('.'); // Docker internal service names (e.g. ahmed-backand-rs5rcx) do not contain dots

    if (isInternal || req.secure || req.headers['x-forwarded-proto'] === 'https') {
      return next();
    }
    return res.redirect(301, `https://${req.headers.host}${req.url}`);
  });
}

const resolveClientIp = (req) => {
  const raw = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || req.ip || '').toString();
  return raw.split(',')[0].trim().replace(/^::ffff:/i, '');
};

// CSRF & Origin Verification on state-changing requests
const csrfProtection = (req, res, next) => {
  const method = req.method.toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return next();
  if (req.path.startsWith('/api/webhook')) return next();

  let origin = req.headers.origin || null;
  if (!origin && req.headers.referer) {
    try {
      origin = new URL(req.headers.referer).origin;
    } catch {
      return res.status(403).json({ error: 'CSRF / Origin validation failed' });
    }
  }
  if (origin) {
    const origins = allowedOrigins.length > 0 ? allowedOrigins : defaultOrigins;
    const isLocalhost = /^https?:\/\/localhost(:\d+)?$/.test(origin);
    const allowLocalhost = process.env.NODE_ENV !== 'production';
    if (!origins.includes(origin) && !(allowLocalhost && isLocalhost)) {
      return res.status(403).json({ error: 'CSRF / Origin validation failed' });
    }
  }
  next();
};
app.use(csrfProtection);


const clientIpKeyGenerator = (req) => ipKeyGenerator(resolveClientIp(req) || '127.0.0.1');

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator,
  validate: { xForwardedForHeader: false },
  message: { error: 'محاولات كثيرة، يرجى المحاولة لاحقاً' }
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator,
  validate: { xForwardedForHeader: false },
  message: { error: 'محاولات كثيرة، يرجى المحاولة لاحقاً' }
});

const ordersLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator,
  validate: { xForwardedForHeader: false },
  message: { error: 'عدد كبير من الطلبات، يرجى المحاولة لاحقاً' }
});

const pixelLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIpKeyGenerator,
  validate: { xForwardedForHeader: false },
  message: { error: 'Rate limit exceeded' }
});

app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || '1mb' }));
app.use(express.urlencoded({ limit: process.env.FORM_BODY_LIMIT || '1mb', extended: true }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  maxAge: '7d',
  setHeaders: (res, filePath) => {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const isImmutable = normalized.includes('/product-frames/') || /-w[a-f0-9]{12}\.webp$/i.test(normalized);
    res.setHeader(
      'Cache-Control',
      isImmutable
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=604800, stale-while-revalidate=86400'
    );
    res.setHeader('X-Robots-Tag', 'index, follow');
  }
}));
app.use('/uploads', retiredUploadHandler());


// ── Multer Configuration ──────────────────────────────────────
const storage = multer.memoryStorage();
const allowedImageTypes = new Map([
  ['image/jpeg', ['ffd8ff']],
  ['image/jpg', ['ffd8ff']],
  ['image/pjpeg', ['ffd8ff']],
  ['image/png', ['89504e47']],
  ['image/x-png', ['89504e47']],
  ['image/webp', ['52494646']],
  ['image/avif', ['6674797061766966']]
]);

const isAllowedImageBuffer = (file) => {
  if (!file || !file.buffer) return false;
  
  // Try to match by signature first (most reliable)
  const signature = file.buffer.subarray(0, 16).toString('hex').toLowerCase();
  
  // Check if it's AVIF (contains ftypavif at offset 4, which is index 8 in hex string)
  if (signature.substring(8, 24) === '6674797061766966' || signature.substring(8, 24) === '6674797061766973') {
    return true;
  }
  
  for (const prefixes of allowedImageTypes.values()) {
    if (prefixes.some(prefix => signature.startsWith(prefix))) {
      return true;
    }
  }
  
  const mime = file.mimetype ? file.mimetype.toLowerCase() : '';
  if (allowedImageTypes.has(mime)) return true;
  return false;
};

const upload = multer({ 
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const mime = file.mimetype ? file.mimetype.toLowerCase() : '';
    const ext = file.originalname ? path.extname(file.originalname).toLowerCase() : '';
    const isAllowedExt = ['.jpg', '.jpeg', '.png', '.webp', '.jfif', '.avif'].includes(ext);
    if (allowedImageTypes.has(mime) || isAllowedExt) {
      return cb(null, true);
    }
    console.warn(`[Upload Rejected] MIME: "${file.mimetype}", Ext: "${ext}", Name: "${file.originalname}"`);
    return cb(new Error(`Invalid file type: ${file.mimetype || 'unknown'}`));
  }
});

const backupUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB limit for backups
  fileFilter: (req, file, cb) => {
    const ext = file.originalname ? path.extname(file.originalname).toLowerCase() : '';
    const mime = file.mimetype ? file.mimetype.toLowerCase() : '';
    if (mime === 'application/zip' || mime === 'application/x-zip-compressed' || mime === 'application/octet-stream' || ext === '.zip') {
      return cb(null, true);
    }
    console.warn(`[Backup Upload Rejected] MIME: "${file.mimetype}", Ext: "${ext}", Name: "${file.originalname}"`);
    return cb(new Error(`Invalid file type for backup: ${file.mimetype || 'unknown'}. Only ZIP files are allowed.`));
  }
});

const excelUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, require('node:os').tmpdir());
    },
    filename: (req, file, cb) => {
      cb(null, `vitahub-import-${crypto.randomUUID()}${path.extname(file.originalname.trim()).toLowerCase()}`);
    }
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = file.originalname ? path.extname(file.originalname.trim()).toLowerCase() : '';
    if (['.xlsx', '.xls', '.xlsm', '.csv'].includes(ext)) {
      return cb(null, true);
    }
    return cb(Object.assign(new Error('صيغة الملف غير مدعومة. اختر ملف .xlsx أو .xls أو .xlsm أو .csv.'), { status: 400 }));
  }
});

// ── Upload Endpoints ──────────────────────────────────────────
app.post('/api/upload', adminAuthenticate, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    if (!isAllowedImageBuffer(req.file)) return res.status(400).json({ error: 'Invalid image content' });
    const altText = resolveImageAlt(req.body, req.file);
    const uploadType = req.query.type || req.body.type;
    const uniqueSuffix = crypto.randomBytes(6).toString('hex');
    if (uploadType === 'product') {
      const artwork = await getProductArtwork();
      if (artwork.excludesBytes(req.file.buffer)) return res.status(400).json({ error: BANNER_IMAGE_ERROR });
      const framed = await frameUploadedProductImage(req.file.buffer);
      return res.json({ id: uniqueSuffix, ...framed, thumbnailUrl: framed.url, altText });
    }
    const optimized = await optimizeImage(req.file, uploadType);
    const fileName = `${slugifyFileName(altText)}-${uniqueSuffix}.${optimized.extension}`;
    
    // Save file to the uploads directory
    const uploadPath = path.join(__dirname, 'uploads', fileName);
    fs.writeFileSync(uploadPath, optimized.data);
    
    const imageUrl = `/uploads/${fileName}`;

    res.json({
      id: uniqueSuffix,
      url: imageUrl,
      thumbnailUrl: imageUrl,
      altText,
      width: optimized.width,
      height: optimized.height,
      size: optimized.size
    });
  } catch(e) {
    if (e instanceof FrameSourceError) return res.status(400).json({ error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/upload-multiple', adminAuthenticate, upload.array('images', 10), async (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'No files uploaded' });
  try {
    const urls = [];
    for (const file of req.files) {
      if (!isAllowedImageBuffer(file)) return res.status(400).json({ error: 'Invalid image content' });
      const altText = resolveImageAlt(req.body, file);
      const optimized = await optimizeImage(file);
      const uniqueSuffix = crypto.randomBytes(6).toString('hex');
      const fileName = `${slugifyFileName(altText)}-${uniqueSuffix}.${optimized.extension}`;
      
      // Save file to the uploads directory
      const uploadPath = path.join(__dirname, 'uploads', fileName);
      fs.writeFileSync(uploadPath, optimized.data);
      
      urls.push(`/uploads/${fileName}`);
    }
    res.json({ urls });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/images/:id/meta', (req, res) => {
  res.status(404).json({ error: 'Legacy ImageStore is deprecated. Please use /uploads/' });
});

// Reusable placeholder SVG for missing/broken images
const PLACEHOLDER_SVG = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="0 0 400 400"><rect width="400" height="400" fill="#f1f5f9"/><rect x="140" y="130" width="120" height="100" rx="8" fill="#cbd5e1"/><circle cx="170" cy="155" r="12" fill="#94a3b8"/><polygon points="140,230 185,175 215,205 240,185 260,230" fill="#94a3b8"/><text x="200" y="270" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#94a3b8">صورة غير متاحة</text></svg>`);

app.get('/api/images/:id/thumb', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.send(PLACEHOLDER_SVG);
});

app.get('/api/images/:id', (req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.send(PLACEHOLDER_SVG);
});

// ── AI Endpoints ──────────────────────────────────────────────
function generateMockFAQs(productTitle) {
  const title = productTitle || 'المنتج';
  const titleLower = title.toLowerCase();
  
  let faqs = [];

  if (titleLower.includes('magnesium') || titleLower.includes('مغنيسيوم')) {
    faqs = [
      {
        question_ar: `ما هي الفوائد الأساسية لمكمل ${title}؟`,
        question_en: `What are the primary benefits of ${title}?`,
        answer_ar: "سترات المغنيسيوم تدعم صحة العضلات والأعصاب، وتساعد في إنتاج الطاقة الخلوية، وتقليل التشنجات والشد العضلي، بالإضافة إلى تحسين جودة النوم ومكافحة الأرق والقلق.",
        answer_en: "Magnesium Citrate supports muscle and nerve health, assists in cellular energy production, reduces muscle cramps and spasms, and improves sleep quality while fighting insomnia and anxiety."
      },
      {
        question_ar: "ما هي الجرعة وطريقة الاستخدام المثالية؟",
        question_en: "What is the recommended dosage and best time to use?",
        answer_ar: "يوصى بتناول قرص واحد (200 ملجم) يومياً مع الوجبة وكوب كامل من الماء، ويفضل تناوله مساءً للمساعدة على استرخاء العضلات وتحسين النوم.",
        answer_en: "It is recommended to take one tablet (200 mg) daily with a meal and a full glass of water, preferably in the evening to help relax muscles and promote better sleep."
      },
      {
        question_ar: "هل هذا المنتج أصلي وكيف يتم تخزينه؟",
        question_en: "Is this product authentic and how should it be stored?",
        answer_ar: "نعم، المنتج أصلي 100% ومستورد من Now Foods الأمريكية. يحفظ في مكان بارد وجاف بعد الفتح، بعيداً عن متناول الأطفال.",
        answer_en: "Yes, this product is 100% authentic and imported from Now Foods USA. Store in a cool, dry place after opening, out of reach of children."
      }
    ];
  } else if (titleLower.includes('omega') || titleLower.includes('أوميجا') || titleLower.includes('سمك') || titleLower.includes('fish oil')) {
    faqs = [
      {
        question_ar: `ما هي فوائد تناول ${title}؟`,
        question_en: `What are the key benefits of taking ${title}?`,
        answer_ar: "أوميجا 3 تدعم صحة القلب والأوعية الدموية، تساعد في خفض الكوليسترول والدهون الثلاثية الضارة، وتحسن التركيز والوظائف الإدراكية والذاكرة، كما تدعم صحة المفاصل وتقلل الالتهابات.",
        answer_en: "Omega-3 supports cardiovascular and heart health, helps lower bad cholesterol and triglycerides, improves focus and cognitive memory functions, and supports joint health by reducing inflammation."
      },
      {
        question_ar: "متى يفضل تناوله وهل يترك طعماً شبيهاً بالسمك؟",
        question_en: "When should I take it and does it leave a fishy aftertaste?",
        answer_ar: "يفضل تناول كبسولة واحدة يومياً مع وجبة رئيسية تحتوي على دهون (مثل الغداء). الكبسولات مغلفة بتقنية تمنع التحلل في المعدة، مما يمنع التجشؤ برائحة السمك تماماً.",
        answer_en: "It is best to take one capsule daily with a fat-containing meal (like lunch). The capsules are enterically coated, which prevents them from dissolving in the stomach, completely avoiding any fishy aftertaste or burps."
      },
      {
        question_ar: "هل هو أصلي ومناسب للجميع؟",
        question_en: "Is it authentic and safe for everyone?",
        answer_ar: "نعم، المنتج أصلي 100% ومستخلص من زيت سمك نقي وخالي من المعادن الثقيلة كالزئبق. يجب استشارة الطبيب في حالات الحمل أو الرضاعة أو تناول مسيلات الدم.",
        answer_en: "Yes, it is 100% authentic and extracted from pure fish oil, molecularly distilled to be free from heavy metals like mercury. Consult a doctor if pregnant, nursing, or taking blood thinners."
      }
    ];
  } else if (titleLower.includes('vitamin d') || titleLower.includes('فيتامين د') || titleLower.includes('d3') || titleLower.includes('د٣')) {
    faqs = [
      {
        question_ar: `لماذا أحتاج مكمل ${title}؟`,
        question_en: `Why do I need ${title} supplement?`,
        answer_ar: "فيتامين د3 ضروري لامتصاص الكالسيوم والفوسفور بشكل سليم، مما يقوي العظام والأسنان، ويعزز جهاز المناعة، ويحسن النشاط البدني والمزاج العام.",
        answer_en: "Vitamin D3 is essential for the proper absorption of calcium and phosphorus, which strengthens bones and teeth, boosts the immune system, and improves physical energy and mood."
      },
      {
        question_ar: "ما هي الجرعة الصحيحة وكيف يتم تناولها لامتصاص أقصى؟",
        question_en: "What is the correct dosage and how to maximize its absorption?",
        answer_ar: "تناول كبسولة واحدة يومياً، ويفضل تناولها بعد وجبة دسمة تحتوي على دهون صحية (مثل زيت الزيتون أو المكسرات) لأن فيتامين د3 يذوب في الدهون لامتصاصه الأمثل.",
        answer_en: "Take one capsule daily, preferably after a meal containing healthy fats (such as olive oil or nuts) because Vitamin D3 is fat-soluble and requires fats for optimal absorption."
      },
      {
        question_ar: "هل المنتج مستورد وأصلي؟",
        question_en: "Is the product imported and authentic?",
        answer_ar: "نعم، المنتج مستورد وأصلي 100% ومصنع وفقاً لأعلى معايير الجودة العالمية وممارسات التصنيع الجيد (GMP).",
        answer_en: "Yes, the product is 100% imported and authentic, manufactured in accordance with strict international quality standards and Good Manufacturing Practices (GMP)."
      }
    ];
  } else {
    faqs = [
      {
        question_ar: `ما هي الميزات والفوائد الرئيسية لمنتج ${title}؟`,
        question_en: `What are the key features and benefits of ${title}?`,
        answer_ar: "يتميز هذا المنتج بتركيبته النقية وفعاليته العالية التي تدعم الصحة العامة والحيوية اليومية، ومصنوع من مكونات عالية الجودة لتقديم الدعم الأمثل للجسم.",
        answer_en: "This product is distinguished by its pure formula and high efficacy, supporting general health and daily vitality. It is crafted from high-quality ingredients to deliver optimal body support."
      },
      {
        question_ar: "ما هي طريقة الاستخدام والجرعة اليومية الموصى بها؟",
        question_en: "What is the recommended daily dosage and usage instructions?",
        answer_ar: "يوصى بتناول حصة واحدة يومياً مع كوب كبير من الماء، ويفضل الالتزام بموعد ثابت يومياً لضمان تحقيق أفضل النتائج والاستفادة القصوى.",
        answer_en: "It is recommended to take one serving daily with a large glass of water, preferably at a consistent time each day to ensure the best results and maximum benefit."
      },
      {
        question_ar: "هل هذا المنتج أصلي وهل يحتوي على مسببات للحساسية؟",
        question_en: "Is this product authentic and does it contain allergens?",
        answer_ar: "نعم، المنتج أصلي 100% ومضمون الجودة. تركيبته خالية من الجلوتين، الصويا، الألبان، والمكونات المعدلة وراثياً لضمان سلامته وملائمته لمختلف الأنظمة الغذائية.",
        answer_en: "Yes, this product is 100% authentic with guaranteed quality. The formula is free from gluten, soy, dairy, and GMOs to ensure safety and suitability for various dietary needs."
      }
    ];
  }

  return JSON.stringify(faqs);
}

// ── OpenRouter Model Rotation ───────────────────────────
// Rotating list of models (prioritizing user's requested free models, then paid fallbacks).
const OR_FREE_MODELS = [
  'openai/gpt-oss-120b:free',
  'openai/gpt-oss-20b:free',
  'google/gemini-2.5-flash',
  'meta-llama/llama-3.1-8b-instruct'
];
let orModelIndex = 0; // Shared rotation index across all callers

// Robust JSON parser for AI outputs
function parseAIJSON(str) {
  if (typeof str !== 'string') return {};
  let cleaned = str.trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (match) cleaned = match[0];
  cleaned = cleaned.replace(/\\(?!["\\\/bfnrt]|u[0-9a-fA-F]{4})/g, '\\\\');

  let insideQuote = false;
  let result = '';
  for (let i = 0; i < cleaned.length; i++) {
    const char = cleaned[i];
    const isEscaped = i > 0 && cleaned[i - 1] === '\\' && (i < 2 || cleaned[i - 2] !== '\\');

    if (char === '"' && !isEscaped) {
      insideQuote = !insideQuote;
      result += char;
    } else if (insideQuote) {
      if (char === '\n') result += '\\n';
      else if (char === '\r') result += '\\r';
      else if (char === '\t') result += '\\t';
      else result += char;
    } else {
      result += char;
    }
  }

  return JSON.parse(result);
}

// Reusable SEO generator with OpenRouter or APIFreeLLM
// Reusable AI query function with fallback, key rotation, and request timeout
// Centralized fetch function for APIFreeLLM with automatic retry and rate-limit handling
async function fetchAPIFreeLLMWithRetry(prompt, keysToTry) {
  let lastError = null;
  const rateLimitTimes = [];

  for (const key of keysToTry) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000); // 60s timeout
    try {
      console.log(`[APIFreeLLM] Requesting APIFreeLLM with key: ${key.slice(0, 10)}...`);
      const response = await fetch('https://apifreellm.com/api/v1/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${key}`
        },
        body: JSON.stringify({
          message: prompt,
          model: 'apifreellm'
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const responseText = await response.text();
      let data = null;
      try {
        data = JSON.parse(responseText);
      } catch (e) {}

      const isRateLimit = response.status === 429 || 
                          (data && (data.code === 429 || (data.error && typeof data.error === 'string' && data.error.toLowerCase().includes('rate limit'))));

      const isServerError = [502, 503, 504].includes(response.status);

      if (isRateLimit) {
        let retryAfter = 18;
        if (data && typeof data.retryAfter === 'number') {
          retryAfter = data.retryAfter;
        } else if (data && data.error && typeof data.error === 'string') {
          const match = data.error.match(/wait (\d+) second/i);
          if (match) retryAfter = parseInt(match[1], 10);
        }
        console.warn(`[APIFreeLLM] Key ${key.slice(0, 10)}... rate limited. retryAfter: ${retryAfter}s`);
        rateLimitTimes.push({ key, retryAfter });
        lastError = new Error(data?.error || `Rate limit exceeded. Please wait ${retryAfter} seconds.`);
        continue; // Try the next key
      }

      if (isServerError) {
        console.warn(`[APIFreeLLM] Key ${key.slice(0, 10)}... returned server error ${response.status}. Retrying next key...`);
        lastError = new Error(`APIFreeLLM server error ${response.status}: ${responseText}`);
        rateLimitTimes.push({ key, retryAfter: 3 });
        continue;
      }

      if (!response.ok) {
        throw new Error(`APIFreeLLM status ${response.status}: ${responseText}`);
      }

      if (data && data.success && data.response) {
        return data.response;
      } else {
        const errMsg = data ? (data.message || data.error || JSON.stringify(data)) : 'success=false';
        throw new Error(errMsg);
      }
    } catch (err) {
      clearTimeout(timeoutId);
      console.warn(`[APIFreeLLM] Key ${key.slice(0, 10)}... failed:`, err.message);
      lastError = err;
    }
  }

  // If all keys failed, and any of them were due to rate limit or server error, let's wait and retry!
  if (rateLimitTimes.length > 0) {
    rateLimitTimes.sort((a, b) => a.retryAfter - b.retryAfter);
    const bestChoice = rateLimitTimes[0];
    
    console.warn(`[APIFreeLLM] All keys failed/rate-limited. Best key to retry is ${bestChoice.key.slice(0, 10)}... in ${bestChoice.retryAfter}s. Waiting...`);
    await new Promise(resolve => setTimeout(resolve, (bestChoice.retryAfter + 1.5) * 1000));
    
    const key = bestChoice.key;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 60000);
    try {
      console.log(`[APIFreeLLM] Retrying APIFreeLLM with key: ${key.slice(0, 10)}...`);
      const response = await fetch('https://apifreellm.com/api/v1/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${key}`
        },
        body: JSON.stringify({
          message: prompt,
          model: 'apifreellm'
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const responseText = await response.text();
      let data = null;
      try {
        data = JSON.parse(responseText);
      } catch (e) {}

      if (!response.ok) {
        throw new Error(`APIFreeLLM status ${response.status}: ${responseText}`);
      }

      if (data && data.success && data.response) {
        return data.response;
      } else {
        const errMsg = data ? (data.message || data.error || JSON.stringify(data)) : 'success=false';
        throw new Error(errMsg);
      }
    } catch (err) {
      clearTimeout(timeoutId);
      console.error(`[APIFreeLLM] Retry failed:`, err.message);
      throw err;
    }
  }

  throw lastError || new Error('APIFreeLLM query failed');
}

async function queryAI(prompt, maxTokens = 2000, provider = 'openrouter') {
  if (provider === 'apifree') {
    const keysToTry = [];
    const envKey = process.env.APIFREE_API_KEY || '';
    if (envKey) keysToTry.push(envKey);
    if (keysToTry.length === 0) throw new Error('APIFREE_API_KEY is not configured');
    return await fetchAPIFreeLLMWithRetry(prompt, keysToTry);
  } else {
    // OpenRouter
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) throw new Error('OPENROUTER_API_KEY is not defined');

    let lastError = null;
    const maxAttempts = OR_FREE_MODELS.length * 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const modelName = OR_FREE_MODELS[orModelIndex];
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 60000); // 60 seconds timeout
      try {
        console.log(`[queryAI] Requesting OpenRouter model: ${modelName} (Attempt ${attempt}/${maxAttempts})...`);
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://the-vitahub.com',
            'X-Title': 'The VitaHub Auto SEO'
          },
          body: JSON.stringify({
            model: modelName,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0.3,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' }
          }),
          signal: controller.signal
        });

        clearTimeout(timeoutId);

        if (response.status === 429) {
          await response.text();
          console.warn(`[queryAI] Model "${modelName}" 429. Switching...`);
          orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
          await new Promise(resolve => setTimeout(resolve, 3000));
          continue;
        }

        if (!response.ok) {
          const errText = await response.text();
          console.warn(`[queryAI] Model "${modelName}" status ${response.status}: ${errText}. Switching...`);
          orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
          await new Promise(resolve => setTimeout(resolve, 2000));
          continue;
        }

        const data = await response.json();
        const content = data.choices?.[0]?.message?.content;
        if (content) {
          return content;
        } else {
          throw new Error('Empty choices returned from OpenRouter');
        }
      } catch (err) {
        clearTimeout(timeoutId);
        console.warn(`[queryAI] OpenRouter attempt ${attempt} failed:`, err.message);
        lastError = err;
        orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
    throw lastError || new Error('OpenRouter query failed');
  }
}

// Reusable SEO generator with OpenRouter or APIFreeLLM
async function generateAndSaveProductSEO(productId, force = false, provider = 'openrouter') {
  try {
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { brand: true, category: true }
    });

    if (!product) {
      console.log(`[SEO Background Worker] Product ${productId} not found.`);
      return { success: false, error: 'Product not found' };
    }

    // Only update if it doesn't already have detailed descriptions
    const hasDetailedDesc = product.desc && product.desc.length > 200;
    if (hasDetailedDesc && !force) {
      console.log(`[SEO Background Worker] Product ${product.title} already has detailed description. Skipping.`);
      return { success: true, skipped: true };
    }

    const brandName = product.brand?.name || 'The VitaHub';
    const categoryName = product.category?.name || 'فيتامينات ومكملات';

    console.log(`[SEO Background Worker] Generating SEO content for: "${product.title}" (${brandName}) using ${provider}...`);

    // Call 1: Product Descriptions, Usage, Ingredients, Warnings, FAQs
    const prompt1 = `أنت خبير محتوى محترف وعالم صيدلة سريرية متخصص في المكملات والمنتجات الصحية في مصر.
مهمتك هي كتابة محتوى متكامل، غني وعالي الجودة، ومتوافق تماماً مع محركات البحث (SEO) باللغة العربية لمنتج مكمل غذائي.
- اسم المنتج: ${product.title}
- الماركة: ${brandName}
- القسم: ${categoryName}

يجب عليك إرجاع كائن JSON فقط بدون أي نصوص خارجية وبدقة علمية تامة بالهيكل التالي:
{
  "desc": "وصف تفصيلي كامل ومقنع باللغة العربية يتجاوز 350 كلمة، يشرح الفوائد والمكونات ودواعي الاستخدام وكيف يساعد العميل بالتفصيل، ولماذا الشراء من The VitaHub هو الأفضل.",
  "descEn": "Detailed professional description in English exceeding 350 words.",
  "usage": "طريقة الاستخدام والجرعات الموصى بها بالتفصيل باللغة العربية.",
  "usageEn": "Detailed usage and dosage instructions in English.",
  "ingredients": "المكونات بالتفصيل باللغة العربية.",
  "ingredientsEn": "Detailed ingredients list in English.",
  "warnings": "المحاذير الطبية وموانع الاستعمال باللغة العربية.",
  "warningsEn": "Medical warnings and precautions in English.",
  "faqs": [
    {
      "question_ar": "سؤال شائع 1 بالعربية؟",
      "answer_ar": "إجابة احترافية 1 بالعربية.",
      "question_en": "Question 1 in English?",
      "answer_en": "Professional answer 1 in English."
    },
    {
      "question_ar": "سؤال شائع 2 بالعربية؟",
      "answer_ar": "إجابة احترافية 2 بالعربية.",
      "question_en": "Question 2 in English?",
      "answer_en": "Professional answer 2 in English."
    },
    {
      "question_ar": "سؤال شائع 3 بالعربية؟",
      "answer_ar": "إجابة احترافية 3 بالعربية.",
      "question_en": "Question 3 in English?",
      "answer_en": "Professional answer 3 in English."
    }
  ]
}`;

    console.log(`[SEO Background Worker] Generating Part 1 (Content)...`);
    const content1 = await queryAI(prompt1, 2500, provider);
    const dataPart1 = parseAIJSON(content1);

    // Wait 2 seconds to avoid rate limits
    await new Promise(resolve => setTimeout(resolve, 2000));

    // Call 2: Keywords and Meta descriptions matching user's custom SEO prompt
    const prompt2 = `أنت خبير SEO متخصص في المتاجر الإلكترونية التي تبيع الفيتامينات والمكملات الغذائية. أريد منك إنشاء قائمة شاملة من الكلمات المفتاحية (SEO Keywords) لمنتج مكمل غذائي.

التعليمات:
* أنشئ من 200 إلى 500 كلمة مفتاحية.
* اكتب الكلمات المفتاحية بالعربية والإنجليزية معًا بداخل حقل "seoKeywords" بفاصلة عربية "،".
* أضف جميع أشكال اسم المنتج والعلامة التجارية.
* أضف الكلمات المفتاحية المتعلقة بالفوائد المحتملة للمنتج بطريقة متوافقة مع سياسات Google.
* أضف الكلمات المفتاحية المتعلقة بالاستخدامات العامة والصحة والعافية.
* أضف كلمات البحث التجارية مثل: شراء، سعر، أفضل، أصلي، مستورد.
* أضف الكلمات المفتاحية الخاصة بالمكونات النشطة.
* أضف الكلمات المفتاحية الخاصة بالفئة (فيتامينات، مكملات، أعشاب، بروبيوتيك، معادن، إلخ).
* أضف الكلمات المفتاحية الخاصة بالجمهور المستهدف (رجال، نساء، أطفال، رياضيين، كبار السن).
* أضف الكلمات المفتاحية الخاصة بالجودة مثل: Non GMO، Gluten Free، Vegan، Organic، Made in USA.
* أضف الكلمات المفتاحية الخاصة بالدعم الصحي بصيغة "دعم" فقط، وتجنب الادعاءات الطبية أو العلاجية.
* لا تكرر الكلمات المفتاحية نفسها.
* افصل جميع الكلمات المفتاحية بفاصلة عربية "،".
* اجعل الناتج جاهزًا للنسخ واللصق في SEO.

بيانات المنتج لدمجها:
- اسم المنتج: ${product.title}
- العلامة التجارية: ${brandName}
- الفئة: ${categoryName}

يجب عليك إرجاع كائن JSON فقط بالهيكل التالي بدقة ودون أي كلام خارجي على الإطلاق:
{
  "seoKeywords": "قائمة من 200 إلى 500 كلمة مفتاحية SEO بالعربية والإنجليزية معًا مفصولة بفاصلة عربية '،'.",
  "seoKeywordsEn": "قائمة من 200 إلى 500 كلمة مفتاحية SEO بالعربية والإنجليزية معًا مفصولة بفاصلة عربية '،'.",
  "seoDesc": "وصف ميتا للبحث بالعربية مقنع وجذاب ويشجع على الشراء (بين 150 و 220 حرفاً) مع ذكر اسم المتجر The VitaHub بشكل طبيعي.",
  "seoDescEn": "Meta description in English for Google search (150-220 characters) naturally mentioning the store name The VitaHub."
}`;

    console.log(`[SEO Background Worker] Generating Part 2 (Keywords & Meta)...`);
    const content2 = await queryAI(prompt2, 2000, provider);
    const dataPart2 = parseAIJSON(content2);

    await prisma.product.update({
      where: { id: productId },
      data: {
        desc: dataPart1.desc || product.desc,
        descEn: dataPart1.descEn || product.descEn,
        usage: dataPart1.usage || product.usage,
        usageEn: dataPart1.usageEn || product.usageEn,
        ingredients: dataPart1.ingredients || product.ingredients,
        ingredientsEn: dataPart1.ingredientsEn || product.ingredientsEn,
        warnings: dataPart1.warnings || product.warnings,
        warningsEn: dataPart1.warningsEn || product.warningsEn,
        seoKeywords: dataPart2.seoKeywords || product.seoKeywords,
        seoKeywordsEn: dataPart2.seoKeywordsEn || product.seoKeywordsEn,
        seoDesc: dataPart2.seoDesc || product.seoDesc,
        seoDescEn: dataPart2.seoDescEn || product.seoDescEn,
        faqs: typeof dataPart1.faqs === 'object' ? JSON.stringify(dataPart1.faqs) : dataPart1.faqs || product.faqs
      }
    });

    console.log(`[SEO Background Worker] Successfully updated product ${productId} SEO content.`);
    return { success: true };

  } catch (error) {
    console.error(`[SEO Background Worker] Error updating product ${productId}:`, error.message);
    throw error;
  }
}

const seoQueue = [];
let seoQueueProcessing = false;

function addToSeoQueue(productId) {
  // Automatic SEO update is disabled by user request
  return;
}

function triggerSeoQueueProcessing() {
  if (seoQueueProcessing) return;
  seoQueueProcessing = true;
  
  (async () => {
    while (seoQueue.length > 0) {
      const productId = seoQueue.shift();
      try {
        console.log(`[SEO Queue] Processing product ${productId} (${seoQueue.length} remaining)...`);
        await generateAndSaveProductSEO(productId);
        await new Promise(resolve => setTimeout(resolve, 3000));
      } catch (err) {
        console.error(`[SEO Queue] Failed to process product ${productId}:`, err.message);
        await new Promise(resolve => setTimeout(resolve, 5000));
      }
    }
    seoQueueProcessing = false;
    console.log(`[SEO Queue] Finished processing all products in queue.`);
  })();
}


async function translateViaGoogleChunks(text, from = 'en', to = 'ar') {
  const chunks = splitTranslationText(String(text || '').trim());
  const out = [];
  for (const c of chunks) {
    out.push(await translateChunk(c, from, to));
  }
  return out.join('\n').trim();
}

// ── Product SEO Auditor & Optimizer Routes ─────────────────────
app.get(['/api/admin/seo-auditor/settings', '/api/admin/seo-optimizer/settings'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const settings = await resolveSeoSettings(prisma);
    res.json(getMaskedSeoSettings(settings));
  } catch (error) {
    sendSafeError(res, error, 'تعذر جلب إعدادات محرك البحث المفتوح لـ SEO.');
  }
});

app.post(['/api/admin/seo-auditor/settings', '/api/admin/seo-optimizer/settings'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const payload = req.body || {};
    const validCountries = new Set(['eg', 'sa', 'ae', 'kw', 'jo', 'us', 'gb']);

    for (const key of SEO_SETTING_KEYS) {
      if (payload[key] === undefined || payload[key] === null) continue;
      if (key === 'seo_search_country') {
        const country = String(payload[key]).trim().toLowerCase();
        if (!validCountries.has(country)) {
          return res.status(400).json({ error: 'الدولة المستهدفة للبحث غير مدعومة.' });
        }
        await setSetting(prisma, key, country);
      } else {
        const boolVal = payload[key] === true || String(payload[key]).toLowerCase() === 'true' ? 'true' : 'false';
        await setSetting(prisma, key, boolVal);
      }
    }

    const updated = await resolveSeoSettings(prisma);
    res.json({ success: true, message: 'تم حفظ إعدادات البحث في Google والمصادر المفتوحة بنجاح.', settings: getMaskedSeoSettings(updated) });
  } catch (error) {
    sendSafeError(res, error, 'تعذر حفظ إعدادات البحث.');
  }
});

app.post(['/api/admin/seo-auditor/scan', '/api/admin/seo-optimizer/scan'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const products = await prisma.product.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        category: { select: { id: true, name: true, nameEn: true } },
        brand: { select: { id: true, name: true, nameEn: true } },
      },
    });
    const audit = runCatalogSeoAudit(products, SITE_URL);
    res.json(audit);
  } catch (error) {
    sendSafeError(res, error, 'تعذر تنفيذ الفحص الشامل لـ SEO المنتجات.');
  }
});

app.post(['/api/admin/seo-auditor/suggest', '/api/admin/seo-optimizer/suggest'], adminAuthenticate, adminLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const requestedIds = Array.isArray(req.body?.productIds)
      ? req.body.productIds.map((id) => String(id).trim()).filter(Boolean).slice(0, 10)
      : [];

    if (requestedIds.length === 0) {
      return res.status(400).json({ error: 'حدد منتجاً واحداً على الأقل لإنشاء اقتراحات SEO.' });
    }

    const [allProducts, blogs, settings] = await Promise.all([
      prisma.product.findMany({
        orderBy: { createdAt: 'desc' },
        include: {
          category: { select: { id: true, name: true, nameEn: true } },
          brand: { select: { id: true, name: true, nameEn: true } },
        },
      }),
      prisma.blog.findMany({ select: { id: true, title: true, category: true } }),
      resolveSeoSettings(prisma),
    ]);

    const customUrlsText = normalizeString(req.body?.customUrlsText, 1200);
    const audit = runCatalogSeoAudit(allProducts, SITE_URL);
    const auditById = new Map(audit.results.map((r) => [r.id, r]));
    const productById = new Map(allProducts.map((p) => [p.id, p]));

    const suggestions = [];
    for (const id of requestedIds) {
      const product = productById.get(id);
      const auditItem = auditById.get(id);
      if (!product || !auditItem) continue;

      const generated = await generateSeoSuggestionForProduct(product, auditItem, settings, {
        customUrlsText,
        blogs,
        siteUrl: SITE_URL,
      });
      const enriched = await enrichAuditorSuggestion(generated, product, auditItem, settings, translateViaGoogleChunks);
      suggestions.push(enriched);
    }

    res.json({
      count: suggestions.length,
      searchMode: 'google_open_search',
      suggestions,
    });
  } catch (error) {
    sendSafeError(res, error, 'تعذر توليد اقتراحات SEO للمنتجات المحددة.');
  }
});

app.post(['/api/admin/seo-auditor/apply', '/api/admin/seo-optimizer/apply'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const approvals = Array.isArray(req.body?.approvals) ? req.body.approvals.slice(0, 50) : [];
    if (approvals.length === 0) {
      return res.status(400).json({ error: 'لا توجد تعديلات معتمدة للحفظ.' });
    }

    const result = await applyApprovedSeoChanges(prisma, approvals, req.user, req.ip);

    if (result.applied.length > 0) {
      invalidateCatalogCache();
      for (const item of result.applied.slice(0, 10)) {
        notifyGoogleIndexing(`${SITE_URL}/product/${item.productId}`, 'URL_UPDATED');
      }
    }

    res.json(result);
  } catch (error) {
    sendSafeError(res, error, 'تعذر حفظ تعديلات SEO المعتمدة.');
  }
});

app.get(['/api/admin/seo-auditor/history', '/api/admin/seo-optimizer/history'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const limit = parsePositiveInt(req.query.limit, 60, 200);
    const history = await getSeoModificationHistory(prisma, limit);
    res.json({ history });
  } catch (error) {
    sendSafeError(res, error, 'تعذر جلب سجل تعديلات SEO.');
  }
});

app.post(['/api/admin/seo-auditor/rollback/:logId', '/api/admin/seo-optimizer/rollback/:logId'], adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const restored = await rollbackSeoModification(prisma, req.params.logId, req.user, req.ip);
    invalidateCatalogCache();
    notifyGoogleIndexing(`${SITE_URL}/product/${restored.productId}`, 'URL_UPDATED');
    res.json({ success: true, message: 'تمت استعادة بيانات SEO القديمة بنجاح.', ...restored });
  } catch (error) {
    sendSafeError(res, error, error.message || 'تعذر استرجاع البيانات القديمة.');
  }
});

app.post(['/api/admin/products/open-autofill', '/api/admin/seo-optimizer/product-autofill'], adminAuthenticate, adminLimiter, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const title = normalizeString(req.body?.title, 250);
    const titleEn = normalizeString(req.body?.titleEn, 250);
    if (!title && !titleEn) {
      return res.status(400).json({ error: 'يرجى إدخال اسم المنتج بالعربية أو الإنجليزية أولاً.' });
    }

    const brandId = normalizeString(req.body?.brandId, 80);
    const categoryId = normalizeString(req.body?.categoryId, 80);
    const productId = normalizeString(req.body?.productId, 80);
    const rawBarcode = normalizeString(req.body?.barcode, 40);
    const barcode = normalizeBarcode(rawBarcode);
    if (rawBarcode && !barcode) {
      return res.status(400).json({ error: 'الباركود غير صالح. راجع الأرقام المطبوعة على العبوة.' });
    }

    const [brandRow, categoryRow, existingProduct, settings] = await Promise.all([
      brandId ? prisma.brand.findUnique({ where: { id: brandId }, select: { id: true, name: true, nameEn: true } }) : Promise.resolve(null),
      categoryId ? prisma.category.findUnique({ where: { id: categoryId }, select: { id: true, name: true, nameEn: true } }) : Promise.resolve(null),
      productId
        ? prisma.product.findUnique({
            where: { id: productId },
            include: {
              brand: { select: { id: true, name: true, nameEn: true } },
              category: { select: { id: true, name: true, nameEn: true } },
            },
          })
        : Promise.resolve(null),
      resolveSeoSettings(prisma),
    ]);

    const result = await autofillProductFromOpenSearch({
      title,
      titleEn,
      barcode,
      brandName: normalizeString(req.body?.brandName, 120) || brandRow?.nameEn || brandRow?.name || existingProduct?.brand?.nameEn || existingProduct?.brand?.name || '',
      categoryName: normalizeString(req.body?.categoryName, 120) || categoryRow?.name || existingProduct?.category?.name || '',
      price: req.body?.price,
      existingProduct,
      settings,
      translateFn: translateViaGoogleChunks,
    });

    res.json(result);
  } catch (error) {
    sendSafeError(res, error, 'تعذر إكمال بيانات المنتج من بحث Google والمصادر المفتوحة.');
  }
});

app.post('/api/admin/products/:id/generate-seo', adminAuthenticate, async (req, res) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: {
        brand: { select: { id: true, name: true, nameEn: true } },
        category: { select: { id: true, name: true, nameEn: true } },
      },
    });
    if (!product) return res.status(404).json({ error: 'المنتج غير موجود' });

    const settings = await resolveSeoSettings(prisma);
    const auditItem = auditSingleProduct(
      product,
      { titleCounts: new Map(), seoTitleCounts: new Map(), seoDescCounts: new Map(), descCounts: new Map() },
      [],
      SITE_URL
    );
    const generated = await generateSeoSuggestionForProduct(product, auditItem, settings);

    const updated = await prisma.product.update({
      where: { id: product.id },
      data: {
        seoTitle: generated.suggestion.seoTitle || undefined,
        seoTitleEn: generated.suggestion.seoTitleEn || undefined,
        seoDesc: generated.suggestion.seoDesc || undefined,
        seoDescEn: generated.suggestion.seoDescEn || undefined,
        seoKeywords: generated.suggestion.seoKeywords || undefined,
        seoKeywordsEn: generated.suggestion.seoKeywordsEn || undefined,
        imageAlt: generated.suggestion.imageAlt || undefined,
      },
    });
    invalidateCatalogCache();
    notifyGoogleIndexing(`${SITE_URL}/product/${getProductUrlParam(updated)}`, 'URL_UPDATED');
    res.json({
      success: true,
      searchMode: 'google_open_search',
      sourcesUsed: generated.sourcesUsed,
      product: updated,
    });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء إنشاء بيانات تحسين محركات البحث');
  }
});

app.get('/api/admin/indexing/logs', adminAuthenticate, async (req, res) => {
  try {
    const logs = await prisma.indexingLog.findMany({
      take: 50,
      orderBy: { createdAt: 'desc' }
    });
    res.json(logs);
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/admin/indexing/submit', adminAuthenticate, async (req, res) => {
  const { url, type } = req.body;
  if (!url) return res.status(400).json({ error: 'URL is required' });
  try {
    const result = await notifyGoogleIndexing(url, type || 'URL_UPDATED');
    res.json({ success: true, result });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/ai/generate', adminAuthenticate, adminLimiter, async (req, res) => {
  const systemMessage = req.body.messages?.find(m => m.role === 'system')?.content || '';
  const isFAQRequest = systemMessage.includes('الأسئلة الشائعة') || systemMessage.includes('FAQs');

  const fallbackHandler = () => {
    console.log('[AI Fallback] Using mock generator for FAQs.');
    const userMessage = req.body.messages?.find(m => m.role === 'user')?.content || '';
    let productTitle = '';
    const titleMatch = userMessage.match(/اسم المنتج:\n([^\n]+)/);
    if (titleMatch) {
      productTitle = titleMatch[1].trim();
    } else {
      productTitle = userMessage.split('\n')[0].replace('اسم المنتج:', '').trim();
    }
    
    // Parse title if it is bilingual JSON format
    if (productTitle.startsWith('{') && productTitle.endsWith('}')) {
      try {
        const parsedTitle = JSON.parse(productTitle);
        productTitle = parsedTitle.ar || parsedTitle.en || productTitle;
      } catch (e) {}
    }

    const mockContent = generateMockFAQs(productTitle);
    return res.json({
      choices: [
        {
          message: {
            role: "assistant",
            content: mockContent
          }
        }
      ]
    });
  };

  // Support Puter AI directly with live Web Search grounding
  const puterKey = process.env.PUTER_API_KEY || '';
  const requestedModel = req.body.model || '';

  if (req.body.provider === 'puter' || (requestedModel.includes('puter') || (!process.env.OPENROUTER_API_KEY && !process.env.GEMINI_API_KEY && puterKey))) {
    try {
      if (!puterKey) throw new Error('Puter API key is missing');
      const messages = req.body.messages || [];
      const formattedMessages = messages.map(m => ({
        role: m.role === 'system' ? 'system' : m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content || ''
      }));

      const response = await fetch('https://api.puter.com/puterai/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${puterKey}`
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: formattedMessages,
          tools: [{ type: 'web_search' }] // Enable Puter web search grounding
        })
      });

      if (response.ok) {
        const data = await response.json();
        return res.json(data);
      } else {
        const errText = await response.text();
        console.warn('Puter API returned error status:', response.status, errText);
      }
    } catch (err) {
      console.warn('[Puter direct call failed, falling back]', err);
    }
  }

  // Support Google Gemini API directly with live Google Search grounding - DISABLED by user request
  /*
  const geminiKey = process.env.GEMINI_API_KEY || '';
  
  if (geminiKey && (req.body.provider === 'gemini' || requestedModel.includes('gemini') || !process.env.OPENROUTER_API_KEY)) {
    try {
      const messages = req.body.messages || [];
      const userMsg = messages.find(m => m.role === 'user')?.content || '';
      const sysMsg = messages.find(m => m.role === 'system')?.content || '';

      const geminiPayload = {
        contents: [
          {
            role: 'user',
            parts: [{ text: userMsg }]
          }
        ],
        tools: [
          {
            google_search: {} // Enables Google Search Grounding for real-time web search!
          }
        ]
      };

      if (sysMsg) {
        geminiPayload.systemInstruction = {
          parts: [{ text: sysMsg }]
        };
      }

      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiKey}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(geminiPayload)
      });

      if (response.ok) {
        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return res.json({
          choices: [
            {
              message: {
                role: 'assistant',
                content: text
              }
            }
          ]
        });
      } else {
        console.warn('Gemini API direct call returned error status:', response.status);
      }
    } catch (err) {
      console.warn('[Gemini direct call failed, trying OpenRouter fallback]', err);
    }
  }
  */

  // Support APIFreeLLM directly
  if (req.body.provider === 'apifree' || requestedModel === 'apifree') {
    try {
      const messages = req.body.messages || [];
      const sysMsg = messages.find(m => m.role === 'system')?.content || '';
      const userMsg = messages.find(m => m.role === 'user')?.content || '';
      let prompt = '';
      if (sysMsg) {
        prompt += `${sysMsg}\n\n`;
      }
      prompt += userMsg;

      const keysToTry = [];
      const envKey = process.env.APIFREE_API_KEY || '';
      if (envKey) keysToTry.push(envKey);
      if (keysToTry.length === 0) throw new Error('APIFREE_API_KEY is not configured');

      const responseText = await fetchAPIFreeLLMWithRetry(prompt, keysToTry);
      return res.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: responseText
            }
          }
        ]
      });
    } catch (err) {
      console.error('[APIFreeLLM call failed]', err);
      if (isFAQRequest) {
        return fallbackHandler();
      }
      return res.status(502).json({ 
        error: { 
          message: "فشل الاتصال بـ APIFreeLLM: " + err.message,
          details: err.message
        } 
      });
    }
  }

  try {
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) return res.status(503).json({ error: 'AI service is not configured' });
    const payload = { ...req.body };
    delete payload.apiKey;
    delete payload.provider;

    // Rotate through free models on rate-limit
    const modelName = payload.model || OR_FREE_MODELS[orModelIndex];
    payload.model = modelName;
    delete payload.models;

    let lastError = null;
    let responseData = null;
    let success = false;
    let lastStatus = 503;
    const maxAttempts = OR_FREE_MODELS.length + 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const currentModel = OR_FREE_MODELS[orModelIndex];
      // If user explicitly sent a model, honor it on first attempt only
      payload.model = (attempt === 1 && modelName !== OR_FREE_MODELS[0]) ? modelName : currentModel;
      try {
        console.log(`[OpenRouter] Requesting model: ${payload.model} (Attempt ${attempt}/${maxAttempts})`);
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify(payload)
        });

        lastStatus = response.status;

        if (response.status === 429) {
          await response.text();
          console.warn(`[OpenRouter] Model "${payload.model}" rate-limited. Switching...`);
          orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
          await new Promise(resolve => setTimeout(resolve, 5000));
          continue;
        }

        const contentType = response.headers.get("content-type");
        if (!contentType || !contentType.includes("application/json")) {
          const textError = await response.text();
          console.warn(`[OpenRouter] Non-JSON from "${payload.model}". Switching...`);
          orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
          await new Promise(resolve => setTimeout(resolve, 3000));
          continue;
        }

        const data = await response.json();
        if (!response.ok) {
          console.warn(`[OpenRouter] Error ${response.status} from "${payload.model}". Switching...`);
          orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
          await new Promise(resolve => setTimeout(resolve, 3000));
          continue;
        }

        responseData = data;
        success = true;
        break;
      } catch (err) {
        console.warn(`[OpenRouter] Attempt ${attempt} failed:`, err.message);
        lastError = err;
        orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
        await new Promise(resolve => setTimeout(resolve, 3000));
      }
    }

    if (!success) {
      console.error('[OpenRouter] All attempts failed. Last error:', lastError);
      if (isFAQRequest) {
        return fallbackHandler();
      }
      return res.status(lastStatus).json({ 
        error: { 
          message: "فشلت محاولات الاتصال بالذكاء الاصطناعي على النموذج المحدد. يرجى المحاولة لاحقاً.",
          details: lastError ? lastError.message : undefined
        } 
      });
    }

    res.json(responseData);
  } catch (error) {
    console.error('AI Proxy Error:', error);
    if (isFAQRequest) {
      return fallbackHandler();
    }
    res.status(503).json({ error: { message: "تعذر الاتصال بخدمة الذكاء الاصطناعي. يرجى المحاولة لاحقاً." } });
  }
});

app.post('/api/ai/bmi-advice', authLimiter, async (req, res) => {
  const { bmi, statusText, height, weight, age, gender, language } = req.body;
  const apiKey = process.env.OPENROUTER_API_KEY || '';
  const puterKey = process.env.PUTER_API_KEY || '';
  if (!apiKey && !puterKey) return res.status(503).json({ error: 'AI service is not configured' });

  const numericBmi = Number(bmi);
  if (!Number.isFinite(numericBmi) || numericBmi <= 0 || numericBmi > 100) {
    return res.status(400).json({ error: 'Invalid BMI value' });
  }

  const isArabic = language !== 'en';
  const systemInstruction = isArabic
    ? 'أنت خبير تغذية ورياضة مصري صريح وموجز جداً. قدم نصيحة احترافية ومختصرة بناءً على مؤشر كتلة الجسم. ممنوع الكلام الكتير أو الجداول. ردك لازم يكون في 5 أسطر فقط كحد أقصى، يشمل: تقييم سريع للحالة، حل للمشكلة إن وجدت، واقتراح لمكمل غذائي واحد مفيد.'
    : 'You are an honest, concise nutritionist. Provide professional, short advice based on the BMI score. No tables, no long explanations. Your response must be in exactly 5 lines max, including: quick status assessment, solution to the problem if any, and suggest one useful supplement.';

  const userMessage = isArabic
    ? `بياناتي: طول ${normalizeString(height, 10)}، وزن ${normalizeString(weight, 10)}، عمر ${normalizeString(age, 10)}، جنس ${gender === 'male' ? 'ذكر' : 'أنثى'}. مؤشر BMI هو ${numericBmi} وحالتي هي ${normalizeString(statusText, 80)}. قولي المختصر المفيد في 5 سطور بالظبط.`
    : `My data: Height ${normalizeString(height, 10)}cm, Weight ${normalizeString(weight, 10)}kg, Age ${normalizeString(age, 10)}, Gender ${gender === 'male' ? 'male' : 'female'}. My BMI is ${numericBmi} and my status is ${normalizeString(statusText, 80)}. Give me the exact summary in 5 lines.`;

  if (puterKey && !apiKey) {
    try {
      const response = await fetch('https://api.puter.com/puterai/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${puterKey}`
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: systemInstruction },
            { role: 'user', content: userMessage }
          ],
          tools: [{ type: 'web_search' }]
        })
      });
      if (response.ok) {
        const data = await response.json();
        const text = data.choices?.[0]?.message?.content || '';
        return res.json({ advice: text });
      }
    } catch (err) {
      console.error('Puter BMI error:', err);
    }
  }

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: OR_FREE_MODELS[orModelIndex],
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: userMessage }
        ]
      })
    });

    const data = await response.json();
    if (response.status === 429) {
      orModelIndex = (orModelIndex + 1) % OR_FREE_MODELS.length;
      return res.status(429).json({ error: 'Rate limited, please retry shortly.' });
    }
    if (!response.ok) return res.status(response.status).json({ error: data.error?.message || 'AI request failed' });
    return res.json({ advice: data.choices?.[0]?.message?.content || '' });
  } catch (error) {
    console.error('BMI AI error:', error);
    return res.status(502).json({ error: 'AI service failed' });
  }
});

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const splitTranslationText = (text, maxLength = 1200) => {
  const chunks = [];
  let remaining = text.trim();

  while (remaining.length > maxLength) {
    let cutIndex = remaining.lastIndexOf('\n', maxLength);
    if (cutIndex < maxLength * 0.5) cutIndex = remaining.lastIndexOf('،', maxLength);
    if (cutIndex < maxLength * 0.5) cutIndex = remaining.lastIndexOf(',', maxLength);
    if (cutIndex < maxLength * 0.5) cutIndex = remaining.lastIndexOf(' ', maxLength);
    if (cutIndex < maxLength * 0.5) cutIndex = maxLength;

    chunks.push(remaining.slice(0, cutIndex).trim());
    remaining = remaining.slice(cutIndex).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
};

const translateChunk = async (text, from = 'ar', to = 'en') => {
  const params = new URLSearchParams({
    client: 'gtx',
    sl: from,
    tl: to,
    dt: 't',
    q: text
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(`https://translate.googleapis.com/translate_a/single?${params.toString()}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Accept': 'application/json,text/plain,*/*'
      }
    });

    if (response.ok) {
      const data = await response.json();
      if (data && data[0]) {
        return data[0]
          .map(segment => segment[0])
          .filter(Boolean)
          .join('');
      }

      return text;
    }

    if (attempt === 3 || ![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(`Google Translate API error: ${response.status}`);
    }

    await wait(400 * attempt);
  }

  return text;
};

app.post('/api/translate', adminAuthenticate, adminLimiter, async (req, res) => {
  const { text, from = 'ar', to = 'en' } = req.body;
  const cleaned = typeof text === 'string' ? text.trim() : '';
  if (!cleaned) return res.status(400).json({ error: 'Text is required' });

  try {
    const translatedChunks = [];
    const chunks = splitTranslationText(cleaned);

    for (const chunk of chunks) {
      translatedChunks.push(await translateChunk(chunk, from, to));
      if (chunks.length > 1) await wait(150);
    }

    res.json({ translation: translatedChunks.join('\n').trim() });
  } catch (error) {
    sendSafeError(res, error, 'خدمة الترجمة غير متاحة حالياً');
  }
});

// ── Health Check ──────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ message: 'Mithaly Backend is running smoothly' });
});

app.get('/api/auth/google-config', authLimiter, (req, res) => {
  res.json({ clientId: process.env.GOOGLE_CLIENT_ID || '' });
});

app.get('/api/auth/test-diagnostic', adminAuthenticate, (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Not found' });
  }
  res.json({ message: 'Diagnostic OK', time: new Date() });
});


// ── Auth Routes ───────────────────────────────────────────────
app.post('/api/auth/register', authLimiter, async (req, res) => {
  const { email, password, name, phone } = req.body;
  
  // 1. Data Normalization & Cleaning
  const cleanEmail = email ? email.trim().toLowerCase() : '';
  const cleanPassword = password ? password.trim() : '';
  const cleanName = name ? name.trim() : '';
  const cleanPhone = phone ? phone.trim() : '';

  // 2. Validation Checks
  if (!cleanEmail || !cleanPassword || !cleanName || !cleanPhone) {
    return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  }

  // Basic email validation regex
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(cleanEmail)) {
    return res.status(400).json({ error: 'صيغة البريد الإلكتروني غير صالحة' });
  }

  if (cleanPassword.length < 8) {
    return res.status(400).json({ error: 'يجب ألا تقل كلمة المرور عن 8 أحرف' });
  }
  if (!/[a-zA-Z]/.test(cleanPassword) || !/[0-9]/.test(cleanPassword)) {
    return res.status(400).json({ error: 'يجب أن تحتوي كلمة المرور على حروف وأرقام معاً' });
  }

  try {
    const existingUser = await prisma.user.findUnique({ where: { email: cleanEmail } });
    if (existingUser) return res.status(400).json({ error: 'البريد الإلكتروني مسجل بالفعل' });

    const hashedPassword = await bcrypt.hash(cleanPassword, 12);
    const user = await prisma.user.create({
      data: { 
        email: cleanEmail, 
        password: hashedPassword, 
        name: cleanName, 
        phone: cleanPhone 
      }
    });

    const token = signToken(user);
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role, phone: user.phone } });

    // Send welcome message via WhatsApp asynchronously
    const welcomeMessage = `مرحباً بك يا ${user.name} في The VitaHub!\nتم إنشاء حسابك بنجاح باستخدام هذا الرقم.\nيسعدنا انضمامك إلينا!`;
    sendWhatsAppMessage(user.phone, welcomeMessage);
  } catch (error) {
    res.status(500).json({ error: 'فشل في إنشاء الحساب، يرجى المحاولة لاحقاً' });
  }
});

app.post('/api/auth/login', authLimiter, async (req, res) => {
  const { email, phone, password } = req.body;
  
  const cleanPhone = phone ? phone.trim() : '';
  const cleanEmail = email ? email.trim().toLowerCase() : '';
  const cleanPassword = typeof password === 'string' ? password.trim() : '';

  if ((!cleanPhone && !cleanEmail) || !cleanPassword) {
    return res.status(400).json({ error: 'رقم الهاتف أو البريد الإلكتروني وكلمة المرور مطلوبان' });
  }

  try {
    let user = null;
    if (cleanPhone) {
      user = await prisma.user.findFirst({ where: { phone: cleanPhone } });
    } else if (cleanEmail) {
      user = await prisma.user.findUnique({ where: { email: cleanEmail } });
    }

    if (!user) return res.status(400).json({ error: 'بيانات الدخول غير صحيحة' });

    const valid = await bcrypt.compare(cleanPassword, user.password);
    if (!valid) return res.status(400).json({ error: 'بيانات الدخول غير صحيحة' });

    const token = signToken(user);
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role, phone: user.phone } });
  } catch (error) {
    res.status(500).json({ error: 'حدث خطأ أثناء تسجيل الدخول' });
  }
});

app.post('/api/auth/google', authLimiter, async (req, res) => {
  const { credential } = req.body;
  const cleanCredential = typeof credential === 'string' ? credential.trim() : '';

  if (!cleanCredential) {
    return res.status(400).json({ error: 'بيانات حساب جوجل مطلوبة' });
  }

  try {
    const googleUser = await verifyGoogleIdToken(cleanCredential);
    let user = await prisma.user.findUnique({ where: { email: googleUser.email } });

    if (!user) {
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const hashedPassword = await bcrypt.hash(randomPassword, 12);
      user = await prisma.user.create({
        data: {
          email: googleUser.email,
          password: hashedPassword,
          name: googleUser.name
        }
      });
    } else if (!user.name && googleUser.name) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { name: googleUser.name }
      });
    }

    const token = signToken(user);
    res.json({ token, user: { id: user.id, email: user.email, name: user.name, role: user.role, phone: user.phone } });
  } catch (error) {
    const status = error.status || 500;
    const message = status === 503
      ? 'تسجيل الدخول بجوجل غير مفعل حالياً'
      : status === 401
        ? 'تعذر التحقق من حساب جوجل'
        : 'حدث خطأ أثناء تسجيل الدخول بجوجل';
    res.status(status).json({ error: message });
  }
});

// ── Admin Login Route ─────────────────────────────────────────
app.post('/api/auth/admin-login', authLimiter, async (req, res) => {
  const { username, email, phone, password, mfaCode } = req.body;

  const rawIdentifier = username || email || phone || '';
  const cleanPassword = typeof password === 'string' ? password.trim() : '';

  if (!rawIdentifier || !cleanPassword) {
    return res.status(400).json({ error: 'اسم المستخدم وكلمة المرور مطلوبان' });
  }

  const cleanIdentifier = rawIdentifier.trim();

  try {
    let adminUser = await prisma.user.findFirst({
      where: {
        role: 'admin',
        OR: [
          { email: cleanIdentifier.toLowerCase() },
          { phone: cleanIdentifier },
          { name: { equals: cleanIdentifier, mode: 'insensitive' } }
        ]
      }
    });

    if (!adminUser && cleanIdentifier.toLowerCase() === 'admin') {
      const allAdmins = await prisma.user.findMany({ where: { role: 'admin' } });
      for (const adm of allAdmins) {
        if (adm.password && await bcrypt.compare(cleanPassword, adm.password)) {
          adminUser = adm;
          break;
        }
      }
    }

    if (!adminUser) return res.status(400).json({ error: 'بيانات الدخول غير صحيحة' });

    const valid = await bcrypt.compare(cleanPassword, adminUser.password);
    if (!valid) return res.status(400).json({ error: 'بيانات الدخول غير صحيحة' });

    // Multi-Factor Authentication (MFA) check if enabled
    if (process.env.ADMIN_MFA_ENABLED === 'true') {
      const cleanMfaCode = typeof mfaCode === 'string' ? mfaCode.trim() : '';
      if (!cleanMfaCode) {
        const generatedCode = String(crypto.randomInt(100000, 999999));
        const salt = process.env.OTP_SECRET || 'vitahub-otp-salt';
        const hashedCode = crypto.createHmac('sha256', salt).update(generatedCode).digest('hex');
        await prisma.user.update({
          where: { id: adminUser.id },
          data: {
            resetOtpCode: hashedCode,
            resetOtpExpires: new Date(Date.now() + 5 * 60 * 1000)
          }
        });
        if (adminUser.phone) {
          sendWhatsAppMessage(adminUser.phone, `رمز الدخول المزدوج (MFA) للوحة التحكم هو: ${generatedCode} (صالح لمدة 5 دقائق)`);
        }
        return res.json({ mfaRequired: true, message: 'رمز التحقق المزدوج (MFA) تم إرساله، يرجى إدخاله لإكمال تسجيل الدخول' });
      }

      const salt = process.env.OTP_SECRET || 'vitahub-otp-salt';
      const providedHash = crypto.createHmac('sha256', salt).update(cleanMfaCode).digest('hex');
      if (!adminUser.resetOtpCode || adminUser.resetOtpCode !== providedHash || !adminUser.resetOtpExpires || new Date() > adminUser.resetOtpExpires) {
        return res.status(400).json({ error: 'رمز التحقق المزدوج غير صحيح أو منتهي الصلاحية' });
      }

      await prisma.user.update({
        where: { id: adminUser.id },
        data: { resetOtpCode: null, resetOtpExpires: null }
      });
    }

    // Admin sessions: 4 hours max (security constraint)
    const token = signToken(adminUser, process.env.ADMIN_JWT_EXPIRES_IN || '4h');
    await logAudit('ADMIN_LOGIN', {
      userId: adminUser.id,
      resource: 'Auth',
      details: 'Admin logged in successfully',
      ip: req.ip
    });

    res.json({ token, user: { id: adminUser.id, email: adminUser.email, name: adminUser.name || 'المدير العام', role: 'admin' } });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تسجيل الدخول');
  }
});

app.post('/api/auth/logout', authenticate, async (req, res) => {
  try {
    if (req.token) {
      await revokeToken(req.token, req.user?.exp);
    }
    res.json({ success: true, message: 'تم تسجيل الخروج بنجاح' });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تسجيل الخروج');
  }
});

app.post('/api/auth/admin-logout', adminAuthenticate, async (req, res) => {
  try {
    if (req.token) {
      await revokeToken(req.token, req.user?.exp);
      await logAudit('ADMIN_LOGOUT', {
        userId: req.user.id,
        resource: 'Auth',
        details: 'Admin logged out',
        ip: req.ip
      });
    }
    res.json({ success: true, message: 'تم تسجيل الخروج بنجاح' });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تسجيل الخروج');
  }
});

// ── User Cart Persistence Routes ──────────────────────────────
app.get('/api/cart', authenticate, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });
    res.json({ cart: user.cart ? JSON.parse(user.cart) : [] });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء جلب السلة');
  }
});

app.post('/api/cart', authenticate, async (req, res) => {
  const { cart } = req.body;
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: 'المستخدم غير موجود' });

    const safeCart = Array.isArray(cart) ? cart.slice(0, 50).map(item => ({
      id: String(item.id || '').slice(0, 120),
      title: normalizeString(item.title, 500),
      quantity: Math.min(Math.max(Number.parseInt(item.quantity, 10) || 1, 1), 20),
      size: item.size ? normalizeString(item.size, 120) : undefined
    })).filter(item => item.id) : [];

    // Recalculate price strictly from DB to prevent client-side cart tampering
    const productIds = safeCart.map(i => i.id);
    const dbProducts = await prisma.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, title: true, price: true, image: true, sizeOptions: true }
    });
    const dbProductMap = new Map(dbProducts.map(p => [p.id, p]));

    const verifiedCart = safeCart.map(item => {
      const dbProd = dbProductMap.get(item.id);
      if (!dbProd) return null;
      let price = Number(dbProd.price);
      if (item.size && dbProd.sizeOptions) {
        try {
          const options = JSON.parse(dbProd.sizeOptions);
          const selected = Array.isArray(options) ? options.find(o => String(o.size) === item.size) : null;
          price = optionalSizePrice(selected?.price, price);
        } catch (e) {}
      }
      return {
        id: dbProd.id,
        title: dbProd.title,
        price,
        quantity: item.quantity,
        image: dbProd.image || null,
        size: item.size
      };
    }).filter(Boolean);

    const cartString = JSON.stringify(verifiedCart);
    await prisma.user.update({
      where: { id: req.user.id },
      data: { cart: cartString }
    });
    res.json({ success: true, cart: verifiedCart });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء حفظ السلة');
  }
});

// ── Admin Profile Endpoints ──────────────────
app.get('/api/admin/profile', adminAuthenticate, async (req, res) => {
  try {
    const adminUser = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (adminUser) {
      return res.json({ email: adminUser.email, name: adminUser.name });
    }
    return res.status(404).json({ error: 'المشرف غير موجود' });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء جلب بيانات المشرف');
  }
});

app.post('/api/admin/update-profile', adminAuthenticate, async (req, res) => {
  const { email, password, name } = req.body;
  try {
    const adminUser = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!adminUser) return res.status(404).json({ error: 'المشرف غير موجود' });

    const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const cleanName = typeof name === 'string' ? name.trim().slice(0, 120) : '';
    const cleanPassword = typeof password === 'string' ? password.trim() : '';

    if (cleanEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ error: 'صيغة البريد الإلكتروني غير صالحة' });
      }
      if (cleanEmail !== adminUser.email) {
        const existing = await prisma.user.findUnique({ where: { email: cleanEmail } });
        if (existing) {
          return res.status(400).json({ error: 'البريد الإلكتروني مستخدم بالفعل' });
        }
      }
    }

    if (cleanPassword) {
      if (!validateStrongPassword(cleanPassword)) {
        return res.status(400).json({ error: 'كلمة المرور يجب أن تتكون من 10 خانات على الأقل، وتحتوي على أحرف كبيرة وصغيرة وأرقام ورموز خاصة' });
      }
    }

    const hashedPassword = cleanPassword ? await bcrypt.hash(cleanPassword, 12) : undefined;

    const updated = await prisma.user.update({
      where: { id: adminUser.id },
      data: {
        email: cleanEmail || undefined,
        password: hashedPassword,
        name: cleanName || undefined
      }
    });

    await logAudit('ADMIN_UPDATE_PROFILE', {
      userId: adminUser.id,
      resource: 'User',
      details: JSON.stringify({ emailChanged: Boolean(cleanEmail && cleanEmail !== adminUser.email), nameChanged: Boolean(cleanName && cleanName !== adminUser.name), passwordChanged: Boolean(cleanPassword) }),
      ip: req.ip
    });

    return res.json({ success: true, user: { id: updated.id, email: updated.email, name: updated.name } });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تحديث بيانات المشرف');
  }
});

app.get('/api/auth/me', authenticate, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(401).json({ error: 'Unauthorized' });
    res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء جلب بيانات المستخدم');
  }
});

async function getSetting(tx, key, defaultValue) {
  try {
    const setting = await tx.setting.findUnique({ where: { key } });
    if (!setting || setting.value === null || setting.value === undefined || setting.value === '') {
      return defaultValue;
    }
    // Never return masked secret values to internal services
    if (key === 'resend_api_key' && setting.value.startsWith('***')) {
      return defaultValue;
    }
    return setting.value;
  } catch (err) {
    return defaultValue;
  }
}

async function setSetting(tx, key, value) {
  await tx.setting.upsert({
    where: { key },
    update: { value },
    create: { key, value }
  });
}

// ── Settings Endpoints ──────────────────
app.get('/api/settings', async (req, res) => {
  try {
    const whatsapp_number = await getSetting(prisma, 'whatsapp_number', '01201450111');
    const receiving_number = await getSetting(prisma, 'receiving_number', '01009596452');
    const shipping_rates = await getSetting(prisma, 'shipping_rates', '');
    const return_policy = await getSetting(prisma, 'return_policy', '');
    res.json({ whatsapp_number, receiving_number, shipping_rates, return_policy });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/admin/settings', adminAuthenticate, async (req, res) => {
  try {
    const allRows = await prisma.setting.findMany({ where: { key: { notIn: [FRAME_JOB_KEY, FRAME_REVIEW_KEY] } } });
    const settings = Object.fromEntries(allRows.map((r) => [r.key, r.value]));

    const { resolveEmailSettings } = require('./src/services/emailService');
    Object.assign(settings, await resolveEmailSettings(null, {}, settings));
    if (!settings.whatsapp_number) settings.whatsapp_number = '01201450111';
    if (!settings.receiving_number) settings.receiving_number = '01009596452';
    if (!settings.admin_notification_email) settings.admin_notification_email = process.env.ADMIN_NOTIFICATION_EMAIL || 'the.vitaminshub@gmail.com';

    // Mask sensitive keys — show only last 4 chars
    const SENSITIVE_KEYS = ['resend_api_key', ...SENSITIVE_SEO_SETTING_KEYS];
    for (const key of SENSITIVE_KEYS) {
      if (settings[key] && settings[key].length > 4) {
        settings[key] = `***${settings[key].slice(-4)}`;
      } else if (settings[key]) {
        settings[key] = '***';
      }
    }

    res.json(settings);
  } catch (error) {
    console.error('GET /api/admin/settings error:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب الإعدادات' });
  }
});

app.get('/api/admin/settings/product-frames', adminAuthenticate, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (req.query.reviewPage !== undefined) {
      const page = Number(req.query.reviewPage);
      if (!Number.isSafeInteger(page) || page < 1) return res.status(400).json({ error: 'رقم صفحة المراجعة غير صالح.' });
      return res.json(await productFrames.review(page));
    }
    res.json(await productFrames.status());
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/admin/settings/product-frames', adminAuthenticate, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const revision = req.body?.revision;
  if (revision !== null && (typeof revision !== 'string' || !/^[a-f0-9-]{36}$/.test(revision))) {
    return res.status(400).json({ error: 'حدّث حالة دفعة الصور وحاول مرة أخرى.' });
  }
  try {
    const all = typeof req.body?.all === 'boolean' ? req.body.all : undefined;
    const job = await productFrames.start(revision, all);
    res.status(job.status === 'running' ? 202 : 200).json(job);
  } catch (error) {
    sendSafeError(res, error);
  }
});

const ALLOWED_SETTINGS_KEYS = new Set([
  'resend_api_key',
  'from_email', 'from_name', 'whatsapp_number', 'receiving_number',
  'shipping_rates', 'return_policy', 'admin_notification_email'
]);

app.post('/api/admin/settings', adminAuthenticate, async (req, res) => {
  const data = req.body;
  try {
    const entries = Object.entries(data).filter(([key]) => ALLOWED_SETTINGS_KEYS.has(key));
    if (entries.length === 0) {
      return res.status(400).json({ error: 'لا توجد مفاتيح صالحة للحفظ' });
    }
    for (const [key, value] of entries) {
      if (value !== undefined && value !== null) {
        const strVal = String(value).trim();
        // Skip masked values so existing secrets are never destroyed
        if (key === 'resend_api_key' && strVal.startsWith('***')) {
          continue;
        }
        await setSetting(prisma, key, strVal.slice(0, 2000));
      }
    }
    res.json({ message: 'تم حفظ الإعدادات بنجاح' });
  } catch (error) {
    console.error('POST /api/admin/settings error:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء حفظ الإعدادات' });
  }
});

app.get('/api/admin/settings/image-webp', adminAuthenticate, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (req.query.reviewPage !== undefined) {
      const page = Number(req.query.reviewPage);
      if (!Number.isSafeInteger(page) || page < 1) return res.status(400).json({ error: 'رقم صفحة المراجعة غير صالح.' });
      return res.json(await imageWebpOptimizer.review(page));
    }
    res.json(await imageWebpOptimizer.status());
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/admin/settings/image-webp', adminAuthenticate, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const revision = req.body?.revision;
  if (revision !== null && (typeof revision !== 'string' || !/^[a-f0-9-]{36}$/.test(revision))) {
    return res.status(400).json({ error: 'حدّث حالة التحويل وحاول مرة أخرى.' });
  }
  try {
    const all = typeof req.body?.all === 'boolean' ? req.body.all : undefined;
    const job = await imageWebpOptimizer.start(revision, all);
    res.status(job.status === 'running' ? 202 : 200).json(job);
  } catch (error) {
    sendSafeError(res, error);
  }
});

// ── Pixel & Analytics Endpoints ──────────────────
app.post(['/api/pixel-events', '/api/analytics-events'], pixelLimiter, optionalAuthenticate, async (req, res) => {
  try {
    const { eventName, url, metadata, eventId, fbp, fbc } = req.body || {};
    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    const clientIp = resolveClientIp(req);
    const userAgent = req.headers['user-agent'] || null;
    const cookieMeta = parseMetaCookies(req.headers.cookie);
    const resolvedFbp = (typeof fbp === 'string' && fbp.trim()) || cookieMeta.fbp || null;
    const resolvedFbc = (typeof fbc === 'string' && fbc.trim()) || cookieMeta.fbc || null;

    let metaString = null;
    if (metadata) {
      metaString = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
    }

    const event = await prisma.pixelEvent.create({
      data: {
        eventName: String(eventName),
        url: url ? String(url) : null,
        metadata: metaString,
        eventId: eventId ? String(eventId) : null,
        fbp: resolvedFbp,
        fbc: resolvedFbc,
        customerIp: clientIp || null,
        userAgent
      }
    });

    res.status(201).json({ success: true, id: event.id });

    void metaCapi.sendEvent({
      eventName: String(eventName),
      eventId: eventId ? String(eventId) : event.id,
      url: url ? String(url) : req.headers.referer,
      metadata: typeof metadata === 'string' ? (() => { try { return JSON.parse(metadata); } catch { return {}; } })() : metadata,
      userData: {
        clientIp: clientIp || null,
        userAgent,
        fbp: resolvedFbp,
        fbc: resolvedFbc,
        email: req.user?.email || null,
        phone: req.user?.phone || null,
        firstName: req.user?.name || null,
        externalId: req.user?.id || null,
      },
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/admin/pixel-stats', adminAuthenticate, async (req, res) => {
  try {
    const totalEvents = await prisma.pixelEvent.count();

    const counts = await prisma.pixelEvent.groupBy({
      by: ['eventName'],
      _count: { id: true }
    });
    const eventCounts = Object.fromEntries(counts.map(c => [c.eventName, c._count.id]));

    const distinctIps = await prisma.pixelEvent.findMany({
      distinct: ['customerIp'],
      select: { customerIp: true },
      where: { customerIp: { not: null } }
    });

    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const recentEvents = await prisma.pixelEvent.findMany({
      where: { createdAt: { gte: thirtyDaysAgo } },
      select: { eventName: true, createdAt: true },
      orderBy: { createdAt: 'asc' }
    });

    const dayMap = new Map();
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dayKey = d.toISOString().substring(0, 10);
      dayMap.set(dayKey, { date: dayKey, total: 0, PageView: 0, ViewContent: 0, AddToCart: 0, InitiateCheckout: 0, Purchase: 0 });
    }

    for (const ev of recentEvents) {
      const dayKey = ev.createdAt.toISOString().substring(0, 10);
      if (dayMap.has(dayKey)) {
        const item = dayMap.get(dayKey);
        item.total++;
        if (item[ev.eventName] !== undefined) {
          item[ev.eventName]++;
        }
      }
    }

    res.json({
      totalEvents,
      uniqueVisitors: distinctIps.length,
      eventCounts,
      chartData: Array.from(dayMap.values()),
      capi: metaCapi.getStatus(),
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/admin/pixel-events', adminAuthenticate, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = parseInt(req.query.offset, 10) || 0;
    const search = (req.query.search || '').trim();

    const where = {};
    if (search) {
      where.OR = [
        { eventName: { contains: search, mode: 'insensitive' } },
        { url: { contains: search, mode: 'insensitive' } },
        { customerIp: { contains: search, mode: 'insensitive' } },
        { metadata: { contains: search, mode: 'insensitive' } }
      ];
    }

    const [events, total] = await Promise.all([
      prisma.pixelEvent.findMany({
        where,
        take: limit,
        skip: offset,
        orderBy: { createdAt: 'desc' }
      }),
      prisma.pixelEvent.count({ where })
    ]);

    const formattedEvents = events.map((ev) => {
      let parsedMeta = null;
      if (ev.metadata) {
        try {
          parsedMeta = JSON.parse(ev.metadata);
        } catch (e) {
          parsedMeta = ev.metadata;
        }
      }
      return {
        ...ev,
        metadata: parsedMeta
      };
    });

    res.json({ events: formattedEvents, total });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/admin/settings/test-email', adminAuthenticate, async (req, res) => {
  const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to) || to.length > 254) {
    return res.status(400).json({ error: 'يرجى إدخال بريد إلكتروني صالح للمستلم.' });
  }
  const overrides = req.body?.settings;
  if (overrides != null && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    return res.status(400).json({ error: 'إعدادات البريد الإلكتروني غير صالحة.' });
  }
  try {
    const { resolveEmailSettings, sendTestEmail } = require('./src/services/emailService');
    const settings = await resolveEmailSettings(prisma, overrides || {});
    const result = await sendTestEmail(settings, to);
    res.json({ message: `تم إرسال البريد الإلكتروني بنجاح [${result.provider || 'email'}]`, result });
  } catch (error) {
    console.error('Test email error:', error);
    let msg = error.message || 'حدث خطأ أثناء إرسال البريد التجريبي عبر Resend';
    if (msg.includes('only send testing emails') || msg.includes('domain is not verified') || msg.includes('verify your domain')) {
      msg = 'تنبيه منصة Resend: نطاق المتجر (the-vitahub.com) لم يتم توثيقه بعد في لوحة تحكم resend.com/domains بإضافة سجلات الـ DNS (SPF / DKIM). في الوضع التجريبي تمنع Resend الإرسال لأي بريد خارجي حتى يتم توثيق الدومين.';
    } else if (msg.includes('API key is invalid') || msg.includes('resend') || error.code === 'EMAIL_CONFIG') {
      msg = 'فشل الإرسال عبر Resend: يرجى التحقق من صحة مفتاح Resend API Key وتوثيق النطاق الخاص بك.';
    }
    const status = error.code === 'ETIMEDOUT' ? 504
      : ['ENOTFOUND', 'EAI_AGAIN', 'ECONNECTION', 'ESOCKET'].includes(error.code) ? 502
      : ['EMAIL_CONFIG', 'EMAIL_SETTINGS_INVALID', 'EENVELOPE'].includes(error.code) || (error.statusCode >= 400 && error.statusCode < 500) ? 400
      : error.code?.startsWith('P') ? 500 : 502;
    res.status(status).json({ error: msg, code: error.code || 'EMAIL_DELIVERY_FAILED' });
  }
});

// ── WhatsApp and Forgot Password Endpoints ──────────────────
// Dedicated OTP secret — separate from JWT_SECRET
const OTP_SECRET = process.env.OTP_SECRET || process.env.JWT_SECRET;

app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  const { phone } = req.body;
  const cleanPhone = phone ? phone.trim() : '';

  if (!cleanPhone) {
    return res.status(400).json({ error: 'رقم الهاتف مطلوب' });
  }

  try {
    const user = await prisma.user.findFirst({
      where: { phone: cleanPhone }
    });

    const genericResponse = { success: true, message: 'إذا كان الرقم مسجلاً سيتم إرسال رمز التحقق عبر واتساب' };
    if (!user) return res.json(genericResponse);

    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const otpSalt = crypto.randomBytes(16).toString('hex');
    const otpHash = crypto.createHash('sha256').update(`${otpCode}:${otpSalt}:${OTP_SECRET}`).digest('hex');
    const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 mins

    // Store hash:salt together so reset can verify
    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetOtpCode: `${otpHash}:${otpSalt}`,
        resetOtpExpires: otpExpires
      }
    });

    const messageText = `رمز التحقق الخاص بك لإعادة تعيين كلمة المرور هو: *${otpCode}*\nصلاحية الرمز 10 دقائق. يرجى عدم مشاركته مع أي شخص.`;
    const sent = await sendWhatsAppMessage(cleanPhone, messageText);

    if (sent) {
      res.json(genericResponse);
    } else {
      res.status(500).json({ error: 'فشل في إرسال رسالة واتساب، يرجى المحاولة لاحقاً أو التأكد من ربط واتساب' });
    }
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({ error: 'حدث خطأ غير متوقع أثناء إرسال الرمز' });
  }
});

app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  const { phone, code, newPassword } = req.body;
  const cleanPhone = phone ? phone.trim() : '';
  const cleanCode = code ? code.trim() : '';
  const cleanPassword = newPassword ? newPassword.trim() : '';

  if (!cleanPhone || !cleanCode || !cleanPassword) {
    return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  }

  if (cleanPassword.length < 8) {
    return res.status(400).json({ error: 'يجب ألا تقل كلمة المرور عن 8 أحرف' });
  }
  if (!/[a-zA-Z]/.test(cleanPassword) || !/[0-9]/.test(cleanPassword)) {
    return res.status(400).json({ error: 'يجب أن تحتوي كلمة المرور على حروف وأرقام معاً' });
  }

  try {
    const user = await prisma.user.findFirst({
      where: { phone: cleanPhone }
    });

    if (!user) return res.status(400).json({ error: 'بيانات التحقق غير صحيحة' });

    const [storedHash, storedSalt] = (user.resetOtpCode || '').split(':');
    const submittedHash = storedSalt
      ? crypto.createHash('sha256').update(`${cleanCode}:${storedSalt}:${OTP_SECRET}`).digest('hex')
      : '';
    if (!storedHash || submittedHash !== storedHash) {
      return res.status(400).json({ error: 'رمز التحقق غير صحيح' });
    }

    if (!user.resetOtpExpires || new Date() > user.resetOtpExpires) {
      return res.status(400).json({ error: 'رمز التحقق انتهت صلاحيته' });
    }

    const hashedPassword = await bcrypt.hash(cleanPassword, 12);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetOtpCode: null,
        resetOtpExpires: null
      }
    });

    res.json({ success: true, message: 'تم تغيير كلمة المرور بنجاح!' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إعادة تعيين كلمة المرور' });
  }
});

app.get('/api/whatsapp/status', adminAuthenticate, (req, res) => {
  res.json(getStatus());
});

app.post('/api/whatsapp/logout', adminAuthenticate, async (req, res) => {
  try {
    await logoutWhatsApp();
    res.json({ success: true, message: 'تم تسجيل الخروج من واتساب بنجاح ويجري إعادة التهيئة' });
  } catch (error) {
    sendSafeError(res, error);
  }
});

// ── Products Routes ───────────────────────────────────────────
// ── Brands Endpoints ──────────────────────────────────────────
app.get('/api/brands', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const brands = await prisma.brand.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: {
          select: { products: true }
        }
      }
    });
    res.json(brands.map(brand => ({
      ...brand,
      productCount: brand._count ? brand._count.products : 0
    })));
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/brands', adminAuthenticate, async (req, res) => {
  const { name, nameEn, image, seoTitle, seoDesc, seoKeywords } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Brand name required' });
  try {
    // Use upsert to avoid duplicate name errors
    const brand = await prisma.brand.upsert({
      where: { name: name.trim() },
      update: {
        image: image !== undefined ? (image || null) : undefined,
        nameEn: nameEn !== undefined ? (nameEn || null) : undefined,
        seoTitle: seoTitle !== undefined ? (seoTitle || null) : undefined,
        seoDesc: seoDesc !== undefined ? (seoDesc || null) : undefined,
        seoKeywords: seoKeywords !== undefined ? (seoKeywords || null) : undefined
      },
      create: {
        name: name.trim(),
        nameEn: nameEn || null,
        image: image || null,
        seoTitle: seoTitle || null,
        seoDesc: seoDesc || null,
        seoKeywords: seoKeywords || null
      }
    });
    res.status(201).json(brand);
  } catch (error) {
    console.error('POST /api/brands error:', error);
    sendSafeError(res, error);
  }
});

app.post('/api/admin/auto-find-brand-logo', adminAuthenticate, async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'اسم الماركة مطلوب' });

  try {
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) return res.status(503).json({ error: 'OpenRouter API key is not configured' });

    const prompt = `Search the web or use your knowledge to find the official website domain of the dietary supplement, health, or vitamin brand named "${name}". Only return the domain name (e.g., brand.com or company.co.uk). Do not include "www", protocols (http/https), slashes, markdown, or any other text. If not found, return "notfound".

Answer with ONLY the domain name, nothing else. Do not write introductory text, do not write markdown, do not write explanations. Example output: brand.com`;

    const modelsToTry = [
      "google/gemini-2.5-flash:free",
      "google/gemini-2.5-flash",
      "meta-llama/llama-3.3-70b-instruct:free",
      "meta-llama/llama-3.1-8b-instruct:free",
      "meta-llama/llama-3.1-8b-instruct"
    ];

    let domain = '';
    let success = false;
    let lastError = null;

    const extractDomain = (text) => {
      if (!text) return '';
      let cleaned = text.trim().toLowerCase();
      const domainRegex = /([a-z0-9-]+\.[a-z]{2,10}(?:\.[a-z]{2,10})?)/g;
      const matches = cleaned.match(domainRegex);
      if (matches && matches.length > 0) {
        for (const match of matches) {
          if (match !== 'notfound' && !match.includes('openrouter') && !match.includes('llama') && !match.includes('gemini') && match.length >= 4 && isSafeDomain(match)) {
            return match;
          }
        }
      }
      cleaned = cleaned.replace(/[^a-z0-9.\-]/g, '');
      if (cleaned && cleaned !== 'notfound' && cleaned.length >= 4 && cleaned.includes('.') && isSafeDomain(cleaned)) {
        return cleaned;
      }
      return '';
    };

    for (const model of modelsToTry) {
      try {
        console.log(`[OpenRouter] Trying model ${model} for logo search...`);
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${apiKey}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            model: model,
            messages: [{ role: "user", content: prompt }]
          })
        });

        if (response.ok) {
          const data = await response.json();
          const text = data.choices?.[0]?.message?.content || '';
          const cleaned = extractDomain(text);
          if (cleaned && isSafeDomain(cleaned)) {
            domain = cleaned;
            success = true;
            break;
          }
        } else {
          const errText = await response.text();
          throw new Error(`Status ${response.status}: ${errText}`);
        }
      } catch (err) {
        console.warn(`[OpenRouter] Model ${model} failed:`, err.message);
        lastError = err;
      }
    }

    if (!success || !domain || !isSafeDomain(domain)) {
      return res.status(404).json({ error: 'لم يتم العثور على موقع رسمي للماركة' });
    }

    // Try Hunter logo first (since it is our primary high-resolution, non-blocked service)
    const logoUrl = `https://logos.hunter.io/${domain}`;
    const fallbackUrl = `https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https://${domain}&size=128`;

    let finalLogo = logoUrl;
    try {
      const checkRes = await fetch(logoUrl, { method: 'HEAD', timeout: 5000 });
      if (!checkRes.ok) {
        finalLogo = fallbackUrl;
      }
    } catch (e) {
      console.warn('Failed to verify Hunter logo, using fallback favicon:', e.message);
      finalLogo = fallbackUrl;
    }

    res.json({ domain, logoUrl: finalLogo });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء البحث عن شعار الماركة');
  }
});

app.post('/api/admin/auto-find-all-brand-logos', adminAuthenticate, async (req, res) => {
  try {
    const apiKey = process.env.OPENROUTER_API_KEY || '';
    if (!apiKey) return res.status(503).json({ error: 'OpenRouter API key is not configured' });

    // Fetch all brands
    const brands = await prisma.brand.findMany();
    let updatedCount = 0;

    const modelsToTry = [
      "google/gemini-2.5-flash:free",
      "google/gemini-2.5-flash",
      "meta-llama/llama-3.3-70b-instruct:free",
      "meta-llama/llama-3.1-8b-instruct:free"
    ];

    const extractDomain = (text) => {
      if (!text) return '';
      let cleaned = text.trim().toLowerCase();
      const domainRegex = /([a-z0-9-]+\.[a-z]{2,10}(?:\.[a-z]{2,10})?)/g;
      const matches = cleaned.match(domainRegex);
      if (matches && matches.length > 0) {
        for (const match of matches) {
          if (match !== 'notfound' && !match.includes('openrouter') && !match.includes('llama') && !match.includes('gemini') && match.length >= 4) {
            return match;
          }
        }
      }
      cleaned = cleaned.replace(/[^a-z0-9.\-]/g, '');
      if (cleaned && cleaned !== 'notfound' && cleaned.length >= 4 && cleaned.includes('.')) {
        return cleaned;
      }
      return '';
    };

    for (const brand of brands) {
      // Only find logo if they don't have a valid logo or are using a placeholder
      const hasPlaceholder = !brand.image || brand.image.includes('placehold.co') || brand.image === '';
      if (hasPlaceholder) {
        try {
          const prompt = `Search the web or use your knowledge to find the official website domain of the dietary supplement, health, or vitamin brand named "${brand.name}". Only return the domain name (e.g., brand.com or company.co.uk). Do not include "www", protocols (http/https), slashes, markdown, or any other text. If not found, return "notfound".

Answer with ONLY the domain name, nothing else. Do not write introductory text, do not write markdown, do not write explanations. Example output: brand.com`;

          let domain = '';
          let success = false;

          for (const model of modelsToTry) {
            try {
              const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
                method: "POST",
                headers: {
                  "Authorization": `Bearer ${apiKey}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({
                  model: model,
                  messages: [{ role: "user", content: prompt }]
                })
              });

              if (response.ok) {
                const data = await response.json();
                const text = data.choices?.[0]?.message?.content || '';
                const cleaned = extractDomain(text);
                if (cleaned) {
                  domain = cleaned;
                  success = true;
                  break;
                }
              }
            } catch (err) {
              console.warn(`[OpenRouter Bulk] Model ${model} failed for ${brand.name}:`, err.message);
            }
          }

          if (success && domain) {
            const logoUrl = `https://logos.hunter.io/${domain}`;
            const fallbackUrl = `https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https://${domain}&size=128`;
            let finalLogo = logoUrl;
            try {
              const checkRes = await fetch(logoUrl, { method: 'HEAD', timeout: 3000 });
              if (!checkRes.ok) finalLogo = fallbackUrl;
            } catch (e) {
              finalLogo = fallbackUrl;
            }

            await prisma.brand.update({
              where: { id: brand.id },
              data: { image: finalLogo }
            });
            updatedCount++;
          }
        } catch (err) {
          console.warn(`Failed to auto-find logo for brand ${brand.name}:`, err.message);
        }
      }
    }

    res.json({ message: `Successfully updated ${updatedCount} brand logos.`, updatedCount });
  } catch (error) {
    console.error('Error auto-finding all brand logos:', error);
    sendSafeError(res, error);
  }
});

const PRODUCT_CARD_SELECT = {
  id: true,
  title: true,
  titleEn: true,
  price: true,
  oldPrice: true,
  discountType: true,
  discountValue: true,
  image: true,
  images: true,
  imageAlt: true,
  imageWidth: true,
  imageHeight: true,
  sizes: true,
  tag: true,
  categoryId: true,
  brandId: true,
  createdAt: true,
  updatedAt: true,
  category: { select: { id: true, name: true, nameEn: true, image: true } },
  brand: { select: { id: true, name: true, nameEn: true, image: true } }
};

async function findEntityByIdOrSlug(model, param) {
  if (!param) return null;
  const direct = await model.findUnique({ where: { id: param } });
  if (direct) return direct;

  // Support trailing CUID pattern (`slug-cuid`) as well as pure name slugs.
  const trailingMatch = String(param).match(/-(c[a-z0-9]{20,})$/i);
  if (trailingMatch) {
    const byTrailingId = await model.findUnique({ where: { id: trailingMatch[1] } });
    if (byTrailingId) return byTrailingId;
  }

  const normalizedParam = slugify(decodeURIComponent(String(param)));
  if (!normalizedParam) return null;
  const all = await model.findMany({ select: { id: true, name: true, nameEn: true } });
  const match = all.find(
    (entry) => slugify(entry.nameEn) === normalizedParam || slugify(entry.name) === normalizedParam
  );
  return match ? model.findUnique({ where: { id: match.id } }) : null;
}

app.get('/api/brands/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 24, 100);
    const skip = (page - 1) * limit;

    const brand = await findEntityByIdOrSlug(prisma.brand, req.params.id);
    if (!brand) return res.status(404).json({ error: 'Not found' });

    const where = { brandId: brand.id };
    // Imports can share a timestamp. Use a stable tie-breaker across catalog pages.
    let orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-asc') orderBy = [{ price: 'asc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-desc') orderBy = [{ price: 'desc' }, { id: 'desc' }];

    const [products, totalProducts] = await Promise.all([
      prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        select: PRODUCT_CARD_SELECT
      }),
      prisma.product.count({ where })
    ]);

    const { excludes } = await getProductArtwork();
    res.json({
      ...brand,
      products: products.map(product => hideProductArtwork(product, excludes)),
      totalProducts,
      page,
      limit
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.patch('/api/brands/:id', adminAuthenticate, async (req, res) => {
  const { name, nameEn, image, seoTitle, seoDesc, seoKeywords } = req.body;
  if (name !== undefined && !name.trim()) return res.status(400).json({ error: 'Brand name cannot be empty' });
  try {
    const brand = await prisma.brand.update({
      where: { id: req.params.id },
      data: {
        name: name !== undefined ? name.trim() : undefined,
        nameEn: nameEn !== undefined ? (nameEn || null) : undefined,
        image: image !== undefined ? (image || null) : undefined,
        seoTitle: seoTitle !== undefined ? (seoTitle || null) : undefined,
        seoDesc: seoDesc !== undefined ? (seoDesc || null) : undefined,
        seoKeywords: seoKeywords !== undefined ? (seoKeywords || null) : undefined
      }
    });
    res.json(brand);
  } catch (error) {
    console.error('PATCH /api/brands/:id error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/brands/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.brand.delete({ where: { id: req.params.id } });
    res.json({ message: 'Deleted' });
  } catch (error) {
    sendSafeError(res, error);
  }
});

// ── Facebook & Google Product Catalog Feed ───────────────────
app.get('/api/catalog/facebook-feed.xml', async (req, res) => {
  try {
    const siteUrl = (process.env.SITE_URL || 'https://the-vitahub.com').replace(/\/+$/, '');
    const xml = await generateFacebookXmlFeed(prisma, siteUrl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(xml);
  } catch (error) {
    console.error('Error generating facebook-feed.xml:', error);
    sendSafeError(res, error);
  }
});

app.get('/api/catalog/feed.xml', async (req, res) => {
  try {
    const siteUrl = (process.env.SITE_URL || 'https://the-vitahub.com').replace(/\/+$/, '');
    const xml = await generateFacebookXmlFeed(prisma, siteUrl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(xml);
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/catalog/google-feed.xml', async (req, res) => {
  try {
    const siteUrl = (process.env.SITE_URL || 'https://the-vitahub.com').replace(/\/+$/, '');
    const xml = await generateGoogleMerchantXmlFeed(prisma, siteUrl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=3600');
    res.send(xml);
  } catch (error) {
    console.error('Error generating google-feed.xml:', error);
    sendSafeError(res, error);
  }
});

app.get('/api/catalog/facebook-feed.csv', async (req, res) => {
  try {
    const siteUrl = (process.env.SITE_URL || 'https://the-vitahub.com').replace(/\/+$/, '');
    const csv = await generateFacebookCsvFeed(prisma, siteUrl);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="the-vitahub-facebook-catalog.csv"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  } catch (error) {
    console.error('Error generating facebook-feed.csv:', error);
    sendSafeError(res, error);
  }
});

app.get('/api/catalog/status', async (req, res) => {
  try {
    const stats = await getCatalogFeedStats(prisma);
    res.json(stats);
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get(['/api/catalog/image/:productId', '/api/catalog/image/:productId.jpg'], async (req, res) => {
  await serveCatalogProductImage(req, res, prisma, getProductArtwork);
});

app.get('/api/catalog/image/:productId/gallery/:galleryIndex.jpg', async (req, res) => {
  await serveCatalogProductImage(req, res, prisma, getProductArtwork);
});

// ── Products Endpoints ────────────────────────────────────────
app.get('/api/home', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    const [hero, rawCategories, rawBrands, offers, latestProducts, saleProducts, totalProducts] = await Promise.all([
      prisma.hero.findUnique({ where: { id: 'hero-section' } }),
      prisma.category.findMany({ include: { _count: { select: { products: true } } } }),
      prisma.brand.findMany({
        orderBy: { createdAt: 'desc' },
        include: { _count: { select: { products: true } } }
      }),
      prisma.offer.findMany(),
      prisma.product.findMany({
        take: 12,
        orderBy: { createdAt: 'desc' },
        select: PRODUCT_CARD_SELECT
      }),
      prisma.product.findMany({
        where: {
          OR: [
            { oldPrice: { not: null } },
            { discountValue: { not: null } }
          ]
        },
        take: 12,
        orderBy: { updatedAt: 'desc' },
        select: PRODUCT_CARD_SELECT
      }),
      prisma.product.count()
    ]);

    const categories = rawCategories.map(cat => ({
      ...cat,
      count: cat._count ? cat._count.products : 0
    }));

    const brands = rawBrands.map(brand => ({
      ...brand,
      productCount: brand._count ? brand._count.products : 0
    }));

    const topCategories = categories.filter(c => c.count > 0).slice(0, 6);
    const categoryBuckets = await Promise.all(
      topCategories.map(cat =>
        prisma.product.findMany({
          where: { categoryId: cat.id },
          take: 8,
          orderBy: { createdAt: 'desc' },
          select: PRODUCT_CARD_SELECT
        })
      )
    );

    const { excludes } = await getProductArtwork();
    const sanitizeList = list => list.map(p => hideProductArtwork(p, excludes));

    const mergedById = new Map();
    for (const p of [...latestProducts, ...saleProducts, ...categoryBuckets.flat()]) {
      if (!mergedById.has(p.id)) mergedById.set(p.id, hideProductArtwork(p, excludes));
    }

    res.json({
      hero,
      categories,
      brands,
      offers,
      totalProducts,
      latestProducts: sanitizeList(latestProducts),
      saleProducts: sanitizeList(saleProducts),
      products: Array.from(mergedById.values())
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/products', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 24, 100);
    const isLegacyList = !req.query.page && !req.query.limit;
    const take = isLegacyList ? 1000 : limit;
    const skip = isLegacyList ? 0 : (page - 1) * take;
    const q = normalizeString(req.query.q, 120);
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : undefined;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : undefined;
    const priceFilter = {};
    if (Number.isFinite(minPrice)) priceFilter.gte = minPrice;
    if (Number.isFinite(maxPrice)) priceFilter.lte = maxPrice;

    const where = {
      ...(req.query.categoryId ? { categoryId: { in: String(req.query.categoryId).split(',') } } : {}),
      ...(req.query.brandId ? { brandId: { in: String(req.query.brandId).split(',') } } : {}),
      ...(req.query.discounted === 'true'
        ? { OR: [{ oldPrice: { not: null } }, { discountValue: { not: null } }] }
        : {}),
      ...(Object.keys(priceFilter).length > 0 ? { price: priceFilter } : {}),
      ...(q ? {
        AND: q.trim().split(/[\\s-]+/).filter(Boolean).map(term => ({
          OR: [
            { title: { contains: term, mode: 'insensitive' } },
            { titleEn: { contains: term, mode: 'insensitive' } },
            { seoKeywords: { contains: term, mode: 'insensitive' } },
            { seoKeywordsEn: { contains: term, mode: 'insensitive' } }
          ]
        }))
      } : {})
    };

    // Imports can share a timestamp. Use a stable tie-breaker across catalog pages.
    let orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-asc') orderBy = [{ price: 'asc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-desc') orderBy = [{ price: 'desc' }, { id: 'desc' }];

    const isFull = req.query.full === 'true';
    const findArgs = {
      where,
      skip,
      take,
      orderBy,
      ...(isFull
        ? {
            include: {
              category: { select: { id: true, name: true, nameEn: true, image: true } },
              brand: { select: { id: true, name: true, nameEn: true, image: true } }
            }
          }
        : { select: PRODUCT_CARD_SELECT }
      )
    };

    const [products, total, maxPriceAggregate] = await Promise.all([
      prisma.product.findMany(findArgs),
      prisma.product.count({ where }),
      isLegacyList ? Promise.resolve(null) : prisma.product.aggregate({ _max: { price: true } }),
    ]);
    const maxProductPrice = maxPriceAggregate?._max?.price || 5000;

    const { excludes } = await getProductArtwork();
    const items = products.map(product => hideProductArtwork(product, excludes));
    if (isLegacyList) return res.json(items);
    res.json({ items, total, page, limit: take, maxPrice: maxProductPrice });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/products/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-cache, must-revalidate');
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { category: true, brand: true }
    });
    if (!product) return res.status(404).json({ error: 'Not found' });
    const { excludes } = await getProductArtwork();
    const visible = hideProductArtwork(product, excludes);
    res.json({
      ...visible,
      imageAlt: visible.imageAlt || visible.title
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/products/:id/related', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    const limit = parsePositiveInt(req.query.limit, 4, 12);
    const current = await prisma.product.findUnique({
      where: { id: req.params.id },
      select: { id: true, categoryId: true, brandId: true }
    });
    if (!current) return res.status(404).json({ error: 'Not found' });

    const sameCategory = current.categoryId
      ? await prisma.product.findMany({
          where: { id: { not: current.id }, categoryId: current.categoryId },
          take: limit,
          orderBy: { createdAt: 'desc' },
          select: PRODUCT_CARD_SELECT
        })
      : [];

    let related = sameCategory;
    if (related.length < limit) {
      const seenIds = [current.id, ...related.map(p => p.id)];
      const extra = await prisma.product.findMany({
        where: { id: { notIn: seenIds } },
        take: limit - related.length,
        orderBy: { createdAt: 'desc' },
        select: PRODUCT_CARD_SELECT
      });
      related = [...related, ...extra];
    }

    const medicalTips = await prisma.medicalTip.findMany({
      take: 3,
      orderBy: { createdAt: 'desc' },
      select: { id: true, title: true, titleEn: true, content: true, contentEn: true, image: true, createdAt: true }
    });

    const { excludes } = await getProductArtwork();
    res.json({
      relatedProducts: related.map(p => hideProductArtwork(p, excludes)),
      medicalTips
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/products', adminAuthenticate, async (req, res) => {
  const { 
    title, titleEn, desc, descEn, features, featuresEn, price, oldPrice, discountType, discountValue, 
    image, images, imageAlt, imageWidth, imageHeight, sizes, tag, seoTitle, seoTitleEn, seoKeywords, seoDesc, categoryId, brandId,
    sizeOptions, specifications, keyInfo, certifications, usage, ingredients,
    usageEn, ingredientsEn, supplementFacts, warnings, warningsEn, disclaimer, disclaimerEn,
    seoKeywordsEn, seoDescEn, dosageCalculator, faqs, expiryDate
  } = req.body;
  try {
    const cleanTitle = normalizeString(title, 300);
    const cleanPrice = toPositiveNumber(price, 'price');
    if (!cleanTitle || !categoryId) return res.status(400).json({ error: 'title, categoryId and price are required' });
    if (await hasProductBanner(image, images)) return res.status(400).json({ error: BANNER_IMAGE_ERROR });
    const cleanImage = image || '';
    const cleanImageAlt = normalizeString(imageAlt || cleanTitle, 180);
    const product = await prisma.product.create({
      data: { 
        title: cleanTitle, titleEn, desc, descEn, features, featuresEn, price: cleanPrice, oldPrice, discountType, discountValue, 
        image: cleanImage, images, imageAlt: cleanImageAlt, imageWidth, imageHeight, sizes, tag, seoTitle, seoTitleEn, seoKeywords, seoDesc, categoryId, brandId,
        sizeOptions, specifications, keyInfo, certifications, usage, usageEn, ingredients, ingredientsEn,
        supplementFacts, warnings, warningsEn, disclaimer, disclaimerEn, seoKeywordsEn, seoDescEn, dosageCalculator, faqs, expiryDate
      }
    });
    // Notify Google Indexing API (both old and new URLs)
    notifyGoogleIndexing(`${SITE_URL}/product/${product.id}`, 'URL_UPDATED');
    const slugParam = getProductUrlParam(product);
    if (slugParam !== product.id) {
      notifyGoogleIndexing(`${SITE_URL}/product/${slugParam}`, 'URL_UPDATED');
    }
    
    // Trigger background SEO queue if description is missing or very short
    if (!desc || desc.trim().length < 100) {
      addToSeoQueue(product.id);
    }

    invalidateCatalogCache();

    res.status(201).json(product);
  } catch (error) {
    console.error('POST /api/products error:', error);
    sendSafeError(res, error);
  }
});

app.get('/api/products/import-excel/status', adminAuthenticate, async (req, res) => {
  try {
    const { getExcelImportJob } = require('./src/services/excelImportService');
    const job = await getExcelImportJob(prisma, req.user.id, req.query.jobId);
    res.setHeader('Cache-Control', 'no-store');
    if (!job) return res.status(404).json({ error: 'لم يتم العثور على عملية الاستيراد لهذا الحساب.' });
    res.json(job);
  } catch (error) {
    sendSafeError(res, error, 'تعذر قراءة حالة الاستيراد.');
  }
});

app.post('/api/products/import-excel', adminAuthenticate, (req, res, next) => {
  if (req.setTimeout) req.setTimeout(600000);
  if (res.setTimeout) res.setTimeout(600000);
  next();
}, excelUpload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded or invalid file format' });
  }

  const filePath = req.file.path;
  if (req.query.async === '1') {
    try {
      const jobId = req.query.jobId;
      if (typeof jobId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(jobId)) {
        throw Object.assign(new Error('معرّف عملية الاستيراد غير صالح.'), { status: 400 });
      }
      const { startExcelImportJob } = require('./src/services/excelImportService');
      const job = await startExcelImportJob(filePath, prisma, { ownerId: req.user.id, jobId, onComplete: invalidateCatalogCache });
      res.setHeader('Cache-Control', 'no-store');
      return res.status(202).json(job);
    } catch (error) {
      await fs.promises.unlink(filePath).catch(() => {});
      if (error.status === 409) return res.status(409).json({ error: error.message, jobId: error.jobId });
      return sendSafeError(res, error, 'تعذر بدء استيراد الملف.');
    }
  }
  const streaming = req.get('accept')?.includes('application/x-ndjson');
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort(new Error('انقطع اتصال الاستيراد. راجع المنتجات المحفوظة قبل إعادة المحاولة.'));
  };
  res.on('close', onClose);
  const writeEvent = event => {
    if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  let heartbeat;
  if (streaming) {
    // Keep proxy connections active while database batches are being processed.
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    writeEvent({ type: 'started' });
    heartbeat = setInterval(() => writeEvent({ type: 'heartbeat' }), 15000);
  }

  try {
    const { importProductsFromExcel } = require('./src/services/excelImportService');
    const result = await importProductsFromExcel(filePath, prisma, {
      signal: controller.signal,
      onProgress: streaming ? progress => writeEvent({ type: 'progress', ...progress }) : undefined,
    });
    const payload = {
      success: true,
      message: result.message,
      totalRows: result.totalRows,
      importedCount: result.importedCount,
      updatedCount: result.updatedCount
    };
    if (!res.destroyed) {
      if (streaming) res.end(`${JSON.stringify({ type: 'result', ...payload })}\n`);
      else res.json(payload);
    }
  } catch (err) {
    console.error('Import Excel error:', err);
    if (!res.destroyed) {
      const error = `${err.message || 'تعذر معالجة ملف Excel.'} قد تكون بعض المنتجات قد حُفظت؛ راجع القائمة قبل إعادة الاستيراد.`;
      if (streaming) res.end(`${JSON.stringify({ type: 'error', error })}\n`);
      else res.status(500).json({ error });
    }
  } finally {
    clearInterval(heartbeat);
    res.off('close', onClose);
    invalidateCatalogCache();
    await fs.promises.unlink(filePath).catch(error => {
      if (error.code !== 'ENOENT') console.error('Failed to delete uploaded temp file:', error);
    });
  }
});

app.patch('/api/products/:id', adminAuthenticate, async (req, res) => {
  const { 
    title, titleEn, desc, descEn, features, featuresEn, price, oldPrice, discountType, discountValue, 
    image, images, imageAlt, imageWidth, imageHeight, sizes, tag, seoTitle, seoTitleEn, seoKeywords, seoDesc, categoryId, brandId,
    sizeOptions, specifications, keyInfo, certifications, usage, ingredients,
    usageEn, ingredientsEn, supplementFacts, warnings, warningsEn, disclaimer, disclaimerEn,
    seoKeywordsEn, seoDescEn, dosageCalculator, faqs, expiryDate
  } = req.body;
  try {
    if ((image || images) && await hasProductBanner(image, images)) return res.status(400).json({ error: BANNER_IMAGE_ERROR });
    const cleanPrice = price !== undefined ? toPositiveNumber(price, 'price') : undefined;
    const cleanImageAlt = imageAlt !== undefined ? normalizeString(imageAlt, 180) : undefined;
    const product = await prisma.product.update({
      where: { id: req.params.id },
      data: { 
        title, titleEn, desc, descEn, features, featuresEn, price: cleanPrice, oldPrice, discountType, discountValue, 
        image, images, imageAlt: cleanImageAlt, imageWidth, imageHeight, sizes, tag, seoTitle, seoTitleEn, seoKeywords, seoDesc, categoryId, brandId,
        sizeOptions, specifications, keyInfo, certifications, usage, usageEn, ingredients, ingredientsEn,
        supplementFacts, warnings, warningsEn, disclaimer, disclaimerEn, seoKeywordsEn, seoDescEn, dosageCalculator, faqs, expiryDate
      }
    });
    // Notify Google Indexing API (both old and new URLs)
    notifyGoogleIndexing(`${SITE_URL}/product/${product.id}`, 'URL_UPDATED');
    const slugParam = getProductUrlParam(product);
    if (slugParam !== product.id) {
      notifyGoogleIndexing(`${SITE_URL}/product/${slugParam}`, 'URL_UPDATED');
    }
    invalidateCatalogCache();
    res.json(product);
  } catch (error) {
    console.error('PATCH /api/products error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/products/:id', adminAuthenticate, async (req, res) => {
  try {
    const product = await prisma.product.findUnique({ where: { id: req.params.id } });
    await prisma.product.delete({ where: { id: req.params.id } });
    // Notify Google Indexing API (both old and new URLs)
    notifyGoogleIndexing(`${SITE_URL}/product/${req.params.id}`, 'URL_DELETED');
    if (product) {
      const slugParam = getProductUrlParam(product);
      if (slugParam !== req.params.id) {
        notifyGoogleIndexing(`${SITE_URL}/product/${slugParam}`, 'URL_DELETED');
      }
    }
    invalidateCatalogCache();
    res.json({ message: 'Product deleted' });
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

// ── Categories Routes ─────────────────────────────────────────
app.get('/api/categories', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const categories = await prisma.category.findMany({
      include: {
        _count: {
          select: { products: true }
        }
      }
    });
    
    const formatted = categories.map(cat => ({
      ...cat,
      count: cat._count ? cat._count.products : 0
    }));
    
    res.json(formatted);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.get('/api/categories/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const category = await findEntityByIdOrSlug(prisma.category, req.params.id);
    if (!category) return res.status(404).json({ error: 'Not found' });

    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 24, 100);
    const skip = (page - 1) * limit;
    const minPrice = req.query.minPrice ? Number(req.query.minPrice) : undefined;
    const maxPrice = req.query.maxPrice ? Number(req.query.maxPrice) : undefined;
    const priceFilter = {};
    if (Number.isFinite(minPrice)) priceFilter.gte = minPrice;
    if (Number.isFinite(maxPrice)) priceFilter.lte = maxPrice;

    const where = {
      categoryId: category.id,
      ...(req.query.brandId ? { brandId: { in: String(req.query.brandId).split(',') } } : {}),
      ...(Object.keys(priceFilter).length > 0 ? { price: priceFilter } : {})
    };

    // Imports can share a timestamp. Use a stable tie-breaker across catalog pages.
    let orderBy = [{ createdAt: 'desc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-asc') orderBy = [{ price: 'asc' }, { id: 'desc' }];
    if (req.query.sortBy === 'price-desc') orderBy = [{ price: 'desc' }, { id: 'desc' }];

    const [products, totalFiltered, totalCategoryCount, maxPriceAggregate] = await Promise.all([
      prisma.product.findMany({ where, skip, take: limit, orderBy, select: PRODUCT_CARD_SELECT }),
      prisma.product.count({ where }),
      prisma.product.count({ where: { categoryId: category.id } }),
      prisma.product.aggregate({ where: { categoryId: category.id }, _max: { price: true } })
    ]);

    const { excludes } = await getProductArtwork();
    res.json({
      ...category,
      count: totalCategoryCount,
      products: products.map(p => hideProductArtwork(p, excludes)),
      totalProducts: totalFiltered,
      page,
      limit,
      maxPrice: maxPriceAggregate?._max?.price || 5000
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.post('/api/categories', adminAuthenticate, async (req, res) => {
  const { name, nameEn, image, href, seoTitle, seoDesc, seoKeywords } = req.body;
  try {
    const category = await prisma.category.create({
      data: {
        name,
        nameEn: nameEn || null,
        image: image || null,
        href: href || null,
        seoTitle: seoTitle || null,
        seoDesc: seoDesc || null,
        seoKeywords: seoKeywords || null
      }
    });
    res.status(201).json(category);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.patch('/api/categories/:id', adminAuthenticate, async (req, res) => {
  const { name, nameEn, image, href, count, seoTitle, seoDesc, seoKeywords } = req.body;
  try {
    const category = await prisma.category.update({
      where: { id: req.params.id },
      data: {
        name: name !== undefined ? name : undefined,
        nameEn: nameEn !== undefined ? (nameEn || null) : undefined,
        image: image !== undefined ? (image || null) : undefined,
        href: href !== undefined ? (href || null) : undefined,
        count: count !== undefined ? count : undefined,
        seoTitle: seoTitle !== undefined ? (seoTitle || null) : undefined,
        seoDesc: seoDesc !== undefined ? (seoDesc || null) : undefined,
        seoKeywords: seoKeywords !== undefined ? (seoKeywords || null) : undefined
      }
    });
    res.json(category);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/categories/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.category.delete({ where: { id: req.params.id } });
    res.json({ message: 'Category deleted' });
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

// ── Offers Routes ─────────────────────────────────────────────
app.get('/api/offers', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    const offers = await prisma.offer.findMany();
    res.json(offers);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.post('/api/offers', adminAuthenticate, async (req, res) => {
  const { title, discount, image, productId } = req.body;
  if (!title || !discount || !image) {
    return res.status(400).json({ error: 'العنوان وعلامة الخصم والصورة مطلوبة' });
  }
  try {
    const offer = await prisma.offer.create({
      data: { title, discount, image, productId: productId || null }
    });
    res.status(201).json(offer);
  } catch (error) {
    console.error('Error creating offer:', error);
    sendSafeError(res, error);
  }
});

app.patch('/api/offers/:id', adminAuthenticate, async (req, res) => {
  const { title, discount, image, productId } = req.body;
  try {
    const offer = await prisma.offer.update({
      where: { id: req.params.id },
      data: { title, discount, image, productId: productId || null }
    });
    res.json(offer);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/offers/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.offer.delete({ where: { id: req.params.id } });
    res.json({ message: 'Offer deleted' });
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

// ── Blog Routes ───────────────────────────────────────────────
app.get('/api/blog', async (req, res) => {
  try {
    const posts = await prisma.blog.findMany();
    res.json(posts);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.patch('/api/blog/:id', adminAuthenticate, async (req, res) => {
  const { title, excerpt, content, image, category, readTime, date } = req.body;
  try {
    const post = await prisma.blog.update({
      where: { id: req.params.id },
      data: { title, excerpt, content, image, category, readTime, date }
    });
    res.json(post);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/blog/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.blog.delete({ where: { id: req.params.id } });
    res.json({ message: 'Post deleted' });
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

// ── Translation Route — single route with chunking (defined above near L1462)
// The duplicate simpler version has been removed.

// ── Medical Tips Routes ───────────────────────────────────────
app.get('/api/medical-tips', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const tips = await prisma.medicalTip.findMany({ orderBy: { createdAt: 'desc' } });
    res.json(tips);
  } catch (error) {
    console.error('GET /api/medical-tips error:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب النصائح الطبية' });
  }
});

app.get('/api/medical-tips/:id', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=300, s-maxage=300, stale-while-revalidate=600');
    const tip = await prisma.medicalTip.findUnique({ where: { id: req.params.id } });
    if (!tip) return res.status(404).json({ error: 'Not found' });
    res.json(tip);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.post('/api/medical-tips', adminAuthenticate, async (req, res) => {
  const { title, titleEn, content, contentEn, image } = req.body;
  try {
    const tip = await prisma.medicalTip.create({
      data: { title, titleEn, content, contentEn, image }
    });
    res.json(tip);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.patch('/api/medical-tips/:id', adminAuthenticate, async (req, res) => {
  const { title, titleEn, content, contentEn, image } = req.body;
  try {
    const tip = await prisma.medicalTip.update({
      where: { id: req.params.id },
      data: { title, titleEn, content, contentEn, image }
    });
    res.json(tip);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.delete('/api/medical-tips/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.medicalTip.delete({ where: { id: req.params.id } });
    res.json({ message: 'Tip deleted' });
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

// ── Hero Section Routes ─────────────────────────────────────────
app.get('/api/hero', async (req, res) => {
  try {
    res.set('Cache-Control', 'public, max-age=120, s-maxage=300, stale-while-revalidate=600');
    let hero = await prisma.hero.findUnique({ where: { id: 'hero-section' } });
    if (!hero) {
      hero = await prisma.hero.create({ data: { id: 'hero-section' } });
    }
    res.json(hero);
  } catch (error) {
    console.error('Error:', error);
    sendSafeError(res, error);
  }
});

app.patch('/api/hero', adminAuthenticate, async (req, res) => {
  try {
    const allowedHeroFields = [
      'title', 'subtitle', 'image', 'buttonText', 'buttonLink', 'side1Title', 'side1Desc', 'side1Image',
      'side1Link', 'side2Title', 'side2Desc', 'side2Image', 'side2Link', 'prod1Id', 'prod1Image',
      'prod1Type', 'prod2Id', 'prod2Image', 'prod2Type', 'prod3Id', 'prod3Image', 'prod3Type',
      'prod4Id', 'prod4Image', 'prod4Type', 'slides'
    ];
    const data = pick(req.body, allowedHeroFields);

    if (data.buttonLink !== undefined) data.buttonLink = sanitizeSafeLink(data.buttonLink);
    if (data.side1Link !== undefined) data.side1Link = sanitizeSafeLink(data.side1Link);
    if (data.side2Link !== undefined) data.side2Link = sanitizeSafeLink(data.side2Link);

    const hero = await prisma.hero.upsert({
      where: { id: 'hero-section' },
      update: data,
      create: { id: 'hero-section', ...data }
    });

    await logAudit('HERO_UPDATE', {
      userId: req.user.id,
      resource: 'Hero',
      details: 'Hero section configuration updated',
      ip: req.ip
    });

    res.json(hero);
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تحديث قسم الواجهة');
  }
});

// ── Orders Routes ───────────────────────────────────────────────
app.get('/api/orders', adminAuthenticate, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 100, 200);
    const skip = (page - 1) * limit;
    const where = req.query.status ? { status: String(req.query.status) } : {};
    const [orders, total] = await prisma.$transaction([
      prisma.order.findMany({
        where,
        skip,
        take: limit,
        include: { items: true, paymentProof: { select: { createdAt: true } } },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.order.count({ where })
    ]);
    if (!req.query.page && !req.query.limit) return res.json(orders);
    return res.json({ items: orders, total, page, limit });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get('/api/orders/:id/payment-proof', adminAuthenticate, async (req, res) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    const proof = await prisma.orderPaymentProof.findUnique({ where: { orderId: req.params.id } });
    if (!proof) return res.status(404).json({ error: 'صورة إثبات التحويل غير موجودة' });
    res.type('image/webp').send(Buffer.from(proof.image));
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.delete('/api/orders/payment-proofs', adminAuthenticate, async (req, res) => {
  try {
    const { from, to } = req.body || {};
    if (!isValidProofDate(from) || !isValidProofDate(to) || from > to) {
      return res.status(400).json({ error: 'اختر نطاق تاريخ صالح لحذف الصور' });
    }
    // Prisma stores these timestamps in UTC. Both calendar dates are inclusive in Cairo.
    const count = await prisma.$executeRaw`
      DELETE FROM "OrderPaymentProof"
      WHERE "createdAt" >= ((${from}::date::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC')
        AND "createdAt" < (((${to}::date + 1)::timestamp AT TIME ZONE 'Africa/Cairo') AT TIME ZONE 'UTC')
    `;
    res.json({ count });
  } catch (error) {
    sendSafeError(res, error);
  }
});

app.get(['/api/orders/track/:orderNumber', '/api/orders/lookup/:orderNumber'], async (req, res) => {
  try {
    const rawOrderNum = String(req.params.orderNumber || '').trim().toUpperCase();
    const cleanOrderNumber = rawOrderNum.replace(/[^A-Z0-9-]/g, '');
    const rawPhone = normalizeString(req.query.phone, 40);
    
    if (!cleanOrderNumber) {
      return res.status(400).json({ error: 'رقم الطلب غير صالح' });
    }
    if (!rawPhone) {
      return res.status(400).json({ error: 'رقم الهاتف مطلوب لتتبع الطلب' });
    }

    const queryDigits = rawPhone.replace(/\D/g, '');
    if (!queryDigits) {
      return res.status(400).json({ error: 'رقم الهاتف غير صالح' });
    }

    const order = await prisma.order.findFirst({
      where: {
        OR: [
          { orderNumber: cleanOrderNumber },
          { orderNumber: rawOrderNum },
          { orderNumber: { contains: cleanOrderNumber } }
        ]
      },
      include: { items: true }
    });

    if (!order) {
      return res.status(404).json({ error: 'الطلب غير موجود. يرجى التأكد من رقم الطلب' });
    }

    const dbPhone = String(order.customerPhone || '');
    const dbDigits = dbPhone.replace(/\D/g, '');

    const last9Query = queryDigits.slice(-9);
    const last9Db = dbDigits.slice(-9);

    const isMatch = dbDigits === queryDigits ||
      dbPhone.includes(rawPhone) ||
      rawPhone.includes(dbPhone) ||
      (last9Query.length >= 9 && dbDigits.includes(last9Query)) ||
      (last9Db.length >= 9 && queryDigits.includes(last9Db));

    if (!isMatch) {
      return res.status(403).json({ error: 'رقم الهاتف غير مطابق لبيانات هذا الطلب' });
    }

    res.json({
      id: order.id,
      orderNumber: order.orderNumber,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: order.customerEmail,
      governorate: order.governorate,
      district: order.district,
      address: order.address,
      building: order.building,
      floor: order.floor,
      apartment: order.apartment,
      notes: order.notes,
      paymentMethod: order.paymentMethod,
      shippingFee: order.shippingFee,
      total: order.total,
      status: order.status,
      shippingRef: order.shippingRef,
      createdAt: order.createdAt,
      items: order.items
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

const receivePaymentProof = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 1, fieldSize: 256 * 1024 },
}).single('paymentProof');

function readOrderUpload(req, res, next) {
  if (!req.is('multipart/form-data')) return next();
  receivePaymentProof(req, res, error => {
    if (error) {
      const tooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge ? 'حجم صورة إثبات التحويل يجب ألا يتجاوز 8 ميجابايت' : 'تعذر قراءة صورة إثبات التحويل',
      });
    }
    try {
      req.body = JSON.parse(req.body.order);
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new Error();
    } catch {
      return res.status(400).json({ error: 'بيانات الطلب غير صالحة' });
    }
    next();
  });
}

app.post('/api/orders', ordersLimiter, optionalAuthenticate, readOrderUpload, async (req, res) => {
  const { 
    customerName, customerEmail, customerPhone, governorate, district, 
    address, building, floor, apartment, notes, paymentMethod, items,
    language
  } = req.body || {};
  const orderLanguage = language === 'en' ? 'en' : 'ar';
  
  try {
    if (!['cod', 'instapay', 'wallet'].includes(paymentMethod)) {
      return res.status(400).json({ error: 'اختر طريقة دفع صالحة' });
    }
    if (paymentMethod !== 'cod' && !req.file) {
      return res.status(400).json({ error: 'ارفع صورة إثبات التحويل لإتمام الطلب' });
    }
    const paymentProof = paymentMethod === 'cod' ? null : await compressPaymentProof(req.file.buffer);
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) return res.status(400).json({ error: 'سلة المنتجات غير صالحة' });
    const cleanCustomerName = normalizeString(customerName, 120);
    const cleanCustomerPhone = normalizeString(customerPhone, 80);
    const cleanGovernorate = normalizeString(governorate, 80);
    const cleanDistrict = normalizeString(district, 120);
    const cleanAddress = normalizeString(address, 500);
    if (!cleanCustomerName || !cleanCustomerPhone || !cleanGovernorate || !cleanDistrict || !cleanAddress) {
      return res.status(400).json({ error: 'بيانات الشحن الأساسية مطلوبة' });
    }

    const requestedItems = items.map(item => ({
      id: String(item.id || '').slice(0, 120),
      quantity: Math.min(Math.max(Number.parseInt(item.quantity, 10) || 1, 1), 20),
      size: item.size ? normalizeString(item.size, 120) : ''
    })).filter(item => item.id);
    if (requestedItems.length === 0) return res.status(400).json({ error: 'سلة المنتجات غير صالحة' });

    const dbProducts = await prisma.product.findMany({
      where: { id: { in: requestedItems.map(item => item.id) } },
      select: { id: true, title: true, price: true, image: true, sizeOptions: true }
    });
    const productById = new Map(dbProducts.map(product => [product.id, product]));
    const orderItems = requestedItems.map(item => {
      const product = productById.get(item.id);
      if (!product) {
        const error = new Error('منتج غير صالح في السلة');
        error.status = 400;
        throw error;
      }

      let unitPrice = Number(product.price);
      let title = product.title;
      if (item.size && product.sizeOptions) {
        try {
          const options = JSON.parse(product.sizeOptions);
          const selected = Array.isArray(options) ? options.find(option => String(option.size) === item.size) : null;
          if (selected) {
            unitPrice = optionalSizePrice(selected.price, unitPrice);
            title = `${product.title} (${selected.size})`;
          }
        } catch (e) {}
      }

      return { productId: product.id, title, price: unitPrice, quantity: item.quantity, image: product.image };
    });

    const subtotal = orderItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const codFee = paymentMethod === 'cod' ? 15 : 0;
    const shippingFee = codFee;
    const calculatedTotal = subtotal + shippingFee;
    const orderNumber = `ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomInt(1000, 9999)}`;

    const order = await prisma.order.create({
      data: {
        orderNumber,
        customerName: cleanCustomerName,
        customerEmail: normalizeString(customerEmail, 160) || null,
        customerPhone: cleanCustomerPhone,
        governorate: cleanGovernorate,
        district: cleanDistrict,
        address: cleanAddress,
        building: normalizeString(building, 50) || null,
        floor: normalizeString(floor, 50) || null,
        apartment: normalizeString(apartment, 50) || null,
        notes: normalizeString(notes, 500) || null,
        paymentMethod,
        ...(paymentProof ? { paymentProof: { create: { image: paymentProof } } } : {}),
        total: calculatedTotal,
        shippingFee,
        userId: req.user?.id || null,
        shippingRef: null,
        items: {
          create: orderItems
        }
      },
      include: { items: true }
    });
    res.status(201).json(order);

    // Send order confirmation message via WhatsApp asynchronously
    const itemsListText = orderLanguage === 'en'
      ? (order.items && order.items.length > 0 
          ? order.items.map(item => `• ${item.title} (Qty: ${item.quantity})`).join('\n')
          : '')
      : (order.items && order.items.length > 0 
          ? order.items.map(item => `• ${item.title} (العدد: ${item.quantity})`).join('\n')
          : '');

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://the-vitahub.com';
    
    const paymentMethodText = orderLanguage === 'en'
      ? (order.paymentMethod === 'cod' ? 'Cash on Delivery' : (order.paymentMethod === 'instapay' ? 'InstaPay' : 'Electronic Wallet'))
      : (order.paymentMethod === 'cod' ? 'الدفع عند الاستلام' : (order.paymentMethod === 'instapay' ? 'إنستاباي' : 'المحفظة الإلكترونية'));

    const shippingFeeText = orderLanguage === 'en'
      ? (order.shippingFee === 0 ? 'Free' : `${order.shippingFee} EGP`)
      : (order.shippingFee === 0 ? 'مجاني' : `${order.shippingFee} ج.م`);

    const orderMessage = orderLanguage === 'en'
      ? `Hello ${order.customerName},

Your order has been successfully placed at The VitaHub.

Order details (#${order.orderNumber}):
${itemsListText}

Shipping & Delivery: ${shippingFeeText}
Total Price: ${order.total} EGP
Payment Method: ${paymentMethodText}

Website Link: ${siteUrl}
Thank you for shopping with us.`
      : `مرحباً ${order.customerName}،

تم استلام طلبك بنجاح في متجر The VitaHub.

تفاصيل طلبك (#${order.orderNumber}):
${itemsListText}

الشحن والتوصيل: ${shippingFeeText}
إجمالي السعر: ${order.total} ج.م
طريقة الدفع: ${paymentMethodText}

رابط الموقع: ${siteUrl}
شكراً لتسوقك معنا.`;

    sendWhatsAppMessage(order.customerPhone, orderMessage);

    // Send admin notification email immediately for every order
    sendAdminOrderNotificationEmail(prisma, order, paymentProof);

    // Send order confirmation email asynchronously if customer email is provided
    if (order.customerEmail) {
      sendOrderConfirmationEmail(prisma, order, orderLanguage);
    }

    // Forward Purchase server-side to Meta CAPI using orderNumber as event_id for browser deduplication
    const orderClientIp = resolveClientIp(req);
    const orderCookies = parseMetaCookies(req.headers.cookie);
    void metaCapi.sendEvent({
      eventName: 'Purchase',
      eventId: order.orderNumber || order.id,
      url: req.headers.referer || `${siteUrl}/checkout`,
      metadata: order,
      userData: {
        clientIp: orderClientIp || null,
        userAgent: req.headers['user-agent'] || null,
        fbp: (typeof req.body?.fbp === 'string' && req.body.fbp.trim()) || orderCookies.fbp || null,
        fbc: (typeof req.body?.fbc === 'string' && req.body.fbc.trim()) || orderCookies.fbc || null,
        email: order.customerEmail,
        phone: order.customerPhone,
        firstName: order.customerName,
        externalId: order.userId,
      },
    });
  } catch (error) {
    console.error('POST /api/orders error:', error);
    const status = error.status || 500;
    const message = status < 500 ? error.message : 'حدث خطأ أثناء معالجة الطلب، يرجى المحاولة لاحقاً';
    res.status(status).json({ error: message });
  }
});

// ── User Specific Orders ─────────────────────────────────────────
app.get('/api/my-orders', authenticate, async (req, res) => {
  try {
    const page = parsePositiveInt(req.query.page, 1, 100000);
    const limit = parsePositiveInt(req.query.limit, 50, 100);
    const orders = await prisma.order.findMany({
      where: { userId: req.user.id },
      skip: (page - 1) * limit,
      take: limit,
      include: { items: true },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء جلب الطلبات');
  }
});

app.delete('/api/my-orders/:id', authenticate, async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id }
    });

    if (!order) {
      return res.status(404).json({ error: 'الطلب غير موجود' });
    }

    // Check if the order belongs to the logged-in user
    if (order.userId !== req.user.id) {
      return res.status(403).json({ error: 'غير مصرح لك بإلغاء هذا الطلب' });
    }

    // Check if the order status is pending
    if (order.status !== 'pending') {
      return res.status(400).json({ error: 'لا يمكن إلغاء الطلب بعد شحنه أو توصيله' });
    }

    // Wrap multi-table deletion in a transaction
    await prisma.$transaction(async (tx) => {
      await tx.orderItem.deleteMany({
        where: { orderId: req.params.id }
      });
      await tx.order.delete({
        where: { id: req.params.id }
      });
    });

    res.json({ message: 'تم إلغاء الطلب وحذفه بنجاح' });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء إلغاء الطلب');
  }
});

app.patch('/api/orders/:id', adminAuthenticate, async (req, res) => {
  try {
    const data = pick(req.body, ['status', 'shippingRef']);
    if (data.status && !['pending', 'shipped', 'delivered', 'cancelled'].includes(data.status)) {
      return res.status(400).json({ error: 'حالة الطلب غير صالحة' });
    }
    const order = await prisma.order.update({
      where: { id: req.params.id },
      data
    });

    await logAudit('ORDER_STATUS_UPDATE', {
      userId: req.user.id,
      resource: 'Order',
      details: JSON.stringify({ orderId: req.params.id, updates: data }),
      ip: req.ip
    });

    res.json(order);
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تحديث الطلب');
  }
});

app.delete('/api/orders/:id', adminAuthenticate, async (req, res) => {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.orderItem.deleteMany({
        where: { orderId: req.params.id }
      });
      await tx.order.delete({
        where: { id: req.params.id }
      });
    });

    await logAudit('ORDER_DELETE', {
      userId: req.user.id,
      resource: 'Order',
      details: JSON.stringify({ orderId: req.params.id }),
      ip: req.ip
    });

    res.json({ message: 'Order deleted successfully' });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء حذف الطلب');
  }
});

app.post('/api/orders/:id/ship', adminAuthenticate, async (req, res) => {
  try {
    const order = await prisma.order.findUnique({
      where: { id: req.params.id },
      include: { items: true }
    });
    
    if (!order) return res.status(404).json({ error: 'Order not found' });
    
    // Aramex Integration Logic using credentials from .env
    const trackingNumber = `ARX${Math.floor(100000000 + Math.random() * 900000000)}`;
    
    console.log(`[Aramex] Shipping Order #${order.orderNumber}`);
    console.log(`[Aramex] Using Account: ${process.env.ARAMEX_ACCOUNT_NUMBER || 'N/A'}`);
    
    const updatedOrder = await prisma.order.update({
      where: { id: req.params.id },
      data: {
        status: 'shipped',
        shippingRef: trackingNumber
      }
    });
    
    res.json({ 
      message: 'تم إرسال الطلب لشركة الشحن بنجاح', 
      trackingNumber, 
      order: updatedOrder 
    });
  } catch (error) {
    sendSafeError(res, error);
  }
});

// ── Backup & Restore Endpoints ────────────────────────────────
const { generateFullStoreBackup, streamFullStoreBackup, restoreFullStoreBackup } = require('./src/services/backupService');
const { createBackupJobService } = require('./src/services/backupJobService');
const { generateProductImageAudit, REPORT_TYPE } = require('./src/services/productImageAuditService');

const backupJobs = createBackupJobService(prisma, path.join(__dirname, 'uploads'));

function resolveDirectBackupDownloadUrl(req, jobPath) {
  const configured = (process.env.PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
  if (configured) return `${configured}${jobPath}`;
  const reqHost = String(req.get('host') || '').toLowerCase();
  if (reqHost.includes('api.the-vitahub.com')) {
    return `https://${reqHost}${jobPath}`;
  }
  if (SITE_URL.includes('the-vitahub.com') && process.env.NODE_ENV === 'production') {
    return `https://api.the-vitahub.com${jobPath}`;
  }
  return jobPath;
}

function serializeBackupJob(req, job) {
  if (!job) return null;
  const downloadPath = job.status === 'ready' && job.ticket
    ? `/api/admin/backup/jobs/${encodeURIComponent(job.id)}/download?ticket=${encodeURIComponent(job.ticket)}`
    : null;
  const { ticket: _omitTicket, ...rest } = job;
  return {
    ...rest,
    downloadUrl: downloadPath ? resolveDirectBackupDownloadUrl(req, downloadPath) : null,
  };
}

let productImageAudit;
app.get('/api/admin/settings/product-image-audit', adminAuthenticate, async (_req, res) => {
  try {
    if (!productImageAudit) {
      productImageAudit = generateProductImageAudit(prisma, { siteUrl: SITE_URL })
        .finally(() => { productImageAudit = null; });
    }
    const report = await productImageAudit;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
    res.set({
      'Content-Type': REPORT_TYPE,
      'Content-Disposition': `attachment; filename="vitahub-product-image-audit-${date}.xlsx"`,
      'Content-Length': report.buffer.length,
      'Cache-Control': 'no-store',
      'Access-Control-Expose-Headers': 'X-Audit-Total, X-Audit-Affected, X-Audit-Review',
      'X-Audit-Total': String(report.total),
      'X-Audit-Affected': String(report.affected),
      'X-Audit-Review': String(report.reviewOnly),
    });
    res.send(report.buffer);
  } catch (error) {
    sendSafeError(res, error, 'تعذر فحص صور المنتجات.');
  }
});

const BACKUP_TICKET_TTL_MS = 90 * 1000;
const backupDownloadTickets = new Map();

function pruneBackupTickets(now = Date.now()) {
  for (const [token, entry] of backupDownloadTickets.entries()) {
    if (entry.expiresAt <= now) backupDownloadTickets.delete(token);
  }
}

app.post('/api/admin/backup/ticket', adminAuthenticate, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawType = req.body?.type || req.query.type;
  const type = rawType === 'data' ? 'data' : 'full';
  pruneBackupTickets();
  const ticket = crypto.randomBytes(32).toString('hex');
  backupDownloadTickets.set(ticket, {
    userId: req.user.id,
    type,
    expiresAt: Date.now() + BACKUP_TICKET_TTL_MS,
  });
  res.json({ ticket, expiresIn: 90 });
});

async function authenticateBackupDownload(req, res, next) {
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
  if (ticket) {
    pruneBackupTickets();
    const record = backupDownloadTickets.get(ticket);
    if (!record) {
      return res.status(401).json({ error: 'تصريح التحميل منتهي أو غير صالح. أعد المحاولة.' });
    }
    const requestedType = req.query.type === 'data' ? 'data' : 'full';
    if (record.type !== requestedType) {
      return res.status(403).json({ error: 'تصريح التحميل لا يطابق نوع النسخة المطلوبة.' });
    }
    req.user = { id: record.userId, role: 'admin' };
    return next();
  }
  return adminAuthenticate(req, res, next);
}

app.post('/api/admin/backup/jobs', adminAuthenticate, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const type = req.body?.type === 'data' || req.query.type === 'data' ? 'data' : 'full';
    const job = await backupJobs.startBackupJob({ type, userId: req.user.id });
    res.status(job.status === 'ready' ? 200 : 202).json(serializeBackupJob(req, job));
  } catch (error) {
    sendSafeError(res, error, 'فشل في بدء تجهيز النسخة الاحتياطية');
  }
});

app.get('/api/admin/backup/jobs/:id', adminAuthenticate, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const job = backupJobs.getBackupJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'مهمة النسخة الاحتياطية غير موجودة أو انتهت صلاحيتها.' });
  res.json(serializeBackupJob(req, job));
});

app.get('/api/admin/backup/jobs/:id/download', async (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
  if (!ticket) {
    let authorized = false;
    await adminAuthenticate(req, res, () => { authorized = true; });
    if (!authorized) return;
  }

  const resolved = await backupJobs.resolveDownloadJob(req.params.id, ticket || null);
  if (resolved.error) {
    return res.status(resolved.status).json({ error: resolved.error });
  }

  const { job } = resolved;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${job.filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  return res.sendFile(job.filePath, { acceptRanges: true, lastModified: true, etag: true }, err => {
    if (err && !res.headersSent) {
      sendSafeError(res, err, 'تعذر إرسال ملف النسخة الاحتياطية');
    }
  });
});

app.get('/api/admin/backup', authenticateBackupDownload, async (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);
  const controller = new AbortController();
  const handleClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', handleClose);

  try {
    const uploadsDir = path.join(__dirname, 'uploads');
    const type = req.query.type || 'full';
    const includeMedia = type !== 'data' && req.query.media !== 'false';
    const dateStr = new Date().toISOString().slice(0, 10);
    const filenamePrefix = includeMedia ? 'the-vitahub-full-backup' : 'the-vitahub-data-backup';

    await streamFullStoreBackup(prisma, uploadsDir, res, {
      includeMedia,
      signal: controller.signal,
      onReady: ({ contentLength }) => {
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${filenamePrefix}-${dateStr}.zip"`);
        res.setHeader('Content-Length', String(contentLength));
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        res.setHeader('X-Accel-Buffering', 'no');
      },
    });
    if (!res.writableEnded) res.end();
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed) res.destroy(error);
      return;
    }
    sendSafeError(res, error, 'فشل في إنشاء النسخة الاحتياطية');
  } finally {
    res.off('close', handleClose);
  }
});

app.post('/api/admin/restore', adminAuthenticate, backupUpload.single('backup'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No backup file uploaded' });
  try {
    const uploadsDir = path.join(__dirname, 'uploads');
    const result = await restoreFullStoreBackup(prisma, req.file.buffer, uploadsDir, req.user);
    res.json({
      message: 'تم استعادة النسخة الاحتياطية بنجاح مع الحفاظ على الروابط والـ SEO',
      ...result
    });
  } catch (error) {
    sendSafeError(res, error, 'فشل في استعادة النسخة الاحتياطية');
  }
});

app.post('/api/admin/clean-base64-images', adminAuthenticate, async (req, res) => {
  const PLACEHOLDER_IMAGE = "https://placehold.co/400x400?text=No+Image";

  const HERO_DEFAULTS = {
    image: "https://images.unsplash.com/photo-1556228578-8c89e6adf883?w=700&q=80",
    side1Image: "https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=400&q=80",
    side2Image: "https://images.unsplash.com/photo-1571781926291-c477ebfd024b?w=400&q=80",
  };

  function isBase64Image(str) {
    if (typeof str !== 'string') return false;
    const trimmed = str.trim();
    return trimmed.startsWith('data:image/') || trimmed.startsWith('data:') || trimmed.includes(';base64,');
  }

  function cleanImagesList(imagesStr) {
    if (!imagesStr) return null;
    const list = imagesStr.split(',')
      .map(img => img.trim())
      .filter(img => img && !isBase64Image(img));
    return list.length > 0 ? list.join(',') : null;
  }

  function cleanSlidesJson(slidesStr) {
    if (!slidesStr) return null;
    try {
      const slides = JSON.parse(slidesStr);
      if (!Array.isArray(slides)) return slidesStr;
      let modified = false;
      const cleanedSlides = slides.map(slide => {
        if (slide && isBase64Image(slide.image)) {
          modified = true;
          return { ...slide, image: HERO_DEFAULTS.image };
        }
        return slide;
      });
      return modified ? JSON.stringify(cleanedSlides) : slidesStr;
    } catch (e) {
      return slidesStr;
    }
  }

  try {
    let totalUpdated = 0;

    // 1. Categories
    const categories = await prisma.category.findMany();
    for (const item of categories) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.category.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 2. Brands
    const brands = await prisma.brand.findMany();
    for (const item of brands) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.brand.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 3. Products
    const products = await prisma.product.findMany();
    for (const item of products) {
      let needsUpdate = false;
      const updateData = {};

      if (isBase64Image(item.image)) {
        needsUpdate = true;
        updateData.image = PLACEHOLDER_IMAGE;
      }

      if (item.images) {
        const cleanedImages = cleanImagesList(item.images);
        if (cleanedImages !== item.images) {
          needsUpdate = true;
          updateData.images = cleanedImages;
        }
      }

      if (needsUpdate) {
        totalUpdated++;
        await prisma.product.update({
          where: { id: item.id },
          data: updateData
        });
      }
    }

    // 4. Offers
    const offers = await prisma.offer.findMany();
    for (const item of offers) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.offer.update({
          where: { id: item.id },
          data: { image: PLACEHOLDER_IMAGE }
        });
      }
    }

    // 5. Blogs
    const blogs = await prisma.blog.findMany();
    for (const item of blogs) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.blog.update({
          where: { id: item.id },
          data: { image: PLACEHOLDER_IMAGE }
        });
      }
    }

    // 6. Hero
    const heros = await prisma.hero.findMany();
    for (const item of heros) {
      let needsUpdate = false;
      const updateData = {};

      if (isBase64Image(item.image)) {
        needsUpdate = true;
        updateData.image = HERO_DEFAULTS.image;
      }
      if (isBase64Image(item.side1Image)) {
        needsUpdate = true;
        updateData.side1Image = HERO_DEFAULTS.side1Image;
      }
      if (isBase64Image(item.side2Image)) {
        needsUpdate = true;
        updateData.side2Image = HERO_DEFAULTS.side2Image;
      }
      if (isBase64Image(item.prod1Image)) {
        needsUpdate = true;
        updateData.prod1Image = null;
      }
      if (isBase64Image(item.prod2Image)) {
        needsUpdate = true;
        updateData.prod2Image = null;
      }
      if (isBase64Image(item.prod3Image)) {
        needsUpdate = true;
        updateData.prod3Image = null;
      }
      if (isBase64Image(item.prod4Image)) {
        needsUpdate = true;
        updateData.prod4Image = null;
      }
      if (item.slides) {
        const cleanedSlides = cleanSlidesJson(item.slides);
        if (cleanedSlides !== item.slides) {
          needsUpdate = true;
          updateData.slides = cleanedSlides;
        }
      }

      if (needsUpdate) {
        totalUpdated++;
        await prisma.hero.update({
          where: { id: item.id },
          data: updateData
        });
      }
    }

    // 7. OrderItems
    const orderItems = await prisma.orderItem.findMany();
    for (const item of orderItems) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.orderItem.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 8. MedicalTips
    const medicalTips = await prisma.medicalTip.findMany();
    for (const item of medicalTips) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.medicalTip.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    res.json({ message: 'تم تنظيف قاعدة البيانات بنجاح وحذف كافة الصور الـ Base64', count: totalUpdated });
  } catch (error) {
    sendSafeError(res, error, 'حدث خطأ أثناء تنظيف قاعدة البيانات');
  }
});

app.get('/api/debug-images', adminAuthenticate, async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const categories = await prisma.category.findMany({ select: { id: true, name: true, image: true }, take: 10 });
    const products = await prisma.product.findMany({ select: { id: true, title: true, image: true, images: true }, take: 10 });
    res.json({ categories, products });
  } catch (error) {
    console.error('debug-images error:', error);
    res.status(500).json({ error: 'حدث خطأ' });
  }
});

app.use((err, req, res, next) => {
  const reqId = crypto.randomBytes(4).toString('hex');
  console.error(`[ERR:${reqId}]`, err);
  const status = err.status || (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  // Never expose internal error details to the client
  const userMessage = status < 500
    ? (err.code === 'LIMIT_FILE_SIZE' ? 'حجم الملف يتجاوز الحد المسموح للرفع.' : err.message || 'طلب غير صالح')
    : 'حدث خطأ في الخادم';
  res.status(status).json({ error: userMessage, requestId: reqId });
});


async function runAutoCleanup() {
  console.log('[Auto-Cleanup] Starting background database cleanup for Base64 images...');
  const PLACEHOLDER_IMAGE = "https://placehold.co/400x400?text=No+Image";

  const HERO_DEFAULTS = {
    image: "https://images.unsplash.com/photo-1556228578-8c89e6adf883?w=700&q=80",
    side1Image: "https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=400&q=80",
    side2Image: "https://images.unsplash.com/photo-1571781926291-c477ebfd024b?w=400&q=80",
  };

  function isBase64Image(str) {
    if (typeof str !== 'string') return false;
    const trimmed = str.trim();
    return trimmed.startsWith('data:image/') || trimmed.startsWith('data:') || trimmed.includes(';base64,');
  }

  function cleanImagesList(imagesStr) {
    if (!imagesStr) return null;
    const list = imagesStr.split(',')
      .map(img => img.trim())
      .filter(img => img && !isBase64Image(img));
    return list.length > 0 ? list.join(',') : null;
  }

  function cleanSlidesJson(slidesStr) {
    if (!slidesStr) return null;
    try {
      const slides = JSON.parse(slidesStr);
      if (!Array.isArray(slides)) return slidesStr;
      let modified = false;
      const cleanedSlides = slides.map(slide => {
        if (slide && isBase64Image(slide.image)) {
          modified = true;
          return { ...slide, image: HERO_DEFAULTS.image };
        }
        return slide;
      });
      return modified ? JSON.stringify(cleanedSlides) : slidesStr;
    } catch (e) {
      return slidesStr;
    }
  }

  try {
    let totalUpdated = 0;

    // 1. Categories
    const categories = await prisma.category.findMany();
    for (const item of categories) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.category.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 2. Brands
    const brands = await prisma.brand.findMany();
    for (const item of brands) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.brand.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 3. Products
    const products = await prisma.product.findMany();
    for (const item of products) {
      let needsUpdate = false;
      const updateData = {};

      if (isBase64Image(item.image)) {
        needsUpdate = true;
        updateData.image = PLACEHOLDER_IMAGE;
      }

      if (item.images) {
        const cleanedImages = cleanImagesList(item.images);
        if (cleanedImages !== item.images) {
          needsUpdate = true;
          updateData.images = cleanedImages;
        }
      }

      if (needsUpdate) {
        totalUpdated++;
        await prisma.product.update({
          where: { id: item.id },
          data: updateData
        });
      }
    }

    // 4. Offers
    const offers = await prisma.offer.findMany();
    for (const item of offers) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.offer.update({
          where: { id: item.id },
          data: { image: PLACEHOLDER_IMAGE }
        });
      }
    }

    // 5. Blogs
    const blogs = await prisma.blog.findMany();
    for (const item of blogs) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.blog.update({
          where: { id: item.id },
          data: { image: PLACEHOLDER_IMAGE }
        });
      }
    }

    // 6. Hero
    const heros = await prisma.hero.findMany();
    for (const item of heros) {
      let needsUpdate = false;
      const updateData = {};

      if (isBase64Image(item.image)) {
        needsUpdate = true;
        updateData.image = HERO_DEFAULTS.image;
      }
      if (isBase64Image(item.side1Image)) {
        needsUpdate = true;
        updateData.side1Image = HERO_DEFAULTS.side1Image;
      }
      if (isBase64Image(item.side2Image)) {
        needsUpdate = true;
        updateData.side2Image = HERO_DEFAULTS.side2Image;
      }
      if (isBase64Image(item.prod1Image)) {
        needsUpdate = true;
        updateData.prod1Image = null;
      }
      if (isBase64Image(item.prod2Image)) {
        needsUpdate = true;
        updateData.prod2Image = null;
      }
      if (isBase64Image(item.prod3Image)) {
        needsUpdate = true;
        updateData.prod3Image = null;
      }
      if (isBase64Image(item.prod4Image)) {
        needsUpdate = true;
        updateData.prod4Image = null;
      }
      if (item.slides) {
        const cleanedSlides = cleanSlidesJson(item.slides);
        if (cleanedSlides !== item.slides) {
          needsUpdate = true;
          updateData.slides = cleanedSlides;
        }
      }

      if (needsUpdate) {
        totalUpdated++;
        await prisma.hero.update({
          where: { id: item.id },
          data: updateData
        });
      }
    }

    // 7. OrderItems
    const orderItems = await prisma.orderItem.findMany();
    for (const item of orderItems) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.orderItem.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    // 8. MedicalTips
    const medicalTips = await prisma.medicalTip.findMany();
    for (const item of medicalTips) {
      if (isBase64Image(item.image)) {
        totalUpdated++;
        await prisma.medicalTip.update({
          where: { id: item.id },
          data: { image: null }
        });
      }
    }

    if (totalUpdated > 0) {
      console.log(`[Auto-Cleanup] Completed. Cleaned up Base64 images from ${totalUpdated} database records.`);
    } else {
      console.log(`[Auto-Cleanup] No Base64 images found. Database is clean.`);
    }
  } catch (error) {
    console.error('[Auto-Cleanup] Error during background database cleanup:', error);
  }
}

const server = app.listen(PORT, LISTEN_HOST, () => {
  console.log(`Server is running on port ${PORT}`);
  if (process.env.WHATSAPP_ENABLED !== 'false') initWhatsApp();

  if (process.env.AUTO_IMAGE_CLEANUP_ENABLED !== 'false') {
    runAutoCleanup();
    setInterval(runAutoCleanup, 24 * 60 * 60 * 1000);
  }
});

// Keep idle sockets open longer than upstream 60s reverse-proxy / Next.js proxy pools to avoid ECONNRESET.
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
