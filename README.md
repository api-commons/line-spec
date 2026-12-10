# Line — a composable edge

**Line** is a gateway you build out of only what you declare. The baseline is a proxy with one setting — `forward` or `reverse` — and every capability beyond that (auth, rate limits, CORS, routing, telemetry, and the rest) is a module you turn on with a few lines of configuration. A module you don't declare is not loaded. No gateway bloat.

This repository is the **specification**: the configuration schema, the boundary (central policy) schema, examples, and the conformance suite. Lines are implemented in four languages, each its own repository, and each must pass the same suite:

| Implementation | Package | Status |
|---|---|---|
| `line-go` | `github.com/api-commons/line-go` | core, seven modules, boundaries, CLI, MCP (190/190) |
| `line-js` | `@api-commons/line` | core, seven modules, boundaries, CLI, MCP (190/190) |
| `line-python` | `apicommons-line` | core, seven modules, boundaries, CLI, MCP (190/190) |
| `line-java` | `org.apicommons:line` | core, seven modules, boundaries, CLI, MCP (190/190) |

## The vocabulary

- **Composable edge** — the category. An edge assembled from declared parts, rather than a product you switch features off in.
- **Line** — one running edge: the core proxy plus the modules its configuration declares. You draw a line in front of an API, or around the clients that call out.
- **Boundary** — a policy floor shared by many lines. Lines pull it, verify it, and enforce it underneath their own configuration: a line may be stricter than its boundary, never looser.
- **Federated boundaries** — boundaries owned by different teams or organizations, chained through `parents`. The effective floor is the strictest combination of the chain, so a company-wide rule holds in every team's line without any team handing over its configuration.

## The baseline

```yaml
line: "0.1"
mode: reverse
listen: ":8080"
upstream: https://api.example.com
```

That is a complete line. In `reverse` mode it forwards method, path, query, headers and body to the upstream unchanged; strips hop-by-hop headers; adds an [RFC 7239](https://www.rfc-editor.org/rfc/rfc7239) `Forwarded` header and nothing else; and answers an unreachable upstream with `502` as [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details. In `forward` mode there is no upstream — clients send absolute-form requests or open `CONNECT` tunnels, and the line carries them.

`trustedProxies: 2` (optional, default 0) is how many proxies stand in front of the line, a CDN and a load balancer say. Each appends the address it was called from to `X-Forwarded-For`, so the line takes the client's address as the entry that many from the right, and believes nothing further left, which the client could have written. With too few entries, or 0, the client is the connection's own address. Every module that keys by address (rate limits, budgets, `Forwarded`) uses it.

`health: /healthz` (optional) names a path the line answers itself: `GET` or `HEAD` on it returns `200` with `{"status": "ok"}` before any module runs, so a load balancer's checks are never authenticated, limited, metered, recorded or sent upstream. Any other method on it is proxied as usual.

## Adding modules

```yaml
line: "0.1"
name: orders-edge
mode: reverse
listen: ":8080"
upstream: https://orders.internal.example.com/v2
boundary:
  url: https://policy.example.com/boundaries/payments.json
  key: https://policy.example.com/keys/payments.jwk
modules:
  timeouts:  { connect: 2s, upstream: 30s }
  auth:
    jwt: { issuer: https://id.example.com, audience: orders, scopes: [orders:read] }
  rateLimit: { limit: 100, window: 60s, key: consumer }
  cors:      { origins: [https://app.example.com] }
  telemetry: { otlp: https://otel.example.com }
```

The modules defined in 0.1 are `timeouts`, `auth` (API key, JWT), `rateLimit`, `cors`, `telemetry`, `routes` and `meter` (the economics of the traffic) (prefix rules, or routes derived from an OpenAPI and Overlay). Exactly what each module does is in [MODULES.md](MODULES.md). All are **draft** until they pass in all four implementations; today they pass in all four (`routes.overlay` excepted, which every implementation refuses for now).

**A line never ignores a setting.** An invalid configuration, an unknown key, or a module the implementation does not provide is a refusal to start, never a silent default. That rule is itself a conformance case.

## Standards, not inventions

Where a standard exists, Line points at it: OpenAPI and OpenAPI Overlays for routes, AsyncAPI for event and streaming APIs, OAuth 2.1 / OpenID Connect and RFC 8414 metadata for auth, RFC 9457 for errors, the IETF RateLimit headers for limits, RFC 7239 for forwarding, OpenTelemetry (OTLP) for logs, metrics and traces, CloudEvents for audit, and [APIs.json](https://apisjson.org) for describing a line to the world.

## Repository layout

- [schema/line.schema.json](schema/line.schema.json) — a line's configuration (JSON Schema 2020-12)
- [schema/boundary.schema.json](schema/boundary.schema.json) — a boundary's policy bundle
- [examples/](examples/) — valid configurations; [tests/invalid/](tests/invalid/) — ones the schema must reject
- [MODULES.md](MODULES.md) — what each module does, precisely enough to test
- [conformance/](conformance/) — the language-neutral suite every implementation runs: 10 core, 44 module, 21 boundary, meter and CLI/MCP cases (116 in all)

## Checking it

```sh
pip install jsonschema pyyaml referencing
python3 validate.py                      # examples pass, tests/invalid are rejected

node conformance/run.mjs --cmd "<your line binary> {config}"
```

The runner starts your line as a process with a generated configuration, sends it real traffic, and checks what an echo upstream received. It needs only Node 18+, so it runs the same against all four languages. [conformance/stub/line-stub.mjs](conformance/stub/line-stub.mjs) is a throwaway stub that proves the runner works; it is not an implementation.

## Status

All four implementations pass all 131 cases: boundaries, federation and shared state ([BOUNDARIES.md](BOUNDARIES.md)), the `meter` economics module ([MODULES.md](MODULES.md#meter)), and the `line` command and `line mcp` server an agent can drive ([CLI.md](CLI.md)), with [agent skills](https://github.com/api-commons/agent-skills). The meter prices AI calls from providers' published plans, enforces budgets, and exports its economics over OTLP to the [Line hub](https://github.com/api-commons/line-hub) (private).

## Part of API Commons

A building block from **[API Commons](https://apicommons.org)** — open specifications for the APIs you produce and consume.

## License and trademark

Everything in this repository — the specification, schemas, examples, conformance suite and runner — is licensed **[Apache-2.0](LICENSE)**, as are the four implementations. Anyone may implement Line, including in commercial products.

"API Commons Line" and "Line Conformant" are trademarks of API Evangelist; the word "line" alone is not claimed. The license covers the work, not the names: see [TRADEMARKS.md](TRADEMARKS.md) for how to refer to Line, and for claiming that an implementation is **Line Conformant**.
