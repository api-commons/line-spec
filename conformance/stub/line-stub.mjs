#!/usr/bin/env node
/**
 * line-stub.mjs — NOT an implementation. The smallest program that passes the
 * core suite, kept here only to prove the runner works before any real line
 * exists. It reads JSON configs only and implements no modules, so it refuses
 * any configuration that declares one, as the spec requires.
 *
 *   node conformance/stub/line-stub.mjs <config.json>
 */
import http from "node:http";
import net from "node:net";
import { readFileSync } from "node:fs";

const fail = (msg) => { console.error(`line-stub: ${msg}`); process.exit(1); };
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (config.line !== "0.1") fail(`unsupported line version ${config.line}`);
if (config.modules && Object.keys(config.modules).length) fail(`modules not implemented: ${Object.keys(config.modules).join(", ")}`);
if (config.mode === "reverse" && !config.upstream) fail("reverse mode needs an upstream");
if (config.mode === "forward" && config.upstream) fail("forward mode takes no upstream");
if (!["reverse", "forward"].includes(config.mode)) fail(`unknown mode ${config.mode}`);
const [host, port] = config.listen.split(/:(?=\d+$)/);

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
function clean(headers) {
  const named = String(headers.connection ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k) && !named.includes(k)));
}

function problem(res, status, title, detail) {
  res.writeHead(status, { "content-type": "application/problem+json" });
  res.end(JSON.stringify({ type: "about:blank", title, status, detail }));
}

function proxy(req, res, target) {
  const headers = clean(req.headers);
  headers.host = target.host;
  headers.forwarded = [headers.forwarded, `for="${req.socket.remoteAddress}";proto=http;host="${req.headers.host ?? ""}"`].filter(Boolean).join(", ");
  const out = http.request({ host: target.hostname, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers }, (up) => {
    res.writeHead(up.statusCode, clean(up.headers));
    up.pipe(res);
  });
  out.on("error", (e) => problem(res, 502, "Bad Gateway", e.message));
  req.pipe(out);
}

const server = http.createServer((req, res) => {
  if (config.mode === "reverse") {
    const base = new URL(config.upstream);
    const incoming = new URL(req.url, "http://line");
    const target = new URL(base);
    target.pathname = (base.pathname.replace(/\/$/, "") + incoming.pathname) || "/";
    target.search = incoming.search;
    return proxy(req, res, target);
  }
  if (!/^https?:\/\//.test(req.url)) return problem(res, 400, "Bad Request", "forward mode needs an absolute-form request");
  proxy(req, res, new URL(req.url));
});

server.on("connect", (req, client, head) => {
  const [h, p] = req.url.split(/:(?=\d+$)/);
  const upstream = net.connect(Number(p), h, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  client.on("error", () => upstream.destroy());
});

server.listen(Number(port), host || undefined);
