# Line 0.1 command line

Every implementation ships one command, `line`, that a person or an agent can drive without knowing how a gateway works. It writes a working configuration, says exactly what is wrong with one and how to fix it, and explains what a line does. With `--json`, every command answers in JSON for an agent to act on.

The conformance cases are in [conformance/cases/cli.json](conformance/cases/cli.json).

## line &lt;config&gt;

Runs a line (also `line run <config>`).

## line init --from &lt;source&gt; [--out &lt;file&gt;] [--mode reverse|forward] [--direction produced|consumed] [--force] [--json]

Writes a configuration that starts as it is, with a comment on every setting saying what it does, so whoever reads it learns as they go. `--direction consumed` marks a reverse line in front of a provider your application calls, so its meter counts spend, not revenue. `--out` defaults to `line.yaml`; an existing file is never overwritten without `--force`.

`--from` is a URL or a file:

| Source | What `init` writes |
|---|---|
| An **OpenAPI** document (has `openapi:`) | `upstream` from `servers[0].url`; `routes.openapi` pointing at the document, so only its operations pass; `meter`, so the line reports the API's economics from the first call; and, as comments, the `auth` its `securitySchemes` call for. |
| An **APIs.json** index (has `apis:`) | The same, from the first API's `baseURL` and its `OpenAPI` property. |
| Any other URL | A plain reverse line in front of it, with `meter`. |
| `--mode forward` | A forward line, with `meter` breaking consumption down by the provider called. HTTPS calls are tunnels the line cannot read; for token-level economics of one provider, `init --from` that provider's URL with `--direction consumed` and point your SDK's base URL at the line. |

With `--json` it answers `{"written": "<file>", "modules": [...], "next": ["<what to do next>", ...]}`.

## line check &lt;config&gt; [--json]

Everything a line does before it listens — reading the configuration, every module, the boundary chain — without listening. Exit `0` when it would start, `1` when it would refuse.

With `--json` it answers `{"valid": true|false, "errors": [{"path": "<dotted path>", "message": "<what is wrong>", "fix": "<what to do>"}]}`. `path` names the setting (`modules.cors.origins`, `boundary`, `upstream`); `fix` is a concrete instruction an agent can follow.

## line explain &lt;config&gt; [--json]

What this line does, in plain language, module by module in the order they apply. With `--json`: `{"mode": "...", "upstream": "...", "boundary": "<url or null>", "modules": [{"module": "<name>", "does": "<one sentence>"}]}`.

## line build &lt;config&gt; [--out &lt;file&gt;] [--json]

Where an implementation compiles modules in rather than loading them on demand, `line build` makes a line that carries only the modules this configuration runs: the ones it declares, the ones they imply (`rateLimit` under `auth.apiKey`), and, with a boundary, the ones its floor applies now. The code a line carries grows with what it declares. With `--json`: `{"written": "<path>", "bytes": <n>, "modules": [...], "without": [...]}`.

A line given a configuration that declares a module it was built without refuses to start, and `line check` reports it with the fix. If a boundary later requires a module the line lacks, the refresh is refused and the line keeps its last good build. Implementations that load modules only when declared (line-js, line-python, line-java) need no build step.

## line mcp

Serves the same functions to any agent as a [Model Context Protocol](https://modelcontextprotocol.io) server over stdio: newline-delimited JSON-RPC 2.0, protocol version `2025-06-18`. Add it to an agent as the command `line mcp`.

| Tool | Arguments | Result (`structuredContent`) |
|---|---|---|
| `line_init` | `from`, `out` (required), `mode`, `upstream`, `force` | what `init --json` answers |
| `line_check` | `config` (required) | what `check --json` answers |
| `line_explain` | `config` (required) | what `explain --json` answers |
| `line_module` | `module` (optional) | `{"modules": [{"module", "does", "example", "docs"}]}`: what each module does, a YAML block that turns it on, and where it is specified; one module when named, every module this build provides when not |
| `line_usage` | `url` (default `http://127.0.0.1:8080/_line/usage`) | the usage a running line's `meter` exposes |

Every result also carries its JSON as one `text` content block. A tool that fails — a refusal, a file that exists, a line that cannot be reached — answers with `isError: true` and a message saying what to do, never a protocol error. An agent's loop is: `line_init`, `line_check` (and edit the file until it is valid, using `line_module` to learn each module), run the line, then `line_usage`.
