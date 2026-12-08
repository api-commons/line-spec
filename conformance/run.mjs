#!/usr/bin/env node
/**
 * run.mjs — the Line conformance runner. Language-neutral: it starts the line
 * under test as a process, talks to it over HTTP, and checks what the
 * upstreams, the identity provider and the telemetry collector it provides
 * saw. Node 18+ standard library only.
 *
 *   node conformance/run.mjs --cmd "<command with {config}>" [--suite core|modules|boundaries|meter|consumers|edge|hub|cli|all] [--only <case-id>]
 *
 * {config} is replaced with the path of a JSON config file (JSON is YAML, so a
 * line that reads YAML reads it too).
 *
 * Placeholders in a case: ${UPSTREAM} and ${UPSTREAM2} (echo servers "a" and
 * "b"; /slow/<ms> waits, /status/<code> answers with that code),
 * ${UNREACHABLE}, ${ISSUER} (an OpenID provider with ES256 and RS256 keys),
 * ${OTLP} (an OTLP/HTTP collector), ${KEYS_FILE} (consumers acme, key
 * k_live_acme, and globex, stored as the SHA-256 of k_live_globex),
 * ${OPENAPI_FILE} (GET+POST /orders, GET /orders/{id}), ${OPENAPI_V1_FILE} (the same
 * under the server https://{host}/{base}, base defaulting to v1), and in request
 * headers ${JWT:<name>} for a token defined in the case's "tokens". A case's
 * "boundaries" are served at ${BOUNDARY:<name>} (see serveBoundary), signed
 * with the key at ${BOUNDARY_KEY}; a step {"setBoundary": {...}} replaces one.
 */
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const cmd = arg("cmd");
if (!cmd) { console.error('Usage: run.mjs --cmd "<command with {config}>" [--suite core|modules|boundaries|meter|consumers|edge|hub|cli|all] [--only id]'); process.exit(2); }
const suiteName = arg("suite", "all");
const suites = readdirSync(join(here, "cases")).filter((f) => f.endsWith(".json")).sort()
  .map((f) => JSON.parse(readFileSync(join(here, "cases", f), "utf8")))
  .filter((s) => suiteName === "all" || s.suite === suiteName);
const only = arg("only");
process.env.LINE_TEST_IDENTITY_SECRET = "conformance-identity-secret";
process.env.LINE_TEST_HUB_TOKEN = "conformance-hub-token";
process.env.LINE_TEST_HUB_WRONG_TOKEN = "not-the-hub-token";
delete process.env.LINE_TEST_NO_SUCH_SECRET;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

/* -------------------------------------------------------------- upstreams */

let seen = [];
function echo(id) {
  return http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const record = { server: id, method: req.method, path: req.url, headers: req.headers, body };
      seen.push(record);
      const ai = req.url.match(/^\/ai\/(openai|anthropic|stream)\/(\d+)\/(\d+)/);
      if (ai) {
        const [, shape, inT, outT] = ai, n = (x) => Number(x);
        if (shape === "stream") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: {"model":"gpt-test-1-2026-12-01","choices":[{"delta":{"content":"hel"}}]}\n\n`);
          res.write(`data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":${n(inT)},"completion_tokens":${n(outT)}}}\n\n`);
          return res.end("data: [DONE]\n\n");
        }
        const usage = shape === "openai" ? { prompt_tokens: n(inT), completion_tokens: n(outT) } : { input_tokens: n(inT), output_tokens: n(outT) };
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id: "msg_1", model: "gpt-test-1-2026-12-01", content: "hello", usage }));
      }
      const m = req.url.match(/^\/(slow|status)\/(\d+)/);
      if (m?.[1] === "slow") await sleep(Number(m[2]));
      if (m?.[1] === "status") {
        res.writeHead(Number(m[2]), { "x-upstream": "echo", "content-type": "text/plain" });
        return res.end("not here");
      }
      if (res.destroyed) return;
      res.writeHead(200, { "x-upstream": "echo", "content-type": "application/json" });
      res.end(JSON.stringify(record));
    });
  });
}
const UPSTREAM = await listen(echo("a"));
const UPSTREAM2 = await listen(echo("b"));
const UNREACHABLE = `http://127.0.0.1:${await freePort()}`;

/* ------------------------------------------------------ identity provider */

