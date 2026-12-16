import { rangePlan, mapRangeWords, localMutes, span } from "./ranges.mjs";
import { noisePath, noiseHash, mediaHash, noiseJson, noiseWrite, recoverNoise, selectNoiseFiles } from "./noise.mjs";
import { createReferenceAttachmentStore } from "./references.mjs";
// One open video: its storyboard, version history (.history), state (.state), builds
// (.build), stills and renders. Everything a tool or a UI route does to a video goes
// through the object returned by openVideo, so the MCP endpoint and the page share it.
// (A video is what earlier versions called a project; names on disk stay as they were:
// project/vN tags for storyboard and theme versions, .state/project.json.)
import { rmSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, lstatSync, renameSync, copyFileSync, createReadStream, createWriteStream, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { dirname, extname, isAbsolute, join, relative } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { inspectPattern, validatePattern, patternHtml, patternMedia, pinnedPattern, withPattern } from "./patterns.mjs";
import { sceneMotion, withMotion, withoutMotion, validateMotion, inspectMotion, pinMotion, inspectMotionPage, resolveMotionTime } from "./motion.mjs";
import { pinnedStyle, withStyle, withoutStyle } from "./styles.mjs";
import { sceneTexts, withTexts, validateTexts } from "./text.mjs";
import { sceneSubtitles, withSubtitles, preserveSubtitles, validateSubtitles, pinSubtitles, deriveCaptionDraft, subtitleHash } from "./subtitles.mjs";
import { createCardStore, CARD_HISTORY } from "./video-cards.mjs";
import { getFormat } from "./cards.mjs";
import { createHistory } from "./history.mjs";
import { buildScene, buildWhole, fadeIn, FPS } from "./assemble.mjs";
import { snapshot, versionTimes, annotate, sheet, sheetTimes, inspectAt } from "./stills.mjs";
import { measure as measureLoudness, loudnessWarnings, scenesIn } from "./loudness.mjs";
import { renderClip, joinClips, frameCount, frameSpan, systemFonts, camVisible, RENDER_ID, CLIPS_AT_ONCE } from "./render.mjs";
import { findWorker, filesFor, mirrorKey, syncFiles, remoteClip } from "./remote.mjs";
import { narrationWords as convertNarrationWords } from "./words.mjs";
import { walkFiles } from "./walk.mjs";
import { BRAND_DIR, linkBrand, readBrand } from "./brand.mjs";
import { videoCues, kitNames, momentaryMax, SFX_LEVEL } from "./sfx.mjs";
import { analyzeTake, cutNarration, cutCam, cutRange, samplesOf, windowsDb, levels, threshold, hums, mergedFalseStart, cutPoint, keepRanges, toTake, fromTake as fromTakeTime, WINDOW } from "./takes.mjs";

// Whether a script change is only spelling against the words the take was timed with: null when
// it is, otherwise the reason.
const normWord = (w) => String(w).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export function spellingOnly(taken, script) {
  if (!taken) return "the take has no timed words to compare with.";
  const a = taken.map(normWord).filter(Boolean), b = String(script).split(/\s+/).map(normWord).filter(Boolean);
  if (a.length !== b.length) return `the take has ${a.length} words and the line now has ${b.length}.`;
  const off = a.map((w, i) => [w, b[i]]).filter(([x, y]) => x !== y && editDistance(x, y) > Math.max(1, Math.floor(Math.max(x.length, y.length) / 3)));
  return off.length ? `the take says ${off.slice(0, 3).map(([x, y]) => `"${x}" where the line has "${y}"`).join(", ")}.` : null;
}

export const SCENE_CONTRACT =
  "Each scene is scenes/<id>/scene.html: a <template> with a <style> and a root <div id=\"root\" data-composition-id=\"<id>\" data-width data-height data-duration>. Motion is CSS animations (or Web Animations from a <script> with el.animate()); times are seconds from the scene start, so an element that comes in at 1.2 s gets animation-delay: 1.2s. Use fill-mode both so the before and after states hold. When narration words exist, anchor to words instead of seconds: data-at=\"word:brush\", word:brush#2, sentence:2, offsets such as word:brush+0.3, alternatives such as word:noon|sentence:6+0.4, and one space-separated anchor per CSS animation. Code using el.animate() gets a scene-local second from window.__at[\"<id>\"](spec, fallback). A new narration take re-times these anchors; run fit_scenes_to_narration again if the audio length changed. The reviewer records first and fixes the script after: a take's words are adopted into the narration (set_narration_words), so a rephrased line can lose the word an anchor names. After every adoption, new take or script change, read anchorWarnings and sfxWarnings (in the result and in list_scenes) and re-anchor those elements to words that were said. The app's clock pauses every animation and seeks it to the frame being shown. Scene scripts run on the scene's clock too: requestAnimationFrame, setTimeout, setInterval, Date, performance.now() and Math.random() (seeded) follow the frame, not the wall, and an animation or CSS transition a timer starts begins at that frame. Draw each frame from the time you are given (the rAF timestamp, performance.now()), never on top of what the previous frame drew: a render opens the scene at any time and the preview seeks back. Something you draw yourself (canvas, a counter) is simplest as window.__seek[\"<id>\"] = function (t) { ... }, which draws the state at scene time t. Check a scene with get_stills sheet: true (the whole scene in one picture) and fix what layoutWarnings name; inspect_scene gives every element's box in pixels. Fonts come from files: put them in assets/fonts, declare them with @font-face in theme.css and name them in font-family. A font that is only installed (system-ui, sans-serif, Arial, or Inter without @font-face) is drawn differently on every machine, so the reviewer's preview, the stills and the render disagree; get_stills and list_scenes report such text as systemFonts. Prefix element ids and @keyframes names with the scene id; ids and classes must not start with a digit. Scenes written for the old contract (one paused GSAP timeline in window.__timelines[\"<id>\"]) still play: the app loads GSAP for them and seeks the timeline, but write new scenes in CSS. Don't use HyperFrames skills or Studio; the app assembles and renders. theme.css is injected after every scene's styles, so project-wide changes (fonts, colours) go there; in the assembled page each scene's #root becomes a .scene element, so target .scene (with !important where a scene sets its own value). " +
  "Camera: when the reviewer records the narration to camera (the Record view), each scene with a chosen take gets assets/cam/<id>.mp4, muted, at the video's size, and its t=0 is the scene's t=0 (it starts narrationLead before the first word and covers the whole scene). Place it with <video class=\"cam\" src=\"assets/cam/<id>.mp4\" muted playsinline></video> (no data-media-start needed) and frame it with CSS anchored to words like any element: full frame (inset 0, object-fit cover), a picture-in-picture box in a corner (width, height, border-radius, overflow hidden on a wrapper), a side split, or off (opacity 0). Moving it with left/top/width/height or opacity is cheapest; a CSS transform, filter or object-position on the video makes the scene render frame by frame (slower, fine). A missing cam file leaves the box empty, so write the scene before the recording. Restarts and filler sounds in a take are cut out only where the camera is not on screen at that moment (the jump would show); where it is, the scene is flagged to record again. " +
  "Sound effects: data-sfx on any element, space-separated cues name@spec[:gainDb], e.g. data-sfx=\"pop@word:fyrre whoosh@sentence:2-0.2 tick@1.25 thud@word:nu:-4\". spec is a data-at anchor (word:, sentence:, offsets, | alternatives, which may end in plain seconds: word:fyrre|1.2) or plain scene seconds; an anchor that is not heard falls back like data-at (near spelling, alternatives, the element's CSS animation delay). build_soundtrack mixes them at gain 0 = 11 dB under the voice, gainDb on top; list_scenes shows each cue's resolved time and warnings. Kit: " + kitNames().join(", ") + " (riser is 1.2 s long: anchor it 1.2 s before the word it leads into, word:x-1.2; typing is a 1.5 s keyboard burst for a fake chat window). assets/sfx/<name>.wav adds or replaces a sound for this video (brought to the kit's level). Keep effects few and quiet: an explainer, not a game.";

const starterScene = (id, sb, title) => `<template>
<style>
#root{position:absolute;inset:0;width:${sb.width ?? 1920}px;height:${sb.height ?? 1080}px;background-color:${sb.background ?? "#FFFFFF"};color:#111111;font-family:system-ui,sans-serif;overflow:hidden}
#${id}-title{position:absolute;left:0;right:0;top:46%;text-align:center;font-size:96px;font-weight:700;letter-spacing:-0.03em;animation:${id}-rise 0.8s cubic-bezier(0.165,0.84,0.44,1) 0.3s both}
@keyframes ${id}-rise{from{opacity:0;transform:translateY(40px)}}
</style>
<div id="root" data-composition-id="${id}" data-width="${sb.width ?? 1920}" data-height="${sb.height ?? 1080}" data-duration="${sb.scenes.find((s) => s.id === id).duration}">
  <div id="${id}-title">${String(title).replace(/</g, "&lt;")}</div>
</div>
</template>
`;

const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 40) || "scene";

const readIf = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const readJson = (p, d) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : d);
const writeJson = (p, v) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, JSON.stringify(v, null, 2)));

// The page's anchor matching, for list_scenes (anchor-core.js is plain script, not a module).
const anchorCore = new Function(`${readFileSync(new URL("./anchor-core.js", import.meta.url), "utf8")}; return __slAnchorCore;`)();

const exec = (command, args) =>
  new Promise((resolve, reject) =>
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(`${command}: ${String(stderr).trim() || error.message}`)) : resolve(String(stdout)),
    ),
  );

