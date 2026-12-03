// An MCP gateway in front of scene-loop (SCENE_LOOP_GATEWAY_KEY): its HS256 assertion on /mcp,
// who it lets in (owners on the people list, bound to the Entra oid by email on first use), the
// checks on the assertion, and upload links under the gateway's address. Runs the server on a
// scratch copy of the template; needs git, not Chrome.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TEMPLATE_DIR } from "../lib/projects.mjs";
import { createPeople } from "../lib/people.mjs";
import { gatewayKeyOf } from "../lib/auth.mjs";

const SERVER = join(import.meta.dirname, "..", "server.mjs");
const KEY = randomBytes(32).toString("base64url");
const UB = "https://gateway.example/scene-loop";
const b64u = (b) => Buffer.from(b).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

// An assertion as the gateway signs it. over: claims to change; header, key: to break it.
function assertion(over = {}, { header = { alg: "HS256", typ: "JWT" }, key = KEY } = {}) {
  const iat = now();
  const claims = { iss: "test-gateway", aud: `${on.base}/mcp`, sub: "oid-owner", email: "owner@example.com", name: "Owner", iat, exp: iat + 60, ub: UB, ...over };
  const h = b64u(JSON.stringify(header));
  const p = b64u(JSON.stringify(claims));
  return `${h}.${p}.${b64u(createHmac("sha256", Buffer.from(key, "utf8")).update(`${h}.${p}`).digest())}`;
}

