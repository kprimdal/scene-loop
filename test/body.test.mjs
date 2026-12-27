// How much a request body may weigh before a login. A body without an end is cut off at the
// limit, and one that is a little too large gets a 413 that closes the connection.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TEMPLATE_DIR } from "../lib/projects.mjs";
import { createMcp } from "../lib/mcp.mjs";

const SERVER = join(import.meta.dirname, "..", "server.mjs");
const MB = 1 << 20;
const freePort = () => new Promise((r) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
let root, proc, port, base;

before(async () => {
  root = mkdtempSync(join(tmpdir(), "sl-body-"));
  cpSync(TEMPLATE_DIR, join(root, "film"), { recursive: true });
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER, root, "--port", String(port)], {
    env: { ...process.env, SCENE_LOOP_PASSWORD: "shared password 123", SCENE_LOOP_SECRET: "test-secret" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on("data", (d) => String(d).includes("Login on") && resolve());
    proc.on("exit", (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(() => {
  proc?.kill();
  rmSync(root, { recursive: true, force: true });
});

// Sends until the server hangs up, 50 MB at most. Returns how many MB it took.
const flood = (to, path) =>
  new Promise((ok) => {
    const chunk = Buffer.concat([Buffer.from("100000\r\n"), Buffer.alloc(MB, 97), Buffer.from("\r\n")]);
    let sent = 0;
    const c = connect(to, "127.0.0.1");
    c.on("data", () => {}).on("error", () => {}).on("close", () => ok(sent));
    c.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${to}\r\nOrigin: http://127.0.0.1:${to}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`);
    const go = () => {
      if (c.destroyed || sent >= 50) return c.destroy();
      sent++;
      c.write(chunk) ? setImmediate(go) : c.once("drain", go);
    };
    go();
  });

for (const path of ["/login", "/register", "/token", "/authorize"]) {
  test(`${path}: a body without an end is cut off`, async () => {
    const sent = await flood(port, path);
    assert.ok(sent < 50, `the server took ${sent} MB`);
  });
  test(`${path}: a body over 64 kB gets a 413 and the connection closes`, async () => {
    const r = await fetch(base + path, { method: "POST", headers: { Origin: base }, body: new URLSearchParams({ email: "x".repeat(70_000) }) });
    assert.deepEqual([r.status, r.headers.get("connection")], [413, "close"]);
  });
}

test("a normal login still works", async () => {
  const r = await fetch(`${base}/login`, { method: "POST", headers: { Origin: base }, redirect: "manual", body: new URLSearchParams({ password: "shared password 123" }) });
  assert.equal(r.status, 302);
  assert.match(r.headers.get("set-cookie"), /session=/);
});

test("/mcp, open on a server without a login, has a limit too", async () => {
  const mcp = createMcp({ registry: {}, maxBody: MB });
  const s = createServer((req, res) => mcp(req, res, { origin: "" }));
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const to = s.address().port;
  const post = (body) => fetch(`http://127.0.0.1:${to}/mcp`, { method: "POST", body });
  try {
    const sent = await flood(to, "/mcp");
    assert.ok(sent < 50, `the server took ${sent} MB`);
    const big = await post("x".repeat(MB + 1));
    assert.deepEqual([big.status, big.headers.get("connection")], [413, "close"]);
    assert.equal((await post('{"jsonrpc":"2.0","id":1,"method":"ping"}')).status, 200);
  } finally {
    s.closeAllConnections();
    s.close();
  }
});
