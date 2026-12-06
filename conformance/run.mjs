#!/usr/bin/env node
/**
 * run.mjs — the Line conformance runner. Language-neutral: it starts the line
 * under test as a process, talks to it over HTTP, and checks what an echo
 * upstream received. Node 18+ standard library only.
 *
 *   node conformance/run.mjs --cmd "<command with {config}>" [--suite core] [--only <case-id>]
 *
 * {config} is replaced with the path of a JSON config file (JSON is YAML, so a
 * line that reads YAML reads it too). Examples:
 *
 *   node conformance/run.mjs --cmd "node conformance/stub/line-stub.mjs {config}"
 *   node conformance/run.mjs --cmd "./line-go --config {config}"
 */
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const cmd = arg("cmd");
if (!cmd) { console.error('Usage: run.mjs --cmd "<command with {config}>" [--suite core] [--only id]'); process.exit(2); }
const suite = JSON.parse(readFileSync(join(here, "cases", `${arg("suite", "core")}.json`), "utf8"));
const only = arg("only");

/* ---------------------------------------------------------- echo upstream */

let lastSeen = null;
const upstream = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    lastSeen = { method: req.method, path: req.url, headers: req.headers, body };
    if (req.url.startsWith("/status/")) {
      res.writeHead(Number(req.url.split("/")[2]), { "x-upstream": "echo", "content-type": "text/plain" });
      return res.end("not here");
    }
    res.writeHead(200, { "x-upstream": "echo", "content-type": "application/json" });
    res.end(JSON.stringify(lastSeen));
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UPSTREAM = `http://127.0.0.1:${upstream.address().port}`;

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
const UNREACHABLE = `http://127.0.0.1:${await freePort()}`;

/* ------------------------------------------------------------- the line */

function startLine(config) {
  const dir = mkdtempSync(join(tmpdir(), "line-conf-"));
  const file = join(dir, "line.json");
  writeFileSync(file, JSON.stringify(config, null, 2));
  const child = spawn(cmd.replaceAll("{config}", file), { shell: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  return { child, exited, log: () => log };
}

async function waitForPort(port, exited, ms = 5000) {
  const deadline = Date.now() + ms;
  let gone = false;
  exited.then(() => (gone = true));
  while (Date.now() < deadline && !gone) {
    const ok = await new Promise((r) => { const s = net.connect(port, "127.0.0.1", () => { s.end(); r(true); }); s.on("error", () => r(false)); });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/* ------------------------------------------------------------- requests */

function send(port, rq) {
  return new Promise((resolve, reject) => {
    const opts = { host: "127.0.0.1", port, method: rq.method, path: rq.absolute ?? rq.path, headers: rq.headers ?? {} };
    const req = http.request(opts, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (rq.body) req.write(rq.body);
    req.end();
  });
}

function tunnel(port, rq) {
  const target = new URL(rq.tunnelTo);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: "CONNECT", path: `${target.hostname}:${target.port}` });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); return resolve({ status: res.statusCode, headers: res.headers, body: "" }); }
      const inner = http.request({ createConnection: () => socket, path: rq.path, method: "GET", headers: { host: target.host } }, (r2) => {
        let body = "";
        r2.on("data", (c) => (body += c));
        r2.on("end", () => { socket.destroy(); resolve({ status: res.statusCode, headers: r2.headers, body }); });
      });
      inner.on("error", reject);
      inner.end();
    });
    req.on("error", reject);
    req.end();
  });
}

/* ---------------------------------------------------------- assertions */

function check(c, got) {
  const fails = [];
  const e = c.expect;
  if (e.status !== undefined && got.status !== e.status) fails.push(`status ${got.status}, expected ${e.status}`);
  for (const [k, v] of Object.entries(e.headers ?? {})) {
    if (!String(got.headers[k] ?? "").startsWith(v)) fails.push(`response header ${k}: ${got.headers[k] ?? "(absent)"}, expected ${v}`);
  }
  if (e.bodyContains && !got.body.includes(e.bodyContains)) fails.push(`response body does not contain "${e.bodyContains}"`);
  if (e.json) {
    let j = null; try { j = JSON.parse(got.body); } catch {}
    for (const [k, v] of Object.entries(e.json)) if (j?.[k] !== v) fails.push(`response JSON ${k}: ${j?.[k]}, expected ${v}`);
  }
  const u = e.upstream;
  if (u) {
    if (!lastSeen) return [...fails, "the upstream never received the request"];
    for (const k of ["method", "path", "body"]) if (u[k] !== undefined && lastSeen[k] !== u[k]) fails.push(`upstream ${k}: ${JSON.stringify(lastSeen[k])}, expected ${JSON.stringify(u[k])}`);
    for (const [k, v] of Object.entries(u.headers ?? {})) if (!String(lastSeen.headers[k] ?? "").startsWith(v)) fails.push(`upstream header ${k}: ${lastSeen.headers[k] ?? "(absent)"}, expected ${v}`);
    for (const k of u.absentHeaders ?? []) if (k in lastSeen.headers) fails.push(`upstream received header ${k}, which must not be forwarded`);
    for (const [k, parts] of Object.entries(u.headerContains ?? {})) for (const p of parts) if (!String(lastSeen.headers[k] ?? "").includes(p)) fails.push(`upstream header ${k}: ${lastSeen.headers[k] ?? "(absent)"}, expected it to contain ${p}`);
  }
  return fails;
}

/* ------------------------------------------------------------------ run */

const fill = (o) => JSON.parse(JSON.stringify(o).replaceAll("${UPSTREAM}", UPSTREAM).replaceAll("${UNREACHABLE}", UNREACHABLE));
let passed = 0, failed = 0;
for (const raw of suite.cases.filter((c) => !only || c.id === only)) {
  const c = fill(raw);
  const port = await freePort();
  c.config.listen = `127.0.0.1:${port}`;
  lastSeen = null;
  const line = startLine(c.config);
  let fails = [];
  try {
    if (c.expect.exitNonZero) {
      const code = await Promise.race([line.exited, new Promise((r) => setTimeout(() => r("still running"), 3000))]);
      if (code === "still running" || code === 0) fails.push(`expected the line to refuse to start; it ${code === 0 ? "exited 0" : "kept running"}`);
    } else if (!(await waitForPort(port, line.exited))) {
      fails.push("the line never started listening");
    } else {
      const got = c.request.method === "CONNECT" ? await tunnel(port, c.request) : await send(port, c.request);
      fails = check(c, got);
    }
  } catch (err) {
    fails.push(`error: ${err.message}`);
  } finally {
    line.child.kill();
  }
  if (fails.length) {
    failed++;
    console.log(`FAIL  ${raw.id} — ${raw.spec}`);
    for (const f of fails) console.log(`        ${f}`);
    if (line.log().trim()) console.log(`        line output: ${line.log().trim().split("\n").slice(-3).join(" | ")}`);
  } else {
    passed++;
    console.log(`pass  ${raw.id}`);
  }
}
console.log(`\n${suite.suite}: ${passed} passed, ${failed} failed`);
upstream.close();
process.exit(failed ? 1 : 0);