const keys = {
  ES256: { kid: "es-1", ...crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }) },
  RS256: { kid: "rs-1", ...crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }) },
};
const stranger = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const issuerServer = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/.well-known/openid-configuration") return res.end(JSON.stringify({ issuer: ISSUER, jwks_uri: `${ISSUER}/jwks.json` }));
  if (req.url === "/jwks.json") {
    return res.end(JSON.stringify({ keys: Object.entries(keys).map(([alg, k]) => ({ ...k.publicKey.export({ format: "jwk" }), kid: k.kid, alg, use: "sig" })) }));
  }
  res.statusCode = 404; res.end("{}");
});
const ISSUER = await listen(issuerServer);

const b64u = (b) => Buffer.from(b).toString("base64url");
function mint(spec) {
  const alg = spec.alg ?? "ES256";
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: ISSUER, sub: "user-1", iat: now, exp: now + 3600, ...spec.claims };
  for (const k of ["exp", "nbf", "iat"]) if (typeof claims[k] === "string") claims[k] = now + Number(claims[k]);
  const header = { alg, typ: "JWT", kid: spec.signer === "stranger" ? "es-1" : keys[alg].kid };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  const key = spec.signer === "stranger" ? stranger.privateKey : keys[alg].privateKey;
  const sig = crypto.sign("sha256", Buffer.from(input), alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key);
  return `${input}.${b64u(sig)}`;
}

/* -------------------------------------------------------------- collector */

let collected = [];
const collector = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => { collected.push({ path: req.url, contentType: req.headers["content-type"], body }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
});
const OTLP = await listen(collector);

/* ----------------------------------------------------------- shared state */

// A reference state service (BOUNDARIES.md#shared-state): totals per counter
// and window across every line, plus a seed standing in for other lines.
let stateSeed = {}, stateTotals = {}, stateLog = [];
const stateServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method !== "POST" || req.url !== "/state/sync") { res.writeHead(404); return res.end(); }
    let msg; try { msg = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
    stateLog.push(msg);
    const counters = (msg.counters ?? []).map((c) => {
      const k = `${c.id}@${c.start}`;
      stateTotals[k] = (stateTotals[k] ?? stateSeed[c.id] ?? 0) + Number(c.delta ?? 0);
      return { id: c.id, start: c.start, total: stateTotals[k] };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ counters }));
  });
});
const STATE = (await listen(stateServer)) + "/state";

/* ------------------------------------------------------------- boundaries */

// Boundaries a case defines are served at ${BOUNDARY:<name>}, with a detached
// ES256 signature at <url>.sig made by the runner's boundary key ("good") or
// by a key nobody pinned ("wrong"), or no signature ("none", the default).
const boundaryKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const servedBoundaries = new Map();
const boundaryServer = http.createServer((req, res) => {
  const m = req.url.match(/^\/b\/([\w-]+)\.json(\.sig)?$/);
  const b = m && servedBoundaries.get(m[1]);
  if (!b || (m[2] && !b.sig)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": m[2] ? "text/plain" : "application/json" });
  res.end(m[2] ? b.sig : b.bytes);
});
const BOUNDARY_SERVER = await listen(boundaryServer);
function serveBoundary(name, spec) {
  const bytes = Buffer.from(spec.raw ?? JSON.stringify(spec.doc, null, 2));
  const signer = spec.sign === "good" ? boundaryKey.privateKey : spec.sign === "wrong" ? stranger.privateKey : null;
  const sig = signer ? crypto.sign("sha256", bytes, { key: signer, dsaEncoding: "ieee-p1363" }).toString("base64url") : null;
  servedBoundaries.set(name, { bytes, sig });
}

/* -------------------------------------------------------------------- hub */

// A reference hub (HUB.md#the-hub-protocol). It answers only requests carrying
// Bearer ${process.env.LINE_TEST_HUB_TOKEN}; it serves a case's "hub.consumers"
// signed with its own key (or with a key nobody pinned, "hub.sign": "wrong"),
// that key at /line/v1/key.jwk (unless "hub.noKey"), and collects OTLP into
// the same list the collector does, marked hub: true. Every request is logged
// in hubSeen for "hubRequests" expectations.
const hubKey = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
let hubCase = {}, hubSeen = [];
const hubServer = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const authorized = req.headers.authorization === `Bearer ${process.env.LINE_TEST_HUB_TOKEN}`;
    hubSeen.push({ method: req.method, path: req.url, authorized });
    if (!authorized) { res.writeHead(401, { "content-type": "application/problem+json" }); return res.end('{"title":"Unauthorized","status":401}'); }
    if (req.method === "POST" && /^\/v1\/(traces|logs|metrics)$/.test(req.url)) {
      collected.push({ path: req.url, contentType: req.headers["content-type"], body, hub: true });
      res.writeHead(200, { "content-type": "application/json" }); return res.end("{}");
    }
    const bytes = Buffer.from(JSON.stringify(hubCase.consumers ?? { keys: [] }, null, 2));
    const signer = hubCase.sign === "wrong" ? stranger.privateKey : hubKey.privateKey;
    if (req.url === "/line/v1/consumers") { res.writeHead(200, { "content-type": "application/json" }); return res.end(bytes); }
    if (req.url === "/line/v1/consumers.sig") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(crypto.sign("sha256", bytes, { key: signer, dsaEncoding: "ieee-p1363" }).toString("base64url")); }
    if (req.url === "/line/v1/key.jwk" && !hubCase.noKey) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ ...hubKey.publicKey.export({ format: "jwk" }), alg: "ES256", use: "sig" })); }
    res.writeHead(404); res.end();
  });
});
const HUB = await listen(hubServer);

