// Task 5: module boundaries and file size as tests, not as intentions.
//
// The design measured this repository before proposing anything: `lib/` has no
// import cycles and its 28 modules already fall into eleven layers with every
// edge pointing strictly downward. Several files are large because each is
// cohesive (a single measurement of the import graph shows `index-db.js`
// depending on two modules, `transaction.js` on three), which is why the
// structural work is a fitness function rather than a reorganisation.
//
// That held through the one structural change the plan did make: `lib/tools.js`
// was 2,006 lines holding three jobs, and Task 11 gave each job its own module
// behind an unchanged façade. The three new names below are not an exception to
// the layer rule but an application of it — `tools` now sits *above* the parts
// it re-exports, which is the only position from which a façade can exist.
//
// The lists below are a *reviewed snapshot*, not an algorithm's output. That is
// the whole point: the check fails when a new module appears, when an edge points
// upward or sideways, and when a file grows past its approved size — so each of
// those becomes a decision someone makes on purpose instead of a drift nobody
// notices. Raising a budget is allowed; doing it silently is not.
//
// Two syntaxes are easy to miss and are handled explicitly, because the first
// version of this measurement used a regular expression that saw only
// `import ... from`: side-effect imports (`import './x.js'`) and re-exports
// (`export ... from './x.js'`). The latter are not hypothetical here — `lib/vault.js`
// re-exports from eight modules — so the graph is built from the AST.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIB = join(ROOT, 'lib')

/**
 * The reviewed layer of every module, measured on the formatted tree.
 *
 * Lower layers may not import higher ones, and no edge may stay inside a layer:
 * lateral coupling is as much a decision as a cycle is.
 */
