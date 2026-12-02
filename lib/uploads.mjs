// Files into a video's assets/ folder over HTTP: a zip (unpacked into assets/<folder>/) or one
// file. Two ways in, one handler (receiveUpload):
//   POST /api/assets/upload?project=&video=&folder=slides[&overwrite=1][&name=file.png]
//        from the page, with the owner's session (server.mjs).
//   POST /api/upload/<token>[?name=file.png]
//        a one-time link from create_upload_link (lib/tools.mjs), for an agent that has a
//        shell but no file access to the server: it zips the files and runs curl. The token is
//        the only credential, scoped to one video and folder, valid 15 minutes, used once.
// The links live in this process's memory: scene-loop runs as one process (one replica), and
// a restart only means asking for a new link. Two replicas would each need their own.
//
// Safety: names that are absolute, hold .. or leave the folder are rejected, symlinks too;
// only media types are written (UPLOAD_EXTS); __MACOSX, dotfiles, Thumbs.db and desktop.ini
// are skipped; an existing file is kept (reported as skipped) unless overwrite is on. The
// body is streamed to a temp file under a size cap, a zip's declared sizes and entry count are
// capped before anything is written, and each entry is checked against its size and CRC.
//
// Network shares (Azure Files): every file is written under a fresh temp name next to its
// target and renamed. A temp name is never reused, so a file still "delete pending" from an
// earlier attempt cannot block it; a rename that fails because the old file is open (EACCES,
// EPERM, EBUSY) rejects that one file with a message instead of failing the upload.
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extractEntry, looksLikeZip, readZip, ZipError } from "./zip.mjs";

export const UPLOAD_EXTS = ["png", "jpg", "jpeg", "webp", "gif", "svg", "mp4", "webm", "mov", "mp3", "wav", "m4a"];
// assets/ folders scene-loop writes itself: takes, narration and the brand kit link.
const RESERVED = ["takes", "narration", "brand"];
const IGNORED = /^(thumbs\.db|desktop\.ini)$/i;
export const LINK_MINUTES = 15;

export class UploadError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const mb = (name, fallback) => {
  const v = process.env[name];
  const n = v == null || v === "" ? fallback : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} wants a number of MB above 0 (got ${v})`);
  return Math.round(n * 1024 * 1024);
};
// SCENE_LOOP_UPLOAD_MAX_MB: the largest body (default 1024, 1 GiB). SCENE_LOOP_UPLOAD_MAX_UNZIPPED_MB:
// what a zip may unpack to (default 2048). SCENE_LOOP_UPLOAD_MAX_FILES: entries in one zip
// (default 5000). SCENE_LOOP_UPLOAD_TMP: where the body waits while it is checked (default the
// system temp folder; it needs room for the largest upload).
export const uploadLimits = () => ({
  maxBytes: mb("SCENE_LOOP_UPLOAD_MAX_MB", 1024),
  maxUnzipped: mb("SCENE_LOOP_UPLOAD_MAX_UNZIPPED_MB", 2048),
  maxFiles: Number(process.env.SCENE_LOOP_UPLOAD_MAX_FILES) || 5000,
  tmpDir: process.env.SCENE_LOOP_UPLOAD_TMP || tmpdir(),
});

// The folder under assets/ an upload goes to: one to four plain segments, not one of
// scene-loop's own. Returns it with / separators.
export function assetFolder(folder = "slides", { reading = false } = {}) {
  const f = String(folder ?? "slides").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/^assets\//, "");
  const parts = f.split("/");
  if (!f || parts.length > 4 || !parts.every((p) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(p)))
    throw new UploadError(400, `folder must be a plain folder name under assets/ (letters, digits, . _ -; at most 4 levels), e.g. slides or slides/module-3. Got "${folder}".`);
  if (!reading && RESERVED.includes(parts[0].toLowerCase())) throw new UploadError(400, `assets/${parts[0]} is scene-loop's own folder; pick another, e.g. slides.`);
  return parts.join("/");
}