// emit(type, data) is the server's SSE broadcast; every event from a video carries its
// project and video names.
// brandDir: the project folder whose brand/ this video uses (lib/brand.mjs), or null for a
// video-folder project, which has no project above it.
// keepRenders: how many finished renders a video keeps; after each successful render the
// older ones are deleted. 0 (the default here) keeps them all; the server passes its
// --keep-renders, which defaults to 2.
export async function openVideo(dir, { project, video, reviewer, emit: emitAll, brandDir = null, keepRenders = 0 }) {
  recoverNoise(dir);
  const name = video;
  // Stills folder listings, kept until the next event: view() lists every version's stills on
  // each page load (26 folders took 1 s on a network share), and every change to them (new
  // stills, prune, restore, a removed scene) emits an event the page refreshes on.
  const stillsListed = new Map();
  const emit = (type, data = {}) => (stillsListed.clear(), emitAll(type, { project, video, ...data }));
  const stateDir = join(dir, ".state");
  const rendersDir = join(dir, "renders");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(rendersDir, { recursive: true });

  // Builds a running render has pages on. A storyboard or theme change wipes .build so the
  // previews pick it up, but a build dir replaced under a navigating page made that page's
  // load fail (agent-server, 2026-10-07); these stay until the render is over.
  const busyBuilds = new Set();
  function clearGeneratedBuilds() {
    if (!existsSync(join(dir, ".build"))) return;
    for (const f of readdirSync(join(dir, ".build"))) if (f !== "clips" && !busyBuilds.has(join(dir, ".build", f))) rmSync(join(dir, ".build", f), { recursive: true, force: true });
  }

  // The brand's css rides along with the theme: both are in every page, the brand first.
  const brandCss = () => (brandDir ? readIf(join(brandDir, BRAND_DIR, "brand.css")) : null);
  const storyboard = () => {
    const sb = { ...JSON.parse(readFileSync(join(dir, "storyboard.json"), "utf8")), themeCss: readIf(join(dir, "theme.css")) };
    const brand = brandCss();
    if (brand != null) sb.brandCss = brand;
    return sb;
  };
  const brandWarning = brandDir ? linkBrand(dir, brandDir) : null;
  if (brandWarning) console.warn(brandWarning);
  // The project's brand changed: link it (a new brand folder), and rebuild the previews.
  function brandChanged() {
    const warning = brandDir ? linkBrand(dir, brandDir) : null;
    clearGeneratedBuilds();
    emit("project");
    return warning;
  }

  // Scene starts follow from order and durations, so adding, removing or reordering
  // scenes never leaves gaps. A soundtrack laid to the old cuts won't follow; callers warn.
  function saveStoryboard(sb) {
    const { themeCss, brandCss, ...out } = sb;
    let t = 0;
    for (const s of out.scenes) {
      s.start = Math.round(t * 1000) / 1000;
      t += s.duration;
    }
    out.duration = Math.round(t * 1000) / 1000;
    writeFileSync(join(dir, "storyboard.json"), JSON.stringify(out, null, 2) + "\n");
    return out;
  }

  const history = createHistory(dir, { onScene: pinMedia });
  let rangeHistoryWork = null;
  function finishRangeHistory() {
    if(rangeHistoryWork) return rangeHistoryWork;
    const path=noisePath(dir,'.state/ranges/history.json'),pending=noiseJson(path);
    if(!pending) return Promise.resolve();
    rangeHistoryWork=(async()=>{
      if(pending.htmlHash && mediaHash(noisePath(dir,`scenes/${pending.scene}/scene.html`))!==pending.htmlHash || pending.storyboardHash && mediaHash(noisePath(dir,'storyboard.json'))!==pending.storyboardHash) throw new Error('Selected range history conflicts with later external HTML/storyboard edits. Restore the pending files from the range recovery backup before continuing.');
      await history.commitScene(pending.scene,pending.note,'Range controls',{repairUntagged:true});
      await history.commitProject(['storyboard.json'],pending.note,'Range controls',{repairUntagged:true});
      rmSync(path,{force:true});
      if(pending.discardBase) rmSync(noisePath(dir,pending.discardBase),{recursive:true,force:true});
    })().finally(()=>{rangeHistoryWork=null;});
    return rangeHistoryWork;
  }
  await history.init(storyboard().scenes.map((s) => s.id));
  await finishRangeHistory();

  const referenceStore = createReferenceAttachmentStore(dir, history);
  const references = () => referenceStore.info();
  const changeReferences = (action, b) => locked(':references', async () => {
    const result = await referenceStore.change(action, b);
    if (!result.unchanged) emit('project');
    return result;
  });

  const cardStore = createCardStore(dir, history);
  const cards = () => cardStore.info();
  const changeCards = (action, b) => locked(':cards', async () => {
    const result = await cardStore.change(action, b);
    if (!result.unchanged) {
      logChat("_project", {role:"system", text:`Library cards: ${action}${b.card ? " " + b.card : ""}. Project v${result.version}.`});
      emit("project");
    }
    return result;
  });

  // Builds are cheap and tied to this version of the app (the player wants its clock in the
  // page), so a fresh process starts without the old ones. Render clips stay: their key covers
  // what matters.
  clearGeneratedBuilds();

  // ---------- state on disk (.state/) ----------
  const sceneStatePath = (id) => join(stateDir, "scenes", `${id}.json`);
  const sceneState = (id) => readJson(sceneStatePath(id), { comments: [], versions: {} });
  const saveSceneState = (id, s) => writeJson(sceneStatePath(id), s);
  const chatPath = (key) => join(stateDir, "chat", `${key}.jsonl`);
  const chat = (key) => (existsSync(chatPath(key)) ? readFileSync(chatPath(key), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  function logChat(key, entry) {
    const e = { at: new Date().toISOString(), ...entry };
    mkdirSync(dirname(chatPath(key)), { recursive: true });
    appendFileSync(chatPath(key), JSON.stringify(e) + "\n");
    emit("chat", { key, entry: e });
  }
  const metric = (m) => appendFileSync(join(stateDir, "metrics.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...m }) + "\n");
  const projectState = () => readJson(join(stateDir, "project.json"), { renders: [] });
  const saveProjectState = (s) => writeJson(join(stateDir, "project.json"), s);

  const mustScene = (id) => {
    const s = storyboard().scenes.find((x) => x.id === id);
    if (!s) throw new Error(`${id} is not a scene in ${name}`);
    return s;
  };

  async function commitProjectFiles(note, author) {
    const v = await history.commitProject(["storyboard.json", "theme.css", "frame.md"].filter((f) => existsSync(join(dir, f))), note, author);
    // Previews pick up the new storyboard/theme. Render clips stay: their names carry a hash
    // of everything that changes a scene's pixels.
    clearGeneratedBuilds();
    if (v) logChat("_project", { role: "system", text: `Project v${v}: ${note}` });
    emit("project");
    return v;
  }

  // ---------- builds and stills ----------
  // Video files are served under /p/<project>/<video>/...
  const base = `${encodeURIComponent(project)}/${encodeURIComponent(video)}`;
  const size = () => ({ width: storyboard().width ?? 1920, height: storyboard().height ?? 1080 });
  const rel = (p) => `/p/${base}/` + p.slice(dir.length + 1);
  const stillsDir = (id, v) => join(stateDir, "stills", id, `v${v}`);

  const narrationDir = join(dir, "assets", "narration");
  const narrationExts = ["mp3", "wav", "m4a"];
  const narrationFiles = (id) => narrationExts.map((ext) => join(narrationDir, `${id}.${ext}`));
  const narrationWordsFile = (id) => join(narrationDir, `${id}.words.json`);
  async function probeSeconds(file) {
    const output = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file]);
    const seconds = Number(output.trim());
    if (!Number.isFinite(seconds)) throw new Error(`ffprobe returned no duration for ${file}`);
    return seconds; // as ffprobe prints it (microseconds): rounding to the millisecond here pushed 65.36667 s over a frame boundary
  }
  // A narration file's length, probed again only when its size or mtime changes. view() lists
  // every scene's on each page load, and one ffprobe per scene was most of its time (16 scenes:
  // 1.4 of 1.6 s on a local disk, far more on a network share with one CPU).
  const secondsCache = new Map(); // file -> { revision, seconds }
  async function narrationSeconds(file) {
    const st = await stat(file);
    const revision = `${st.size}:${st.mtimeMs}`;
    const hit = secondsCache.get(file);
    if (hit?.revision === revision) return hit.seconds;
    const seconds = await probeSeconds(file);
    secondsCache.set(file, { revision, seconds });
    return seconds;
  }
  // Next to the audio, <id>.take.json records the narration text the take was made from, so a
  // later script edit marks the audio stale (re-voice the changed scenes in one look at
  // list_scenes). Audio set before this existed has stale: null.
  const takeFile = (id) => join(narrationDir, `${id}.take.json`);
  const narrationHash = (text) => createHash("sha1").update(String(text ?? "")).digest("hex");
  async function narrationAudio(id) {
    const scene = mustScene(id);
    const file = narrationFiles(id).find((candidate) => existsSync(candidate));
    if (!file) return null;
    const take = readJson(takeFile(id), null);
    const stale = take?.narrationHash ? take.narrationHash !== narrationHash(scene.narration) : null;
    return { file, url: rel(file), seconds: await narrationSeconds(file), stale, takenAt: take?.at ?? null };
  }
  // What a transcription needs to know, without probing the audio: the file, a revision that
  // changes when the file is replaced or cut (path, size, mtime), and whether words exist.
  function narrationState(id) {
    mustScene(id);
    const file = narrationFiles(id).find((candidate) => existsSync(candidate)) ?? null;
    const st = file ? statSync(file) : null;
    return { file, revision: st ? `${file}:${st.size}:${st.mtimeMs}` : null, words: existsSync(narrationWordsFile(id)) };
  }
  function narrationWordsInfo(id) {
    mustScene(id);
    const file = narrationWordsFile(id);
    if (!existsSync(file)) return null;
    const words = JSON.parse(readFileSync(file, "utf8"));
    return { count: words.length, lastEnd: words.length ? words.at(-1).end : null };
  }

  // ---------- media pinned to scene versions ----------
  // A version is its scene.html, but the camera clip, the voice and its words are files a new
  // take overwrites in place. So each new version records the ones on disk as it is saved
  // (.state/media/<id>/v<N>.json, each file's bytes once in .state/media/blobs), and an older
  // version builds with those: View plays what its stills show (2026-10-28: View on v4 played
  // v5's take). The latest version always uses the files as they are; versions saved before
  // this have no record and do too.
  const mediaDir = join(stateDir, "media");
  const mediaPinFile = (id, v) => join(mediaDir, id, `v${v}.json`);
  const sceneMediaPaths = (id) => [`assets/cam/${id}.mp4`, ...narrationExts.map((ext) => `assets/narration/${id}.${ext}`), `assets/narration/${id}.words.json`];
  const fileHash = (file) => new Promise((resolve, reject) => {
    const h = createHash("sha1");
    createReadStream(file).on("error", reject).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex")));
  });
  async function pinMedia(id, v) {
    try {
      const s = storyboard().scenes.find((x) => x.id === id);
      const files = {};
      for (const p of sceneMediaPaths(id)) {
        const src = join(dir, p);
        if (!existsSync(src)) continue;
        const blob = join(mediaDir, "blobs", (await fileHash(src)) + extname(p));
        if (!existsSync(blob)) {
          mkdirSync(dirname(blob), { recursive: true });
          const tmp = `${blob}.${randomUUID()}`;
          copyFileSync(src, tmp);
          renameSync(tmp, blob);
        }
        files[p] = relative(mediaDir, blob);
      }
      writeJson(mediaPinFile(id, v), { at: new Date().toISOString(), duration: s?.duration ?? null, narrationLead: s?.narrationLead ?? 0.35, files });
    } catch (e) {
      emit("toast", { text: `${id} v${v}: its camera clip and voice were not kept with the version (${e.message.slice(0, 160)}). An older version shows the current ones.` });
    }
  }
  // The pinned media of an older version, as buildScene takes it, or null.
  async function pinnedMedia(id, v) {
    const pin = readJson(mediaPinFile(id, v), null);
    if (!pin || (await history.versions(id)).at(-1)?.v === v) return null;
    const files = Object.fromEntries(sceneMediaPaths(id).map((p) => [p, pin.files[p] ? join(mediaDir, pin.files[p]) : null]));
    return { duration: pin.duration, narrationLead: pin.narrationLead, files };
  }

  // A pinned build gets its own name: the same version's build from while it was the latest
  // links the live files.
  async function sceneBuild(id, v) {
    const pinned = await pinnedMedia(id, v);
    const bn = `${id}-v${v}${pinned ? "-pinned" : ""}`;
    const out = join(dir, ".build", bn);
    if (!existsSync(join(out, "index.html"))) buildScene(dir, storyboard(), id, await history.fileAt(id, v), bn, pinned);
    return out;
  }

  const stillJobs = new Map(); // "id:v" -> promise, so two callers don't snapshot the same version twice
  function makeVersionStills(id, v) {
    const key = `${id}:${v}`;
    if (stillJobs.has(key)) return stillJobs.get(key);
    const job = (async () => {
      const sc = storyboard().scenes.find((s) => s.id === id);
      const out = stillsDir(id, v);
      if (!sc || (existsSync(out) && readdirSync(out).some((f) => f.endsWith(".png")))) return;
      emit("stills", { id, v, state: "running" });
      try {
        await snapshot(await sceneBuild(id, v), versionTimes(sc.duration), out, size());
      } catch (e) {
        emit("toast", { text: `Stills for ${id} v${v} failed: ${e.message.slice(0, 200)}` });
      }
      emit("stills", { id, v, state: "done" });
    })().finally(() => stillJobs.delete(key));
    stillJobs.set(key, job);
    return job;
  }

  // Installed fonts the version's text is drawn in (see fontProbe in lib/render.mjs), from
  // its stills; null when they predate the check. fontsFor() runs the check when needed.
  const fontsOf = (id, v) => readJson(join(stillsDir(id, v), "fonts.json"), null)?.system ?? null;
  async function fontsFor(id, v) {
    const known = fontsOf(id, v);
    if (known) return known;
    const sc = storyboard().scenes.find((s) => s.id === id);
    const system = await systemFonts(await sceneBuild(id, v), versionTimes(sc.duration), size());
    mkdirSync(stillsDir(id, v), { recursive: true });
    writeFileSync(join(stillsDir(id, v), "fonts.json"), JSON.stringify({ system }, null, 1));
    return system;
  }

  // The layout check of a version's stills (lib/probe.mjs): issues, each with the times it was
  // seen; null when the stills predate the check.
  const layoutOf = (id, v) => readJson(join(stillsDir(id, v), "layout.json"), null)?.issues ?? null;

  function listStills(id, v) {
    const d = stillsDir(id, v);
    if (!stillsListed.has(d)) stillsListed.set(d, existsSync(d) ? readdirSync(d) : []);
    return stillsListed.get(d)
      .map((f) => ({ f, m: f.match(/^frame-\d+-at-([\d.]+)s\.png$/) }))
      .filter((x) => x.m)
      .map((x) => ({ t: Number(x.m[1]), file: join(d, x.f), url: rel(join(d, x.f)) }))
      .sort((a, b) => a.t - b.t);
  }

  const commentStillPath = (id, cid) => join(stateDir, "comments", id, `${cid}.png`);
  async function makeCommentStill(id, c) {
    const out = commentStillPath(id, c.id);
    if (existsSync(out)) return out;
    const tmp = join(stateDir, "comments", id, `${c.id}-raw`);
    const [shot] = await snapshot(await sceneBuild(id, c.version), [c.t], tmp, size(), { region: c.region, check: false });
    await annotate(shot.file, c.region, out, storyboard());
    if (shot.elements) writeFileSync(commentElementsPath(id, c.id), JSON.stringify(shot.elements, null, 1));
    return out;
  }
  // The elements under a comment's box at its time, most inside the box first (lib/probe.mjs).
  const commentElementsPath = (id, cid) => join(stateDir, "comments", id, `${cid}.elements.json`);

  // ---------- hand edits ----------
  // Files changed on disk outside the app (an editor, a terminal agent) become a version
  // before the next build, so nothing is lost or misattributed.
  async function commitManualEdits(only) {
    await finishRangeHistory();
    for (const s of storyboard().scenes) {
      if (only && s.id !== only) continue;
      const v = await history.commitScene(s.id, "manual edit", reviewer);
      if (v) {
        const st = sceneState(s.id);
        st.versions[v] = { agent: "manual", at: new Date().toISOString() };
        saveSceneState(s.id, st);
        logChat(s.id, { role: "system", text: `Edit on disk saved as v${v}.` });
        makeVersionStills(s.id, v).then(() => emit("project"));
      }
    }
  }

  // ---------- whole video and render jobs ----------
  // Every scene's latest version: that is what the whole video and the render use.
  async function wholeHtml() {
    await finishRangeHistory();
    const sb = storyboard();
    const map = {};
    const picked = {};
    for (const s of sb.scenes) {
      const vs = await history.versions(s.id);
      const v = vs.at(-1).v;
      picked[s.id] = v;
      map[s.id] = await history.fileAt(s.id, v);
    }
    return { map, picked };
  }

  const jobs = new Map(); // render jobs for this process; finished renders also land in .state/project.json
  let running = null;
  const jobView = (j) => j && { job: j.id, state: j.state, pct: j.pct, picked: j.picked, clips: j.clips, worker: j.worker ?? null, startedAt: j.startedAt, ms: j.ms, file: j.file ? j.file.split("/").pop() : null, path: j.file, url: j.state === "done" ? `/renders/${base}/${j.file.split("/").pop()}` : null, error: j.error };

  // A scene's clip is cached under .build/clips/<id>-v<version>-<key>.mp4. The key hashes
  // what else changes its pixels (theme, size, background, fps, length and where its frames
  // fall on the video's frame grid, the clock, and the assets the scene or the theme refers
  // to), so an unchanged scene is never rendered twice, a theme change re-renders every scene,
  // and a replaced asset re-renders the scenes that use it (not all 17, as hashing the whole
  // assets/ folder did).
  const CLOCK_ID = createHash("sha1").update(readFileSync(new URL("./clock.js", import.meta.url))).update(readFileSync(new URL("./timeshim.js", import.meta.url))).update(readFileSync(new URL("./anchor-core.js", import.meta.url))).update(readFileSync(new URL("./anchors.js", import.meta.url))).digest("hex");
  const ASSET_REF = /\bassets\/[^\s"'()<>?#]+/g;
  const referencedAssets = (...texts) => [...new Set(texts.flatMap((t) => (t ?? "").match(ASSET_REF) ?? []))].sort();
  function assetsId(refs) {
    const out = refs.map((p) => {
      const f = join(dir, p);
      if (!existsSync(f) || !statSync(f).isFile()) return [p, null];
      const st = statSync(f);
      return [p, st.size, Math.floor(st.mtimeMs)];
    });
    return createHash("sha1").update(JSON.stringify(out)).digest("hex");
  }
  function clipFile(s, v, html, sb, fps) {
    const words = readIf(narrationWordsFile(s.id));
    const wordsId = words == null ? null : createHash("sha1").update(words).digest("hex");
    const assets = assetsId(referencedAssets(html, sb.themeCss, sb.brandCss));
    // The brand joins the key only when there is one, so videos without a brand keep their clips.
    const parts = [html, sb.themeCss, sb.width, sb.height, sb.background, fps, frameSpan(s.start, s.duration, fps), s.duration, CLOCK_ID, assets, wordsId, s.narrationLead ?? 0.35, RENDER_ID];
    if (sb.brandCss != null) parts.push(sb.brandCss);
    const key = createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 8);
    return join(dir, ".build", "clips", `${s.id}-v${v}-${key}.mp4`);
  }
  const clipKey = (...a) => clipFile(...a).split("/").pop();

  async function render() {
    await finishRangeHistory();
    if (running) throw new Error(`A render is already running (job ${running.id})`);
    if (pruning) throw new Error("Old versions are being pruned; render when that is done");
    const { map, picked } = await wholeHtml();
    const sb = storyboard();
    if (!sb.scenes.length) throw new Error("the video has no scenes");
    const fps = sb.fps ?? FPS;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    const file = join(rendersDir, `whole-${stamp}.mp4`);
    const job = { id: randomUUID().slice(0, 8), state: "running", pct: 0, picked, file, startedAt: new Date().toISOString(), ms: null, error: null, clips: null };
    if (running) throw new Error(`A render is already running (job ${running.id})`);
    if (pruning) throw new Error("Old versions are being pruned; render when that is done");
    jobs.set(job.id, job);
    running = job;
    const started = Date.now();
    emit("render", { state: "start", job: job.id, picked });
    const progress = (pct) => {
      pct = Math.floor(pct);
      if (pct === job.pct) return;
      job.pct = pct;
      emit("render", { state: "progress", job: job.id, pct });
    };
    // Frames are 90% of the bar, the join with crossfades and soundtrack the last 10%.
    const plan = sb.scenes.map((s, i) => ({ s, v: picked[s.id], frames: frameCount(s.duration, fps, s.start), fade: fadeIn(s, i), file: clipFile(s, picked[s.id], map[s.id], sb, fps) }));
    const todo = plan.filter((p) => !existsSync(p.file));
    const total = todo.reduce((a, p) => a + p.frames, 0);
    job.clips = { scenes: plan.length, rendered: todo.length, cached: plan.length - todo.length, remote: 0 };
    // Exact-end pictures belong to this job, including when all scene clips are cached.
    // A private build uses the selected HTML and captured storyboard/theme, and stays alive
    // through concurrent preview invalidation. Never reuse a still from another render.
    const holdDir = join(dir, ".build", `render-${job.id}`);
    const holds = plan.filter((p, i) => {
      if (!(plan[i + 1]?.fade > 0)) return false;
      const last = Math.max(0, frameSpan(p.s.start, p.s.duration, fps).phase + (p.frames - 1) / fps);
      return sceneMotion(map[p.s.id]).length > 0 || !!sceneSubtitles(map[p.s.id])?.cues.length || sceneTexts(map[p.s.id]).some((text) => text.start <= last && text.end > last);
    });
    if (holds.length) busyBuilds.add(holdDir);
    let done = 0, liveFrames = 0, staticFrames = 0;
    for (const p of todo) busyBuilds.add(join(dir, ".build", `${p.s.id}-v${p.v}`));
    // Frames done per clip, so a clip that fails on the worker and starts over here does
    // not count twice.
    const tick = (p, n) => {
      done += n - (p.done ?? 0);
      p.done = n;
      progress((done / total) * 90);
    };
    const opts = (p) => ({ duration: p.s.duration, start: p.s.start, fps, width: sb.width ?? 1920, height: sb.height ?? 1080 });
    const settle = (p) => { for (const f of readdirSync(dirname(p.file))) if (f.startsWith(`${p.s.id}-v${p.v}-`) && join(dirname(p.file), f) !== p.file) rmSync(join(dirname(p.file), f), { force: true }); };
    // A held scene's clip and exact-end picture use the same private page, even if the
    // current theme/storyboard changes while this job is running. Other scenes keep the
    // existing build path. The private parent is protected from preview invalidation.
    const renderBuild = (p) => p.holdFrame ? Promise.resolve(join(holdDir, p.s.id)) : sceneBuild(p.s.id, p.v);
    let failed = null;
    const attempt = (p) => here(p).catch((e) => void (failed ??= e));
    const here = async (p) => {
      let n = 0;
      tick(p, 0);
      const r = await renderClip(await renderBuild(p), p.file, { ...opts(p), onFrame: () => tick(p, ++n), rebuild: () => renderBuild(p) });
      liveFrames += r.live;
      staticFrames += r.static;
      settle(p);
    };
    (async () => {
      for (const p of holds) {
        const build = buildScene(dir, sb, p.s.id, map[p.s.id], join(holdDir, p.s.id));
        const [frame] = await snapshot(build, [p.s.duration], join(holdDir, p.s.id, "end"), { width: sb.width ?? 1920, height: sb.height ?? 1080 }, { check: false });
        p.holdFrame = frame.file;
      }
      // One queue, longest clip first. Scenes with text in installed fonts never leave this
      // machine; with a worker awake, it takes all the others.
      const queue = [...todo].sort((a, b) => b.frames - a.frames);
      const worker = queue.length ? await findWorker() : null;
      const runners = [];
      if (worker) {
        job.worker = { url: worker.url, platform: worker.platform, parallel: worker.parallel };
        // Text in an installed font would come out in another font over there: those scenes
        // render here. A scene whose check fails counts as one.
        await Promise.all(queue.map(async (p) => (p.here = (await fontsFor(p.s.id, p.v).catch(() => [{ family: "?" }])).length > 0)));
        if (queue.some((p) => p.here)) job.worker.systemFonts = queue.filter((p) => p.here).map((p) => p.s.id);
        const key = mirrorKey(dir);
        const html = async (p) => readFileSync(join(await renderBuild(p), "index.html"), "utf8");
        const synced = Promise.all(queue.map(html)).then((htmls) => syncFiles(worker, key, dir, filesFor(dir, htmls))).then((r) => (job.worker.synced = r));
        const remote = async () => {
          try {
            await synced;
          } catch (e) {
            worker.dead ??= String(e.message ?? e);
            return;
          }
          for (let i; !failed && !worker.dead && (i = queue.findIndex((p) => !p.here)) >= 0; ) {
            const p = queue.splice(i, 1)[0];
            try {
              const r = await remoteClip(worker, key, await html(p), p.file, opts(p), (n) => tick(p, n));
              liveFrames += r.live ?? r.frames;
              staticFrames += r.static ?? 0;
              job.clips.remote++;
              settle(p);
            } catch (e) {
              // Back to the queue for the local runners, which keep to CLIPS_AT_ONCE and stop
              // after a failure; rendering it here would add a clip beside them.
              worker.dead ??= String(e.message ?? e);
              p.here = true;
              queue.push(p);
            }
          }
        };
        for (let i = 0; i < Math.max(2, Math.ceil((worker.parallel ?? 8) / 4)); i++) runners.push(remote());
      }
      // With a worker awake, this machine renders only the scenes that may not leave it: the
      // worker is several times faster, and frames here compete with everything else on the
      // server (WebGL scenes timed out under load). What the worker leaves when it drops out
      // is rendered here afterwards.
      const take = (all) => {
        if (!worker || all) return queue.shift();
        const i = queue.findIndex((p) => p.here);
        return i >= 0 ? queue.splice(i, 1)[0] : undefined;
      };
      // CLIPS_AT_ONCE runners here (one on a server with one page). The first clip that fails
      // stops the others from taking another, and the job ends only when every runner has
      // stopped: a runner left going after the job had failed kept rendering into the next
      // render and doubled its memory.
      const local = async (all) => { for (let p; !failed && (p = take(all)); ) await attempt(p); };
      const locals = (all) => Array.from({ length: CLIPS_AT_ONCE }, () => local(all));
      runners.push(...locals());
      await Promise.all(runners);
      if (failed) throw failed;
      if (queue.length) await Promise.all(locals(true));
      if (failed) throw failed;
      if (worker?.dead) job.worker.error = worker.dead.slice(-300);
      const joinStart = Date.now();
      await joinClips(plan, file, { fps, width: sb.width ?? 1920, height: sb.height ?? 1080, soundtrack: sb.soundtrack ? join(dir, sb.soundtrack) : null, onProgress: (f) => progress(90 + f * 10) });
      job.joinMs = Date.now() - joinStart;
    })().then(
      () => finish(null),
      (e) => finish(e),
    );
    function finish(err) {
      running = null;
      busyBuilds.delete(holdDir);
      rmSync(holdDir, { recursive: true, force: true });
      for (const p of todo) busyBuilds.delete(join(dir, ".build", `${p.s.id}-v${p.v}`));
      const ok = !err && existsSync(file);
      job.ms = Date.now() - started;
      job.state = ok ? "done" : "failed";
      job.pct = ok ? 100 : job.pct;
      job.error = ok ? null : String(err?.message ?? err).slice(-600);
      const ps = projectState();
      if (ok) ps.renders.unshift({ file: file.split("/").pop(), picked, at: new Date().toISOString(), ms: job.ms });
      saveProjectState(ps);
      metric({ kind: "render", renderer: "own", ok, ms: job.ms, joinMs: job.joinMs, frames: plan.reduce((a, p) => a + p.frames, 0), renderedFrames: total, liveFrames, staticFrames, clips: job.clips, worker: job.worker ?? null, picked, ...(ok ? {} : { error: job.error }) });
      if (!ok) writeFileSync(join(rendersDir, "last-render-error.log"), String(err?.stack ?? err));
      tidyRenders(ok);
      emit("render", { state: job.state, job: job.id, file: ok ? jobView(job).url : null, error: job.error });
      emit("project");
    }
    return jobView(job);
  }

  const getRender = (id) => {
    if (id) {
      if (!jobs.has(id)) throw new Error(`No render job ${id} in this server process`);
      return jobView(jobs.get(id));
    }
    const last = [...jobs.values()].at(-1);
    return { latest: jobView(last) ?? null, renders: projectState().renders.map((r) => ({ ...r, url: `/renders/${base}/${r.file}`, path: join(rendersDir, r.file) })) };
  };

  // Delete finished renders: the named files, or with keep: n every render but the newest n.
  // The mp4 of a running job is never in the list, so it cannot be named. Files go, nothing is
  // versioned.
  // Two renders in the same minute share a file name, so the list can name one file twice:
  // keep never deletes a file a kept entry names, it only drops the stale entry.
  function deleteRenders({ files, keep, model } = {}) {
    const ps = projectState();
    const n = Math.max(0, Number(keep));
    const kept = keep != null ? new Set(ps.renders.slice(0, n).map((r) => r.file)) : new Set();
    const wanted = keep != null ? [...new Set(ps.renders.slice(n).map((r) => r.file))].filter((f) => !kept.has(f)) : (files ?? []).map((f) => String(f).split("/").pop());
    if (keep != null && ps.renders.length > n && !wanted.length) (ps.renders = ps.renders.slice(0, n)), saveProjectState(ps);
    if (!wanted.length) return { deleted: [], freedBytes: 0 };
    const missing = wanted.filter((f) => !ps.renders.some((r) => r.file === f));
    if (missing.length) throw new Error(`no render ${missing.join(", ")}`);
    let freedBytes = 0;
    for (const f of wanted) {
      const file = join(rendersDir, f);
      if (existsSync(file)) (freedBytes += statSync(file).size), rmSync(file, { force: true });
    }
    ps.renders = keep != null ? ps.renders.slice(0, n) : ps.renders.filter((r) => !wanted.includes(r.file));
    saveProjectState(ps);
    metric({ kind: "render-deleted", files: wanted, bytes: freedBytes });
    logChat("_project", { role: "system", text: `${model ?? "Renders menu"} deleted ${wanted.length === 1 ? wanted[0] : `${wanted.length} renders`} (${(freedBytes / 1e6).toFixed(0)} MB).` });
    emit("project");
    return { deleted: wanted, freedBytes };
  }

  // After a render: the *.part.mp4 an aborted render left in renders/ go, and after a
  // successful one every render but the newest keepRenders. Only called with no render running.
  const partFiles = () => readdirSync(rendersDir).filter((f) => f.endsWith(".part.mp4")).map((f) => join(rendersDir, f));
  function tidyRenders(ok) {
    try {
      let parts = 0;
      for (const f of partFiles()) (parts += statSync(f).size), rmSync(f, { force: true });
      if (parts) logChat("_project", { role: "system", text: `Render cleanup deleted unfinished render files (${(parts / 1e6).toFixed(0)} MB).` });
      if (ok && keepRenders > 0 && projectState().renders.length > keepRenders) deleteRenders({ keep: keepRenders, model: "Render cleanup" });
    } catch (e) {
      emit("toast", { text: `Old renders were not cleaned up: ${e.message.slice(0, 200)}` });
    }
  }

  // Free disk by dropping what only older versions use. renders: every render but the newest
  // keepRenders (at least one) and unfinished render files;
  // takes: every take no scene uses (raw recordings, gone for good); stills: the stills of
  // every version but each scene's newest keepVersions (default 1, the latest); media: the camera
  // clip and voice pinned to every version but those, then each blob no remaining pin names (an
  // older version then plays the current files); cache: all of .build (the next render renders
  // every scene again).
  // Comment stills, .history, scenes/ and the chosen takes are never touched. dryRun reports
  // the bytes and deletes nothing. Refused while a render runs: it reads .build and the media.
  let pruning = null;
  const PRUNE_BUCKETS = ["renders", "takes", "stills", "media", "cache"];
  const keptRenders = Math.max(1, keepRenders);
  const BLOB_GRACE_MS = 10 * 60 * 1000; // a blob this new may belong to a pin being written
  const sizeOf = (p) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    return !st || st.isSymbolicLink() ? 0 : st.isDirectory() ? walkFiles(p, "", { skip: [] }).reduce((a, f) => a + f.size, 0) : st.size;
  };
  const versionDirs = (d, re) => (existsSync(d) ? readdirSync(d).map((f) => [Number(f.match(re)?.[1]), f]).filter(([v]) => v > 0) : []);
  const pruneVideo = (b = {}) => {
    if (running) return Promise.reject(new Error(`A render is running (job ${running.id}); prune after it finishes`));
    if (pruning) return Promise.reject(new Error("A prune is already running for this video"));
    // Every scene's write lock and take lock, in a fixed order (as fit_scenes_to_narration
    // does), so no version, pin or take changes under it.
    const ids = [...new Set([...storyboard().scenes.map((s) => s.id), ...["stills", "media"].flatMap((k) => (existsSync(join(stateDir, k)) ? readdirSync(join(stateDir, k)) : []))])].filter((x) => x !== "blobs").sort();
    const keys = ids.flatMap((id) => [id, `takes:${id}`]);
    const acquire = (i) => (i === keys.length ? pruneVideoNow(b) : locked(keys[i], () => acquire(i + 1)));
    pruning = acquire(0).finally(() => (pruning = null));
    return pruning;
  };
  async function pruneVideoNow({ renders = true, takes = true, stills = true, media = true, cache = false, keepVersions = 1, dryRun = false, model } = {}) {
    if (running) throw new Error(`A render is running (job ${running.id}); prune after it finishes`);
    const keptVersions = Math.max(1, Math.floor(Number(keepVersions)) || 1);
    const byBucket = Object.fromEntries(PRUNE_BUCKETS.map((k) => [k, 0]));
    const gone = (bucket, p) => {
      byBucket[bucket] += sizeOf(p);
      if (!dryRun) rmSync(p, { recursive: true, force: true });
    };
    // The version numbers a scene keeps: its newest keptVersions in .history (on disk when
    // .history has none), and every version above them.
    const lowest = new Map();
    const keptFrom = async (id, onDisk) => {
      if (!lowest.has(id)) {
        const vs = (await history.versions(id)).map((x) => x.v);
        const all = [...new Set(vs.length ? vs : onDisk)].sort((a, b) => b - a);
        lowest.set(id, all.length ? all[Math.min(keptVersions, all.length) - 1] : 0);
      }
      return lowest.get(id);
    };

    if (renders) {
      // Unfinished files from an aborted render, then every render but the newest the
      // server keeps (at least one).
      for (const f of partFiles()) gone("renders", f);
      const all = projectState().renders, kept = new Set(all.slice(0, keptRenders).map((r) => r.file));
      const old = [...new Set(all.slice(keptRenders).map((r) => r.file))].filter((f) => !kept.has(f));
      if (dryRun) byBucket.renders += old.reduce((a, f) => a + sizeOf(join(rendersDir, f)), 0);
      else if (all.length > keptRenders) byBucket.renders += deleteRenders({ keep: keptRenders, model }).freedBytes;
    }
    if (takes) {
      for (const s of storyboard().scenes) {
        const unused = takesOf(s.id).takes.filter((t) => !t.chosen);
        if (!unused.length) continue;
        // The take locks are held already, so the delete runs directly.
        if (dryRun) byBucket.takes += unused.reduce((a, t) => a + sizeOf(join(dir, t.file)), 0);
        else byBucket.takes += deleteTakesNow(s.id, { unused: true, model }).freedBytes;
      }
    }
    if (stills) {
      const root = join(stateDir, "stills");
      for (const id of existsSync(root) ? readdirSync(root) : []) {
        const vs = versionDirs(join(root, id), /^v(\d+)$/);
        const keep = await keptFrom(id, vs.map(([v]) => v));
        for (const [v, f] of vs) if (v < keep && !stillJobs.has(`${id}:${v}`)) gone("stills", join(root, id, f));
      }
    }
    if (media) {
      const referenced = new Set();
      for (const id of existsSync(mediaDir) ? readdirSync(mediaDir) : []) {
        if (id === "blobs") continue;
        const pins = versionDirs(join(mediaDir, id), /^v(\d+)\.json$/);
        const keep = await keptFrom(id, pins.map(([v]) => v));
        for (const [v, f] of pins) {
          if (v < keep) gone("media", join(mediaDir, id, f));
          else for (const b of Object.values(readJson(join(mediaDir, id, f), {}).files ?? {})) referenced.add(join(mediaDir, b));
        }
      }
      // In a dry run the old pins are still there, but they no longer count.
      const blobs = join(mediaDir, "blobs");
      for (const f of existsSync(blobs) ? readdirSync(blobs) : []) {
        const p = join(blobs, f);
        if (!referenced.has(p) && Date.now() - (lstatSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0) > BLOB_GRACE_MS) gone("media", p);
      }
    }
    if (cache) {
      const build = join(dir, ".build");
      for (const f of existsSync(build) ? readdirSync(build) : []) if (!busyBuilds.has(join(build, f))) gone("cache", join(build, f));
    }

    const freedBytes = PRUNE_BUCKETS.reduce((a, k) => a + byBucket[k], 0);
    if (!dryRun) {
      metric({ kind: "pruned", byBucket, bytes: freedBytes });
      logChat("_project", { role: "system", text: `${model ?? "Free disk"} pruned old versions (${(freedBytes / 1e6).toFixed(0)} MB: ${PRUNE_BUCKETS.filter((k) => byBucket[k]).map((k) => `${k} ${(byBucket[k] / 1e6).toFixed(0)} MB`).join(", ") || "nothing to delete"}).` });
      emit("project");
    }
    return { freedBytes, byBucket, dryRun: !!dryRun, keptRenders, keptVersions };
  }

  // ---------- views ----------
  async function view() {
    await finishRangeHistory();
    const sb = storyboard();
    const scenes = [];
    const versionsOf = await history.allVersions();
    for (const s of sb.scenes) {
      const st = sceneState(s.id);
      const vs = versionsOf.get(s.id) ?? [];
      // create_scene publishes its storyboard before its first HTML commit. A stills
      // event can refresh the page in between; expose the scene once it has a version.
      if (!vs.length) continue;
      const audio = await narrationAudio(s.id);
      const words = narrationWordsInfo(s.id);
      // Git restore briefly removes the working file. Inspect one coherent HTML
      // snapshot, falling back to the version just read, until restore publishes.
      const html = readIf(join(dir,"scenes",s.id,"scene.html")) ?? await history.fileAt(s.id,vs.at(-1).v);
      scenes.push({
        ...s,
        style: pinnedStyle(html),
        pattern: pinnedPattern(html),
        motions: sceneMotion(html),
        subtitles: subtitleInfoNow(s.id,html),
        texts: sceneTexts(html),
        audio: audio ? { seconds: audio.seconds, url: audio.url, stale: audio.stale, takenAt: audio.takenAt } : null,
        words,
        recordAgain: recordAgain(s),
        comments: st.comments.map((c) => ({ ...c, still: existsSync(commentStillPath(s.id, c.id)) ? rel(commentStillPath(s.id, c.id)) : null })),
        versions: vs.map((x) => ({ ...x, ...(st.versions[x.v] ?? { agent: x.v === 1 ? "import" : "?" }), stills: listStills(s.id, x.v).map(({ t, url }) => ({ t, url })) })),
      });
    }
    const ps = projectState();
    return {
      project, video, name, title: sb.title, duration: sb.duration, fps: sb.fps ?? FPS, soundtrack: sb.soundtrack, music: sb.music ?? null, musicLibrary: sb.musicLibrary ?? null, scenes,
      // changes whenever storyboard.json or theme.css does; the page keys its preview on it
      stamp: createHash("sha1").update(JSON.stringify([sb, sb.soundtrack && existsSync(join(dir,sb.soundtrack)) ? statSync(join(dir,sb.soundtrack)).mtimeMs : null])).digest("hex").slice(0, 8),
      renders: ps.renders.map((r) => ({ ...r, url: `/renders/${base}/${r.file}` })),
      rendering: !!running,
    };
  }

  const rules = () => ({ subtitleContract:"get_scene_subtitles inspects the separate cue snapshot, provenance, stale reasons and contextHash. generate_scene_subtitles returns an unsaved draft from timed words plus narrationLead once. set_scene_subtitles saves plain cue overrides and exact style in scene HTML; ordinary writes preserve it. Scene history restores captions with content. Source changes mark snapshots stale; corrections and scene-local times stay fixed until explicit regenerate. Shortening past caption ends is rejected. Bottom captions may overlap lower thirds; inspect both.", format: storyboard().format ?? null, formatContract: "The video's format (set_video format) is a saved copy of a Library format: canvas, length, hook window, captions and rules for the platform. Follow its rules unless project instructions say otherwise.", cards: cards().items, cardContract: "Attached Library cards are techniques and workflows to follow in this video, each a saved copy with what it is, when to use it, a prompt and its sources. Project instructions and user rules take priority over them. " + CARD_HISTORY, motionContract: "get_scene_motion inspects supported targets, timing, exact pinned choices and contextHash. apply_motion/remove_motion save ordinary scene versions; write_scene_html retains these choices or rejects incompatible targets. Transform is preserved; effects add filter opacity and individual translate/scale without wrappers. Authored visibility and timed-text boundaries still apply. Missing/out-of-range word cues keep the authored fallback and surface warnings. apply_transition edits transitionIn in storyboard project history; undo_transition reverts only that scene boundary (up to 10 changes); reset_transition restores the default 0.6 s dissolve. Scene restore does not restore transitions. The first scene has no incoming boundary.", motions: storyboard().scenes.map(s=>({scene:s.id,items:sceneMotion(readIf(join(dir,"scenes",s.id,"scene.html")) ?? "")})), patterns: storyboard().scenes.map(s => ({ scene:s.id, pattern:pinnedPattern(readIf(join(dir,"scenes",s.id,"scene.html")) ?? "") })).filter(s => s.pattern), patternContract: "Pattern cards (list_cards kind pattern, get_card) provide versioned starting points; instantiate_pattern creates a NEW scene from plain-text inputs. Pinned provenance includes exact guidance, defaults, inputs and creation parameters. It records the starting point, not the current content after edits. get_scene_html returns editable HTML; write_scene_html retains provenance, styles and timed text. Use normal scene history for restoration. Adapt content to narration and use word anchors when words are timed. Project instructions take priority.", agents: readIf(join(dir, "AGENTS.md")), design: readIf(join(dir, "frame.md")), theme: readIf(join(dir, "theme.css")), ...brandRules(), sceneContract: SCENE_CONTRACT, styles: storyboard().scenes.map((s) => ({ scene: s.id, style: pinnedStyle(readIf(join(dir, "scenes", s.id, "scene.html")) ?? "") })), textContract: "Text on screen is pinned inside scene HTML. list_scenes and get_scene_html return texts; set_scene_text replaces up to four plain-text items with position, style and scene-local [start,end) seconds. Ordinary write_scene_html retains them; use set_scene_text to edit/remove. Scene history restores text with content. Shortening past a text end is rejected; edit text timing first.", styleContract: "Styles are pinned in each scene HTML with their exact version, contentHash, CSS and guidance. Preserve them when editing; write_scene_html retains the current pin automatically. Use apply_style/remove_style to change the selection. Video scope changes all current scenes; new scenes are authored independently. Project instructions take priority over style guidance." });
  // The project's brand kit for the chat: its rules, its css and the files it has.
  function brandRules() {
    const b = brandDir ? readBrand(brandDir) : null;
    if (!b) return { brand: null };
    const image = (p) => { const f = b.files.find((x) => x.path === p); return { asset: `assets/brand/${p}`, ...(f.width ? { width: f.width, height: f.height } : {}) }; };
    return {
      brand: { markdown: b.markdown, css: b.css, files: b.files.filter((f) => f.kind !== "kit").map((f) => `assets/brand/${f.path}`), colours: b.colours, fonts: b.fonts.map((f) => f.family).filter((x, i, a) => a.indexOf(x) === i), logos: b.logos.map(image), images: b.images.map(image) },
      brandContract: "The project's brand kit (get_brand, set_brand) holds for every video in the project: follow brand.md, use its colours as var(--brand-*) and its fonts by family name instead of new values, and its logos and images where brand.md says (keep a logo's aspect: width and height are its own). brand.css is loaded in every scene before the video's theme.css, so a video's theme.css and frame.md only add what is particular to that video. Brand files are assets/brand/<file> in a scene or theme. Project instructions take priority.",
    };
  }
  const files = () => ({ storyboard: readIf(join(dir, "storyboard.json")), theme: readIf(join(dir, "theme.css")), design: readIf(join(dir, "frame.md")) });

  // The data-at anchors in a scene's html that do not land on a heard word: not found (the
  // CSS time is used), heard only as a near spelling, or an alternative used. Without
  // narration words every anchor is a fallback. The same matching as the page (anchor-core.js).
  function anchorWarnings(s) {
    const html = readIf(join(dir, "scenes", s.id, "scene.html")) ?? "";
    const specs = [...html.matchAll(/\bdata-at="([^"]+)"/g)].flatMap((m) => m[1].trim().split(/\s+/));
    const managed=motionTiming(s,sceneMotion(html)).flatMap(m=>m.warnings.map(warning=>({id:m.id,t:m.t,warning})));
    if (!specs.length) return managed;
    const words = readJson(narrationWordsFile(s.id), null);
    if (!words) return [{ spec: specs.join(" "), warning: "no narration words for this scene: every anchor keeps its CSS time" },...managed];
    return [...managed,...specs.flatMap((spec) => {
      const r = anchorCore.at(words, s.narrationLead ?? 0.35, spec, null);
      return r.warnings.length ? [{ spec, t: r.t, resolved: r.resolved, warning: r.warnings.join("; ") }] : [];
    })];
  }

  async function listScenes() {
    const cues = cuesOf(storyboard().scenes);
    const sceneCues = (id) => cues.filter((c) => c.scene === id).map(({ scene, file, own, ...c }) => c);
    const missingAssets = (id) => [...new Set(readFileSync(join(dir, "scenes", id, "scene.html"), "utf8").match(/\bassets\/clips\/[^\s"'()<>?#]+/g) ?? [])].filter((path) => !existsSync(join(dir, path)));
    return (await view()).scenes.map((s) => ({ id: s.id, title: s.title, start: s.start, duration: s.duration, pattern: s.pattern, style: s.style, texts: s.texts, subtitles:s.subtitles, motions:s.motions, motionWarnings:motionTiming(s,s.motions).flatMap(m=>m.warnings.map(warning=>({id:m.id,t:m.t,warning}))), transitionIn:s.transitionIn, narration: s.narration, ...(s.narrationWritten != null ? { narrationWritten: s.narrationWritten } : {}), audio: s.audio, recordAgain: s.recordAgain, words: s.words, picture: s.picture, latest: s.versions.at(-1)?.v, pendingComments: s.comments.filter((c) => c.status === "pending").map(({ id, version, t, region, text, by }) => ({ id, version, t, region, text, by })), missingAssets: missingAssets(s.id), anchorWarnings: anchorWarnings(s), sfx: sceneCues(s.id), sfxWarnings: sceneCues(s.id).filter((c) => c.warning).map(({ cue, t, warning }) => ({ cue, t, warning })), systemFonts: s.versions.length ? fontsOf(s.id, s.versions.at(-1).v) : null, layoutWarnings: s.versions.length ? layoutOf(s.id, s.versions.at(-1).v) : null }));
  }

  // Pending comments with their annotated still. Missing stills are made on the spot.
  async function pending() {
    const out = [];
    for (const s of storyboard().scenes) {
      for (const c of sceneState(s.id).comments.filter((c) => c.status === "pending")) {
        let file = null;
        try {
          file = await makeCommentStill(s.id, c);
        } catch {}
        const elements = c.region ? readJson(commentElementsPath(s.id, c.id), null) : null;
        out.push({ scene: s.id, id: c.id, version: c.version, t: c.t, region: c.region, text: c.text, by: c.by, ...(elements ? { elements } : {}), still: file ? rel(file) : null, file });
      }
    }
    return out;
  }

  // ---------- mutations ----------
  async function setMeta(b) {
    await finishRangeHistory();
    const sb = storyboard();
    for (const k of ["title", "language", "width", "height", "background", "accent", "soundtrack", "music"]) if (b[k] !== undefined) sb[k] = b[k];
    // musicDb: how far under the voice the bed sits, in dB (default 15.5). Kristian found 15.5
    // too loud under his own voice on 2026-10-22; the level is a per-video choice from then on.
    if (b.musicDb !== undefined) {
      if (b.musicDb === null) delete sb.musicDb;
      else if (!(Number(b.musicDb) >= 0 && Number(b.musicDb) <= 60)) throw new Error("musicDb: dB under the voice, 0 to 60 (default 15.5), or null for the default");
      else sb.musicDb = Number(b.musicDb);
    }
    // musicLibrary: the library item storyboard.music was copied from (use_library_music). A
    // plain path from set_video is not from the library, so the record goes with it.
    // format: a saved copy of a Library format, so a library change never changes the rules a
    // video was made under. null takes it off.
    if (b.format !== undefined) {
      if (b.format === null) delete sb.format;
      else { const f = getFormat(b.format); sb.format = { ...f }; }
    }
    if (b.musicLibrary !== undefined) sb.musicLibrary = b.musicLibrary;
    else if (b.music !== undefined) delete sb.musicLibrary;
    if (!sb.music) delete sb.musicLibrary;
    saveStoryboard(sb);
    const version = await commitProjectFiles(b.note ?? "project settings", b.model ?? "chat");
    const camClips = b.width !== undefined || b.height !== undefined ? await recutCams() : [];
    const canvas = sb.format && b.format && (sb.format.width !== (sb.width ?? 1920) || sb.format.height !== (sb.height ?? 1080)) ? { formatCanvas: `${sb.format.title} is ${sb.format.width}x${sb.format.height}; this video is ${sb.width ?? 1920}x${sb.height ?? 1080}. set_video width and height to match it if the scenes allow.` } : {};
    return { version, ...(camClips.length ? { camClips } : {}), ...canvas };
  }

  async function createScene(b) {
    await finishRangeHistory();
    const sb = storyboard();
    const id = b.id ?? `s${String(sb.scenes.length + 1).padStart(2, "0")}-${slug(b.title ?? "scene")}`;
    if (!/^[a-z][\w-]*$/.test(id)) throw new Error("scene id must start with a letter (a-z) and use a-z, 0-9, - or _");
    if (sb.scenes.some((s) => s.id === id) || existsSync(join(dir, "scenes", id))) throw new Error(`${id} already exists`);
    const scene = { id, title: b.title ?? id, start: 0, duration: Number(b.duration) || 4, transitionIn: b.transitionIn ?? null, narration: b.narration ?? "", picture: b.picture ?? "" };
    const at = b.after ? sb.scenes.findIndex((s) => s.id === b.after) + 1 : sb.scenes.length;
    sb.scenes.splice(at || sb.scenes.length, 0, scene);
    saveStoryboard(sb);
    mkdirSync(join(dir, "scenes", id), { recursive: true });
    writeFileSync(join(dir, "scenes", id, "scene.html"), b.html ?? starterScene(id, storyboard(), scene.title));
    const v = await history.commitScene(id, `created by ${b.model ?? "chat"}`, b.model ?? "chat");
    const st = sceneState(id);
    st.versions[v] = { agent: b.model ?? "chat", via: b.via, note: "created", at: new Date().toISOString() };
    saveSceneState(id, st);
    await commitProjectFiles(`add scene ${id}`, b.model ?? "chat");
    makeVersionStills(id, v).then(() => emit("project"));
    return { id, version: v, soundtrackWarning: sb.soundtrack ? "Scene starts moved; the soundtrack was not re-cut." : null };
  }

  // Creation never targets an existing scene. Validate everything before mutating the video.
  const instantiatePattern = (b, via) => locked('pattern-create', async () => {
    const p = inspectPattern(b.pattern);
    if ((b.version && b.version !== p.version) || (b.contentHash && b.contentHash !== p.contentHash)) throw new Error('This pattern changed in the catalog. Inspect it again before creating.');
    const inputs = validatePattern(p, b.inputs);
    const duration = b.duration ?? 8;
    const title = b.title ?? inputs.heading;
    if (typeof title !== 'string' || !title.trim() || title.length > 100) throw new Error('Scene name: 1–100 characters');
    if (b.narration !== undefined && (typeof b.narration !== 'string' || b.narration.length > 20000)) throw new Error('Narration: at most 20000 text characters');
    const id = b.id ?? `pattern-${p.id}-${randomUUID().slice(0,8)}`;
    const mediaKind = patternMedia(dir, inputs.media);
    if (mediaKind) {
      let probe;
      try { probe = JSON.parse(await exec('ffprobe', ['-v','error','-show_entries','stream=codec_type,codec_name','-of','json',join(dir,inputs.media)])); } catch { throw new Error('Project media could not be decoded'); }
      const codecs = mediaKind === 'image' ? ['png','mjpeg','webp'] : ['h264','vp8','vp9','av1'];
      if (!probe.streams?.some(s => s.codec_type === 'video' && codecs.includes(s.codec_name))) throw new Error('Project media needs a browser-compatible visual stream (H.264, VP8/9, AV1, PNG, JPEG or WebP)');
    }
    const sb = storyboard();
    const html = patternHtml(p, { id, width:sb.width??1920, height:sb.height??1080, duration, inputs, mediaKind });
    const r = await createScene({ id, title:title.trim(), duration, narration:b.narration??'', picture:`${p.title} starting point`, html, model:b.model, via });
    return { ...r, pattern:pinnedPattern(html), next:'Preview with get_stills or show_scene. Adapt the editable HTML to narration with write_scene_html; restore with restore_version.' };
  });

  const updateScene = (id, b) => locked(id, () => updateSceneNow(id, b));
  async function updateSceneNow(id, b) {
    const sb = storyboard();
    const s = sb.scenes.find((x) => x.id === id);
    if (!s) throw new Error(`${id} is not a scene`);
    if (b.transitionIn!==undefined) {
      if (sb.scenes[0].id===id) throw new Error('The first scene has no incoming boundary.');
      const t=b.transitionIn;
      if (t!==null && (typeof t!=='object' || Array.isArray(t) || ![undefined,'cut','dissolve'].includes(t.type) || (t.type!=='cut' && t.duration!==undefined && (!Number.isFinite(t.duration) || t.duration<.05 || t.duration>Math.min(5,Number(b.duration ?? s.duration)))))) throw new Error('transitionIn: null, {type:"cut"}, or {type:"dissolve",duration:0.05–5 seconds within scene}.');
      s.transitionUndo=[...(s.transitionUndo ?? []),{transitionIn:s.transitionIn ?? null,choice:s.transitionChoice ?? null}].slice(-10);
      s.transitionChoice=null;
    }
    for (const k of ["title", "duration", "narration", "picture", "transitionIn"]) if (b[k] !== undefined) s[k] = k === "duration" ? Number(b[k]) : b[k];
    validateSubtitles(sceneSubtitles(readFileSync(join(dir,"scenes",id,"scene.html"),"utf8")),s.duration);
    validateTexts(sceneTexts(readFileSync(join(dir, "scenes", id, "scene.html"), "utf8")), s.duration);
    validateMotion(sceneMotion(readFileSync(join(dir,"scenes",id,"scene.html"),"utf8")),s.duration);
    if (b.narrationWritten === null) delete s.narrationWritten;
    saveStoryboard(sb);
    const version = await commitProjectFiles(b.note ?? `edit ${id} details`, b.model ?? "chat");
    const camClips = b.duration !== undefined ? await recutCams([id]) : [];
    const synced = b.duration !== undefined ? await syncDataDuration([id], b.model ?? "chat") : [];
    // A recorded scene whose line changed keeps its take in the video until it is recorded again.
    const audio = b.narration !== undefined ? await narrationAudio(id) : null;
    const recordAgain = audio?.stale ? { recordAgain: `${id} changed since its take; the old take stays in the video until the scene is recorded again (or keep_take for a spelling fix).` } : {};
    return { version, sceneVersions: synced, ...(camClips.length ? { camClips } : {}), ...recordAgain };
  }

  // The storyboard owns a scene's duration; the html's data-duration is kept equal to it so a
  // file read on its own tells the truth (the assembled page drops the attribute anyway). A
  // changed attribute is a scene version like any edit. Callers hold the scene locks.
  // Returns [{ scene, version }].
  async function syncDataDuration(ids, agent) {
    const sb = storyboard();
    const out = [];
    for (const id of ids) {
      const s = sb.scenes.find((x) => x.id === id);
      const file = join(dir, "scenes", id, "scene.html");
      if (!s || !existsSync(file)) continue;
      const html = readFileSync(file, "utf8");
      const next = html.replace(/(<div[^>]*\bid="root"[^>]*\bdata-duration=")[^"]*(")/, `$1${s.duration}$2`);
      if (next === html) continue;
      const r = await writeSceneHtmlNow(id, { html: next, model: agent, note: `duration ${s.duration} s` }, "duration");
      out.push({ scene: id, version: r.version });
    }
    return out;
  }

  // internal.narrationHash: the hash of the text the take was read from (a camera take), instead
  // of the script as it is now; internal.take: its number. Not reachable from the tool's arguments.
  const setNarrationAudio = (id,b) => locked(`takes:${id}`,()=>setNarrationAudioNow(id,b));
  async function setNarrationAudioNow(id, b, internal = {}) {
    mustScene(id);
    if (!!b.path === !!b.base64) throw new Error("Pass exactly one of path or base64");
    if (b.path && !isAbsolute(b.path)) throw new Error("path must be an absolute path on the server");
    const inferred = b.path ? extname(b.path).slice(1) : "";
    const ext = String(b.ext || inferred).toLowerCase().replace(/^\./, "");
    if (!narrationExts.includes(ext)) throw new Error("ext must be mp3, wav or m4a");
    let data;
    if (b.path) {
      if (!existsSync(b.path) || !statSync(b.path).isFile()) throw new Error(`${b.path} is not a file`);
      data = readFileSync(b.path);
    } else {
      const encoded = String(b.base64 ?? "").replace(/\s/g, "");
      if (!encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error("base64 is not valid base64 file content");
      data = Buffer.from(encoded, "base64");
    }
    mkdirSync(narrationDir, { recursive: true });
    const target = join(narrationDir, `${id}.${ext}`);
    const tmp = join(narrationDir, `.${id}-${randomUUID()}.${ext}`);
    const previous = narrationFiles(id).filter((file) => existsSync(file));
    writeFileSync(tmp, data);
    try {
      await probeSeconds(tmp);
      for (const file of previous) rmSync(file, { force: true });
      renameSync(tmp, target);
      writeJson(takeFile(id), { narrationHash: internal.narrationHash ?? narrationHash(mustScene(id).narration), at: new Date().toISOString(), note: b.note ?? null, ...(internal.take ? { take: internal.take } : {}) });
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    // Audio is not a history version (binary, replaced often); the chat log records it.
    logChat("_project", { role: "system", text: `${b.model ?? "chat"} set narration audio for ${id}${b.note ? `: ${b.note}` : ""}.` });
    emit("project");
    return { scene: id, audio: await narrationAudio(id) };
  }

  const removeNarrationAudio = id => locked(`takes:${id}`,()=>removeNarrationAudioNow(id));
  async function removeNarrationAudioNow(id) {
    mustScene(id);
    const files = narrationFiles(id);
    const removed = files.filter((file) => existsSync(file));
    for (const file of removed) rmSync(file, { force: true });
    rmSync(takeFile(id), { force: true });
    if (removed.length) { logChat("_project", { role: "system", text: `Narration audio for ${id} removed.` }); emit("project"); }
    return { scene: id, audio: null, removed: removed.length > 0 };
  }

  // The audio is a recorded take (choose_take), not a voice service's rendering of the script.
  const fromTake = (tj) => tj?.take != null || /^take \d+$/.test(tj?.note ?? "");

  // adopt (the default when the audio is a recorded take): the scene's narration becomes what
  // the take says (lib/words.mjs), the line as written before is kept as narrationWritten (the
  // Script view shows the difference), and the audio and the chosen take are marked as read from
  // the new text, so the adoption does not make its own take stale.
  const setNarrationWords = (id, b) => locked(`takes:${id}`, () => setNarrationWordsNow(id, b));
  async function setNarrationWordsNow(id, b) {
    const scene = mustScene(id);
    // A transcript made outside the lock (transcribe_narration) is only for the audio it was made
    // from: a take chosen or cut meanwhile must not get its words, script or cuts.
    if (b.audioRevision !== undefined && narrationState(id).revision !== b.audioRevision)
      throw new Error("The narration audio changed while it was being transcribed (another take or a cut); transcribe this scene again.");
    const tj = readJson(takeFile(id), null);
    const adopt = b.adopt ?? fromTake(tj);
    const script = b.script === undefined ? (scene.narration ?? "") : b.script;
    // A recorded take: its restarts and fillers are found too (lib/words.mjs), with the take's
    // own levels for the pauses.
    const take = adopt && fromTake(tj) ? takesOf(id).takes.find((t) => t.chosen && t.n === tj.take) : null;
    const room = take ? await roomOf(id, take) : null;
    const r = convertNarrationWords({ words: b.words, scribe: b.scribe, whisper: b.whisper, azure: b.azure, script, adopt, edits: !!room, pause: room?.pause });
    let { words } = r;
    mkdirSync(narrationDir, { recursive: true });
    writeFileSync(narrationWordsFile(id), JSON.stringify(words, null, 2) + "\n");
    clearGeneratedBuilds();
    const edits = room ? await editTake(id, take, room, r, { cut: b.cut !== false, model: b.model }) : null;
    if (edits?.applied) words = readJson(narrationWordsFile(id), words);
    let adopted = null;
    if (adopt) {
      // Adopting again on the same audio compares with the line the take was read from, not with
      // the first adoption.
      const written = tj?.written ?? scene.narration ?? "";
      const sb = storyboard();
      const s = sb.scenes.find((x) => x.id === id);
      const changed = r.text !== (scene.narration ?? "");
      s.narration = r.text;
      if (r.text !== written) s.narrationWritten = written;
      else delete s.narrationWritten;
      saveStoryboard(sb);
      const version = await commitProjectFiles(`${id}: narration adopted from the take`, b.model ?? "chat");
      markCurrent(id, r.text, { written });
      adopted = { narration: r.text, written, changed, changes: r.changes, version };
    }
    if (edits?.flagged.length) await flagTake(id, edits.flagged);
    logChat("_project", { role: "system", text: `${b.model ?? "chat"} set narration words for ${id}${adopted?.changed ? `; the script now says what the take says (${r.changes.length} change${r.changes.length === 1 ? "" : "s"})` : ""}.` });
    emit("project");
    return { scene: id, words, count: words.length, lastEnd: words.at(-1)?.end ?? null, ...(adopt ? { adopted } : { unmatched: r.unmatched }), ...(edits ? { edits: { cut: edits.cut, flagged: edits.flagged, ...(edits.proposed ? { proposed: edits.proposed } : {}), keep: edits.keep, ...(edits.applied ? { next: "The audio and the camera clip were cut and the words re-timed: fit_scenes_to_narration with this scene, then build_soundtrack." } : {}) } } : {}), ...warningsOf(id) };
  }

  // The narration audio's levels against the take's threshold: pause(lo, hi) is the longest
  // stretch under it between two times (narration seconds).
  async function roomOf(id, take) {
    const audio = await narrationAudio(id);
    if (!audio) return null;
    const samples = await samplesOf(audio.file, 16000);
    const dbs = windowsDb(samples, 16000);
    const thr = take.level?.thresholdDb ?? threshold(levels(samples, 16000));
    const pause = (lo, hi) => {
      let best = 0;
      for (let i = Math.max(0, Math.floor(lo / WINDOW)), from = null; i <= Math.min(dbs.length, Math.ceil(hi / WINDOW)); i++) {
        if (i < dbs.length && i < Math.ceil(hi / WINDOW) && dbs[i] < thr) from ??= i;
        else if (from != null) (best = Math.max(best, (i - from) * WINDOW)), (from = null);
      }
      return best;
    };
    return { samples, dbs, thr, seconds: audio.seconds, pause };
  }

  // What the take says that the video should not (restarts and filler words the transcript
  // has, voiced hums it has not), cut out of the take where it does not show: at the start or
  // the end of the speech, or where the scene does not show the camera clip at that moment (a
  // jump cut shows full frame and picture-in-picture alike). Where it shows, it is flagged for
  // a new take instead. cut: false only proposes. Times: take seconds (from, to) and scene
  // seconds (at).
  async function editTake(id, take, room, r, { cut: apply = true, model } = {}) {
    const segments = segmentsOf(take);
    let kept = r.words;
    const removals = r.removed.map((x) => ({ kind: x.kind, text: x.text, start: x.start, end: Math.min(x.end, r.transcript[x.to - 1].start + 0.6) }));
    // A false start the transcript merged into the line: its words move to where they were said
    // again, and the start goes.
    const merged = r.removed.some((x) => x.from === 0) ? null : mergedFalseStart(room.dbs, room.thr, kept);
    if (merged) {
      kept = [...merged.moved, ...kept.slice(merged.moved.length)];
      writeFileSync(narrationWordsFile(id), JSON.stringify(kept, null, 2) + "\n");
      removals.push({ kind: "restart", text: `${merged.text}… (said again)`, start: 0, end: merged.end, from: 0, to: merged.end });
    }
    for (const hum of hums(room.samples, 16000, room.thr, r.transcript)) if (!removals.some((x) => hum.start < x.end && hum.end > x.start)) removals.push({ kind: "filler", text: "(hum)", start: hum.start, end: hum.end, hum: true });
    removals.sort((a, b) => a.start - b.start);
    if (!removals.length) return null;
    const lead = mustScene(id).narrationLead ?? 0.35;
    const spans = removals.map((x) => {
      if (x.from != null) return { ...x, edge: true };
      const prev = kept.findLast((w) => w.start < x.start - 1e-3), next = kept.find((w) => w.start >= x.end - 1e-3 && w.start > x.start);
      const prevEnd = prev ? Math.min(prev.end, prev.start + 0.6, x.start) : 0;
      const from = prev ? cutPoint(room.dbs, room.thr, x.hum ? Math.max(prevEnd, x.start - 0.5) : prevEnd, x.start + (x.hum ? 0.02 : 0.1), "start") : 0;
      const to = next ? cutPoint(room.dbs, room.thr, x.hum ? x.end - 0.02 : Math.max(from, x.end - 0.1), x.hum ? Math.min(next.start, x.end + 0.5) : next.start + 0.05, "end") : room.seconds;
      return { ...x, from, to: Math.max(from, to), edge: !prev || !next };
    });
    // Is the camera on screen anywhere in the stretch? The scene as it is now, words included.
    const middle = spans.filter((x) => !x.edge);
    if (middle.length) {
      const v = (await history.versions(id)).at(-1).v;
      const times = middle.flatMap((x) => [x.from, (x.from + x.to) / 2, x.to].map((t) => r3(lead + t)));
      const seen = await camVisible(await sceneBuild(id, v), times, `cam/${id}.mp4`, size());
      middle.forEach((x, i) => (x.visible = seen.slice(i * 3, i * 3 + 3).some((s) => s.visible)));
    }
    // Overlapping cuts are one cut.
    const cuts = spans.filter((x) => !x.visible).sort((a, b) => a.from - b.from).reduce((out, x) => {
      const last = out.at(-1);
      if (last && x.from <= last.to) (last.to = Math.max(last.to, x.to)), (last.text += `, ${x.text}`);
      else out.push({ ...x });
      return out;
    }, []);
    const keep = keepRanges(segments, cuts.map((x) => ({ from: x.from, to: x.to })));
    const at = (t) => toTake(t, segments);
    const cut = cuts.map((x) => ({ kind: x.kind, text: x.text, from: at(x.from), to: at(x.to) }));
    let applied = false;
    if (apply && cuts.length) {
      await chooseTakeNow(id, take.n, { keep: keep.map((k) => [k.from, k.to]), model }, { edits: { cut, at: new Date().toISOString() } });
      applied = true;
    }
    // The flagged ones where they now sit in the scene.
    const now = applied ? keep : segments;
    const flagged = spans.filter((x) => x.visible).map((x) => {
      const t = r3(lead + (fromTakeTime(at(x.start), now) ?? x.start));
      return { kind: x.kind, text: x.text, at: t, from: at(x.from), to: at(x.to), reason: `${x.kind === "restart" ? `"${x.text}" said twice` : `${x.text === "(hum)" ? "a filler sound" : `"${x.text}"`}`} at ${t.toFixed(1)} s while you are on screen` };
    });
    if (!apply && cuts.length) {
      const list = takesOf(id), t = list.takes.find((x) => x.n === take.n);
      t.proposed = { keep: keep.map((k) => [k.from, k.to]), cut };
      writeJson(takesFile(id), list);
    }
    if (cuts.length || flagged.length) logChat("_project", { role: "system", text: `${id}: ${applied ? `cut ${cut.map((c) => `"${c.text}"`).join(", ")} out of take ${take.n}` : cuts.length ? `proposed cutting ${cut.map((c) => `"${c.text}"`).join(", ")}` : "nothing cut"}${flagged.length ? `; record again: ${flagged.map((f) => f.reason).join("; ")}` : ""}.` });
    return { applied, cut, flagged, keep: (applied ? keep : segments).map((k) => [k.from, k.to]), ...(!apply && cuts.length ? { proposed: keep.map((k) => [k.from, k.to]) } : {}) };
  }

  // A take's flags: kept with it, and a comment by scene-loop on the scene at each one, so it
  // shows in the comment list. A flag already there (same words, same place) keeps its comment.
  async function flagTake(id, flagged) {
    const list = takesOf(id), take = list.takes.find((t) => t.chosen);
    if (!take) return;
    const old = take.edits?.flagged ?? [];
    for (const f of flagged) {
      const same = old.find((o) => o.text === f.text && Math.abs(o.at - f.at) < 0.3 && o.comment);
      f.comment = same?.comment ?? (await addComment(id, { t: f.at, text: `Record again: ${f.reason}. Cutting it would show as a jump.` }, "scene-loop")).id;
    }
    take.edits = { ...(take.edits ?? {}), flagged };
    writeJson(takesFile(id), list);
  }

  // A take that is no longer used, or kept as it is: its flag comments are done.
  function resolveFlags(id, take) {
    const ids = (take.edits?.flagged ?? []).map((f) => f.comment).filter(Boolean);
    if (!ids.length) return;
    const st = sceneState(id);
    for (const c of st.comments) if (ids.includes(c.id) && c.status === "pending") Object.assign(c, { status: "sent", sentAt: new Date().toISOString(), note: "take replaced or kept" });
    saveSceneState(id, st);
  }

  // Why a scene should be recorded again: its line changed since the take, and what the
  // chosen take says on camera that could not be cut.
  function recordAgain(s) {
    const out = [];
    const tj = readJson(takeFile(s.id), null);
    if (tj?.narrationHash && tj.narrationHash !== narrationHash(s.narration) && narrationFiles(s.id).some((f) => existsSync(f))) out.push("the line changed since the take");
    const chosen = existsSync(takesFile(s.id)) ? takesOf(s.id).takes.find((t) => t.chosen) : null;
    for (const f of chosen?.edits?.flagged ?? []) out.push(f.reason);
    return out;
  }

  // The narration audio (take.json) and the chosen take that made it count as read from text.
  function markCurrent(id, text, extra = {}) {
    const hash = narrationHash(text);
    const tj = readJson(takeFile(id), null);
    writeJson(takeFile(id), { ...(tj ?? { at: new Date().toISOString(), note: null }), ...extra, narrationHash: hash });
    const list = takesOf(id);
    const chosen = list.takes.find((t) => t.chosen);
    if (chosen && (tj?.take == null || tj.take === chosen.n)) {
      chosen.narrationHash = hash;
      writeJson(takesFile(id), list);
    }
  }

  // "Keep the take": the script of a recorded scene changed only in spelling (a typo, a name), so
  // the audio stays and counts as current again. The words keep their times and take the new
  // spelling; words in the script that the take does not have come back in unmatched.
  const keepTake = (id, b = {}) => locked(`takes:${id}`, () => keepTakeNow(id, b));
  async function keepTakeNow(id, { model, force = false } = {}) {
    const scene = mustScene(id);
    const audio = await narrationAudio(id);
    if (!audio) throw new Error(`${id} has no narration audio to keep`);
    const list = takesOf(id), chosen = list.takes.find((t) => t.chosen);
    const flags = chosen?.edits?.flagged?.length ? chosen.edits.flagged : null;
    if (flags) {
      // Kept as it is, what it says on camera included.
      resolveFlags(id, chosen);
      chosen.edits = { ...chosen.edits, flagged: [], kept: flags.map((f) => f.reason) };
      writeJson(takesFile(id), list);
    }
    if (audio.stale === false) {
      if (flags) emit("project");
      return { scene: id, kept: !!flags, ...(flags ? { flagsKept: flags.map((f) => f.reason) } : { note: "The take already matches the script." }), ...warningsOf(id) };
    }
    const old = readJson(narrationWordsFile(id), null);
    // Only a spelling fix may keep the take: the same words in the same order, each changed one
    // a near spelling. Added or removed words mean the video says something else; record again.
    if (!force) {
      const why = spellingOnly(old?.map((w) => w.word) ?? null, scene.narration ?? "");
      if (why) throw new Error(`${id}: ${why} Record the scene again, or pass force: true to keep the take anyway.`);
    }
    let unmatched = [];
    if (old?.length) {
      const r = convertNarrationWords({ words: old, script: scene.narration ?? "" });
      writeFileSync(narrationWordsFile(id), JSON.stringify(r.words, null, 2) + "\n");
      unmatched = r.unmatched;
      clearGeneratedBuilds();
    }
    markCurrent(id, scene.narration ?? "");
    logChat("_project", { role: "system", text: `${model ?? "chat"} kept the take for ${id} after a text fix.` });
    emit("project");
    return {
      scene: id, kept: true, unmatched,
      ...(unmatched.length ? { warning: `The take does not have ${unmatched.map((w) => `"${w}"`).join(", ")}: more than spelling changed, so record the scene again.` } : {}),
      ...warningsOf(id),
    };
  }

  // What a script or take change broke in a scene: data-at anchors and data-sfx cues that no
  // longer land on a heard word.
  function warningsOf(id) {
    const s = mustScene(id);
    return { anchorWarnings: anchorWarnings(s), sfxWarnings: cuesOf([s]).filter((c) => c.warning).map(({ cue, t, warning }) => ({ cue, t, warning })) };
  }

  const removeNarrationWords = id => locked(`takes:${id}`,()=>removeNarrationWordsNow(id));
  function removeNarrationWordsNow(id) {
    mustScene(id);
    const file = narrationWordsFile(id), removed = existsSync(file);
    rmSync(file, { force: true });
    if (removed) { clearGeneratedBuilds(); logChat("_project", { role: "system", text: `Narration words for ${id} removed.` }); emit("project"); }
    return { scene: id, words: null, removed };
  }

  const fitScenesToNarration = (options = {}) => {
    const ids = storyboard().scenes.map((s) => s.id).sort();
    const acquire = (i) => i === ids.length ? fitScenesToNarrationNow(options) : locked(ids[i], () => acquire(i + 1));
    return acquire(0);
  };
  async function fitScenesToNarrationNow({ lead = 0.35, tail = 0.6, scenes, model } = {}) {
    lead = Number(lead);
    tail = Number(tail);
    if (!Number.isFinite(lead) || lead < 0 || !Number.isFinite(tail) || tail < 0) throw new Error("lead and tail must be non-negative seconds");
    const sb = storyboard();
    const fps = Number(sb.fps ?? FPS);
    if (scenes != null && !Array.isArray(scenes)) throw new Error("scenes must be an array of scene ids");
    const wanted = scenes == null ? null : new Set(scenes);
    if (wanted && scenes.some((id) => !sb.scenes.some((s) => s.id === id))) throw new Error("scenes must contain existing scene ids");
    const fitted = [];
    for (const scene of sb.scenes) {
      if (wanted && !wanted.has(scene.id)) continue;
      const audio = await narrationAudio(scene.id);
      if (!audio) continue;
      const oldDuration = scene.duration;
      const oldLead = scene.narrationLead;
      // Up to the frame grid, with a tolerance of a thousandth of a frame: 65.366667 s of audio is
      // 1961 frames, not 1962, although 65.366667 * 30 is a hair over 1961 in floating point.
      const newDuration = Math.ceil((lead + audio.seconds + tail) * fps - 1e-3) / fps;
      validateSubtitles(sceneSubtitles(readFileSync(join(dir,"scenes",scene.id,"scene.html"),"utf8")),newDuration);
      validateTexts(sceneTexts(readFileSync(join(dir, "scenes", scene.id, "scene.html"), "utf8")), newDuration);
      validateMotion(sceneMotion(readFileSync(join(dir,"scenes",scene.id,"scene.html"),"utf8")),newDuration);
      scene.duration = newDuration;
      scene.narrationLead = lead;
      fitted.push({ scene: scene.id, audioSeconds: audio.seconds, oldDuration, newDuration, narrationLead: lead, changed: oldDuration !== newDuration || oldLead !== lead, durationChanged: oldDuration !== newDuration });
    }
    saveStoryboard(sb);
    const version = await commitProjectFiles("fit scenes to narration", model ?? "chat");
    const changed = fitted.filter((s) => s.durationChanged).map((s) => s.scene);
    // Cams first: the version syncDataDuration saves keeps the clip on disk (pinMedia).
    const camClips = await recutCams(fitted.map((s) => s.scene));
    const sceneVersions = await syncDataDuration(changed, model ?? "chat");
    return {
      lead,
      tail,
      fps,
      scenes: fitted,
      version,
      sceneVersions,
      camClips,
      note: changed.length ? `Durations changed for ${changed.join(", ")}; their data-duration was updated.` : "No scene durations changed.",
    };
  }

  // The cues of every scene (data-sfx), resolved against its words and lead. leads: { id: lead }
  // for scenes whose lead is about to change (build_soundtrack); the others use their own.
  function cuesOf(scenes, leads = {}) {
    return videoCues(dir, scenes, (s) => ({ html: readIf(join(dir, "scenes", s.id, "scene.html")) ?? "", words: readJson(narrationWordsFile(s.id), null), lead: leads[s.id] ?? s.narrationLead ?? 0.35 }));
  }

  // The voice: every scene's narration `lead` seconds into its scene, normalised to `loudness`.
  // Over it the sound effects (data-sfx cues, kit level = 11 dB under a -16 LUFS voice, gain per
  // cue on top) and storyboard.music as a bed storyboard.musicDb (default 15.5) dB under the
  // voice, faded in over 1 s and out over 2 s. A video with cues or music but no narration still gets a soundtrack.
  const musicDbOf = (sb) => (Number.isFinite(Number(sb.musicDb)) ? Number(sb.musicDb) : 15.5);
  const buildSoundtrack = (b = {}) => locked(':soundtrack', () => buildSoundtrackNow(b));
  async function buildSoundtrackNow({ lead = 0.35, loudness = -16, model } = {}, prepared = null) {
    lead = Number(lead);
    const keepLevel = loudness === false || loudness === null || loudness === "off"; // a recut of an original recording keeps its mix
    loudness = keepLevel ? null : Number(loudness);
    if (!Number.isFinite(lead) || lead < 0) throw new Error("lead must be non-negative seconds");
    if (!keepLevel && !Number.isFinite(loudness)) throw new Error("loudness must be a number in LUFS, or \"off\" to keep the source level");
    const sb = prepared?.storyboard ?? storyboard();
    if (!sb.scenes.length || !(sb.duration > 0)) throw new Error("the video has no duration");
    const audio = [];
    for (const scene of sb.scenes) audio.push(prepared?.scene === scene.id ? { file: prepared.audio } : await narrationAudio(scene.id));
    // Cleanup keeps per-scene leads, including the page/camera default for a take added
    // after the last soundtrack build. A normal build still applies its requested lead.
    const leads = Object.fromEntries(sb.scenes.flatMap((s, i) => (audio[i] ? [[s.id, prepared ? (s.narrationLead ?? 0.35) : lead]] : [])));
    const allCues = videoCues(dir, sb.scenes, sc => ({html:readIf(join(dir,"scenes",sc.id,"scene.html")) ?? "",words:prepared?.scene === sc.id && prepared.words !== undefined ? prepared.words : readJson(narrationWordsFile(sc.id),null),lead:leads[sc.id] ?? sc.narrationLead ?? .35}));
    const cues = allCues.filter((c) => c.file && c.at != null && c.at < sb.duration);
    const musicFile = sb.music ? join(dir, sb.music) : null;
    if (musicFile && !existsSync(musicFile)) throw new Error(`storyboard.music: ${sb.music} is not a file`);
    const args = ["-nostdin", "-y", "-hide_banner", "-loglevel", "error"];
    for (const item of audio) if (item) args.push("-i", item.file);
    let input = 0;
    const filters = [];
    for (let i = 0; i < sb.scenes.length; i++) {
      const scene = sb.scenes[i];
      if (audio[i]) {
        filters.push(`[${input++}:a]aformat=sample_rates=48000:channel_layouts=mono,adelay=${Math.round(leads[scene.id] * 1000)}:all=1,apad,atrim=duration=${scene.duration},asetpts=N/SR/TB[p${i}]`);
      } else {
        filters.push(`anullsrc=r=48000:cl=mono,atrim=duration=${scene.duration},asetpts=N/SR/TB[p${i}]`);
      }
    }
    filters.push(`${sb.scenes.map((_, i) => `[p${i}]`).join("")}concat=n=${sb.scenes.length}:v=0:a=1[voice]`);
    const voiced = audio.some(Boolean);
    // loudnorm hands its frames on with timestamps that put the voice 30 to 70 ms late in the
    // m4a (a WAV hides it: it ignores timestamps); the voice is re-stamped from its samples.
    filters.push(`[voice]atrim=duration=${sb.duration}${keepLevel || !voiced ? "" : `,loudnorm=I=${loudness}:TP=-2:LRA=9,aresample=48000,asetpts=N/SR/TB`}[v]`);
    const mix = ["[v]"];
    for (const [j, c] of cues.entries()) {
      args.push("-i", c.file);
      const gain = c.gainDb + (c.own ? SFX_LEVEL - ((await momentaryMax(c.file)) ?? SFX_LEVEL) : 0);
      filters.push(`[${input++}:a]aformat=sample_rates=48000:channel_layouts=mono,volume=${Math.round(gain * 100) / 100}dB,adelay=${Math.round(c.at * 1000)}:all=1[c${j}]`);
      mix.push(`[c${j}]`);
    }
    if (musicFile) {
      const level = (keepLevel ? -16 : loudness) - musicDbOf(sb);
      args.push("-stream_loop", "-1", "-i", musicFile);
      filters.push(`[${input++}:a]aformat=sample_rates=48000:channel_layouts=mono,loudnorm=I=${level}:TP=-8:LRA=7,aresample=48000,atrim=duration=${sb.duration},asetpts=N/SR/TB,afade=t=in:d=1,afade=t=out:st=${Math.max(0, sb.duration - 2)}:d=2[m]`);
      mix.push("[m]");
    }
    filters.push(mix.length > 1 ? `${mix.join("")}amix=inputs=${mix.length}:normalize=0:duration=first:dropout_transition=0,alimiter=limit=0.95:level=0:attack=1[out]` : "[v]anull[out]");
    const output = prepared?.output ?? join(dir, "assets", "narration.m4a");
    const tmp = output + ".part.m4a";
    mkdirSync(dirname(output), { recursive: true });
    rmSync(tmp, { force: true });
    args.push("-filter_complex", filters.join(";"), "-map", "[out]", "-t", String(sb.duration), "-ar", "48000", "-ac", "1", "-c:a", "aac", "-b:a", "192k", tmp);
    try {
      await exec("ffmpeg", args);
      renameSync(tmp, output);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
    if (prepared) return {file: output};
    noiseWrite(noisePath(dir, ".state/noise/soundtrack.json"), {lead, loudness: keepLevel ? "off" : loudness});
    sb.scenes.forEach((scene, index) => { if (audio[index]) scene.narrationLead = lead; });
    sb.soundtrack = "assets/narration.m4a";
    saveStoryboard(sb);
    const version = await commitProjectFiles("soundtrack from narration", model ?? "chat");
    logChat("_project", { role: "system", text: `Soundtrack built from narration (${sb.duration} s${cues.length ? `, ${cues.length} sound effect${cues.length === 1 ? "" : "s"}` : ""}${musicFile ? `, music ${musicDbOf(sb)} dB under the voice` : ""}).` });
    const camClips = await recutCams();
    emit("project");
    const overruns = sb.scenes.flatMap((scene, i) => {
      const overrun = audio[i] ? lead + audio[i].seconds - scene.duration : 0;
      return overrun > 1e-3 ? [{ scene: scene.id, overrun: Math.round(overrun * 1000) / 1000 }] : []; // not the rounding of a frame-fitted scene
    });
    // What came out, measured: a failed measurement is a warning, never a failed build.
    let measured = null, loudnessNotes;
    try {
      measured = await measureLoudness(output);
      loudnessNotes = loudnessWarnings(measured, { target: voiced ? loudness : null, scenes: sb.scenes, duration: sb.duration });
      measured.silences = measured.silences.map((x) => ({ ...x, scenes: scenesIn(sb.scenes, x) }));
    } catch (e) {
      loudnessNotes = [`The soundtrack could not be measured: ${e.message.slice(0, 200)}`];
    }
    return {
      file: output,
      url: rel(output),
      seconds: sb.duration,
      lead,
      loudness,
      overruns,
      measured,
      loudnessWarnings: loudnessNotes,
      sfx: cues.map(({ scene, cue, at, sound, gainDb }) => ({ scene, cue, at, sound, gainDb })),
      sfxWarnings: allCues.filter((c) => c.warning).map(({ scene, cue, t, at, warning }) => ({ scene, cue, t, at, warning })),
      music: sb.music ?? null,
      camClips,
      version,
    };
  }

  // ---------- takes (narration read to camera in the Record view) ----------
  // assets/takes/<id>/<n>.<ext>, every one kept, and takes.json with what was found in each
  // (length, speech range, levels, the hash of the narration it was read from) and which one is
  // chosen. Choosing one writes the scene's narration audio through setNarrationAudio (so
  // take.json, the chat log and audio.stale work as for any audio) and assets/cam/<id>.mp4.
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const takesDir = (id) => join(dir, "assets", "takes", id);
  const takesFile = (id) => join(takesDir(id), "takes.json");
  const takesOf = (id) => readJson(takesFile(id), { takes: [], cam: null });
  const camRel = (id) => `assets/cam/${id}.mp4`;
  const TAKE_EXT = { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "audio/mp4": "m4a", "audio/webm": "webm", "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3" };
  const TAKE_MAX = 4 * 1024 * 1024 * 1024;

  function takeView(id, t) {
    const scene = mustScene(id);
    return {
      n: t.n, url: rel(join(dir, t.file)), path: join(dir, t.file), createdAt: t.createdAt, seconds: t.seconds, hasVideo: t.hasVideo, width: t.width, height: t.height, devices: t.devices ?? null,
      noiseMode: t.noiseMode ?? "gentle", mutes:t.mutes ?? [], exactRanges:!!t.exactRanges, speech: t.speech, cut: t.cut ?? null, segments: t.segments?.length > 1 ? t.segments : null, level: t.level, chosen: !!t.chosen, stale: t.narrationHash !== narrationHash(scene.narration),
      ...(t.edits ? { edits: t.edits } : {}), ...(t.proposed ? { proposed: t.proposed } : {}),
    };
  }

  // A new take, from the page's upload (stream + content type) or a file on the server (path).
  const addTake = (id, b) => locked(`takes:${id}`, () => addTakeNow(id, b));
  async function addTakeNow(id, { stream, mime, path, model, devices }) {
    const scene = mustScene(id);
    const type = String(mime ?? "").split(";")[0].trim().toLowerCase();
    const ext = path ? extname(path).slice(1).toLowerCase() : TAKE_EXT[type];
    if (!ext || !Object.values(TAKE_EXT).includes(ext)) throw new Error(`a take is mp4, webm, mov, m4a, wav or mp3${type ? `, not ${type}` : ""}`);
    if (path && (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile())) throw new Error(`${path} is not an absolute path to a file`);
    const list = takesOf(id);
    mkdirSync(takesDir(id), { recursive: true });
    // Numbers are never reused: takes.json keeps the last number handed out (lastN), and a number
    // that still has a file in the folder is skipped too. On an SMB share (Azure Files) a deleted
    // take that something still has open stays "delete pending", and renaming onto its name fails
    // with EACCES.
    const onDisk = readdirSync(takesDir(id)).map((f) => /^(\d+)\./.exec(f)?.[1]).filter(Boolean).map(Number);
    const n = Math.max(0, list.lastN ?? 0, ...list.takes.map((t) => t.n), ...onDisk) + 1;
    const file = join(takesDir(id), `${n}.${ext}`);
    const tmp = join(takesDir(id), `.${n}-${randomUUID()}.${ext}`);
    try {
      if (path) copyFileSync(path, tmp);
      else {
        let bytes = 0;
        const limit = new Transform({ transform(chunk, enc, next) { bytes += chunk.length; next(bytes > TAKE_MAX ? new Error("the take is over 4 GB") : null, chunk); } });
        await pipeline(stream, limit, createWriteStream(tmp));
        if (!bytes) throw new Error("the take is empty");
      }
      const a = await analyzeTake(tmp);
      renameSync(tmp, file);
      const take = { n, file: `assets/takes/${id}/${n}.${ext}`, createdAt: new Date().toISOString(), seconds: a.seconds, hasVideo: a.hasVideo, width: a.width, height: a.height, fps: a.fps, narrationHash: narrationHash(scene.narration), speech: a.speech, level: a.level, ...(devices?.camera || devices?.mic ? { devices } : {}), chosen: false };
      list.takes.push(take);
      list.lastN = n;
      writeJson(takesFile(id), list);
      metric({ kind: "take", scene: id, take: n, seconds: a.seconds, speech: a.speech && r3(a.speech.end - a.speech.start) });
      logChat("_project", { role: "system", text: `${model ?? "Record view"}: take ${n} for ${id} (${a.seconds.toFixed(1)} s${a.speech ? `, speech ${a.speech.start.toFixed(2)} to ${a.speech.end.toFixed(2)} s` : ", no speech found"}).` });
      emit("project");
      return { scene: id, take: takeView(id, take) };
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  // Delete takes that are not in use: the numbered ones, or every take but the chosen one (unused),
  // for one scene or (no scene) for every scene. The chosen take is never deleted: choose
  // another first. Numbers are not reused.
  const deleteTakes = (id, b = {}) => (id ? locked(`takes:${id}`, () => deleteTakesNow(id, b)) : deleteAllUnused(b));
  function deleteTakesNow(id, { takes, unused, model } = {}) {
    mustScene(id);
    const list = takesOf(id);
    const wanted = unused ? list.takes.filter((t) => !t.chosen).map((t) => t.n) : (takes ?? []).map(Number);
    if (!wanted.length) return { scene: id, deleted: [], freedBytes: 0 };
    const missing = wanted.filter((n) => !list.takes.some((t) => t.n === n));
    if (missing.length) throw new Error(`${id} has no take ${missing.join(", ")}`);
    const chosen = list.takes.find((t) => t.chosen && wanted.includes(t.n));
    if (chosen) throw new Error(`take ${chosen.n} is the one ${id} uses; choose another take before deleting it`);
    let freedBytes = 0;
    for (const n of wanted) {
      const t = list.takes.find((x) => x.n === n), file = join(dir, t.file);
      if (existsSync(file)) (freedBytes += statSync(file).size), rmSync(file, { force: true });
    }
    list.takes = list.takes.filter((t) => !wanted.includes(t.n));
    writeJson(takesFile(id), list);
    metric({ kind: "take-deleted", scene: id, takes: wanted, bytes: freedBytes });
    logChat("_project", { role: "system", text: `${model ?? "Record view"} deleted take ${wanted.join(", ")} of ${id} (${(freedBytes / 1e6).toFixed(0)} MB).` });
    emit("project");
    return { scene: id, deleted: wanted, freedBytes };
  }
  async function deleteAllUnused({ model } = {}) {
    const out = [];
    for (const s of storyboard().scenes) if (takesOf(s.id).takes.some((t) => !t.chosen)) out.push(await locked(`takes:${s.id}`, () => deleteTakesNow(s.id, { unused: true, model })));
    return { scenes: out, freedBytes: out.reduce((a, r) => a + r.freedBytes, 0) };
  }

  // The chosen take becomes the scene's narration and camera clip. speechStart/speechEnd (take
  // seconds) correct the detected speech range.
  // keep: [[from, to], ...] take seconds, the ranges the narration is made of (a restart or a
  // filler left out), joined with a crossfade; the camera clip makes the same cuts. Reselecting
  // the already-chosen take without keep or speech bounds preserves its saved ranges; other
  // choices without keep use the speech range. Choosing the same take again keeps its words, re-timed through
  // the new cuts (words in a range cut out go); another take's words are removed.
  // internal.edits: what an adoption cut, recorded with the take.
  const segmentsOf = (t) => (t.segments?.length ? t.segments : t.cut ? [t.cut] : null);
  const chooseTake = (id, n, b = {}) => locked(`takes:${id}`, () => chooseTakeNow(id, Number(n), b));
  async function chooseTakeNow(id, n, { speechStart, speechEnd, keep, model } = {}, internal = {}) {
    mustScene(id);
    const list = takesOf(id);
    const take = list.takes.find((t) => t.n === n);
    if (!take) throw new Error(`${id} has no take ${n}${list.takes.length ? ` (takes: ${list.takes.map((t) => t.n).join(", ")})` : ""}`);
    let segments;
    if (keep != null) {
      if (!Array.isArray(keep) || !keep.length || keep.some((k) => !Array.isArray(k) || k.length !== 2)) throw new Error("keep is a list of [from, to] ranges in take seconds");
      segments = keep.map(([a, b]) => ({ from: r3(Number(a)), to: r3(Number(b)) }));
      if (segments.some((s, i) => !(s.from >= 0 && s.to > s.from && s.to <= take.seconds + 1e-3 && (!i || s.from >= segments[i - 1].to)))) throw new Error(`keep ranges must lie within the take (0 to ${take.seconds} s), each start before its end, in order and not overlapping`);
    } else if (take.chosen && segmentsOf(take) && speechStart == null && speechEnd == null) {
      segments = segmentsOf(take);
    } else {
      if (speechStart != null || speechEnd != null) {
        const start = Number(speechStart ?? take.speech?.start ?? 0), end = Number(speechEnd ?? take.speech?.end ?? take.seconds);
        if (!(start >= 0 && end > start && end <= take.seconds + 1e-3)) throw new Error(`speechStart and speechEnd must lie within the take (0 to ${take.seconds} s), start before end`);
        take.speech = { start: r3(start), end: r3(end), auto: false };
      }
      if (!take.speech) throw new Error(`No speech found in take ${n} of ${id}; pass speechStart and speechEnd (take seconds), or keep`);
      segments = [cutRange(take.speech, take.seconds)];
    }
    const cut = { from: segments[0].from, to: segments.at(-1).to };
    const before = readJson(takeFile(id), null);
    const oldWords = before?.take === n && take.chosen ? readJson(narrationWordsFile(id), null) : null;
    const oldSegments = segmentsOf(take);
    const tmp = join(narrationDir, `.take-${id}-${randomUUID()}.wav`);
    let audio;
    try {
      await cutNarration(join(dir, take.file), { segments, floorDb: take.level?.floorDb, mode: take.noiseMode ?? "gentle", mutes:take.mutes, exactRanges:take.exactRanges }, tmp);
      audio = (await setNarrationAudioNow(id, { path: tmp, note: `take ${n}${segments.length > 1 ? `, ${segments.length} ranges` : ""}`, model: model ?? "Record view" }, { narrationHash: take.narrationHash, take: n })).audio;
    } finally {
      rmSync(tmp, { force: true });
    }
    let wordsRemoved = false, wordsKept = null;
    if (oldWords && oldSegments) {
      // The same take: each word where its time lands in the new cut, or gone with a cut range.
      const at = (t) => fromTakeTime(toTake(t, oldSegments), segments);
      wordsKept = oldWords.flatMap((w) => {
        const mid = at((w.start + w.end) / 2);
        if (mid == null) return [];
        const start = at(w.start) ?? mid, end = at(w.end) ?? mid;
        return [{ ...w, start: Math.min(start, mid), end: Math.max(end, mid) }];
      });
      writeFileSync(narrationWordsFile(id), JSON.stringify(wordsKept, null, 2) + "\n");
      clearGeneratedBuilds();
    } else {
      // Words timed on another take would put every anchor in the wrong place.
      wordsRemoved = existsSync(narrationWordsFile(id)) && removeNarrationWordsNow(id).removed;
    }
    const previous = list.takes.find((t) => t.chosen && t !== take);
    if (previous) resolveFlags(id, previous);
    for (const t of list.takes) t.chosen = t === take;
    take.chosenAt = new Date().toISOString();
    take.cut = cut;
    take.segments = segments;
    if (internal.edits) take.edits = internal.edits;
    else delete take.edits;
    delete take.proposed;
    writeJson(takesFile(id), list);
    metric({ kind: "take-chosen", scene: id, take: n, of: list.takes.length });
    const cam = take.hasVideo ? await cutCamNow(id, true) : (rmSync(join(dir, camRel(id)), { force: true }), null);
    emit("project");
    return {
      scene: id,
      take: takeView(id, take),
      audio: audio && { path: audio.file, url: audio.url, seconds: audio.seconds, stale: audio.stale },
      cam,
      wordsRemoved,
      ...(wordsKept ? { wordsKept: wordsKept.length } : {}),
      next: wordsKept ? "The words were re-timed to the new cut; fit_scenes_to_narration and build_soundtrack." : `Transcribe ${audio?.file}: transcribe_narration when this server has a speech service (list_takes: transcription), else ElevenLabs Scribe yourself and the raw JSON to set_narration_words; then fit_scenes_to_narration and build_soundtrack.`,
    };
  }

  // assets/cam/<id>.mp4 from the chosen take: t=0 is the scene's t=0, narrationLead before the
  // narration cut starts, as long as the scene. Cut again only when what it was cut for
  // (take, lead, duration, size, fps) changed or the file is gone.
  async function cutCamNow(id, force = false) {
    const s = mustScene(id), sb = storyboard();
    const list = takesOf(id);
    const take = list.takes.find((t) => t.chosen);
    if (!take?.hasVideo || !take.cut) return null;
    const spec = { take: take.n, t0: r3(take.cut.from - (s.narrationLead ?? 0.35)), duration: s.duration, fps: sb.fps ?? FPS, ...size(), ...(take.segments?.length > 1 ? { segments: take.segments } : {}) };
    const file = join(dir, camRel(id));
    if (!force && existsSync(file) && JSON.stringify(list.cam?.spec) === JSON.stringify(spec)) return null;
    const r = await cutCam(join(dir, take.file), spec, file);
    list.cam = { spec, at: new Date().toISOString() };
    writeJson(takesFile(id), list);
    return { scene: id, file: r.file, url: rel(r.file), src: camRel(id), seconds: r.seconds, t0: spec.t0 };
  }

  // After a change to leads or durations: every scene whose cam clip no longer fits its scene.
  async function recutCams(ids = storyboard().scenes.map((s) => s.id)) {
    const out = [];
    for (const id of ids) {
      if (!existsSync(takesFile(id))) continue;
      try {
        const r = await locked(`takes:${id}`, () => cutCamNow(id));
        if (r) out.push(r);
      } catch (e) {
        out.push({ scene: id, error: e.message });
      }
    }
    if (out.length) logChat("_project", { role: "system", text: `Camera clips re-cut for ${out.map((r) => r.scene).join(", ")}.` });
    return out;
  }

  async function listTakes() {
    const out = [];
    for (const s of storyboard().scenes) {
      const list = takesOf(s.id);
      const chosen = list.takes.find((t) => t.chosen);
      const audio = chosen ? await narrationAudio(s.id) : null;
      const cam = join(dir, camRel(s.id));
      out.push({
        scene: s.id, title: s.title, narration: s.narration ?? "",
        takes: list.takes.map((t) => takeView(s.id, t)),
        chosen: chosen?.n ?? null,
        stale: chosen ? takeView(s.id, chosen).stale : null,
        recordAgain: recordAgain(s),
        audio: audio && { path: audio.file, url: audio.url, seconds: audio.seconds, stale: audio.stale },
        words: !!narrationWordsInfo(s.id),
        cam: existsSync(cam) ? { src: camRel(s.id), url: rel(cam), path: cam, cutFor: list.cam?.spec ?? null } : null,
      });
    }
    return out;
  }

  // ---------- selected recording range edits ----------
  const rangeStatePath = id => noisePath(dir, `.state/ranges/${id}.json`);
  const rangeState = id => noiseJson(rangeStatePath(id), {});
  const rangeRelative = file => {
    const local=relative(dir,file);
    return local.startsWith('..') ? relative(realpathSync(dir),file) : local;
  };
  function rangeInput(id) {
    noisePath(dir,'storyboard.json');
    const sb=storyboard(); mustScene(id);
    // Resolve the project root, allowing symlink ancestors, then reject symlinks within
    // managed state/media. Validate before reading any take metadata or transcript.
    for(const sc of sb.scenes) for(const p of [`assets/takes/${sc.id}/takes.json`,`assets/narration/${sc.id}.take.json`,`assets/narration/${sc.id}.words.json`,`scenes/${sc.id}/scene.html`,...narrationExts.map(ext=>`assets/narration/${sc.id}.${ext}`)]) noisePath(dir,p);
    for(const cue of cuesOf(sb.scenes)) if(cue.own && cue.file) noisePath(dir,rangeRelative(cue.file));
    const input=noiseInput(id);
    if(!input.supported) return {...input,reason:input.reason.replaceAll('cleanup','range editing')};
    input.contextHash=noiseHash([input.contextHash,mediaHash(noisePath(dir,camRel(id)))]);
    return {...input, sb, sc:mustScene(id), html:readFileSync(noisePath(dir,`scenes/${id}/scene.html`),'utf8'), words:readJson(narrationWordsFile(id),null)};
  }
  function rangeOwn(input) {
    const {take,meta,sc,sourceHash,audio,html,words}=input;
    // Starts, other scenes, script, HTML overlays and mix can change independently.
    // This fingerprint only guards fields restored by undo. Unrelated edits survive.
    return noiseHash({take,meta,sourceHash,audio:mediaHash(audio),camera:mediaHash(noisePath(dir,camRel(sc.id))),cameraSpec:input.list.cam,words,duration:sc.duration,lead:sc.narrationLead,visual:html.replace(/(\bdata-duration=")[^"]*(")/,'$1DURATION$2')});
  }
  async function inspectRanges(id) {
    await finishRangeHistory();
    const input=rangeInput(id); if(!input.supported) return input;
    const state=rangeState(id), samples=await wavSamples(input.audio);
    const pending=state.pending?.contextHash===input.contextHash ? state.pending:null;
    const canUndo=!!state.undo && state.undo.afterHash===rangeOwn(input);
    return {supported:true,scene:id,take:input.take.n,contextHash:input.contextHash,seconds:samples/48000,
      clock:'Current edited recording seconds · 0 = selected narration audio start. Scene seconds = narrationLead + recording seconds.',
      lead:input.sc.narrationLead ?? .35,duration:input.sc.duration,segments:segmentsOf(input.take),mutes:localMutes(segmentsOf(input.take),input.take.mutes),mode:input.take.noiseMode ?? 'gentle',
      currentUrl:rel(input.audio)+'?range='+mediaHash(input.audio),camUrl:input.take.hasVideo&&existsSync(join(dir,camRel(id)))?rel(join(dir,camRel(id)))+'?range='+mediaHash(join(dir,camRel(id))):null,words:input.words?.map(w=>({word:w.word,start:w.start,end:w.end}))??null,original:{url:rel(join(dir,input.take.file)),sha256:input.sourceHash},
      pending:pending && {token:pending.token,impact:pending.impact,audioUrl:rel(join(dir,pending.base,'audio.wav')),camUrl:input.take.hasVideo ? rel(join(dir,pending.base,'cam.mp4')):null},
      pendingStale:!!state.pending&&!pending,canUndo,undoConflict:!!state.undo&&!canUndo ? 'The affected recording, words, camera settings or scene timing changed. Undo would overwrite them. Restore manually from the preserved original or review a fresh range.':null,
      recovery:'One previous recording edit survives reload/restart. Undo restores its waveform, words, camera, cuts, mutes and scene timing; unrelated current edits are preserved. Ordinary scene HTML history does not restore audio.'};
  }
  function rangeImpact(input,plan) {
    const lead=input.sc.narrationLead ?? .35, fps=input.sb.fps ?? FPS;
    const oldSeconds=span(segmentsOf(input.take));
    const tail=Math.max(0,input.sc.duration-lead-oldSeconds);
    const duration=plan.action==='mute' ? input.sc.duration : Math.ceil((lead+plan.seconds+tail)*fps-1e-3)/fps;
    const mapped=plan.action==='mute'?{words:input.words,removed:[],affected:[]}:input.words ? mapRangeWords(input.words,plan.windows) : {words:null,removed:[],affected:[]};
    const errors=[];
    if(plan.action!=='mute' && input.sc.duration+1/fps<lead+oldSeconds) errors.push(`Scene currently truncates narration: ${input.sc.duration} s scene < ${lead} s lead + ${oldSeconds} s audio. Fit/review this scene before cutting.`);
    const captions=sceneSubtitles(input.html);
    for(const [i,c] of (captions?.cues??[]).entries()) if(c.end>duration) errors.push(`Caption ${i+1} "${c.text}" ends at ${c.end} s, beyond proposed ${duration} s. Edit its timing before cutting.`);
    for(const t of sceneTexts(input.html)) if(t.end>duration) errors.push(`Text ${t.id} "${t.text}" ends at ${t.end} s, beyond proposed ${duration} s. Edit its timing before cutting.`);
    for(const m of sceneMotion(input.html)) if(m.start+m.duration>duration+1e-6) errors.push(`Motion ${m.id} (${m.target}) fallback ends at ${m.start+m.duration} s, beyond proposed ${duration} s. Edit its timing before cutting.`);
    const anchors=[...input.html.matchAll(/\bdata-at="([^"]+)"/g)].flatMap(m=>m[1].trim().split(/\s+/)).map(spec=>({kind:'data-at',spec,...anchorCore.at(mapped.words??[],lead,spec,null)}));
    const motions=sceneMotion(input.html).map(m=>({kind:'motion',id:m.id,spec:m.anchor??'absolute seconds',...resolveMotionTime(m,duration,(spec,fallback)=>anchorCore.at(mapped.words??[],lead,spec,fallback))}));
    const sc={...input.sc,duration};
    const sfx=videoCues(dir,[sc],()=>({html:input.html,words:mapped.words,lead})).map(({file,own,...cue})=>cue);
    return {action:plan.action,requested:plan.requested,selection:plan.selection,...(plan.ranges?{ranges:plan.ranges}:{}),oldAudioSeconds:oldSeconds,newAudioSeconds:plan.seconds,oldDuration:input.sc.duration,newDuration:duration,lead,tail,
      rounding:{fps,unrounded:lead+plan.seconds+tail,extraSeconds:duration-(lead+plan.seconds+tail),policy:'Recording bounds round to nearest 1 ms. Scene rounds up to the frame grid; existing lead and tail stay. Camera seeks use the same take mapping with CFR frames (within one frame).'},
      originalSegments:plan.segments,mutes:localMutes(plan.segments,plan.mutes),removedWords:mapped.removed,affectedWords:mapped.affected,remainingWords:mapped.words?.length??null,mutedWords:plan.action==='mute'?(input.words??[]).filter(w=>w.start<plan.selection.to && w.end>=plan.selection.from):[],
      script:'The written script is unchanged. Retained speech may differ; removed and partial transcript words are listed here.',
      captions:captions ? {count:captions.cues.length,preserved:true,staleAfter:true,message:'Corrected caption text/times stay fixed. Source changes mark this snapshot stale; cuts do not retime captions. Review timing against retained speech.'}:null,
      anchors,motions,sfx,authoredMotion:'Authored absolute-time CSS, WAAPI, scripts and numeric SFX are not remapped. Review their timing in preview after a cut. Missing/fallback anchors appear above.',
      cleanup:`${input.take.noiseMode??'gentle'} is rebuilt once from the preserved original. Voice-only mutes follow later cuts and cleanup changes. Music/SFX/other narration remain in the mix.`,
      join:'40 ms join fades use silence for outgoing handles, never excluded speech; selected audio length is the sum of retained ranges.',errors,canApply:errors.length===0,
      _words:mapped.words};
  }
  const previewRange=(id,b)=>locked(`takes:${id}`,async()=>{
    const input=rangeInput(id); if(!input.supported) throw new Error(input.reason);
    if(!b.contextHash || input.contextHash!==b.contextHash) throw new Error('Recording, scene or mix changed. Refresh ranges and review again.');
    const samples=await wavSamples(input.audio);
    const plan=rangePlan(segmentsOf(input.take),input.take.mutes,b,samples/48000), impact=rangeImpact(input,plan);
    const words=impact._words; delete impact._words;
    // A failed preflight is a useful dry-run report and has no prepared media/token.
    if(!impact.canApply) return {...await inspectRanges(id),impact};
    const token=randomUUID(),base=`assets/ranges/${id}/${token}`;
    mkdirSync(noisePath(dir,base),{recursive:true});
    try {
      await cutNarration(input.source,{segments:plan.segments,mutes:plan.mutes,exactRanges:true,floorDb:input.take.level?.floorDb,mode:input.take.noiseMode??'gentle'},noisePath(dir,`${base}/audio.wav`));
      const actual=await wavSamples(noisePath(dir,`${base}/audio.wav`));
      if(Math.abs(actual-Math.round(plan.seconds*48000))>1) throw new Error('Prepared recording sample count disagrees with range selection. Nothing selected.');
      const spec={take:input.take.n,t0:r3(plan.segments[0].from-impact.lead),duration:impact.newDuration,fps:input.sb.fps??FPS,...size(),...(plan.segments.length>1?{segments:plan.segments}:{})};
      if(input.take.hasVideo && plan.action!=='mute') await cutCam(input.source,spec,noisePath(dir,`${base}/cam.mp4`));
      else if(input.take.hasVideo) copyFileSync(noisePath(dir,camRel(id)),noisePath(dir,`${base}/cam.mp4`));
      if(input.take.hasVideo) {
        const info=JSON.parse(await exec('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=nb_frames,duration','-of','json',noisePath(dir,`${base}/cam.mp4`)])).streams[0];
        if(Number(info?.nb_frames)!==Math.round(impact.newDuration*spec.fps)) throw new Error('Prepared camera frame count does not match the proposed scene duration. Nothing selected; reselect the take to rebuild its camera.');
      }
      if(rangeInput(id).contextHash!==input.contextHash) throw new Error('Recording or video changed during preparation. Nothing selected. Refresh ranges.');
      const state=rangeState(id),previous=state.pending?.base;
      state.pending={token,base,contextHash:input.contextHash,plan,impact,words,spec,audioHash:mediaHash(noisePath(dir,`${base}/audio.wav`)),camHash:input.take.hasVideo?mediaHash(noisePath(dir,`${base}/cam.mp4`)):null};
      noiseWrite(rangeStatePath(id),state);
      if(previous) rmSync(noisePath(dir,previous),{recursive:true,force:true});
      return {...await inspectRanges(id),impact};
    } catch(e) {rmSync(noisePath(dir,base),{recursive:true,force:true});throw e;}
  });
  const rangeLock=(id,fn)=>locked(id,()=>locked(':soundtrack',()=>locked(`takes:${id}`,fn)));
  const applyRange=(id,b)=>rangeLock(id,()=>selectRange(id,b,false));
  const undoRange=(id,b)=>rangeLock(id,()=>selectRange(id,b,true));
  async function selectRange(id,b,undo) {
    const input=rangeInput(id); if(!input.supported) throw new Error(input.reason);
    if(!b.contextHash || b.contextHash!==input.contextHash) throw new Error('Recording, scene or mix changed. Refresh ranges and review before applying.');
    const state=rangeState(id),p=state.pending,u=state.undo;
    if(undo ? !u || u.afterHash!==rangeOwn(input) : !p || p.token!==b.token || p.contextHash!==input.contextHash) throw new Error(undo?'Undo conflicts with a later edit of this recording/scene. Nothing restored.':'Range preview expired. Prepare and review a fresh range.');
    const base=`assets/ranges/${id}/${randomUUID()}`;mkdirSync(noisePath(dir,base),{recursive:true});
    let selected=false;
    try {
      const nextSb=structuredClone(input.sb),nextSc=nextSb.scenes.find(s=>s.id===id),nextList=structuredClone(input.list);
      const nextTake=nextList.takes.find(t=>t.chosen);
      let audio,words,cam;
      if(undo) {
        for(const e of u.files) if(e.source && mediaHash(noisePath(dir,e.source))!==e.hash) throw new Error('Previous edit backup changed or is missing. Nothing restored.');
        Object.assign(nextSc,{duration:u.duration});
        if(u.lead===undefined) delete nextSc.narrationLead;else nextSc.narrationLead=u.lead;
        const savedList=noiseJson(noisePath(dir,u.list));
        // Restore the exact entry: a merge would retain new keys (mutes/exactRanges)
        // absent from an ordinary earlier take, resurrecting the edit on reselect.
        // Other entries, including takes added since the range operation, stay current.
        nextList.takes[nextList.takes.indexOf(nextTake)]=structuredClone(savedList.takes.find(t=>t.n===nextTake.n));
        nextList.cam=savedList.cam;
        audio=noisePath(dir,u.files.find(e=>e.target===rangeRelative(input.audio)).source);
        const w=u.files.find(e=>e.target===rangeRelative(narrationWordsFile(id)));words=w.source?noiseJson(noisePath(dir,w.source)):null;
        cam=u.files.find(e=>e.target===camRel(id));
      } else {
        if(mediaHash(noisePath(dir,`${p.base}/audio.wav`))!==p.audioHash || input.take.hasVideo && mediaHash(noisePath(dir,`${p.base}/cam.mp4`))!==p.camHash) throw new Error('Prepared media changed. Prepare a fresh range.');
        nextSc.duration=p.impact.newDuration;
        nextTake.segments=p.plan.segments;nextTake.cut={from:p.plan.segments[0].from,to:p.plan.segments.at(-1).to};nextTake.mutes=p.plan.mutes;nextTake.exactRanges=true;
        if(input.take.hasVideo) nextList.cam={spec:p.spec,at:new Date().toISOString()};
        audio=noisePath(dir,`${p.base}/audio.wav`);words=p.words;cam={source:input.take.hasVideo?`${p.base}/cam.mp4`:null};
      }
      const html=input.html.replace(/(<div[^>]*\bid="root"[^>]*\bdata-duration=")[^"]*(")/,`$1${nextSc.duration}$2`);
      validateSubtitles(sceneSubtitles(html),nextSc.duration);validateTexts(sceneTexts(html),nextSc.duration);validateMotion(sceneMotion(html),nextSc.duration);
      let at=0;for(const s of nextSb.scenes){s.start=r3(at);at+=s.duration;}nextSb.duration=r3(at);nextSb.soundtrack='assets/narration.m4a';delete nextSb.themeCss;delete nextSb.brandCss;
      const settings=noiseJson(noisePath(dir,'.state/noise/soundtrack.json'),{loudness:-16});
      await buildSoundtrackNow(settings,{scene:id,audio,words,storyboard:nextSb,output:noisePath(dir,`${base}/mix.m4a`)});
      if(rangeInput(id).contextHash!==input.contextHash) throw new Error('Video changed while preparing the mix. Nothing selected. Refresh ranges.');
      const write=(name,value)=>{const path=`${base}/${name}`;noiseWrite(noisePath(dir,path),value);return path;};
      const paths=[rangeRelative(input.audio),rangeRelative(narrationWordsFile(id)),camRel(id),rangeRelative(takeFile(id))];
      const backups=paths.map((target,i)=>{const source=existsSync(noisePath(dir,target))?`${base}/previous-${i}${extname(target)}`:null;if(source)copyFileSync(noisePath(dir,target),noisePath(dir,source));return {target,source,hash:source?mediaHash(noisePath(dir,source)):null};});
      const beforeList=write('previous-takes.json',input.list);
      const nextState={pending:null,undo:undo?null:{files:backups,list:beforeList,duration:input.sc.duration,...(input.sc.narrationLead!==undefined?{lead:input.sc.narrationLead}:{}),afterHash:null}};
      const meta=undo ? null : {...input.meta,rangeEdit:{at:new Date().toISOString(),action:p.plan.action}};
      const replacements=[
        [rangeRelative(input.audio),rangeRelative(audio)],
        [rangeRelative(narrationWordsFile(id)),words===null?null:write('words.json',words)],
        ...(!undo && p.plan.action==='mute' ? [] : [[camRel(id),cam?.source??null]]),
        [rangeRelative(takeFile(id)),undo?u.files.find(e=>e.target===rangeRelative(takeFile(id))).source:write('meta.json',meta)],
        [rangeRelative(takesFile(id)),write('takes.json',nextList)],['storyboard.json',write('storyboard.json',nextSb)],
      ];
      // Mute has no visual or camera change; do not rewrite its bytes or scene history.
      if(html!==input.html) {writeFileSync(noisePath(dir,`${base}/scene.html`),html);replacements.push([`scenes/${id}/scene.html`,`${base}/scene.html`]);}
      if(nextState.undo) nextState.undo.afterHash=noiseHash({take:nextTake,meta,sourceHash:input.sourceHash,audio:mediaHash(audio),camera:cam?.source?mediaHash(noisePath(dir,cam.source)):null,cameraSpec:nextList.cam,words,duration:nextSc.duration,lead:nextSc.narrationLead,visual:html.replace(/(\bdata-duration=")[^"]*(")/,'$1DURATION$2')});
      replacements.push(['assets/narration.m4a',`${base}/mix.m4a`],[`.state/ranges/${id}.json`,write('state.json',nextState)],['.state/ranges/history.json',write('history.json',{scene:id,note:undo?'undo recording range':`${p.plan.action} recording range`,htmlHash:createHash('sha256').update(html).digest('hex'),storyboardHash:mediaHash(noisePath(dir,`${base}/storyboard.json`)),...(undo?{discardBase:base}:{})})]);
      selectNoiseFiles(dir,replacements.filter(([target,source])=>source===null ? existsSync(noisePath(dir,target)) : mediaHash(noisePath(dir,target))!==mediaHash(noisePath(dir,source))));selected=true;
      if(html!==input.html || !undo && p.plan.action!=='mute' || undo && input.sc.duration!==nextSc.duration) clearGeneratedBuilds();
      let historyWarning=null;
      try {await finishRangeHistory();} catch(e) {historyWarning=`Edit selected; history completion is pending: ${e.message}. Retry or reopen before further edits/exports.`;}
      // The old bounded backup and candidate can now go. Originals are never removed.
      for(const old of new Set([state.pending?.base,state.undo?.list?.split('/').slice(0,-1).join('/')])) if(old && old!==base) rmSync(noisePath(dir,old),{recursive:true,force:true});
      if(undo && !historyWarning) rmSync(noisePath(dir,base),{recursive:true,force:true});
      emit('project');
      if(historyWarning) return {scene:id,selected:true,historyPending:true,historyWarning};
      return {...await inspectRanges(id),selected:true,undone:undo,impact:undo?null:p.impact};
    } finally {if(!selected)rmSync(noisePath(dir,base),{recursive:true,force:true});}
  }

  // ---------- selected recording cleanup ----------
  // Hash real inputs, rather than mtimes: preview tokens cannot outlive a take, edit, audio,
  // word, cue or mix change. No token grants authority outside this open video's directory.
  const noiseStateFile = (id) => noisePath(dir, `.state/noise/${id}.json`);
  const noiseState = (id) => noiseJson(noiseStateFile(id), {});
  function noiseInput(id) {
    mustScene(id);
    const list = takesOf(id), take = list.takes.find(t => t.chosen);
    const meta = readJson(takeFile(id), null);
    const audio = narrationFiles(id).find(existsSync);
    const unsupported = !take ? 'Choose a recorded take first. External narration is not supported by these cleanup controls.'
      : !audio || meta?.take !== take.n ? 'The selected narration is not the chosen recording. Choose a recorded take to review cleanup.'
      : !segmentsOf(take) ? 'This recording has no saved edit ranges. Choose the take first.'
      : storyboard().soundtrack && storyboard().soundtrack !== 'assets/narration.m4a' ? 'This video uses a custom soundtrack. Build the soundtrack from narration before reviewing recording cleanup.' : null;
    if (unsupported) return {supported:false, reason:unsupported, scene:id};
    const source = noisePath(dir, take.file);
    if (!existsSync(source)) return {supported:false, scene:id, reason:'The original recording is missing. Restore it from your project backup.'};
    const sourceHash = mediaHash(source);
    const editHash = noiseHash({take:take.n, sourceHash, segments:segmentsOf(take), floor:take.level?.floorDb, mutes:take.mutes, exactRanges:take.exactRanges});
    const sb = storyboard();
    const files = sb.scenes.flatMap(s => [...narrationFiles(s.id), narrationWordsFile(s.id), takeFile(s.id), takesFile(s.id), join(dir,'scenes',s.id,'scene.html')]);
    for (const c of cuesOf(sb.scenes)) if (c.file) files.push(c.file);
    if (sb.music) files.push(noisePath(dir, sb.music));
    files.push(noisePath(dir, '.state/noise/soundtrack.json'), join(dir,'assets','narration.m4a'));
    const contextHash = noiseHash({editHash, sb, inputs:[...new Set(files)].map(f => [f,mediaHash(f)])});
    return {supported:true, scene:id, list, take, meta, audio, source, sourceHash, editHash, contextHash};
  }
  function inspectNoise(id) {
    const input = noiseInput(id);
    if (!input.supported) return input;
    const {take, audio, editHash, contextHash} = input, state = noiseState(id);
    const mode = take.noiseMode ?? 'gentle';
    const pending = state.preview?.contextHash === contextHash && state.preview?.editHash === editHash ? state.preview : null;
    const undo = state.undo?.editHash === editHash && state.undo?.selectedHash === mediaHash(audio) ? state.undo : null;
    return {supported:true, scene:id, take:take.n, contextHash, mode, defaultTreatment:take.noiseMode == null,
      segments:segmentsOf(take), original:{url:rel(join(dir,take.file)), sha256:input.sourceHash, label:'Original recording · full take, unedited'},
      current:{url:rel(audio)+'?noise='+mediaHash(audio), label:`Current selected audio · ${mode === 'off' ? 'cleanup off' : 'gentle cleanup'}`},
      preview:pending && {token:pending.token, mode:pending.mode, url:rel(join(dir,pending.path)), beforeUrl:rel(join(dir,pending.before)), offUrl:rel(join(dir,pending.off)), samples:pending.samples, rate:48000},
      previewStale:!!state.preview && !pending, canRevert:!!undo, revertMode:undo?.mode ?? null,
      limits:'Gentle uses the existing 80 Hz high-pass and adaptive 10 dB denoise. Off uses the same edit and fades without cleanup. Compare by ear; speech and transient noise can also change. Revert restores the previous audio for this take and these cuts only.'};
  }
  const wavSamples = async file => {
    const info = JSON.parse(await exec('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=duration_ts,time_base,sample_rate','-of','json',file])).streams[0];
    const [a,b] = info.time_base.split('/').map(Number);
    if (+info.sample_rate !== 48000) throw new Error('Choose the recorded take again to create 48 kHz narration before cleanup.');
    return Math.round(info.duration_ts*a/b*48000);
  };
  const previewNoise = (id, b) => locked(`takes:${id}`, async () => {
    const input = noiseInput(id);
    if (!input.supported) throw new Error(input.reason);
    if (b.contextHash !== input.contextHash) throw new Error('Recording or edit changed. Inspect cleanup again.');
    if (!['gentle','off'].includes(b.mode)) throw new Error('Cleanup mode must be gentle or off.');
    const token = randomUUID(), base = `assets/noise/${id}/${token}`;
    const target = name => noisePath(dir, `${base}/${name}.wav`);
    mkdirSync(noisePath(dir,base), {recursive:true});
    try {
      copyFileSync(input.audio,target('before'));
      const spec = {segments:segmentsOf(input.take),floorDb:input.take.level?.floorDb,mutes:input.take.mutes,exactRanges:input.take.exactRanges};
      await cutNarration(input.source,{...spec,mode:'off'},target('off'));
      if (b.mode === 'gentle') await cutNarration(input.source,{...spec,mode:'gentle'},target('preview'));
      else copyFileSync(target('off'),target('preview'));
      const samples = await wavSamples(input.audio);
      if (await wavSamples(target('preview')) !== samples || await wavSamples(target('off')) !== samples) throw new Error('This older edit has a different sample count. Choose the take again before preparing cleanup. Selected audio has not changed.');
      if (noiseInput(id).contextHash !== input.contextHash) throw new Error('Recording or edit changed during preparation. Inspect cleanup again.');
      const state = noiseState(id);
      state.preview = {token,contextHash:input.contextHash,editHash:input.editHash,mode:b.mode,path:`${base}/preview.wav`,before:`${base}/before.wav`,off:`${base}/off.wav`,samples,sha256:mediaHash(target('preview'))};
      noiseWrite(noiseStateFile(id),state);
      return inspectNoise(id);
    } catch(e) { rmSync(noisePath(dir,base),{recursive:true,force:true}); throw e; }
  });
  // Lock order is soundtrack -> take, also used by build_soundtrack's camera recuts.
  // The preparation branch below never commits project history, recuts cameras or takes locks.
  const keepNoise = (id,b) => locked(':soundtrack', () => locked(`takes:${id}`, () => selectNoise(id,b,false)));
  const revertNoise = (id,b) => locked(':soundtrack', () => locked(`takes:${id}`, () => selectNoise(id,b,true)));
  async function selectNoise(id,b,revert) {
    const input = noiseInput(id), state = noiseState(id);
    if (!input.supported) throw new Error(input.reason);
    if (b.contextHash !== input.contextHash) throw new Error('Recording or edit changed. Inspect cleanup again.');
    let selected, mode;
    if (revert) {
      if (!state.undo || state.undo.editHash !== input.editHash || state.undo.selectedHash !== mediaHash(input.audio)) throw new Error('No prior cleanup for this take and these cuts.');
      selected = state.undo.path; mode = state.undo.mode;
      if (mediaHash(noisePath(dir,selected)) !== state.undo.sha256) throw new Error('The prior audio is missing or changed. Restore it from your project backup.');
    } else {
      const p = state.preview;
      if (!p || p.token !== b.token || p.contextHash !== input.contextHash || p.editHash !== input.editHash) throw new Error('Cleanup preview expired. Prepare a new preview.');
      selected = p.path; mode = p.mode;
      if (mediaHash(noisePath(dir,selected)) !== p.sha256) throw new Error('Cleanup preview audio changed. Prepare a new preview.');
    }
    const base = `assets/noise/${id}/${randomUUID()}`;
    mkdirSync(noisePath(dir,base),{recursive:true});
    const mix = `${base}/soundtrack.m4a`, previous = `${base}/previous.wav`;
    copyFileSync(input.audio,noisePath(dir,previous));
    const settings = noiseJson(noisePath(dir,'.state/noise/soundtrack.json'),{loudness:-16});
    await buildSoundtrackNow(settings,{scene:id,audio:noisePath(dir,selected),output:noisePath(dir,mix)});
    // Other paths need not share our lock: compare every mix input after the asynchronous work.
    if (noiseInput(id).contextHash !== input.contextHash) throw new Error('Video audio or timing changed during preparation. Nothing was selected. Inspect cleanup again.');
    const nextState = {...state,preview:null,undo:revert ? null : {editHash:input.editHash,mode:input.take.noiseMode ?? 'gentle',path:previous,sha256:mediaHash(noisePath(dir,previous)),selectedHash:mediaHash(noisePath(dir,selected))}};
    input.take.noiseMode = mode;
    const sb = storyboard(); sb.soundtrack = 'assets/narration.m4a';
    noiseWrite(noisePath(dir,`${base}/takes.json`),input.list);
    noiseWrite(noisePath(dir,`${base}/state.json`),nextState);
    const {themeCss,brandCss,...stored} = sb;
    noiseWrite(noisePath(dir,`${base}/storyboard.json`),stored);
    selectNoiseFiles(dir,[[input.audio.slice(dir.length+1),selected],['assets/narration.m4a',mix],
      [`assets/takes/${id}/takes.json`,`${base}/takes.json`],[`.state/noise/${id}.json`,`${base}/state.json`],['storyboard.json',`${base}/storyboard.json`]]);
    // Rebuild preview pages (including previously silent pages); retain .build/clips.
    clearGeneratedBuilds();
    emit('project');
    return inspectNoise(id);
  }

  async function reorder(order, b = {}) {
    await finishRangeHistory();
    const sb = storyboard();
    const ids = sb.scenes.map((s) => s.id);
    if (!Array.isArray(order) || order.length !== ids.length || !ids.every((i) => order.includes(i))) throw new Error(`order must list every scene once: ${ids.join(", ")}`);
    sb.scenes = order.map((i) => sb.scenes.find((s) => s.id === i));
    saveStoryboard(sb);
    return { version: await commitProjectFiles(b.note ?? "reorder scenes", b.model ?? "chat") };
  }

  async function removeScene(id, b = {}) {
    await finishRangeHistory();
    const sb = storyboard();
    if (!sb.scenes.some((s) => s.id === id)) throw new Error(`${id} is not a scene`);
    if (sb.scenes.length === 1) throw new Error("can't remove the last scene");
    sb.scenes = sb.scenes.filter((s) => s.id !== id); // the folder and its versions stay on disk
    saveStoryboard(sb);
    return { version: await commitProjectFiles(b.note ?? `remove scene ${id} (files kept)`, b.model ?? "chat") };
  }

  async function setTheme(css, b = {}) {
    await finishRangeHistory();
    if (typeof css !== "string") throw new Error("css is required");
    writeFileSync(join(dir, "theme.css"), css);
    return { version: await commitProjectFiles(b.note ?? "theme.css", b.model ?? "chat") };
  }

  async function setDesign(markdown, b = {}) {
    await finishRangeHistory();
    if (typeof markdown !== "string") throw new Error("markdown is required");
    writeFileSync(join(dir, "frame.md"), markdown);
    return { version: await commitProjectFiles(b.note ?? "design spec", b.model ?? "chat") };
  }

  async function sceneHtml(id, v) {
    await finishRangeHistory();
    mustScene(id);
    const html = v ? await history.fileAt(id, Number(v)) : readFileSync(join(dir, "scenes", id, "scene.html"), "utf8");
    return { id, version: v ? Number(v) : (await history.versions(id)).at(-1).v, html, pattern: pinnedPattern(html), style: pinnedStyle(html), texts: sceneTexts(html), subtitles: sceneSubtitles(html), motions:sceneMotion(html) };
  }

  // One write at a time per scene: the file write and its commit belong together, or two
  // concurrent writes commit one HTML under the other's name and lose the first.
  const locks = new Map();
  const locked = (key, fn) => {
    const guarded = async () => {await finishRangeHistory(); return fn();};
    const run = (locks.get(key) ?? Promise.resolve()).then(guarded, guarded);
    locks.set(key, run.catch(() => {}));
    return run;
  };

  // Every write is a version. via records the channel: webmcp, page-js, mcp or api.
  const writeSceneHtml = (id, b, via) => locked(id, () => writeSceneHtmlNow(id, b, via));
  async function writeSceneHtmlNow(id, b, via, styleChange = false, textChange = false, motionChange = false, subtitleChange = false) {
    mustScene(id);
    if (typeof b.html !== "string" || !b.html.includes(`data-composition-id="${id}"`)) throw new Error(`html must keep the root data-composition-id="${id}"`);
    b = { ...b, html: withPattern(b.html, pinnedPattern(readFileSync(join(dir, "scenes", id, "scene.html"), "utf8"))) };
    // Ordinary content edits cannot accidentally drop or upgrade the selected style.
    if (!styleChange) b = { ...b, html: withStyle(b.html, pinnedStyle(readFileSync(join(dir, "scenes", id, "scene.html"), "utf8"))) };
    if (!textChange) b = { ...b, html: withTexts(b.html, id, validateTexts(sceneTexts(readFileSync(join(dir, "scenes", id, "scene.html"), "utf8")), mustScene(id).duration)) };
    if (!motionChange) b = {...b,html:withMotion(b.html,id,sceneMotion(readFileSync(join(dir,"scenes",id,"scene.html"),"utf8")))};
    if (!subtitleChange) b = {...b, html:preserveSubtitles(b.html,readFileSync(join(dir,"scenes",id,"scene.html"),"utf8"),id,mustScene(id).duration)};
    validateSubtitles(sceneSubtitles(b.html),mustScene(id).duration);
    validateMotion(sceneMotion(b.html),mustScene(id).duration);
    if (sceneMotion(b.html).length) await validateMotionHtml(id,b.html);
    if (b.expectedMotionContext && b.expectedMotionContext!==motionContext(id)) throw new Error('Scene or timing changed during validation. Refresh motion controls with get_scene_motion and try again.');
    if(b.expectedSubtitleContext && b.expectedSubtitleContext!==subtitleInfoNow(id).contextHash) throw new Error("Scene or narration changed during caption validation. Reopen Captions and try again.");
    writeFileSync(join(dir, "scenes", id, "scene.html"), b.html);
    const agent = b.model || b.agent || "browser agent";
    const st = sceneState(id);
    const pend = st.comments.filter((c) => c.status === "pending" && (!b.resolves || b.resolves.includes(c.id)));
    const v = await history.commitScene(id, `${agent}: ${(b.note || pend[0]?.text || "edit").slice(0, 60)}`, agent);
    if (v) {
      for (const c of pend) Object.assign(c, { status: "sent", sentAt: new Date().toISOString(), result: v });
      st.versions[v] = { agent, via, comments: pend.map((c) => c.id), note: b.note, at: new Date().toISOString() };
      saveSceneState(id, st);
      logChat(id, { role: "system", text: `${agent} saved v${v}${b.note ? `: ${b.note}` : ""}.` });
      metric({ kind: "agent-write", scene: id, agent, via, newVersion: v, comments: pend.length });
      emit("project");
      makeVersionStills(id, v).then(() => emit("project"));
    }
    if (!v && b.resolves?.length) {
      const latest = (await history.versions(id)).at(-1).v;
      if (pend.length) {
        for (const c of pend) Object.assign(c, { status: "sent", sentAt: new Date().toISOString(), result: latest });
        saveSceneState(id, st);
        logChat(id, { role: "system", text: `${agent} resolved ${pend.length} comment${pend.length === 1 ? "" : "s"} on v${latest}, html unchanged.` });
        metric({ kind: "agent-write", scene: id, agent, via, newVersion: null, comments: pend.length, unchanged: true });
        emit("project");
      }
      return { version: latest, unchanged: true, resolved: pend.map((c) => c.id) };
    }
    return { version: v, unchanged: !v, resolved: v ? pend.map((c) => c.id) : [] };
  }

  function motionTiming(sc, items) {
    const words=readJson(narrationWordsFile(sc.id),[]);
    return items.map(item=>({id:item.id,...resolveMotionTime(item,sc.duration,(spec,fallback)=>anchorCore.at(words,sc.narrationLead ?? .35,spec,fallback))}));
  }
  function motionContext(id) {
    return createHash("sha256").update(JSON.stringify([readFileSync(join(dir,"scenes",id,"scene.html"),"utf8"),storyboard(),readIf(narrationWordsFile(id))])).digest("hex");
  }
  async function motionPage(id,html) {
    const name=join(dir,".build",`motion-check-${randomUUID()}`);
    busyBuilds.add(name);
    try { return await inspectMotionPage(buildScene(dir,storyboard(),id,html,name),id,size()); }
    finally { busyBuilds.delete(name); rmSync(name,{recursive:true,force:true}); }
  }
  async function validateMotionHtml(id,html) {
    const r=await motionPage(id,html);
    if (r.errors.length) throw new Error(`Motion conflict: ${r.errors.join("; ")} Restore the target marker or remove_motion before editing it.`);
    return r;
  }
  const sceneMotionInfo = id => locked(id,()=>motionInfoNow(id));
  async function motionInfoNow(id) {
    const sc=mustScene(id);
    await commitManualEdits(id);
    const data=await sceneHtml(id), sb=storyboard();
    const page=await motionPage(id,data.html);
    const index=sb.scenes.findIndex(s=>s.id===id);
    return {scene:id,title:sc.title,version:data.version,versions:await history.versions(id),contextHash:motionContext(id),duration:sc.duration,narration:sc.narration,narrationLead:sc.narrationLead ?? .35,words:readJson(narrationWordsFile(id),[]),items:data.motions,timing:motionTiming(sc,data.motions),...page,transition:{first:index===0,current:sc.transitionIn ?? null,effective:index===0?null:{type:sc.transitionIn?.type==='cut'?'cut':'dissolve',duration:fadeIn(sc,index)},undoCount:(sc.transitionUndo ?? []).length,selection:sc.transitionChoice ?? null},history:"Motion: scene versions (content, style and text restore together). Transition: storyboard/project history; undo_transition reverts only the selected boundary, reset_transition uses the default dissolve. Scene restore does not restore transitions."};
  }
  async function checkMotionContext(id,baseVersion,contextHash) {
    mustScene(id);
    await commitManualEdits(id);
    const latest=(await history.versions(id)).at(-1).v;
    if ((baseVersion!==undefined && baseVersion!==latest) || (contextHash!==undefined && contextHash!==motionContext(id))) throw new Error('Scene or timing changed. Refresh motion controls with get_scene_motion and try again.');
    return latest;
  }
  const applyMotion = (id,b,via) => locked(id,async()=> {
    const latest=await checkMotionContext(id,b.baseVersion,b.contextHash);
    const effect=inspectMotion(b.motion);
    if (effect.kind!=='motion') throw new Error('Use apply_transition for cut or dissolve.');
    if ((b.version && b.version!==effect.version) || (b.contentHash && b.contentHash!==effect.contentHash)) throw new Error('This motion changed in the catalog. Inspect it again.');
    const html=readFileSync(join(dir,"scenes",id,"scene.html"),"utf8");
    const items=sceneMotion(html);
    const item={id:`motion-${randomUUID().slice(0,8)}`,target:b.target ?? 'scene',start:b.start ?? 0,duration:b.duration ?? effect.duration,...(b.anchor!==undefined?{anchor:b.anchor}:{}),effect:pinMotion(effect)};
    validateMotion([...items,item],mustScene(id).duration);
    const r=await writeSceneHtmlNow(id,{html:withMotion(html,id,[...items,item]),model:b.model,expectedMotionContext:b.contextHash,note:`${effect.title}: ${item.target}`,resolves:[]},via,false,false,true);
    return {scene:id,...r,version:r.version ?? latest,item,timing:motionTiming(mustScene(id),[item])[0],restore:'Remove this choice with remove_motion, or restore a scene version (also restores its authored content).'};
  });
  const removeMotion = (id,b,via) => locked(id,async()=> {
    const latest=await checkMotionContext(id,b.baseVersion,b.contextHash);
    const html=readFileSync(join(dir,"scenes",id,"scene.html"),"utf8"), items=sceneMotion(html);
    if (b.id!=='all' && !items.some(m=>m.id===b.id)) throw new Error('Motion choice no longer exists. Refresh motion controls.');
    const next=b.id==='all'?[]:items.filter(m=>m.id!==b.id);
    const r=await writeSceneHtmlNow(id,{html:withMotion(html,id,next),model:b.model,expectedMotionContext:b.contextHash,note:'motion removed',resolves:[]},via,false,false,true);
    return {scene:id,...r,version:r.version ?? latest,items:next,restore:'Scene versions restore motion with the content from that version.'};
  });
  // Scene ids start with a letter; reserve ':' for the shared boundary lock.
  const changeTransition = (id,b,action='apply') => locked(id,()=>locked(':transition',async()=> {
    await checkMotionContext(id,b.baseVersion,b.contextHash);
    const sb=storyboard(),index=sb.scenes.findIndex(s=>s.id===id),sc=sb.scenes[index];
    if (!index) throw new Error('The first scene has no incoming boundary. Choose another scene.');
    const undo=sc.transitionUndo ?? [], before={transitionIn:sc.transitionIn ?? null,choice:sc.transitionChoice ?? null};
    let next;
    if (action==='undo') {
      if (!undo.length) throw new Error('No transition change to undo for this scene.');
      next=undo.pop();
    } else {
      if (action==='reset') next={transitionIn:null,choice:null};
      else {
        const p=inspectMotion(b.transition);
        if (p.kind!=='transition') throw new Error('Transition: cut or dissolve.');
        if ((b.version && b.version!==p.version) || (b.contentHash && b.contentHash!==p.contentHash)) throw new Error('This transition changed in the catalog. Inspect it again.');
        const duration=b.duration ?? p.duration;
        if (p.id==='dissolve' && (!Number.isFinite(duration) || duration<.05 || duration>Math.min(5,sc.duration))) throw new Error(`Dissolve duration: 0.05–${Math.min(5,sc.duration)} s.`);
        next={transitionIn:p.id==='cut'?{type:'cut'}:{type:'dissolve',duration},choice:p};
      }
      if (JSON.stringify(before)===JSON.stringify(next)) return {scene:id,unchanged:true};
      undo.push(before);if(undo.length>10) undo.shift();
    }
    sc.transitionIn=next.transitionIn;sc.transitionChoice=next.choice;sc.transitionUndo=undo;
    saveStoryboard(sb);
    const version=await commitProjectFiles(`${action} transition: ${id}`,b.model ?? 'Motion controls');
    return {scene:id,version,transitionIn:sc.transitionIn,undoCount:undo.length,history:'Saved in storyboard/project history. Undo transition reverts only this boundary (up to 10 changes). Reset restores the default 0.6 s dissolve. Scene HTML restore does not change transitions.'};
  }));

  function subtitleSource(id) {
    const sc=mustScene(id);
    const components={ words:subtitleHash(readIf(narrationWordsFile(id))), script:subtitleHash(sc.narration ?? ''), lead:sc.narrationLead ?? .35,
      audio:subtitleHash(narrationFiles(id).filter(existsSync).map(f=>[extname(f),mediaHash(f)])), take:subtitleHash(readIf(takeFile(id))) };
    return {derivationVersion:2, timing:'scene-local snapshot [start,end); narration-local words + lead exactly once', components, sourceHash:subtitleHash(components)};
  }
  function subtitleInfoNow(id,html=readFileSync(join(dir,'scenes',id,'scene.html'),'utf8')) {
    const sc=mustScene(id), snapshot=sceneSubtitles(html), source=subtitleSource(id);
    const staleReasons=snapshot ? Object.keys(source.components).filter(k=>source.components[k]!==snapshot.provenance.components[k]) : [];
    const words=readJson(narrationWordsFile(id),[]);
    return {scene:id,duration:sc.duration,snapshot,source,stale:staleReasons.length>0,staleReasons,canGenerate:Array.isArray(words)&&words.length>0,
      prerequisite:'Timed narration words are required. Add word timings with set_narration_words; captions never transcribe audio.',
      contextHash:subtitleHash({html,source,duration:sc.duration}),history:'Scene HTML versions restore captions, content, style, text and motion together. Source audio/transcripts are not restored.'};
  }
  async function sceneSubtitlesInfo(id,{version}={}) {
    await commitManualEdits(id);
    const latest=(await history.versions(id)).at(-1).v;
    const html=version ? await history.fileAt(id,version) : readFileSync(join(dir,'scenes',id,'scene.html'),'utf8');
    return {...subtitleInfoNow(id,html),version:version ?? latest,latest};
  }
  function checkSubtitlesContext(id,contextHash) {
    if(!contextHash || contextHash!==subtitleInfoNow(id).contextHash) throw new Error('Scene, captions or narration source changed. Reopen Captions (get_scene_subtitles) and review before saving.');
  }
  async function generateSubtitles(id,{contextHash}) {
    checkSubtitlesContext(id,contextHash);
    const sc=mustScene(id), source=subtitleSource(id), previous=sceneSubtitles(readFileSync(join(dir,'scenes',id,'scene.html'),'utf8'));
    const {cues,inferences}=deriveCaptionDraft(readJson(narrationWordsFile(id),[]),source.components.lead,sc.duration);
    return {scene:id,contextHash,draft:pinSubtitles(cues,sc.duration,previous?.style.id ?? 'dark',{...source,derivationNotes:inferences},previous),persisted:false};
  }
  const setSubtitles=(id,b,via='api')=>locked(id,async()=>{
    await commitManualEdits(id);checkSubtitlesContext(id,b.contextHash);
    const sc=mustScene(id), html=readFileSync(join(dir,'scenes',id,'scene.html'),'utf8'), previous=sceneSubtitles(html), source=subtitleSource(id);
    if(b.regenerate && b.sourceHash!==source.sourceHash) throw new Error('Generated caption source changed. Generate a fresh draft before saving.');
    if(!previous && b.cues?.length && b.sourceHash!==source.sourceHash) throw new Error('Generate captions from the current timed words before saving.');
    const provenance=b.regenerate || !previous ? {...source,derivationNotes:b.cues?.length ? deriveCaptionDraft(readJson(narrationWordsFile(id),[]),source.components.lead,sc.duration).inferences : []} : previous.provenance;
    const snapshot=pinSubtitles(b.cues,sc.duration,b.style ?? previous?.style.id ?? 'dark',provenance,previous);
    const expected=subtitleInfoNow(id).contextHash;
    const result=await writeSceneHtmlNow(id,{html:withSubtitles(html,id,snapshot),model:b.model ?? 'Caption controls',note:snapshot.cues.length?'captions':'captions removed',resolves:[],expectedSubtitleContext:expected},via,false,false,false,true);
    return {...result,...await sceneSubtitlesInfo(id)};
  });

  // Replace the small list atomically. A page draft carries a base version so a stale
  // form cannot overwrite an agent edit, restore, or a different browser's changes.
  const setTexts = (id, { items, baseVersion, model = "Text controls" }, via = "api") => locked(id, async () => {
    const sc = mustScene(id);
    const texts = validateTexts(items, sc.duration);
    await commitManualEdits(id);
    const latest = (await history.versions(id)).at(-1).v;
    if (baseVersion !== undefined && baseVersion !== latest) throw new Error(`Scene changed to v${latest}. Reopen Text on screen and try again.`);
    const html = readFileSync(join(dir, "scenes", id, "scene.html"), "utf8");
    const result = await writeSceneHtmlNow(id, { html: withTexts(html, id, texts), model, note: texts.length ? "text on screen" : "text removed", resolves: [] }, via, false, true);
    return { scene: id, ...result, version: result.version ?? latest, duration: sc.duration, texts, timing: "Scene seconds; visible at start, hidden at end. Restore a scene version to recover its text and authored content." };
  });

  // Use the same scene locks and history as authored HTML. Preserve manual edits before
  // the treatment changes; do not resolve review comments as a side effect of a style choice.
  async function setStyle(style, { scope = "scene", scene: id, model = "chat" } = {}, via = "api") {
    if (!["scene", "video"].includes(scope)) throw new Error("scope: scene or video");
    const ids = scope === "video" ? storyboard().scenes.map((s) => s.id) : [mustScene(id).id];
    if (!ids.length) throw new Error("The video has no scenes");
    const apply = async () => {
      // Validate every target before the first change. The locks keep concurrent HTML writes
      // out while each scene gets its own recoverable history version.
      const originals = ids.map((sid) => {
        const html = readFileSync(join(dir, "scenes", sid, "scene.html"), "utf8");
        if (style && !/<\/template>\s*$/.test(withoutStyle(html))) throw new Error(`${sid}: scene must end with </template> to apply a style`);
        if (!html.includes(`data-composition-id="${sid}"`)) throw new Error(`${sid}: missing scene root`);
        return { sid, html, before: pinnedStyle(html) };
      });
      const results = [];
      for (const { sid, html, before } of originals) {
        await commitManualEdits(sid);
        const result = await writeSceneHtmlNow(sid, { html: withStyle(html, style), model, note: style ? `style: ${style.title} ${style.version}` : "style removed", resolves: [] }, via, true);
        results.push({ scene: sid, before, style, ...result });
      }
      return { scope, scenes: results, restore: "Restore a scene version to recover its previous style and content." };
    };
    const lockIds = [...ids].sort();
    const lockTargets = (i) => i === lockIds.length ? apply() : locked(lockIds[i], () => lockTargets(i + 1));
    return lockTargets(0);
  }

  // Stills of a scene. With times: a fresh snapshot of what is on disk, into .preview.
  // Without: the latest version's five stills (a disk edit becomes a version first).
  async function stills(id, times, version) {
    const sc = mustScene(id);
    if (!times?.length) {
      if (!version) await commitManualEdits(id);
      const v = version ?? (await history.versions(id)).at(-1).v;
      await makeVersionStills(id, v);
      stillsListed.delete(stillsDir(id, v)); // an agent asking for stills reads the folder
      return { scene: id, version: v, stills: listStills(id, v), systemFonts: fontsOf(id, v), layoutWarnings: layoutOf(id, v) };
    }
    // One preview snapshot per scene at a time: two get_stills calls rebuilt .preview/build under
    // a page that was still loading it.
    return locked(`preview:${id}`, async () => {
      const sceneDir = join(dir, "scenes", sc.id);
      const build = buildScene(dir, storyboard(), sc.id, readFileSync(join(sceneDir, "scene.html"), "utf8"), join(sceneDir, ".preview", "build"));
      const out = join(sceneDir, ".preview", "stills");
      rmSync(out, { recursive: true, force: true });
      const shots = (await snapshot(build, times, out, size())).map((s) => ({ t: s.t, file: s.file, url: rel(s.file) }));
      return { scene: id, version: null, stills: shots, systemFonts: readJson(join(out, "fonts.json"), null)?.system ?? null, layoutWarnings: readJson(join(out, "layout.json"), null)?.issues ?? null };
    });
  }

  // The build a look at a scene uses: a version's, or with no version what is on disk now
  // (in .preview, so it never disturbs a version's stills).
  async function lookBuild(id, version) {
    const sc = mustScene(id);
    if (version) {
      if (!(await history.versions(id)).some((x) => x.v === version)) throw new Error(`${id} has no v${version}`);
      return sceneBuild(id, version);
    }
    const sceneDir = join(dir, "scenes", sc.id);
    return buildScene(dir, storyboard(), sc.id, readFileSync(join(sceneDir, "scene.html"), "utf8"), join(sceneDir, ".preview", "look"));
  }

  // A contact sheet of a scene (lib/render.mjs sheet): count frames spread over the scene, or
  // the given times. A version's sheet is kept next to its stills.
  async function contactSheet(id, { count = 12, times, version } = {}) {
    const sc = mustScene(id);
    count = Math.max(2, Math.min(24, Math.round(Number(count) || 12)));
    const ts = times?.length ? times.map(Number).filter((t) => t >= 0 && t <= sc.duration) : sheetTimes(sc.duration, count);
    if (!ts.length) throw new Error(`times must be scene seconds from 0 to ${sc.duration}`);
    if (version && !times?.length) {
      const file = join(stillsDir(id, version), `sheet-${count}.jpg`);
      if (!existsSync(file)) await locked(`preview:${id}`, async () => sheet(await lookBuild(id, version), ts, file, size()));
      return { scene: id, version, times: ts, file, url: rel(file) };
    }
    return locked(`preview:${id}`, async () => {
      const file = join(dir, "scenes", sc.id, ".preview", "sheet.jpg");
      await sheet(await lookBuild(id, version), ts, file, size());
      return { scene: id, version: version ?? null, times: ts, file, url: rel(file) };
    });
  }

  // What is where at one time of a scene, and the layout check there (lib/probe.mjs). region
  // ({ x, y, w, h } as fractions of the frame) narrows it to the elements under that box.
  async function inspectScene(id, { t, region, version } = {}) {
    const sc = mustScene(id);
    t = Number(t);
    if (!(t >= 0 && t <= sc.duration)) throw new Error(`t must be scene seconds from 0 to ${sc.duration}`);
    const r = await locked(`preview:${id}`, async () => inspectAt(await lookBuild(id, version), t, size(), { region }));
    return { scene: id, version: version ?? null, ...r };
  }

  // by is the person who wrote it and byId their id on the people list, both set by the
  // server (the logged-in person, or the page's reviewer); an agent's add_comment has none.
  async function addComment(id, b, by = null, byId = null) {
    mustScene(id);
    const version = b.version ?? (await history.versions(id)).at(-1).v;
    const st = sceneState(id);
    const c = { id: randomUUID().slice(0, 8), version, t: Number(b.t) || 0, region: b.region ?? null, text: String(b.text ?? "").trim(), ...(by ? { by } : {}), ...(byId ? { byId } : {}), status: "pending", createdAt: new Date().toISOString() };
    if (!c.text) throw new Error("text is required");
    if (c.text.length > 4000) throw new Error("A comment is 4000 characters at most.");
    st.comments.push(c);
    saveSceneState(id, st);
    makeCommentStill(id, c).then(() => emit("project"), () => {});
    emit("project");
    return c;
  }

  // onlyBy { id }: remove it only when that person wrote it (a commenter). A comment without
  // byId (from before the people list, or an agent's) is not theirs, whatever its name says.
  function deleteComment(id, cid, onlyBy = null) {
    const st = sceneState(id);
    const c = st.comments.find((c) => c.id === cid && c.status === "pending");
    if (c && onlyBy && (!c.byId || c.byId !== onlyBy.id)) throw new Error("You can only remove your own comments.");
    st.comments = st.comments.filter((x) => x !== c);
    saveSceneState(id, st);
    emit("project");
    return { ok: true };
  }


  const restore = (id, from, expected = {}) => locked(id, async () => {
    if (expected.baseVersion!==undefined || expected.contextHash!==undefined) await checkMotionContext(id,expected.baseVersion,expected.contextHash);
    return restoreNow(id,from);
  });
  async function restoreNow(id, from) {
    mustScene(id);
    validateSubtitles(sceneSubtitles(await history.fileAt(id,Number(from))),mustScene(id).duration);
    validateTexts(sceneTexts(await history.fileAt(id, Number(from))), mustScene(id).duration);
    validateMotion(sceneMotion(await history.fileAt(id,Number(from))),mustScene(id).duration);
    const v = await history.restore(id, from, reviewer);
    const st = sceneState(id);
    if (v) st.versions[v] = { agent: "restore", from, at: new Date().toISOString() };
    saveSceneState(id, st);
    logChat(id, { role: "system", text: v ? `Restored v${from} as v${v}.` : `v${from} is already what is on disk.` });
    metric({ kind: "restore", scene: id, from, newVersion: v });
    if (v) makeVersionStills(id, v).then(() => emit("project"));
    emit("project");
    return { v };
  }

  // ---------- previews for the page ----------
  async function sceneBuildUrl(id, v) {
    await finishRangeHistory();
    if (v === "disk") {
      buildScene(dir, storyboard(), id, readFileSync(join(dir, "scenes", id, "scene.html"), "utf8"), `${id}-disk`);
      return { url: rel(join(dir, ".build", `${id}-disk`, "index.html")) + `?ts=${Date.now()}` };
    }
    const out = await sceneBuild(id, Number(v));
    const pinned = out.endsWith("-pinned");
    return { url: rel(join(out, "index.html")), duration: pinned ? (await pinnedMedia(id, Number(v))).duration : mustScene(id).duration, pinned };
  }

  async function wholeBuildUrl() {
    await commitManualEdits();
    const { map, picked } = await wholeHtml();
    buildWhole(dir, storyboard(), map, "whole");
    return { url: rel(join(dir, ".build", "whole", "index.html")) + `?ts=${Date.now()}`, picked };
  }

  // Posters for the filmstrip: stills for every scene's latest version. Runs in the
  // background after open; cached stills make it a no-op.
  async function warm() {
    await commitManualEdits();
    for (const s of storyboard().scenes) {
      const vs = await history.versions(s.id);
      await makeVersionStills(s.id, vs.at(-1).v);
    }
    // the narration lengths view() shows, so the first page load after a restart does not probe them
    for (const s of storyboard().scenes) await narrationAudio(s.id).catch(() => {});
    emit("project");
  }

  return {
    project, video, name, dir, rendersDir, storyboard, history, chat, view, rules, files, brandChanged, listScenes, pending, cards, changeCards, references, changeReferences,
    inspectRanges, previewRange, applyRange, undoRange, inspectNoise, previewNoise, keepNoise, revertNoise, setMeta, createScene, instantiatePattern, updateScene, narrationAudio, narrationState, setNarrationAudio, removeNarrationAudio, setNarrationWords, removeNarrationWords, fitScenesToNarration, buildSoundtrack, addTake, chooseTake, keepTake, deleteTakes, listTakes, recutCams, reorder, removeScene, setTheme, setDesign,
    sceneHtml, writeSceneHtml, sceneSubtitlesInfo, generateSubtitles, setSubtitles, sceneMotionInfo, applyMotion, removeMotion, changeTransition, setTexts, setStyle, stills, contactSheet, inspectScene, addComment, deleteComment, restore,
    render, getRender, deleteRenders, pruneVideo, sceneBuildUrl, wholeBuildUrl, commitManualEdits, warm, clipKey,
  };
}
