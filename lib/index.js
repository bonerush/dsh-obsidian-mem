// @ts-check
// obsidian-mem host plugin entry point.
//
// Cordis validates `Config` before calling `apply`, so by the time `apply` runs
// the config is already normalised; `validateConfig` re-runs the full checks to
// keep a direct `apply(ctx, raw)` call honest.
//
// Assembly is deliberately thin, because two lifetime rules live here:
//
//   * **`resolveDataRoot()` is called exactly once**, and that one data root is
//     handed to the transaction engine (through `writeMemory`/`appendLog`/
//     `updateHot`), to the search index and, from Task 14 on, to the pending
//     queue. A second call site would let two subsystems disagree about where
//     lock files, receipts and the index live; tests inject a throwaway root.
//   * **`enabled: false` registers nothing and touches nothing.** The early return
//     precedes the data root, the services and every `ctx` read, so a disabled row
//     cannot leave a lock directory, an index or a registration behind.
//
// The `llm` service is never a hard inject: P0 measured it as `undefined` during
// `apply`, so any later access must go through `ctx.get('llm')` at the point of
// use. The same rule covers `systemPrompt`, which `./hooks.js` reads optionally:
// its absence removes one static line and must not keep this plugin pending.
//
// Task 12 adds the session hooks here. `resolveBinding` is bound to the
// configured vault and `mode: 'show'` — a session start never mints a pointer,
// and the one implicit bind lives on the write path in `./tools.js`
// (spec §5.2.3/§5.3). The index comes from the service set the six tools use, so
// one project has exactly one handle.
//
// Task 13 also ships the portable skill from here. The sync runs as a fiber
// effect and is never awaited inside `apply`: it is file work whose failure (an
// unwritable or symlinked `$DSH_HOME/skills`) must be a log line, never a
// rejection that strands this fiber in PENDING and takes the six tools and the
// pre-step injection with it.
//
// Task 16 makes the pipeline live: the same one `dataRoot` yields the queue root,
// which `registerHooks` turns into turn capture plus the automatic-apply worker.
// Task 6 hands that worker the advisory post-commit curation hint and gives the
// session-activity seam its due-checked counterpart, both under one per-project
// guard.
import { homedir } from 'node:os'

import { syncBundledSkill } from './assets.js'
import { buildBrief } from './brief.js'
import { Config, validateConfig } from './config.js'
import { createAutoCurationRunner } from './curation-runner.js'
import { createHttpLlmRoute } from './model-transport.js'
import { readCurationView } from './curation-view.js'
import { createDiagnostics, recordDiagnostic } from './debug.js'
import { openDiagnosticJournal } from './diagnostic-journal.js'
import { createGraphActivity, noteTouchFromToolCall } from './graph-activity.js'
import { registerGraphRoute } from './graph-route.js'
import { registerPanelRoute } from './panel-route.js'
import { registerSettingsRoute } from './settings-route.js'
import { registerHooks } from './hooks.js'
import { weeklyLintHint } from './lint.js'
import { queueRootFor } from './pending.js'
import { expandHomePath, resolveDataRoot } from './paths.js'
import { resolveScope } from './search.js'
import { createMemoryServices, registerTools } from './tools.js'
import { resolveBinding } from './vault.js'

export { Config }

export const name = 'obsidian-mem'
export const inject = ['tools']

/**
 * This plugin's package name, as the Loader row and the bundle catalogue spell it.
 *
 * `lib/settings-route.js` finds the profile row whose Loader `options.name` equals
 * this, and the plugin page registers its settings section under the same key. It is
 * the `name` field of `package.json`; a rename has to touch both places (the settings
 * route test pins the literal against `package.json`).
 */
export const PACKAGE_NAME = 'dsh-obsidian-mem'

/**
 * When each project last started an automatic review pass.
 *
 * Module-local on purpose: the cooldown protects a *project's* model budget, not one
 * fiber, so it survives a plugin row reload the same way the review queue it drains
 * survives it. Nothing here is identity: the key is an opaque project id and the
 * value a timestamp.
 */
const autoReviewStartedAt = new Map()

/**
 * Activate the plugin for one Cordis fiber.
 *
 * @param {object} ctx - the Cordis context for this fiber.
 * @param {unknown} raw - row config, already validated by the host.
 * @returns {Function|undefined} the disposer for the hook registrations, or
 *   `undefined` when the row is disabled and nothing was registered.
 */
