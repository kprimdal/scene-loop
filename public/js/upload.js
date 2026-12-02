// Upload files: a zip or several files into the open video's assets/<folder>/, through
// POST /api/assets/upload (lib/uploads.mjs). A zip is one request; other files go one by one
// with their name. The answer lists what was written, skipped and rejected.
import { $, h, toast, bytes } from "./util.js";
import { S } from "./state.js";

let picked = [];

function open() {
  picked = [];
  $("#upForm").elements.files.value = "";
  $("#upPicked").textContent = $("#upState").textContent = "";
  $("#upResult").replaceChildren();
  $("#upDrawer").hidden = $("#drawerShade").hidden = false;
}
const close = () => ($("#upDrawer").hidden = $("#drawerShade").hidden = true);

function pick(files) {
  picked = [...files];
  const total = picked.reduce((s, f) => s + f.size, 0);
  $("#upPicked").textContent = picked.length ? `${picked.length === 1 ? picked[0].name : `${picked.length} files`}, ${bytes(total)}` : "";
}

async function send(file, { folder, overwrite }) {
  const zip = /\.zip$/i.test(file.name);
  const q = new URLSearchParams({ project: S.project ?? "", video: S.video ?? "", folder, ...(overwrite ? { overwrite: "1" } : {}), ...(zip ? {} : { name: file.name }) });
  const r = await fetch(`/api/assets/upload?${q}`, { method: "POST", headers: { "Content-Type": zip ? "application/zip" : file.type || "application/octet-stream" }, body: file });
  const j = await r.json().catch(() => ({ error: r.statusText }));
  if (!r.ok) throw new Error(`${file.name}: ${j.error ?? r.statusText}`);
  return j;
}

const list = (cls, title, items, why) =>
  items.length ? h("div", { class: cls }, h("h4", {}, `${title} (${items.length})`), h("ul", {}, items.map((i) => h("li", {}, h("code", {}, i.path), i.bytes != null ? h("span", {}, bytes(i.bytes)) : null, why ? h("span", { class: "why" }, i.reason) : null)))) : null;

async function upload() {
  const f = $("#upForm").elements;
  const folder = f.folder.value.trim() || "slides";
  if (!picked.length) return ($("#upState").textContent = "Pick a zip or some files first.");
  $("#upSave").disabled = true;
  const all = { written: [], skipped: [], rejected: [] };
  let stripped = null;
  try {
    for (const [i, file] of picked.entries()) {
      $("#upState").textContent = `Uploading ${picked.length > 1 ? `${i + 1} of ${picked.length}, ` : ""}${file.name} (${bytes(file.size)})…`;
      try {
        const r = await send(file, { folder, overwrite: f.overwrite.checked });
        for (const k of Object.keys(all)) all[k].push(...r[k]);
        stripped ??= r.stripped ?? null;
      } catch (e) {
        all.rejected.push({ path: file.name, reason: e.message.replace(`${file.name}: `, "") });
      }
    }
    $("#upState").textContent = `${all.written.length} written, ${all.skipped.length} skipped, ${all.rejected.length} rejected.`;
    $("#upResult").replaceChildren(
      ...[
        stripped && h("div", { class: "muted small" }, `The zip's top folder ${stripped} was dropped.`),
        list("written", `Written to assets/${folder}`, all.written),
        list("skipped", "Skipped", all.skipped, true),
        list("rejected", "Rejected", all.rejected, true),
      ].filter(Boolean),
    );
    if (all.written.length) toast(`${all.written.length} file${all.written.length === 1 ? "" : "s"} in assets/${folder}.`);
    picked = [];
    f.files.value = "";
    $("#upPicked").textContent = "";
  } finally {
    $("#upSave").disabled = false;
  }
}

$("#uploadBtn").onclick = open;
$("#upClose").onclick = $("#upCancel").onclick = close;
$("#drawerShade").addEventListener("click", () => !$("#upDrawer").hidden && close());
$("#upDrawer").addEventListener("keydown", (e) => e.key === "Escape" && close());
$("#upSave").onclick = upload;
$("#upForm").addEventListener("submit", (e) => e.preventDefault());
$("#upForm").elements.files.addEventListener("change", (e) => pick(e.target.files));
const drop = $("#upDrop");
drop.addEventListener("dragover", (e) => (e.preventDefault(), drop.classList.add("drop")));
drop.addEventListener("dragleave", () => drop.classList.remove("drop"));
drop.addEventListener("drop", (e) => {
  e.preventDefault();
  drop.classList.remove("drop");
  pick(e.dataTransfer.files);
});