const LAYERS = {
  // No imports from the plugin. The WebAssembly module exposes pure, synchronous
  // operations below the domain leaves and cannot perform host I/O.
  blood: -1,
  // `debug.js` imports nothing from `lib/`, so it sits at the bottom with the
  // other leaves; everything that records through it points downward.
  debug: 0,
  // The fixed curation `code` vocabulary, added by the Task 5 fix round 2 (R33). It
  // imports nothing, which is what lets the four modules that raise these codes
  // (L4–L6) and the codec that persists them (L1) point at one list instead of the
  // codec holding a second copy. The alternative — the codec importing the emitters —
  // is the upward edge this table exists to refuse.
  'curation-codes': 0,
  // The egress and credential rules both model-backed features obey: which endpoints
  // are legal in which mode and where a secret is read from. It imports only
  // node:net, and it sits at L0 so the retrieval provider (L0) and the distillation
  // transport (L1) can both point down at it instead of each keeping a copy. A raised
  // layer would make one of those two edges lateral, which is the shape this table
  // exists to refuse.
  'model-egress': 0,
  // The HTTP transport for the one tool-free model call (2026-11-09). It speaks the
  // host's chunk contract over an OpenAI-compatible /chat/completions endpoint, so a
  // host with no routed provider can still distil. L1 because it imports
  // model-egress (L0) and Node's http/https and nothing else: distill (L8) and
  // index (L10) compose it above, and it must stay below both.
  'model-transport': 1,
  'diagnostic-codec': 1,
  'diagnostic-journal': 2,
  // The standalone report probes the complete plugin through dynamic imports;
  // it sits above the host entry rather than becoming an import of that entry.
  'diagnostic-report': 11,
  'diagnose-cli': 12,
  // Raised from 0 by the hybrid recall config (2026-11-02): the provider block is
  // judged by ./retrieval-provider.js's own contract rather than a second copy of
  // the loopback/dimension rules, so config gains one downward edge to that leaf.
  // Every importer of config (lint L5, curation-scan L6, index L10) is above it, so
  // the raise moves the module to the first layer that can see the provider.
  // Raised from 1 to 2 by the same 2026-11-09 provider work: the provider itself
  // moved to L1 (it reads model-egress L0), so config must sit strictly above it
  // or the edge would be lateral. Every config importer is at L5 or higher, so
  // this second raise changes no other module.
  config: 2,
  // Browser-only code and the bounded activity/HTTP helpers do not import
  // another repository module; the host entry composes them at L10.
  client: 1,
  // The colour-slot table has no repository imports at all; the Canvas renderer
  // reads its slots through it, which is the one edge that puts the renderer above
  // it instead of beside it.
  'graph-palette': 0,
  // The finite recall clock and Canvas cue painting are independent leaves;
  // keeping them below the renderer preserves its geometry and label budget.
  'graph-recall': 0,
  // The panel's remembered controls: a pure browser-side leaf with no repository
  // import at all, so it sits at the bottom with the other leaves.
  'graph-settings': 0,
  'graph-renderer': 1,
  'graph-worker': 0,
  // Server-side locale vocabulary (English panel UI): the panel's dialogs and the
  // route resolve zh/en here. The two browser assets cannot import it — each is
  // served standalone — so they inline the same primary-subtag rule instead.
  locale: 0,
  'read-anchor': 0,
  'markdown-sections': 0,
  'graph-activity': 0,
  'graph-route': 1,
  'graph-links': 0,
  'graph-ppr': 1,
  // Graph-only metadata reads and projection import path/link leaves; recall owns the index.
  'graph-data': 1,
  naming: 0,
  paths: 0,
  pointer: 0,
  // The note-level health rules — an overdue review date, a dead wikilink — that
  // the linter and the curation scanner both apply. A leaf with no repository
  // import at all, so both callers point down at it instead of each keeping a
  // copy that could drift.
  'note-health': 0,
  'recall-state': 0,
  'recall-focus': 1,
  'recall-intent': 0,
  'recall-policy': 0,
  'recall-resolve': 0,
  'recall-review': 2,
  // The note-level LANGUAGE rules (Task 17), and a leaf for the same reason as
  // `note-health`: `distill` (L2) tells the model how to write a note and reports
  // where its own note missed, while `lint` (L5) reports the same rules across a
  // vault written months earlier by an older prompt. One list, two readers — a
  // second copy would drift the moment either was tuned, and the drift would read
  // as a linter bug rather than a decision.
  'note-style': 0,
  // The failure signal (Task 18): a leaf like `note-style`, imported downward by
  // `hooks` (L8), which decides when to ask, and by `capture` (L6), which owns the
  // same event stream. Also read by the L1 failure-memory policy below distill:
  // this import-free event classifier belongs at L0 with the vocabulary leaves.
  // The filesystem primitives every durable writer shares (2026-10-28). A leaf
  // with no repository import, which is what lets `private-state` and durable
  // writers point down at one definition of temp→fsync→rename→dir-fsync and
  // Windows EPERM retry instead of drifting.
  'fs-atomic': 0,
  // Shared private-state JSON I/O and canonical serializer (2026-12-09). L1
  // because it composes `fs-atomic` (L0) with 0700/0600 modes and symlink
  // refusal so the store modules below it do not carry private JSON copies.
  'private-state': 1,
  // Shared tool-free LLM stream collector and refusal guard for `distill` and
  // `curation-auto`. Sits at L0 with no repository imports.
  'llm-stream': 0,
  // Shared bounded, sorted vault Markdown walker for `index-db`, `lint`,
  // `curation-scan`, `brief`, `frontmatter`, and `memory`. Sits at L0.
  'vault-walk': 0,
  'failure-streak': 0,
  // The unbound-session notice: which refusal reasons get one injected hint, and
  // the wording of each. A leaf with no repository import at all — deliberately,
  // because a hint has to be answerable without reading a vault or a filesystem —
  // so `hooks` (L8) points down at it for the one decision it does not own.
  'init-hint': 0,
  'user-source': 0,
  'habit-semantic': 1,
  'habit-store': 4,
  'habit-curation': 4,
  'failure-memory': 1,
  assets: 1,
  frontmatter: 1,
  git: 1,
  registry: 1,
  routing: 1,
  // Context settings live outside the vault. Identity and permissions can be
  // resolved without a service instance or a live capture queue.
  'cjk-evidence': 1,
  'context-policy': 2,
  'context-cli': 3,
  'context-map': 4,
  'context-write': 4,
  'context-identity': 5,
  'context-index': 0,
  'context-rank': 1,
  'context-refresh': 1,
  'context-search': 4,
  // The scoped provider consumes the same live source policy and fusion as the service.
  'scoped-retrieval': 5,
  'context-runtime': 6,
  'context-workspace': 6,
  'brief-text': 0,
  'context-brief': 7,
  'context-capture': 6,
  // The queue owns durable target validation for distillation.
  distill: 3,
  // The shared tokenizer both the index and the v0.4 sparse ranker call. A leaf
  // with no repository import, so `retrieval-rank` (L1) can use it without the
  // lateral edge into `index-db` (L2) that a same-file tokenizer would create.
  'index-text': 0,
  // The hybrid recall store (2026-11-02): one JSON file per vault+model, read at
  // query time and rebuilt from hashes. L2 because it imports `private-state`
  // (L1) and `fs-atomic` (L0); nothing above it changes layer since
  // `hybrid-recall` sits at L3 and `./search.js` reads through an injected seam.
  'embedding-store': 2,
  // Provider-local query vectors are ephemeral. Only the runtime holds the cache.
  'query-cache': 0,
  // The hybrid shortlist: a lexical guard, weighted reciprocal-rank fusion and a
  // cosine shortlist over an injected vector map. L2, not L3: it imports the RRF
  // constant from retrieval-rank (L1) and nothing from search (L3) - search calls
  // it, so the edge runs downward and the module stays pure (no index, no I/O).
  'hybrid-search': 2,
  // The hybrid runtime: warming, provider calls and the scope filter around the
  // pure fusion. L3 because it composes the store (L1), the provider contract
  // (L0) and the shortlist (L2), and calls the already-open index through its
  // method rather than importing index-db (L2) - no lateral edge, no cycle with
  // search (L3), which never imports this module.
  'hybrid-recall': 3,
  'index-db': 2,
  // The pure halves of the 概览 aggregates: day arithmetic, the activity window
  // and bucketing, the project-scope predicate and the tag ranking. Extracted from
  // `index-db` (2) so the two backends call one projection instead of each keeping
  // a copy of the bucketing rule — the disagreement the index exists to prevent.
  // L1 rather than L0 only because the window needs today's local day from
  // `note-health` (L0); nothing here imports a backend or a filesystem.
  'index-stats': 1,
  receipts: 2,
  pending: 2,
  search: 3,
  // The v0.4 sparse retrieval baseline. The ranker imports the shared tokenizer
  // from the `index-text` leaf (L0) so the lexical and sparse sides cannot drift
  // without giving `search` (L3) a lateral edge; the provider contract imports
  // only Node builtins and stays a leaf.
  'retrieval-rank': 1,
  // Raised from 0 by the cloud/local provider work (2026-11-09): the contract now
  // imports the shared egress and credential rules from model-egress (L0), so the
  // edge to that leaf is what fixes this at L1 rather than making the two lateral
  // neighbours. Everything that imports the provider is above it, so the raise
  // moves nothing else.
  'retrieval-provider': 1,
  // Shared signal projection and evidence selection depend on tokenizer and note health (L0).
  'recall-cues': 1,
  // A pure selector handed to the original excerpt gate only by verified search.
  'quote-continuation': 1,
  'recall-evidence': 2,
  'prompt-recall': 3,
  'read-projection': 3,
  transaction: 3,
  vault: 4,
  // The curation scanner's private state (cursor, per-path records, changed-path
  // queue) imports the transaction engine's lock and the path jail and nothing
  // above them, which is the same position `vault` holds. The scanner itself
  // applies the linter's fixed exclusions and reuses its note-health helpers, so
  // it has to sit above `lint` — that edge is what fixes L6 rather than L5.
  'curation-state': 4,
  // The compact, source-verified navigation view (Task 4). Its content, merge and
  // verification sit here — L5, one below the scanner that produces the entries it
  // groups — because it imports the private state (L4), the vault jail (L4), the
  // shared history list (L0) and the byte-safe hash (L2) and *nothing* from
  // `curation-scan`. That last part is deliberate and load-bearing: the view
  // re-applies the history and exact-group rules instead of importing the
  // scanner's, because it also groups a merge of a stored view and a changed-path
  // batch, which is data the scanner never saw. Importing even one constant from
  // `curation-scan` would put this module at L7, which is `brief`'s own layer: the
  // edge would no longer point strictly down, so `brief` would have to rise to L8
  // and `hooks`, `services`, `tools`, `index`, `diagnostic-report` and `diagnose-cli`
  // with it — the seven raises an earlier revision of this table made and the review
  // withdrew (R27) — all of that for a string bound. L5 is also what lets `brief`
  // (L7) and `services` (L8) import this module downward, which is the only shape in
  // which the brief can verify before it injects.
  'curation-view': 5,
  // The durable proposal store: the review queue a risky candidate is parked in.
  // It reads the private curation state and the vault jail and writes nothing but
  // private JSON, which is the position `curation-state` holds — but it also has to
  // sit *below* `capture` (L6), because the queue worker is the layer that may
  // compose the store with `applyCandidate`. That edge is what fixes L5: L5 is the
  // highest layer strictly under capture, and `memory` (L5) is therefore a lateral
  // neighbour it may not import — which is exactly why the `propose` seam exists.
  'curation-proposals': 5,
  // The executor half of the same queue (Task 7): it reads the stored record, the
  // vault jail, the memory layer's ownership proof and the transaction engine, and
  // it must therefore sit *above* all of them — L6 is the first layer that is
  // strictly above `memory` (L5), which is also what lets a review be driven from
  // the command line without either of them importing the other. Its three L6
  // neighbours (`capture`, `hot`, `curation-scan`) are unrelated to it: no edge
  // exists in either direction, which is what the layer rule actually requires.
  'curation-review': 6,
  // The review queue's model half: it reads pending executable proposals
  // (`curation-proposals` L5) and decides one through the same executor
  // (`curation-review` L6), so L7 is the first layer strictly above both. That
  // placement is load-bearing: `services` (L8) and `index` (L10) import it
  // downward, while the executor (L6) and the CLI entry (L9) reach it from no
  // direction — the model call stays out of the review transaction and out of the
  // command a human runs. Folding it into `curation-review` would put a model
  // client in the executor's dependency surface; folding it into `services` would
  // put the strict JSON contract and its bounds at L8, past the point the layer
  // table can keep honest.
  'curation-auto': 7,
  lint: 5,
  'curation-scan': 6,
  // The interactive review command (Task 7). It sits at the same layer as the
  // façade because it is an entry point above the whole library, and it imports
  // `curation-review` (L6) and `curation-proposals` (L5) rather than re-deriving
  // either. It is deliberately *not* below `tools`: nothing in the tool surface may
  // reach an approval, and an edge from `tools` to this module is the edge that
  // would create one.
  'curation-cli': 9,
  // The two pure halves the hot/brief refactor split out, and why they sit at the
  // bottom: `hot-text` is the hot file's format itself (no repository import at
  // all), `hot-archive` is the planner over it (the text layer only), and
  // `brief-coverage` is the brief's budget/render half (also import-free, so the
  // brief's L7 edge down at it cannot cycle through the hot layer). The three
  // callers keep their old layers — `hot` (L6) and `brief` (L7) — because a
  // module that composes a lower layer is not a peer of it.
  'hot-text': 0,
  'hot-archive': 1,
  'brief-coverage': 0,
  // The v0.4 delivery pair. `hot-delivery` is the pure decision over values and
  // imports only node:crypto, so the brief (L7) and hooks (L8) both point down at
  // it. `delivery-state` is the private persistence: it adds the shared receipts
  // I/O (L2) and routing hash (L1) on top of that leaf, which fixes L3; the
  // convention cursor (L4) reuses its state primitives instead of a second writer.
  'hot-delivery': 0,
  'delivery-state': 3,
  'convention-rotation': 4,
  // The cross-process brief snapshot reuses the delivery-state private I/O (L3)
  // and the routing hash (L1) instead of a second writer; hooks (L8) adopts it.
  'session-state': 4,
  'curation-runner': 5,
  'session-planner': 5,
  // Tool events use local search, context access and the existing evidence gate.
  'event-recall': 5,
  // Host event and session use receipts share capture authority and scoring.
  // The receipt map validates tool parameters, and receives the issuer by injection.
  'usage-receipts': 4,
  'recall-feedback': 2,
  'recall-learning': 7,
  'recall-learning-cli': 8,
  // The remembered conversation route (2026-11-08): the fallback that lets a
  // background review pass run on the default empty `distill` pair. It reuses the
  // delivery-state private I/O (L3) and node:path only, so L4 — the trigger
  // (`index`, L10), the pass (`curation-auto`, L7) and the services card all point
  // down at it, never the other way.
  'route-state': 4,
  // The browser route fence is import-free; the panel route receives the
  // services through its arguments but resolves the request locale (L0), reads
  // one date helper (L0) and calls the mutation state machine (L1), which fixes
  // L2. `appraisal` is the pure deterministic rule set the digest uses and
  // imports note-health (L0).
  'route-guard': 0,
  // The plugin-settings route: it serves and persists the plugin's Config form for
  // DSH's own Plugins page. The fence-header constants are imported from
  // `panel-route` (L2) instead of being copied, so L3 is the first layer above them;
  // `route-guard` (L0), `config` (L1) and `fs-atomic` (L0) all point downward too.
  'panel-route': 3,
  'settings-route': 4,
  // The panel's dialog copy is a vocabulary leaf like `hot-text` and `locale`:
  // import-free, one sentence per locale, read by `panel-actions` so a
  // translation never touches the mutation state machine.
  'panel-copy': 0,
  // The v0.4 confirmed-mutation state machine composes `private-state` (L1),
  // locale, and dialog copy (L0); `panel-route` (L3) and `settings-route` (L4)
  // sit cleanly above it. Raised from 1 to 2 for `private-state` (L1).
  'panel-actions': 2,
  appraisal: 1,
  // The deterministic digest collector is injection-only: no repository import,
  // no filesystem of its own, and the service owns both readers.
  digest: 0,
  // The owned writer sits above `memory` (L5) because it proves the target's
  // ownership and publishes through the L3 transaction engine, never by a direct
  // file write.
  'digest-write': 6,
  // The standalone browser views the panel shell imports at runtime have no
  // host imports. React is supplied by the active adapter.
  'memory-panel': 1,
  'memory-charts': 0,
  'memory-explore': 0,
  'memory-heat': 0,
  'memory-surface': 1,
  'memory-style': 1,
  memory: 5,
  capture: 7,
  hot: 6,
  brief: 7,
  // `hooks` imports `DEFAULT_BRIEF_BUDGET_CHARS` from `brief` (L7), which puts it at
  // L8; Task 4's view work left that layer where it was (R27).
  hooks: 8,
  // The tool contract reads `DEFAULT_LIMIT` from `index-db` (L2) and nothing
  // else, which puts it at L3; the registrations import the contract and nothing
  // else, which puts them at L4. Both were inside `tools.js` before Task 11.
  'tool-schema': 3,
  'agent-memory': 2,
  'tool-registry': 4,
  // The service layer calls `buildBrief`, so it sits above `brief`; that single
  // edge is what fixes its layer, and it is the reason the split is L7/L8/L9/L10
  // rather than three files at the old `tools` layer.
  //
  // Task 4 put the view verification inside `buildBrief`, so this file imports
  // `curation-view` (L5) too — an edge that points down from L8 and therefore needs
  // no raise. An earlier revision raised `brief` (and this file with it) on the
  // false premise that the import required one; the review withdrew those seven
  // raises (R27) and this table is the reviewed numbers without them.
  services: 8,
  // The façade: it imports its three parts and nothing else, so it has to be
  // above all of them. A module that re-exports is not a peer of what it
  // re-exports, which is exactly what the strict-downward rule encodes.
  tools: 9,
  index: 10,
}