// One name from a zip (or the name of a single file), as a path inside the folder:
// { path } to write, { skip } for system files, { reject } for anything unsafe or not media.
export function checkName(raw) {
  const name = String(raw).replace(/\\/g, "/");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return { reject: "absolute path" };
  const parts = name.split("/").filter((p) => p !== "");
  if (!parts.length) return { reject: "empty name" };
  if (parts.some((p) => p === ".." || p === ".")) return { reject: "leaves the folder (..)" };
  if (parts[0] === "__MACOSX" || parts.some((p) => p.startsWith(".")) || IGNORED.test(parts.at(-1))) return { skip: "system file" };
  if (parts.some((p) => /[\u0000-\u001f\u007f<>:"|?*]/.test(p) || /[ .]$/.test(p) || Buffer.byteLength(p) > 200)) return { reject: "unsafe characters in the name" };
  if (parts.length > 8) return { reject: "too deep (at most 8 folders)" };
  const ext = extname(parts.at(-1)).slice(1).toLowerCase();
  if (!UPLOAD_EXTS.includes(ext)) return { reject: `not an allowed type (${UPLOAD_EXTS.join(", ")})` };
  return { path: parts.join("/") };
}

// Make dir and its parents below base, refusing a symlink on the way, and confirm it resolves
// inside base.
function safeDir(base, rel) {
  let d = base;
  for (const p of rel.split("/").filter(Boolean)) {
    d = join(d, p);
    let st = null;
    try { st = lstatSync(d); } catch {}
    if (st?.isSymbolicLink()) throw new UploadError(400, `${rel} goes through a symlink`);
    if (st && !st.isDirectory()) throw new UploadError(400, `${rel} is a file, not a folder`);
    if (!st) mkdirSync(d);
  }
  const real = realpathSync(d), realBase = realpathSync(base);
  if (real !== realBase && !real.startsWith(realBase + sep)) throw new UploadError(400, `${rel} is outside the folder`);
  return d;
}

// The request body to file, at most max bytes.
async function receive(req, file, max) {
  if (Number(req.headers["content-length"]) > max) throw new UploadError(413, `The upload is larger than ${Math.round(max / 1048576)} MB (SCENE_LOOP_UPLOAD_MAX_MB).`);
  let n = 0;
  const count = new Transform({
    transform(c, e, done) {
      n += c.length;
      done(n > max ? new UploadError(413, `The upload is larger than ${Math.round(max / 1048576)} MB (SCENE_LOOP_UPLOAD_MAX_MB).`) : null, c);
    },
  });
  await pipeline(req, count, createWriteStream(file));
  if (!n) throw new UploadError(400, "The upload is empty.");
  return n;
}

const tmpName = () => `.upload-${randomBytes(6).toString("hex")}`;
const IN_USE = ["EACCES", "EPERM", "EBUSY"];

// Uploads to one video run one at a time, so two of them never race on the same name.
const queues = new Map();
const serial = (key, fn) => {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => queues.get(key) === tail && queues.delete(key));
  return run;
};

// Read req's body into videoDir/assets/<folder>/. name: the file's name for a single file (a
// name ending in .zip, or none, means a zip). Returns { folder, written, skipped, rejected,
// stripped? }. Throws UploadError before anything is written; after that, problems with one
// entry go in rejected.
export async function receiveUpload(req, { videoDir, folder, overwrite = false, name = null, limits = uploadLimits() }) {
  folder = assetFolder(folder);
  const isZip = !name || /\.zip$/i.test(name);
  if (!isZip) {
    const c = checkName(name);
    if (c.reject || c.skip) throw new UploadError(400, `${name}: ${c.reject ?? c.skip}`);
  }
  mkdirSync(limits.tmpDir, { recursive: true });
  const body = join(limits.tmpDir, `scene-loop-upload-${randomBytes(8).toString("hex")}`);
  try {
    const bytes = await receive(req, body, limits.maxBytes);
    return await serial(videoDir, () => place(body, bytes, { videoDir, folder, overwrite, name, isZip, limits }));
  } finally {
    rmSync(body, { force: true });
  }
}

async function place(body, bytes, { videoDir, folder, overwrite, name, isZip, limits }) {
  const out = { folder: `assets/${folder}`, written: [], skipped: [], rejected: [] };
  let items; // [{ path, size, entry? }]
  if (isZip) {
    if (!(await looksLikeZip(body))) throw new UploadError(400, `This is not a zip file. For a single file, pass its name (?name=slide-01.png).`);
    let entries;
    try { ({ entries } = await readZip(body)); } catch (e) { throw e instanceof ZipError ? new UploadError(400, `Zip: ${e.message}`) : e; }
    const files = entries.filter((e) => !e.dir);
    if (files.length > limits.maxFiles) throw new UploadError(400, `The zip has ${files.length} files; at most ${limits.maxFiles} in one upload (SCENE_LOOP_UPLOAD_MAX_FILES).`);
    if (files.some((e) => e.encrypted)) throw new UploadError(400, "Zip: encrypted (password-protected) zips are not supported. Zip the files again without a password.");
    items = [];
    for (const e of files) {
      const c = checkName(e.name);
      if (e.symlink) out.rejected.push({ path: e.name, reason: "symlink" });
      else if (c.reject) out.rejected.push({ path: e.name, reason: c.reject });
      else if (c.skip) out.skipped.push({ path: e.name, bytes: e.size, reason: c.skip });
      else if (![0, 8].includes(e.method)) out.rejected.push({ path: e.name, reason: `compression method ${e.method} is not supported (stored and deflate are)` });
      else items.push({ path: c.path, size: e.size, entry: e });
    }
    const total = items.reduce((s, i) => s + i.size, 0);
    if (total > limits.maxUnzipped) throw new UploadError(400, `The zip unpacks to ${Math.round(total / 1048576)} MB; at most ${Math.round(limits.maxUnzipped / 1048576)} MB (SCENE_LOOP_UPLOAD_MAX_UNZIPPED_MB).`);
    // A zip of a folder holds folder/a.png, folder/b.png: those go in assets/<folder>/ itself.
    const top = items[0]?.path.split("/")[0];
    if (items.length && items.every((i) => i.path.includes("/") && i.path.split("/")[0] === top)) {
      out.stripped = `${top}/`;
      for (const i of items) i.path = i.path.slice(top.length + 1);
    }
  } else {
    items = [{ path: checkName(name).path, size: bytes }];
  }

  const assets = join(videoDir, "assets");
  mkdirSync(assets, { recursive: true });
  if (lstatSync(assets).isSymbolicLink()) throw new UploadError(400, "assets/ is a symlink");
  const target = safeDir(assets, folder);
  const seen = new Set();
  for (const it of items) {
    const shown = `${out.folder}/${it.path}`;
    const key = it.path.toLowerCase(); // Windows and Azure Files compare names without case
    if (seen.has(key)) { out.skipped.push({ path: shown, bytes: it.size, reason: "twice in the zip" }); continue; }
    seen.add(key);
    let dir;
    try { dir = safeDir(target, dirname(it.path) === "." ? "" : dirname(it.path)); } catch (e) { out.rejected.push({ path: shown, reason: e.message }); continue; }
    const dest = join(dir, basename(it.path));
    let st = null;
    try { st = lstatSync(dest); } catch {}
    if (st && (st.isSymbolicLink() || !st.isFile())) { out.rejected.push({ path: shown, reason: st.isSymbolicLink() ? "a symlink is in the way" : "a folder is in the way" }); continue; }
    if (st && !overwrite) { out.skipped.push({ path: shown, bytes: it.size, reason: "exists (overwrite to replace it)" }); continue; }
    const tmp = join(dir, tmpName());
    try {
      if (it.entry) await extractEntry(body, it.entry, tmp);
      else await copyFile(body, tmp);
      renameSync(tmp, dest);
      out.written.push({ path: shown, bytes: it.size, ...(st ? { replaced: true } : {}) });
    } catch (e) {
      rmSync(tmp, { force: true });
      if (e instanceof ZipError) out.rejected.push({ path: shown, reason: e.message });
      else if (IN_USE.includes(e.code)) out.rejected.push({ path: shown, reason: `the file on the server is in use (${e.code}); try again in a minute` });
      else throw e;
    }
  }
  return out;
}

// What is in assets/<folder>, for get_video_files: [{ path, bytes }], at most 2000.
export function listAssets(videoDir, folder) {
  folder = assetFolder(folder, { reading: true });
  const top = join(videoDir, "assets", folder);
  if (!existsSync(top)) return { folder: `assets/${folder}`, files: [], exists: false };
  const files = [];
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      if (files.length >= 2000 || e.name.startsWith(".")) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(d, e.name), p);
      else if (e.isFile()) files.push({ path: `assets/${folder}/${p}`, bytes: lstatSync(join(d, e.name)).size });
    }
  };
  walk(top, "");
  return { folder: `assets/${folder}`, count: files.length, files, ...(files.length >= 2000 ? { truncated: true } : {}) };
}

