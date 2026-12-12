const AdmZip = require('adm-zip');
const fs = require('fs');
const path = require('path');
const { invalidateCatalogCache } = require('./catalogFeedService');
const {
  createStreamingZip,
  collectStreamingZip,
  prepareBufferEntry,
  prepareFileEntry,
  computeTotalSize,
} = require('../utils/streamingZip');

const SKIP_BACKUP_DIRS = new Set(['catalog-cache']);
const SKIP_BACKUP_EXTENSIONS = new Set(['.xlsx', '.xls', '.xlsm', '.csv', '.zip']);

async function listBackupUploadFiles(uploadsDir, relativePrefix = '') {
  const currentDir = relativePrefix ? path.join(uploadsDir, relativePrefix) : uploadsDir;
  const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_BACKUP_DIRS.has(entry.name)) continue;
      const nextPrefix = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      files.push(...await listBackupUploadFiles(uploadsDir, nextPrefix));
    } else if (entry.isFile() && !entry.name.endsWith('.tmp') && !SKIP_BACKUP_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      files.push({ relPath, fullPath: path.join(currentDir, entry.name) });
    }
  }
  return files;
}

function getExtensionFromMime(mimeType, url) {
  if (mimeType) {
    if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return 'jpg';
    if (mimeType.includes('png')) return 'png';
    if (mimeType.includes('webp')) return 'webp';
    if (mimeType.includes('avif')) return 'avif';
  }
  const cleanUrl = url.split('?')[0];
  const ext = path.extname(cleanUrl).toLowerCase().replace('.', '');
  if (['jpg', 'jpeg', 'png', 'webp', 'avif'].includes(ext)) {
    return ext === 'jpeg' ? 'jpg' : ext;
  }
  return 'jpg';
}

async function downloadAndCacheImage(url, baseName, uploadsDir) {
  if (!url || typeof url !== 'string' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
    return null;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      },
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      return null;
    }

    const contentType = res.headers.get('content-type') || '';
    const ext = getExtensionFromMime(contentType, url);
    const fileName = `${baseName}.${ext}`;
    const targetPath = path.join(uploadsDir, fileName);

    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < 200) {
      return null;
    }

    fs.writeFileSync(targetPath, buffer);
    return `/uploads/${fileName}`;
  } catch (err) {
    clearTimeout(timeoutId);
    return null;
  }
}

async function readStoreSnapshot(prisma) {
  const knownTables = [
    'user',
    'category',
    'brand',
    'product',
    'offer',
    'blog',
    'hero',
    'order',
    'orderItem',
    'medicalTip',
    'setting',
    'indexingLog',
    'whatsAppSession',
    'pixelEvent',
    'auditLog',
    'revokedToken'
  ];

  const dynamicTables = Object.keys(prisma).filter(
    (k) => !k.startsWith('_') && !k.startsWith('$') && k !== 'constructor' && typeof prisma[k]?.findMany === 'function'
  );

  const tables = Array.from(new Set([...knownTables, ...dynamicTables]));

  // Read one consistent snapshot. Never turn a failed query into an empty backup table.
  const dbData = await prisma.$transaction(async (tx) => {
    const snapshot = {};
    for (const table of tables) {
      try {
        if (typeof tx[table]?.findMany !== 'function') throw new Error('Database model is unavailable');
        snapshot[table] = await tx[table].findMany();
      } catch (err) {
        throw new Error(`Backup failed while reading table "${table}": ${err.message}`, { cause: err });
      }
    }
    return snapshot;
  }, { isolationLevel: 'RepeatableRead', timeout: 120000, maxWait: 10000 });

  const recordCounts = Object.fromEntries(tables.map(table => [table, dbData[table].length]));
  return { tables, dbData, recordCounts };
}

