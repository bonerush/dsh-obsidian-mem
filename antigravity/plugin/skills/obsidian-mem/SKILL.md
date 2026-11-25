---
name: obsidian-mem
description: Read, search, and maintain the project's shared Obsidian Markdown memory vault via mem_* MCP tools alongside Antigravity's automatic brief, prompt recall, failure-streak, and background capture hooks.
---

# Obsidian Memory (`obsidian-mem`)

Use this skill to work with persistent project memory across Antigravity sessions while sharing the exact same vault, locks, receipts, and indexes as DeepSeek Harness (DSH).

## Architecture in Antigravity

- **Data Root & Config Inheritance:** Runtime state lives under `$DSH_HOME/data/obsidian-mem/` (never inside the Obsidian vault). Effective settings inherit `$DSH_HOME/profiles/<profile>/cordis.patch.yml` and `$DSH_HOME/cordis.patch.yml` read-only, overridden by `<dataRoot>/antigravity-config.json` when edited in the Antigravity **Memory** panel Settings tab.
- **Automatic Hooks:**
  - `SessionStart` injects the bounded session brief (or one-shot `bindHint` on unbound repos, unless `bindHint: false`), weekly lint reminder, and runs due bounded `autoCurate` scans (`curation`).
  - `PreInvocation` injects up to 3 relevant notes per turn (`promptRecall` / weak `[弱匹配·需核实]` leads), recovers the brief automatically after context compaction, and surfaces `FailureStreak` diagnostic hints.
  - `PostToolUse` updates the failure streak counter and emits live graph touch events for opened/edited vault notes.
  - `Stop` captures completed turns (`NO_TOOL_CALL`) through credential scrubbing into `<dataRoot>/pending/` for distillation when `autoCapture` is enabled.

## The Six MCP Tools

1. `mem_brief` — read binding status, `_meta/hot.md`, conventions, and recent decisions for the active workspace.
2. `mem_search` — search FTS5 / hybrid memory notes (`scope`: `"project"` | `"global"` | `"all"`).
3. `mem_read` — read a note by vault-relative `path` (optionally a single ATX `section`). Verify full content before acting on weak-tier recall hints.
4. `mem_write` — create or update structured notes (`decision`, `convention`, `gotcha`, `doc`, `glossary`, `method`, `hub`). Pass `id` to update an existing note; pass `supersedes` to replace outdated knowledge without deleting history.
5. `mem_log` — append dated entries under `Daily/` or manage controlled `_meta/hot.md` slots (`section: "hot"`).
6. `mem_admin` — vault & maintenance operations: `lint`, `index` (`rebuild`), `bind` (`show` | `local` | `fork` | `retain`), `projects`, `promote`, `jobs` (`retry`), `curation` (`status` | `scan`), `hot` (`status` | `compact`), `appraise`, `digest`, and `diagnostics`.

## Curation, Auto-Review & Safe Approval

- `autoCurate` (default `true`) scans eligible project notes on a bounded budget and records read-only curation views plus pending review proposals (contradictions, duplicates, stale metadata, semantic habit candidates).
- Auto-applied notes with lower confidence or conflicts park in the curation review queue instead of silently overwriting project memory.
- Approve or reject parked proposals explicitly through the **Memory -> Health** UI tab inside Antigravity's **Memory** sidecar panel, or from the terminal via `dsh-obsidian-mem-review` (`list`, `show <id>`, `apply <id>`, `reject <id>`). Neither the model nor `mem_admin` can approve proposals directly.
