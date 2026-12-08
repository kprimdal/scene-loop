// The projects an instance serves and their videos. A project is a folder with project.md
// (instructions for the chat; frontmatter title and tags) and videos/<video>/, one folder
// per video (storyboard.json, scenes/, theme.css, frame.md and the app's own state), and
// optionally brand/, the brand kit every video of the project uses (lib/brand.mjs).
//
// Two older layouts keep working as they are, with nothing moved:
// - `node server.mjs <dir>` on a folder with a storyboard.json: one project with one video,
//   both named after the folder.
// - a root whose folders have a storyboard.json: each is a project with one video of the
//   same name.
// In both, the project folder is the video folder, so project.md (if any) sits next to
// storyboard.json. Videos open lazily and stay open for the life of the process.
//
// The asset library (lib/library.mjs) sits next to the projects in <root>/library, so the
// name "library" is not a project; in the single-video layout it is <video>/.state/library.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { cp } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openVideo } from "./video.mjs";
import { createHistory } from "./history.mjs";
import { createReferences } from "./references.mjs";
import { createLibrary } from "./library.mjs";
import { walkFiles, walkFilesAsync } from "./walk.mjs";
import { BRAND_DIR, BRAND_STARTER_CSS, BRAND_STARTER_MD, brandFile, linkBrand, readBrand, removeBrandFile as removeFile, writeBrandFile } from "./brand.mjs";

const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
export const TEMPLATE_DIR = join(appDir, "templates", "project");
const PROJECT_MD = join(appDir, "templates", "project.md");
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const isVideo = (d) => existsSync(join(d, "storyboard.json"));
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

// The frontmatter we use: `key: value`, `key: [a, b]` and `key:` followed by `- item` lines.
const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
export function frontmatter(md) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(md ?? "");
  const meta = {};
  if (!m) return { meta, body: md ?? "" };
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (kv) {
      key = kv[1];
      const v = kv[2].trim();
      meta[key] = !v ? [] : v.startsWith("[") ? v.replace(/^\[|\]$/g, "").split(",").map(unquote).filter(Boolean) : unquote(v);
    } else if (item && key && Array.isArray(meta[key])) meta[key].push(unquote(item[1]));
  }
  return { meta, body: md.slice(m[0].length) };
}
const tagsOf = (meta) => (Array.isArray(meta.tags) ? meta.tags : typeof meta.tags === "string" ? meta.tags.split(",") : []).map((t) => String(t).trim()).filter(Boolean);

const starterMd = (title, tags) =>
  readFileSync(PROJECT_MD, "utf8")
    .replace(/^title: .*$/m, `title: ${JSON.stringify(title)}`)
    .replace(/^tags: .*$/m, `tags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]`);

