# Line 0.1 modules

What each module does, precisely enough to test. The configuration of each is defined in [schema/line.schema.json](schema/line.schema.json); the conformance cases are in [conformance/cases/](conformance/cases/). Everything here is **draft** until every implementation passes its cases.

## Rules for every module

- **Declared or absent.** A module that is not declared does nothing and, where the language allows, is not loaded. A module that is declared but not provided by an implementation is a refusal to start.
- **Errors are Problem Details.** Every response a module generates itself is [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) `application/problem+json` with `type`, `title`, `status` and `detail`.
- **A refused request never reaches the upstream.**
- **Credentials pass through.** Modules that check a credential do not remove or rewrite it.
- **Order.** Modules apply in this order, outermost first: `telemetry`, `cors`, `auth`, `rateLimit`, `routes`, `meter`, `timeouts`, then the core proxy. Telemetry therefore records refused requests too, CORS preflights are answered before authentication (browsers send preflights without credentials), a `consumer` rate-limit key sees the identity `auth` established, and `meter` counts only what reaches the upstream, by the operation `routes` matched.

**A hub.** A top-level `hub: {url, token}` turns on `telemetry` and `meter` reporting to a hub, and gives an `apiKey` declared without `keys` the hub's consumer list. It fills in only what is absent and never declares `auth`. See [HUB.md](HUB.md).

## timeouts

| Setting | Meaning |
|---|---|
| `connect` | Longest wait to open a connection to the upstream. Exceeded: `504`. |
| `upstream` | Longest wait from sending the request to receiving the upstream's response headers. Exceeded: `504`. |
| `idle` | How long the line keeps an idle client connection open. |

## cors

Applies when a request carries an `Origin` header.

- **Preflight** (`OPTIONS` with `Access-Control-Request-Method`): answered by the line, never forwarded. Allowed origin: `204` with `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods` (the configured `methods`, default `GET, HEAD, POST, PUT, PATCH, DELETE`), `Access-Control-Allow-Headers` (the configured `headers`, or the requested headers if none are configured), `Access-Control-Max-Age` in seconds if `maxAge` is set, `Access-Control-Allow-Credentials: true` if `credentials` is true, and `Vary: Origin`. Origin not allowed: `403`.
- **Actual request**: forwarded. If the origin is allowed, the response gets `Access-Control-Allow-Origin` (and `Access-Control-Allow-Credentials` when configured) and `Vary: Origin`. If not, no CORS headers are added; the browser enforces the refusal.
- `origins: ["*"]` allows any origin. With `credentials: true` the line echoes the request's origin instead of `*`, as the Fetch standard requires.

## auth

One or more methods; a request passes if **any** method accepts it. No credential, or none that is valid: `401` with `WWW-Authenticate` (`Bearer` when `jwt` is configured). A valid JWT missing a required scope: `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`.

**apiKey** reads the key from the named header or query parameter and checks it against the `keys` source, a `file:` URL to a YAML or JSON document:

```yaml
keys:
  - consumer: acme          # the identity a consumer rate limit counts against
    key: k_live_abc123      # either the key itself...
  - consumer: globex
    sha256: 9f86d0818...    # ...or the lowercase hex SHA-256 of it
```

A `file:` source is read at startup. A key source that cannot be read is a refusal to start.