/**
 * Approved per-module line budgets, tightened after Stage 4 comment pruning and consolidation
 * (measured lines + ~5-10% headroom, rounded cleanly to nearest 25/50).
 */
const BUDGETS = {
  // One allocator for text, numeric graph indices and vector batches.
  'lib/blood.js': 175,
  'lib/agent-memory.js': 75,
  'lib/debug.js': 175,
  'lib/diagnostic-codec.js': 250,
  'lib/diagnostic-journal.js': 275,
  'lib/embedding-store.js': 450,
  'lib/hybrid-search.js': 150,
  'lib/query-cache.js': 125,
  'lib/hybrid-recall.js': 450,
  'lib/scoped-retrieval.js': 375,
  'lib/graph-ppr.js': 175,
  'lib/markdown-sections.js': 175,
  'lib/diagnostic-report.js': 300,
  'lib/diagnose-cli.js': 75,
  'lib/assets.js': 300,
  'lib/brief.js': 1150,
  'lib/brief-coverage.js': 250,
  'lib/capture.js': 1525,
  'lib/config.js': 325,
  'lib/note-health.js': 175,
  'lib/curation-state.js': 500,
  'lib/curation-view.js': 250,
  'lib/curation-scan.js': 750,
  'lib/curation-proposals.js': 800,
  'lib/curation-runner.js': 125,
  'lib/session-planner.js': 650,
  'lib/curation-review.js': 625,
  'lib/curation-auto.js': 475,
  'lib/curation-cli.js': 175,
  'lib/distill.js': 600,
  'lib/frontmatter.js': 650,
  'lib/fs-atomic.js': 175,
  'lib/private-state.js': 325,
  'lib/llm-stream.js': 225,
  'lib/vault-walk.js': 150,
  'lib/failure-streak.js': 300,
  'lib/failure-memory.js': 150,
  'lib/user-source.js': 50,
  'lib/habit-semantic.js': 75,
  'lib/habit-store.js': 100,
  'lib/habit-curation.js': 125,
  'lib/git.js': 175,
  'lib/hooks.js': 1175,
  'lib/recall-feedback.js': 225,
  'lib/recall-learning.js': 525,
  'lib/usage-receipts.js': 185,
  'lib/recall-learning-cli.js': 25,
  'lib/event-recall.js': 500,
  'lib/hot.js': 425,
  'lib/hot-text.js': 75,
  'lib/hot-archive.js': 200,
  'lib/hot-delivery.js': 175,
  'lib/delivery-state.js': 650,
  'lib/session-state.js': 250,
  'lib/convention-rotation.js': 200,
  'lib/route-guard.js': 175,
  'lib/panel-route.js': 780,
  'lib/panel-actions.js': 1000,
  'lib/panel-copy.js': 300,
  'lib/appraisal.js': 200,
  'lib/digest.js': 275,
  'lib/digest-write.js': 200,
  // Bound scope checks, accessible charts and the responsive area dashboard.
  'lib/memory-panel.js': 3550,
  // Isolate calendar math, the two interactive SVG views and thermal canvas
  // lifecycle. The same surface and styles serve every adapter.
  'lib/memory-charts.js': 255,
  'lib/memory-explore.js': 295,
  // Dense ink buffers and per-chart updates keep pointer movement local.
  'lib/memory-heat.js': 210,
  'lib/memory-surface.js': 535,
  'lib/memory-style.js': 590,
  // Apply scope to verified source bytes before scoring and select aligned CJK evidence.
  'lib/index-db.js': 1800,
  'lib/index-stats.js': 125,
  'lib/index-text.js': 100,
  // Obsidian theme, compiled graph filters and saved palette migration.
  'lib/client.js': 2025,
  'lib/settings-route.js': 350,
  'lib/graph-renderer.js': 750,
  'lib/graph-palette.js': 100,
  'lib/graph-recall.js': 200,
  'lib/graph-settings.js': 125,
  'lib/graph-worker.js': 125,
  'lib/graph-activity.js': 75,
  'lib/graph-route.js': 100,
  'lib/index.js': 175,
  'lib/lint.js': 1000,
  'lib/memory.js': 950,
  'lib/naming.js': 125,
  'lib/note-style.js': 150,
  // Verify each alternate Windows name against its own unlinked directory.
  'lib/paths.js': 225,
  'lib/pending.js': 700,
  'lib/pointer.js': 175,
  'lib/receipts.js': 225,
  'lib/registry.js': 275,
  'lib/route-state.js': 175,
  'lib/routing.js': 250,
  'lib/search.js': 425,
  'lib/retrieval-rank.js': 175,
  'lib/retrieval-provider.js': 500,
  'lib/model-egress.js': 225,
  'lib/model-transport.js': 300,
  // Preserve current request intent before token sampling.
  'lib/recall-cues.js': 275,
  'lib/quote-continuation.js': 350,
  'lib/recall-evidence.js': 230,
  'lib/prompt-recall.js': 240,
  'lib/read-projection.js': 200,
  'lib/recall-focus.js': 255,
  'lib/recall-intent.js': 140,
  'lib/recall-policy.js': 90,
  'lib/recall-resolve.js': 140,
  'lib/recall-review.js': 108,
  'lib/recall-state.js': 250,
  'lib/tools.js': 25,
  'lib/tool-schema.js': 550,
  'lib/tool-registry.js': 225,
  // Shared context and admin verification across host and MCP tools.
  'lib/services.js': 1600,
  'lib/transaction.js': 1450,
  'lib/vault.js': 1200,
  'lib/init-hint.js': 125,
  'lib/curation-codes.js': 100,
  'lib/graph-data.js': 125,
  'lib/graph-links.js': 100,
  'lib/locale.js': 75,
}

