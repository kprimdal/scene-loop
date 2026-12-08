// duplicate_video: a copy under a new name with the files and versions, without the reviews.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRegistry } from "../lib/projects.mjs";
import { callTool } from "../lib/tools.mjs";

const root = mkdtempSync(join(tmpdir(), "sl-dup-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("duplicate_video copies scenes, assets and versions; comments, chats and renders stay", async () => {
  const registry = createRegistry(root, { reviewer: "Test", emit: () => {} });
  await registry.create("proj", { title: "Proj" });
  await registry.setBrand("proj", { css: ":root { --brand-ink: #111; }", model: "test" });
  await registry.createVideo("proj", "orig", { title: "Original" });
  const v = await registry.get("proj", "orig");
  const html = readFileSync(join(v.dir, "scenes", "s01-intro", "scene.html"), "utf8");
  await v.writeSceneHtml("s01-intro", { html: html.replace("</template>", "<!-- second --></template>"), model: "test" }, "api");
  await v.addComment("s01-intro", { text: "too fast", t: 1 }, "Test");
  const put = (rel, text) => (mkdirSync(join(v.dir, rel, ".."), { recursive: true }), writeFileSync(join(v.dir, rel), text));
  put("assets/takes/s01-intro/1.webm", "take");
  put("assets/narration/s01-intro.words.json", "[]");
  put("renders/whole-1.mp4", "render");
  put(".build/clips/s01-intro.mp4", "clip");
  put(".state/project.json", JSON.stringify({ renders: [{ file: "whole-1.mp4" }] }));

  const r = await callTool("duplicate_video", { project: "proj", from: "orig", name: "copy" }, { registry, via: "api" });
  assert.equal(r.title, "Original (copy)");
  assert.deepEqual(r.scenes, ["s01-intro"]);
  const d = join(root, "proj", "videos", "copy");
  assert.equal(JSON.parse(readFileSync(join(d, "storyboard.json"), "utf8")).title, "Original (copy)");
  assert.equal(JSON.parse(readFileSync(join(v.dir, "storyboard.json"), "utf8")).title, "Original", "the original keeps its title");
  assert.equal(readFileSync(join(d, "assets/takes/s01-intro/1.webm"), "utf8"), "take");
  assert.ok(existsSync(join(d, "assets/narration/s01-intro.words.json")));
  for (const gone of ["renders/whole-1.mp4", ".build/clips", ".state/project.json", ".state/comments", ".state/chat/s01-intro.jsonl"]) assert.ok(!existsSync(join(d, gone)), `${gone} is not copied`);
  assert.ok(existsSync(join(v.dir, ".state/chat/s01-intro.jsonl")), "the original has a chat log to leave behind");
  const log = readFileSync(join(d, ".state/chat/_project.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).text);
  assert.deepEqual(log, [log.find((t) => /copy of orig/.test(t))], "the copy's log starts with the copy");
  assert.equal(readlinkSync(join(d, "assets", "brand")), readlinkSync(join(v.dir, "assets", "brand")), "the brand stays a relative link");
  assert.ok(lstatSync(join(d, "assets", "brand")).isSymbolicLink());

  const copy = await registry.get("proj", "copy");
  const [scene] = (await copy.view()).scenes;
  assert.deepEqual(scene.versions.map((x) => x.v), [1, 2], "the versions came along");
  assert.deepEqual(scene.comments ?? [], [], "the comments did not");
  assert.equal((await v.view()).scenes[0].comments.length, 1, "the original keeps its comment");
  assert.match(await copy.sceneHtml("s01-intro", 1).then((x) => x.html), /data-composition-id="s01-intro"/);

  // A write to the copy is a version of the copy only.
  await copy.writeSceneHtml("s01-intro", { html: html.replace("</template>", "<!-- third --></template>"), model: "test" }, "api");
  assert.deepEqual((await copy.view()).scenes[0].versions.map((x) => x.v), [1, 2, 3]);
  assert.deepEqual((await v.view()).scenes[0].versions.map((x) => x.v), [1, 2]);
  assert.doesNotMatch(readFileSync(join(v.dir, "scenes", "s01-intro", "scene.html"), "utf8"), /third/);

  const names = (await registry.list())[0].videos.map((x) => x.name);
  assert.deepEqual(names, ["copy", "orig"]);
});

test("duplicate_video refuses a name in use, a bad name and a missing video, and leaves nothing behind", async () => {
  const registry = createRegistry(root, { reviewer: "Test", emit: () => {} });
  await registry.create("p2", { title: "P2" });
  await registry.createVideo("p2", "a", { title: "A" });
  await registry.createVideo("p2", "b", { title: "B" });
  await assert.rejects(registry.duplicateVideo("p2", "a", "b"), /already exists/);
  await assert.rejects(registry.duplicateVideo("p2", "a", ".x"), /letters, digits/);
  await assert.rejects(registry.duplicateVideo("p2", "nope", "c"), /No video "nope"/);
  assert.ok(!existsSync(join(root, "p2", "videos", "c")));
  const r = await registry.duplicateVideo("p2", "a", "c", { title: "Danish cut" });
  assert.equal(r.title, "Danish cut");
});
