<h1 align="center">dsh-obsidian-mem</h1>

<p align="center">
  <strong>Save project decisions, conventions and fixes as Markdown. Ask for the source in your next session.</strong><br>
  DeepSeek Harness · Codex · Antigravity
</p>

<p align="center">
  <a href="https://github.com/bonerush/dsh-obsidian-mem/releases/latest"><img alt="Latest stable release" src="https://img.shields.io/github/v/release/bonerush/dsh-obsidian-mem?label=stable&amp;color=26735b"></a>
  <a href="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml?query=branch%3Amain"><img alt="main CI" src="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="#requirements"><img alt="Node.js ≥22.22.2" src="https://img.shields.io/badge/Node.js-%3E%3D22.22.2-417e38?logo=nodedotjs&amp;logoColor=white"></a>
  <a href="LICENSE"><img alt="MITNC-1.0 (MIT + No Claude)" src="https://img.shields.io/badge/license-MITNC--1.0-b4473c"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">简体中文</a> &nbsp; | &nbsp;
  <a href="#quick-start">Quick start</a> · <a href="#first-note">First note</a> · <a href="#privacy">Privacy</a> · <a href="#how-it-works">How it works</a> · <a href="#configuration">Settings</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

**“Why did we cap uploads at 24 MiB?”** Ask in a fresh session, even from a different coding agent. When the agents share a local vault, they can find the decision, quote the reason and point you to the file. Open it in Obsidian, review the diff in Git or read it in any text editor.

<p align="center">
  <a href="assets/memory-overview-en.png"><img width="38%" src="assets/memory-overview-en.png" alt="Unified overview with note types and sources"></a>
  <a href="assets/memory-graph-en.png"><img width="57.4%" src="assets/memory-graph-en.png" alt="Graph highlighting a note and its neighbors"></a>
</p>

*Sample data. Select either image to enlarge it, or see [Search](assets/memory-search-en.png), [Health](assets/memory-health-en.png), [Settings](assets/memory-settings-en.png) and [Project overview](assets/memory-project-en.png).*

## Quick start

<a id="requirements"></a>