/** Every `lib/*.js` file, by basename without its extension. */
function libModules() {
  return readdirSync(LIB)
    .filter((name) => name.endsWith('.js'))
    .map((name) => name.slice(0, -3))
    .sort()
}

/** Lines in a file, counting a trailing newline as a terminator and not a line. */
function lineCount(path) {
  const text = readFileSync(path, 'utf8')
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
}

/** Directories that `lib/*.js` must never import from. */
const FORBIDDEN_LIB_TARGETS = new Set(['adapters', 'codex', 'antigravity', 'client', 'tools'])
/** Host-adapter directories that must stay decoupled from `tools/` and each other. */
const ADAPTER_DIRS = new Set(['codex', 'antigravity'])
/** Shared adapter directory whose modules may depend ONLY on `lib/*` (and sibling `adapters/*`). */
const SHARED_ADAPTER_DIR = 'adapters'
/** Service keys that MCP stdio `server.mjs` entrypoints must invoke only through `executeMemoryTool`. */
const DIRECT_TOOL_SERVICE_METHODS = new Set(['search', 'read', 'write', 'log', 'brief', 'admin'])

/**
 * Collect static, re-export, dynamic-import, and optional `require` specifiers from one source text.
 *
 * @param {string} source - the file's contents.
 * @param {string} path - repository-relative path, for diagnostics.
 * @param {{includeRequire?: boolean}} [options] - whether to inspect `require(...)` calls too.
 * @returns {{specifiers: string[], problems: string[]}} literal specifiers and unreviewable syntax errors.
 */