**Consumers from a URL.** `keys` may instead be an `https:` (or `http:`) URL serving the same document as JSON, such as a consumer list a hub publishes. `key` pins the ES256 public key it must be signed with, exactly as a boundary is signed ([BOUNDARIES.md#signatures](BOUNDARIES.md#signatures)): a detached signature at `<keys>.sig` over the exact bytes served. At startup a list that cannot be fetched, parsed or verified is a refusal to start. The line re-fetches it every `refresh` (default `60s`); a valid new list replaces the old one for the next request, so a revoked key stops working within one refresh, and a list that fails keeps the last good one in force. Without `key` the list is used unsigned; use that only where the transport is trusted.

Each entry may name the consumer's **plan**: `{consumer: acme, sha256: ..., plan: growth}`. The plan travels with the consumer: the meter reports it and prices by it.

**Plan limits.** A keys document may also set limits for its plans:

```yaml
plans:
  growth:
    rateLimit: {limit: 1000, window: 60s}   # requests per window, per consumer
    budget: {limit: 50, window: 24h}        # spend per window, per consumer, at the meter's prices
keys:
  - {consumer: acme, sha256: ..., plan: growth}
```

A plan's `rateLimit` is named `plan` and counts each consumer on the plan separately. It applies alongside the line's own limit and its boundaries' (see [rateLimit](#ratelimit)), whether or not the line declares `rateLimit`, and appears in `RateLimit-Policy` and `RateLimit` only on requests from consumers on that plan. A plan's `budget` is named `plan` and is enforced by the meter exactly as a `meter.budget` with `key: consumer` is; a keys document that sets a budget is refused by a line without `meter` (at startup: a refusal to start; on refresh: the last good list stays in force). Settings other than these, a `limit` that is not positive or a `window` that is not a duration are refused the same way. When a refresh changes a plan's limits, its counts start again. Plan limits are counted by each line on its own; shared counting across a boundary is for boundary limits.

**jwt** reads `Authorization: Bearer <token>`. Signing keys come from the issuer's metadata: `<issuer>/.well-known/openid-configuration`, falling back to `<issuer>/.well-known/oauth-authorization-server` ([RFC 8414](https://www.rfc-editor.org/rfc/rfc8414)), then its `jwks_uri`. Required: a supported signature (`RS256` or `ES256`) by a key in that set, `iss` equal to `issuer`, `aud` containing `audience` when configured, `exp` in the future and `nbf` (if present) in the past, with 60 seconds of leeway. Scopes are read from `scope` (space-separated) or `scp` (array). The consumer identity is `sub`. The key set is fetched on first use and refetched when a token names an unknown `kid`, at most once a minute.

**Audience by path.** `audience` may be one string or a list; a token passes if its `aud` contains any of them. `audiences` sets them per path instead: a list of `{prefix, audience}`, where the longest `prefix` that matches the request path wins and `audience` (a string or a list) replaces the line-wide one. In an audience, `{segment}` stands for the path segment right after the prefix; an audience whose `{segment}` would be empty is skipped, and a path left with no audience at all lets no token through. So one line can stand in front of an MCP server whose toolsets are each their own protected resource ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)):

```yaml
jwt:
  issuer: https://id.example.com
  audience: https://api.example.com
  audiences:
    - prefix: /mcp
      audience: [https://api.example.com/mcp, "https://api.example.com/mcp/{segment}"]
```

**Pointing clients at the authorization server.** `jwt.resourceMetadata` is the URL of the resource's protected-resource metadata ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)). When set, every `401` and `insufficient_scope` `403` adds `resource_metadata="<url>"` to its `Bearer` challenge, so an OAuth client whose token is missing, expired or revoked can find where to get a new one. An `audiences` entry may set its own `resourceMetadata`, which wins on its prefix; `{segment}` is filled as it is for audiences, and one that would be empty falls back to the line-wide value. A `401` carries `error="invalid_token"` only when the request sent a credential ([RFC 6750 §3.1](https://www.rfc-editor.org/rfc/rfc6750#section-3.1)).

**A token's plan.** `jwt.plan` takes a consumer's plan from the token: `{claim, scope, values, otherwise}`. The plan is the value of `claim` when the token carries `scope` (if set) and the value is one of `values` (if set); otherwise it is `otherwise` (if set), and otherwise the token passes with no plan; it is never refused for its plan. The scope says what was granted and the claim what was paid for; both have to agree.

```yaml
jwt:
  issuer: https://id.example.com
  plan: {claim: tier, scope: "api:pro", values: [pro, business], otherwise: free}
```

**Anonymous callers.** `anonymous` lets a request that presents no credential at all through as a consumer (`consumer`, default `anonymous`) on a plan: the first of `origins` whose `origin` matches the request's `Origin` header (or, without one, the origin of its `Referer`), else `plan`. An `origin` is matched exactly (scheme, host and port), or, written `https://*.example.com`, any subdomain of that host over that scheme, never the host itself. A request that presents a credential that is not valid is refused as before; it is never let through as anonymous. A credential header or query parameter that is present but empty counts as no credential, the same in a header as in the query. A browser can claim any origin it likes, so an origin decides limits, never entitlement: give it a plan with limits, not one that pays.

```yaml
auth:
  anonymous:
    plan: free
    origins:
      - {origin: "https://example.com", plan: site}
      - {origin: "https://*.example.com", plan: site}
```

**Plans for every method.** A plan a token or an anonymous caller is on has the limits the `apiKey` keys document sets for it, exactly as a key's plan does. All anonymous callers are one consumer, so they share their plan's limits, unless `perClient: true`: then the anonymous plan's rate limits are counted per client address (the line's `trustedProxies`, README), so one busy caller cannot spend everyone's allowance. The consumer is still `anonymous` in metering and telemetry.

A plan's `rateLimit` may be a list of `{limit, window}` (per second and per day, say); each is counted per consumer. One is named `plan`; with several, each is named `plan-<window>` as written (`plan-1s`, `plan-24h`). Two limits in one plan with the same window length (`60s` and `1m`) are refused.