/* ------------------------------------------------------------------ files */

const fixtures = mkdtempSync(join(tmpdir(), "line-fixtures-"));
writeFileSync(join(fixtures, "keys.json"), JSON.stringify({ keys: [
  { consumer: "acme", key: "k_live_acme" },
  { consumer: "globex", sha256: crypto.createHash("sha256").update("k_live_globex").digest("hex") },
] }, null, 2));
writeFileSync(join(fixtures, "openapi.json"), JSON.stringify({
  openapi: "3.1.0", info: { title: "Orders", version: "1" },
  servers: [{ url: UPSTREAM }],
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "x-api-key" } } },
  paths: { "/orders": { get: { operationId: "listOrders" }, post: { operationId: "createOrder" } }, "/orders/{id}": { get: { operationId: "getOrder" } } },
}, null, 2));
writeFileSync(join(fixtures, "apis.json"), JSON.stringify({
  name: "Orders", apis: [{ name: "Orders API", baseURL: UPSTREAM, properties: [{ type: "OpenAPI", url: pathToFileURL(join(fixtures, "openapi.json")).href }] }],
}, null, 2));
writeFileSync(join(fixtures, "openapi-v1.json"), JSON.stringify({
  openapi: "3.1.0", info: { title: "Orders v1", version: "1" },
  servers: [{ url: "https://{host}/{base}", variables: { host: { default: "orders.example" }, base: { default: "v1" } } }],
  paths: { "/orders": { get: { operationId: "listOrders" } }, "/orders/{id}": { get: { operationId: "getOrder" } } },
}, null, 2));
const OPENAPI_V1_FILE = pathToFileURL(join(fixtures, "openapi-v1.json")).href;
const KEYS_FILE = pathToFileURL(join(fixtures, "keys.json")).href;
const OPENAPI_FILE = pathToFileURL(join(fixtures, "openapi.json")).href;
writeFileSync(join(fixtures, "boundary-key.jwk"), JSON.stringify({ ...boundaryKey.publicKey.export({ format: "jwk" }), alg: "ES256", use: "sig" }));
const BOUNDARY_KEY = pathToFileURL(join(fixtures, "boundary-key.jwk")).href;
writeFileSync(join(fixtures, "hub-key.jwk"), JSON.stringify({ ...hubKey.publicKey.export({ format: "jwk" }), alg: "ES256", use: "sig" }));
const HUB_KEY = pathToFileURL(join(fixtures, "hub-key.jwk")).href;
writeFileSync(join(fixtures, "hub-token"), `${process.env.LINE_TEST_HUB_TOKEN}\n`);
const HUB_TOKEN_FILE = pathToFileURL(join(fixtures, "hub-token")).pathname;
const entry = (name, metric, price, unit) => ({ label: name, name, type: "metered", metric, limit: -1, timeFrame: "usage", unit, price });
writeFileSync(join(fixtures, "plans.yml"), JSON.stringify({
  name: "Test Plans", specification: "API Commons Plans", specificationVersion: "0.1", provider: "Test", modified: "2026-12-01", currency: "USD",
  plans: [
    { id: "test-gpt-test", name: "GPT Test", type: "usage-based", entries: [entry("input", "tokens", "100.00", 1000000), entry("output", "tokens", "100.00", 1000000)] },
    { id: "test-gpt-test-1", name: "GPT Test 1", type: "usage-based", entries: [entry("input", "tokens", "10.00", 1000000), entry("output", "tokens", "20.00", 1000000), entry("cached_input", "tokens", "1.00", 1000000)] },
    { id: "test-flat", name: "Flat", type: "usage-based", entries: [entry("api_calls", "requests", "0.50", 1)] },
  ],
}, null, 2));
const PLANS_FILE = pathToFileURL(join(fixtures, "plans.yml")).href;
const APIS_JSON_FILE = pathToFileURL(join(fixtures, "apis.json")).href;
const OPENAPI_PATH = join(fixtures, "openapi.json");
const PLACES = { UPSTREAM2, UPSTREAM, UNREACHABLE, ISSUER, OTLP, KEYS_FILE, OPENAPI_FILE, OPENAPI_V1_FILE, OPENAPI_PATH, APIS_JSON_FILE, PLANS_FILE, BOUNDARY_KEY, STATE, HUB, HUB_KEY, HUB_TOKEN_FILE };