async function streamFullStoreBackup(prisma, uploadsDir, writable, options = {}) {
  const includeMedia = options.includeMedia !== false;

  if (includeMedia && !fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const { tables, dbData, recordCounts } = await readStoreSnapshot(prisma);

  const preparedEntries = [];
  preparedEntries.push(
    prepareBufferEntry('database.json', Buffer.from(JSON.stringify(dbData, null, 2), 'utf8'))
  );
  for (const table of tables) {
    preparedEntries.push(
      prepareBufferEntry(`tables/${table}.json`, Buffer.from(JSON.stringify(dbData[table], null, 2), 'utf8'))
    );
  }
  preparedEntries.push(
    prepareBufferEntry('README.txt', Buffer.from([
      'نسخة احتياطية لبيانات متجر The VitaHub',
      '',
      'database.json: جميع بيانات الجداول وجميع حقول المنتجات، وهو الملف المستخدم للاستعادة.',
      'tables/product.json: تفاصيل المنتجات كاملة، بما فيها الوصف والسعر والصور والترجمات وحقول SEO والمكونات والاستخدام.',
      'tables/: ملف منفصل لكل جدول لقراءة بيانات الطلبات والأقسام والبراندات والمقالات والإعدادات والسجلات.',
      'manifest.json: فهرس بأعداد السجلات فقط؛ بيانات السجلات موجودة في database.json ومجلد tables.',
      includeMedia ? 'uploads/: ملفات الصور والمرفقات المرفوعة على السيرفر.' : 'نسخة البيانات تحفظ روابط الصور؛ ملفات الصور نفسها متاحة في نوع النسخة الكاملة.',
      '',
      'للاستعادة ارفع ملف ZIP الأصلي بالكامل من لوحة التحكم.',
    ].join('\r\n'), 'utf8'))
  );

  let uploadFilesCount = 0;
  if (includeMedia && fs.existsSync(uploadsDir)) {
    const uploadFiles = (await listBackupUploadFiles(uploadsDir))
      .sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (const file of uploadFiles) {
      const prepared = await prepareFileEntry(`uploads/${file.relPath}`, file.fullPath);
      if (prepared) {
        preparedEntries.push(prepared);
        uploadFilesCount++;
      }
    }
  }

  const manifest = {
    version: '2.2.0',
    complete: true,
    type: includeMedia ? 'full' : 'data',
    generatedAt: new Date().toISOString(),
    description: includeMedia
      ? 'Comprehensive store backup containing 100% database tables, logs, settings, and media files'
      : 'Lightweight database backup containing 100% store tables, settings, and logs',
    tables: recordCounts,
    databaseFile: 'database.json',
    tableFiles: Object.fromEntries(tables.map(table => [table, `tables/${table}.json`])),
    fields: Object.fromEntries(tables.map(table => [table, [...new Set(dbData[table].flatMap(row => Object.keys(row)))]])),
    totalRecords: Object.values(recordCounts).reduce((acc, c) => acc + c, 0),
    uploadedFilesCount: uploadFilesCount
  };
  preparedEntries.push(
    prepareBufferEntry('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'))
  );

  const contentLength = computeTotalSize(preparedEntries);
  if (typeof options.onReady === 'function') {
    options.onReady({ contentLength, totalFiles: uploadFilesCount });
  }

  let bytesWritten = 0;
  let filesProcessed = 0;
  const zip = createStreamingZip(writable, {
    signal: options.signal,
    onProgress: totalBytes => {
      bytesWritten = totalBytes;
    },
  });
  for (const entry of preparedEntries) {
    await zip.writePreparedEntry(entry);
    if (entry.kind === 'file') {
      filesProcessed++;
      if (typeof options.onProgress === 'function') {
        options.onProgress({ filesProcessed, bytesWritten });
      }
    }
  }
  await zip.finalize();
  if (typeof options.onProgress === 'function') {
    options.onProgress({ filesProcessed, bytesWritten: contentLength });
  }
}

