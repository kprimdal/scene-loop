// MCP tool annotations: every tool says whether it only reads, and a write says whether it is
// destructive. The read-only set is checked against a real server: calling every read-only tool
// leaves the project as it was (derived caches in .build, .preview and .state/stills aside, and the
// version history unchanged). Runs the server on a scratch copy of the template; needs git.
// Stills and get_scene_motion need Chrome; without it they answer with an error, which also writes
// nothing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { TEMPLATE_DIR } from "../lib/projects.mjs";
import { toolList, READ_ONLY_TOOLS, DESTRUCTIVE_TOOLS, TOOLS } from "../lib/tools.mjs";

const SERVER = join(import.meta.dirname, "..", "server.mjs");
// Derived caches: builds, the preview stills of a scene, and stills and contact sheets in .state/stills.
// The rest of .state (comments, version notes) is data. .history is compared by its commits.
const CACHES = new Set([".build", ".preview", ".history"]);
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let root, proc, base;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "sl-annotations-"));
  cpSync(TEMPLATE_DIR, join(root, "film"), { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER, root, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => String(d).includes("MCP:") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => {
  proc?.kill();
  rmSync(root, { recursive: true, force: true });
});

// Every file outside the caches with its hash, and every history's commits.
function snapshot() {
  const files = {}, histories = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (n === ".history") histories[relative(root, p)] = execFileSync("git", ["--git-dir", p, "rev-list", "--all"], { encoding: "utf8" });
      if (CACHES.has(n) || (n === "stills" && d.endsWith(".state"))) continue;
      if (statSync(p).isDirectory()) walk(p);
      else files[relative(root, p)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(root);
  return { files, histories };
}

let nextId = 1;
async function call(name, args = {}) {
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }) });
  const j = await r.json();
  const text = j.result.content.find((c) => c.type === "text")?.text;
  return j.result.isError ? { error: text } : { data: JSON.parse(text) };
}

test("every tool has annotations: readOnlyHint, and destructiveHint on the writes", async () => {
  const names = new Set(TOOLS.map((t) => t.name));
  for (const n of [...READ_ONLY_TOOLS, ...DESTRUCTIVE_TOOLS]) assert.ok(names.has(n), `${n} is not a tool`);
  for (const n of READ_ONLY_TOOLS) assert.ok(!DESTRUCTIVE_TOOLS.has(n), `${n} is both`);
  const r = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }) });
  const { tools } = (await r.json()).result;
  assert.equal(tools.length, toolList("mcp").length);
  for (const t of tools) {
    assert.equal(typeof t.annotations?.readOnlyHint, "boolean", t.name);
    if (!t.annotations.readOnlyHint) assert.equal(typeof t.annotations.destructiveHint, "boolean", t.name);
    if (/^(remove|delete)_/.test(t.name) || t.name === "prune_video") assert.equal(t.annotations.destructiveHint, true, t.name);
    if (/^(set|write|create|add|apply|render|build|cut|preview|keep|choose|restore|undo|attach|detach|transcribe|fit|instantiate|update|reorder|save|edit|use_library)_?/.test(t.name) && t.name !== "use_card_once") assert.equal(t.annotations.readOnlyHint, false, t.name);
  }
});

test("calling every read-only tool changes nothing in the project", async () => {
  const { data: projects } = await call("list_projects");
  const project = projects.projects?.[0]?.name ?? "film";
  const video = projects.projects?.[0]?.videos?.[0]?.name ?? "film";
  const pv = { project, video };
  const { data: listed } = await call("list_scenes", pv);
  const scene = listed.scenes[0].id;
  // The first open of a video records its files as the "import" version. That is the folder being
  // taken in, not a tool's write, so the snapshot starts after it.
  const before = snapshot();
  const { data: cards } = await call("list_cards");
  const card = cards.items.find((c) => ["technique", "workflow"].includes(c.kind))?.id ?? cards.items[0]?.id;
  const subs = await call("get_scene_subtitles", { ...pv, scene });
  const args = {
    show_scene: { scene }, get_scene_html: { scene }, get_scene_subtitles: { scene }, generate_scene_subtitles: { scene, contextHash: subs.data?.contextHash },
    get_stills: { scene, times: [0.5] }, inspect_scene: { scene, t: 0.5 }, inspect_recording_ranges: { scene }, inspect_noise_cleanup: { scene },
    get_scene_motion: { scene }, probe_media: { path: "assets/none.mp4" }, get_card: { card }, use_card_once: { card, project, video },
    inspect_reference: { reference: "none" }, get_video_files: { folder: "slides" },
  };
  const answered = [], errors = {};
  for (const name of READ_ONLY_TOOLS) {
    const r = await call(name, { ...pv, ...(args[name] ?? {}) });
    if (!r.error) answered.push(name);
    else errors[name] = r.error;
  }
  // The ones that need nothing but the template answer for real. (generate_scene_subtitles needs
  // timed words, so on the template it answers with an error, which also writes nothing.)
  for (const n of ["list_projects", "get_rules", "list_scenes", "get_scene_html", "get_scene_subtitles", "get_video_files", "get_render", "list_takes", "list_cards", "get_card", "use_card_once", "list_formats", "get_video_cards", "get_pending_comments", "list_references", "get_video_references", "inspect_recording_ranges", "inspect_noise_cleanup", "show_scene", "list_clips", "list_sources", "get_project_instructions"])
    assert.ok(answered.includes(n), `${n} answered with an error: ${errors[n]}`);
  const after = snapshot();
  assert.deepEqual(after.histories, before.histories);
  assert.deepEqual(after.files, before.files);

  // The check sees a write: a comment changes the project.
  assert.ok(!(await call("add_comment", { ...pv, scene, t: 1, text: "a write" })).error);
  assert.notDeepEqual(snapshot(), after);
});

test("preview_* tools are not read-only: they write candidates under assets/", () => {
  for (const t of toolList("mcp").filter((t) => t.name.startsWith("preview_"))) assert.equal(t.annotations.readOnlyHint, false, t.name);
  assert.ok(existsSync(TEMPLATE_DIR));
});
