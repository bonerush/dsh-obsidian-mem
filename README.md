# dsh-obsidian-mem

> Long-term project memory as plain Markdown in an Obsidian vault: readable by people, diffable by git, readable by any tool. The AI is only one adapter that writes and maintains it.

**Blood preview · `V4-blood`**　On [GitHub Releases](https://github.com/bonerush/dsh-obsidian-mem/releases), choose a **Pre-release** with a `-blood.N` suffix. Use the attached `.tgz` for DSH and `-source.tar.gz` for Codex or Antigravity. Both channels use the same plugin ID. Install only one at a time. The [latest stable release](https://github.com/bonerush/dsh-obsidian-mem/releases/latest) and the marketplace stay on the stable channel.

Base `4.1.0` · MIT · Node `>=22.22.2` · DSH `>=0.1.5-rc.2` · two runtime dependencies (`@deepseek-ai/schemastery`, `yaml`) · Obsidian optional

**New in 4.0** Keep one vault across folders without adding a pointer to each one. [Enable unified memory](#unified-memory-preview) once per vault. Existing project pointers keep working. Cross-project history stays off until you confirm it separately.

---

## What it is

Most "AI memory" is a store you cannot open, cannot move, and cannot audit: context gets truncated, summaries get overwritten, and a retrieval result is just a score. This project does the opposite: **the memory medium is an ordinary Markdown repository**.

The default mode uses a repository-root `.obsidian-mem` pointer for a stable project ID, names and format version. It contains no local path. The [unified memory preview](#unified-memory-preview) supports new folders without pointers. The plugin writes that project's decisions, conventions, pitfalls, documents, daily log and hot layer as notes in the vault; DSH sessions receive a budgeted navigation brief plus a few relevant snippets, so "what was remembered, and why it was recorded that way" stays readable by both the model and the user. Turn the plugin off and the vault still reads, diffs, greps and clones. Change the harness and the memory is still there.

Three chains make up the whole system:

| Chain | When it runs | What it produces |
|---|---|---|
| Read | session start and every turn | brief (≤6,000 code points) + per-turn recall (≤3 notes / 900 code points) + six explicit tools |
| Write | turn end or a tool call | one tool-free distillation call → strict JSON validation → transactional write into the vault → index refresh |
| Audit | any time | sidebar panel (overview / graph / health), diagnostic events, replayable receipts |

It is **not** a vector database, a SaaS, or a tool that takes over your personal knowledge base. It is a memory protocol plus three adapters (the DSH host plugin, a Codex CLI MCP + hooks adapter, and an Antigravity plugin with MCP + lifecycle hooks + aux-pane UI sidecar) sharing a single `lib/` implementation.

---

## How it differs from typical memory systems: six mechanisms

| Typical approach | What this project does | Why |
|---|---|---|
| Memory lives in the cloud or in an opaque store | **The vault is the only authority**; the index is a rebuildable cache outside the vault; the pointer is committed to the repo | Memory can be read by a person, versioned by git, grepped, and survives the plugin's disappearance |
| New information overwrites old memory | **Lifecycle**: `supersedes` chains, `contested` notes with evidence on both sides, `assertion: stated/inferred/observed` + `confidence` + `review_after` | Memory is valuable because it is traceable: no history deletion, no silent winner |
| Dump the whole vault or a summary into context | **Navigational, budgeted injection**: brief 6,000 code points, hot layer 9,000, per-turn recall 900, snippet ≤200 | The budget is a design constraint, not an afterthought; when content does not fit, paging entries make the omission auditable |
| Bind memory to one chat tool or plugin API | **Protocol layer + adapter layer**: vault layout, frontmatter vocabulary and distillation contract are harness-independent | Switching harnesses does not lose memory; a third adapter can be built on the same protocol |
| `fs.writeFile` straight into Markdown | **Transaction engine**: whole-vault lock → manifest → staged bytes + fsync → publish → receipt; old bytes first go to `_meta/.history` | Crash-recoverable, concurrency-detectable, and human edits are never overwritten |
| Wire up a vector store and call it "semantic memory" | **Three-tier recall** (strong / weak / abstain) + calibrated gates + fallback; measure the lexical ceiling before fusing | Weak matches are neither silenced nor invented; every threshold has an artifact on a frozen corpus |

---

## How these advantages were built

This section is the project's "how we worked" record: each advantage maps to a measurement, a rejected design and a cost we kept.

### 1. Accept that it does not fit, then turn injection into auditable navigation

On a real vault snapshot (877 files / 1,009,768 B), the old brief spent **5,960 of its 6,000** code points but emitted only **37 of 181 navigation units (20.4%)**; 144 were omitted with no id and no paging. Listing every convention name would take about **23,800 code points — four times the budget**.

The fix was not "raise the budget" (the 12,000/24,000 proposals were rejected for cache economics and lost-in-the-middle risk):

- inside the budget, put only **navigation units** (project identity, convention preview, recent decisions/pitfalls, hot-layer constraints and in-progress items);
- the index provides bulk `statusesForPaths`, and `buildBrief` must stay under 1 s at 2,000 conventions or the preview is not published;
- coverage accounting `{sections, considered, shown, omitted}` must satisfy an identity, and every page is ≤8,000 code points.

Measured outcome: the brief went from 5,960 → **2,135 / 6,000** code points; inline conventions 37/176 → **5/176** (46 superseded and 31 provisional entries excluded); recent 5 decisions/pitfalls 0/5 → **5/5**; paging 176/176 exact; warm median **175.2 → 156.7 ms**. These are single-machine descriptive numbers, not cross-machine guarantees.

### 2. Recall: measure the lexical ceiling, then add only channels with measurable gain

On a frozen 200-query corpus (5 classes × 40, Cohen κ = 0.893), the lexical baseline scored pooled P@3 **44.4% (71/160)**, in-gate precision 20.1% and no-answer FPR 50.0%; its failure mode was "the candidate set is empty or wrong".

The dense channel was added only after acceptance criteria were fixed: P@3 ≥60%, the exact class must not regress, no single-class loss >3pp, and byte-identical results to lexical when the provider is off. Weighted RRF (lexical 1.0 / dense 2.0 / k=60) with an adaptive lexical guard (keep lexical order when top-1 is a title-exact hit or tokenHits ≥8) produced:

- pooled P@3 **44.4% → 61.25% (98/160)**; exact **held at 96.9** (removing the guard drops it to 87.5, so the guard is part of the design);
- paraphrase 53.1 → 84.4, concept 37.5 → 59.4, deictic 18.8 → 43.8, cross-lingual 15.6 → 21.9;
- with the production Qwen3-Embedding-0.6B model, pooled P@3 **70.6%**; the old gate admitted only 23.3%, so the gate had to be recalibrated — token floor **6** (in-gate 39.8% / FPR 5.0%), weak tier at **cosine 0.55 + margin 0.02** (real promptRecall replay coverage **142/200 = 71%**).

Rejected designs are recorded too: dense replaces lexical (exact P@1 0.531 vs 0.906); unguarded RRF; hybrid-rank-only gate; linear blending (<53%); sqlite-vec (brute force over 1k vectors <1 ms). Two real engineering problems surfaced later: long prompts were truncated (86/200, P@3 70.6→61.9) → dense queries now use the full text capped at 800 code points; the lexical query plan scanned the whole FTS table (p50 202.5 ms) → unary `+` prefixes plus pinned bm25 weights cut lexical p50 to **22.3 ms** and hybrid p50 to **121.2 ms** (the remaining ~99 ms is one loopback embedding round trip).

Explicitly unmeasured: live trigger rate, the real effect of the 900-code-point injection budget, and the parts of cross-lingual/deictic that are bounded by candidate recall (the gold note is absent from the lexical union 44% and 37.5% of the time respectively).

**Following a conversation.** When a question names a note and automatic recall quotes that source alone, the session can keep a reference through several follow-ups. An explicit return such as “Back to the first topic” can recover a suspended source. Recall checks up to three recent subjects within eight recall turns. The extra state holds digests, title lengths and turn numbers. A targeted lookup runs locally within the bound project, verifies the source again and checks for conflicting copies. Revisions on disk can replace the excerpt. A correction in chat can interrupt a chain without editing the note. Short notes can use the full 140-character excerpt allowance. Ambiguous references, implicit topic changes and long interruptions can still cause misses or mistaken references. Use the full title or `mem_search` when the distinction matters.

**Rechecking evidence.** Ask “Show the original again” for a fresh excerpt, or “Compare the last two notes” to bring both sources back together. The comparison requires two verified excerpts within the space limit. A repeated submission is normally suppressed. A clear objection such as “That note is wrong” can withhold the disputed body in this session, including identical copies in the project. This list holds the last eight challenged bodies. Editing the body makes it eligible for another check. For a lasting correction, update the source. When hybrid retrieval is enabled, a clear score advantage can help resolve an explicit paraphrase among recent sources. A close match can still be wrong. Check the original before acting.

**When automatic recall speaks up.** A distinctive full title inside a longer question can bring up a source-checked excerpt. If the previous turn showed just a path, a more specific follow-up can still surface the text. Candidates with the same project, type, title and body share a slot. Different bodies under the same title prompt a comparison of the originals. A second subject gets space before extra variants of the first. A past `review_after` date adds a reminder. Close scores without lexical support or a reranker that disagrees with a weak match can keep recall silent. Use `mem_search` for explicit searches and `mem_read` to check the original.

**Keeping notes current.** An old embedding cannot support a modified file. Curation recalculates due reminders by date, checks timestamps and size in batches, and rereads changes within the existing budget. When automatic review is enabled, pending candidates take turns. A proposed replacement attributed to the user without a supporting user event becomes an inference for human review. Navigation pages and automatic summaries leave room for notes in automatic recall and remain searchable manually. Settings stay the same. An HTTP 504 now triggers the existing timeout handling for embedding batches. Retrying smaller batches can increase cold start time. A timeout on a single text stops the attempt.

**Finding the relevant lines in default mode.** A release note might mention a rollout in its introduction and give the rollback retention period much later. In a lexical project search, the plugin can show the later passage if it contains more distinct terms from your question. It looks within the first 16,384 UTF-16 units of the verified body. When several better passages tie for the most matches, terms that occur less often in this part of the note carry more weight. A replacement is a continuous excerpt with whitespace folded, capped at 120 code points and the length of the original excerpt. Before using it, the plugin removes partial non-CJK words at its edges and checks the match again. Exact phrase hits and dedicated follow-ups keep their existing handling. A passage can omit a qualification, an exception or the end of a value. Check the source with `mem_read` before acting on it.

**Completing an automatic excerpt in unified memory.** A question about the upload limit per file might receive a quote cut off after “24”. If exactly one source qualifies and it belongs to this folder, the plugin may complete the value to “24 MiB” from that sentence. It reserves space for the original selections in order before using spare capacity. The completed line keeps the original text and fits within 120 code points. The plugin keeps the original excerpt when it detects ambiguous locations, conflicting values or mismatched parameters, or when it handles cross-area references, follow-ups or warnings. This step reads only a verified body up to 16,384 UTF-16 code units. It runs locally without a model. The check looks for corrections and competing settings throughout the title and body. Even an unrelated negation or a second number can prevent completion. Check the full source for consequential values.

**Read around a quote.** Suppose an excerpt says “The Pine trial held out whole batches” and you need the threshold in the next sentence. Call `mem_read(path=hit.path, view="excerpt", around="The Pine trial held out whole batches", maxLines=5, maxChars=1600)`. This optional second read spends additional context. Use `fromLine=1` when the opening lines are enough.

Copy a unique passage from the body, omitting any added title and display ellipses. Allow up to 512 code points in the argument and 8 to 160 after trimming and collapsing whitespace. Case and punctuation must match. Omit `section` and `fromLine`. The tool refuses missing or ambiguous quotes, parse failures and results too small to contain the whole quote. Check the current hash, status and scope. A historical record alone cannot authorize an action today. The first and last lines may be partial. These reads return an empty table of contents and no continuation hint. The `maxChars` limit applies to compact JSON. Client indentation and protocol wrapping cost extra.

**What the search keeps.** With the default configuration the vector provider is off and project search uses the lexical engine. The plugin checks the source files before selecting results and prepares display text only for the hits it returns. For a long body it can keep a short, private alternative without keeping that whole body alive. Automatic recall still uses the original excerpt to check eligibility and reserve space. If the source identity on a result carrying this private alternative has changed, the plugin withholds that batch. Run a fresh search to retrieve the current version.

**When the vector provider runs in ordinary project mode.** A rejected search does not start embedding work. A valid search can prepare passages in the background even when a title match answers it immediately. The search scope, note type and history filters limit which passages are eligible. Choosing all projects or including history can widen this set. The plugin checks each source again before sending new passages or reranking candidates. The first weak query may still use lexical results while the cache warms.

For an offline check, run `node scripts/bench-recall.mjs --lexical`. Only run `node scripts/bench-recall.mjs --embed sample.json` if you want to send the built-in synthetic texts to the loopback Qwen service on port 8790. Use `node scripts/bench-recall.mjs --replay sample.json [checkout]` to compare revisions on the same vectors.

From a source checkout, run `node scripts/bench-session-retrieval.mjs longmemeval_s_cleaned.json results.json . both` with the original [LongMemEval-S data](https://github.com/xiaowu0162/LongMemEval) and a new output path. This checks how often the first five or ten results include any or all required sessions. Use `user` for the user-only protocol. To check which evidence appears in excerpts, use `scripts/bench-evidence.mjs`. Neither check scores generated answers.

### 3. Failure memory: only grows from "three hard failures in one turn plus a later success or explanation"

Failures become memory, but the source is tightly controlled: only **three hard failures of the same tool in one turn** create a candidate; filing it requires the hard failures, a later verified success of the same tool, and an explanation from the user or the final answer. The note is `assertion: inferred`, `status: provisional`, and the root cause is **never** marked `observed`. Tool output, commands, paths and credentials are never copied.

Measured: after three hard failures in one turn, the 39th sequence injected **230 code points** of failure recall (under the 900 cap) and all eight acceptance assertions passed; the candidate stayed in the Inbox (no user explanation), with the root cause left unknown. A successful tool call only proves "the retry worked", not the cause.

### 4. Habit learning: measure the unreliable signal to death, and count "do not learn" as a result

This is the most counter-intuitive falsification in the repository. The first design extracted "tool preferences" from 137 real session logs (40 root sessions, 107 usable turns, 178 user messages, 6 projects, 67.9 days). Replay showed that **291 of 294 tool choices (99.0%) never appeared in that turn's user message** — it was measuring the agent's default behaviour; and 205/341 (60%) of signals appeared in only one project, so they are project properties, not user habits. Decay could not save it either: 67.9 days is only 2.26 half-lives, and **0 of 9** `习惯：` notes were ever `observed`.

The corrected contract: only **the user's own words repeated across sessions** count. The 6 candidates from a 12-word durable-instruction vocabulary seen in ≥3 sessions covered all 3 real cross-project preferences. A noise stress measured **67%** false promotion of one-off mentions; raising the threshold to 9 cleared the noise but lost real preferences — so the defence moved from "tune the threshold" to **isolation**: candidates are provisional + observed and stay out of the brief, so a wrong one merely adds a pending review item; the 75% false-promotion upper bound is pinned in a test. A semantic classifier detected 7/8 and 5/8 across two runs with 0/16 false positives on 24 labelled samples — evidence of variance, not production accuracy.

### 5. Write safety: a transaction engine, not direct file writes

Every write path (six tools, automatic distillation, curation proposals) shares one transaction:

1. take a whole-vault lock keyed by the vault realpath (the lock file lives in the data root, not the vault); an unfinished-transaction list makes recovery possible;
2. write the manifest, then stage all bytes and fsync;
3. publish new files with exclusive `link()`, replace old files with a same-directory rename; copy old bytes into `_meta/.history/<txId>/` before modifying;
4. a receipt records txId, session/seq, actions, paths, before/after hashes; replaying the same txId is idempotent.

Boundaries: human files (`trust: owner`, no plugin ownership record, or edited since the last write) are **never rewritten** — suggestions only go to `收件箱/`; rollback is allowed only while the current hash equals what this transaction wrote; after a crash, unfinished transactions are recovered before any new work. A SIGKILL probe produced exactly one receipt after restart, no duplicate note id, and zero vault changes in dry-run; residual boundaries (one-shot lifecycle window, "job still pending after process exit") live in CHANGELOG rather than in a README claim of completion.

### 6. Engineering gates: make "not done" impossible to write as "done"

- The first ESLint run caught a published defect: `lib/vault.js:504` referenced a `TransactionError` that was re-exported but never imported, so a short-circuit left a `ReferenceError` path on registry-transaction failure (present since 8c988dd, untested).
- `engines.node >=22.22.2` is a measurement: SQLite 3.47.2 in Node 22.13.0 has **no FTS5**; 22.22.2 and 25.9.0 do; 22.14–22.21 are untested.
- `test/architecture.test.js` checks the real import graph for cycles and enforces downward-only imports. It also checks per-module and aggregate line limits.
- Dogfooding really does falsify the README: the 12-item checklist passed 10, and item F1 falsified the "binding happens on first write" claim → an automatic binding path and 15 real-seam cases were added, 558/558.
- Each release runs `npm run check` (lint → format:check → types → prepack → real tarball). For this change, `npm run pack:check` verified 147 archive entries, including 134 JavaScript modules in `lib/`.

---

## Browse and manage memory

Open **Memory** to check the current folder, search original notes and inspect the index. **Settings** shows the selected vault and plugin options. The panel supports English and Chinese in light and dark themes. See [Unified memory preview](#unified-memory-preview) to open it.

### Unified memory

- **Overview** identifies the current folder and history setting. Select a number to show all visible notes, recent updates or inherited notes. Switch between **Type** and **Source** or choose a **Memory flow** band to combine the two. Inheritance includes ancestor folders and project-wide rules. The 16-week calendar counts each note once on its last update date. Pick a day to narrow the list and the dots in **Explore notes**. Hover or focus a dot to preview its title, or try **Shuffle**. Select a dot or title to search within this area. Only **Show child progress** requests verified subfolders.
- **Health** shows index readiness, folder identity, history and the share of visible notes with a valid update date. Choose a date category to see the records. Both views start with up to 100 recent candidates, check permissions and Markdown sources and may show a smaller sample to fit the response budget. Refresh Overview if the folder or permissions change. Project-wide maintenance pauses in unified mode.
- **Search** starts in the current area. Filter by status before paging through results, including accepted decisions and local proposals. **All visible** widens this particular request subject to exclusions and privacy rules. Expand **Match details** to see available title, term and source checks. A manual result does not predict whether automatic recall will cite it next turn.
- **Settings** groups controls by task. The standalone Codex panel also offers memory scope and hook controls. Enabling historical references asks once per vault. Existing pointers keep working. Antigravity’s embedded settings are read-only in unified mode. Use the local settings panel for edits. Other controls depend on the host.

### Project mode and graph

Project mode retains project totals, a 371-day heatmap, activity and composition charts, tags and a timeline. Focus the heatmap and use arrow keys, Home or End, or tap a day. Health still requires preview and confirmation to requeue, compact the hot layer, publish a digest, or approve or reject a proposal. A manually typed search in an unbound project can still fall back to all projects.

The graph shares the panel’s tabs and search field. Its neutral nodes, thin links, focus colors and initial zoom follow [Obsidian’s Graph view](https://obsidian.md/help/plugins/graph), checked against desktop 1.16.2. Drag to pan, use the arrow keys with optional Shift, zoom with the wheel or `+` and `-`, and double-click or press `0` to fit the graph. Open **Color groups → Color by memory type** to restore the five editable colors when the group list is empty. Existing custom groups are preserved.

The graph uses D3 for layout and Canvas 2D for drawing. The controls start collapsed to icons in narrow sidebars. In unified mode it checks up to 200 recent candidates. It shows links between visible notes and verified links from project and directory indexes. Directory nodes use generic names. Hidden targets stay out of the graph. A note with no verified links can still stand alone.

### Evolution: every round driven by measurement

- The first "vault ledger" visual from 2026-10-27 was retired the next day: an imposed serif, Chrome-style tabs, duplicated idle copy, fake times and self-contradicting counts. The 2026-10-28 modern redesign replaced it (42px tab bar, roving tabIndex, a single state machine, Windows CI + `.gitattributes`).
- Chart rounds all have pixel/byte evidence: the treemap label predictor underestimated text width by 32–52% → after the fix all 24/24 labels had names at 659px (16 before); `rx:2` cut a notch into the zero line at stretched coordinates; the four KPI cells were recentred from left-aligned to x=93.63; the fixed 53×371 heatmap brought the 371-day payload to 13,910 B; round 5 measured 53/53 fence checks and a 14,138 B budget margin.
- The graph first fixed collision loss: with 1,236 nodes / 1,417 edges the median minimum neighbour distance went 51.85 → 112.07 after collision was restored; the same night it was replaced by the Obsidian-identical simulation (deviation 0.000), at the cost of giving up Obsidian's wasm/SAB fast path.

### An experiment we measured and reverted: the semantic map

On 2026-11-03 we tried a PCA 2-D projection of the embedding cloud so users could "see why hybrid retrieval got better". On a real 1,400+ note vault the first semantic call measured **1,315 ms** against a 300 ms budget, a **174,915 B** payload against a 48 KB budget, PCA `explained` **0.0913**, and a renderer at **1.3 GB RSS / ~50% CPU**. After the user tried it on a real desktop, they asked for a revert: the semantic channel improved memory search, but the visualization was not necessary.

The revert removed only the visualization (`lib/semantic-map.js`, `lib/recall-trace.js`, `lib/graph-semantic.js` and their actions/client code) and **kept** hybrid retrieval plus the generic label-density guard added in the same commit. This is a "we tried it, measured it, and said no" example, not an unbuilt idea.

### Screenshots

The overview shows a DSH sidebar with a temporary sample vault. The graph shows the shared panel with illustrative notes. The standalone panel uses the same components. Health shows update-date coverage in dark mode.

![Unified overview with type and source filters](assets/memory-overview-en.png)

![Health and date coverage in unified memory](assets/memory-health-en.png)

<details>
<summary>Show project mode, search, settings and graph</summary>

![Activity and composition in project mode](assets/memory-project-en.png)

![Search results and match details](assets/memory-search-en.png)

![General settings for the vault path, automatic recall and automatic capture](assets/memory-settings-en.png)

![Example graph with a highlighted note and its neighbors](assets/memory-graph-en.png)

</details>

---

## Architecture: one protocol, three adapters, one transaction engine

```mermaid
flowchart TB
  subgraph hosts["Hosts: wiring only"]
    direction LR
    dsh["DSH host<br/>six mem_* tools<br/>session hooks: brief / recall<br/>plugin page: panel, graph, settings"]
    codex["Codex<br/>MCP server, hooks, local panel<br/>shares lib/ and the vault"]
    antigravity["Antigravity plugin<br/>multi-workspace MCP<br/>SessionStart / PreInvocation / PostToolUse / Stop<br/>aux-pane Memory sidecar + worker"]
  end

  subgraph libs["lib/: the memory protocol (imports only downward)"]
    direction TB
    entry["L8-L12 entry and assembly<br/>lib/index.js apply: validate config -> build services -> register tools / hooks / routes"]
    orch["L5-L7 orchestration: read chain, write chain, curation<br/>brief · prompt-recall · capture · distill · curation · hot"]
    domain["L2-L4 domain and policy (harness-independent)<br/>memory · vault · transaction · pending · search · hybrid-recall · config · index-db"]
    leaf["L0-L1 leaves and single-domain parts<br/>fs-atomic · pointer · frontmatter · paths · model-egress · model-transport"]
  end

  vault["Obsidian vault (the only authority)<br/>Projects/&lt;project&gt;/<br/>Decisions · Conventions · Pitfalls · Docs · Daily · Inbox<br/>_meta/hot.md · user.md<br/>plain Markdown: readable, git-able, searchable"]
  index["Index / runtime state<br/>$DSH_HOME/data/obsidian-mem/<br/>index db · pending queue · locks · receipts<br/>rebuildable, deletable (except the pending queue)"]
  model["Model endpoints (off by default)<br/>distill.transport=http -> OpenAI-compatible /chat/completions<br/>retrievalProvider + egress=remote<br/>credential is an env-var NAME only; missing -> no socket; non-2xx -> status only"]

  dsh --> entry
  codex --> entry
  antigravity --> entry
  entry --> orch
  orch --> domain
  domain --> leaf
  orch -->|transactional write| vault
  domain -->|read cache| index
  vault -.->|rebuild| index
  leaf -.->|only an explicit config goes online| model

  classDef authority fill:#fff7ed,stroke:#f59e0b,stroke-width:1.5px
  classDef off fill:#f8fafc,stroke:#cbd5e1,stroke-dasharray:6 5
  classDef band fill:#eef2ff,stroke:#b8c4f0
  class vault authority
  class model off
  class entry,orch,domain,leaf band
```

In three sentences:

1. **The product is the vault**, not the plugin: `lib/` only translates sessions, models and timing into Markdown; the index and caches are rebuildable, and the vault is the only authority.
2. **Two reliable chains**: the read chain injects budgeted navigation and a few snippets at session start and on every turn; the write chain stages a committed turn in a durable queue, makes one tool-free model call to extract decisions/pitfalls/conventions, and applies them through the transaction engine.
3. **One implementation serves three entry points**: the DSH host plugin (tools + hooks + optional web routes), Codex (MCP server, `SessionStart`/`UserPromptSubmit`/`PostToolUse`/`Stop` hooks, and loopback panel), and Antigravity (multi-workspace MCP + full lifecycle hooks + native sidecar/app panel + config inheritance); there is no second memory implementation.

### Three reads and one write chain per session

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant H as DSH host
  participant R as lib read chain
  participant V as Obsidian vault
  participant W as lib write chain
  participant M as Model endpoint, off by default
  participant T as Transaction engine

  Note over U,M: Read: session start and every turn
  H->>R: agent/session-start, agent/pre-step
  R->>R: buildBrief waits for the index, at most 5 s
  R->>V: read _meta/user.md, hot layer, hub, convention preview, recent 5
  R-->>H: brief <= 6,000 code points, paging via mem_brief when it does not fit
  R->>V: per-turn prompt recall, <= 3 notes / 900 code points
  R-->>H: quoted data + source tag + short snippet
  H-->>U: the turn continues (injection failure is fail-open)

  Note over U,M: Write: after a committed turn
  H->>W: session/event -> turn/end
  W->>W: whitelist projection + credential scan + idle-window merge
  W->>W: pending queue: job persisted (0600) before the floor advances
  W->>M: one tool-free call (distillation, strict JSON + evidence seqs)
  M-->>W: candidates -> validation and routing
  W->>T: accepted needs user confirmation, otherwise provisional
  T->>T: whole-vault lock -> manifest -> staged fsync -> publish -> receipt
  T->>V: write Markdown, old bytes go to _meta/.history first
  W->>V: index.refresh (the index is only a cache)
  Note over W,M: no route or binding -> deferred, failure -> terminal, raw output kept
```

| Path | When | Budget / constraints | Failure mode |
|---|---|---|---|
| Session brief | session start; at most one delta when hot changes | 6,000 code points (Tier-2 compact target 1,800); paging via `mem_brief` when it does not fit | fail-open, never blocks a turn |
| Per-turn prompt recall | every `agent/pre-step`, query from the real user message | ≤3 notes, 900 code points, snippet ≤140; ACT-R/FSRS session decay & hash re-activation | no useful content → at most one abstain notice per session |
| Six tools | model-initiated | closed contract: `mem_search / mem_read (view="full"\|"excerpt") / mem_write / mem_log / mem_brief / mem_admin` | structured errors returned, never thrown at the host |
| Automatic distillation | after `turn/end`, through the queue | one tool-free call; strict JSON + evidence seqs; maxItems 12 | no route → deferred; failure → terminal, raw output retained |
| Transactional write | after a candidate validates | whole-vault lock, staged + fsync, publish, receipt | conflict → keep current bytes and stop automatic writes |

### Hard invariants (excerpt)

| Invariant | Why |
|---|---|
| The vault is the only authority; the index is rebuildable | The plugin or the index can disappear without damaging memory |
| Every vault write goes through the transaction engine | Crash recovery, concurrency detection, no overwriting human edits |
| Zero modification of human files | The plugin only writes its own machine-owned domains; suggestions go to `收件箱/` |
| Only machine-owned domains (decisions/conventions/pitfalls/task state/docs), never "insights about the user" | `_meta/user.md` belongs to the user; external material is linked, never summarized into memory |
| Injection is budgeted, source-tagged **quoted data** | Vault content must not become instructions; over-budget content is paged, not truncated |
| `turn/end` persists before any model call; the receipt is written before the job is deleted | At-least-once delivery; a restart never re-calls the model for the same work |
| Network is off by default; `egress: remote` is an explicit decision | Endpoints may be local or remote; credentials appear only as environment-variable names |
| The six tools are the model's only interface, with a closed contract | Changing harness does not lose semantics; Codex and Antigravity derive from the same `TOOL_PARAMETERS` |
| Diagnostics are content-blind and never throw | They can be attached to an issue without leaking bodies, paths, queries or keys |
| Architecture and file size are tests, not conventions | No cycles, downward-only, no same-layer imports; growth requires an explicit decision |

### Layers

`lib/` has 134 JavaScript modules. A WebAssembly adapter sits below L0. All other layers import downward from entry and assembly (L8–L12) → orchestration and background work (L5–L7) → domain and policy (L2–L4: memory, vault, transaction, pending, search, hybrid-recall, config, index-db) → leaves and single-domain parts (L0–L1: fs-atomic, pointer, frontmatter, paths, model-egress, model-transport). Layer numbers and line budgets are enforced by a test that reads the real import graph.

### Three entry points

| | DSH host plugin | Codex CLI adapter | Antigravity adapter |
|---|---|---|---|
| Entry | Cordis `apply`: tools, session hooks, web routes, client bundle | MCP stdio server and `SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop` hooks | Multi-workspace MCP server + `hooks.json` (`SessionStart` / `PreInvocation` / `PostToolUse` / `Stop`) + native UI sidecar |
| Read | brief and recall injected at session start / each turn | Astra uses on-demand MCP reads by default, with same-turn tool reminders available | same brief, `bindHint`, hot delta/continuation, `weeklyLintHint`, `promptRecall`, `FailureStreak`, compaction recovery |
| Write | the current agent can save notes, with session-model distillation after `turn/end` | the current agent can save notes, with optional HTTP capture at `Stop` | the current agent can save notes, with optional HTTP processing at `Stop` (`NO_TOOL_CALL`) |
| Panel | overview / graph / health / settings page | shared views served on loopback | Antigravity panel hosting overview / graph / search / health / curation review + settings (`antigravity-config.json`, inheriting DSH YAML read-only) |
| Shared | vault protocol, transaction and locks, retrieval policy, six-tool schema, data root, skill, frontmatter vocabulary | same | same |

For a new or updated Codex installation, run `npm ci` and `node codex/install.mjs` from this checkout. After installation it adds one managed rule to the global `$CODEX_HOME/AGENTS.md` (default `~/.codex/AGENTS.md`). Pass `--no-guide` to skip this step or `--remove-guide` to remove the intact block. Raw `codex plugin add` only installs the plugin. Start a new session. With `gpt-6.3-astra`, the agent uses MCP on demand. A trusted startup hook can supply missing guidance in a bound project.

Open `node codex/panel.mjs` and use **Settings → Codex hooks** to pause all handlers or switch SessionStart, UserPromptSubmit, PostToolUse and Stop separately. Review and trust the new hook in Codex after updating. The switches leave MCP, global instructions and Codex trust unchanged. Background distillation requires a trusted, enabled Stop, capture enabled and an HTTP model. Agent saves and usage feedback need no additional model.

The host environment variable `OBSIDIAN_MEM_RECALL_MODE` accepts `auto` (default), `autonomous` (no automatic history), `assisted` (prompt or failure assistance where supported, no startup brief), or `automatic` (full compatibility). Other models and other hosts keep their existing behavior by default. An agent can still use its tools. These modes leave write permissions and model configuration alone. For the separate fixed reader and the optional Codex preflight, see [the adapter guide](codex/README.md) in the checkout.

### Where data lives

| Location | Contents | Authoritative? |
|---|---|---|
| repo root `.obsidian-mem` | four-field pointer: `projectId` / `slug` / `displayName` / `schema` | yes (identity) |
| vault (default `~/Documents/dsh-memory`) | `Projects/<slug>--<id8>/` with Docs / Decisions / Conventions / Pitfalls / Daily / Inbox, `_meta/`, `Methods/` | **the only authority** |
| `$DSH_HOME/data/obsidian-mem/` | index, pending, locks, transactions, receipts, diagnostics, session/route state | cache and runtime state; deletable except the pending queue |
| DSH persisted session state | injected/displayed paths, hot version | no bodies or prompts |

---

## Quick start

### Requirements

| Dependency | Requirement | Basis |
|---|---|---|
| Node | `>=22.22.2` | 22.13.0 has `node:sqlite` but no FTS5; 22.22.2 and 25.9.0 are tested; 22.14–22.21 are untested |
| DSH | `>=0.1.5-rc.2` (declared in `engines.dsh`) | verified on 0.1.5-rc.2 through 0.2.1-rc.5; installed hosts do not read this field, it is a declaration |
| Obsidian | optional | the vault is a plain directory; read/write works without Obsidian |
| OS | Windows / macOS / Linux | CI covers Ubuntu and Windows; macOS uses the same portable path. The curation-review `O_NOFOLLOW` protection is macOS/Linux-only; reads and writes are unaffected |

### Five-minute install

1. **Choose a dedicated vault directory** on a local disk (iCloud / cloud-storage paths are refused), not inside your personal knowledge base.
2. **Verify on a throwaway profile first**:

   ```sh
   export DSH_HOME=$(mktemp -d)
   dsh plugin --profile memcheck add github:bonerush/dsh-obsidian-mem
   dsh --profile memcheck --dump-config | grep -n obsidian-mem
   ```

   Expected: `- id: obsidian-mem` and `name: dsh-obsidian-mem`. Pin production to a commit: `...add github:bonerush/dsh-obsidian-mem#<commit>`.

3. **Install into the profile you actually use**:

   ```sh
   dsh plugin --profile web add github:bonerush/dsh-obsidian-mem
   ```

   For a local checkout use `"link:$PWD"` as the dependency.

4. **Fully restart DSH** (plugins load once per process), then open a new session.
5. **Open the vault directory in Obsidian** as a vault. The plugin creates the project directory on the first write; it never edits existing notes or the type registry, and only runs `git init` on a directory it just created (and never commits).

### Verify it works

| Check | Expected |
|---|---|
| Plugin mounted | an `obsidian-mem` row in the plugin list |
| Project bound in default mode | the first `mem_write` / `mem_log` binds a pointerless Git repo; reads never auto-bind; a non-Git directory stays read-only until an explicit `mem_admin` bind |
| Brief injected | once per session, ≤`briefBudgetChars` |
| Hot continuation in default mode | ≤2 automatic continuations, without changing the session generation |
| Convention preview in default mode | rotates from a persisted anchor; a 176-convention vault is fully visible across session starts |
| Recall | at most 3 matching notes per turn, ≤900 code points |
| CJK search | single-character and multi-character CJK queries both hit |
| Vault files | real Markdown you can open, not a database export |

---

## Unified memory preview

Enable this once for an existing vault in **Settings → Memory scope → Unified memory** in the standalone Codex panel (`node codex/panel.mjs /path/to/workspace`). It starts off for existing installations. The local CLI below controls the same preference for DSH, Codex and Antigravity when they use the same user, data directory and vault. No per-folder setup is required.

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
- Unified mode checks the source. With the default hybrid engine, it uses an enabled local service for [semantic search](#optional-local-search-and-feedback) and falls back to keywords when unavailable. Broad reports and automatic curation remain outside this path. The available maintenance tools cover identity inspection, project listing, promotion and hot memory. Use offset paging for area briefs. The Codex prompt hook can verify the tool location using a local digest of session, turn and directory identity. If the prompt hook was missed, Codex Desktop can verify explicit reads against [local session metadata](codex/README.md) for the same launch folder. If Desktop identifies that exact folder as the sole workspace root, note and log writes can also proceed for a registered project with a verified hub. Automatic hooks still require trust in Codex. Other MCP-only clients that omit workspace roots may need `OBSIDIAN_MEM_CWD` in a plain folder. A missing or ambiguous workspace may block access.

```sh
node lib/context-cli.js --vault "/absolute/path/to/vault" enable
node lib/context-cli.js --vault "/absolute/path/to/vault" status
```

Only after deciding to share, use the panel confirmation or `enable-history --confirm-history` in place of `status`. To stop new references, use `disable-history`. This preserves area and exclusion checks. It cannot recall excerpts already sent. Run the command with `--help` to see capture and exclusion controls.

**Before rollback**, stop writers and preserve the vault, queues, receipts and private settings first. Use `disable` to turn off unified mode, historical references and capture permission for new areas. Notes and pointers stay in place. Before switching to a version that predates these settings, remove `contextSemantic`, `eventRecall` and `recallLearning` from its configuration, even when set to `false`. Older clients and legacy mode can read private notes and ignore project exclusions. Avoid mixing clients when you rely on those limits. Leave interrupted area jobs for a compatible worker and check their status before downgrading.

## Agent-initiated memory

The agent can save a confirmed decision, a verified pitfall or a lasting preference you explicitly state without waiting for a separate request. It checks for an existing note first. Tell the agent to skip memory or saving for a task. It should leave guesses, credentials and temporary requirements out of the vault.

These are foreground `mem_write` calls. They use an `agent:v1:` idempotency key, cannot edit or supersede existing notes and do not bind a legacy project. Unified notes are private to the current area. A replay must match the saved fact to return its receipt. Excluded projects receive no proactive saves. Set `autoCapture` to `false` to stop proactive saves and background capture while retaining explicit tool writes. Set `distill.learnHabits` to `false` to skip proactive preferences. This behavior depends on the session model following the [writing guidance](skills/obsidian-mem/references/protocol.md#32-agent-initiated-memory). No additional model service is needed.

## Configuration

### Edit from the plugin page

**Most people can keep the defaults.** Check the path if you have an existing vault. Using the default folder requires no input. The first screen shows only three fields.

| Setting | When to change it |
|---|---|
| Memory vault path | Choose a different local folder for your notes. |
| Automatic recall | Turn off to use manual search only. All three hosts stop automatic briefs, prompt lookups and tool hints. |
| Automatic capture | Turn off to stop proactive saves, new background capture and feedback in all three hosts. Explicit writes remain available. |

After editing, select **Save**. Find models, retrieval, budgets and individual controls in **Advanced settings**. Reset affects the entire draft and takes effect only after saving. Codex saves **Memory scope** and **Codex hooks** separately. Cross-project history, capture permission for new areas and hook trust still require separate approval.

<details>
<summary>Advanced settings, configuration files and defaults</summary>

The DSH plugin page writes to `$DSH_HOME/profiles/<profile>/cordis.patch.yml` and reloads in about 1–2 seconds. The host page manages the plugin's `enabled` switch.

- A row supplied by the home layer `$DSH_HOME/cordis.patch.yml` overrides the profile row, and the page is read-only in that case.
- Patch layers do **not** deep-merge: an inline `config:` must list the whole object (including `distill`).
- Unknown keys are load errors, not no-ops.

### Key fields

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
| `retrievalProvider.apiKeyEnv` | `""` | the **environment-variable name**, not the secret; read immediately before the request; missing → `provider-credential` with no socket opened |
| `distill.transport` | `host` | `host` uses the host llm (endpoint must be empty); `http` calls an OpenAI-compatible `/chat/completions` directly, so Codex / Antigravity / TUI / CLI can distil too |
| `distill.provider` / `distill.model` | both empty | DSH prefers the model of the initiating session. Set both to override it. HTTP requires both |
| `distill.reasoningEffort` | `auto` | Request `low` when DSH confirms support. Otherwise keep the service default. `inherit` omits the parameter. Manual `low`, `medium` and `high` also send `reasoning_effort` over HTTP |
| `distill.egress` / `endpoint` / `apiStyle` / `apiKeyEnv` | `loopback` / `""` / `openai-chat` / `""` | same egress rules as retrieval; `http` requires an endpoint, `host` forbids one |
| `distill.maxItems` / `minConfidence` | `12` / `0.75` | over-limit batches are refused whole; below min confidence goes to the Inbox |
| `distill.maxInputChars` / `maxOutputTokens` / `timeoutMs` / `maxRetries` | `24000` / `4000` / `60000` / `3` | failure is terminal and keeps the raw output; retry is explicit |
| `distill.dryRun` | `false` | writes run receipts only, no vault changes; use it first when wiring a remote route |
| `indexBackend` | `auto` | `auto` falls back to scan and reports when FTS5 is unavailable; `sqlite` fails loudly |
| `ignoreGlobs` | `[]` | only `*` / `**` / `?` and path characters; absolute paths, `..`, negation, braces and character classes are refused |

Curation proposals can be approved from the panel (Health → pending review), from the terminal via `dsh-obsidian-mem-review --vault <path> <id>`, or by bounded automatic review. Automatic curation must **never** silently merge, archive, supersede or delete a source note.

</details>

<a id="optional-local-search-and-feedback"></a>

### Automatic search and feedback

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

---

## Privacy and security boundaries

The first four entries cover background capture and distillation. Hints the host adds to the conversation can reach the chat model. See [automatic search and feedback](#optional-local-search-and-feedback) for the separate embedding data flow.

- **Persist before send**: a whitelisted projection (real user messages, final assistant reply, tool names + success/failure, bounded file paths) is written under `$DSH_HOME/data/obsidian-mem/pending/` with 0700/0600 before any model call; raw session transcripts never enter the vault.
- **Never sent**: plugin injections, reasoning blocks, raw tool output, tool arguments, subagent transcripts, credential files, environment variables.
- **Credential scrub**: a deterministic scan **skips the whole message** when it looks like a credential and records it; it is not exhaustive, so unrecognised secrets may still reach the model.
- **Model selection.** DSH snapshots the originating turn’s model for queued distillation. Curation and review prefer the current session and can fall back to a valid saved route for the same project when no session is available. Explicit configuration takes priority. Without a usable route the job waits. Codex and Antigravity use the current agent for saves and feedback by default. Background distillation requires an explicit HTTP route. A model name alone grants no session access. Embeddings and optional reranking retain their separate retrieval settings.
- **Egress**: `egress: loopback` accepts the literal `127.0.0.1` / `::1` only; `remote` is an explicit decision recorded on the search diagnostic. Endpoints reject embedded credentials, query strings and fragments; redirects are never followed; non-2xx responses report the status only and never echo the upstream body; secrets are removed from errors/diagnostics/logs via `redactSecret`.
- **Panel**: read-only baseline; only the five preview → confirm actions can write; loopback / same-origin fences (including the `dsh-app://` proxy).

---

## Honest limits

These are design boundaries, written down so you can judge the tool before enabling writes:

- The index is only a cache; the vault is the source of truth. The index can be deleted and rebuilt, but the pending queue under the data root must not be thrown away casually.
- The vault must be on a local disk: iCloud / CloudStorage are refused (dataless placeholder reads are unsafe, and sync clients can misread placeholders as deletion); unknown providers pause and report. Only the two documented macOS roots are claimed.
- Obsidian's `.obsidian/types.json` property registry **cannot be read offline**: preflight sees only types present in note bytes, reads at most the first 64 KiB, and reports the bound.
- Dates never come from mtime / ctime / birthtime; the index uses mtime+size only as a staleness hint.
- Hard links and bind mounts are invisible, and a TOCTOU window exists between `lstat` and `open`; the transaction narrows it with exclusive creation, hash verification before replacement, snapshots before modification and stopping on conflict. The threat model is single-user local, not a multi-tenant sandbox.
- Semantic retrieval is bounded by candidate recall: cross-lingual and deictic gold notes are not guaranteed to be in the lexical union; `sparse` cannot find synonyms the index never matched; the 900-code-point injection path has not been measured in real sessions. Hybrid live trigger rate, near-miss frequency, and the weak-tier threshold's applicability to other models are unverified.
- A receipt is an observation that something was delivered, not proof the model paid attention; panel writes are preview-confirmed, not two-phase-committed (replay works within 60 seconds); the cross-process lock is the least-tested part of the repository.
- The authoritative list of unverified items is `CHANGELOG.md` (1.0.0's *Known limitations and remaining risks* plus every Unreleased entry). This README neither repeats nor exhausts it.

---

## Failure recovery

| Symptom | First look / action |
|---|---|
| `vault-cloud-managed` | the vault is on a cloud path; move it to local disk |
| A file got offloaded | updates for that file pause and are never written as empty; retry after it returns to local |
| Property-type conflict on bootstrap | the plugin never rewrites note frontmatter; fix the property or choose another directory |
| Write / generated-block hash conflict | current bytes are kept and automatic writes stop; reconcile by hand |
| Search not-ready | `mem_admin` index status / rebuild; the vault is untouched |
| Job failed | `mem_admin` jobs + retry; `too-many-items` is terminal but keeps raw output, and raising `maxItems` then retrying re-validates stored text without a new model call |
| Job deferred | no route / no binding / validation refusal; retried in each idle window |
| After a crash | unfinished transactions recover on startup; a corrupt lock file can be deleted individually; a dead holder is reclaimed by pid |
| hot-over-capacity | `mem_admin` hot status → hot compact; still full → raise `hotCapacityChars` |
| The repository refuses writes | remote mismatch / projectId conflict / sibling worktree: `mem_admin` bind show / retain / fork; the plugin never edits the pointer automatically |
| A plain directory stays read-only | `mem_admin` bind local |
| Memory silently absent | Inspect the target and reason with `mem_admin` bind show. In default mode a first Git write can bind. In unified mode check the area and vault settings |
| A curation proposal stays pending | by design; `dsh-obsidian-mem-review --vault <path> <id>` or the panel's pending-review card |
| The brief looks stale | client cache; the next complete scan rebuilds it |

---

## Development and releases

The `V4-blood` branch runs the [Blood](https://github.com/anomalyco/blood) core in-process as WebAssembly. It handles the six tool plans, proactive write checks, note routing and links, Markdown sections, excerpts, ranking, evidence selection, follow-up references, hot memory, brief assembly, capture decisions, curation and delivery receipts. JavaScript connects the host, file transactions, SQLite, providers and existing panel. Installation uses the bundled module. No compiler, sidecar or new runtime dependency is needed.

To change the core, install Blood 0.0.27 and `wasm-ld` (or set `BLOOD_WASM_LD`). Run `npm run blood:build` and `npm run blood:check`. With V4 commits `803c401` and `b9242db` in local history, `npm run blood:parity` compares behavior with 4.1.0 and the panel with the shared V4 graph. The source checkout includes a development guide in `blood/README.md`. Commit the source, `blood/build.json` and `lib/blood.wasm` together. Regular package checks validate the module and source hashes without rebuilding. The compiler is pre-alpha. Toolchain upgrades need an explicit compatibility check.

```sh
npm ci                  # install exactly the lockfile
npm test                # throwaway DSH_HOME + node --test test/*.test.js
npm run check           # lint -> format:check -> types -> prepack (suite + pack contract) -> pack:check (real tarball)
npm run prepack         # read-only: suite + package contract, never builds, never launches Obsidian
```

- `npm run types` is a **per-file ratchet**: only files listed in `tsconfig.json` and marked `// @ts-check` are checked, and `test/repo-hygiene.test.js` keeps the two lists equal.
- Keep imports within the L0–L12 boundaries defined in `test/architecture.test.js`. Review any change to the per-file and total line limits.
- Blood previews require a new tag of the form `v4.MINOR.PATCH-blood.N` on the current `origin/V4-blood` commit. For example, `v4.2.0-blood.1` would be preview 1 of 4.2.0. Ordinary branch pushes only run checks. After the checks pass, CI writes the preview version into temporary copies of the manifests and publishes the two archives and SHA-256 checksums. GitHub’s automatic source downloads keep the base version. For the release procedure see `blood/README.md` in the repository.
- Stable releases use `main`. There is no `npm publish` step. For stable builds, a release is a git tag plus a GitHub Release. `release.yml` runs `npm run check`, asks the remote whether this version already has a tag, and if not bootstraps: tags the commit, publishes the Release with `dsh-obsidian-mem-<version>.tgz`, and moves the marketplace entry. If the tag exists, a lib/ change without a real Unreleased entry is refused, the patch is bumped and the changelog section is moved. Since 1.0.0, the six tool names/parameters, the vault protocol and the config keys are SemVer compatibility promises.
- The README pair is bilingual: `README.md` and `README.zh.md` change in the same commit, then `git hash-object README.md README.zh.md` is written back into `README.i18n.yaml`.

---

## License

MIT. The D3 modules bundled into the graph worker (`d3-force` / `d3-quadtree` / `d3-dispatch` / `d3-timer`) are ISC; their notices are collected in `lib/graph-worker.LICENSE`. The force-layout constants are ported from Obsidian 1.14.4's D3 fallback; provenance and measurements are in `docs/obsidian-graph-source.md`.

## Further documentation

- [`docs/guide/`](docs/guide/README.md): the one-hour project guide (concepts, architecture, sessions, storage, reliability, troubleshooting, Codex)
- [`antigravity/README.md`](antigravity/README.md): Antigravity adapter overview, DSH config inheritance, and installation (`node antigravity/prepare.mjs --install`)
- [`docs/p0-compatibility.md`](docs/p0-compatibility.md): measured host facts (sessions, events, `ctx.llm`, injection timing)
- [`CHANGELOG.md`](CHANGELOG.md): capabilities and unverified items for every version
- [`docs/dogfood-results.md`](docs/dogfood-results.md) and [`docs/smoke-results.md`](docs/smoke-results.md): end-to-end run records