async function generateFullStoreBackup(prisma, uploadsDir, options = {}) {
  return collectStreamingZip(writable => streamFullStoreBackup(prisma, uploadsDir, writable, options));
}

async function restoreFullStoreBackup(prisma, zipBuffer, uploadsDir, currentAdminUser) {
  if (!zipBuffer || zipBuffer.length === 0) {
    throw new Error('Empty backup file provided');
  }

  const zip = new AdmZip(zipBuffer);
  const databaseEntry = zip.getEntry('database.json');
  if (!databaseEntry) {
    throw new Error('Invalid backup archive: database.json is missing');
  }

  const dbData = JSON.parse(zip.readAsText(databaseEntry));
  if (!dbData || typeof dbData !== 'object' || Array.isArray(dbData)
    || !Array.isArray(dbData.product) || !Array.isArray(dbData.category) || !Array.isArray(dbData.user)) {
    throw new Error('Invalid backup archive: required database tables are missing');
  }
  const manifestEntry = zip.getEntry('manifest.json');
  if (manifestEntry) {
    const manifest = JSON.parse(zip.readAsText(manifestEntry));
    for (const [table, expectedCount] of Object.entries(manifest.tables || {})) {
      if (!Array.isArray(dbData[table]) || dbData[table].length !== expectedCount) {
        throw new Error(`Invalid backup archive: record count mismatch for table "${table}"`);
      }
    }
  }

  // 1. Extract uploads to uploadsDir
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  let extractedCount = 0;
  const zipEntries = zip.getEntries();
  for (const entry of zipEntries) {
    if (entry.entryName.startsWith('uploads/') && !entry.isDirectory) {
      const relPath = entry.entryName.replace(/^uploads\//, '');
      if (relPath) {
        const targetPath = path.join(uploadsDir, relPath);
        const targetDir = path.dirname(targetPath);
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        fs.writeFileSync(targetPath, entry.getData());
        extractedCount++;
      }
    }
  }

  // 2. Prepare and sanitize categories (preserving exact IDs)
  const categoryMap = new Map();
  const rawCategories = Array.isArray(dbData.category) ? dbData.category : [];
  const sanitizedCategories = rawCategories.map((c) => {
    categoryMap.set(c.id, c);
    return {
      id: c.id,
      name: c.name,
      nameEn: c.nameEn || null,
      image: c.image || null,
      count: typeof c.count === 'number' ? c.count : 0,
      href: c.href || null,
      createdAt: c.createdAt ? new Date(c.createdAt) : new Date()
    };
  });

  // Ensure at least one default category exists for orphaned products
  let defaultCategory = sanitizedCategories[0];
  if (!defaultCategory) {
    defaultCategory = {
      id: 'default-cat-id',
      name: 'فيتامينات ومكملات',
      nameEn: 'Vitamins & Supplements',
      image: null,
      count: 0,
      href: null,
      createdAt: new Date()
    };
    sanitizedCategories.push(defaultCategory);
    categoryMap.set(defaultCategory.id, defaultCategory);
  }

  // 3. Prepare and sanitize brands (preserving exact IDs)
  const brandMap = new Map();
  const rawBrands = Array.isArray(dbData.brand) ? dbData.brand : [];
  const sanitizedBrands = rawBrands.map((b) => {
    brandMap.set(b.id, b);
    return {
      id: b.id,
      name: b.name,
      nameEn: b.nameEn || null,
      image: b.image || null,
      createdAt: b.createdAt ? new Date(b.createdAt) : new Date()
    };
  });

  // 4. Prepare and sanitize products (preserving exact IDs, slugs, and rich fields for SEO)
  const rawProducts = Array.isArray(dbData.product) ? dbData.product : [];
  const sanitizedProducts = rawProducts.map((p) => {
    const validCategoryId = categoryMap.has(p.categoryId) ? p.categoryId : defaultCategory.id;
    const validBrandId = p.brandId && brandMap.has(p.brandId) ? p.brandId : null;

    return {
      id: p.id,
      title: p.title,
      titleEn: p.titleEn || null,
      desc: p.desc || null,
      descEn: p.descEn || null,
      features: p.features || null,
      featuresEn: p.featuresEn || null,
      price: typeof p.price === 'number' ? p.price : parseFloat(p.price) || 0,
      oldPrice: p.oldPrice != null ? (typeof p.oldPrice === 'number' ? p.oldPrice : parseFloat(p.oldPrice) || 0) : null,
      discountType: p.discountType || null,
      discountValue: p.discountValue != null ? (typeof p.discountValue === 'number' ? p.discountValue : parseFloat(p.discountValue) || 0) : null,
      image: p.image || '/placeholder.svg',
      images: p.images || null,
      imageAlt: p.imageAlt || null,
      imageWidth: p.imageWidth ? parseInt(p.imageWidth, 10) : null,
      imageHeight: p.imageHeight ? parseInt(p.imageHeight, 10) : null,
      sizes: p.sizes || null,
      tag: p.tag || null,
      seoTitle: p.seoTitle || null,
      seoTitleEn: p.seoTitleEn || null,
      seoKeywords: p.seoKeywords || null,
      seoDesc: p.seoDesc || null,
      categoryId: validCategoryId,
      brandId: validBrandId,
      createdAt: p.createdAt ? new Date(p.createdAt) : new Date(),
      updatedAt: p.updatedAt ? new Date(p.updatedAt) : new Date(),
      sizeOptions: p.sizeOptions || null,
      specifications: p.specifications || null,
      keyInfo: p.keyInfo || null,
      certifications: p.certifications || null,
      usage: p.usage || null,
      usageEn: p.usageEn || null,
      ingredients: p.ingredients || null,
      ingredientsEn: p.ingredientsEn || null,
      supplementFacts: p.supplementFacts || null,
      warnings: p.warnings || null,
      warningsEn: p.warningsEn || null,
      disclaimer: p.disclaimer || null,
      disclaimerEn: p.disclaimerEn || null,
      seoKeywordsEn: p.seoKeywordsEn || null,
      seoDescEn: p.seoDescEn || null,
      dosageCalculator: p.dosageCalculator || null,
      faqs: p.faqs || null,
      expiryDate: p.expiryDate || null
    };
  });

  // 5. Prepare users (protect current admin session)
  const rawUsers = Array.isArray(dbData.user) ? dbData.user : [];
  const userEmails = new Set();
  const userIds = new Set();
  const sanitizedUsers = [];

  for (const u of rawUsers) {
    if (!u.email) continue;
    userEmails.add(u.email.toLowerCase());
    userIds.add(u.id);
    sanitizedUsers.push({
      id: u.id,
      email: u.email.toLowerCase(),
      password: u.password,
      name: u.name || null,
      phone: u.phone || null,
      role: u.role || 'customer',
      cart: u.cart || null,
      resetOtpCode: null,
      resetOtpExpires: null,
      createdAt: u.createdAt ? new Date(u.createdAt) : new Date(),
      updatedAt: u.updatedAt ? new Date(u.updatedAt) : new Date()
    });
  }

  // If current active admin is not in the backup, preserve their account
  if (currentAdminUser && currentAdminUser.email && !userEmails.has(currentAdminUser.email.toLowerCase())) {
    const existingAdminInDb = await prisma.user.findUnique({ where: { email: currentAdminUser.email.toLowerCase() } });
    if (existingAdminInDb) {
      sanitizedUsers.push(existingAdminInDb);
      userIds.add(existingAdminInDb.id);
    }
  }

  // 6. Execute atomic restore
  await prisma.$transaction(async (tx) => {
    // Delete dependent tables in reverse dependency order
    if (tx.orderItem) await tx.orderItem.deleteMany();
    if (tx.order) await tx.order.deleteMany();
    if (tx.product) await tx.product.deleteMany();
    if (tx.category) await tx.category.deleteMany();
    if (tx.brand) await tx.brand.deleteMany();
    if (tx.offer) await tx.offer.deleteMany();
    if (tx.blog) await tx.blog.deleteMany();
    if (tx.hero) await tx.hero.deleteMany();
    if (tx.medicalTip) await tx.medicalTip.deleteMany();
    if (tx.setting) await tx.setting.deleteMany();
    if (tx.indexingLog) await tx.indexingLog.deleteMany();
    if (tx.whatsAppSession) await tx.whatsAppSession.deleteMany();
    if (tx.pixelEvent) await tx.pixelEvent.deleteMany();
    if (tx.auditLog) await tx.auditLog.deleteMany();
    if (tx.revokedToken) await tx.revokedToken.deleteMany();
    if (tx.user) await tx.user.deleteMany();

    // Insert Users
    if (sanitizedUsers.length > 0) {
      await tx.user.createMany({ data: sanitizedUsers });
    }

    // Insert Categories
    if (sanitizedCategories.length > 0) {
      await tx.category.createMany({ data: sanitizedCategories });
    }

    // Insert Brands
    if (sanitizedBrands.length > 0) {
      await tx.brand.createMany({ data: sanitizedBrands });
    }

    // Insert Products (maintains exact cuid IDs and all SEO fields)
    if (sanitizedProducts.length > 0) {
      await tx.product.createMany({ data: sanitizedProducts });
    }

    // Insert Offers
    if (Array.isArray(dbData.offer) && dbData.offer.length > 0) {
      const sanitizedOffers = dbData.offer.map((o) => ({
        id: o.id,
        title: o.title,
        discount: o.discount,
        image: o.image,
        productId: o.productId || null,
        createdAt: o.createdAt ? new Date(o.createdAt) : new Date()
      }));
      await tx.offer.createMany({ data: sanitizedOffers });
    }

    // Insert Blogs
    if (Array.isArray(dbData.blog) && dbData.blog.length > 0) {
      const sanitizedBlogs = dbData.blog.map((b) => ({
        id: b.id,
        title: b.title,
        excerpt: b.excerpt,
        content: b.content,
        image: b.image,
        category: b.category,
        readTime: b.readTime,
        date: b.date,
        createdAt: b.createdAt ? new Date(b.createdAt) : new Date()
      }));
      await tx.blog.createMany({ data: sanitizedBlogs });
    }

    // Insert Hero Section
    if (Array.isArray(dbData.hero) && dbData.hero.length > 0) {
      const h = dbData.hero[0];
      await tx.hero.create({
        data: {
          id: h.id || 'hero-section',
          title: h.title || 'العناية تبدأ من هنا',
          subtitle: h.subtitle || 'مجموعة مختارة من أفضل منتجات العناية والشعر',
          image: h.image || 'https://images.unsplash.com/photo-1556228578-8c89e6adf883?w=700&q=80',
          buttonText: h.buttonText || 'تسوق الآن',
          buttonLink: h.buttonLink || '/products',
          side1Title: h.side1Title || 'الأقسام',
          side1Desc: h.side1Desc || 'تصفح كافة التصنيفات',
          side1Image: h.side1Image || 'https://images.unsplash.com/photo-1584308666744-24d5c474f2ae?w=400&q=80',
          side1Link: h.side1Link || '/categories',
          side2Title: h.side2Title || 'عروض حصرية',
          side2Desc: h.side2Desc || 'خصومات لفترة محدودة',
          side2Image: h.side2Image || 'https://images.unsplash.com/photo-1571781926291-c477ebfd024b?w=400&q=80',
          side2Link: h.side2Link || '/offers',
          prod1Id: h.prod1Id || null,
          prod1Image: h.prod1Image || null,
          prod1Type: h.prod1Type || 'product',
          prod2Id: h.prod2Id || null,
          prod2Image: h.prod2Image || null,
          prod2Type: h.prod2Type || 'product',
          prod3Id: h.prod3Id || null,
          prod3Image: h.prod3Image || null,
          prod3Type: h.prod3Type || 'product',
          prod4Id: h.prod4Id || null,
          prod4Image: h.prod4Image || null,
          prod4Type: h.prod4Type || 'product',
          slides: h.slides || null,
          updatedAt: h.updatedAt ? new Date(h.updatedAt) : new Date()
        }
      });
    } else {
      await tx.hero.create({
        data: { id: 'hero-section' }
      });
    }

    // Insert Medical Tips
    if (Array.isArray(dbData.medicalTip) && dbData.medicalTip.length > 0) {
      const sanitizedTips = dbData.medicalTip.map((m) => ({
        id: m.id,
        title: m.title,
        titleEn: m.titleEn || null,
        content: m.content,
        contentEn: m.contentEn || null,
        image: m.image || null,
        createdAt: m.createdAt ? new Date(m.createdAt) : new Date(),
        updatedAt: m.updatedAt ? new Date(m.updatedAt) : new Date()
      }));
      await tx.medicalTip.createMany({ data: sanitizedTips });
    }

    // Insert Settings
    if (Array.isArray(dbData.setting) && dbData.setting.length > 0) {
      const sanitizedSettings = dbData.setting.map((s) => ({
        key: s.key,
        value: s.value,
        updatedAt: s.updatedAt ? new Date(s.updatedAt) : new Date()
      }));
      await tx.setting.createMany({ data: sanitizedSettings });
    }

    // Insert Indexing Logs
    if (Array.isArray(dbData.indexingLog) && dbData.indexingLog.length > 0) {
      const sanitizedLogs = dbData.indexingLog.map((l) => ({
        id: l.id,
        url: l.url,
        action: l.action,
        status: l.status,
        response: l.response || null,
        createdAt: l.createdAt ? new Date(l.createdAt) : new Date()
      }));
      await tx.indexingLog.createMany({ data: sanitizedLogs });
    }

    // Insert Orders and OrderItems
    if (Array.isArray(dbData.order) && dbData.order.length > 0) {
      const sanitizedOrders = dbData.order.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        customerName: o.customerName,
        customerEmail: o.customerEmail || null,
        customerPhone: o.customerPhone,
        governorate: o.governorate,
        district: o.district,
        address: o.address,
        building: o.building || null,
        floor: o.floor || null,
        apartment: o.apartment || null,
        notes: o.notes || null,
        paymentMethod: o.paymentMethod || 'cod',
        shippingFee: typeof o.shippingFee === 'number' ? o.shippingFee : 0,
        total: typeof o.total === 'number' ? o.total : parseFloat(o.total) || 0,
        status: o.status || 'pending',
        shippingRef: o.shippingRef || null,
        userId: o.userId && userIds.has(o.userId) ? o.userId : null,
        createdAt: o.createdAt ? new Date(o.createdAt) : new Date(),
        updatedAt: o.updatedAt ? new Date(o.updatedAt) : new Date()
      }));
      await tx.order.createMany({ data: sanitizedOrders });
    }

    if (Array.isArray(dbData.orderItem) && dbData.orderItem.length > 0) {
      const sanitizedOrderItems = dbData.orderItem.map((oi) => ({
        id: oi.id,
        orderId: oi.orderId,
        productId: oi.productId,
        title: oi.title,
        price: typeof oi.price === 'number' ? oi.price : parseFloat(oi.price) || 0,
        quantity: typeof oi.quantity === 'number' ? oi.quantity : parseInt(oi.quantity, 10) || 1,
        image: oi.image || null
      }));
      await tx.orderItem.createMany({ data: sanitizedOrderItems });
    }

    // Insert WhatsApp Sessions
    if (Array.isArray(dbData.whatsAppSession) && dbData.whatsAppSession.length > 0) {
      const sanitizedSessions = dbData.whatsAppSession.map((s) => ({
        key: s.key,
        value: s.value,
        updatedAt: s.updatedAt ? new Date(s.updatedAt) : new Date()
      }));
      await tx.whatsAppSession.createMany({ data: sanitizedSessions });
    }

    // Insert Pixel Events
    if (Array.isArray(dbData.pixelEvent) && dbData.pixelEvent.length > 0) {
      const sanitizedPixelEvents = dbData.pixelEvent.map((pe) => ({
        id: pe.id,
        eventName: pe.eventName,
        url: pe.url || null,
        metadata: pe.metadata || null,
        eventId: pe.eventId || null,
        fbp: pe.fbp || null,
        fbc: pe.fbc || null,
        customerIp: pe.customerIp || null,
        userAgent: pe.userAgent || null,
        userId: pe.userId || null,
        createdAt: pe.createdAt ? new Date(pe.createdAt) : new Date()
      }));
      await tx.pixelEvent.createMany({ data: sanitizedPixelEvents });
    }

    if (tx.auditLog && Array.isArray(dbData.auditLog) && dbData.auditLog.length > 0) {
      await tx.auditLog.createMany({ data: dbData.auditLog.map(row => ({
        id: row.id, userId: row.userId ?? null, action: row.action,
        resource: row.resource ?? null, details: row.details ?? null, ipAddress: row.ipAddress ?? null,
        createdAt: row.createdAt ? new Date(row.createdAt) : new Date()
      })) });
    }
    if (tx.revokedToken && Array.isArray(dbData.revokedToken) && dbData.revokedToken.length > 0) {
      await tx.revokedToken.createMany({ data: dbData.revokedToken.map(row => ({
        id: row.id, tokenHash: row.tokenHash,
        expiresAt: new Date(row.expiresAt), createdAt: row.createdAt ? new Date(row.createdAt) : new Date()
      })) });
    }
  }, {
    timeout: 60000,
    maxWait: 10000
  });

  // Re-sync WhatsApp authentication files to disk if session data was restored
  const authFolder = process.env.WHATSAPP_AUTH_PATH || path.join(__dirname, '..', '..', '.baileys_auth');
  if (Array.isArray(dbData.whatsAppSession) && dbData.whatsAppSession.length > 0) {
    if (!fs.existsSync(authFolder)) {
      fs.mkdirSync(authFolder, { recursive: true });
    }
    for (const row of dbData.whatsAppSession) {
      if (row.key && row.value) {
        try {
          fs.writeFileSync(path.join(authFolder, row.key), row.value, 'utf-8');
        } catch (e) {}
      }
    }
  }

  try {
    invalidateCatalogCache();
  } catch (e) {}

  return {
    productsRestored: sanitizedProducts.length,
    articlesRestored: Array.isArray(dbData.medicalTip) ? dbData.medicalTip.length : 0,
    categoriesRestored: sanitizedCategories.length,
    brandsRestored: sanitizedBrands.length,
    indexingLogsRestored: Array.isArray(dbData.indexingLog) ? dbData.indexingLog.length : 0,
    settingsRestored: Array.isArray(dbData.setting) ? dbData.setting.length : 0,
    ordersRestored: Array.isArray(dbData.order) ? dbData.order.length : 0,
    whatsAppSessionsRestored: Array.isArray(dbData.whatsAppSession) ? dbData.whatsAppSession.length : 0,
    pixelEventsRestored: Array.isArray(dbData.pixelEvent) ? dbData.pixelEvent.length : 0,
    auditLogsRestored: Array.isArray(dbData.auditLog) ? dbData.auditLog.length : 0,
    revokedTokensRestored: Array.isArray(dbData.revokedToken) ? dbData.revokedToken.length : 0,
    imagesExtracted: extractedCount
  };
}

module.exports = {
  generateFullStoreBackup,
  streamFullStoreBackup,
  restoreFullStoreBackup
};