let root, root2;
const on = {}, off = {};
let ownerToken;
async function start(into, env, dir) {
  const port = await freePort();
  into.base = `http://127.0.0.1:${port}`;
  into.proc = spawn(process.execPath, [SERVER, dir, "--port", String(port), "--url", into.base], {
    env: { ...process.env, SCENE_LOOP_SECRET: "test-secret", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  into.proc.stderr.on("data", (d) => { log += d; });
  into.log = () => log;
  await new Promise((resolve, reject) => {
    into.proc.stdout.on("data", (d) => String(d).includes("Login on") && resolve());
    into.proc.on("exit", (c) => reject(new Error(`server exited ${c}: ${log}`)));
  });
}
before(async () => {
  root = mkdtempSync(join(tmpdir(), "sl-gateway-"));
  cpSync(TEMPLATE_DIR, join(root, "film"), { recursive: true });
  const people = createPeople(join(root, ".people.json"));
  const owner = people.add({ name: "Owner", email: "owner@example.com", role: "owner" }, "test-secret").person;
  people.linkEntra(owner.id, { oid: "oid-owner", tid: null });
  ownerToken = people.addToken(owner.id, "laptop");
  people.add({ name: "Bea", email: "bea@example.com", role: "owner" }, "test-secret");
  people.add({ name: "Carl", email: "carl@example.com", role: "commenter", projects: ["film"] }, "test-secret");
  people.add({ name: "Dana", email: "dana@company.example", role: "owner" }, "test-secret");
  people.add({ name: "Eve", email: "eve@company.example", role: "owner" }, "test-secret");
  people.add({ name: "Eve Alt", email: "eve.alt@company.example", role: "owner" }, "test-secret");
  root2 = mkdtempSync(join(tmpdir(), "sl-gateway-off-"));
  cpSync(root, root2, { recursive: true });
  await start(on, { SCENE_LOOP_GATEWAY_KEY: KEY, SCENE_LOOP_GATEWAY_ISSUER: "test-gateway" }, root);
  await start(off, {}, root2);
});
after(() => {
  on.proc?.kill();
  off.proc?.kill();
  rmSync(root, { recursive: true, force: true });
  rmSync(root2, { recursive: true, force: true });
});

let nextId = 1;
async function rpc(server, token, method, params = {}) {
  const r = await fetch(`${server.base}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, challenge: r.headers.get("www-authenticate") };
}
async function tool(server, token, name, args = {}) {
  const r = await rpc(server, token, "tools/call", { name, arguments: args });
  if (r.status !== 200) return r;
  const text = r.json.result.content.find((c) => c.type === "text")?.text;
  return { status: 200, error: r.json.result.isError ? text : null, data: r.json.result.isError ? null : JSON.parse(text) };
}

test("the key must be unpadded base64url, 43 characters or more", () => {
  assert.equal(gatewayKeyOf(undefined), null);
  assert.equal(gatewayKeyOf(""), null);
  assert.equal(gatewayKeyOf(null), null);
  assert.throws(() => gatewayKeyOf("short"), /43 characters/);
  assert.throws(() => gatewayKeyOf(KEY.slice(0, 42)), /43 characters/);
  assert.throws(() => gatewayKeyOf(`${KEY}+/`), /unpadded base64url/);
  assert.throws(() => gatewayKeyOf(randomBytes(32).toString("base64").replace(/\+/g, "-").replace(/\//g, "_")), /no '='/);
  assert.throws(() => gatewayKeyOf(` ${KEY}`), /unpadded base64url/);
  assert.deepEqual(gatewayKeyOf(KEY), Buffer.from(KEY, "utf8"));
});

test("the server refuses to start with a padded key, or with a key and no issuer", async () => {
  const exits = (env) => new Promise((resolve) => {
    const p = spawn(process.execPath, [SERVER, root2, "--port", "0"], { env: { ...process.env, SCENE_LOOP_SECRET: "test-secret", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { p.kill(); resolve({ code: "still running", err }); }, 10_000);
    p.on("exit", (code) => { clearTimeout(t); resolve({ code, err }); });
  });
  const padded = `${randomBytes(32).toString("base64url")}=`;
  const a = await exits({ SCENE_LOOP_GATEWAY_KEY: padded, SCENE_LOOP_GATEWAY_ISSUER: "test-gateway" });
  assert.equal(a.code, 1);
  assert.match(a.err, /unpadded base64url/);
  const b = await exits({ SCENE_LOOP_GATEWAY_KEY: KEY });
  assert.equal(b.code, 1);
  assert.match(b.err, /SCENE_LOOP_GATEWAY_ISSUER/);
});

test("an owner's assertion gets in, and writes carry the owner's name from the list", async () => {
  const list = await rpc(on, assertion(), "tools/list");
  assert.equal(list.status, 200);
  assert.ok(list.json.result.tools.some((t) => t.name === "create_upload_link"));
  const c = await tool(on, assertion({ name: "Someone Else" }), "add_comment", { scene: "s01-intro", t: 1, text: "Through the gateway" });
  assert.equal(c.status, 200, JSON.stringify(c));
  assert.equal(c.data.by, "Owner");
});

test("an owner not bound yet is bound to the oid by email on first use; the email then no longer counts for another oid", async () => {
  const r = await rpc(on, assertion({ sub: "oid-bea", email: "Bea@Example.com", name: "Bea" }), "tools/list");
  assert.equal(r.status, 200);
  assert.equal(createPeople(join(root, ".people.json")).byEmail("bea@example.com").entra.oid, "oid-bea");
  // Now by oid alone, whatever email the gateway sends.
  assert.equal((await rpc(on, assertion({ sub: "oid-bea", email: "bea.other@example.com" }), "tools/list")).status, 200);
  const imposter = await rpc(on, assertion({ sub: "oid-imposter", email: "bea@example.com" }), "tools/list");
  assert.equal(imposter.status, 401);
  assert.equal(imposter.json.error.code, -32001);
});

test("emails: a UPN that differs from the mail address finds the owner by the mail address", async () => {
  const upn = "dana.x@tenant.onmicrosoft.example";
  // email alone (the UPN) does not find her...
  assert.equal((await rpc(on, assertion({ sub: "oid-dana", email: upn, name: "Dana" }), "tools/list")).status, 401);
  // ...emails with both addresses does, and binds her.
  const r = await rpc(on, assertion({ sub: "oid-dana", email: upn, emails: [upn, "Dana@Company.example"], name: "Dana" }), "tools/list");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(createPeople(join(root, ".people.json")).byEmail("dana@company.example").entra.oid, "oid-dana");
});

test("emails that match two different people match nobody", async () => {
  const r = await rpc(on, assertion({ sub: "oid-eve", email: "eve@company.example", emails: ["eve@company.example", "eve.alt@company.example"], name: "Eve" }), "tools/list");
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, -32001);
  assert.match(r.json.error.message, /more than one person/);
  const list = createPeople(join(root, ".people.json"));
  assert.equal(list.byEmail("eve@company.example").entra ?? null, null);
  assert.equal(list.byEmail("eve.alt@company.example").entra ?? null, null);
  // email alone, without emails, still works.
  assert.equal((await rpc(on, assertion({ sub: "oid-eve", email: "eve@company.example", name: "Eve" }), "tools/list")).status, 200);
});

test("a commenter, and someone not on the list, get a JSON-RPC error the gateway can show", async () => {
  for (const [sub, email] of [["oid-carl", "carl@example.com"], ["oid-stranger", "stranger@example.com"]]) {
    const r = await rpc(on, assertion({ sub, email }), "tools/list");
    assert.equal(r.status, 401);
    assert.equal(r.json.jsonrpc, "2.0");
    assert.equal(r.json.id, null);
    assert.equal(r.json.error.code, -32001);
    assert.match(r.json.error.message, /not on scene-loop's people list as an owner/);
  }
  // The commenter is bound as at a Microsoft sign-in, and still has no agent access.
  assert.equal(createPeople(join(root, ".people.json")).byEmail("carl@example.com").entra.oid, "oid-carl");
  assert.equal((await rpc(on, assertion({ sub: "oid-carl", email: "carl@example.com" }), "tools/list")).status, 401);
});

test("a broken, old, early or foreign assertion is refused", async () => {
  const t = now();
  const bad = {
    expired: assertion({ iat: t - 200, exp: t - 100 }),
    "past the leeway": assertion({ iat: t - 120, exp: t - 31 }),
    "future iat": assertion({ iat: t + 60, exp: t + 120 }),
    "lives too long": assertion({ iat: t, exp: t + 121 }),
    "exp before iat": assertion({ iat: t, exp: t - 1 }),
    "wrong issuer": assertion({ iss: "completely-different-issuer" }),
    "no iss": assertion({ iss: undefined }),
    "emails not a list": assertion({ emails: "owner@example.com" }),
    "wrong aud": assertion({ aud: `${off.base}/mcp` }),
    "aud without /mcp": assertion({ aud: on.base }),
    "no sub": assertion({ sub: undefined }),
    "no ub": assertion({ ub: undefined }),
    "ub with a query": assertion({ ub: `${UB}?x=1` }),
    "ub not http": assertion({ ub: "javascript:alert(1)" }),
    "wrong key": assertion({}, { key: randomBytes(32).toString("base64url") }),
    "alg none": assertion({}, { header: { alg: "none", typ: "JWT" } }),
    "alg HS512": assertion({}, { header: { alg: "HS512", typ: "JWT" } }),
    "typ other": assertion({}, { header: { alg: "HS256", typ: "at+jwt" } }),
  };
  // alg none as an attacker sends it: no signature at all.
  const [, p] = assertion().split(".");
  bad["unsigned"] = `${b64u(JSON.stringify({ alg: "none", typ: "JWT" }))}.${p}.`;
  // The payload changed after signing (another person's oid).
  const [ah, , as] = assertion().split(".");
  bad["tampered payload"] = `${ah}.${b64u(JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url")), sub: "oid-bea", email: "bea@example.com" }))}.${as}`;
  bad["tampered header"] = `${b64u(JSON.stringify({ alg: "HS256" }))}.${p}.${as}`;
  for (const [why, token] of Object.entries(bad)) {
    const r = await rpc(on, token, "tools/list");
    assert.equal(r.status, 401, why);
    assert.match(r.challenge ?? "", /^Bearer /, why);
    assert.equal(r.json?.result, undefined, why);
  }
});

test("an assertion works on /mcp only", async () => {
  for (const path of ["/api/projects", "/api/whoami", "/people", "/"]) {
    const r = await fetch(`${on.base}${path}`, { headers: { Authorization: `Bearer ${assertion()}` }, redirect: "manual" });
    assert.equal(r.status, 401, path);
  }
  const post = await fetch(`${on.base}/api/tools/list_projects`, { method: "POST", headers: { Authorization: `Bearer ${assertion()}`, Origin: on.base, "Content-Type": "application/json" }, body: "{}" });
  assert.equal(post.status, 401);
  assert.match((await post.json()).error, /\/mcp only/);
});

test("create_upload_link hands out the gateway's address for a gateway call and its own otherwise", async () => {
  const via = await tool(on, assertion(), "create_upload_link", { folder: "slides" });
  assert.equal(via.status, 200, JSON.stringify(via));
  assert.match(via.data.url, new RegExp(`^${UB.replace(/[.\/]/g, "\\$&")}/upload/[\\w-]{16,200}$`));
  assert.ok(Object.values(via.data.commands).every((c) => String(c).includes(via.data.url) && !String(c).includes(on.base)), JSON.stringify(via.data.commands));

  const trailing = await tool(on, assertion({ ub: `${UB}/` }), "create_upload_link", { folder: "slides" });
  assert.ok(trailing.data.url.startsWith(`${UB}/upload/`), trailing.data.url);

  const direct = await tool(on, ownerToken, "create_upload_link", { folder: "slides" });
  assert.equal(direct.status, 200, JSON.stringify(direct));
  assert.match(direct.data.url, new RegExp(`^${on.base}/api/upload/[\\w-]+$`));

  // The gateway's link is the same one-time token scene-loop takes at /api/upload.
  const token = via.data.url.split("/").pop();
  const up = await fetch(`${on.base}/api/upload/${token}?name=a.png`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: Buffer.from("89504e470d0a1a0a", "hex") });
  assert.equal(up.status, 200, await up.clone().text());
});

test("without SCENE_LOOP_GATEWAY_KEY an assertion is just a token nobody knows", async () => {
  const r = await rpc(off, assertion({ aud: `${off.base}/mcp` }), "tools/list");
  assert.equal(r.status, 401);
  assert.match(r.challenge ?? "", /^Bearer /);
  assert.equal((await rpc(off, ownerToken, "tools/list")).status, 200);
  const direct = await tool(off, ownerToken, "create_upload_link", { folder: "slides" });
  assert.match(direct.data.url, new RegExp(`^${off.base}/api/upload/`));
});