function collectImports(source, path, { includeRequire = false } = {}) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const specifiers = []
  const problems = []
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      if (ts.isStringLiteral(node.moduleSpecifier)) specifiers.push(node.moduleSpecifier.text)
      else problems.push(`${path}: a non-literal import specifier cannot be reviewed`)
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments
      if (argument && ts.isStringLiteral(argument)) specifiers.push(argument.text)
      else problems.push(`${path}: a dynamic import with a computed specifier cannot be reviewed`)
    }
    if (
      includeRequire &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require'
    ) {
      const [argument] = node.arguments
      if (argument && ts.isStringLiteral(argument)) specifiers.push(argument.text)
      else problems.push(`${path}: a require call with a computed specifier cannot be reviewed`)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return { specifiers, problems }
}

/**
 * Local module edges of one source text.
 *
 * @param {string} source - the file's contents.
 * @param {string} path - the file's path, for the unresolved-target message.
 * @returns {{edges: string[], problems: string[]}} local targets and hard problems.
 */
function localEdges(source, path) {
  const { specifiers, problems } = collectImports(source, path)
  const edges = []
  for (const specifier of specifiers) {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue
    if (!specifier.endsWith('.js')) {
      problems.push(`${path}: relative specifier that is not a .js module: ${specifier}`)
      continue
    }
    const resolved = posix.normalize(posix.join('lib', specifier))
    if (!resolved.startsWith('lib/') || resolved.slice(4).includes('/')) {
      problems.push(`${path}: imports ${specifier} outside lib/`)
      continue
    }
    const name = resolved.slice(4, -3)
    if (!existsSync(join(LIB, `${name}.js`))) {
      problems.push(`${path}: imports ${specifier}, which does not exist`)
      continue
    }
    edges.push(name)
  }
  return { edges, problems }
}

/**
 * Inspect string literals, template literals, and `path.join`/`path.resolve` calls
 * for hidden cross-directory path references (for example `../codex/panel.css`).
 */
