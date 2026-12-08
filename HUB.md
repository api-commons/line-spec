# Line 0.1 hub

A line runs on its own. A **hub** is where many lines are seen together: the survey of the map they draw, the consumers and plans they enforce, the economics of what crosses them. This document is the contract between a line and any hub. It is open, like the rest of the specification; a hub is any server that implements the [hub protocol](#the-hub-protocol) below.

**Status: draft**, like the modules, until every implementation passes the `hub` conformance cases.

## Turning it on

```yaml
line: "0.1"
name: payments
mode: reverse
upstream: https://payments.internal
hub:
  url: https://hub.example.com
  token: env:LINE_HUB_TOKEN
```

| Setting | Meaning |
|---|---|
| `url` | The hub's base URL, `https:` (or `http:` where the transport is trusted). No trailing path is assumed beyond what is written. |
| `token` | The line's hub token: `env:NAME` (an environment variable) or `file:PATH` (a file, as a path or a `file://` URL; trailing whitespace ignored). Never a literal: the token is a secret, and configurations are shared. A hub token belongs to one tenant of the hub; the hub knows the tenant from the token. An empty or unreadable token is a refusal to start. |
| `key` | Optional. A `file:` URL to the hub's ES256 public key (JWK), pinning it. Without it, see [the signing key](#the-signing-key). |

Every request a line makes to its hub carries `Authorization: Bearer <token>`.

The token is read when the line starts, and by anything that reports whether it would start (such as [`line check`](CLI.md)): a check without the token cannot fetch what the line needs from the hub, and says so as a problem with `hub.token`, not as a refusal from the hub. Reading and validating a configuration without starting it, as `line build` does, needs no token.

## What it turns on

`hub` fills in what is **absent**; anything the configuration declares itself wins, field by field.

- **telemetry.** If `modules.telemetry` is not declared, it is declared as `{otlp: <url>}`, and its exports carry the hub token. If it is declared without `otlp`, `otlp` is `<url>`. If it is declared with its own `otlp`, the line reports there and not to the hub.
- **meter.** If `modules.meter` is not declared, it is declared as `{}`, so the hub sees what crosses the line, by operation, consumer and plan.
- **consumers.** If `modules.auth.apiKey` is declared without `keys`, its keys are the hub's consumer list: `keys` is `<url>/line/v1/consumers`, `key` is the hub's signing key, and `refresh` keeps its default unless declared. The consumer list's plans, and their limits, come with it, exactly as for any [consumers from a URL](MODULES.md#auth).

Field by field means an `apiKey` that declares its own `key` keeps it, whether or not `hub.key` is set. The token goes with every request **to the hub's URL** (equal to `url`, or under `url` followed by `/`), whatever caused it: a telemetry module that declares the hub's own URL as its `otlp` still carries it, and nothing outside the hub's URL ever does.

`hub` **never changes who is admitted.** It does not declare `auth`, or any auth method, that the configuration did not: turning on a hub must not start refusing traffic a line was serving. To check keys against the hub's consumers, declare `apiKey` and say where the key is read from; the hub supplies the list.

The modules `hub` declares are declared modules: an implementation, or a [built binary](CLI.md#line-build), that does not provide one of them refuses to start, as for any module.

## The signing key

The consumer list is signed ([BOUNDARIES.md#signatures](BOUNDARIES.md#signatures)). With `hub.key`, the line verifies against that key. Without it, the line fetches `<url>/line/v1/key.jwk` once at startup, over the same authenticated connection, and pins it for the life of the process: a hub that rotates its key is picked up at the next start, never in the middle of one. A key that cannot be fetched or parsed is a refusal to start when `apiKey` takes its keys from the hub, and is not fetched at all otherwise.

## Failure

- At startup, a consumer list that cannot be fetched, parsed or verified is a refusal to start, as for any consumers from a URL. After startup, a refresh that fails keeps the last good list.
- Telemetry never delays or fails a request; a hub that is down loses signals, not traffic.
- A hub that answers `401` or `403` has refused the token. At startup that is a refusal to start when the consumer list is needed; otherwise it is a failed export.

## The hub protocol

What a hub serves, relative to `url`, for a request carrying a valid token:

| Request | Response |
|---|---|
| `GET /line/v1/consumers` | The tenant's consumer list: the [keys document](MODULES.md#auth) as JSON (`keys`, and `plans` if any). |
| `GET /line/v1/consumers.sig` | The detached ES256 signature (base64url, IEEE P1363) over the exact bytes of the consumer list served. |
| `GET /line/v1/key.jwk` | The tenant's ES256 public key as a JWK. |
| `POST /v1/traces`, `/v1/logs`, `/v1/metrics` | OTLP/HTTP with JSON encoding; the hub attributes the signals to the token's tenant. |

A request without a valid token: `401`. A hub may serve anything else besides; lines use only these.