**Identity for the upstream.** `identity` tells the upstream who crossed the line, so it can serve each consumer and plan differently without checking credentials itself:

```yaml
auth:
  identity:
    secret: env:LINE_IDENTITY_SECRET    # or a file: URL; never the secret itself
```

The line removes any `Line-Consumer`, `Line-Plan` and `Line-Identity` headers a caller sent, and on each request it lets through sets `Line-Consumer` to the consumer, `Line-Plan` to its plan (absent when it has none) and `Line-Identity: t=<unix seconds>,v1=<signature>`, where the signature is the lowercase hex HMAC-SHA256, keyed by the secret, of `<t>.<consumer>.<plan>` (the plan empty when it has none). An upstream accepts the headers only when the signature matches and `t` is within five minutes of its clock. A secret that is missing or empty is a refusal to start.

## rateLimit

A fixed window of `window` length, counted per key: the client IP (`ip`, the default), the identity from `auth` (`consumer`; a request with no identity is counted by IP), or one shared counter (`global`). Every response carries the IETF RateLimit headers ([draft-ietf-httpapi-ratelimit-headers](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/)):

```
RateLimit-Policy: "default";q=100;w=60
RateLimit: "default";r=99;t=42
```

`q` is the limit, `w` the window in seconds, `r` the requests remaining, `t` the seconds until the window resets. Over the limit: `429` with `Retry-After` set to `t`.

Counters are local to one line. Shared counters across lines are a boundary service, not part of this module.

## routes (reverse mode only)

- **rules**: the longest matching `prefix` sends the request to that rule's `upstream` instead of the line's. With `stripPrefix: true` the prefix is removed before forwarding. No rule matches: the line's own `upstream`.
- **openapi**: only requests whose method and path match an operation in the OpenAPI document pass (path templates like `/orders/{id}` match one segment). Anything else: `404`, or `405` when the path exists but the method does not. Read at startup; unreadable is a refusal to start.
  - **The server's path.** As OpenAPI defines them, paths are relative to the server: the path of the document's first `servers` URL (absolute or relative, its variables replaced by their defaults, without a trailing `/`) is the prefix every operation's path is matched under. `https://api.example.com/v1` with `/orders/{id}` matches `/v1/orders/42` and not `/orders/42`. No `servers`, or a server with no path: no prefix. The request is forwarded with its path unchanged.
- **unmatched**: what happens to a request that matches no operation. `reject` (the default) answers `404` or `405` as above. `pass` forwards it like any other request: the OpenAPI then names operations (for `meter`) without limiting what the line carries, for a line in front of more than one API.
- **overlay**: an OpenAPI Overlay applied to `openapi` before matching. Not yet provided by any implementation, so declaring it is a refusal to start.

## telemetry

Sends OpenTelemetry signals over OTLP/HTTP with JSON encoding to `otlp` (`/v1/traces`, `/v1/logs`, `/v1/metrics`), in batches at least every 5 seconds. For each request:

- **Trace context.** The line continues an incoming W3C `traceparent`, or starts a trace, and sends the upstream a `traceparent` naming its own span.
- **traces**: one `SERVER` span named `<METHOD>`, with `http.request.method`, `url.path`, `http.response.status_code` and `server.address`.
- **logs**: one record per request with the same attributes, in the span's trace.
- **metrics**: the `http.server.request.duration` histogram, in seconds.