function collectStringBoundaryViolations(source, path, sourceDir, sourceBase) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const problems = []
  const peerDir =
    sourceDir === 'codex' ? 'antigravity' : sourceDir === 'antigravity' ? 'codex' : null
  const isMcpServer = path === 'codex/server.mjs' || path === 'antigravity/server.mjs'
  const forbiddenDirs =
    sourceDir === SHARED_ADAPTER_DIR
      ? ['codex', 'antigravity', 'tools', 'client']
      : peerDir !== null
        ? [peerDir, 'tools']
        : []

  const checkPathLiteral = (text) => {
    const normalizedText = text.replace(/\\/gu, '/')
    for (const dir of forbiddenDirs) {
      if (new RegExp(`(?:^|/)\\.\\./${dir}(?:/|$)`).test(normalizedText)) {
        problems.push(`${path}: must not reference ${JSON.stringify(text)} (${dir}/ is forbidden)`)
        return
      }
    }
    if (normalizedText.startsWith('./') || normalizedText.startsWith('../')) {
      const target = posix.normalize(posix.join(sourceBase, normalizedText))
      const targetDir = target.split('/')[0]
      if (forbiddenDirs.includes(targetDir)) {
        problems.push(`${path}: must not reference ${JSON.stringify(text)} (resolves to ${target})`)
      }
    }
  }

  const isServicesExpr = (expr) =>
    (ts.isIdentifier(expr) && expr.text === 'services') ||
    (ts.isPropertyAccessExpression(expr) && expr.name.text === 'services') ||
    (ts.isPropertyAccessChain?.(expr) && expr.name.text === 'services')

  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent
      const isImportNode =
        (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
        parent.moduleSpecifier === node
      if (!isImportNode) checkPathLiteral(node.text)
    }

    if (
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) &&
        (node.expression.text === 'join' || node.expression.text === 'resolve')) ||
        (ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'join' || node.expression.name.text === 'resolve')))
    ) {
      const literals = node.arguments
        .filter((arg) => ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
        .map((arg) => arg.text)
      if (literals.some((part) => part === '..' || part.includes('..'))) {
        for (const dir of forbiddenDirs) {
          if (literals.includes(dir)) {
            problems.push(`${path}: must not join path segments targeting ${dir}/`)
          }
        }
      }
    }

    if (isMcpServer) {
      if (ts.isElementAccessExpression(node) && isServicesExpr(node.expression)) {
        problems.push(
          `${path}: must route tool calls through executeMemoryTool / adapters/mcp-server.mjs instead of services[...]`,
        )
      } else if (
        ts.isPropertyAccessExpression(node) &&
        isServicesExpr(node.expression) &&
        DIRECT_TOOL_SERVICE_METHODS.has(node.name.text)
      ) {
        problems.push(
          `${path}: must route tool calls through executeMemoryTool / adapters/mcp-server.mjs instead of services.${node.name.text}`,
        )
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(file)
  return problems
}

/**
 * Check cross-directory import, path-reference, and direct-service boundaries across
 * `lib/*.js`, `adapters/*.mjs`, `codex/*.mjs`, and `antigravity/*.mjs`.
 *
 * @param {Array<{path: string, source: string}>} entries - repo-relative POSIX paths and file texts.
 * @returns {string[]} one message per boundary violation.
 */
function crossDirectoryViolations(entries) {
  const problems = []
  for (const { path, source } of entries) {
    const { specifiers, problems: parseProblems } = collectImports(source, path, {
      includeRequire: true,
    })
    problems.push(...parseProblems)
    const sourceDir = path.split('/')[0]
    const sourceBase = posix.dirname(path)
    for (const specifier of specifiers) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
        const bareDir = specifier.split('/')[0]
        if (sourceDir === 'lib' && FORBIDDEN_LIB_TARGETS.has(bareDir)) {
          problems.push(`${path}: must not import ${specifier} (${bareDir}/ is forbidden)`)
        } else if (sourceDir === SHARED_ADAPTER_DIR) {
          if (
            bareDir === 'codex' ||
            bareDir === 'antigravity' ||
            bareDir === 'tools' ||
            bareDir === 'client' ||
            bareDir === SHARED_ADAPTER_DIR
          ) {
            problems.push(`${path}: must not import ${specifier} (${bareDir}/ is forbidden)`)
          }
        } else if (ADAPTER_DIRS.has(sourceDir)) {
          const peerDir = sourceDir === 'codex' ? 'antigravity' : 'codex'
          if (bareDir === 'tools' || bareDir === peerDir) {
            problems.push(`${path}: must not import ${specifier} (${bareDir}/ is forbidden)`)
          }
        }
        continue
      }
      const target = posix.normalize(posix.join(sourceBase, specifier))
      const targetDir = target.split('/')[0]
      if (sourceDir === 'lib') {
        if (FORBIDDEN_LIB_TARGETS.has(targetDir) || target.startsWith('..')) {
          problems.push(`${path}: must not import ${specifier} (resolves to ${target})`)
        }
        continue
      }
      if (sourceDir === SHARED_ADAPTER_DIR) {
        if ((targetDir !== 'lib' && targetDir !== SHARED_ADAPTER_DIR) || target.startsWith('..')) {
          problems.push(`${path}: must not import ${specifier} (resolves to ${target})`)
        }
        continue
      }
      if (ADAPTER_DIRS.has(sourceDir)) {
        const peerDir = sourceDir === 'codex' ? 'antigravity' : 'codex'
        if (targetDir === 'tools' || targetDir === peerDir) {
          problems.push(`${path}: must not import ${specifier} (resolves to ${target})`)
        }
      }
    }
    problems.push(...collectStringBoundaryViolations(source, path, sourceDir, sourceBase))
  }
  return problems
}

/** Collect every top-level `lib/*.js`, `adapters/*.mjs`, `codex/*.mjs`, and `antigravity/*.mjs` file in the repo. */
function boundaryEntries() {
  const entries = []
  for (const [directory, extensions] of [
    ['lib', ['.js']],
    ['adapters', ['.js', '.mjs']],
    ['codex', ['.js', '.mjs']],
    ['antigravity', ['.js', '.mjs']],
  ]) {
    const fullDir = join(ROOT, directory)
    if (!existsSync(fullDir)) continue
    for (const name of readdirSync(fullDir).sort()) {
      if (!extensions.some((ext) => name.endsWith(ext))) continue
      const path = `${directory}/${name}`
      entries.push({ path, source: readFileSync(join(ROOT, path), 'utf8') })
    }
  }
  return entries
}

/**
 * Every edge of the real graph.
 *
 * @returns {{edges: Map<string, string[]>, problems: string[]}} the graph.
 */
function moduleGraph() {
  const edges = new Map()
  const problems = []
  for (const name of libModules()) {
    const path = join(LIB, `${name}.js`)
    const found = localEdges(readFileSync(path, 'utf8'), `lib/${name}.js`)
    edges.set(name, [...new Set(found.edges)].sort())
    problems.push(...found.problems)
  }
  return { edges, problems }
}

/**
 * Every cycle reachable in a graph.
 *
 * @param {Map<string, string[]>} edges - the graph.
 * @returns {string[]} one human-readable path per cycle.
 */
function findCycles(edges) {
  const state = new Map()
  const cycles = []
  const walk = (node, stack) => {
    if (state.get(node) === 'open') {
      cycles.push([...stack, node].join(' -> '))
      return
    }
    if (state.get(node) === 'done') return
    state.set(node, 'open')
    for (const next of edges.get(node) ?? []) walk(next, [...stack, node])
    state.set(node, 'done')
  }
  for (const node of edges.keys()) walk(node, [])
  return cycles
}

/**
 * Edges that break the layer rule, and modules with no declared layer.
 *
 * @param {Map<string, string[]>} edges - the graph.
 * @param {Record<string, number>} layers - the reviewed layers.
 * @returns {string[]} one message per violation.
 */
function layerViolations(edges, layers) {
  const problems = []
  for (const node of edges.keys()) {
    if (layers[node] === undefined) problems.push(`${node} has no declared layer`)
  }
  for (const [node, targets] of edges) {
    for (const target of targets) {
      if (layers[target] === undefined || layers[node] === undefined) continue
      if (layers[target] >= layers[node]) {
        problems.push(`${node} (L${layers[node]}) imports ${target} (L${layers[target]})`)
      }
    }
  }
  return problems
}

/**
 * Files over their approved size.
 *
 * @param {Record<string, number>} actual - measured lines per path.
 * @param {Record<string, number>} budgets - approved lines per path.
 * @returns {string[]} one message per over-budget file.
 */