/* --------------------------------------------------------------- the line */

function startLine(config) {
  const file = join(mkdtempSync(join(tmpdir(), "line-conf-")), "line.json");
  writeFileSync(file, JSON.stringify(config, null, 2));
  const child = spawn(cmd.replaceAll("{config}", file), { shell: true, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  return { child, exited: new Promise((r) => child.on("exit", (code) => r(code))), log: () => log };
}

async function waitForPort(port, exited, ms = 8000) {
  const deadline = Date.now() + ms;
  let gone = false;
  exited.then(() => (gone = true));
  while (Date.now() < deadline && !gone) {
    const ok = await new Promise((r) => { const s = net.connect(port, "127.0.0.1", () => { s.end(); r(true); }); s.on("error", () => r(false)); });
    if (ok) return true;
    await sleep(50);
  }
  return false;
}

/* --------------------------------------------------------------- requests */

function send(port, rq) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method: rq.method, path: rq.absolute ?? rq.path, headers: rq.headers ?? {}, agent: false }, (res) => {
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

/* ------------------------------------------------------------- assertions */

async function check(e, got, ms, before) {
  const fails = [];
  const mine = seen.slice(before);
  const last = mine[mine.length - 1];
  if (e.status !== undefined && got.status !== e.status) fails.push(`status ${got.status}, expected ${e.status}`);
  for (const [k, v] of Object.entries(e.headers ?? {})) if (!String(got.headers[k] ?? "").startsWith(v)) fails.push(`response header ${k}: ${got.headers[k] ?? "(absent)"}, expected ${v}`);
  for (const [k, re] of Object.entries(e.headerMatches ?? {})) if (!new RegExp(re).test(String(got.headers[k] ?? ""))) fails.push(`response header ${k}: ${got.headers[k] ?? "(absent)"}, expected to match /${re}/`);
  for (const k of e.headersAbsent ?? []) if (got.headers[k] !== undefined) fails.push(`response header ${k}: ${got.headers[k]}, expected absent`);
  for (const k of e.absentHeaders ?? []) if (k in got.headers) fails.push(`response carries ${k}: ${got.headers[k]}, which it must not`);
  if (e.bodyContains && !got.body.includes(e.bodyContains)) fails.push(`response body does not contain "${e.bodyContains}"`);
  if (e.json) {
    let j = null; try { j = JSON.parse(got.body); } catch {}
    for (const [k, v] of Object.entries(e.json)) if (j?.[k] !== v) fails.push(`response JSON ${k}: ${j?.[k]}, expected ${v}`);
  }
  if (e.jsonPath) fails.push(...matchJson(got.body, e.jsonPath));
  if (e.maxMs !== undefined && ms > e.maxMs) fails.push(`took ${ms} ms, expected at most ${e.maxMs}`);
  if (e.upstreamNotCalled && mine.length) fails.push(`the upstream received ${mine[0].method} ${mine[0].path}, which the line must refuse`);
  const u = e.upstream;
  if (u) {
    if (!last) return [...fails, "the upstream never received the request"];
    for (const k of ["server", "method", "path", "body"]) if (u[k] !== undefined && last[k] !== u[k]) fails.push(`upstream ${k}: ${JSON.stringify(last[k])}, expected ${JSON.stringify(u[k])}`);
    for (const [k, v] of Object.entries(u.headers ?? {})) if (!String(last.headers[k] ?? "").startsWith(v)) fails.push(`upstream header ${k}: ${last.headers[k] ?? "(absent)"}, expected ${v}`);
    for (const k of u.absentHeaders ?? []) if (k in last.headers) fails.push(`upstream received header ${k}, which must not be forwarded`);
    for (const [k, parts] of Object.entries(u.headerContains ?? {})) for (const p of parts) if (!String(last.headers[k] ?? "").includes(p)) fails.push(`upstream header ${k}: ${last.headers[k] ?? "(absent)"}, expected it to contain ${p}`);
    for (const [k, re] of Object.entries(u.headerMatches ?? {})) if (!new RegExp(re).test(String(last.headers[k] ?? ""))) fails.push(`upstream header ${k}: ${last.headers[k] ?? "(absent)"}, expected to match /${re}/`);
    for (const k of u.headersAbsent ?? []) if (last.headers[k] !== undefined) fails.push(`upstream header ${k}: ${last.headers[k]}, expected absent`);
    if (u.identity) {
      const h = last.headers, want = u.identity, plan = want.plan ?? "";
      if (h["line-consumer"] !== want.consumer) fails.push(`upstream Line-Consumer: ${h["line-consumer"] ?? "(absent)"}, expected ${want.consumer}`);
      if ((h["line-plan"] ?? "") !== plan) fails.push(`upstream Line-Plan: ${h["line-plan"] ?? "(absent)"}, expected ${plan || "(absent)"}`);
      const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(h["line-identity"] ?? "");
      const mac = m && crypto.createHmac("sha256", process.env.LINE_TEST_IDENTITY_SECRET).update(`${m[1]}.${want.consumer}.${plan}`).digest("hex");
      if (!m || mac !== m[2] || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) fails.push(`upstream Line-Identity: ${h["line-identity"] ?? "(absent)"}, not a valid signature for ${want.consumer}/${plan}`);
    }
  }
  for (const o of e.otlp ?? []) {
    const traceId = o.sameTraceAsUpstream ? String(last?.headers?.traceparent ?? "").split("-")[1] : null;
    const want = [...(o.contains ?? []), ...(traceId ? [traceId] : [])];
    const deadline = Date.now() + (o.withinMs ?? 8000);
    let hit = null;
    while (!hit && Date.now() < deadline) {
      hit = collected.find((c) => c.path === o.path && (o.hub === undefined || !!c.hub === o.hub) && want.every((w) => c.body.includes(w)));
      if (!hit) await sleep(100);
    }
    if (o.sameTraceAsUpstream && !traceId) fails.push("the upstream received no traceparent");
    else if (!hit) fails.push(`collector received no ${o.path} export containing ${want.map((w) => JSON.stringify(w)).join(", ")} (got ${collected.filter((c) => c.path === o.path).length} ${o.path} exports)`);
    else if (!String(hit.contentType).startsWith("application/json")) fails.push(`${o.path} export sent as ${hit.contentType}, expected application/json`);
  }
  for (const h of e.hubRequests ?? []) {
    const deadline = Date.now() + (h.withinMs ?? 8000);
    let hit = null;
    while (!hit && Date.now() < deadline) { hit = hubSeen.find((r) => r.path === h.path && (h.method === undefined || r.method === h.method)); if (!hit) await sleep(100); }
    if (!hit) fails.push(`the hub received no ${h.method ?? ""} ${h.path} (got ${hubSeen.map((r) => r.path).join(", ") || "nothing"})`.replace("  ", " "));
    else if (!hit.authorized) fails.push(`the hub received ${h.path} without the line's token as a Bearer credential`);
  }
  for (const p of e.hubNotRequested ?? []) if (hubSeen.some((r) => r.path === p)) fails.push(`the hub received ${p}, which the line must not request`);
  return fails;
}

// {"totals.calls": 2, "operations.0.operation": "GET /orders"}: numbers equal
// (to 1e-6), strings contained, booleans and null equal, ">0" any positive
// number, "*" any non-empty string.
function matchJson(body, want) {
  let j; try { j = JSON.parse(body); } catch { return [`not JSON: ${String(body).slice(0, 120)}`]; }
  const fails = [];
  for (const [path, v] of Object.entries(want)) {
    const got = path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), j);
    const ok = v === "*" ? typeof got === "string" && got.length > 0
      : v === ">0" ? typeof got === "number" && got > 0
      : typeof v === "number" ? typeof got === "number" && Math.abs(got - v) < 1e-6
      : typeof v === "string" ? typeof got === "string" && got.includes(v)
      : got === v;
    if (!ok) fails.push(`JSON ${path}: ${JSON.stringify(got)}, expected ${typeof v === "string" && v !== ">0" && v !== "*" ? "to contain " : ""}${JSON.stringify(v)}`);
  }
  return fails;
}