export function createRegistry(dir, { reviewer, emit, keepRenders }) {
  dir = resolve(dir);
  const single = isVideo(dir);
  const root = single ? dirname(dir) : dir;
  const open = new Map(); // "project/video" -> Promise<video>
  const histories = new Map(); // project -> Promise<history>, new layout only

  // { name, dir, legacy }: legacy means the project folder is its one video's folder.
  function info(name) {
    if (single) return name === basename(dir) ? { name, dir, legacy: true } : null;
    if (!NAME.test(name ?? "")) return null;
    const d = join(root, name);
    if (!existsSync(d) || !statSync(d).isDirectory()) return null;
    if (isVideo(d)) return { name, dir: d, legacy: true };
    if (existsSync(join(d, "project.md")) || existsSync(join(d, "videos"))) return { name, dir: d, legacy: false };
    return null;
  }

  function names() {
    if (single) return [basename(dir)];
    if (!existsSync(root)) return [];
    return readdirSync(root).filter((n) => !n.startsWith(".") && info(n)).sort();
  }

  function project(name) {
    const pr = info(name);
    if (!pr) throw new Error(`No project "${name}". Projects: ${names().join(", ") || "(none; create one with create_project)"}`);
    return pr;
  }

  function videoNames(pr) {
    if (pr.legacy) return [pr.name];
    const vd = join(pr.dir, "videos");
    if (!existsSync(vd)) return [];
    return readdirSync(vd).filter((n) => NAME.test(n) && isVideo(join(vd, n))).sort();
  }
  const videoDir = (pr, v) => (pr.legacy ? pr.dir : join(pr.dir, "videos", v));

  // Where a video's files are, without opening it (for serving files).
  function dirOfVideo(projectName, videoName) {
    const pr = project(projectName);
    if (!videoNames(pr).includes(videoName)) throw new Error(`No video "${videoName}" in ${pr.name}`);
    return videoDir(pr, videoName);
  }

  function get(projectName, videoName) {
    const pr = project(projectName);
    const vids = videoNames(pr);
    if (!vids.includes(videoName)) throw new Error(`No video "${videoName}" in project ${pr.name}. Videos: ${vids.join(", ") || "(none; create one with create_video)"}`);
    const key = `${pr.name}/${videoName}`;
    if (!open.has(key)) {
      const p = openVideo(videoDir(pr, videoName), { project: pr.name, video: videoName, reviewer, emit, keepRenders, brandDir: pr.legacy ? null : pr.dir }).then((v) => (v.warm().catch(() => {}), v));
      p.catch(() => open.delete(key));
      open.set(key, p);
    }
    return open.get(key);
  }

  // The project a call means: the one named, else the only one there is.
  function pickProject(name) {
    if (name) return project(name).name;
    const all = names();
    if (all.length === 1) return all[0];
    if (!all.length) throw new Error("No projects yet. Create one with create_project.");
    throw new Error(`Several projects; pass project (one of ${all.join(", ")}).`);
  }

  // The project and video a call means. Either may be left out when there is only one; a
  // video name alone is enough when exactly one project has a video of that name.
  function pick(projectName, videoName) {
    if (!projectName && videoName) {
      const owners = names().filter((n) => videoNames(info(n)).includes(videoName));
      if (owners.length === 1) return { project: owners[0], video: videoName };
    }
    const p = pickProject(projectName);
    if (videoName) return { project: p, video: videoName };
    const vids = videoNames(project(p));
    if (vids.length === 1) return { project: p, video: vids[0] };
    if (!vids.length) throw new Error(`Project ${p} has no videos yet. Create one with create_video.`);
    throw new Error(`Project ${p} has several videos; pass video (one of ${vids.join(", ")}).`);
  }

  const resolveVideo = (projectName, videoName) => {
    const r = pick(projectName, videoName);
    return get(r.project, r.video);
  };

  // ---------- project.md ----------
  // Saves are versions: in the project's own history (new layout: <project>/.history, with
  // videos/ left out) or, for an old-layout project, in its video's history. Tagged project/vN.
  async function historyOf(pr) {
    if (pr.legacy) return (await get(pr.name, pr.name)).history;
    if (!histories.has(pr.name)) {
      const h = createHistory(pr.dir, { exclude: ["videos/"] });
      const p = h.init([]).then(() => h);
      p.catch(() => histories.delete(pr.name));
      histories.set(pr.name, p);
    }
    return histories.get(pr.name);
  }

  const mdFile = (pr) => join(pr.dir, "project.md");
  function readMeta(pr) {
    const f = mdFile(pr);
    const markdown = existsSync(f) ? readFileSync(f, "utf8") : null;
    const { meta } = frontmatter(markdown);
    const firstTitle = pr.legacy ? readJson(join(pr.dir, "storyboard.json"))?.title : null;
    return { markdown, title: (typeof meta.title === "string" && meta.title) || firstTitle || pr.name, tags: tagsOf(meta) };
  }

  function instructions(projectName) {
    const pr = project(pickProject(projectName));
    const { markdown, title, tags } = readMeta(pr);
    // Without a project.md, the starter a new project gets, for the page to fill in.
    const starter = markdown == null ? starterMd(title, tags) : undefined;
    return { project: pr.name, title, tags, markdown, file: mdFile(pr), starter };
  }

  async function setInstructions(projectName, markdown, { note, model } = {}) {
    if (typeof markdown !== "string") throw new Error("markdown is required");
    const pr = project(pickProject(projectName));
    const history = await historyOf(pr); // first, so the file as it was is the "import" version
    writeFileSync(mdFile(pr), markdown.endsWith("\n") ? markdown : markdown + "\n");
    const version = await history.commitProject(["project.md"], note || "project instructions", model || "chat");
    emit("projects", { project: pr.name });
    const { title, tags } = readMeta(pr);
    return { project: pr.name, version, unchanged: !version, title, tags };
  }

  // ---------- brand kit ----------
  // <project>/brand: brand.md and brand.css are saved as project versions (like project.md);
  // the fonts, logos and images next to them are plain files. A video-folder project has no project
  // above its video, so no brand: its theme.css and frame.md are where its look lives.
  function brandProject(projectName) {
    const pr = project(pickProject(projectName));
    if (pr.legacy) throw new Error(`${pr.name} is a single video folder (the older layout), which has no project brand. Use the video's theme.css and frame.md.`);
    return pr;
  }

  function brand(projectName) {
    const pr = brandProject(projectName);
    const b = readBrand(pr.dir);
    const url = (p) => `/brand/${encodeURIComponent(pr.name)}/${p.split("/").map(encodeURIComponent).join("/")}`;
    const image = (p) => { const f = b.files.find((x) => x.path === p); return { path: p, asset: `assets/brand/${p}`, url: url(p), size: f.size, width: f.width ?? null, height: f.height ?? null }; };
    if (!b) return { project: pr.name, exists: false, dir: join(pr.dir, BRAND_DIR), starter: { markdown: BRAND_STARTER_MD, css: BRAND_STARTER_CSS }, next: "set_brand makes the brand folder. Fonts, logos and images go in with add_brand_file." };
    return {
      project: pr.name, exists: true, dir: b.dir, markdown: b.markdown, css: b.css,
      files: b.files.map((f) => ({ ...f, asset: `assets/brand/${f.path}`, url: url(f.path) })),
      colours: b.colours,
      fonts: b.fonts.map((f) => ({ ...f, url: f.src?.startsWith("assets/brand/") ? url(f.src.slice("assets/brand/".length)) : null })),
      logos: b.logos.map(image),
      images: b.images.map(image),
      videos: videoNames(pr).length,
    };
  }

  // Every video of the project: link the brand folder, and rebuild the open ones' previews.
  async function brandChanged(pr) {
    const warnings = [];
    for (const v of videoNames(pr)) {
      const key = `${pr.name}/${v}`;
      const w = open.has(key) ? (await open.get(key).catch(() => null))?.brandChanged() : linkBrand(videoDir(pr, v), pr.dir);
      if (w) warnings.push(w);
    }
    emit("projects", { project: pr.name });
    return warnings;
  }

  async function setBrand(projectName, { markdown, css, note, model } = {}) {
    if (markdown == null && css == null) throw new Error("pass markdown (brand.md), css (brand.css) or both");
    for (const [k, v] of Object.entries({ markdown, css })) if (v != null && typeof v !== "string") throw new Error(`${k} must be a string`);
    const pr = brandProject(projectName);
    const history = await historyOf(pr);
    const d = join(pr.dir, BRAND_DIR);
    mkdirSync(d, { recursive: true });
    const nl = (t) => (t.endsWith("\n") ? t : t + "\n");
    if (markdown != null) writeFileSync(join(d, "brand.md"), nl(markdown));
    if (css != null) writeFileSync(join(d, "brand.css"), nl(css));
    const files = ["brand.md", "brand.css"].filter((f) => existsSync(join(d, f))).map((f) => `${BRAND_DIR}/${f}`);
    const version = await history.commitProject(files, note || "brand", model || "chat");
    const warnings = await brandChanged(pr);
    return { project: pr.name, version, unchanged: !version, videos: videoNames(pr).length, ...(warnings.length ? { warnings } : {}), next: css != null ? "Every video's previews use the new brand.css; its next render re-renders the scenes." : undefined };
  }

  // A font, a logo or an image into the brand folder: bytes, or a copy of a file on the server.
  async function addBrandFile(projectName, path, bytes) {
    const pr = brandProject(projectName);
    mkdirSync(join(pr.dir, BRAND_DIR), { recursive: true });
    const rel = writeBrandFile(pr.dir, path, bytes);
    const warnings = await brandChanged(pr);
    return { project: pr.name, path: rel, asset: `assets/brand/${rel}`, bytes: bytes.length, ...(warnings.length ? { warnings } : {}), next: /\.(woff2?|ttf|otf)$/i.test(rel) ? `Declare it in brand.css: @font-face { font-family: "..."; src: url("assets/brand/${rel}"); }` : undefined };
  }

  // Takes a font, a logo or an image out of the brand folder. A scene that still names it
  // shows it missing, so the answer lists the videos whose scenes or theme name it.
  async function removeBrandFile(projectName, path) {
    const pr = brandProject(projectName);
    const rel = removeFile(pr.dir, path);
    const asset = `assets/brand/${rel}`;
    const usedBy = videoNames(pr).filter((v) => {
      const d = videoDir(pr, v);
      const texts = [join(d, "theme.css"), ...walkFiles(join(d, "scenes"), "", { prune: (p) => p.split("/").length > 2 }).filter((f) => f.path.endsWith("scene.html")).map((f) => join(d, "scenes", f.path))];
      return texts.some((t) => existsSync(t) && readFileSync(t, "utf8").includes(asset));
    });
    const css = readBrand(pr.dir)?.css ?? "";
    if (css.includes(asset)) usedBy.unshift("brand.css");
    const warnings = await brandChanged(pr);
    return { project: pr.name, removed: rel, ...(usedBy.length ? { stillNamedIn: usedBy } : {}), ...(warnings.length ? { warnings } : {}) };
  }

  const brandPath = (projectName, path) => {
    const pr = info(projectName);
    return pr && !pr.legacy ? brandFile(pr.dir, path) : null;
  };

  // ---------- disk use ----------
  // Bytes under a folder by what they are: renders (renders/), takes (assets/takes, assets/cam),
  // cache (.build and the scenes' .preview builds), stills (.state), versions (.history) and
  // files (everything else: scenes, assets, the storyboard). Symlinks count as nothing and are
  // not followed (lib/walk.mjs): a preview build links back to scenes/. Cached per folder, since the
  // overview reloads on every project event and the big videos hold tens of thousands of files.
  const DISK_KEYS = ["renders", "takes", "cache", "stills", "versions", "files"];
  // Counted without blocking (walkFilesAsync) and served stale while a new count runs: on
  // Azure Files a sync walk of six videos took 50 s and held every other request, and the page
  // asks for the project list on every load. Only the first count of a folder is waited for.
  const DISK_FRESH_MS = 60000;
  const diskCache = new Map(); // folder -> { at, use, pending }
  function countDisk(d) {
    const entry = diskCache.get(d) ?? { at: 0, use: null, pending: null };
    diskCache.set(d, entry);
    entry.pending ??= (async () => {
      const use = Object.fromEntries(DISK_KEYS.map((k) => [k, 0]));
      const bucket = (rel) => (rel.startsWith("renders/") ? "renders" : rel.startsWith("assets/takes/") || rel.startsWith("assets/cam/") ? "takes" : rel.startsWith(".build/") || rel.includes("/.preview/") ? "cache" : rel.startsWith(".state/") ? "stills" : rel.startsWith(".history/") ? "versions" : "files");
      for (const f of await walkFilesAsync(d, "", { skip: [] })) use[bucket(f.path)] += f.size;
      use.total = DISK_KEYS.reduce((a, k) => a + use[k], 0);
      // forgetDiskUse during the count drops this entry: a count from before a delete is not kept
      if (diskCache.get(d) === entry) Object.assign(entry, { at: Date.now(), use });
      return use;
    })().finally(() => (entry.pending = null));
    return entry.pending;
  }
  async function diskUse(d) {
    const hit = diskCache.get(d);
    if (!hit?.use) return countDisk(d);
    if (Date.now() - hit.at >= DISK_FRESH_MS) countDisk(d).catch(() => {});
    return hit.use;
  }
  // After a delete, so list_projects shows the new numbers instead of the cached ones.
  const forgetDiskUse = (d) => diskCache.delete(d);
  const sumUse = (uses) => uses.reduce((a, u) => { for (const k of [...DISK_KEYS, "total"]) a[k] += u[k]; return a; }, Object.fromEntries([...DISK_KEYS, "total"].map((k) => [k, 0])));

  // ---------- listing ----------
  // Read from disk without opening the video: title, scenes, duration, a poster (the last
  // still of the first scene's newest stills), the latest render and the disk use.
  async function videoSummary(pr, v) {
    const d = videoDir(pr, v);
    const base = `${encodeURIComponent(pr.name)}/${encodeURIComponent(v)}`;
    const sb = readJson(join(d, "storyboard.json")) ?? {};
    const scenes = sb.scenes ?? [];
    let poster = null;
    const sd = scenes[0] && join(d, ".state", "stills", scenes[0].id);
    if (sd && existsSync(sd)) {
      const vs = readdirSync(sd).filter((x) => /^v\d+$/.test(x)).sort((a, b) => b.slice(1) - a.slice(1));
      for (const x of vs) {
        const png = readdirSync(join(sd, x)).filter((f) => f.endsWith(".png")).sort((a, b) => parseFloat(a.split("-at-")[1]) - parseFloat(b.split("-at-")[1])).at(-1);
        if (png) { poster = `/p/${base}/.state/stills/${scenes[0].id}/${x}/${png}`; break; }
      }
    }
    const r = readJson(join(d, ".state", "project.json"))?.renders?.[0];
    return {
      name: v,
      title: sb.title ?? v,
      scenes: scenes.length,
      duration: sb.duration ?? scenes.reduce((a, s) => a + (s.duration ?? 0), 0),
      fps: sb.fps ?? 30,
      poster,
      latestRender: r ? { file: r.file, at: r.at, mode: r.mode, url: `/renders/${base}/${r.file}` } : null,
      disk: await diskUse(d),
      dir: d,
    };
  }

  // A project's disk use is its videos' plus .trash (deleted videos stay there until someone
  // removes the folder).
  async function list() {
    return Promise.all(names().map(async (n) => {
      const pr = info(n);
      const { title, tags, markdown } = readMeta(pr);
      const videos = await Promise.all(videoNames(pr).map((v) => videoSummary(pr, v)));
      const trash = pr.legacy ? 0 : (await diskUse(join(pr.dir, ".trash"))).total;
      const disk = { ...sumUse(videos.map((v) => v.disk)), trash };
      disk.total += trash;
      return { name: n, title, tags, instructions: markdown != null, brand: !pr.legacy && existsSync(join(pr.dir, BRAND_DIR)), layout: pr.legacy ? "video-folder" : "project", dir: pr.dir, disk, videos };
    }));
  }

  // ---------- creating ----------
  async function create(name, { title, tags } = {}) {
    if (single) throw new Error(`This instance serves one video (${basename(dir)}). Start the server on a projects root to create projects.`);
    if (!NAME.test(name ?? "")) throw new Error("name: letters, digits, . _ - only, no leading dot");
    if (name === "library") throw new Error(`"library" is the asset library's folder; pick another name`);
    const target = join(root, name);
    if (existsSync(target)) throw new Error(`${target} already exists`);
    mkdirSync(join(target, "videos"), { recursive: true });
    const tagList = (Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(",") : []).map((t) => String(t).trim()).filter(Boolean);
    writeFileSync(join(target, "project.md"), starterMd(title || name, tagList));
    await historyOf(project(name));
    emit("projects", { project: name });
    return { name, title: title || name, tags: tagList, file: join(target, "project.md"), videos: [], next: "Add a video with create_video." };
  }

  async function createVideo(projectName, name, { title, empty = false } = {}) {
    const pr = project(pickProject(projectName));
    if (pr.legacy) throw new Error(`${pr.name} is a single video folder (the older layout). To give it more videos, make a project folder with videos/${pr.name}/ inside and move the video there.`);
    if (!NAME.test(name ?? "")) throw new Error("name: letters, digits, . _ - only, no leading dot");
    const target = join(pr.dir, "videos", name);
    if (existsSync(target)) throw new Error(`${target} already exists`);
    cpSync(TEMPLATE_DIR, target, { recursive: true });
    const sbPath = join(target, "storyboard.json");
    const sb = JSON.parse(readFileSync(sbPath, "utf8"));
    sb.title = title || name;
    if (empty) {
      for (const s of sb.scenes) rmSync(join(target, "scenes", s.id), { recursive: true, force: true });
      sb.scenes = [];
      sb.duration = 0;
    }
    writeFileSync(sbPath, JSON.stringify(sb, null, 2) + "\n");
    const v = await get(pr.name, name);
    emit("projects", { project: pr.name, video: name });
    return { project: pr.name, video: name, title: sb.title, dir: target, scenes: (await v.listScenes()).map((s) => s.id) };
  }

  // ---------- duplicating ----------
  // A copy of a video in the same project under a new name: scenes, storyboard, theme, frame.md,
  // assets (takes and camera clips too), cards, references, and every version with its stills
  // and pinned media, so the copy can go back as far as the original. Not copied: comments,
  // chat logs, renders and the render cache. The copy starts unreviewed and unrendered.
  const DUP_SKIP = new Set([".build", "renders", ".state/chat", ".state/comments", ".state/metrics.jsonl", ".state/project.json", ".history/index.lock"]);
  async function duplicateVideo(projectName, from, name, { title, model } = {}) {
    const pr = project(pickProject(projectName));
    if (pr.legacy) throw new Error(`${pr.name} is a single video folder (the older layout); it has no project to hold a second video.`);
    if (!videoNames(pr).includes(from)) throw new Error(`No video "${from}" in ${pr.name}. Videos: ${videoNames(pr).join(", ")}`);
    if (!NAME.test(name ?? "")) throw new Error("name: letters, digits, . _ - only, no leading dot");
    const src = videoDir(pr, from), target = videoDir(pr, name);
    if (existsSync(target)) throw new Error(`${target} already exists`);
    // Hand edits on disk become versions first, so the copy's history matches its files.
    await (await get(pr.name, from)).commitManualEdits();
    try {
      await cp(src, target, {
        recursive: true,
        verbatimSymlinks: true, // assets/brand is a relative link and stays one
        errorOnExist: true,
        force: false,
        filter: (f) => {
          const rel = relative(src, f).split(sep).join("/");
          return !DUP_SKIP.has(rel) && basename(f) !== ".preview";
        },
      });
      // The scenes' version notes stay; the comments on them belong to the original.
      const sd = join(target, ".state", "scenes");
      if (existsSync(sd)) for (const f of readdirSync(sd).filter((x) => x.endsWith(".json"))) {
        const st = readJson(join(sd, f));
        if (st?.comments?.length) writeFileSync(join(sd, f), JSON.stringify({ ...st, comments: [] }, null, 2));
      }
    } catch (e) {
      rmSync(target, { recursive: true, force: true });
      throw e;
    }
    const v = await get(pr.name, name);
    const was = readJson(join(src, "storyboard.json"))?.title ?? from;
    await v.setMeta({ title: title || `${was} (copy)`, note: `copy of ${from}`, model: model || "duplicate" });
    emit("projects", { project: pr.name, video: name });
    return { project: pr.name, video: name, from, title: title || `${was} (copy)`, dir: target, scenes: (await v.listScenes()).map((s) => s.id) };
  }

  // ---------- deleting ----------
  // A deleted video moves to <project>/.trash/<video>-<time>, out of the listing; moving it
  // back into videos/ brings it back with its versions, comments and renders.
  async function deleteVideo(projectName, name) {
    const pr = project(projectName);
    if (pr.legacy) throw new Error(`${pr.name} is a single video folder (the older layout); remove the folder itself.`);
    if (!videoNames(pr).includes(name)) throw new Error(`No video "${name}" in ${pr.name}`);
    const key = `${pr.name}/${name}`;
    const v = open.has(key) ? await open.get(key).catch(() => null) : null;
    if (v && (await v.view()).rendering) throw new Error(`${name} is rendering; delete it when the render is done.`);
    const trash = join(pr.dir, ".trash", `${name}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}`);
    mkdirSync(dirname(trash), { recursive: true });
    renameSync(videoDir(pr, name), trash);
    forgetDiskUse(videoDir(pr, name));
    forgetDiskUse(join(pr.dir, ".trash")); // the video's bytes moved there
    open.delete(key);
    emit("projects", { project: pr.name });
    return { project: pr.name, video: name, trash };
  }

  const library = createLibrary({
    dir: single ? join(dir, ".state", "library") : join(root, "library"),
    videos: () => names().flatMap((n) => { const pr = info(n); return pr ? videoNames(pr).map((v) => ({ project: n, video: v, dir: videoDir(pr, v) })) : []; }),
    open: (projectName, videoName) => resolveVideo(projectName, videoName),
    emit,
  });

  const references = createReferences({
    projectDir: name => project(name).dir,
    videoDir: dirOfVideo,
    projectHistory: name => historyOf(project(name)),
    openVideo: get,
    emit,
  });

  return { single, root, dir, library, references, names, videoNames: (n) => videoNames(project(n)), get, dirOfVideo, pick, pickProject, resolve: resolveVideo, list, create, createVideo, duplicateVideo, deleteVideo, instructions, setInstructions, brand, setBrand, addBrandFile, removeBrandFile, brandPath, forgetDiskUse };
}