Use **Node.js ≥22.22.2** and a dedicated local folder. The default is `~/Documents/dsh-memory`. Keep it out of iCloud and other synced folders. Obsidian and an embedding service are optional. Check [where data goes](#privacy) before enabling capture.

### DeepSeek Harness

With DSH ≥0.1.5-rc.2, replace `web` with the profile you use and run

```sh
dsh plugin --profile web add github:bonerush/dsh-obsidian-mem
```

Fully restart DSH, check for `obsidian-mem` in the plugin list and [save your first note](#first-note). For a fixed version, download the stable attachment from [Releases](https://github.com/bonerush/dsh-obsidian-mem/releases/latest).

### Codex or Antigravity

Both adapters need the source. If you already have a checkout, just run `npm ci` in its root.

```sh
git clone https://github.com/bonerush/dsh-obsidian-mem.git
cd dsh-obsidian-mem
npm ci
```

| Host | Install | Next step |
| --- | --- | --- |
| [Codex CLI](codex/README.md) | `node codex/install.mjs` | Start a session. Review and trust the hooks you need in Codex. |
| [Antigravity](antigravity/README.md) | `node antigravity/prepare.mjs --install` | Load the plugin, open **Memory** and check the workspace. |

The Codex installer adds a managed block to the global `$CODEX_HOME/AGENTS.md` (usually `~/.codex/AGENTS.md`). Add `--no-guide` during installation to skip this change. Run `node codex/panel.mjs /absolute/path/to/workspace` for the standalone panel. Keep the printed local URL private. It contains a temporary credential.

## First note

Try this in a disposable Git repo. Check the folder and binding with `mem_admin(action="bind", mode="show")` first. In default project mode, an explicit first `mem_write` or `mem_log` can create a `.obsidian-mem` pointer at the repo root. Reads leave it alone. For a non-Git folder, use `mem_admin(action="bind", mode="local")` or enable [unified memory](#unified-memory-preview).

**Session one · Save a decision**

> Save this test decision in project memory. Limit each attachment to 24 MiB to leave room for form overhead under the gateway’s 25 MiB request limit. Show me the note path.

**Session two · Start a new chat in the same project**

> Check project memory. How large can one attachment be, and why? Quote the source and give me the path.

**Verify the result.** Both paths should lead to the same Markdown file under `Decisions/`. Open it and check the distinction between **24 MiB per attachment and 25 MiB per request**. If the agent draws a blank, ask it to search by title or keyword with `mem_search` and open the matching path with `mem_read`.

## Privacy

**Notes live on disk.** Quotes, briefs and reminders can reach the conversation model as part of a chat.

- Set `autoCapture=false` to stop new background capture. Explicit tool reads and writes remain available. DSH can use the host model for distillation. Codex and Antigravity require a separate HTTP model. Codex also needs a trusted, enabled `Stop` hook.
- Embeddings start disabled. In project mode an enabled provider can receive queries and note passages. Unified memory preview uses local lexical search.

Background capture first queues selected user messages, final replies, tool names, outcomes and limited path information locally. It excludes raw tool output, arguments and reasoning. The filter skips messages that resemble credentials but can miss secrets. Keep credentials out of chat. For direct HTTP distillation or embeddings, `egress: loopback` accepts only literal `127.0.0.1` or `::1`. Choose `remote` only if the provider may receive the data. For direct HTTP distillation or embeddings, `egress: loopback` accepts only literal `127.0.0.1` or `::1`. Choose `remote` only if the provider may receive the data.

## Unified memory preview

Want one vault with separate progress for each folder? Open **Settings → Unified memory** in the standalone Codex panel. Existing installations start with it off. All three hosts share the preference when they use the same local account, data directory and vault.

**Cross-project recall and capture in new folders require separate consent.** With recall enabled, eligible pitfalls and accepted decisions from other projects can appear in the chat with sources. Private notes, conventions, open tasks and raw logs stay out of these suggestions. Scope checks apply inside the plugin. Anyone with file access can still read the Markdown.

Older clients and legacy mode can ignore project exclusions and private scopes. Avoid mixing clients if you rely on these limits. Before downgrading, stop writers and preserve your vault, private data directory, queue and receipts.

<details>
<summary>Folder mapping, CLI setup and rollback</summary>

| Opened folder | Where a new note goes | What resumes |
|---|---|---|
| A repository with an existing pointer | Its original project ID and directory | Original project material and the current area's progress |
| A new Git repository, including one nested under another project | Its own local project mapping on the first authorized write | Its own progress |
| Two folders in one repository | One project, separate areas | Each folder's progress plus applicable project or ancestor rules |
| A folder outside Git without an inherited binding | `Library/Notes/<id>.md` in the same vault | Its own progress and applicable ancestor rules |

The plugin keeps existing Markdown, links, receipts and pointers in place. It creates no new workspace pointer. New Git mappings rely on local directory identity. Keep the private data directory when upgrading. A move, copy or fresh clone may need identity verification. Existing pointers remain useful for portable identity. If a former standalone folder is now inside a Git project, a verified earlier ID can appear as `previousProjectId` in `mem_admin(action="bind", mode="show")`. Its notes stay at their original paths. IDs are never merged by folder name.

Omit the search scope for everyday use. Unified mode looks for current evidence and shared methods locally. **Recall across projects** requires one confirmation for the vault. It can suggest relevant past and future pitfalls and accepted decisions, with a source. Rules, raw logs, private notes and open tasks stay out of those suggestions. References can reach the current conversation model. The setting does not grant new recording or indexing permissions. Automatic capture in new locations has its own switch and still requires the host's capture settings. Older bound projects retain eligible capture.

**Existing queues** keep their original project IDs. Unified processing uses the evidence from the captured turn, omits new habits from other areas and pauses project-wide curation. Changing suggestions alone leaves approved recordings intact. Switching unified mode, capture permissions or exclusions can leave queued area jobs on this machine without further automatic processing. Re-enabling capture does not backfill withdrawn turns.

- Ask for a child progress overview to use `mem_brief(section="workspace")`. This on-demand view lists known, verified children only. Other projects require cross-project recall. Opening a folder does not crawl its descendants.
- Use `memoryScope` on `mem_write` for `here` (default on create), `subtree` or `project` (within one project). `memoryShare="private"` confines the note to its area in unified mode. The setting `auto` follows vault policy.
- Explicit searches (`project`, `global`, `all`) and direct reads retain their wider uses even with suggestions off. A project exclusion blocks reads across its boundary in unified mode. This is a plugin visibility rule. Anyone with file access can read the Markdown.
- The preview uses local lexical search and source-checked excerpts. The optional embedding route, broad reports and automatic curation are outside this path. The available maintenance tools cover identity inspection, project listing, promotion and hot memory. Use offset paging for area briefs. The Codex prompt hook can verify the tool location using a local digest of session, turn and directory identity. If the prompt hook was missed, Codex Desktop can verify explicit reads against [local session metadata](codex/README.md) for the same launch folder. Automatic hooks still require trust in Codex. Other MCP-only clients that omit workspace roots may need `OBSIDIAN_MEM_CWD` in a plain folder. A missing or ambiguous workspace may block access.

```sh
node lib/context-cli.js --vault "/absolute/path/to/vault" enable
node lib/context-cli.js --vault "/absolute/path/to/vault" status
```

Only after deciding to share, use the panel confirmation or `enable-history --confirm-history` in place of `status`. To stop new references, use `disable-history`. This preserves area and exclusion checks. It cannot recall excerpts already sent. Run the command with `--help` to see capture and exclusion controls.

**Before rollback**, stop writers and preserve the vault, queues, receipts and private settings first. Use `disable` to clear all three switches and restore legacy behavior. No note or pointer is removed. Older clients and legacy mode can read private notes and ignore project exclusions. Avoid mixing clients when you rely on those limits. Leave interrupted area jobs for a compatible worker and check their status before downgrading.

</details>

## How it works

All three hosts share six tools and one [memory protocol](skills/obsidian-mem/references/protocol.md).

```mermaid
flowchart TB
  D["DeepSeek Harness"] --> M["Shared memory tools"]
  C["Codex · MCP"] --> M
  A["Antigravity · MCP"] --> M
  M -->|Search| I["Local SQLite index"]
  M -->|Save| T["Transaction"]
  T -->|Keep prior version| V["Markdown vault"]
  V -->|Rebuild| I
  V -->|Verify source| M
```

| Task | What happens |
| --- | --- |
| Resume work | `mem_brief` provides project navigation. The default brief has 6,000 Unicode code points. Automatic recall has a separate 900 per turn, shared by up to three items. |
| Check a claim | `mem_search` finds candidates. `mem_read` opens a path, section or unique quote. Check the source before acting on a snippet that might omit units or exceptions. |
| Save a decision or log entry | `mem_write` saves a structured note. `mem_log` appends a log entry. The writer preserves prior versions and stops on conflicting manual edits. |
| Inspect the result | `mem_admin` shows bindings and, in project mode, index state and jobs. The panel shows sources, links and pending proposals. A receipt establishes delivery. The model may still ignore the note. |

Project notes live under `Projects/<slug>--<id8>/` in the vault. You can rebuild the SQLite index from Markdown. Keep `$DSH_HOME/data/obsidian-mem/` intact. It also holds folder mappings, pending jobs, receipts and locks.

<details>
<summary>Follow one DSH turn from brief to background write</summary>

```mermaid
sequenceDiagram
  participant H as DSH
  participant R as Memory plugin
  participant V as Local vault
  participant M as Distillation model
  H->>R: Session starts or user asks a question
  R->>V: Check original notes in scope
  R-->>H: Return brief or relevant excerpts
  opt Capture enabled and permitted
    H->>R: Turn ends
    R->>R: Filter and queue locally
    opt Model route available
      R->>M: Request candidate notes
      M-->>R: Return candidates and evidence
      R->>V: Commit validated notes in a transaction
      R->>R: Refresh index and keep receipt
    end
  end
```

</details>

<details>
<summary>Retrieval measurements and reproduction steps</summary>

In a [frozen set of 200 queries](docs/validation/retrieval-hybrid-2026-11-02.md), hybrid search improved P@3 at the cost of latency and more false positives on unanswerable queries. This historical offline comparison used the same revised gate, 1,361 notes and a local multilingual-e5-small model.

| Search | P@3 | No-answer false positives | Median latency |
| --- | ---: | ---: | ---: |
| Keyword | 44.4% | 2.5% | 307.7 ms |
| Hybrid | 61.25% | 5.0% | 444.6 ms |

A separate [excerpt study](docs/validation/memory-evidence-2026-12-26.md) held note ranking and length budgets fixed across 1,145 LoCoMo questions. Changing passage selection raised the number of questions where manual search showed annotated evidence from 84 to 408. These experiments measure retrieval and excerpts. Answer accuracy in your project remains unknown. [Reproduction steps](docs/validation/memory-evidence-reproduce-2026-12-26.md)

</details>

## Configuration

Check the vault path, capture and context budgets on the DSH plugin page. `bindHint` controls unbound project notices. `autoCurate` controls automatic curation triggers. In project mode review proposals in **Health → Pending review** or with `dsh-obsidian-mem-review --vault <path> <id>`.

<details>
<summary>Advanced settings, configuration files and defaults</summary>

The DSH plugin page writes to `$DSH_HOME/profiles/<profile>/cordis.patch.yml` and reloads in about 1–2 seconds. The host page manages the plugin's `enabled` switch.

- A row supplied by the home layer `$DSH_HOME/cordis.patch.yml` overrides the profile row, and the page is read-only in that case.
- Patch layers replace entire objects. Include every field you need, including `distill`, in an inline `config:`.
- Unknown keys prevent loading.

| Field | Default | Meaning |
|---|---|---|
| `vaultPath` | `~/Documents/dsh-memory` | must be on a local disk |
| `initGitOnCreate` | `true` | `git init` only in a vault directory this plugin just created; never commits |
| `injectBrief` / `bindHint` | `true` | brief injection; the one-time unbound-session hint (`bindHint`) |
| `briefBudgetChars` / `recallBudgetChars` | `6000` / `900` | two independent budgets; per-turn recall does not consume the brief |
| `briefConventionMode` | `summary` | `summary` gives an addressable preview; `flat` lists every name (more expensive) |
| `hotCapacityChars` / `hotArchiveRatio` | `9000` / `0.67` | hot-layer storage cap; over-capacity folds `已完成` items into pointer lines |
| `autoCapture` / `autoCurate` / `autoReview` | `true` | `autoCurate` only controls automatic curation triggers; the panel and CLI keep working |
| `captureIdleMs` | `90000` | consecutive turns within the idle window merge into one distill job |
| `retrievalEngine` | `hybrid` | `lexical` / `sparse` / `hybrid`; with no provider configured, hybrid falls back to lexical and records why |
| `retrievalProvider` | `enabled:false`, `egress:loopback` | once enabled: `egress` (loopback / remote), `apiStyle` (embed / openai), `endpoint`, `model`, `dimensions`, `timeoutMs`, `rerank` |
| `retrievalProvider.apiKeyEnv` | `""` | the **environment-variable name**, not the secret; read immediately before the request; missing → `provider-credential` with no socket opened |
| `distill.transport` | `host` | `host` uses the host llm (endpoint must be empty); `http` calls an OpenAI-compatible `/chat/completions` directly, so Codex / Antigravity / TUI / CLI can distil too |
| `distill.egress` / `endpoint` / `apiStyle` / `apiKeyEnv` | `loopback` / `""` / `openai-chat` / `""` | same egress rules as retrieval; `http` requires an endpoint, `host` forbids one |
| `distill.maxItems` / `minConfidence` | `12` / `0.75` | over-limit batches are refused whole; below min confidence goes to the Inbox |
| `distill.maxInputChars` / `maxOutputTokens` / `timeoutMs` / `maxRetries` | `24000` / `4000` / `60000` / `3` | failure is terminal and keeps the raw output; retry is explicit |
| `distill.dryRun` | `false` | writes run receipts only, no vault changes; use it first when wiring a remote route |
| `indexBackend` | `auto` | `auto` falls back to scan and reports when FTS5 is unavailable; `sqlite` fails loudly |
| `ignoreGlobs` | `[]` | only `*` / `**` / `?` and path characters; absolute paths, `..`, negation, braces and character classes are refused |

</details>

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| No brief in a new session | Verify folder, binding and hook settings. Codex defaults to on-demand reads for `gpt-6.3-astra`. Automatic hooks require trust. |
| Missing search results | Check scope and index readiness in **Health**. Retry once the index is ready. |
| Writes stopped | Look for conflicting edits. In project mode, inspect `mem_admin(action="jobs")`. Background jobs wait for an available model route. Preserve the queue. |
| `vault-cloud-managed` | Choose a dedicated local folder and make sure its files are fully downloaded. |

<a id="honest-limits"></a>

The plugin assumes a single local user. A file can change between checking and opening it. Hard links and bind mounts may escape detection. Automatic recall can miss paraphrases and ambiguous follow-ups. See the [changelog](CHANGELOG.md) for known limits and unverified behavior.

## Development

After installing dependencies, run `npm test` for the isolated suite or `npm run check` for the full checks including a real package inspection.

## License

This project’s own work is available under [MITNC-1.0 (MIT + No Claude)](LICENSE). Section 2 excludes Anthropic and the affiliates, representatives and systems it defines. Independent users can choose their own tools for their own non-Anthropic purposes, including commercial use under the license. Redistributions must preserve the notices and carry forward the exclusion.

[Upstream license text](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE) · [Lucide and Feather notices](LICENSE) · [D3 notices](lib/graph-worker.LICENSE) · [Report an issue](https://github.com/bonerush/dsh-obsidian-mem/issues)
