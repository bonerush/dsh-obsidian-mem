# Antigravity Adapter (`antigravity/`)

Brings `dsh-obsidian-mem` cleanly to Antigravity (`hub-2.34.0`) with 1:1 DSH UX, runtime, and frontend parity without duplicating any vault, indexing, capture, distillation, or UI logic under `lib/`.

## Architecture

| Component | File | Purpose |
|---|---|---|
| Config Store | `antigravity/config-store.mjs` | Read-only DSH `cordis.patch.yml` (+ active profile, ignoring unrelated `!!js` tag warnings) inheritance overlaid by atomic `0600` `<dataRoot>/antigravity-config.json` overrides and live settings editor |
| Credentials & Model Env | `antigravity/credentials.mjs` | Resolves missing `apiKeyEnv` secrets for `distill` and `retrievalProvider` from `$DSH_HOME/.credentials.yaml` (`refs:`) with `NO_PROXY` loopback protection |
| Queue Worker | `antigravity/worker.mjs` | Single-flight PID-locked background worker draining pending capture/distillation turns, triggering auto-curation and auto-review when `Stop` or `mem_admin(action="jobs", retry=true)` wakes it |
| Session Store | `antigravity/session-store.mjs` | Private per-conversation state, multi-window `active.json`, bounded cross-process graph activity JSONL, `FailureStreak` snapshot persistence |
| Transcript Bridge | `antigravity/transcript-bridge.mjs` | `<USER_REQUEST>` extraction, compact/`transcript_full.jsonl` hydration, compaction brief detection, and DSH-compatible turn projection into `enqueueTurn` |
| MCP Server & Global App | `antigravity/server.mjs`, `mcp-app.mjs` | Multi-workspace stdio MCP server exposing the 6 `mem_*` schemas (`TOOL_NAMES` / `TOOL_PARAMETERS`), `mem_panel` SEP-1865 MCP App (`global` left sidebar entrypoint + `ui://obsidian-mem/panel.html` bundling real React 18 & verbatim `lib/*` UI modules), `roots/list_changed` + `active.json` routing, hot config reload, and live graph cues |
| Lifecycle Hooks | `antigravity/hooks.mjs` | Fail-open `SessionStart`, `PreInvocation`, `PostToolUse`, `Stop` handler matching DSH brief, `bindHint`, hot delta, continuation, `weeklyLintHint`, `autoCurate`, `promptRecall`, `FailureStreak`, capture, and immediate detached worker wake |
| UI Sidecar & Worker | `antigravity/panel-host.mjs`, `panel-index.html` | Native Antigravity Aux Pane (`Memory`) serving real React 18 (`react`/`react-dom` UMD), shared `adapters/panel.css`, verbatim `lib/client.js`, `lib/memory-panel.js`, graph worker/renderer, settings drawer, and background `createQueueWorker` |
| Installer & Manifests | `antigravity/prepare.mjs`, `antigravity/plugin/` | Syncs canonical `skills/obsidian-mem/SKILL.md` 1:1, generates `mcp_config.json`, `hooks.json`, and `sidecars/memory-panel/main.mjs`; installs into `~/.gemini/config/plugins/obsidian-mem/` |

## Unified memory preview

The shared settings page opens with the vault path, automatic recall and automatic capture. Approved local edits and recurring failures can trigger reminders automatically. Turning off **Automatic recall** disables briefs, prompt lookup and tool hints while preserving explicit reads. **Advanced settings** contains individual controls. Unified hybrid search can use an already enabled local embedding service, including for private notes in the current area. See [automatic search and feedback](../README.md#optional-local-search-and-feedback). Health shows feedback for the verified area. Antigravity can use existing weights in automatic ties. It does not infer a completed recovery from a tool callback.

The current agent can save a confirmed fact or report an applied decision or preference directly. Use `mem_admin(action="feedback", used=[useRef])` only for a reference provided by `mem_read`. Profile references identify individual body lines in `useRefs`. Issuance requires matching native `_meta.conversationId`, an unambiguous current workspace and a fresh `PreInvocation` witness. The panel cannot supply that proof. Without it, reads still work and omit the reference. The MCP contract was tested in isolated processes. Native editor metadata delivery remains unverified.

These operations require no additional model. Optional background distillation still requires an HTTP route. The default `auto` reasoning effort leaves HTTP service settings intact. Choosing `low`, `medium` or `high` explicitly sends `reasoning_effort`. The current conversation and embedding settings remain unchanged.

The [shared vault preference](../README.md#unified-memory-preview) is managed in the trusted Codex panel or local CLI. Use the same DSH data directory and vault across adapters. In unified mode the Antigravity MCP server uses a fixed directory or one verified client root, with a verified project launch as fallback when no roots are advertised. It does not select a recent conversation to resolve competing roots. The embedded app cannot change unified settings or nominate another workspace. Confirm the actual selected area with `mem_admin(action="bind", mode="show")`.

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
