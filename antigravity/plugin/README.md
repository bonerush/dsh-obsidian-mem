# Obsidian Memory (`obsidian-mem`) for Antigravity

Local-first persistent project memory written as plain Markdown notes in a shared Obsidian vault.
Shares locks, FTS5 search index, transaction receipts, and pending capture queues with DeepSeek Harness (`$DSH_HOME/data/obsidian-mem/`).

## Included Capabilities

- **MCP Tools & Global App (`mcp_config.json`)**: `mem_search`, `mem_read`, `mem_write`, `mem_log`, `mem_brief`, `mem_admin`, and the `mem_panel` MCP App (`ui://obsidian-mem/panel.html`, mounted directly in Antigravity's left global navigation bar as **Obsidian Memory**), routed dynamically per active Antigravity workspace.
- **Lifecycle Automation (`hooks.json`)**:
  - `SessionStart`: session brief, hot-layer snapshot, one-shot `bindHint`, weekly lint reminder, and bounded due curation.
  - `PreInvocation`: per-turn `promptRecall` (bounded to 900 chars / 3 notes), weak-match annotations, compaction brief recovery, hot deltas/continuations, and failure-streak recall delivery.
  - `PostToolUse`: cross-turn `FailureStreak` detection and live graph node activity tracking.
  - `Stop`: completed-turn projection and credential-scrubbed queuing into `$DSH_HOME/data/obsidian-mem/pending/`.
- **Sidecar UI (`sidecars/memory-panel/`)**: native Aux Pane (`Memory`) hosting the verbatim DSH Overview, Interactive Web Worker Graph, Search, Health, Curation Review Queue, and Settings (`antigravity-config.json`, inheriting `$DSH_HOME/cordis.patch.yml` read-only).
