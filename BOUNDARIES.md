# Line 0.1 boundaries

A **boundary** is a policy floor shared by many lines: the minimums every line in it enforces, whatever its own configuration says. Boundaries **federate**: a boundary names parent boundaries, owned by other teams or organizations, and their floors apply too. A line may always be stricter than its boundaries; it can never be looser.

The schema is [schema/boundary.schema.json](schema/boundary.schema.json); the conformance cases are in [conformance/cases/boundaries.json](conformance/cases/boundaries.json). Everything here is the open, file-based form: a boundary is a document at a URL, and nothing else is needed. A hosted service that authors, signs and distributes boundaries is a convenience on top of this, never a requirement.

## Joining a boundary

```yaml
line: "0.1"
mode: reverse
listen: ":8080"
upstream: https://orders.internal.example.com
boundary:
  url: https://policy.example.com/boundaries/payments.json
  key: https://policy.example.com/keys/payments.jwk
```

**Startup.** The line fetches the boundary and every parent, verifies each, and combines them with its own configuration. If any of that fails — a document cannot be fetched or parsed, a signature is missing or wrong, a key is unknown, a parent chain loops or is deeper than 8, or the combined configuration is invalid — the line refuses to start.

**Refresh.** The line re-fetches the whole chain every `refresh` of the boundary it names (default `60s`). If the chain changed and is valid, the line rebuilds its modules from the new combination and switches to them; requests in flight finish on the old ones, and rate-limit counters start again. If anything fails, the line keeps enforcing the last good chain and logs why. A refresh never stops a line and never loosens it because something went wrong.

## Signatures

When `key` is set, the boundary must be signed, and the line verifies it before using it.

- `key` is the URL of an **ES256 public key as a JWK** (`kty: EC`, `crv: P-256`). It is pinned by whoever configures the line or the child boundary — never read from the boundary itself, which could name any key it liked.
- The signature is **detached**: `<url>.sig` holds the base64url-encoded ES256 signature (64 bytes, r‖s) over the **exact bytes** of the boundary document as served. No canonicalization; change one byte and the signature fails.
- A parent is named the same way, `{url, key}`, so each owner in a federation pins the keys of the boundaries it trusts.
- Without `key`, the boundary is used unsigned. Use that only where the transport is trusted.

## The floor

| Floor | Combined with the line's own module |
|---|---|
| `require` | Modules the line must declare itself. One missing is a refusal to start. |
| `timeouts` | Each of `connect`, `upstream`, `idle`: the shorter wins. |
| `rateLimit` | Enforced **alongside** the line's own limit, never instead of it. Each limit counts separately and every response lists all of them in `RateLimit-Policy` and `RateLimit`; exceeding any one is a `429`. The line's own limit is named `default`; a boundary's is `boundary`, its parent's `boundary-2`, and so on up the chain. |
| `cors` | Only origins both allow: the intersection (`*` allows whatever the other side allows). `methods` and `headers` intersect when both are set; `credentials` only if both allow it; the shorter `maxAge`. If the line declares no `cors`, the floor's applies as it is. |
| `budget` | A spend cap enforced **alongside** the line's own `meter.budget`, at the prices the line's `meter` sets: a boundary limits what a line may spend, never what it charges. A line under a budget must declare `meter`, or it refuses to start. |
| `telemetry` | Signals go to every collector named, the line's and the boundary's. `signals` is the union; `sampleRate` the higher. If the line declares no `telemetry`, the floor's applies. Telemetry resources carry `line.boundary.id` and `line.boundary.version` of the boundary the line names. |

`auth` and `routes` cannot be set by a floor, only required: what a line authenticates against and where it routes are the line owner's to decide.

## Federation

The effective floor is the combination of the boundary and all its ancestors, using the same rules: `require` is the union, timeouts the shortest, every `rateLimit` applies, `cors` the intersection, `telemetry` the union. A team can add rules under a company boundary, and nothing a team writes can remove one of the company's.

## Shared state

A boundary's limits are the boundary's, not each line's: a rate limit of 1,000 a minute should mean 1,000 across every line in it. A boundary that names **`state`** gets exactly that.

```json
{ "boundary": "0.1", "id": "...", "version": "v3",
  "state": { "url": "https://hub.example.com/i/<token>/state" },
  "floor": { "rateLimit": { "limit": 1000, "window": "60s" }, "budget": { "limit": 500, "window": "24h" } } }
```

With `state`, that boundary's `rateLimit` and `budget` are counted across every line enforcing it. The line's own limits (`default`) and those of boundaries without `state` stay local.

**Windows** are aligned to the clock, so every line agrees which window a request falls in: a window of `w` seconds starts at `floor(unix time / w) * w`.

**Counters** are named `<kind>/<name>/<key>`: `kind` is `rateLimit` or `budget`; `name` is the limit's name (`boundary`, `boundary-2`, …); `key` is `global`, `ip:<address>` or `consumer:<id>`.

**Sync.** A line counts locally and, at least once a second while any shared counter has changed, sends what it added since its last sync:

```
POST <state.url>/sync
Content-Type: application/json

{ "boundary": "<the boundary's id>", "instance": "<the line's service.instance.id>",
  "counters": [ { "id": "rateLimit/boundary/ip:203.0.113.9", "window": 60, "start": 1765000020, "delta": 3 } ] }
```

The service adds each `delta` to the counter's total for that window across every line, and answers with the totals, including this line's:

```json
{ "counters": [ { "id": "rateLimit/boundary/ip:203.0.113.9", "start": 1765000020, "total": 812 } ] }
```

A line enforces **the last total it was told plus what it has counted since**. Budgets sync spend the same way, with `delta` an amount in the line's currency.

**Failure.** If the state service cannot be reached, the line keeps counting and enforcing locally on the last totals it knew, keeps retrying, and logs it. Shared state never stops a line, and never stops traffic on its own.

**Consistency.** Shared limits are eventually consistent: across many lines, a limit can be exceeded by what the lines admit between two syncs (at most a second's traffic). That is the price of never putting a network call in front of a request.