function budgetViolations(actual, budgets) {
  const problems = []
  for (const [path, lines] of Object.entries(actual)) {
    const budget = budgets[path] ?? 600
    if (lines > budget) problems.push(`${path} has ${lines} lines, over its ${budget}-line budget`)
  }
  return problems
}

const PROD_JS_DIRS = ['lib', 'client', 'adapters', 'codex', 'antigravity']
// Bumped from 41500 -> 42000 per SOTA memory design §5.1 for M1-M4 + F1-F7 hardening & 3-end CLI state.
// Reserve 200 lines for shared context selection and cross-subject scheduling.
// Reserve 300 lines for bounded session references, return cues and scoped verification.
// Re-reading, disputed versions and local resolution of an earlier subject.
// Cross-host recall policy, bounded project instructions, opt-out state and lazy capture.
// Codex global instruction installer, hook preferences and standalone settings UI.
// Local identity, vault consent, scope-aware transactions, capture and lexical recall.
// Bounded subject views and a trusted one-time Codex panel confirmation.
// Shared MCP selection, Antigravity hook parity and navigation consistency.
// Detect editor changes across short-lived clients without re-reading every body.
// The native Codex CLI does not advertise roots. Match the hook's turn
// to the process directory or a root without persisting raw paths.
// Cross-check the physical subject before enrollment and inside the write lock.
// Revalidate the in-flight workspace, legacy queue, and Antigravity turn
// and worker settings before delivery. Separate recall from capture revisions.
// Reserve the original lines before deciding whether one qualified quote
// fits. Include whole-note revocation and field conflict checks. 49,020 lines.
// Shared panel surfaces, read-only area projection and guarded title lookup.
// Invalidate stale reads across polls, paging and embedded settings.
// Measured 50,396 lines after Prettier.
// Per-component Windows identity checks for policies, mappings and capture.
// Measured 50,437 lines after Prettier.
// Scoped directory links, shared charts and a bounded Desktop turn check
// with one startup roots retry and themed icons. Measured 51,799. The graph
// renderer and shell remain within their previous individual caps.
// Account for 65 additional lines to authenticate resumed Desktop rollouts
// across dates and reject a replaced segment at delivery. Measured 51,864.
// Moving planning, retrieval and rendering to Blood brings JS to 51,387 lines.
// Blood now owns the delivery and capture decisions, visibility ranking,
// review and graph grouping. With Desktop verification and the Wasm bridge,
// the formatted production JavaScript total is 51,162 lines.
// Shared graph controls and isolated chart redraws, measured at 51,433 lines.
// Scoped vector reuse, event delivery and authorized recovery statistics add
// 2,275 lines in lib and 579 in the host adapters after simplifying settings.
// The same counter measures 54,287 lines, including delayed access checks.
// Structured Codex tool records, deferred confirmation, session-bound use
// receipts and model capability checks, including independent read guards.
// Profile line evidence, in-flight vetoes and distinctions between direct,
// nested and mixed Code Mode calls bring the measured total to 56,539.
const PROD_JS_BUDGET = 56550
const ATOMIC_WRITE_ALLOWLIST = new Set([
  'lib/fs-atomic.js',
  'lib/private-state.js',
  'lib/transaction.js',
  'lib/vault.js',
])

/**
 * Collect shipped `.js` and `.mjs` files across production directories, excluding generated `antigravity/plugin/`.
 *
 * @returns {string[]} sorted repository-relative POSIX paths.
 */
function collectProdJsFiles() {
  const out = []
  const walk = (absDir, relDir) => {
    if (!existsSync(absDir)) return
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const rel = posix.join(relDir, entry.name)
      if (entry.isDirectory()) {
        if (rel === 'antigravity/plugin' || entry.name === 'node_modules') continue
        walk(join(absDir, entry.name), rel)
      } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs')) {
        out.push(rel)
      }
    }
  }
  for (const dir of PROD_JS_DIRS) walk(join(ROOT, dir), dir)
  return out
}

/**
 * Disallow ad-hoc `writeFileSync` + `renameSync` combinations in `lib/*.js` outside allowlisted storage modules.
 *
 * @param {Array<{path: string, source: string}>} entries - repository-relative paths and file texts.
 * @returns {string[]} one message per violation.
 */
