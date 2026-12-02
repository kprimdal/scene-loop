// Uploads into a video's assets/ (lib/uploads.mjs, lib/zip.mjs): the zip reader, the safety
// rules, the one-time links, and both HTTP routes on a running server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync } from "node:zlib";
import { TEMPLATE_DIR } from "../lib/projects.mjs";
import { assetFolder, checkName, createUploadLinks, receiveUpload } from "../lib/uploads.mjs";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(3000, 7)]); // compresses well

// A zip writer for tests: entries { name, data, method: 0 | 8, symlink, encrypted, badCrc, size }.
function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = Buffer.from(e.data ?? "");
    const method = e.method ?? 8;
    const body = method === 8 ? deflateRawSync(data) : data;
    const crc = e.badCrc ? (crc32(data) ^ 1) >>> 0 : crc32(data);
    const size = e.size ?? data.length;
    const flags = 0x800 | (e.encrypted ? 1 : 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(size, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.symlink ? 0o120777 : 0o100644) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const scratch = (t) => {
  const d = mkdtempSync(join(tmpdir(), "sl-upload-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const req = (buf, headers = {}) => Object.assign(Readable.from([buf]), { headers: { "content-length": String(buf.length), ...headers } });
const limits = (d, o = {}) => ({ maxBytes: 10 * 1024 * 1024, maxUnzipped: 10 * 1024 * 1024, maxFiles: 50, tmpDir: join(d, "tmp"), ...o });

test("zip reader: stored and deflated entries, written with the right bytes", async (t) => {
  const d = scratch(t);
  const big = Buffer.alloc(200_000, "a");
  const out = await receiveUpload(req(zip([
    { name: "slide-01.png", data: PNG, method: 0 },
    { name: "slide-02.png", data: PNG, method: 8 },
    { name: "clips/intro.mp4", data: big, method: 8 },
    { name: "empty.png", data: "", method: 8 },
  ])), { videoDir: d, folder: "slides", limits: limits(d) });
  assert.deepEqual(out.written.map((w) => w.path).sort(), ["assets/slides/clips/intro.mp4", "assets/slides/empty.png", "assets/slides/slide-01.png", "assets/slides/slide-02.png"]);
  assert.deepEqual(readFileSync(join(d, "assets/slides/slide-01.png")), PNG);
  assert.deepEqual(readFileSync(join(d, "assets/slides/slide-02.png")), PNG);
  assert.deepEqual(readFileSync(join(d, "assets/slides/clips/intro.mp4")), big);
  assert.equal(readFileSync(join(d, "assets/slides/empty.png")).length, 0);
  assert.deepEqual(readdirSync(join(d, "assets/slides")).filter((n) => n.startsWith(".")), [], "no temp files left");
  assert.deepEqual(readdirSync(join(d, "tmp")), [], "the body's temp file is gone");
});

test("a single top folder in the zip is dropped; Windows backslashes are folders", async (t) => {
  const d = scratch(t);
  const out = await receiveUpload(req(zip([{ name: "Module 3\\slide-01.png", data: PNG }, { name: "Module 3\\slide-02.png", data: PNG }])), { videoDir: d, folder: "slides", limits: limits(d) });
  assert.equal(out.stripped, "Module 3/");
  assert.ok(existsSync(join(d, "assets/slides/slide-01.png")) && existsSync(join(d, "assets/slides/slide-02.png")));
});

test("traversal, absolute paths, symlinks and bad types are rejected; system files skipped", async (t) => {
  const d = scratch(t);
  const out = await receiveUpload(req(zip([
    { name: "../escape.png", data: PNG },
    { name: "a/../../escape2.png", data: PNG },
    { name: "/etc/abs.png", data: PNG },
    { name: "C:/win.png", data: PNG },
    { name: "link.png", data: "/etc/passwd", symlink: true },
    { name: "run.sh", data: "#!/bin/sh" },
    { name: "page.html", data: "<script>" },
    { name: "__MACOSX/._slide.png", data: "x" },
    { name: ".DS_Store", data: "x" },
    { name: "Thumbs.db", data: "x" },
    { name: "ok.PNG", data: PNG },
  ])), { videoDir: d, folder: "slides", limits: limits(d) });
  assert.deepEqual(out.written.map((w) => w.path), ["assets/slides/ok.PNG"]);
  const why = Object.fromEntries(out.rejected.map((r) => [r.path, r.reason]));
  assert.match(why["../escape.png"], /leaves/);
  assert.match(why["a/../../escape2.png"], /leaves/);
  assert.match(why["/etc/abs.png"], /absolute/);
  assert.match(why["C:/win.png"], /absolute/);
  assert.match(why["link.png"], /symlink/);
  assert.match(why["run.sh"], /not an allowed type/);
  assert.match(why["page.html"], /not an allowed type/);
  assert.deepEqual(out.skipped.map((s) => s.reason), ["system file", "system file", "system file"]);
  assert.ok(!existsSync(join(d, "escape.png")) && !existsSync(join(d, "assets/escape.png")) && !existsSync(join(d, "assets/escape2.png")));
  assert.deepEqual(readdirSync(join(d, "assets/slides")), ["ok.PNG"]);
});

test("a symlinked folder on the way is refused, inside the zip's paths and as the target", async (t) => {
  const d = scratch(t), outside = join(d, "outside");
  mkdirSync(join(d, "assets/slides"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, join(d, "assets/slides/sub"));
  const out = await receiveUpload(req(zip([{ name: "sub/x.png", data: PNG }, { name: "y.png", data: PNG }])), { videoDir: d, folder: "slides", limits: limits(d) });
  assert.deepEqual(out.written.map((w) => w.path), ["assets/slides/y.png"]);
  assert.match(out.rejected[0].reason, /symlink/);
  assert.deepEqual(readdirSync(outside), []);
  symlinkSync(outside, join(d, "assets/linked"));
  await assert.rejects(receiveUpload(req(zip([{ name: "z.png", data: PNG }])), { videoDir: d, folder: "linked", limits: limits(d) }), /symlink/);
  assert.deepEqual(readdirSync(outside), []);
});

test("existing files are skipped unless overwrite; duplicates in one zip skipped", async (t) => {
  const d = scratch(t);
  mkdirSync(join(d, "assets/slides"), { recursive: true });
  writeFileSync(join(d, "assets/slides/slide-01.png"), "old");
  const z = zip([{ name: "slide-01.png", data: PNG }, { name: "slide-02.png", data: PNG }, { name: "SLIDE-02.png", data: PNG }]);
  const first = await receiveUpload(req(z), { videoDir: d, folder: "slides", limits: limits(d) });
  assert.deepEqual(first.written.map((w) => w.path), ["assets/slides/slide-02.png"]);
  assert.deepEqual(first.skipped.map((s) => [s.path, s.reason]), [["assets/slides/slide-01.png", "exists (overwrite to replace it)"], ["assets/slides/SLIDE-02.png", "twice in the zip"]]);
  assert.equal(readFileSync(join(d, "assets/slides/slide-01.png"), "utf8"), "old");
  const again = await receiveUpload(req(z), { videoDir: d, folder: "slides", overwrite: true, limits: limits(d) });
  assert.deepEqual(again.written.map((w) => [w.path, Boolean(w.replaced)]), [["assets/slides/slide-01.png", true], ["assets/slides/slide-02.png", true]]);
  assert.deepEqual(readFileSync(join(d, "assets/slides/slide-01.png")), PNG);
});

test("single files by name; folders and names are checked", async (t) => {
  const d = scratch(t);
  const out = await receiveUpload(req(PNG), { videoDir: d, folder: "slides/module-3", name: "cover.png", limits: limits(d) });
  assert.deepEqual(out.written, [{ path: "assets/slides/module-3/cover.png", bytes: PNG.length }]);
  await assert.rejects(receiveUpload(req(PNG), { videoDir: d, folder: "slides", name: "evil.exe", limits: limits(d) }), /not an allowed type/);
  await assert.rejects(receiveUpload(req(PNG), { videoDir: d, folder: "slides", name: "../x.png", limits: limits(d) }), /leaves/);
  await assert.rejects(receiveUpload(req(PNG), { videoDir: d, folder: "slides", limits: limits(d) }), /not a zip/);
  for (const bad of ["../x", "a/../../b", "takes", "Takes", "narration/x", "BRAND", "a b", ".hidden", ""]) assert.throws(() => assetFolder(bad), /folder|scene-loop's own/, bad);
  assert.equal(assetFolder("assets/slides/"), "slides");
  assert.equal(assetFolder("/slides"), "slides"); // relative to assets/ either way
  assert.deepEqual(checkName("a\\b.png"), { path: "a/b.png" });
});

test("limits: body size, unpacked size, entry count, encrypted, damaged entries", async (t) => {
  const d = scratch(t);
  await assert.rejects(receiveUpload(req(zip([{ name: "a.png", data: PNG }])), { videoDir: d, folder: "s", limits: limits(d, { maxBytes: 100 }) }), (e) => e.status === 413);
  // A bomb: 100 kB of zeros in a few hundred bytes, against a 50 kB unpacked cap.
  const bomb = zip([{ name: "a.png", data: Buffer.alloc(60_000) }, { name: "b.png", data: Buffer.alloc(60_000) }]);
  assert.ok(bomb.length < 2000);
  await assert.rejects(receiveUpload(req(bomb), { videoDir: d, folder: "s", limits: limits(d, { maxUnzipped: 50_000 }) }), /unpacks to/);
  // A zip that lies about its size: the inflated bytes are stopped at the declared size.
  const liar = await receiveUpload(req(zip([{ name: "lie.png", data: Buffer.alloc(60_000), size: 10 }])), { videoDir: d, folder: "s", limits: limits(d, { maxUnzipped: 50_000 }) });
  assert.match(liar.rejected[0].reason, /larger than the zip says/);
  assert.ok(!existsSync(join(d, "assets/s/lie.png")));
  const crc = await receiveUpload(req(zip([{ name: "bad.png", data: PNG, badCrc: true }])), { videoDir: d, folder: "s", limits: limits(d) });
  assert.match(crc.rejected[0].reason, /checksum/);
  await assert.rejects(receiveUpload(req(zip(Array.from({ length: 51 }, (_, i) => ({ name: `${i}.png`, data: "x" })))), { videoDir: d, folder: "s", limits: limits(d) }), /at most 50/);
  await assert.rejects(receiveUpload(req(zip([{ name: "a.png", data: PNG, encrypted: true }])), { videoDir: d, folder: "s", limits: limits(d) }), /encrypted/);
  const z64 = zip([{ name: "a.png", data: PNG }]);
  z64.writeUInt32LE(0xffffffff, z64.length - 6); // central directory offset says zip64
  await assert.rejects(receiveUpload(req(z64), { videoDir: d, folder: "s", limits: limits(d) }), /zip64/);
  assert.deepEqual(readdirSync(join(d, "tmp")), []);
});

test("one-time links: scoped, single use, expire, given back after a failure", () => {
  let now = 1_000_000;
  const links = createUploadLinks({ now: () => now });
  const a = links.create({ project: "p", video: "v", folder: "slides" });
  assert.match(a.token, /^[\w-]{32}$/);
  const l = links.take(a.token);
  assert.deepEqual([l.project, l.video, l.folder, l.overwrite], ["p", "v", "slides", false]);
  assert.throws(() => links.take(a.token), (e) => e.status === 410);
  links.give(a.token, l); // a failed upload puts it back
  assert.equal(links.take(a.token).video, "v");
  const b = links.create({ project: "p", video: "v", folder: "slides" });
  now += 15 * 60_000 + 1;
  assert.throws(() => links.take(b.token), /used or has expired/);
  assert.throws(() => links.create({ project: "p", video: "v", folder: "../x" }), /folder/);
});

test("HTTP: the page's upload and an agent's one-time link on a running server", { timeout: 60_000 }, async (t) => {
  const root = scratch(t);
  cpSync(TEMPLATE_DIR, join(root, "one", "videos", "demo"), { recursive: true });
  const port = await new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ["server.mjs", root, "--port", String(port)], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, SCENE_LOOP_PASSWORD: "scratch password only", SCENE_LOOP_SECRET: "scratch-uploads", SCENE_LOOP_UPLOAD_TMP: join(root, ".upload-tmp") }, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  proc.stdout.on("data", (d) => (logs += d));
  proc.stderr.on("data", (d) => (logs += d));
  t.after(async () => { proc.kill(); if (proc.exitCode === null) await new Promise((r) => proc.once("exit", r)); });
  for (let i = 0; !logs.includes("Login on"); i++) { if (i > 500 || proc.exitCode !== null) throw new Error(logs); await delay(20); }
  const login = await fetch(base + "/login", { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base }, body: new URLSearchParams({ password: "scratch password only" }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const assets = join(root, "one/videos/demo/assets");
  const z = zip([{ name: "slides/slide-01.png", data: PNG, method: 0 }, { name: "slides/slide-02.png", data: PNG }, { name: "slides/notes.txt", data: "x" }]);

  // The page: session, same origin, a non-form type.
  const page = (q, body, headers = {}) => fetch(`${base}/api/assets/upload?${new URLSearchParams({ project: "one", video: "demo", ...q })}`, { method: "POST", headers: { Origin: base, Cookie: cookie, "Content-Type": "application/zip", ...headers }, body });
  assert.equal((await page({}, z, { Cookie: "" })).status, 401, "no login");
  assert.equal((await page({}, z, { Origin: "https://elsewhere.example" })).status, 403, "cross-site");
  assert.equal((await page({}, z, { "Content-Type": "application/x-www-form-urlencoded" })).status, 415, "form type");
  const r1 = await page({ folder: "slides" }, z);
  assert.equal(r1.status, 200, await r1.clone().text());
  const j1 = await r1.json();
  assert.deepEqual(j1.written.map((w) => w.path), ["assets/slides/slide-01.png", "assets/slides/slide-02.png"]);
  assert.deepEqual(j1.rejected.map((w) => w.path), ["slides/notes.txt"]);
  assert.deepEqual(readFileSync(join(assets, "slides/slide-02.png")), PNG);
  const one = await page({ folder: "images", name: "logo.svg" }, "<svg xmlns='http://www.w3.org/2000/svg'/>", { "Content-Type": "image/svg+xml" });
  assert.deepEqual((await one.json()).written.map((w) => w.path), ["assets/images/logo.svg"]);

  // The agent: create_upload_link (here through the page's tool route), then a bare POST.
  const tool = async (name, args) => (await fetch(`${base}/api/tools/${name}`, { method: "POST", headers: { Origin: base, Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ args: { project: "one", video: "demo", ...args } }) })).json();
  const link = await tool("create_upload_link", { folder: "slides/m2" });
  assert.match(link.url, new RegExp(`^${base}/api/upload/[\\w-]{32}$`));
  assert.match(link.commands.curl, /^curl --fail-with-body -X POST --data-binary @slides\.zip "http/);
  assert.match(link.commands.powershell, /Invoke-RestMethod -Method Post/);
  // Not a zip: nothing written, so the link can be used again.
  assert.equal((await fetch(link.url, { method: "POST", body: "not a zip" })).status, 400);
  // curl --data-binary sends a form type and no Origin; the token is the login.
  const up = await fetch(link.url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: z });
  assert.equal(up.status, 200, await up.clone().text());
  const ju = await up.json();
  assert.deepEqual(ju.written.map((w) => w.path), ["assets/slides/m2/slide-01.png", "assets/slides/m2/slide-02.png"]);
  assert.equal(ju.stripped, "slides/");
  const reused = await fetch(link.url, { method: "POST", body: z });
  assert.equal(reused.status, 410);
  assert.match((await reused.json()).error, /used or has expired/);
  assert.equal((await fetch(`${base}/api/upload/${"x".repeat(32)}`, { method: "POST", body: z })).status, 410, "a made-up token");
  const files = await tool("get_video_files", { folder: "slides/m2" });
  assert.deepEqual(files.assets.files.map((f) => f.path), ["assets/slides/m2/slide-01.png", "assets/slides/m2/slide-02.png"]);
  // overwrite through the link
  const link2 = await tool("create_upload_link", { folder: "slides/m2", overwrite: true });
  const j2 = await (await fetch(link2.url, { method: "POST", body: z })).json();
  assert.equal(j2.written.filter((w) => w.replaced).length, 2);
  assert.deepEqual(readdirSync(join(root, ".upload-tmp")), []);
});
