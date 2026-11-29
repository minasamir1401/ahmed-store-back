const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const { streamFullStoreBackup } = require('./backupService');

const BACKUP_DIR = path.join(os.tmpdir(), 'vitahub-backups');
const JOB_TTL_MS = 60 * 60 * 1000;

async function ensureBackupDir(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
}

async function cleanupOldBackups(dir, keepFiles = new Set()) {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      if (keepFiles.has(fullPath)) continue;
      await fs.promises.unlink(fullPath).catch(() => {});
    }
  } catch {}
}

function createBackupJobService(prisma, uploadsDir, { backupDir = BACKUP_DIR } = {}) {
  const jobs = new Map();
  let activeJobId = null;

  function pruneExpired() {
    const now = Date.now();
    for (const [id, job] of jobs.entries()) {
      if (job.status !== 'building' && job.expiresAt <= now) {
        if (job.filePath) fs.promises.unlink(job.filePath).catch(() => {});
        jobs.delete(id);
      }
    }
  }

  function toPublicJob(job) {
    return {
      id: job.id,
      type: job.type,
      includeMedia: job.includeMedia,
      status: job.status,
      filesProcessed: job.filesProcessed,
      totalFiles: job.totalFiles,
      bytesWritten: job.bytesWritten,
      totalBytes: job.totalBytes,
      filename: job.filename,
      ticket: job.status === 'ready' ? job.ticket : null,
      expiresAt: job.expiresAt,
      createdAt: job.createdAt,
      error: job.error,
    };
  }

  async function startBackupJob({ type = 'full', userId = null } = {}) {
    pruneExpired();
    if (activeJobId) {
      const existing = jobs.get(activeJobId);
      if (existing && existing.status === 'building') {
        return toPublicJob(existing);
      }
    }

    const normalizedType = type === 'data' ? 'data' : 'full';
    const includeMedia = normalizedType !== 'data';
    const id = randomUUID();
    const dateStr = new Date().toISOString().slice(0, 10);
    const filenamePrefix = includeMedia ? 'the-vitahub-full-backup' : 'the-vitahub-data-backup';
    const filename = `${filenamePrefix}-${dateStr}.zip`;
    const filePath = path.join(backupDir, `backup-${id}.zip`);
    const tmpPath = `${filePath}.tmp`;

    const job = {
      id,
      userId,
      type: normalizedType,
      includeMedia,
      status: 'building',
      filesProcessed: 0,
      totalFiles: 0,
      bytesWritten: 0,
      totalBytes: 0,
      filename,
      filePath,
      ticket: randomBytes(32).toString('hex'),
      expiresAt: Date.now() + JOB_TTL_MS,
      createdAt: Date.now(),
      error: null,
    };

    jobs.set(id, job);
    activeJobId = id;

    setImmediate(async () => {
      let writeStream = null;
      try {
        await ensureBackupDir(backupDir);
        await cleanupOldBackups(backupDir, new Set([tmpPath, filePath]));
        writeStream = fs.createWriteStream(tmpPath, { highWaterMark: 65536 });

        const streamDone = new Promise((resolve, reject) => {
          writeStream.on('finish', resolve);
          writeStream.on('error', reject);
        });
        streamDone.catch(() => {});

        await streamFullStoreBackup(prisma, uploadsDir, writeStream, {
          includeMedia,
          onReady: ({ contentLength, totalFiles }) => {
            job.totalBytes = contentLength;
            job.totalFiles = totalFiles || 0;
          },
          onProgress: ({ filesProcessed, bytesWritten }) => {
            if (typeof filesProcessed === 'number') job.filesProcessed = filesProcessed;
            if (typeof bytesWritten === 'number') job.bytesWritten = bytesWritten;
          },
        });

        writeStream.end();
        await streamDone;
        await fs.promises.rename(tmpPath, filePath);
        const stat = await fs.promises.stat(filePath);
        job.totalBytes = stat.size;
        job.bytesWritten = stat.size;
        job.filesProcessed = job.totalFiles;
        job.expiresAt = Date.now() + JOB_TTL_MS;
        job.status = 'ready';

        // Remove older completed jobs from memory and keep only this latest archive on disk.
        for (const [otherId, other] of jobs.entries()) {
          if (otherId !== id) {
            if (other.filePath && other.filePath !== filePath) {
              fs.promises.unlink(other.filePath).catch(() => {});
            }
            jobs.delete(otherId);
          }
        }
      } catch (err) {
        if (writeStream && !writeStream.destroyed) writeStream.destroy();
        await fs.promises.unlink(tmpPath).catch(() => {});
        await fs.promises.unlink(filePath).catch(() => {});
        job.status = 'failed';
        job.error = err?.message || 'فشل في إنشاء النسخة الاحتياطية';
      } finally {
        if (activeJobId === id) activeJobId = null;
      }
    });

    return toPublicJob(job);
  }

  function getBackupJob(id) {
    pruneExpired();
    const job = jobs.get(id);
    return job ? toPublicJob(job) : null;
  }

  async function resolveDownloadJob(id, ticket) {
    pruneExpired();
    const job = jobs.get(id);
    if (!job) return { error: 'انتهت صلاحية النسخة الاحتياطية. ابدأ تجهيز نسخة جديدة.', status: 404 };
    if (job.status === 'building') return { error: 'ما زالت النسخة قيد التجهيز على السيرفر.', status: 409 };
    if (job.status !== 'ready') return { error: job.error || 'فشل تجهيز النسخة الاحتياطية.', status: 500 };
    if (ticket && job.ticket !== ticket) return { error: 'تصريح التحميل غير صالح أو منتهي.', status: 401 };
    try {
      const stat = await fs.promises.stat(job.filePath);
      if (!stat.isFile()) return { error: 'ملف النسخة الاحتياطية غير موجود.', status: 404 };
      return { job: { ...job, fileSize: stat.size } };
    } catch {
      return { error: 'ملف النسخة الاحتياطية غير موجود.', status: 404 };
    }
  }

  return {
    startBackupJob,
    getBackupJob,
    resolveDownloadJob,
  };
}

module.exports = { createBackupJobService };