The resource carries `service.name` (the line's `name`, or `line`), `service.instance.id` (random, fixed for the life of the process, so two lines with one name stay apart), and what the line is: `line.mode`, `line.upstream` (reverse mode), and `line.modules`, the modules in force (declared, or applied by a boundary) in order, comma-separated. That is what a hub needs to draw the map. Telemetry never delays or fails a request: if the collector is down, signals are dropped.

## meter

The economics of the traffic crossing the line: what it costs, and what it earns. In `reverse` mode the line meters value **produced** (an API you offer); in `forward` mode, value **consumed** (the APIs and AI models your application calls). A reverse line in front of a provider your application calls — an AI model API, say — is consumption too: set `direction: consumed`. A line with `meter` can tell you, for any web, mobile or AI application, who called what, how much, and at what price.

For every request that reaches the upstream, the meter records, by **operation** and **consumer**:

- **calls**, and **errors** (responses `400` and above).
- **bytesIn** (request body) and **bytesOut** (response body).
- **inputTokens** and **outputTokens**, read from AI responses: the `usage` object of a JSON body, as OpenAI (`prompt_tokens`, `completion_tokens`) or Anthropic (`input_tokens`, `output_tokens`) shape it, or the last `usage` in a `text/event-stream`. Bodies are read as they pass; the client receives exactly what the upstream sent, as it was sent.
- **cost**, in `currency` (default `USD`), from the first rule in `prices` that matches. A rule matches on any of `operation`, `host`, `method` and `plan` it names (none named: every request) and prices it at `call` per call, `megabyte` per MB of bytesIn plus bytesOut (10^6 bytes), `inputTokens` and `outputTokens` per million tokens. **Errors cost nothing**: they are counted, never priced. Cost is rounded to 6 decimal places.

**Seeing inside consumption.** A forward line carries HTTPS calls as `CONNECT` tunnels it cannot read, so it meters them per host (`CONNECT api.openai.com:443`), as calls and bytes, without tokens. For the full economics of a provider your application consumes — tokens and cost per operation — put a reverse line in front of that provider and point your SDK's base URL at it (for example `OPENAI_BASE_URL=http://127.0.0.1:8080/v1` with `upstream: https://api.openai.com`).

The **operation** is the `operationId` of the OpenAPI operation `routes` matched; without one, `<METHOD> /<first path segment>` in reverse mode, and `<METHOD> <host>` in forward mode, so consumption is broken down by the provider called. The **consumer** is the identity `auth` established, or `anonymous`. The **plan** is the plan `auth` found for that consumer, if any.

**expose** names a path at which the line answers `GET` with the usage so far, as JSON, to clients on the loopback interface only; from anywhere else that path is proxied like any other. The usage request itself is not metered.

```json
{
  "line": "orders-edge",
  "direction": "produced",
  "currency": "USD",
  "since": "2026-12-06T18:00:00Z",
  "totals": { "calls": 3, "errors": 0, "bytesIn": 0, "bytesOut": 512, "inputTokens": 0, "outputTokens": 0, "cost": 0.75 },
  "operations": [
    { "operation": "getOrder", "consumer": "acme", "calls": 3, "errors": 0, "bytesIn": 0, "bytesOut": 512, "inputTokens": 0, "outputTokens": 0, "cost": 0.75 }
  ]
}
```

`operations` is sorted by cost, then calls, highest first. Usage is kept in memory and starts again when the line restarts (or a boundary refresh rebuilds it).

**MCP tools.** When `routes` named no operation and the request is a single JSON-RPC 2.0 message whose `method` is `tools/call` with a string `params.name` (an [MCP](https://modelcontextprotocol.io) tool call), the operation is `tools/call <name>`, so each tool is metered on its own instead of every call counting as `POST /mcp`. The line reads at most the first 1 MiB of a `POST` request with a JSON content type to find it, forwards the body unchanged, and falls back to the usual operation for anything else: a batch, another method, a body that is not JSON.

**model.** When an AI response names its `model` (in its JSON body, or in any event of a stream), usage is broken down by model too: each entry in `operations` carries `"model"`. A consumer with a plan adds `"plan"`. Operation, consumer, model and plan together identify an entry.

**plans.** Prices can come from a provider's published plans instead of being written by hand: `plans: {url: <API Commons Plans document>}`, such as the plans [APIs.io](https://apis.io) publishes for each provider, each price with the page and date it was read from. A call is priced from the plan named by `plans.plan`, or, without one, from the plan whose name matches the response's `model` (compared as lowercase words joined by `-`, the longest plan name that begins the model's wins, so `gpt-6.1-sol-2026-08-21` finds `GPT-6.1 Sol`). Within a plan, `metered` entries whose metric is `tokens` and whose name is `input` or `output` price tokens, and those whose metric is `requests` or `calls` price each call, at `price` per `unit`. A rule in `prices` that matches a call wins over the plans. The document is read at startup; unreadable is a refusal to start. The usage JSON then carries `"pricing": {"source": "<url>", "modified": "<its modified date>"}`, so every number says where its price came from.

**budget.** `budget: {limit: <amount>, window: <duration>, key: global|consumer}` caps spend in `currency` per fixed window (`key` defaults to `global`). Once the spend in the current window has reached `limit`, requests are refused with `429` Problem Details (`"title": "Budget Exhausted"`) and `Retry-After` until the window ends, without reaching the upstream; the call that crosses the limit is the last one let through, since its cost is known only once it is answered.

**telemetry.** When the line also declares `telemetry` with the `metrics` signal, the meter's totals are exported with its metrics as cumulative sums: `line.meter.calls`, `line.meter.errors`, `line.meter.bytes` (attribute `line.meter.flow`: `in` or `out`), `line.meter.tokens` (`line.meter.flow`: `input` or `output`) and `line.meter.cost`, each with the attributes `line.meter.operation`, `line.meter.consumer`, `line.meter.direction`, `line.meter.currency` and, when known, `line.meter.model` and `line.meter.plan`.