export function apply(ctx, raw) {
  const config = validateConfig(raw)
  if (!config.enabled) return
  const dataRoot = resolveDataRoot()
  // One `home` for both the service set and the hook's binding resolution, so a
  // test or host seam cannot make them disagree about `~/…` expansion.
  const home = homedir()
  // The config keeps the human `~/…` form and every other consumer expands it
  // through `home` (see `resolveBinding` below). The cue mapper needs the same
  // absolute root: comparing an absolute note path against a literal `~` matches
  // nothing, which is how host tool calls stayed invisible while the `mem_*` cues
  // lit up.
  const vaultRoot = expandHomePath(config.vaultPath, home)
  let sink = null
  try {
    sink = openDiagnosticJournal({ dataRoot, config })
  } catch {
    // A support journal must never prevent the plugin from loading.
  }
  // One ring for services and hooks alike, so one `mem_admin(action="diagnostics")`
  // answers for both. Emission is `lib/debug.js`'s decision.
  const diagnostics = createDiagnostics({ logger: ctx?.logger?.('obsidian-mem'), sink })
  const graphActivity = createGraphActivity()
  // `registerHooks` below builds the queue worker; an explicit job retry is the
  // one caller that has to wake it, so the services hold a late-bound kick.
  let queueWorker = null
  /** @type {any} */
  let services = null
  const curation = createAutoCurationRunner({
    config,
    dataRoot,
    getServices: () => services,
    diagnostics,
    getLlm: () => modelRoute ?? ctx.get('llm'),
    startedAt: autoReviewStartedAt,
  })
  // A configured HTTP route: distillation then calls the endpoint the operator
  // named instead of the host `llm` service, so a host with no routed provider
  // (the Codex adapter, a TUI without one, a CLI run) still distils, and a local
  // Ollama/LM Studio server or a cloud gateway both work. `transport: 'host'` —
  // the shipped default — builds nothing and leaves `ctx.get('llm')` in charge.
  //
  // A route that cannot be built is a config the operator can fix, so it is refused
  // loudly at activation rather than turning every job into a deferred one. The
  // adapter is built once per fiber: it holds no per-request state beyond the
  // environment lookup, and rebuilding it per job would re-validate config the
  // loader already accepted.
  const modelRoute =
    config.distill.transport === 'http'
      ? createHttpLlmRoute({
          endpoint: config.distill.endpoint,
          egress: config.distill.egress,
          apiStyle: config.distill.apiStyle,
          apiKeyEnv: config.distill.apiKeyEnv,
          model: config.distill.model,
          provider: config.distill.provider,
          timeoutMs: config.distill.timeoutMs,
        })
      : null
  services = createMemoryServices({
    config,
    dataRoot,
    home,
    diagnostics,
    kickQueueWorker: () => queueWorker?.kick(),
    // However a note lands — a committed tool write or a distilled candidate — it
    // asks for a pass through this one function.
    onCurationHint: curation.curateChanged,
    onAccess: (sessionId, paths, kind) => graphActivity.record(sessionId, paths, kind),
  })
  registerTools(ctx, services)
  const disposers = registerHooks(ctx, {
    // The same instance the tools read, so a decision made during a turn and the
    // ring a later `diagnostics` call returns cannot drift apart.
    diagnostics,
    // `mode: 'show'` reports a repository without a pointer instead of creating
    // one; a session start must never bind a repository the user did not ask for.
    resolveBinding: (cwd) =>
      resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home }),
    // The same project resolution and R14 cloud-managed refusal the tools use.
    index: (exec) => services.index(exec),
    search: (args, signal, exec) => services.search(args, signal, exec),
    onRecall: (sessionId, paths) => graphActivity.record(sessionId, paths, 'recall'),
    // Host file tools reach the vault too, and they are cues: the graph follows the
    // work, not only the `mem_*` surface — for the tools that name one file.
    onToolCall: (sessionId, name, args) => {
      const touch = noteTouchFromToolCall(name, args, vaultRoot)
      if (touch !== null) graphActivity.record(sessionId, [touch.path], touch.kind)
    },
    // The complete-view read `services.brief` performs, at this seam too: without it a
    // DSH session start would compose a brief from no view while every pass writes one,
    // so the automatic recall entrance the view exists for would never consume it. A
    // lookup that refuses is "no view" — the brief keeps the source path it always had
    // — and the verification fallback inside `buildBrief` is reported through the same
    // diagnostics ring the tools read. A `delta` pre-step is the exception: it runs on
    // every turn after the first brief and `buildBrief` returns before it reads
    // `curationView`, so that read is skipped rather than paid for and discarded.
    buildBrief: async (binding, options) => {
      const view =
        options?.mode === 'delta' || options?.mode === 'continuation'
          ? null
          : await readCurationView({ dataRoot, projectId: binding.projectId }).catch(() => null)
      return buildBrief(binding, {
        ...options,
        curationView: view?.complete === true ? view : null,
        diagnostics,
      })
    },
    config,
    // Task 16's capture and automatic apply share THIS data root (the single
    // `resolveDataRoot()` above): the queue, its processed floor, its result
    // receipts and the transaction receipts a crash resumes from all live under
    // it. Before this, capture was wired but inert in a real host.
    queueRoot: queueRootFor(dataRoot),
    dataRoot,
    home,
    // The queue worker resumes a job from its persisted project id, so it needs
    // the index of the bound project rather than of whatever cwd happens to be
    // current; the same memoized handle keeps one project at one open index.
    indexForBinding: (binding) => services.indexForBinding(binding),
    // The configured HTTP route, when there is one; `registerHooks` prefers it over
    // `ctx.get('llm')` and both answer the same chunk contract.
    ...(modelRoute === null ? {} : { llm: modelRoute }),
    // Task 17's weekly prompt. It is a read of the vault's `_meta/` report names,
    // asked at most once per session at the first pre-step — never at session
    // start and never on a timer.
    lintHint: () => weeklyLintHint({ vaultPath: config.vaultPath, home }),
    onQueueWorker: (worker) => {
      queueWorker = worker
    },
    // Both automatic triggers, under one per-project guard. The flag is read as
    // "only an explicit `false` disables the automatic half" — the shape the two
    // write-path gates in `lib/services.js` and `lib/capture.js` use — and the
    // config is a validated boolean (`lib/config.js`), so this and `=== true` are
    // the same answer for every config the host accepts.
    ...(config.autoCurate !== false
      ? { onCurationCompleted: curation.curateChanged, onCurationDue: curation.curateDue }
      : {}),
  })
  // The web UI is optional. A headless profile still mounts every memory tool;
  // a web profile adds this read-only route when its host services appear.
  ctx.inject(['webServer', 'sessions'], (webCtx) => {
    const resolveWebBinding = (cwd) =>
      resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home })
    webCtx.effect(() => {
      const disposeGraph = registerGraphRoute(webCtx, {
        activity: graphActivity,
        services,
        resolveBinding: resolveWebBinding,
      })
      const disposePanel = registerPanelRoute(webCtx, {
        services,
        resolveBinding: resolveWebBinding,
        scopeOf: resolveScope,
      })
      // The plugin page's settings form. `editor` is a resolver, not the service:
      // P0 measured host services as absent during `apply`, and the page can load
      // before or after the config editor is up, so it is read at request time.
      const disposeSettings = registerSettingsRoute(webCtx, {
        editor: () => ctx.get('configEditor'),
        dataRoot,
        packageName: PACKAGE_NAME,
      })
      return () => {
        for (const dispose of [disposePanel, disposeGraph, disposeSettings]) dispose()
      }
    }, 'obsidian-mem: web routes')
  })
  // A fiber effect, not a floating promise: unloading waits for the file work, so
  // a teardown never leaves a write against a half-removed tree. The body cannot
  // reject (`syncBundledSkill` resolves for every outcome), so it can neither
  // fail `apply` nor leave the fiber PENDING.
  ctx.effect(async () => {
    const outcome = await syncBundledSkill({ ctx })
    // The sync's failure already reaches the logger as a warning; recording the
    // decision is what lets a later `mem_admin(action="diagnostics")` answer "did the
    // skill land?" without reading `$DSH_HOME` by hand.
    recordDiagnostic(diagnostics, 'skill', {
      outcome:
        outcome?.ok === true ? (outcome.changed === true ? 'synced' : 'unchanged') : 'failed',
    })
    return () => {}
  }, 'obsidian-mem: skill sync')
  return () => {
    // Before the registrations go: an activity request already in flight when the
    // fiber unloads must not start a pass against a tree that is being removed.
    curation.dispose()
    for (const dispose of disposers) dispose()
  }
}
