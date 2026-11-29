const fs = require('node:fs');
const zlib = require('node:zlib');
const { once } = require('node:events');
const { PassThrough } = require('node:stream');

const CHUNK_BYTES = 65536;
const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, buf) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function buildLocalHeader({ nameBuf, method, crc, compressedSize, uncompressedSize, dosTime, dosDate }) {
  const header = Buffer.allocUnsafe(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(UTF8_FLAG, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(dosTime, 10);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(crc >>> 0, 14);
  header.writeUInt32LE(compressedSize >>> 0, 18);
  header.writeUInt32LE(uncompressedSize >>> 0, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, nameBuf]);
}

function buildCentralHeader(entry) {
  const header = Buffer.allocUnsafe(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(UTF8_FLAG, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(entry.dosTime, 12);
  header.writeUInt16LE(entry.dosDate, 14);
  header.writeUInt32LE(entry.crc >>> 0, 16);
  header.writeUInt32LE(entry.compressedSize >>> 0, 20);
  header.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
  header.writeUInt16LE(entry.nameBuf.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(0, 38);
  header.writeUInt32LE(entry.offset >>> 0, 42);
  return Buffer.concat([header, entry.nameBuf]);
}

function buildEocd({ count, centralSize, centralOffset }) {
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize >>> 0, 12);
  eocd.writeUInt32LE(centralOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  return eocd;
}

async function computeFileCrc(filePath, signal) {
  let crc = 0;
  const stream = fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES });
  for await (const chunk of stream) {
    if (signal?.aborted) {
      stream.destroy();
      throw new Error('Backup stream aborted');
    }
    crc = crc32Update(crc, chunk);
  }
  return crc >>> 0;
}

function createStreamingZip(writable, { signal } = {}) {
  const entries = [];
  let offset = 0;

  async function writeChunk(chunk) {
    if (signal?.aborted || writable.destroyed) {
      throw new Error('Backup stream aborted');
    }
    if (!writable.write(chunk)) {
      await once(writable, 'drain');
    }
    offset += chunk.length;
  }

  async function addBuffer(entryName, buffer, { compress = true, mtime = new Date() } = {}) {
    const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const nameBuf = Buffer.from(entryName, 'utf8');
    const crc = crc32Update(0, raw);
    const { dosTime, dosDate } = dosDateTime(mtime);

    let method = METHOD_STORE;
    let payload = raw;
    if (compress && raw.length > 64) {
      const deflated = zlib.deflateRawSync(raw);
      if (deflated.length < raw.length) {
        method = METHOD_DEFLATE;
        payload = deflated;
      }
    }

    const entryOffset = offset;
    const localHeader = buildLocalHeader({
      nameBuf,
      method,
      crc,
      compressedSize: payload.length,
      uncompressedSize: raw.length,
      dosTime,
      dosDate,
    });
    await writeChunk(localHeader);
    if (payload.length > 0) {
      await writeChunk(payload);
    }

    entries.push({
      nameBuf,
      method,
      crc,
      compressedSize: payload.length,
      uncompressedSize: raw.length,
      dosTime,
      dosDate,
      offset: entryOffset,
    });
  }

  async function addFile(entryName, filePath) {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return false;

    const crc = await computeFileCrc(filePath, signal);
    const nameBuf = Buffer.from(entryName, 'utf8');
    const { dosTime, dosDate } = dosDateTime(stat.mtime);
    const entryOffset = offset;

    const localHeader = buildLocalHeader({
      nameBuf,
      method: METHOD_STORE,
      crc,
      compressedSize: stat.size,
      uncompressedSize: stat.size,
      dosTime,
      dosDate,
    });
    await writeChunk(localHeader);

    if (stat.size > 0) {
      const stream = fs.createReadStream(filePath, { highWaterMark: CHUNK_BYTES });
      for await (const chunk of stream) {
        if (signal?.aborted || writable.destroyed) {
          stream.destroy();
          throw new Error('Backup stream aborted');
        }
        await writeChunk(chunk);
      }
    }

    entries.push({
      nameBuf,
      method: METHOD_STORE,
      crc,
      compressedSize: stat.size,
      uncompressedSize: stat.size,
      dosTime,
      dosDate,
      offset: entryOffset,
    });
    return true;
  }

  async function finalize() {
    const centralOffset = offset;
    for (const entry of entries) {
      await writeChunk(buildCentralHeader(entry));
    }
    const centralSize = offset - centralOffset;
    await writeChunk(buildEocd({ count: entries.length, centralSize, centralOffset }));
  }

  return { addBuffer, addFile, finalize };
}

async function collectStreamingZip(buildFn) {
  const pass = new PassThrough();
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    pass.on('data', chunk => chunks.push(chunk));
    pass.on('end', () => resolve(Buffer.concat(chunks)));
    pass.on('error', reject);
  });
  done.catch(() => {});
  try {
    await buildFn(pass);
    pass.end();
    return await done;
  } catch (err) {
    pass.destroy(err);
    throw err;
  }
}

module.exports = { createStreamingZip, collectStreamingZip };