/* -------------------------------------------------------------------- cli */

const fillFiles = (m, path) => JSON.parse(JSON.stringify(m).replace(/\{f:([\w.-]+)\}/g, (_, n) => path(n).replaceAll("\\", "\\\\")));

// A CLI case runs the implementation's command with arguments in place of
// {config}, against files the case writes ({f:name} is the file's path).
async function runCli(c) {
  const dir = mkdtempSync(join(tmpdir(), "line-cli-"));
  const path = (name) => join(dir, name);
  for (const [name, body] of Object.entries(c.files ?? {})) writeFileSync(path(name), typeof body === "string" ? body : JSON.stringify(body, null, 2));
  const fails = [];
  for (const [i, step] of c.cli.entries()) {
    const args = step.args.replace(/\{f:([\w.-]+)\}/g, (_, n) => path(n));
    let out = "", err = "";
    const child = spawn(cmd.replaceAll("{config}", args), { shell: true, stdio: [step.stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    if (step.stdin) {
      // JSON-RPC messages, one per line; stdin closes once every request is answered (or after 10 s)
      const msgs = step.stdin.map((m) => JSON.stringify(fillFiles(m, path)));
      child.stdin.write(msgs.join("\n") + "\n");
      const want = step.stdin.filter((m) => m.id !== undefined).length;
      const t0 = Date.now();
      (async () => { while (Date.now() - t0 < 10000 && (out.match(/\n/g) ?? []).length < want) await sleep(50); child.stdin.end(); })();
    }
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const code = await Promise.race([new Promise((r) => child.on("exit", r)), sleep(15000).then(() => { child.kill(); return "timeout"; })]);
    const e = step.expect, f = [];
    if (e.exit === "nonzero" ? code === 0 || code === "timeout" : e.exit !== undefined && code !== e.exit) f.push(`exit ${code}, expected ${e.exit}`);
    if (e.json) f.push(...matchJson(out, e.json));
    if (e.jsonLines) {
      // Responses keyed by JSON-RPC id: {"2.result.tools.0.name": "line_init"}
      const byId = {};
      for (const l of out.split("\n").filter((x) => x.trim())) { try { const m = JSON.parse(l); if (m.id !== undefined) byId[m.id] = m; } catch { f.push(`stdout line is not JSON: ${l.slice(0, 120)}`); } }
      f.push(...matchJson(JSON.stringify(byId), e.jsonLines));
    }
    for (const t of e.stdoutContains ?? []) if (!out.includes(t)) f.push(`stdout does not contain ${JSON.stringify(t)}`);
    for (const [name, want] of Object.entries(e.files ?? {})) {
      let text = null; try { text = readFileSync(path(name), "utf8"); } catch {}
      if (text === null) { f.push(`${name} was not written`); continue; }
      for (const t of want.contains ?? []) if (!text.includes(t)) f.push(`${name} does not contain ${JSON.stringify(t)}`);
      for (const t of want.absent ?? []) if (text.includes(t)) f.push(`${name} contains ${JSON.stringify(t)}, which it must not`);
    }
    if (f.length) {
      fails.push(...f.map((x) => `step ${i + 1} (${step.args}): ${x}`));
      if ((out + err).trim()) fails.push(`        output: ${(out + err).trim().split("\n").slice(-4).join(" | ")}`);
      break;
    }
  }
  return fails;
}

/* -------------------------------------------------------------------- run */

function fill(node, tokens) {
  let s = JSON.stringify(node);
  for (const [k, v] of Object.entries(PLACES)) s = s.replaceAll("${" + k + "}", v);
  s = s.replace(/\$\{BOUNDARY:([\w-]+)\}/g, (_, name) => `${BOUNDARY_SERVER}/b/${name}.json`);
  s = s.replace(/\$\{JWT:([\w-]+)\}/g, (_, name) => mint(tokens[name]));
  return JSON.parse(s);
}

let passed = 0, failed = 0;
for (const suite of suites) {
  console.log(`\n# ${suite.suite}`);
  for (const raw of suite.cases.filter((c) => !only || c.id === only)) {
    const c = fill(raw, raw.tokens ?? {});
    if (c.cli) {
      const fails = await runCli(c);
      if (fails.length) { failed++; console.log(`FAIL  ${raw.id} — ${raw.spec}`); for (const f of fails) console.log(`        ${f}`); }
      else { passed++; console.log(`pass  ${raw.id}`); }
      continue;
    }
    const steps = c.steps ?? [{ request: c.request, expect: c.expect }];
    const port = await freePort();
    c.config.listen = `127.0.0.1:${port}`;
    seen = []; collected = [];
    stateSeed = c.state?.seed ?? {}; stateTotals = {}; stateLog = [];
    hubCase = c.hub ?? {}; hubSeen = [];
    // Shared limits count in clock-aligned windows: a case that straddled a
    // minute boundary would start again from zero mid-case. Start it with time to spare.
    if (c.state) { const left = 60000 - (Date.now() % 60000); if (left < 15000) await new Promise((r) => setTimeout(r, left + 250)); }
    servedBoundaries.clear();
    for (const [name, spec] of Object.entries(c.boundaries ?? {})) serveBoundary(name, spec);
    const line = startLine(c.config);
    let fails = [];
    try {
      if (c.expect?.exitNonZero) {
        const code = await Promise.race([line.exited, sleep(3000).then(() => "still running")]);
        if (code === "still running" || code === 0) fails.push(`expected the line to refuse to start; it ${code === 0 ? "exited 0" : "kept running"}`);
      } else if (!(await waitForPort(port, line.exited))) {
        fails.push("the line never started listening");
      } else {
        for (const [i, step] of steps.entries()) {
          if (step.waitMs) { await sleep(step.waitMs); continue; }
          if (step.setBoundary) { serveBoundary(step.setBoundary.name, step.setBoundary); continue; }
          if (step.expectState) {
            // {"id": ..., "total": n}: what the lines reported, summed, plus the seed
            const e = step.expectState, msgs = stateLog.filter((m) => (m.counters ?? []).some((x) => x.id === e.id));
            const sum = msgs.flatMap((m) => m.counters).filter((x) => x.id === e.id).reduce((a, x) => a + Number(x.delta), 0);
            const f = [];
            if (!msgs.length) f.push(`state service received no sync for ${e.id} (got ${stateLog.length} syncs: ${JSON.stringify(stateLog).slice(0, 200)})`);
            else {
              if (e.delta !== undefined && Math.abs(sum - e.delta) > 1e-6) f.push(`state deltas for ${e.id} sum to ${sum}, expected ${e.delta}`);
              if (!msgs.every((m) => m.instance && m.boundary)) f.push("a sync without its boundary id or instance");
              if (e.boundary && !msgs.every((m) => m.boundary.includes(e.boundary))) f.push(`sync names boundary ${msgs[0].boundary}, expected ${e.boundary}`);
              const bad = msgs.flatMap((m) => m.counters).find((x) => x.id === e.id && (x.start % x.window !== 0));
              if (bad) f.push(`window start ${bad.start} is not aligned to its ${bad.window} s window`);
            }
            fails.push(...f.map((x) => `step ${i + 1}: ${x}`));
            if (f.length) break;
            continue;
          }
          const before = seen.length;
          const t0 = Date.now();
          const got = step.request.method === "CONNECT" ? await tunnel(port, step.request) : await send(port, step.request);
          const stepFails = await check(step.expect, got, Date.now() - t0, before);
          fails.push(...stepFails.map((f) => (steps.length > 1 ? `step ${i + 1}: ${f}` : f)));
          if (stepFails.length) break;
        }
      }
    } catch (err) {
      fails.push(`error: ${err.message}`);
    } finally {
      line.child.kill();
      await Promise.race([line.exited, sleep(1000)]);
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
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
