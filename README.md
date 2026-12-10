# magpie-opencode-acp-auth

A [Magpie](https://github.com/magpie-ai) provider plugin (`opencode-acp`) that bridges Anthropic Messages API requests (`/v1/messages`, streaming SSE & non-streaming JSON, `/v1/messages/count_tokens`) to a locally authenticated [OpenCode](https://opencode.ai) CLI running in ACP mode (`opencode acp`), exposing Google AI plan (`google-ai-plan/*`) models to Claude Code, OpenCode, and any Anthropic-compatible client connected to Magpie.

## Features

- **Zero credential scraping** — delegates authentication and quota tokens directly to your local `opencode` CLI (`opencode auth login`), modeled on `@magpie-community/opencode-agy-cli-auth`.
- **Dynamic model & effort discovery** — probes `opencode acp` `session/new` & `session/set_config_option` for all available `google-ai-plan/*` models and supported thinking effort variants (`minimal`, `low`, `medium`, `high`, `xhigh`), with disk caching and instant static fallback.
- **Full client-side tool bridging over MCP** — attaches a lightweight stdio MCP bridge (`mcp-server.mjs`) to each isolated ACP workspace while sandboxing OpenCode's built-in tools (`"*": "deny"`, `"bridge*": "allow"`). Client tool calls pause the SSE stream with `stop_reason: "tool_use"` and resume seamlessly when the client returns `tool_result` blocks (including multimodal base64 images and `<system-reminder>` blocks).
- **Gemini-safe JSON Schema sanitization** — resolves local `#/...` `$ref` pointers (with cycle detection), lowers `const` to `enum`, normalizes tuple `items`, guarantees typed `items` on arrays, and prunes dangling `required` keys so complex client tool schemas never trigger Gemini 400 validation errors.
- **Stateful session pooling & multi-turn reuse** — reuses warm ACP sessions across turns (even when clients preserve or strip `thinking` blocks), dynamically updates tool catalogs (`notifications/tools/list_changed`), isolates side/classifier system prompts, and cleanly reaps child process trees on Windows, macOS, and Linux.
- **Accurate pre-stream HTTP error codes** — propagates `401` (`X-Magpie-Sign-In: expired`), `429`, `503`, `400` (`X-Magpie-No-Retry: true`), and `502` responses before committing HTTP `200` SSE headers.

## Prerequisites

1. **OpenCode CLI v2.5+** installed and signed in to your Google AI subscription:
   ```bash
   opencode auth login
   opencode auth list
   ```
2. **Magpie** installed locally.

## Installation in Magpie

Copy or clone this repository into Magpie's `local-plugins` directory:

- **macOS / Linux**: `~/.config/magpie/local-plugins/opencode-acp-auth`
- **Windows**: `%USERPROFILE%\.config\magpie\local-plugins\opencode-acp-auth`

Then sign in and verify in Magpie:

```bash
magpie login opencode-acp
magpie plugin list
magpie models
```

You can now select `opencode-acp/<model-id>` (for example `opencode-acp/gemini-4-neon` or `opencode-acp/gemini-4-hydrogen`) in Claude Code or any client pointed at Magpie's gateway.

## Environment Variables

| Variable | Description |
| --- | --- |
| `OPENCODE_ACP_BIN` / `OPENCODE_BIN` | Optional explicit path to the `opencode` executable (auto-detected on `PATH`, `~/.opencode/bin`, `pnpm`, and `npm` locations by default). |
| `OPENCODE_ACP_CATALOG_CACHE` | Optional file path override for the cached ACP model catalog JSON. |
| `OPENCODE_ACP_NO_SYSTEM_PROXY` | Set to `1` on Windows to disable automatic inheritance of the WinINET system proxy (`HKCU\...\Internet Settings`) when `HTTPS_PROXY` / `HTTP_PROXY` are unset. |
| `OPENCODE_BRIDGE_MCP_TRACE` | Optional file path to append JSONL traces of MCP stdio messages for debugging. |

## Development & Testing

The test suite uses Node.js's built-in test runner and V8 coverage (`node:test`, Node.js 20+, zero external dependencies), organized into unit suites, subprocess/socket integration suites, and an optional live E2E harness:

```bash
# Run all unit + ACP/MCP integration tests
npm test

# Run unit tests only (Anthropic protocol/schema, CLI & proxy discovery, OpenCode 2.x adapter)
npm run test:unit

# Run integration tests only (stdio MCP bridge, ACP session lifecycle & TCP control, full bridge + fault-injection mock ACP)
npm run test:integration

# Run the full offline test suite with V8 line/branch/function coverage reporting
npm run test:coverage

# Run live end-to-end verification against a locally authenticated `opencode` CLI
npm run test:live
```

### Test Layout

| File | Scope |
| --- | --- |
| `test/anthropic.test.mjs` | JSON Schema sanitization (multi-hop & cyclic `$ref`, RFC-6901 pointers, depth caps), multimodal content translation, thinking/effort resolution, SSE controller & JSON aggregation |
| `test/opencode-cli.test.mjs` | ANSI & auth output parsing, WinINET system proxy & `ProxyOverride` injection, `.cmd` shim resolution, workspace sandboxing, ACP catalog probing & TTL cache, process-tree reaping |
| `test/opencode2.test.mjs` | OpenCode 2.x `defineProviderPlugin` adapter (`setup`, OAuth/API-key auth flows, token renewal persistence, credential events, fallback model caching, `wrapFetch` header rewriting) |
| `test/mcp-server.test.mjs` | `mcp-server.mjs` JSON-RPC 2.0 stdio protocol framing (>16 MiB frame recovery, duplicate in-flight IDs, `notifications/cancelled`, `watch` push notifications, TCP control fault handling) |
| `test/acp-session.test.mjs` | `OpencodeAcpSession` lifecycle, `classifyAcpError`, localhost TCP control token security, `updateTools` synchronization, model/effort switching, `expectedMessages` hygiene, `reapAllSessionsSync` |
| `test/bridge-mock.test.mjs` | Full `OpencodeAcpBridgePlugin` HTTP `/v1/messages` & `/v1/messages/count_tokens` integration against `test/fixtures/mock-opencode-acp.mjs` (session reuse, parallel/staggered/omitted `tool_result`, permission sandboxing, HTTP error codes, child crash recovery, 16-slot LRU pool eviction) |
| `test/live-e2e.mjs` | Live end-to-end verification against real `opencode acp` (`google-ai-plan/*`) |

## Architecture

```text
Client (Claude Code / Anthropic SDK)
   │  POST /v1/messages (Anthropic SSE / JSON)
   ▼
Magpie Gateway ──► magpie-opencode-acp-auth (index.mjs)
                     ├── lib/anthropic.mjs      (SSE controller, schema sanitizer, digest & replay)
                     ├── lib/opencode-cli.mjs   (CLI discovery, auth/catalog probe, process-tree reaper)
                     └── lib/acp-session.mjs    (JSON-RPC over stdio to `opencode acp` + localhost TCP control)
                           ▲
                           │  localhost TCP (token-authenticated list / watch / call)
                           ▼
                     mcp-server.mjs (spawned by `opencode acp` as stdio MCP server `bridge`)
```

## License

[MIT](./LICENSE)
