# Antigravity Adapter (`antigravity/`)

Brings `dsh-obsidian-mem` cleanly to Antigravity (`hub-2.34.0`) without duplicating any vault, indexing, capture, distillation, or UI logic under `lib/`.

## Architecture

| Component | File | Purpose |
|---|---|---|
| Config Store | `antigravity/config-store.mjs` | Read-only DSH `cordis.patch.yml` (+ active profile) inheritance overlaid by atomic `0600` `<dataRoot>/antigravity-config.json` overrides and live settings editor |
| Session Store | `antigravity/session-store.mjs` | Private per-conversation state, multi-window `active.json`, bounded cross-process graph activity JSONL, `FailureStreak` snapshot persistence |
| Transcript Bridge | `antigravity/transcript-bridge.mjs` | `<USER_REQUEST>` extraction, compact/`transcript_full.jsonl` hydration, compaction brief detection, and DSH-compatible turn projection into `enqueueTurn` |
| MCP Server & Global App | `antigravity/server.mjs`, `mcp-app.mjs`, `mcp-app.html` | Multi-workspace stdio MCP server exposing the 6 `mem_*` schemas (`TOOL_NAMES` / `TOOL_PARAMETERS`), `mem_panel` SEP-1865 MCP App (`global` left sidebar entrypoint + `ui://obsidian-mem/panel.html`), `roots/list_changed` + `active.json` routing, hot config reload, and live graph cues |
| Lifecycle Hooks | `antigravity/hooks.mjs` | Fail-open `SessionStart`, `PreInvocation`, `PostToolUse`, `Stop` handler matching DSH brief, `bindHint`, hot delta, continuation, `weeklyLintHint`, `autoCurate`, `promptRecall`, `FailureStreak`, and capture |
| UI Sidecar & Worker | `antigravity/panel-host.mjs`, `panel-index.html`, `react-runtime.js` | Native Antigravity Aux Pane (`Memory`) serving unmodified `lib/client.js`, `lib/memory-panel.js`, graph worker/renderer, settings drawer, and background `createQueueWorker` |
| Installer & Manifests | `antigravity/prepare.mjs`, `antigravity/plugin/` | Generates `mcp_config.json`, `hooks.json`, and `sidecars/memory-panel/main.mjs`; installs into `~/.gemini/config/plugins/obsidian-mem/` |

## Setup & Verification

Generate local plugin descriptors and verify wiring:

```sh
node antigravity/prepare.mjs
node antigravity/prepare.mjs --check
```

Install into the default Antigravity user plugin folder (`~/.gemini/config/plugins/obsidian-mem/`):

```sh
node antigravity/prepare.mjs --install
```

All DSH configuration files (`$DSH_HOME/cordis.patch.yml` and `$DSH_HOME/profiles/*/cordis.patch.yml`) remain strictly read-only; both harnesses share `$DSH_HOME/data/obsidian-mem/` (vault locks, SQLite index, receipts, and pending queue).