function adHocAtomicWriteViolations(entries) {
  const violations = []
  for (const { path, source } of entries) {
    if (!path.startsWith('lib/') || ATOMIC_WRITE_ALLOWLIST.has(path)) continue
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    let hasWrite = false
    let hasRename = false
    const scan = (node) => {
      if (ts.isIdentifier(node)) {
        if (node.text === 'writeFileSync') hasWrite = true
        else if (node.text === 'renameSync') hasRename = true
      }
      if (!hasWrite || !hasRename) ts.forEachChild(node, scan)
    }
    scan(sf)
    if (hasWrite && hasRename) {
      violations.push(
        `${path}: combines writeFileSync + renameSync outside allowlisted storage modules (${[...ATOMIC_WRITE_ALLOWLIST].join(', ')})`,
      )
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// The checks, on synthetic graphs, so the assertions above are known to bite.
// ---------------------------------------------------------------------------

test('findCycles reports a two-node cycle and passes an acyclic graph', () => {
  assert.deepEqual(
    findCycles(
      new Map([
        ['a', ['b']],
        ['b', []],
      ]),
    ),
    [],
  )
  assert.equal(
    findCycles(
      new Map([
        ['a', ['b']],
        ['b', ['a']],
      ]),
    ).length,
    1,
  )
})

test('layerViolations rejects an upward edge, a lateral edge and an undeclared module', () => {
  const layers = { a: 1, b: 3 }
  assert.deepEqual(layerViolations(new Map([['b', ['a']]]), layers), [])
  assert.equal(layerViolations(new Map([['a', ['b']]]), layers).length, 1)
  assert.equal(layerViolations(new Map([['a', ['a']]]), layers).length, 1)
  assert.equal(layerViolations(new Map([['c', []]]), layers).length, 1)
})

test('budgetViolations catches an over-budget file and defaults an unlisted one to 600', () => {
  assert.deepEqual(budgetViolations({ 'lib/a.js': 100 }, { 'lib/a.js': 200 }), [])
  assert.equal(budgetViolations({ 'lib/a.js': 201 }, { 'lib/a.js': 200 }).length, 1)
  assert.equal(budgetViolations({ 'lib/new.js': 601 }, {}).length, 1)
})

test('localEdges sees side-effect imports, re-exports and literal dynamic imports', () => {
  const source = [
    "import './paths.js'",
    "export { x } from './naming.js'",
    'export const y = await import("./config.js")',
  ].join('\n')
  const { edges, problems } = localEdges(source, 'lib/fixture.js')
  assert.deepEqual(edges.sort(), ['config', 'naming', 'paths'])
  assert.deepEqual(problems, [])
})

test('localEdges refuses an unresolvable target and a computed specifier', () => {
  assert.equal(localEdges("import './nope.js'", 'lib/fixture.js').problems.length, 1)
  assert.equal(localEdges('const p = "./paths.js"; import(p)', 'lib/fixture.js').problems.length, 1)
})

test('crossDirectoryViolations rejects forbidden cross-directory imports and allows valid edges', () => {
  const allowed = crossDirectoryViolations([
    {
      path: 'lib/a.js',
      source: "import { x } from './b.js'\nimport { readFileSync } from 'node:fs'\n",
    },
    {
      path: 'adapters/mcp-server.mjs',
      source:
        "import { executeMemoryTool } from '../lib/tool-registry.js'\nimport { createInterface } from 'node:readline'\n",
    },
    {
      path: 'codex/runtime.mjs',
      source:
        "import { readDshCredential } from '../lib/model-egress.js'\nimport { callMemoryTool } from '../adapters/mcp-server.mjs'\nimport { a } from './activity.mjs'\n",
    },
    {
      path: 'antigravity/panel-host.mjs',
      source:
        "import { readDshCredential } from '../lib/model-egress.js'\nimport { readPanelCss } from '../adapters/panel-shell.mjs'\nimport { cfg } from './config-store.mjs'\n",
    },
    {
      path: 'codex/server.mjs',
      source: 'await memory?.services?.close?.()\n',
    },
  ])
  assert.deepEqual(allowed, [])

  const forbidden = crossDirectoryViolations([
    { path: 'lib/a.js', source: "import '../adapters/shared.mjs'\n" },
    { path: 'lib/b.js', source: "import '../codex/runtime.mjs'\n" },
    { path: 'lib/c.js', source: "export { x } from '../antigravity/credentials.mjs'\n" },
    { path: 'lib/d.js', source: "import '../client/graph-worker.js'\n" },
    { path: 'lib/e.js', source: "await import('../tools/embed-server/serve.py')\n" },
    { path: 'adapters/a.mjs', source: "import '../codex/runtime.mjs'\n" },
    { path: 'adapters/b.mjs', source: "import '../antigravity/credentials.mjs'\n" },
    { path: 'adapters/c.mjs', source: "import '../tools/embed-server/serve.py'\n" },
    { path: 'codex/x.mjs', source: "import '../tools/embed-gateway/launch.mjs'\n" },
    { path: 'codex/y.mjs', source: "import '../antigravity/credentials.mjs'\n" },
    { path: 'antigravity/x.mjs', source: "import '../tools/embed-gateway/launch.mjs'\n" },
    { path: 'antigravity/y.mjs', source: "import '../codex/runtime.mjs'\n" },
    { path: 'antigravity/panel-host.mjs', source: "import '../codex/panel.css'\n" },
    {
      path: 'antigravity/mcp-app.mjs',
      source: "const p = join(HERE, '..', 'codex', 'panel.css')\n",
    },
    { path: 'codex/server.mjs', source: 'await memory.services[service](args)\n' },
    { path: 'antigravity/server.mjs', source: 'await opened.services.search(args)\n' },
  ])
  assert.equal(forbidden.length, 16, forbidden.join('\n'))
})

test('adHocAtomicWriteViolations catches ad-hoc writeFileSync + renameSync outside allowlist', () => {
  assert.deepEqual(
    adHocAtomicWriteViolations([
      {
        path: 'lib/vault.js',
        source:
          "import { writeFileSync, renameSync } from 'node:fs'\nwriteFileSync('a', 'b'); renameSync('a', 'c')\n",
      },
      {
        path: 'lib/clean.js',
        source: '// comment mentioning writeFileSync and renameSync\nexport const x = 1\n',
      },
      {
        path: 'lib/bad.js',
        source:
          "import { writeFileSync, renameSync } from 'node:fs'\nwriteFileSync('a', 'b'); renameSync('a', 'c')\n",
      },
    ]),
    [
      'lib/bad.js: combines writeFileSync + renameSync outside allowlisted storage modules (lib/fs-atomic.js, lib/private-state.js, lib/transaction.js, lib/vault.js)',
    ],
  )
})

// ---------------------------------------------------------------------------
// The checks, on this repository.
// ---------------------------------------------------------------------------

test('lib/ has no import cycles', () => {
  const { edges, problems } = moduleGraph()
  assert.deepEqual(problems, [])
  assert.deepEqual(findCycles(edges), [])
})

test('every lib/ module has a declared layer and every edge points strictly down', () => {
  const { edges } = moduleGraph()
  assert.deepEqual(layerViolations(edges, LAYERS), [])
  assert.deepEqual(
    [...edges.keys()].sort(),
    Object.keys(LAYERS).sort(),
    'the layer table and the module list have to be edited together',
  )
})

test('every lib/ module is inside its approved size', () => {
  const actual = Object.fromEntries(
    libModules().map((name) => [`lib/${name}.js`, lineCount(join(LIB, `${name}.js`))]),
  )
  assert.deepEqual(budgetViolations(actual, BUDGETS), [])
})

test('repo-wide cross-directory module boundaries hold', () => {
  assert.deepEqual(crossDirectoryViolations(boundaryEntries()), [])
})

test(`aggregate prod JS/MJS size stays within the ${PROD_JS_BUDGET}-line budget`, () => {
  const total = collectProdJsFiles().reduce((sum, rel) => sum + lineCount(join(ROOT, rel)), 0)
  assert.ok(
    total <= PROD_JS_BUDGET,
    `prod JS/MJS total is ${total} lines, over the ${PROD_JS_BUDGET}-line aggregate budget`,
  )
})

test('lib/*.js uses shared atomic helpers instead of ad-hoc writeFileSync + renameSync', () => {
  const entries = libModules().map((name) => {
    const path = `lib/${name}.js`
    return { path, source: readFileSync(join(ROOT, path), 'utf8') }
  })
  assert.deepEqual(adHocAtomicWriteViolations(entries), [])
})
