// A small zip reader for uploads (lib/uploads.mjs), so there is no dependency to add. It reads
// the central directory at the end of the file and inflates entries with node:zlib.
// Supported: stored (0) and deflate (8), the two methods every zip tool writes by default
// (Windows' "Send to > Compressed folder", PowerShell Compress-Archive, macOS, zip, 7-Zip).
// Refused with a clear error: zip64 (archives over 4 GB or 65535 entries), encryption, split
// archives and other methods. Sizes and CRC-32 are checked while an entry is written: an entry
// that inflates to more than its declared size is stopped, so the declared sizes can be capped
// up front (zip bombs).
import { open } from "node:fs/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, crc32 } from "node:zlib";

export class ZipError extends Error {}

const EOCD = 0x06054b50, ZIP64_LOCATOR = 0x07064b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const MAX_CENTRAL = 32 * 1024 * 1024;

// Does the file start like a zip? (An empty zip starts with the end record.)
export async function looksLikeZip(file) {
  const fh = await open(file, "r");
  try {
    const b = Buffer.alloc(4);
    const { bytesRead } = await fh.read(b, 0, 4, 0);
    return bytesRead === 4 && [LOCAL, EOCD].includes(b.readUInt32LE(0));
  } finally {
    await fh.close();
  }
}

// The entries: [{ name, method, size, compressedSize, crc, offset, dir, symlink, encrypted }].
// name has / as separator (some Windows tools write \) and is otherwise as stored; checking
// it is the caller's job.
export async function readZip(file) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let at = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === EOCD) { at = i; break; }
    if (at < 0) throw new ZipError("not a zip file (no end of central directory)");
    if (at >= 20 && tail.readUInt32LE(at - 20) === ZIP64_LOCATOR) throw new ZipError("zip64 archives are not supported: make the zip smaller than 4 GB, or upload the files in parts");
    const disk = tail.readUInt16LE(at + 4), cdDisk = tail.readUInt16LE(at + 6);
    const count = tail.readUInt16LE(at + 10), cdSize = tail.readUInt32LE(at + 12), cdOffset = tail.readUInt32LE(at + 16);
    if (disk !== 0 || cdDisk !== 0) throw new ZipError("split (multi-part) zips are not supported");
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError("zip64 archives are not supported: make the zip smaller than 4 GB, or upload the files in parts");
    if (cdSize > MAX_CENTRAL) throw new ZipError("the zip's directory is too large");
    if (cdOffset + cdSize > size) throw new ZipError("the zip is truncated or damaged");
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const entries = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cdSize || cd.readUInt32LE(p) !== CENTRAL) throw new ZipError("the zip's directory is damaged");
      const madeBy = cd.readUInt16LE(p + 4) >> 8;
      const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16), compressedSize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), commentLen = cd.readUInt16LE(p + 32);
      const external = cd.readUInt32LE(p + 38), offset = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLen > cdSize) throw new ZipError("the zip's directory is damaged");
      const raw = cd.subarray(p + 46, p + 46 + nameLen);
      // Bit 11: the name is UTF-8. Without it the name is in the zip tool's code page; latin1
      // keeps ASCII names (the usual case) right and never throws.
      const name = raw.toString(flags & 0x800 ? "utf8" : "latin1").replace(/\\/g, "/");
      if (compressedSize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) throw new ZipError("zip64 archives are not supported: make the zip smaller than 4 GB, or upload the files in parts");
      // Unix mode in the top 16 bits when made on Unix (3) or macOS (19).
      const mode = [3, 19].includes(madeBy) ? external >>> 16 : 0;
      entries.push({
        name, method, crc, compressedSize, size: usize, offset,
        encrypted: Boolean(flags & 0x1),
        dir: name.endsWith("/") || Boolean(external & 0x10 && usize === 0),
        symlink: (mode & 0o170000) === 0o120000,
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries, size };
  } finally {
    await fh.close();
  }
}

// Write one entry's content to dest. Throws ZipError when the data does not match the
// directory (size, CRC) or the method is not supported.
export async function extractEntry(file, entry, dest) {
  if (entry.encrypted) throw new ZipError("encrypted entries are not supported");
  if (![0, 8].includes(entry.method)) throw new ZipError(`compression method ${entry.method} is not supported (stored and deflate are)`);
  const fh = await open(file, "r");
  let start;
  try {
    const h = Buffer.alloc(30);
    await fh.read(h, 0, 30, entry.offset);
    if (h.readUInt32LE(0) !== LOCAL) throw new ZipError("the zip is damaged (local header)");
    start = entry.offset + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  } finally {
    await fh.close();
  }
  let n = 0, crc = 0;
  const check = new Transform({
    transform(chunk, enc, done) {
      n += chunk.length;
      if (n > entry.size) return done(new ZipError("an entry is larger than the zip says"));
      crc = crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) {
      if (n !== entry.size) return done(new ZipError("an entry is shorter than the zip says"));
      if (crc !== entry.crc) return done(new ZipError("an entry's checksum is wrong (damaged zip)"));
      done();
    },
  });
  const empty = entry.compressedSize === 0;
  const source = empty ? Readable.from([]) : createReadStream(file, { start, end: start + entry.compressedSize - 1 });
  const steps = entry.method === 8 && !empty ? [source, createInflateRaw(), check, createWriteStream(dest)] : [source, check, createWriteStream(dest)];
  try {
    await pipeline(...steps);
  } catch (e) {
    if (e instanceof ZipError) throw e;
    if (e.code?.startsWith?.("Z_")) throw new ZipError(`an entry could not be inflated (${e.message})`);
    throw e;
  }
}
