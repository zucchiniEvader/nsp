---
name: nsp-mcp
description: Configure, add, inspect, authenticate, hot-reload, or remove MCP servers in NSP Desktop and Pi (stdio or HTTP, global ~/.pi/agent/mcp.json or project .pi/mcp.json, exposure modes, OAuth sign-in, and zero-restart hot registration in live Bot and project sessions).
---

# Managing MCP Servers in NSP Desktop

NSP Desktop ships with built-in MCP live synchronization and supports Pi's native MCP configuration with zero third-party plugins. Do **not** tell the user they need to write a custom hot-reload extension — NSP's built-in bridge extension already watches MCP configs and hot-registers servers automatically.

## 1. Inspect Current Configuration First

Before adding or editing a server, check what is already configured so you do not duplicate names or overwrite working entries:

```bash
pi mcp list          # Connects to enabled servers, lists tool counts, and reports errors
pi mcp list --json   # Structured status output
```

You can also read `~/.pi/agent/mcp.json` (global) or `<project>/.pi/mcp.json` (project-local) directly.

## 2. Add, Edit, or Remove Persistent Servers

Users can manage servers visually in **NSP Settings → MCP**, or you can manage them via Pi's CLI (`bash`) or direct JSON editing (`read` / `edit` / `write`):

```bash
# Stdio server (global: ~/.pi/agent/mcp.json)
pi mcp add my-server --env API_KEY='${MY_KEY}' -- npx -y some-mcp-server

# Streamable HTTP server (global)
pi mcp add docs --url https://example.com/mcp --bearer-token-env-var DOCS_TOKEN

# Project-scoped server (writes <project>/.pi/mcp.json; requires trusted project)
pi mcp add -l tools -- uvx tools-mcp

# Remove a server (add -l for project scope)
pi mcp remove my-server
```

### Scope & Security Rules
- **Global (`~/.pi/agent/mcp.json`)**: Default for personal tools and **always** where credentials, API tokens, `auth`, or secrets belong (prefer `${ENV_VAR}` references or `--bearer-token-env-var` over plaintext tokens).
- **Project (`<project>/.pi/mcp.json`)**: Use only for project-specific tools that do not embed personal secrets, or for lightweight overrides of a global server's `enabled`, `exposure`, or `toolExposure` (e.g. `{ "mcpServers": { "db": { "enabled": false } } }`). Requires the project folder to be trusted in Pi.

### Exposure Modes (`exposure` & `toolExposure`)
- `codemode` *(default)*: Tools stay out of direct model declarations to save context and are invoked from codemode scripts (discover available namespaces and tools with `api()`).
- `deferred`: Not declared up front; discovered on demand via `tool_search`, then called directly.
- `direct`: Declared directly in the model's tool list on every turn.
- `hidden`: Registered but unreachable.

## 3. OAuth Remote Servers

HTTP servers without an `Authorization` header automatically use OAuth when they respond with `401`.

```bash
pi mcp login <server>   # Opens browser authorization; stores & auto-refreshes tokens in ~/.pi/agent/mcp-auth.json
pi mcp logout <server>  # Clears stored OAuth tokens
```

After completing `pi mcp login <server>`, Pi automatically detects the fresh OAuth credentials on the next turn and reconnects without restarting the session.

## 4. Zero-Restart Live Sync (Built into NSP Desktop)

NSP Desktop's built-in bridge extension automatically watches `~/.pi/agent/mcp.json` (and trusted `<project>/.pi/mcp.json`) and synchronizes servers using Pi's `registerMcpServer` / `unregisterMcpServer` API.

- **Works immediately with zero restart** (including in the long-lived Always-On Bot and active project sessions):
  - Adding any **new** MCP server via `pi mcp add`, direct `mcp.json` edit, or **Settings → MCP**.
  - Updating, disabling, or removing a server that was hot-registered during the current session.
  - Reconnecting after a dropped transport (auto-reconnects on the next tool call, or manually via `/mcp reconnect <server>`).
  - Isolated Bot timer runs and Memory Dreaming runs spawn fresh Pi processes and always load the latest `mcp.json`.
- **Call `mcp_sync` right after adding a server**: After running `pi mcp add` or writing `mcp.json`, invoke the `mcp_sync` tool immediately in the same turn so the new server hot-registers and starts connecting right away before you verify it with `api()` / `tool_search` / `pi mcp list`.
- **When a reload is still required**: Pi gives entries that already existed in `mcp.json` at session startup precedence over extension-registered servers of the same name. Therefore, changing the `command`, `args`, `url`, `env`, `headers`, `exposure`, or `enabled` state of a server that was **already present before this session started** (or removing a startup server) requires reloading Pi (**Settings → MCP → Reload Pi**, opening a new session, or letting the Bot restart). `mcp_sync` explicitly reports any servers in `needsRestart` so you can tell the user accurately.

## 5. Recommended Workflow When User Asks to Add an MCP

1. Check existing servers first (`pi mcp list` or `~/.pi/agent/mcp.json`).
2. If details are missing, ask concisely only for what is needed: stdio `command`/`args` or HTTP `url` + auth method, global vs project scope, and non-default `exposure` if requested.
3. Add the server via `pi mcp add` or edit `mcp.json` cleanly (keeping credentials in global scope).
4. Call `mcp_sync` immediately to hot-register the new server in the current session without restart.
5. Verify connectivity and list available tools (`pi mcp list` or `api()` in codemode); if the server requires OAuth, guide the user through `pi mcp login <server>`.