// ---------- one-time links ----------
// token -> { project, video, folder, overwrite, expires }. In memory on purpose; see the top.
export function createUploadLinks({ minutes = LINK_MINUTES, now = () => Date.now(), max = 500 } = {}) {
  const links = new Map();
  const prune = () => { for (const [t, l] of links) if (l.expires <= now()) links.delete(t); };
  return {
    create({ project, video, folder, overwrite = false }) {
      prune();
      if (links.size >= max) throw new UploadError(429, "Too many open upload links; use or let some expire first.");
      const token = randomBytes(24).toString("base64url");
      const link = { project, video, folder: assetFolder(folder), overwrite: Boolean(overwrite), expires: now() + minutes * 60_000 };
      links.set(token, link);
      return { token, ...link, expiresAt: new Date(link.expires).toISOString() };
    },
    // The link, taken out so nobody else can use it. give() puts it back after a failure that
    // wrote nothing (a dropped connection, a file that is not a zip), while it is still valid.
    take(token) {
      const l = links.get(token);
      links.delete(token);
      if (!l || l.expires <= now()) throw new UploadError(410, "This upload link has been used or has expired. Ask for a new one with create_upload_link.");
      return l;
    },
    give(token, l) { if (l.expires > now() && !links.has(token)) links.set(token, l); },
    get size() { prune(); return links.size; },
  };
}
export const uploadLinks = createUploadLinks();

// The commands an agent runs with a link: curl (macOS, Linux, Git Bash, curl.exe on Windows)
// and PowerShell. In Windows PowerShell 5.1 plain `curl` is Invoke-WebRequest, hence curl.exe.
export function uploadCommands(url, file = "slides.zip") {
  return {
    curl: `curl --fail-with-body -X POST --data-binary @${file} "${url}"`,
    windowsCurl: `curl.exe --fail-with-body -X POST --data-binary "@${file}" "${url}"`,
    powershell: `Invoke-RestMethod -Method Post -Uri "${url}" -InFile "${file}" -ContentType "application/zip" | ConvertTo-Json -Depth 4`,
  };
}
