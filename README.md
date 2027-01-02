<h1 align="center">dsh-obsidian-mem</h1>

<p align="center">
  <strong>Save project decisions, conventions and fixes as Markdown. Ask for the source in your next session.</strong><br>
  DeepSeek Harness · Codex · Antigravity
</p>

<p align="center">
  <a href="https://github.com/bonerush/dsh-obsidian-mem/releases/latest"><img alt="Latest stable release" src="https://img.shields.io/github/v/release/bonerush/dsh-obsidian-mem?label=stable&amp;color=26735b"></a>
  <a href="https://github.com/bonerush/dsh-obsidian-mem/releases"><img alt="Blood preview" src="https://img.shields.io/badge/Blood-preview-8756aa"></a>
  <a href="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml?query=branch%3AV4-blood"><img alt="V4-blood CI" src="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml/badge.svg?branch=V4-blood"></a>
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

This page covers the **`V4-blood` preview**. It shares a plugin ID with [stable](https://github.com/bonerush/dsh-obsidian-mem/tree/main). Install one at a time. For a [release build](https://github.com/bonerush/dsh-obsidian-mem/releases), choose a `-blood.N` prerelease. Use the attached `.tgz` for DSH or extract `-source.tar.gz` for Codex and Antigravity.

**To try the preview from source**, run the following commands. If you already have the source or extracted archive, run just `npm ci` in its root.

```sh
git clone --branch V4-blood --single-branch https://github.com/bonerush/dsh-obsidian-mem.git
cd dsh-obsidian-mem
npm ci
```

**Just exploring?** Run `node experiments/blood-ui/open.mjs --demo ./memory.html` and open the generated file in a browser. The offline demo uses 55 fictional notes. You can explore it without installing a plugin or connecting a vault.

### Choose a host

Run the command for your host from the source directory. The DSH command assumes a POSIX shell. Replace `web` with your profile first. The DSH command assumes a POSIX shell. Replace `web` with your profile first.

| Host | Install | Next step |
| --- | --- | --- |
| DeepSeek Harness ≥0.1.5-rc.2 | `dsh plugin --profile web add "link:$PWD"` | Fully restart DSH and look for `obsidian-mem` in the plugin list. |
| [Codex CLI](codex/README.md) | `node codex/install.mjs` | Start a session. Review and trust the relevant hooks in Codex for automatic features. |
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

**Notes live on disk.** Quotes, briefs and reminders can reach the conversation model as part of a chat. For manual control, turn off **Automatic recall** and **Automatic capture** in **Settings** and save. Explicit tool reads and writes remain available.

| Feature | Data and controls |
| --- | --- |
| Automatic recall | Provides a session brief and excerpts for questions or tool events. Timing depends on the host, model and trusted hooks. |
| Automatic capture | The agent can save confirmed decisions, verified fixes and explicitly stated long-term preferences. Turning this off stops proactive saves, new background capture and usage feedback. |
| Background distillation | DSH prefers the originating session model. Codex and Antigravity require a separate HTTP model for this step. Explicit saves need no extra model service. |
| Hybrid search | The embedding provider starts disabled, so search uses keywords. An enabled local provider may receive queries and private passages from the current area. Set `contextSemantic=false` to disable embeddings in unified mode. |

Background capture first queues selected user messages, final replies, tool names, outcomes and limited path information locally. It excludes raw tool output, arguments and reasoning. The filter skips messages that resemble credentials but can miss secrets. Keep credentials out of chat. For direct HTTP distillation or embeddings, `egress: loopback` accepts only literal `127.0.0.1` or `::1`. Choose `remote` only if the provider may receive the data. For direct HTTP distillation or embeddings, `egress: loopback` accepts only literal `127.0.0.1` or `::1`. Choose `remote` only if the provider may receive the data.

<details>
<summary>What an agent can save on its own</summary>

The agent can save a confirmed decision, a verified pitfall or a lasting preference you explicitly state without waiting for a separate request. It checks for an existing note first. Tell the agent to skip memory or saving for a task. It should leave guesses, credentials and temporary requirements out of the vault.

These are foreground `mem_write` calls. They use an `agent:v1:` idempotency key, cannot edit or supersede existing notes and do not bind a legacy project. Unified notes are private to the current area. A replay must match the saved fact to return its receipt. Excluded projects receive no proactive saves. Set `autoCapture` to `false` to stop proactive saves and background capture while retaining explicit tool writes. Set `distill.learnHabits` to `false` to skip proactive preferences. This behavior depends on the session model following the [writing guidance](skills/obsidian-mem/references/protocol.md#32-agent-initiated-memory). No additional model service is needed.

</details>

## Unified memory preview

Want one vault with separate progress for each folder? Open **Settings → Memory scope → Unified memory** in the standalone Codex panel. Existing installations start with it off. All three hosts share the preference when they use the same local account, data directory and vault.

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

**Existing queues** keep their original project IDs. Unified processing uses the evidence from the captured turn, omits new habits from other areas and pauses project-wide curation. Changing suggestions alone leaves approved recordings intact. Switching unified mode, capture permissions or exclusions can leave queued area jobs on this machine without further automatic processing. Re-enabling capture does not backfill withdrawn turns.

- Ask for a child progress overview to use `mem_brief(section="workspace")`. This on-demand view lists known, verified children only. Other projects require cross-project recall. Opening a folder does not crawl its descendants.
- Use `memoryScope` on `mem_write` for `here` (default on create), `subtree` or `project` (within one project). `memoryShare="private"` confines the note to its area in unified mode. The setting `auto` follows vault policy.
- Explicit searches (`project`, `global`, `all`) and direct reads retain their wider uses even with suggestions off. A project exclusion blocks reads across its boundary in unified mode. This is a plugin visibility rule. Anyone with file access can read the Markdown.
- Unified mode checks the source. With the default hybrid engine, it uses an enabled local service for [semantic search](#optional-local-search-and-feedback) and falls back to keywords when unavailable. Broad reports and automatic curation remain outside this path. The available maintenance tools cover identity inspection, project listing, promotion and hot memory. Use offset paging for area briefs. The Codex prompt hook can verify the tool location using a local digest of session, turn and directory identity. If the prompt hook was missed, Codex Desktop can verify explicit reads against [local session metadata](codex/README.md) for the same launch folder. If Desktop identifies that exact folder as the sole workspace root, note and log writes can also proceed for a registered project with a verified hub. Automatic hooks still require trust in Codex. Other MCP-only clients that omit workspace roots may need `OBSIDIAN_MEM_CWD` in a plain folder. A missing or ambiguous workspace may block access.

```sh
node lib/context-cli.js --vault "/absolute/path/to/vault" enable
node lib/context-cli.js --vault "/absolute/path/to/vault" status
```

Only after deciding to share, use the panel confirmation or `enable-history --confirm-history` in place of `status`. To stop new references, use `disable-history`. This preserves area and exclusion checks. It cannot recall excerpts already sent. Run the command with `--help` to see capture and exclusion controls.

**Before rollback**, stop writers and preserve the vault, queues, receipts and private settings first. Use `disable` to turn off unified mode, historical references and capture permission for new areas. Notes and pointers stay in place. Before switching to a version that predates these settings, remove `contextSemantic`, `eventRecall` and `recallLearning` from its configuration, even when set to `false`. Older clients and legacy mode can read private notes and ignore project exclusions. Avoid mixing clients when you rely on those limits. Leave interrupted area jobs for a compatible worker and check their status before downgrading.

</details>

## How it works

All three hosts share six tools and one [memory protocol](skills/obsidian-mem/references/protocol.md). On `V4-blood` a bundled WebAssembly module handles routing, section splitting, ranking and excerpts inside Node.js. Installation needs no Blood compiler.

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

Check the vault path, automatic recall and automatic capture in **Settings**, then select **Save**. Open **Advanced settings** for models, search and budgets. `bindHint` controls unbound project notices. `autoCurate` controls automatic curation triggers. In project mode, review proposals in **Health → Pending review** or with `dsh-obsidian-mem-review --vault <path> <id>`.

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
| `injectBrief` / `bindHint` | `true` | automatic recall and the one-time unbound-session hint |
| `briefBudgetChars` / `recallBudgetChars` | `6000` / `900` | two independent budgets; per-turn recall does not consume the brief |
| `failureRecall` | `true` | allow a pitfall lookup after persistent tool failures |
| `contextSemantic` | `true` | use an enabled local embedding service in unified mode |
| `eventRecall` | `true` | use bounded local searches for file conventions and persistent failures |
| `recallLearning` | `true` | Record recovery associations and agent declarations in the authorized area. Only automatic recall ties can change order |
| `briefConventionMode` | `summary` | `summary` gives an addressable preview; `flat` lists every name (more expensive) |
| `hotCapacityChars` / `hotArchiveRatio` | `9000` / `0.67` | hot-layer storage cap; over-capacity folds `已完成` items into pointer lines |
| `autoCapture` / `autoCurate` / `autoReview` | `true` | `autoCurate` only controls automatic curation triggers; the panel and CLI keep working |
| `captureIdleMs` | `90000` | consecutive turns within the idle window merge into one distill job |
| `retrievalEngine` | `hybrid` | `lexical` / `sparse` / `hybrid`; with no provider configured, hybrid falls back to lexical and records why |
| `retrievalProvider` | `enabled:false`, `egress:loopback` | once enabled: `egress` (loopback / remote), `apiStyle` (embed / openai), `endpoint`, `model`, `dimensions`, `timeoutMs`, `rerank` |
| `retrievalProvider.apiKeyEnv` | `""` | supply only the **environment variable name**. The plugin reads it immediately before the request; missing → `provider-credential` with no socket opened |
| `distill.transport` | `host` | `host` uses the host llm (endpoint must be empty); `http` calls an OpenAI-compatible `/chat/completions` directly, so Codex / Antigravity / TUI / CLI can distil too |
| `distill.provider` / `distill.model` | both empty | DSH prefers the model of the initiating session. Set both to override it. HTTP requires both |
| `distill.reasoningEffort` | `auto` | Request `low` when DSH confirms support. Otherwise keep the service default. `inherit` omits the parameter. Manual `low`, `medium` and `high` also send `reasoning_effort` over HTTP |
| `distill.egress` / `endpoint` / `apiStyle` / `apiKeyEnv` | `loopback` / `""` / `openai-chat` / `""` | same egress rules as retrieval; `http` requires an endpoint, `host` forbids one |
| `distill.maxItems` / `minConfidence` | `12` / `0.75` | over-limit batches are refused whole; below min confidence goes to the Inbox |
| `distill.maxInputChars` / `maxOutputTokens` / `timeoutMs` / `maxRetries` | `24000` / `4000` / `60000` / `3` | failure is terminal and keeps the raw output; retry is explicit |
| `distill.dryRun` | `false` | writes run receipts only, no vault changes; use it first when wiring a remote route |
| `indexBackend` | `auto` | `auto` falls back to scan and reports when FTS5 is unavailable; `sqlite` fails loudly |
| `ignoreGlobs` | `[]` | only `*` / `**` / `?` and path characters; absolute paths, `..`, negation, braces and character classes are refused |

</details>

<a id="optional-local-search-and-feedback"></a>

### Automatic search and feedback

Editing one file can surface a relevant convention. Three consecutive failures on the same operation can bring up a past fix. **Health** counts successful retries and agent reports of applied guidance separately. Reading alone earns no credit. Feedback can break ties in automatic recall and leaves manual search order intact.

<details>
<summary>Embedding data, reminder rules and feedback statistics</summary>

Event hints, local semantic retrieval and usage feedback run when their prerequisites are met. An existing `false` is respected, including a default saved by an earlier version. Adjust individual preferences under **Advanced settings → Recall & context** or **Retrieval**. Keywords, event hints and authorized feedback work without an embedding or distillation service.

**On upgrade**, an already enabled local embedding service with hybrid retrieval can now receive unified queries and eligible passages, including private notes in the current area. Set `contextSemantic` to `false` to keep that service limited to ordinary projects. The plugin does not probe for or launch a model when no service is enabled.

**What the embedding service receives.** Unified mode also requires `retrievalEngine=hybrid` and an enabled provider with `loopback` egress. The provider receives queries and eligible passages from the current area, a personal area or allowed parent areas in the same project. These may include private notes in the current area. For `127.0.0.1` and `[::1]`, embedding requests and direct HTTP distillation calls bypass the Node environment proxy. Choose a service you trust. The plugin cannot control how it retains requests. Shared methods, cross-project references and explicit `global` and `all` searches stay lexical. Unified mode skips graph expansion and reranking. Any hints and quotes added to the chat can also reach the conversation model.

The plugin checks current Markdown before reusing matching document and section vectors. The first full index scan after upgrade refreshes derived links and tags. Older section vectors without verified input provenance are prepared again as needed, while valid document vectors remain usable. Each unified search can prepare up to 16 distinct missing passages. Timeouts may trigger retries in smaller batches. A large collection can take several searches to warm. If the visible comparison set is incomplete or the service is unavailable, only lexical results from the same scope are returned. Each retrieval instance can reuse up to 32 query vectors in memory for 60 seconds. No query cache goes to disk.

**When a hint appears.** `eventRecall` requires the plugin and `injectBrief` to be enabled and the host to allow automatic lookup. A confirmed single-file change can look up a local convention by a distinctive filename. Shell text cannot establish a change. Failure hints also require `failureRecall` and three confirmed failures on the same tool, target and recognized failure kind. Ordinary reads do not trigger a search. Each user turn allows up to three event searches, including misses. Events can add at most one hint of up to 200 Unicode code points. Prompts and events together can show three items within the recall budget, 900 code points by default. Briefs have a separate budget. A lookup refusal, insufficient evidence or an explicit `autonomous` override suppresses these hints. Turning `eventRecall` off restores the original failure path.

- DSH delivers at the next eligible step. On resume it can check up to 256 recent events for an identical reminder from this plugin in the preceding completed turn. Missing or compacted history may allow a repeat.
- Antigravity keeps a short-lived cue at `PostToolUse`, which can contain a validated filename. It checks scope and source again at `PreInvocation`.
- Codex requires enabled, trusted `UserPromptSubmit` and `PostToolUse` hooks. Bash and single-file `apply_patch` events can deliver a reminder in the verified root turn. Astra keeps these events available with on-demand reading by default. With automatic prompt lookup, an explicit “continue” can also pick up an unresolved command failure from the previous completed root turn in the same directory.

**Two kinds of evidence.** Health shows local counts when the plugin, automatic recall, `autoCapture` and `recallLearning` are enabled and the current area allows capture. Searching, reading and seeing a path earn no credit on their own. Feedback needs no additional model call.

- **Recovery.** DSH and Codex need event and failure hints. For credit, one applicable local pitfall excerpt must have been delivered, the same operation must succeed on a subsequent retry, and the turn must complete normally. Codex also requires trusted `Stop` and host completion evidence. Recoveries with competing sources or incomplete nested command parameters count as ambiguous and carry no weight. Antigravity lacks equivalent completion evidence. The sequence cannot establish causation.
- **Applied guidance.** Within the same turn the agent can report one to eight references that influenced its work via `mem_admin(action="feedback", used=[useRef])`. `mem_read` can return `useRef` for an effective local decision, convention or explicitly stated habit. On the user-maintained `_meta/user.md`, `useRefs` identifies complete visible bullets by body line number. Those entries contribute counts only and keep their order. Disable `distill.learnHabits` to skip preference learning. A declaration describes agent use and grants no user approval. Missing host identity, expiry, revisions and revoked permissions suppress feedback.

A recovery contributes 1 and a declaration 0.5. Only automatic candidates in the current area with equal type, status and evidence scores can change order. Each session can contribute once per version. The bonus caps at 3, halves every 30 days and expires after 180 days. Revisions do not inherit a previous bonus. Manual search order and source notes are unchanged. Each scope retains up to 256 private version summaries. A collision in the fixed-size replay filter or a busy lock can skip credit. Disabling only event hints leaves prior eligible bonuses available. Disabling learning or capture stops automatic reads and writes of the statistics.

From the plugin directory, use the same local account and `DSH_HOME` to inspect the counts. The second command clears statistics in the selected scope and preserves notes. Use absolute paths. The workspace defaults to the current directory if omitted.

```sh
node lib/recall-learning-cli.js status "/vault/path" "/workspace/path"
node lib/recall-learning-cli.js clear "/vault/path" "/workspace/path"
```

`authorized` indicates whether the command can verify the scope and capture permission. `exposures` counts eligible deliveries, `ambiguousRecoveries` counts recoveries with uncertain attribution and `associations` counts credited recoveries. `declarations` combines `decisions`, `conventions` and `preferences`. `versions` counts unexpired ranking records. Clearing leaves an empty record so pending results cannot restore old statistics.

From a source checkout, run `node scripts/bench-memory-feedback.mjs` for an offline synthetic check. With the Codex CLI installed, `node scripts/check-codex-feedback.mjs` verifies native events and MCP feedback using an isolated profile and local scripted responses. See the [design](docs/superpowers/specs/2027-01-01-realtime-memory-feedback-design.md), [implementation plan](docs/superpowers/plans/2027-01-01-realtime-memory-feedback-implementation.md) and [validation record](docs/realtime-feedback-validation.md).

</details>

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| No brief in a new session | Verify folder, binding and automatic recall. Codex defaults to on-demand reads for `gpt-6.3-astra`. Automatic hooks require trust. |
| Missing search results | Check scope and index readiness in **Health**. Retry once the index is ready. |
| Writes stopped | Look for conflicting edits. In project mode, inspect `mem_admin(action="jobs")`. Background jobs wait for an available model route. Preserve the queue. |
| `vault-cloud-managed` | Choose a dedicated local folder and make sure its files are fully downloaded. |

<a id="honest-limits"></a>

The plugin assumes a single local user. A file can change between checking and opening it. Hard links and bind mounts may escape detection. Automatic recall can miss paraphrases and ambiguous follow-ups. See the [changelog](CHANGELOG.md) for known limits and unverified behavior.

## Development

After installing dependencies, run `npm test` for the isolated suite or `npm run check` for the full checks including a real package inspection. Regular checks use the bundled `lib/blood.wasm`. See the [Blood build and verification guide](blood/README.md) before editing the core.

## License

This project’s own work is available under [MITNC-1.0 (MIT + No Claude)](LICENSE). Section 2 excludes Anthropic and the affiliates, representatives and systems it defines. Independent users can choose their own tools for their own non-Anthropic purposes, including commercial use under the license. Redistributions must preserve the notices and carry forward the exclusion.

[Upstream license text](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE) · [Lucide and Feather notices](LICENSE) · [D3 notices](lib/graph-worker.LICENSE) · [Blood notices](lib/blood.LICENSE) · [Report an issue](https://github.com/bonerush/dsh-obsidian-mem/issues)
