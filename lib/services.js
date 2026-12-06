// The host-side service layer behind the six `mem_*` tools (spec §9; split out
// of `lib/tools.js` in Task 11).
//
// Four rules shape this module.
//
//   * **No action ever fakes a result.** Every one of `mem_admin`'s seven actions
//     — `lint`, `index`, `bind`, `projects`, `promote`, `jobs`, `diagnostics` —
//     is implemented, and the output schema's per-action arms describe the real
//     values they return. `lint` is read-only unless the caller explicitly asks
//     for the dated report (`report: true`); a bind refusal is reported as a
//     refusal, never as a quiet success. Results carry vault-relative paths; no
//     `obsidian://` URI is invented for a vault this plugin cannot prove
//     Obsidian has opened.
//   * **Every path argument goes through the vault jail.** `mem_read` resolves
//     its path with `resolveVaultFile` (via `readNote`), so an absolute path,
//     `..` traversal, a symlink or an internal path such as `_meta/log.md` is
//     refused by the vault's own security boundary rather than by a second,
//     weaker check here.
//   * **One data root for the whole plugin.** `lib/index.js` calls
//     `resolveDataRoot()` exactly once and hands it here; the transaction engine
//     (through `writeMemory`/`appendLog`/`updateHot`), the index and the pending
//     queue all receive that same directory. This module never derives one for
//     itself, which is what keeps a test-injected root authoritative.
//   * **A projection is not a permission.** `toHitView`, `toNoteView` and the
//     rest shape a value for the wire; they never widen what was read. A field a
//     service did not return cannot appear because a projection decided to add
//     it, and the closed output schemas in `./tool-schema.js` are the second
//     half of that guarantee.
//
// `mem_admin(action="diagnostics")` is answered from the ring passed in as
// `options.diagnostics`; when none is given this module creates its own, so the
// tool always describes the process the caller is talking to rather than a
// process-global one.
import { homedir } from 'node:os'
import { enqueueHabitCuration } from './habit-curation.js'

/**
 * The hot zones `mem_log(section=…)` may target.
 *
 * `section` is the day-log block heading (spec §6.2), with one reserved value:
 * `hot` routes the entry into the hot file's controlled zones. The spec says
 * "the controlled zone" without naming which, so `hot` means 进行中 — the zone
 * for active work, which is the only one a log entry can sensibly open — and the
 * three zone names themselves are accepted directly rather than being silently
 * misread as day-log headings.
 */
const HOT_SECTIONS_BY_SECTION = Object.freeze(
  new Map([
    ['hot', '进行中'],
    ['强约束', '强约束'],
    ['进行中', '进行中'],
    ['已完成', '已完成'],
  ]),
)

/** What `mem_brief` answers when this working directory is not a bound project. */
const BRIEF_UNBOUND = Object.freeze({
  status: 'unbound',
  message:
    'mem_brief needs a bound project: this working directory has no .obsidian-mem pointer, so there is no project memory to recall',
})

/**
 * The wall-clock budget for the appraise action's note-read loop, before the
 * pure `appraiseNotes` phase (which carries its own `maxMs`). Together they
 * bound the whole action, so a slow disk cuts the window and reports
 * `truncated` instead of stalling the tool call.
 */
const APPRAISE_READ_BUDGET_MS = 2000

/**
 * How many decided proposals the review queue's history keeps.
 *
 * The panel's review card shows a short 最近处理 list under the pending rows; a
 * queue read is on every poll, so the history is clipped here rather than shipped
 * whole and trimmed in the browser.
 */
const REVIEW_RECENT_LIMIT = 6
/** The longest candidate body one review detail returns, in characters. */
const MAX_DETAIL_BODY_CHARS = 16_000
/** The longest supersede-target body one review detail returns, in characters. */
const MAX_DETAIL_TARGET_BODY_CHARS = 4_000

import { buildBrief, pageBrief } from './brief.js'
// `retryJob` owns the one revive rule (only a terminally failed job may be
// requeued) and lives in Task 16's capture seam.
import { retryJob } from './capture.js'
// `recordCurationFindings` is the scan→proposal orchestration (Task 3 built it and
// deliberately left it uncalled; this task's `curateForBinding` is its one caller),
// and `scanCuration` is the one bounded pass. The scanner's two default bounds are
// imported so the curation result can report the ceiling it ran under without a
// second literal that could drift from the shipped one.
import { autoReviewPendingProposals } from './curation-auto.js'
import {
  listCurationProposals,
  readCurationProposal,
  reconcileCurationFindings,
  recordCurationFindings,
} from './curation-proposals.js'
import { readProposalEvidence, reviewCurationProposal } from './curation-review.js'
import { DEFAULT_MAX_MS, DEFAULT_MAX_NOTES, scanCuration } from './curation-scan.js'
import {
  CurationStateError,
  ackChangedSources,
  enqueueChangedSource,
  readChangedSources,
  readCurationCursor,
  requireCurationBinding,
} from './curation-state.js'
import { appraiseNotes } from './appraisal.js'
import { collectDigest } from './digest.js'
import { writeDigestNote } from './digest-write.js'
import { buildCurationView, readCurationView } from './curation-view.js'
import { createDiagnostics, recordDiagnostic } from './debug.js'
import { DEFAULT_READY_TIMEOUT_MS, openIndex } from './index-db.js'
import { lintVault } from './lint.js'
import { appendLog, MemoryError, promoteNote, writeMemory } from './memory.js'
import { compactHot, hotStatus, updateHot } from './hot.js'
import { normalizeJobError, queueRootFor, readPendingJobs } from './pending.js'
import { localDate } from './note-health.js'
import { normalizeType } from './routing.js'
import { readNote, searchNotes } from './search.js'
import { createHybridRecall } from './hybrid-recall.js'
import {
  assertNotAborted,
  DEFAULT_SEARCH_LIMIT,
  SEARCH_FACTS,
  WRITE_OPTIONS,
} from './tool-schema.js'
import {
  bootstrapVault,
  readRegistry,
  releaseCreatedPointer,
  resolveBinding,
  resolveVaultRoot,
  isCloudManagedVaultRoot,
} from './vault.js'
import { resolveReviewRoute } from './route-state.js'

// ---------------------------------------------------------------------------
// The service layer
// ---------------------------------------------------------------------------

/**
 * Build the six services over one vault, one data root and one binding seam.
 *
 * @param {object} options - assembly inputs.
 * @param {object} options.config - the validated plugin config (`vaultPath`, `indexBackend`, `hotCapacityChars`, `hotArchiveRatio`).
 * @param {string} options.dataRoot - the plugin data root, resolved once by `lib/index.js`.
 * @param {string} [options.cwd] - working directory to bind when a call carries no agent session.
 * @param {string} [options.home] - home seam for `~/` expansion and cloud checks.
 * @param {object|null} [options.binding] - an already-resolved `kind:'bound'` binding (Task 12 passes the session's).
 * @param {object} [options.diagnostics] - the ring `mem_admin(action="diagnostics")` reads; one is created when absent, so a caller that wants the tool to describe *its* process supplies its own.
 * @param {Function|null} [options.kickQueueWorker] - what a successful
 *   `mem_admin(action="jobs", retry=true)` asks to run the revived job now; absent
 *   in a harness with no worker (Codex), where a retry only requeues.
 * @param {Function|null} [options.onCurationHint] - `(binding, paths) => void`:
 *   called after a committed write's changed-path hint is durable, so this host
 *   can start a pass now. Advisory and never awaited; absent means no DSH worker,
 *   where the hint simply waits for the next trusted trigger.
 * @param {(sessionId: string, paths: string[], kind: string) => void} [options.onAccess] - UI cue after a successful read (`read`), search (`search`) or write (`write`).
 * @param {{maxNotes?: number, maxMs?: number}|null} [options.curationBounds] - internal, never a feature: the note and deadline bounds `mem_admin(action="curation", operation="scan")` scans under, so a test can make `complete` a claim about its fixture instead of about the machine's load. No tool parameter and no config key reaches it; `null`, the default, is the scan's own limits.
 * @param {Function} [options.clock] - internal and never a feature: the clock `mem_admin(action="digest")` derives its day-granular window, snapshot date and owned-note date from (`() => Date`). The collector's deadline still reads `Date.now`, so a pinned clock cannot disable the 500 ms bound. It exists because a digest's dates are day-granular: a test that wrote a fixed day and then refreshed against the real clock was true only on that UTC date.
 * @returns {object} `{ search, read, write, log, brief, admin, close }`.
 * @throws {RangeError} when the config, the data root, `kickQueueWorker` or `curationBounds` is unusable.
 */
export function createMemoryServices(options = {}) {
  const {
    config,
    dataRoot,
    cwd = process.cwd(),
    home = homedir(),
    binding = null,
    diagnostics: injectedDiagnostics,
    kickQueueWorker = null,
    onCurationHint = null,
    onAccess = null,
    curationBounds = null,
    clock = () => new Date(),
    queueRoot: customQueueRoot,
  } = options
  // One ring per service set unless a caller (the DSH plugin, or the Codex
  // adapter) supplies its own, so `mem_admin(action="diagnostics")` reports the
  // instance it is answering from.
  const diagnostics = injectedDiagnostics ?? createDiagnostics({})
  if (config === null || typeof config !== 'object')
    throw new RangeError('createMemoryServices requires the validated plugin config')
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '')
    throw new RangeError('createMemoryServices requires a non-blank dataRoot')
  // The pending queue lives under the one data root `lib/index.js` resolved, so
  // `mem_admin(action="lint"|"jobs")` reads exactly the queue Task 16 writes.
  const queueRoot = customQueueRoot ?? queueRootFor(dataRoot)
  if (typeof cwd !== 'string' || cwd.trim() === '')
    throw new RangeError('createMemoryServices requires a non-blank cwd')
  if (binding !== null && (typeof binding !== 'object' || binding.kind !== 'bound')) {
    throw new RangeError("createMemoryServices accepts only a kind:'bound' binding")
  }
  if (kickQueueWorker !== null && typeof kickQueueWorker !== 'function')
    throw new RangeError('createMemoryServices accepts only a function as kickQueueWorker')
  // A typo'd bound must be refused rather than quietly fall back to the shipped
  // limit — the bug this seam exists to remove. `scanCuration` enforces the ranges.
  if (curationBounds !== null) {
    if (typeof curationBounds !== 'object' || Array.isArray(curationBounds))
      throw new RangeError('createMemoryServices accepts only an object as curationBounds')
    for (const [key, bound] of Object.entries(curationBounds)) {
      const whole = Number.isSafeInteger(bound)
      const ok = key === 'maxNotes' ? whole && bound > 0 : key === 'maxMs' && whole && bound >= 0
      if (!ok) throw new RangeError(`createMemoryServices rejects curationBounds.${key}`)
    }
  }
  if (typeof clock !== 'function')
    throw new RangeError('createMemoryServices accepts only a function as clock')

  /** Resolved vault roots, memoised so `~/…` is expanded once per service. */
  let vaultPromise = null
  /** Binding per working directory, so a session's cwd resolves once. */
  const bindingByCwd = new Map()
  /** The refusal each unbound cwd produced, so a read can say *why* it has no project. */
  const refusalByCwd = new Map()
  /** Open indexes per project id (`''` when unbound). */
  const indexByProject = new Map()
  /** Hybrid runtimes per project id, so one project warms once. */
  const hybridByProject = new Map()

  /**
   * The vault root this service set reads and writes.
   *
   * A read never mints a `.obsidian-mem` pointer: `resolveProject` resolves with
   * `mode: 'show'`, which reports an unbound repository instead of binding it, so
   * a stray pointer in a repository the user only searched is not a side effect
   * anybody asked for. A write is the one call that may mint, and only through
   * `autoBindProject` (spec §5.2.3 / §5.3): first use is a write.
   *
   * R14: a cloud-managed vault refuses **reads as well as writes**, so the check
   * lives here rather than on the write path alone. An on-demand (dataless) file
   * under `~/Library/Mobile Documents/` or `~/Library/CloudStorage/` can fail
   * with `EDEADLK` in a background process or silently trigger a mass download,
   * and both are read hazards. Every service that touches the vault — including
   * `mem_read`, `mem_admin(action="projects")` and an unbound
   * `mem_search(scope="global")` — gets its root through this function or
   * through `indexFor`, so the refusal precedes the first vault read.
   *
   * @returns {Promise<string>} the normalised vault root.
   * @throws {MemoryError} with code `vault-cloud-managed` when the root is cloud-managed.
   */
  const vaultRoot = () => {
    if (vaultPromise === null) {
      vaultPromise = (async () => {
        const vault = await resolveVaultRoot(config.vaultPath, { home })
        if (await isCloudManagedVaultRoot(vault.root, { home })) {
          throw new MemoryError(
            'vault-cloud-managed',
            `the vault at ${vault.root} is under a cloud-managed directory; obsidian-mem refuses to read or write it until it is moved to a fully-downloaded local directory`,
          )
        }
        return vault.root
      })()
      // A refusal is not cached as an answer: the user may move the vault, so the
      // next call re-resolves instead of replaying a stale rejection.
      vaultPromise.catch(() => {
        vaultPromise = null
      })
    }
    return vaultPromise
  }

  /**
   * Publish a binding under the working directory it was resolved for.
   *
   * A resolution is memoized per cwd — including an *unbound* one, so a session
   * does not re-scan the filesystem on every call. That memo is exactly why a
   * bind has to come through here: an automatic first-write bind and an explicit
   * `mem_admin(action="bind")` both replace the miss, so the six tools work in
   * the session that bound the project instead of waiting for `close()`.
   *
   * @param {string} key - the cwd the resolution is memoized under.
   * @param {object} bound - a `kind:'bound'` resolution.
   */
  function rememberBinding(key, bound) {
    bindingByCwd.set(key, Promise.resolve(bound))
    refusalByCwd.delete(key)
  }

  /**
   * Why this call's directory resolved to no project, or `null` when it is bound.
   *
   * @param {object} [exec] - the tool execution context.
   * @returns {object|null} the refusal `resolveBinding` answered.
   */
  function refusalFor(exec) {
    return refusalByCwd.get(cwdOf(exec) ?? cwd) ?? null
  }

  /**
   * Resolve the project binding for one call, or `null` when unbound.
   *
   * @param {object} [exec] - the tool execution context.
   * @returns {Promise<object|null>} the binding.
   */
  async function resolveProject(exec) {
    if (binding !== null) return binding
    const key = cwdOf(exec) ?? cwd
    let pending = bindingByCwd.get(key)
    if (pending === undefined) {
      pending = (async () => {
        const resolution = await resolveBinding({
          cwd: key,
          vaultRoot: config.vaultPath,
          mode: 'show',
          home,
        })
        if (resolution !== null && resolution.kind === 'bound') {
          refusalByCwd.delete(key)
          return resolution
        }
        // The refusal is kept, not discarded: a read that resolves to no project
        // has to be able to say *why*. Before this, every unbound reason — a
        // missing directory, a corrupt pointer, a cwd inside the vault — was
        // reported as "this working directory has no .obsidian-mem pointer",
        // which is a false statement for all three.
        if (resolution !== null && typeof resolution.reason === 'string') {
          refusalByCwd.set(key, resolution)
        }
        return null
      })()
      bindingByCwd.set(key, pending)
      pending.catch(() => bindingByCwd.delete(key))
    }
    return pending
  }

  /**
   * Bind a pointerless Git repository the way spec §5.2.3 describes, or refuse.
   *
   * The read-only probe is not decoration. `mode: 'local'` is also the explicit
   * action that binds a directory which is *not* a Git repository, and an
   * implicit first write must not take that step for the user: only a
   * `no-pointer` answer proceeds. Every other answer — no Git root, a corrupt or
   * unknown-schema pointer, a sibling worktree whose pointer cannot be read, a
   * registry the vault cannot parse, a cwd inside the vault — is a refusal, and
   * `resolveBinding`'s own guards do the refusing. An existing pointer is never
   * overwritten: the probe means this path is only reached when there is none,
   * and `mode: 'local'` reuses whatever identity it finds. A probe that answers
   * `bound` — a pointer another writer created since the memoized miss — is
   * adopted as this call's binding instead of being reported as a refusal.
   *
   * @param {object} exec - the tool execution context.
   * @returns {Promise<{binding: object|null, refusal: object|null}>} the new binding, or why not.
   */
  async function autoBindProject(exec) {
    const key = cwdOf(exec) ?? cwd
    const probe = await resolveBinding({
      cwd: key,
      vaultRoot: config.vaultPath,
      mode: 'show',
      home,
    })
    // Another writer can create the pointer between the memoized miss this call
    // is answering and this fresh probe. That is the binding, not a refusal: a
    // `bound` probe carries no `reason`/`message`, so reporting it as one printed
    // `cannot be bound (undefined): undefined`. Adopt it, and replace the
    // memoized miss so the rest of this session sees it too.
    if (probe.kind === 'bound') {
      rememberBinding(key, probe)
      return { binding: probe, refusal: null }
    }
    if (probe.kind !== 'unbound' || probe.reason !== 'no-pointer')
      return { binding: null, refusal: probe }
    const resolution = await resolveBinding({
      cwd: key,
      vaultRoot: config.vaultPath,
      mode: 'local',
      dataRoot,
      home,
    })
    if (resolution.kind !== 'bound') return { binding: null, refusal: resolution }
    try {
      await bootstrapVault(resolution, {
        initGitOnCreate: config.initGitOnCreate === true,
        home,
        dataRoot,
      })
    } catch (error) {
      // Releasing the identity is safe exactly when the bootstrap created no
      // project content: `bootstrapVault` attaches `vaultWritten` to everything
      // it throws, and it stays false until the first skeleton file or directory
      // is created or the registry row lands. A refusal before that — the §6.4
      // property preflight, a registry whose recorded sha256 does not cover its
      // body, a vault-root or template refusal — leaves the repository exactly as
      // the write found it, so the pointer goes back and the next write retries
      // the bind cleanly. A failure that *did* create content keeps the identity
      // (part of the skeleton may exist); `mem_admin(action="bind", mode="local")`
      // re-runs the bootstrap, because the write path never does.
      if (error?.vaultWritten !== true) await releaseCreatedPointer(resolution)
      throw error
    }
    rememberBinding(key, resolution)
    return { binding: resolution, refusal: null }
  }

  /**
   * Open (once) the index of one project.
   *
   * The vault root is taken from `vaultRoot()` first, so the R14 cloud-managed
   * refusal lands before the index is prepared or the vault is scanned — a scan
   * is a read of every note.
   *
   * @param {object|null} project - the bound project, or `null` for a global-only context.
   * @returns {Promise<object>} the object `openIndex` returns.
   */
  function indexFor(project) {
    const projectId = project === null ? null : project.projectId
    const key = projectId ?? ''
    let pending = indexByProject.get(key)
    if (pending === undefined) {
      pending = (async () => {
        const root = await vaultRoot()
        return openIndex({
          vaultRoot: root,
          dataRoot,
          backend: config.indexBackend,
          projectId,
          home,
        })
      })()
      indexByProject.set(key, pending)
      pending.catch((error) => {
        // The rejection is the caller's to handle — this only records that it
        // happened, because a failure here is otherwise indistinguishable from
        // "the index is empty" on every surface the model can see.
        recordDiagnostic(diagnostics, 'index', {
          outcome: 'open-failed',
          code: typeof error?.code === 'string' ? error.code : undefined,
          projectId: projectId ?? undefined,
        })
        indexByProject.delete(key)
      })
    }
    return pending
  }

  /**
   * The hybrid runtime of one project, or null when the config does not ask for one.
   *
   * The runtime is built lazily and memoised, and its first warm is started here
   * rather than awaited: the turn that creates it answers from the lexical branch
   * while the embedding store fills in the background. Tests inject a fake handle
   * by passing their own config/service seam; a config that says hybrid without an
   * enabled provider is refused by validation before this point.
   *
   * @param {object|null} project - the bound project, or null for a global-only context.
   * @param {object} index - the open index for that project.
   * @returns {Promise<object|null>} the runtime, or null.
   */
  async function hybridFor(project, index) {
    if (config.retrievalEngine !== 'hybrid' || config.retrievalProvider?.enabled !== true)
      return null
    const key = project === null ? '' : project.projectId
    const existing = hybridByProject.get(key)
    if (existing !== undefined) return existing
    const root = await vaultRoot()
    const handle = createHybridRecall({
      config,
      dataRoot,
      vaultRoot: root,
      index,
      onWarmError: () =>
        recordDiagnostic(diagnostics, 'index', { outcome: 'embedding-warm-failed' }),
    })
    hybridByProject.set(key, handle)
    // The promise already reports its own failure through onWarmError; this catch
    // exists only so an early rejection is never flagged as unhandled.
    handle.warm().catch(() => {})
    return handle
  }

  /**
   * Record one write-path decision: a committed transaction, or a coded refusal.
   *
   * The receipt stays the durable authority and the vault is the record; this is
   * the part neither can answer afterwards — that a write was refused *here*, in
   * this process, with this code — and it is deliberately the whole of what is
   * kept. `txId`, `code` and `projectId` correlate with the receipts; a refusal
   * that names the note it refused still does not put the note in the window.
   *
   * @param {object} project - the bound project.
   * @param {Function} run - the write to perform, returning a receipt or an envelope with one.
   * @returns {Promise<object>} whatever `run` returned.
   */
  async function transacted(project, run) {
    try {
      const value = await run()
      const receipt = value?.receipt ?? value
      recordDiagnostic(diagnostics, 'transaction', {
        outcome: 'committed',
        txId: typeof receipt?.txId === 'string' ? receipt.txId : undefined,
        projectId: project.projectId,
      })
      return value
    } catch (error) {
      recordDiagnostic(diagnostics, 'transaction', {
        outcome: 'refused',
        code: typeof error?.code === 'string' ? error.code : undefined,
        projectId: project.projectId,
      })
      throw error
    }
  }

  /**
   * Re-scan every open index after a committed write (spec §7: the index follows
   * a successful file write). The write is already durable, so a failed refresh
   * is not a failed write — the index reports itself `stale` on the next status.
   *
   * @returns {Promise<void>} resolves once every open index has been asked.
   */
  async function refreshOpenIndexes() {
    for (const pending of [...indexByProject.values()]) {
      let index
      try {
        index = await pending
      } catch {
        continue
      }
      try {
        await index.refresh()
      } catch {
        /* the next search retries through the ready barrier */
      }
    }
  }

  /**
   * The project a call needs, or an explicit refusal.
   *
   * Writes (`bind: true`) bind a pointerless Git repository first, exactly as
   * spec §5.2.3 / §5.3 promise: generate the slug, create the pointer
   * exclusively, bootstrap the skeleton, register the project. Reads never take
   * that step — a pointer must not appear in a repository the user only looked
   * at — so `mem_search`, `mem_read` and `mem_admin`'s maintenance actions keep
   * reporting an unbound resolution.
   *
   * @param {object} exec - the tool execution context.
   * @param {string} tool - the tool name, for the diagnostic.
   * @param {object} [options] - `bind: true` when the caller may create the binding.
   * @returns {Promise<object>} the binding.
   * @throws {MemoryError} with code `vault-cloud-managed` (R14) or `not-bound`.
   */
  async function requireProject(exec, tool, { bind = false } = {}) {
    // R14 first: "this vault is cloud-managed" is a more precise refusal than
    // "this repository is not bound", and it is the reason a write is refused.
    await vaultRoot()
    let project = await resolveProject(exec)
    // The reason travels with the miss, so a read reports the refusal that
    // actually happened instead of claiming the pointer is absent.
    let refusal = project === null ? refusalFor(exec) : null
    if (project === null && bind) {
      const attempt = await autoBindProject(exec)
      project = attempt.binding
      refusal = attempt.refusal
    }
    if (project === null) {
      const detail =
        refusal === null
          ? 'this working directory is not bound to a project'
          : `this working directory cannot be bound (${refusal.reason}): ${refusal.message}`
      throw new MemoryError('not-bound', `${tool} needs a bound project: ${detail}`)
    }
    return project
  }

  /** One UI cue. Presentation can never turn a successful call into a failure. */
  function cue(sessionId, paths, kind) {
    if (typeof sessionId !== 'string' || sessionId === '' || paths.length === 0) return
    try {
      onAccess?.(sessionId, paths, kind)
    } catch {
      // Graph presentation cannot turn a successful vault call into an error.
    }
  }

  /** The paths a write published, or the one path it certainly wrote. */
  function publishedPaths(receipt, fallback) {
    const published = Array.isArray(receipt?.paths)
      ? receipt.paths.filter((path) => typeof path === 'string' && path !== '')
      : []
    if (published.length > 0) return published
    return fallback === null ? [] : [fallback]
  }

  return {
    async search(args, signal, exec) {
      // The one retrieval measurement a service can take without reading content:
      // did the call run, how many results, how long. The prompt path and the tool
      // path both call this function, which is the point — the event describes the
      // shared seam, not one caller. `projectHits` stays outside the timing so the
      // number is the search, not the response shaping.
      const started = Date.now()
      try {
        const project = await resolveProject(exec)
        const index = await indexFor(project)
        const hybrid = await hybridFor(project, index)
        // Since 2.0.0 the engine defaults to `hybrid` while the provider defaults
        // to disabled. An unconfigured row must keep reading exactly what it read
        // before v0.4, so that pair resolves to the plain lexical call — not to
        // `searchHybrid` with a missing runtime, which would still pay the wider
        // HYBRID_LEXICAL_LIMIT candidate window and decorate the array. The state
        // is not silent: `searchFacts` below still reports the configured engine
        // and `provider-disabled` on the search diagnostic.
        const engine =
          config.retrievalEngine === 'hybrid' && config.retrievalProvider?.enabled !== true
            ? 'lexical'
            : config.retrievalEngine
        const hits = await searchNotes(index, {
          query: args.query,
          scope: args.scope ?? 'project',
          type: args.type === undefined || args.type === null ? null : normalizeType(args.type),
          projectId: args.projectId ?? null,
          includeHistory: args.includeHistory === true,
          limit: args.limit ?? DEFAULT_SEARCH_LIMIT,
          // The v0.4 sparse baseline is a local rerank; the default stays lexical so
          // an existing configuration returns the same order it did before.
          engine,
          hybrid,
          // The prompt path passes the previous turn so a short or deictic query
          // has something to embed; the tool path has no such context.
          hybridContext: typeof args.context === 'string' ? args.context : null,
          // The prompt path may also pass the untruncated prompt: the lexical
          // query is bounded to keep FTS cheap, but the dense channel embeds the
          // whole prompt when one is supplied.
          denseQuery:
            typeof args.denseQuery === 'string' && args.denseQuery.trim() !== ''
              ? args.denseQuery
              : null,
          signal,
        })
        const searchFacts =
          hits.retrievalEngine === 'hybrid'
            ? {
                engine: 'hybrid',
                denseCandidates: hits.denseCandidates,
                embedMs: hits.embedMs,
                fallback: hits.hybridFallback ?? 'none',
                // The boundary this search's embedding call was allowed to use.
                egress: config.retrievalProvider.egress,
              }
            : config.retrievalEngine === 'hybrid'
              ? // Configured for the dense channel, but no provider was supplied:
                // the lexical path ran unchanged and the event says why.
                { engine: 'hybrid', fallback: 'provider-disabled' }
              : { engine: config.retrievalEngine }
        recordDiagnostic(diagnostics, 'search', {
          outcome: 'ok',
          hits: hits.length,
          ms: Math.max(0, Date.now() - started),
          ...searchFacts,
        })
        cue(
          sessionIdOf(exec),
          hits.map((hit) => hit.path),
          'search',
        )
        return projectHits(hits)
      } catch (error) {
        // The event is a record, never a wrapper: a failed search still throws the
        // same error to the caller, and a failing diagnostic can never turn one
        // failure into another (recordDiagnostic swallows its own errors).
        recordDiagnostic(diagnostics, 'search', { outcome: 'failed' })
        throw error
      }
    },

    async read(args, signal, exec) {
      const root = await vaultRoot()
      // After the await, before the vault read: cancellation must beat the I/O.
      assertNotAborted({ signal })
      const note = await readNote(root, args.path, args.section, { home })
      cue(sessionIdOf(exec), [note.path], 'read')
      return toNoteView(note)
    },

    async write(args, signal, exec) {
      const project = await requireProject(exec, 'mem_write', { bind: true })
      assertNotAborted({ signal })
      const request = { type: args.type, title: args.title, body: args.body }
      for (const key of WRITE_OPTIONS) {
        if (args[key] !== undefined) request[key] = args[key]
      }
      const session = sessionIdOf(exec)
      if (session !== null) request.session = session
      const written = await transacted(project, () =>
        writeMemory(project, request, { dataRoot, home }),
      )
      await refreshOpenIndexes()
      // The durable half of the automatic curation trigger, and the half the two
      // hosts share: Codex MCP has no worker to kick, so its write leaves the hint
      // for the next trusted hook, while DSH's turns it into a pass at once.
      // Deliberately *outside* the transaction (the enqueue takes the same vault
      // lock, which is not reentrant) and deliberately non-fatal: the receipt is
      // durable, so a hint that cannot be written is recorded and left for the next
      // full scan to repair. `autoCurate: false` disables the automatic half only —
      // the explicit `mem_admin(action="curation", operation="scan")` still scans.
      if (config.autoCurate !== false) {
        const hint = await queueCurationHint(project, written.path, {
          dataRoot,
          home,
          diagnostics,
        })
        // The pass is asked for only once the hint is durable (a pass that ran
        // first would find an empty queue and service nothing), and a trigger that
        // throws is recorded rather than thrown: the receipt exists.
        if (hint === true && typeof onCurationHint === 'function') {
          try {
            onCurationHint(project, [written.path])
          } catch (error) {
            recordDiagnostic(diagnostics, 'curation', {
              outcome: 'failed',
              code: typeof error?.code === 'string' ? error.code : undefined,
              projectId: project.projectId,
            })
          }
        }
      }
      cue(sessionIdOf(exec), publishedPaths(written.receipt, written.path), 'write')
      return { id: written.id, path: written.path, receipt: written.receipt }
    },

    async log(args, signal, exec) {
      const project = await requireProject(exec, 'mem_log', { bind: true })
      assertNotAborted({ signal })
      const hotSection =
        args.section === undefined ? undefined : HOT_SECTIONS_BY_SECTION.get(args.section)
      const session = args.session ?? sessionIdOf(exec)
      if (hotSection !== undefined) {
        const receipt = await transacted(project, () =>
          updateHot(
            project,
            {
              section: hotSection,
              text: args.text,
              ...(session === null || session === undefined ? {} : { session }),
              ...(args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }),
            },
            {
              dataRoot,
              home,
              capacityChars: config.hotCapacityChars,
              archiveRatio: config.hotArchiveRatio,
            },
          ),
        )
        await refreshOpenIndexes()
        cue(session, publishedPaths(receipt, null), 'write')
        return receipt
      }
      if (session === null || session === undefined) {
        throw new RangeError(
          'mem_log needs a session: this call carries no agent session, so pass session="<id>"',
        )
      }
      const receipt = await transacted(project, () =>
        appendLog(
          project,
          {
            text: args.text,
            session,
            ...(args.section === undefined ? {} : { section: args.section }),
            ...(args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }),
          },
          { dataRoot, home },
        ),
      )
      await refreshOpenIndexes()
      cue(session, publishedPaths(receipt, null), 'write')
      return receipt
    },

    async brief(args, signal, exec) {
      const project = await resolveProject(exec)
      // R14: a non-bound resolution is "no memory for this session", reported as a
      // status. `buildBrief` refuses anything that is not bound, so the service is
      // the one place that has to answer without one. When the resolution carried a
      // reason, that reason is the answer: a missing directory and a corrupt
      // pointer are not "no pointer yet", and saying so is how a user finds out.
      if (project === null) {
        const refusal = refusalFor(exec)
        return refusal === null
          ? { ...BRIEF_UNBOUND }
          : {
              status: 'unbound',
              reason: refusal.reason,
              message: `mem_brief needs a bound project: ${refusal.message}`,
              // Where the pointer would live, when the resolution knows: the Codex
              // hook composes the same notice from this answer (`lib/init-hint.js`),
              // and without it the message quotes the session directory instead of
              // the repository — a subdirectory session would name the wrong path.
              ...(typeof refusal.repoRoot === 'string' ? { repoRoot: refusal.repoRoot } : {}),
            }
      }
      const index = await indexFor(project)
      // Task 4: a complete stored view is an accelerator for the brief's
      // decisions/gotchas navigation. It is read here, at the service seam, so
      // `buildBrief` stays a pure composition step that never learns the data root;
      // an incomplete, absent or unreadable view is simply `null`, and the brief
      // then takes the source path it has always taken.
      const view = await readCurationView({ dataRoot, projectId: project.projectId })
      if (args.section !== undefined) {
        const page = await pageBrief(project, {
          section: args.section,
          offset: args.offset,
          limit: args.limit,
          // The hot continuation handle a cut brief printed. A value the source no
          // longer matches answers stale-continuation with a fresh one instead of
          // silently resuming at a position that has moved.
          ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
          index,
          config,
          home,
          curationView: view?.complete === true ? view : null,
          diagnostics,
        })
        assertNotAborted({ signal })
        return page
      }
      if (args.offset !== undefined || args.limit !== undefined) {
        throw new RangeError('offset and limit are only valid together with section')
      }
      const value = await buildBrief(project, {
        index,
        config,
        mode: 'full',
        signal,
        home,
        curationView: view?.complete === true ? view : null,
        // The ring, so a view that fails verification is reported (`curation`,
        // `brief-fallback`, `source-changed`) instead of silently falling back — the
        // spec's "reports why" for the brief-time half of the view.
        diagnostics,
        // Delivery receipts are enabled only by the caller that can observe host
        // insertion (the Codex SessionStart hook today); the tool surface never
        // passes this, so an interactive `mem_brief` stays a plain read.
        ...(args.delivery === undefined ? {} : { delivery: { dataRoot, ...args.delivery } }),
      })
      // After the await, before the value is returned: cancellation must beat the
      // answer, exactly as it does in `read`, `write` and `log`.
      assertNotAborted({ signal })
      return value
    },

    /**
     * The index handle the tools use for one call's project (Task 11 composes the
     * brief from the same object). Opening is memoised, so this can never create
     * a second handle for one project.
     *
     * @param {object} [exec] - the tool execution context that carries the cwd.
     * @returns {Promise<object>} the object `openIndex` returns.
     */
    async index(exec) {
      return indexFor(await resolveProject(exec))
    },

    /**
     * The index handle for an already-resolved binding (Task 16's queue worker).
     *
     * The worker resumes a job from its persisted project id and has no session
     * cwd to resolve, so it must not go through `resolveProject(exec)`: that would
     * bind whichever repository the process happens to sit in. Memoization is the
     * same `indexByProject` map, so the worker and the six tools share exactly one
     * handle per project.
     *
     * @param {object} binding - a `kind:'bound'` binding.
     * @returns {Promise<object>} the object `openIndex` returns.
     */
    async indexForBinding(binding) {
      return indexFor(binding ?? null)
    },

    async admin(args, signal, exec) {
      if (args.action === 'diagnostics') {
        // Before any binding or vault work, and without touching either: the
        // moment a developer needs this is usually the moment those refuse.
        return { action: 'diagnostics', result: diagnostics.snapshot() }
      }
      if (args.action === 'index') {
        const project = await resolveProject(exec)
        const index = await indexFor(project)
        const rebuilt = args.rebuild === true
        if (rebuilt) await index.refresh({ full: true })
        assertNotAborted({ signal })
        return { action: 'index', result: { ...toIndexStatusView(index.status()), rebuilt } }
      }
      if (args.action === 'projects') {
        const registry = await readRegistry(await vaultRoot())
        return { action: 'projects', result: { projects: registry.rows.map(toProjectRow) } }
      }
      if (args.action === 'bind')
        return bindAction(args, {
          config,
          dataRoot,
          home,
          cwd,
          exec,
          onBound: rememberBinding,
          diagnostics,
        })
      if (args.action === 'lint') {
        const project = await requireProject(exec, 'mem_admin(action="lint")')
        const index = await indexFor(project)
        // A maintenance report is worth a bounded wait: lint reports the real
        // readiness either way, but a scan that is still running would make
        // "not compared" the answer to every first call.
        if (typeof index.waitReady === 'function') {
          try {
            await index.waitReady(signal, DEFAULT_READY_TIMEOUT_MS)
          } catch {
            /* a cancelled or failed wait is reported by the lint itself */
          }
        }
        assertNotAborted({ signal })
        const report = await lintVault({
          binding: project,
          index,
          repoRoot: project.repoRoot ?? null,
          queueRoot,
          ignoreGlobs: config.ignoreGlobs ?? [],
          dataRoot,
          home,
          report: args.report === true,
          pruneHistory: args.prune === true,
          signal,
        })
        return { action: 'lint', result: toLintView(report) }
      }
      if (args.action === 'promote') {
        const project = await requireProject(exec, 'mem_admin(action="promote")')
        if (typeof args.path !== 'string' || args.path.trim() === '') {
          throw new RangeError(
            'mem_admin(action="promote") needs path: the vault-relative path of the note to promote',
          )
        }
        assertNotAborted({ signal })
        const promoted = await promoteNote(project, { path: args.path }, { dataRoot, home })
        await refreshOpenIndexes()
        return { action: 'promote', result: toPromoteView(promoted) }
      }
      if (args.action === 'curation') {
        // Read-only resolution, deliberately *not* `requireProject(..., {bind:true})`:
        // a status call must not mint a `.obsidian-mem` pointer, and neither must an
        // explicit scan — the user asked to curate a project, not to create one.
        const project = await requireProject(exec, 'mem_admin(action="curation")')
        assertNotAborted({ signal })
        const curationEnv = { dataRoot, home, config, diagnostics, curationBounds, kickQueueWorker }
        return curationAction(project, args, curationEnv)
      }
      if (args.action === 'hot') {
        // Read-only resolution, like `curation`: a status call must not mint a
        // pointer, and neither must a compact — the caller asked to repair a hot
        // file, not to create a project.
        const project = await requireProject(exec, 'mem_admin(action="hot")')
        const operation = args.operation ?? 'status'
        if (operation !== 'status' && operation !== 'compact') {
          throw new RangeError(
            `mem_admin(action="hot") does not accept operation=${JSON.stringify(operation)}; it accepts "status" or "compact"`,
          )
        }
        const budget = {
          capacityChars: config.hotCapacityChars,
          archiveRatio: config.hotArchiveRatio,
        }
        if (operation === 'status') {
          const report = await hotStatus(project, budget)
          assertNotAborted({ signal })
          return {
            action: 'hot',
            result: {
              operation,
              projectId: project.projectId,
              ...report,
              moved: 0,
              folded: 0,
              reclaimed: 0,
            },
          }
        }
        assertNotAborted({ signal })
        const session = sessionIdOf(exec)
        const { receipt, outcome } = await transacted(project, () =>
          compactHot(project, { ...budget, dataRoot, home, session }),
        )
        await refreshOpenIndexes()
        cue(session, publishedPaths(receipt, null), 'write')
        // The report is read *after* the commit, so `used`, `sections` and the two
        // eligibility totals describe the file the transaction left behind; the
        // three counts of what the pass itself did come from the planner, which is
        // the only thing that knows what it chose to move.
        const after = await hotStatus(project, budget)
        return {
          action: 'hot',
          result: {
            operation,
            projectId: project.projectId,
            ...after,
            moved: outcome.moved,
            folded: outcome.folded,
            reclaimed: outcome.reclaimed,
          },
        }
      }
      if (args.action === 'digest') {
        const project = await requireProject(exec, 'mem_admin(action="digest")')
        const days = args.days ?? 1
        if (!Number.isInteger(days) || days < 1 || days > 30) {
          throw new RangeError('mem_admin(action="digest") days must be an integer in 1..30')
        }
        const operation = args.operation ?? 'read'
        if (operation !== 'read' && operation !== 'refresh') {
          throw new RangeError('mem_admin(action="digest") accepts operation="read" or "refresh"')
        }
        const index = await indexFor(project)
        const resolveLink = await index.linkResolver()
        const { jobs } = await readPendingJobs(queueRoot)
        const queue = {
          queued: jobs.filter((job) => ['pending', 'distilling', 'applying'].includes(job.state))
            .length,
          failed: jobs.filter((job) => job.state === 'failed').length,
          deferred: jobs.filter((job) => job.state === 'deferred').length,
        }
        const hot = await hotStatus(project, {
          capacityChars: config.hotCapacityChars,
          archiveRatio: config.hotArchiveRatio,
        })
        const result = await collectDigest({
          days,
          // The injected clock (real by default) fixes the day-granular window and
          // snapshot date; the deadline below still reads the monotonic wall clock.
          clock,
          now: () => Date.now(),
          listSources: async ({ limit, signal }) => {
            const sources = await index.listSources({ limit, signal })
            return { sources, truncated: sources.length > 200 }
          },
          // `readNote`'s third argument is a section selector, not a signal; the
          // collector owns the deadline race, so the jailed source read passes
          // `undefined` there exactly as the appraise action does.
          readSource: (path) => readNote(project.vaultRoot, path, undefined, { home }),
          readHot: async () => hot,
          readQueue: async () => queue,
          appraise: (records, appraisalOptions) =>
            appraiseNotes(records, {
              ...appraisalOptions,
              resolves: (target, record) => resolveLink(record, target),
            }),
        })
        if (operation === 'refresh') {
          // The owned note's created/updated/title dates are the same day the
          // window above was computed from, so a pinned clock is one deterministic
          // day end to end instead of "the day the test happened to run".
          const publication = await writeDigestNote(project, result, {
            dataRoot,
            home,
            now: clock(),
          })
          return { action: 'digest', result: { ...result, publication } }
        }
        return { action: 'digest', result }
      }
      if (args.action === 'appraise') {
        const project = await requireProject(exec, 'mem_admin(action="appraise")')
        const index = await indexFor(project)
        // A bounded recent window, not the whole vault: the appraisal is a disclosure
        // about what changed, and a full scan belongs to `lint`. The source is the
        // same note reader every explicit read uses, so a broken link or a missing
        // provenance field is judged on the bytes the model would see.
        const rows = await index.recent({ limit: 50 })
        const resolveLink = await index.linkResolver()
        // The wall-clock bound covers the whole action, not just the pure phase:
        // a slow disk must not turn "bounded" into 50 unbounded reads. The read
        // loop stops at the deadline and the answer reports the cut honestly.
        const deadline = Date.now() + APPRAISE_READ_BUDGET_MS
        const records = []
        let windowTruncated = false
        for (const row of rows) {
          assertNotAborted({ signal })
          if (Date.now() > deadline) {
            windowTruncated = true
            break
          }
          try {
            const note = await readNote(project.vaultRoot, row.path, undefined, { home })
            records.push({
              path: note.path,
              title: note.title ?? row.title,
              type: note.type ?? row.type,
              status: note.status ?? row.status,
              data: note.frontmatter ?? null,
              body: note.body ?? '',
              updated: note.updated ?? null,
            })
          } catch {
            // A note that disappeared between the index read and the source read
            // is not a finding; the next scan removes it from the index.
          }
        }
        const result = appraiseNotes(records, {
          today: localDate(),
          maxNotes: 50,
          maxMs: 500,
          resolves: (target, record) => resolveLink(record, target),
        })
        if (windowTruncated) result.truncated = true
        return { action: 'appraise', result }
      }
      // `jobs` is the one action that needs no vault at all: the queue lives
      // under the data root, so a session whose repository is unbound can still
      // see and retry its failures.
      return {
        action: 'jobs',
        result: await jobsAction(args, { queueRoot, diagnostics, kickQueueWorker }),
      }
    },

    /**
     * One bounded curation pass for an already-resolved binding (Task 6's triggers).
     *
     * @param {object} binding - a `kind:'bound'` binding.
     * @param {object} [options] - the pass inputs (`dueOnly`, `force`, `changedPaths`, `maxNotes`, `maxMs`, `buildView`).
     * @returns {Promise<object|'unbound'>} the bounded curation result.
     */
    async curateForBinding(binding, options = {}) {
      // `buildView` is the test seam `curateForBinding` documents; a production
      // caller never passes it.
      const { buildView, ...pass } = options
      return curateForBinding(binding, pass, {
        dataRoot,
        home,
        config,
        diagnostics,
        buildView,
        kickQueueWorker,
      })
    },

    /**
     * The same pass for this service's own working directory (Codex's hook).
     *
     * Reuses the read-only resolution — and therefore the R14 cloud-managed
     * refusal — rather than reimplementing a binding check at the adapter, so both
     * hosts agree about which project a pass may touch.
     *
     * @param {object} [options] - the pass inputs.
     * @returns {Promise<object|'unbound'>} the bounded curation result, or `'unbound'`.
     */
    async curateCurrentProject(options = {}) {
      const project = await resolveProject()
      if (project === null) return 'unbound'
      const { buildView, ...pass } = options
      return curateForBinding(project, pass, {
        dataRoot,
        home,
        config,
        diagnostics,
        buildView,
        kickQueueWorker,
      })
    },

    /**
     * The bounded review queue of this service's project, for the panel's `health` card.
     *
     * `items` is the pending selection, newest first, each row carrying just the
     * identity and review surface the card renders — never a candidate body. `recent`
     * is the short decided history with its provenance, sorted by decision time so a
     * just-confirmed row is the first one the card shows. An unbound project answers
     * the empty card: a panel poll must not become the call that binds a repository.
     *
     * @param {object|null} binding - the session's already-resolved binding.
     * @returns {Promise<{total: number, pending: number, truncated: boolean, items: object[], recent: object[], auto: {enabled: boolean, routeConfigured: boolean}}>} the bounded queue.
     */
    async reviewQueue(binding) {
      const project = reviewProjectOf(binding)
      // The auto card reads the same route resolution the trigger and the pass use.
      // An unbound project still reports a configured pair (it does not depend on the
      // project), but a remembered route is per project, so there is none to show.
      const auto = await reviewAutoStatusOf({
        config,
        dataRoot,
        projectId: project?.projectId ?? null,
      })
      if (project === null) {
        return { total: 0, pending: 0, truncated: false, items: [], recent: [], auto }
      }
      const all = await listCurationProposals({ dataRoot, projectId: project.projectId })
      const pending = await listCurationProposals({
        dataRoot,
        projectId: project.projectId,
        state: 'pending',
      })
      const items = pending.proposals.map((row) => ({
        proposalId: row.proposalId,
        kind: row.kind,
        reason: row.reason,
        reviewOnly: row.reviewOnly,
        paths: row.paths,
        createdAt: row.createdAt,
      }))
      const decided = all.proposals.filter((row) => row.state !== 'pending')
      // Newest *decision* first. The listing is ordered by creation, which for a
      // just-confirmed row is much older than the decision it now carries.
      decided.sort((left, right) => {
        const leftAt = typeof left.decidedAt === 'string' ? left.decidedAt : left.createdAt
        const rightAt = typeof right.decidedAt === 'string' ? right.decidedAt : right.createdAt
        if (leftAt === rightAt) return left.proposalId < right.proposalId ? -1 : 1
        return leftAt > rightAt ? -1 : 1
      })
      return {
        total: all.total,
        pending: pending.total,
        // A queue holding records the store cannot decode is damaged, not healthy:
        // the existing `truncated` flag is the bounded shape's way to say "this card
        // is not the whole truth" (`reviewDetail` on one of them answers
        // `state-corrupt`). An empty-looking card over corrupt rows would hide the
        // damage from the panel entirely.
        truncated: all.truncated || pending.truncated || all.unreadable.length > 0,
        items,
        // The panel's honest note: `enabled` is the config switch, `routeConfigured`
        // is whether the pair an automatic pass needs is non-empty. Both are booleans
        // only — never the model id, which is a routing detail the card does not need.
        auto,
        recent: decided.slice(0, REVIEW_RECENT_LIMIT).map((row) => ({
          proposalId: row.proposalId,
          kind: row.kind,
          state: row.state,
          decidedBy: row.decidedBy ?? null,
          decidedAt: row.decidedAt ?? null,
          reason: row.reason,
        })),
      }
    },

    /**
     * One proposal's full review surface: evidence verification plus a bounded body.
     *
     * Every source is re-read here, so the panel shows which evidence is still current
     * before a human confirms; the write path re-verifies the same hashes under its own
     * lock, so this read is disclosure, never authority. The candidate body is clipped
     * to 16,000 characters and the supersede target's to 4,000, each with an explicit
     * `bodyTruncated` flag instead of a silent cut. Only the preview document (a
     * different, smaller bound) is assembled by the transport.
     *
     * @param {object|null} binding - the session's already-resolved binding.
     * @param {string} proposalId - the proposal's 64-hex identity.
     * @returns {Promise<object>} the detail shape the panel's preview renders.
     * @throws {Error} a coded refusal: `proposal-missing` (404), the store's own code for an unreadable record (503), or `RangeError` for a malformed id.
     */
    async reviewDetail(binding, proposalId) {
      const project = reviewProjectOf(binding)
      if (project === null) {
        throw reviewServiceError(
          'proposal-missing',
          'this working directory has no bound project, so it has no review queue',
          404,
        )
      }
      let proposal
      try {
        proposal = await readCurationProposal({
          dataRoot,
          projectId: project.projectId,
          proposalId,
        })
      } catch (error) {
        if (error instanceof CurationStateError) {
          // A record the store cannot decode keeps the store's own code, so the
          // panel can name the damage (`state-corrupt`, …) instead of a generic
          // failure. Nothing is written by this read.
          throw reviewServiceError(error.code, error.message, 503)
        }
        throw error
      }
      if (proposal === null) {
        throw reviewServiceError(
          'proposal-missing',
          `no proposal ${proposalId} exists for this project`,
          404,
        )
      }
      const evidence = await readProposalEvidence(project, proposal, {
        maxBodyChars: MAX_DETAIL_TARGET_BODY_CHARS,
      })
      let operation = null
      if (proposal.operation !== null) {
        const body = boundedReviewBody(proposal.operation.item?.body, MAX_DETAIL_BODY_CHARS)
        operation = {
          kind: proposal.operation.kind,
          title:
            typeof proposal.operation.item?.title === 'string' ? proposal.operation.item.title : '',
          body: body.text,
          bodyTruncated: body.truncated,
          supersedesId:
            typeof proposal.operation.supersedesId === 'string'
              ? proposal.operation.supersedesId
              : null,
          target: reviewTargetOf(proposal, evidence.notes),
        }
      }
      return {
        proposalId: proposal.proposalId,
        kind: proposal.kind,
        state: proposal.state,
        reason: proposal.reason,
        reviewOnly: proposal.operation === null,
        itemKey: proposal.itemKey,
        createdAt: proposal.createdAt,
        sources: evidence.sources,
        operation,
      }
    },

    /**
     * Decide one proposal through the one write path, and return its value unchanged.
     *
     * Deliberately no mapping: a refusal code (`review-only`, `proposal-not-current`,
     * `source-changed`, …) is what the panel renders, and hiding it behind a status
     * would make every refusal look identical. The `reviewer` is the panel's own
     * provenance (`{kind:'human'}` by default); no tool reaches this method.
     *
     * @param {object|null} binding - the session's already-resolved binding.
     * @param {string} proposalId - the proposal's 64-hex identity.
     * @param {'apply'|'reject'} decision - the review verb.
     * @param {{kind: 'human'|'auto', model?: string, note?: string}} [reviewer] - who decided.
     * @returns {Promise<object>} `{status:'applied', receipt}|{status:'rejected'}|{status:'refused', code, message}`.
     */
    async reviewDecision(binding, proposalId, decision, reviewer = { kind: 'human' }) {
      const project = reviewProjectOf(binding)
      if (project === null) {
        throw reviewServiceError(
          'proposal-missing',
          'this working directory has no bound project, so it has no review queue',
          404,
        )
      }
      return reviewCurationProposal({
        dataRoot,
        proposalId,
        decision,
        binding: project,
        now: clock(),
        home,
        reviewer,
      })
    },

    /**
     * Run one bounded automatic review pass for an already-resolved binding.
     *
     * The route is this service's `config.distill` pair; the `llm` service is read by
     * the caller at call time (P0: `ctx.get('llm')` is `undefined` during `apply`).
     * Never awaited by the host trigger, so this method returns the pass summary for a
     * caller that wants it (a test, or the panel's queue card refresh).
     *
     * @param {object} binding - a `kind:'bound'` binding.
     * @param {{llm?: object|null, now?: Date}} [options] - the host service and clock seam.
     * @returns {Promise<object>} the `autoReviewPendingProposals` summary.
     */
    async autoReviewQueue(binding, { llm = null, now } = {}) {
      return autoReviewPendingProposals({
        binding,
        dataRoot,
        home,
        config,
        llm,
        now: now ?? clock(),
        diagnostics,
      })
    },

    async close() {
      const pending = [...indexByProject.values()]
      indexByProject.clear()
      bindingByCwd.clear()
      vaultPromise = null
      await Promise.all(
        pending.map(async (entry) => {
          try {
            const index = await entry
            await index.close()
          } catch {
            /* a handle that never opened has nothing to release */
          }
        }),
      )
    },
  }
}

/**
 * One service-level review refusal, carrying the code and status the panel maps.
 *
 * `reviewDetail` is the one read that can refuse in three documented ways: an
 * unknown id (404), a record the store cannot decode (the store's own code, 503),
 * and an unbound project (404). A plain `Error` with `code`/`status` is the shape
 * `lib/panel-actions.js` already maps, so no second error class is introduced.
 *
 * @param {string} code - the wire code the panel switches on.
 * @param {string} message - human-readable reason naming the offending value.
 * @param {number} status - the HTTP status that carries it.
 * @returns {Error} the coded refusal.
 */
function reviewServiceError(code, message, status) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

/**
 * The bound project a panel-facing review method acts for, or `null` when unbound.
 *
 * The panel resolves the session's binding once and hands it in: these methods are
 * not reachable from a tool call, and resolving a project from the process cwd here
 * would make the answer depend on whichever directory a background poll happened to
 * run in. A missing binding is "this session has no project" (the empty card / the
 * 404), while a malformed one is a programming error and is refused by the store's
 * own binding check.
 *
 * @param {unknown} binding - the resolved binding the caller already holds.
 * @returns {object|null} the bound project, or `null`.
 * @throws {RangeError} when a supplied binding is not a `kind:'bound'` one.
 */
function reviewProjectOf(binding) {
  if (binding === null || binding === undefined) return null
  return requireCurationBinding(binding)
}

/**
 * Whether the automatic reviewer is switched on and has a route, for the panel card.
 *
 * Two booleans and nothing else: the card says "自动审阅未启用" or "还没有可用路由",
 * and neither note needs the model id on the wire. `enabled` reads the switch the
 * trigger reads (`!== false`, the repository's convention for a default-true flag),
 * and the route is the explicit `distill` pair or the route last observed for this
 * project — the same `resolveReviewRoute` the trigger and the pass call, so the panel
 * cannot say "route configured" while the gate that would run the reviewer disagrees.
 *
 * @param {{config?: object, dataRoot?: string, projectId?: string|null}} input - the resolution inputs.
 * @returns {Promise<{enabled: boolean, routeConfigured: boolean}>} the two flags.
 */
async function reviewAutoStatusOf({ config, dataRoot, projectId = null }) {
  const route = await resolveReviewRoute({ config, dataRoot, projectId })
  return {
    enabled: config?.autoReview !== false,
    routeConfigured: route !== null,
  }
}

/**
 * Clip one note body to the detail payload's character bound.
 *
 * @param {unknown} value - the body.
 * @param {number} maxChars - the longest body kept.
 * @returns {{text: string, truncated: boolean}} the body and whether it was cut.
 */
function boundedReviewBody(value, maxChars) {
  const text = typeof value === 'string' ? value : ''
  const points = [...text]
  if (points.length <= maxChars) return { text, truncated: false }
  return { text: points.slice(0, maxChars).join(''), truncated: true }
}

/**
 * The note a supersede would move, projected from the evidence a detail read took.
 *
 * Only a supersede has one: a `create-separate` candidate publishes beside its twin
 * and moves no existing status, so it carries no target.
 *
 * @param {object} proposal - the stored proposal.
 * @param {object[]} notes - the readable notes `readProposalEvidence` returned.
 * @returns {{path: string, title: string, status: string, body: string, bodyTruncated: boolean}|null} the target, or `null`.
 */
function reviewTargetOf(proposal, notes) {
  const operation = proposal?.operation
  if (operation === null || typeof operation !== 'object') return null
  if (operation.kind !== 'supersede') return null
  const listed = Array.isArray(notes) ? notes : []
  const wanted =
    typeof operation.supersedesId === 'string' && operation.supersedesId !== ''
      ? operation.supersedesId
      : null
  const note =
    wanted === null
      ? listed.length === 1
        ? listed[0]
        : null
      : (listed.find((entry) => entry.id === wanted) ?? null)
  if (note === null) return null
  return {
    path: note.path,
    title: note.title,
    status: note.status,
    body: note.body,
    bodyTruncated: note.bodyTruncated,
  }
}

/** How many queued changed-path hints one acknowledgement may drop at once. */
const MAX_ACK_PATHS = 512
/** How long a completed backfill counts as current before an automatic pass runs again. */
const CURATION_DUE_MS = 24 * 60 * 60 * 1000

/**
 * `mem_admin(action="curation")`: one bounded answer, and one optional pass.
 *
 * `operation` is validated here and not only by the schema: the service is reachable
 * from a caller other than the tool (Task 6 composes `curateForBinding` directly),
 * so an unknown operation is a refusal rather than a silent fall back to `status`.
 *
 * @param {object} project - the bound project.
 * @param {object} args - the forwarded `mem_admin` arguments (`operation` only; a bound never comes from here).
 * @param {object} env - `{dataRoot, home, config, diagnostics, curationBounds}`.
 * @returns {Promise<object>} the `mem_admin` value.
 * @throws {RangeError} when `operation` is not `status` or `scan`.
 */
async function curationAction(project, args, env) {
  const operation = args.operation ?? 'status'
  if (operation !== 'status' && operation !== 'scan') {
    throw new RangeError(
      `mem_admin(action="curation") does not accept operation=${JSON.stringify(operation)}; it accepts "status" or "scan"`,
    )
  }
  const result =
    operation === 'scan'
      ? // `curationBounds` reaches this function only through the factory, never
        // through `args`: the tool's own schema is unchanged.
        await curateForBinding(project, { force: true, ...(env.curationBounds ?? {}) }, env)
      : await curateForBinding(project, { readOnly: true }, env)
  // The reconciliation count is a service-level fact for the panel and the host
  // trigger; `mem_admin`'s curation output schema is closed and its shape
  // deliberately unchanged (spec R4), so the tool projection drops the additive field
  // instead of making the action fail its own output validation.
  const { reconciled: _reconciled, ...toolResult } = result
  return { action: 'curation', result: toolResult }
}

/**
 * Record that one committed write's note wants a curation pass.
 *
 * One of the two write paths a committed note can come from — this module's `write`
 * (the tool, and Codex's MCP server). The queue worker has its own copy in
 * `lib/capture.js`, because that module may not import this one, and both share the
 * rule this function exists to keep: a hint that cannot be written never retracts
 * the receipt the transaction already produced.
 *
 * @param {object} binding - the bound project the note was written into.
 * @param {string} path - the vault-relative path the transaction committed.
 * @param {{dataRoot: string, home: string, diagnostics: object}} env - the private root and the ring.
 * @returns {Promise<boolean>} whether a pass is worth asking for.
 */
async function queueCurationHint(binding, path, env) {
  if (typeof path !== 'string' || path === '') return false
  try {
    const hint = await enqueueChangedSource({
      binding,
      dataRoot: env.dataRoot,
      path,
      home: env.home,
    })
    // The cap's drop is the one outcome here that a later pass does not repair by
    // itself: a covered path is trusted by its record's presence, so a dropped hint
    // for an edited note leaves the view entry holding the pre-edit hash. Count only —
    // no path, no note text — and one event per enqueue that dropped something.
    if (hint.dropped > 0) {
      recordDiagnostic(env.diagnostics, 'curation', {
        outcome: 'changed-path-dropped',
        projectId: binding.projectId,
        hits: hint.dropped,
      })
    }
    return true
  } catch (error) {
    // Content-free, and never rethrown: the vault byte is written and the
    // receipt is durable, so the worst case is that this note waits for the next
    // due full scan instead of being inspected now.
    recordDiagnostic(env.diagnostics, 'curation', {
      outcome: 'failed',
      code: typeof error?.code === 'string' ? error.code : undefined,
      projectId: typeof binding.projectId === 'string' ? binding.projectId : undefined,
    })
    return false
  }
}

/**
 * The shared curation orchestration both adapters trigger (Tasks 5–6).
 *
 * The order is the whole contract, and each step is where it is for a reason:
 *
 *   * **The stored view decides the traversal, then the queue decides its input.**
 *     A complete view may be merged into, so a queued hint becomes a changed-path
 *     pass with exactly those paths; without one the pass is a full backfill, whose
 *     manifest contains the hinted paths anyway. The queue is reread here rather
 *     than trusted from a caller, so a trigger that queued nothing still resumes the
 *     backfill it interrupted. The build is what enforces the rest: a changed-path
 *     pass over anything but a complete view is refused rather than merged.
 *   * **`dueOnly` with a fresh marker and nothing queued does no scan.** The marker
 *     is the private cursor's `scannedAt`, so a session start that runs every turn
 *     still scans once a day. A queued hint bypasses the marker because it is
 *     information the marker was never asked about.
 *   * **The view is written before the hints are acknowledged, and a build that
 *     fell back acknowledges nothing.** `buildCurationView` returns `fallback`
 *     *without writing* for an incomplete backfill, an unusable entry or an oversize
 *     document, so the return value — not the attempt — is what the acknowledgement
 *     is gated on: a crash between the two leaves the paths queued for replay, and so
 *     does a view that never landed. The other order would drop them with nothing
 *     built from them.
 *   * **The acknowledgement drops only the queued paths this pass inspected, once a
 *     view carrying them is durable.** A pass cut short by either bound leaves the
 *     paths it never reached queued, and what it did inspect is durable — a scan
 *     record plus the view entry written from it — which is what makes dropping
 *     those hints safe.
 *
 * @param {object} binding - a `kind:'bound'` binding.
 * @param {object} [options] - `dueOnly` (skip a pass that is not due), `force` (ignore the due marker), `readOnly` (report without scanning), `changedPaths` (inspect exactly these), `maxNotes`, `maxMs`.
 * @param {object} env - `{dataRoot, home, config, diagnostics}`.
 * @returns {Promise<object>} the bounded curation result.
 * @throws {RangeError} when the binding, an option or a changed path is invalid.
 * @throws {import('./paths.js').PathSafetyError} when a changed path escapes the vault.
 * @throws {import('./curation-state.js').CurationStateError} when private state cannot be read or written.
 */
async function curateForBinding(binding, options = {}, env) {
  const { dataRoot, home, config, diagnostics } = env
  // The view build is injectable so a test can force the one outcome no fixture
  // reaches through the service's own inputs: a build that reports `fallback` while
  // the pass really inspected a queued path. That combination is what the
  // acknowledgement gate exists for. Production passes nothing here.
  const buildView = env.buildView ?? buildCurationView
  const project = requireCurationBinding(binding)
  const {
    dueOnly = false,
    force = false,
    readOnly = false,
    changedPaths = null,
    maxNotes = DEFAULT_MAX_NOTES,
    maxMs = DEFAULT_MAX_MS,
  } = options
  const started = Date.now()

  let cursor = null
  // The first state problem this call met, reported as the `code` of its one
  // diagnostic rather than as an event of its own: one call makes one decision, and
  // an extra "skipped" event beside a "listed" one would read as two.
  let problem = null
  try {
    cursor = await readCurationCursor(dataRoot, project.projectId)
  } catch (error) {
    if (!(error instanceof CurationStateError)) throw error
    // A cursor that cannot be trusted cannot answer "is a pass due", so it is
    // treated as absent: a scan then rebuilds it from the vault, and the alternative
    // is a project whose due check never fires again.
    problem = error.code
  }

  // A caller that names changed paths supplies them; otherwise the durable queue
  // is the input, because that is what a committed write left behind.
  let queued = []
  if (changedPaths === null || changedPaths === undefined) {
    try {
      queued = await readChangedSources({ binding: project, dataRoot })
    } catch (error) {
      if (!(error instanceof CurationStateError)) throw error
      // The untrustworthy set is dropped rather than allowed to decide the
      // traversal: the writer replaces a corrupt set on the next enqueue, and a
      // full pass is the one traversal that repairs coverage without it.
      problem = problem ?? error.code
      queued = []
    }
  }
  const local = changedPaths === null || changedPaths === undefined ? queued : changedPaths
  const due = force || local.length > 0 || isCurationDue(cursor)
  if (dueOnly && !due) {
    return curationResult(project, { status: 'skipped', cursor, problem, env })
  }
  if (readOnly) {
    return curationResult(project, { status: 'listed', cursor, problem, env })
  }

  // A changed-path traversal is only worth running when a complete view exists for
  // it to merge into. Without one there is nothing to merge into, and the pass
  // certifies nothing while the interrupted backfill still has to happen — so the
  // hints would stay queued and every trigger would service them instead of walking
  // the project. An incomplete or absent view therefore makes this a full pass,
  // which inspects the hinted paths too, because they are in its manifest.
  const previous = await readCurationView({ dataRoot, projectId: project.projectId })
  const changed = previous?.complete === true ? local : []
  const scan = await scanCuration(project, {
    dataRoot,
    maxNotes,
    maxMs,
    changedPaths: changed.length === 0 ? null : changed,
    ignoreGlobs: config.ignoreGlobs ?? [],
    home,
  })
  // The build writes the view, and its own result says whether it did: every
  // non-`written` status returns *without* writing, so a pass whose build fell back
  // left the stored view exactly as it was. The reachable ones are
  // `backfill-incomplete`, `entry-unusable`, `view-oversize` and `view-unwritable:*`
  // — the last covers both the margin between the builder's compact serialisation
  // (`MAX_VIEW_DOCUMENT_BYTES`, 768 KiB) and the store's pretty-printed bound
  // (`MAX_VIEW_BYTES`, 1 MiB), which the store raises as a `CurationStateError`, and
  // a raw `fs` failure at the view path (`EISDIR` for a directory where the document
  // belongs, for instance), which `writePrivateJson` rethrows unchanged. Both are
  // caught inside the build and answered as a fallback, so nothing here can throw out
  // of the build and skip the findings and the acknowledgement below. The
  // committed document is what the projection below reads back, because only it
  // carries every entry after a changed-path merge.
  const view = await buildView({ binding: project, dataRoot, scan })
  // `recordCurationFindings` is what turns a judgment-dependent finding into a
  // review-only proposal. A single unreadable source refuses that one finding; it
  // is reported and skipped, never silently accepted, and never allowed to fail a
  // pass whose view has already been written.
  for (const finding of scan.findings) {
    try {
      await recordCurationFindings({
        binding: project,
        dataRoot,
        findings: [finding],
        home,
      })
    } catch (error) {
      recordDiagnostic(diagnostics, 'curation', {
        outcome: 'failed',
        code: typeof error?.code === 'string' ? error.code : undefined,
        projectId: project.projectId,
      })
    }
  }
  // The deterministic half of the review queue (spec R9): after the pass's findings
  // are durable, retire the review-only rows it examined and no longer reproduces.
  // One call per pass. A refusal here is one diagnostic and never fails the pass —
  // the view and the findings are already committed, and a review-store problem is
  // not a curation failure.
  let reconciledRetired = 0
  try {
    const reconciliation = await reconcileCurationFindings({
      binding: project,
      dataRoot,
      home,
      scan,
    })
    reconciledRetired = reconciliation.retired.length
    if (typeof reconciliation.reason === 'string') {
      recordDiagnostic(diagnostics, 'curation', {
        outcome: 'failed',
        code: reconciliation.reason,
        projectId: project.projectId,
      })
    }
  } catch (error) {
    recordDiagnostic(diagnostics, 'curation', {
      outcome: 'failed',
      code: typeof error?.code === 'string' ? error.code : undefined,
      projectId: project.projectId,
    })
  }
  // Only now, and only when the build reports it landed. The scan's records are
  // durable either way, but the hints are the *only* handle on "this note was
  // changed since the last committed view": acknowledging them off a pass whose
  // build fell back would drop the batch from the view and from the queue at once,
  // so they stay queued and the next pass replays them. A crash before this point
  // leaves every path queued too, which is the order the plan requires.
  const serviced = new Set(scan.examinedPaths)
  const acknowledged = local.filter((path) => serviced.has(path)).sort()
  if (view.status === 'written' && acknowledged.length > 0) {
    await ackChangedSources({
      binding: project,
      dataRoot,
      // Sorted then cut, so dropping more than the bound allows always drops the
      // same ones; the rest replay on the next pass.
      paths: acknowledged.slice(0, MAX_ACK_PATHS),
      home,
    })
  }

  // A completed bounded scan supplies evidence to the same queue as completed turns.
  // Codex has no automatic distillation worker, so it does not enqueue dormant jobs.
  // `autoApply` is not a Config field; a guard on it was unreachable because
  // validateConfig refuses unknown keys, so the queue is enqueued whenever the
  // worker seam exists.
  if (typeof env.kickQueueWorker === 'function') {
    try {
      const job = await enqueueHabitCuration(project, scan.examinedPaths, {
        dataRoot,
        home,
        config,
        route: options.route,
      })
      if (job) env.kickQueueWorker()
    } catch {
      recordDiagnostic(diagnostics, 'curation', {
        outcome: 'failed',
        code: 'habit-enqueue',
        projectId: project.projectId,
      })
    }
  }

  // Both `entries` and `complete` are read back from the stored view, which is
  // what a brief consumes and the only set that carries every entry after a
  // changed-path merge. Reading the scan's own list instead would report the
  // batch rather than the project.
  return curationResult(project, {
    status: 'scanned',
    cursor: scan.cursor,
    examined: scan.examined,
    truncated: scan.truncatedReason,
    reconciled: reconciledRetired,
    counts: { findings: scan.counts.findings, unexamined: scan.counts.unexamined },
    // The state problem and the truncation reason are one `code` on one event; the
    // state problem outranks the truncation because it is the one this call had to
    // work around rather than the bound it chose. A build that fell back joins that
    // precedence: it is why nothing was published, so it wins over a state problem
    // the pass still finished through.
    problem: view.status === 'written' ? (problem ?? scan.truncatedReason) : view.reason,
    env,
    started,
  })
}

/**
 * Whether a completed backfill is old enough that an automatic pass should run.
 *
 * @param {object|null} cursor - the stored cursor.
 * @param {number} [dueMs] - the interval.
 * @returns {boolean} true when a pass is due (a missing or unusable marker is due).
 */
function isCurationDue(cursor, dueMs = CURATION_DUE_MS) {
  if (cursor === null) return true
  const scannedAt = Date.parse(cursor.scannedAt)
  if (!Number.isFinite(scannedAt)) return true
  return Date.now() - scannedAt >= dueMs
}

/**
 * Project one pass into the closed, bounded value `mem_admin(action="curation")`
 * returns and the automatic triggers consume.
 *
 * `entries` and `complete` always come from the committed view rather than from the
 * scan that just ran: the view is what a brief consumes, and after a changed-path
 * merge it is the only set that carries every entry. A pass that truncated says so
 * in `truncated`; the view then simply does not carry the entries that pass never
 * reached, and `complete: false` is what says the view is short.
 *
 * @param {object} project - the validated binding.
 * @param {object} input - `status`, the cursor, `examined`, `truncated`, `counts` and the state `problem` for a pass, `env`, and `started` for the duration.
 * @returns {Promise<object>} the curation result.
 */
async function curationResult(project, input) {
  const { env, status } = input
  const cursor = input.cursor ?? null
  const stored = await readCurationView({ dataRoot: env.dataRoot, projectId: project.projectId })
  const entries = stored?.entries ?? []
  const proposals = await curationProposals(env.dataRoot, project.projectId)
  recordDiagnostic(env.diagnostics, 'curation', {
    outcome: status,
    // One code per call, and the caller decides which. The state problem it worked
    // around outranks the pass's truncation — the alternative order is not the one
    // `curateForBinding` passes — and a build that fell back supplies its own reason
    // instead of either.
    code: typeof input.problem === 'string' ? input.problem : undefined,
    projectId: project.projectId,
    hits: input.examined ?? 0,
    ms: Math.max(0, Math.round(Date.now() - (input.started ?? Date.now()))),
  })
  return {
    status,
    operation: status === 'listed' ? 'status' : 'scan',
    projectId: project.projectId,
    complete: stored?.complete === true,
    cursor: cursor === null ? null : cursor.afterPath,
    scannedAt: cursor === null ? null : cursor.scannedAt,
    examined: input.examined ?? 0,
    // `entries` and `exactGroups` describe the project: they are the committed
    // view's own shape. The other two describe *this call's pass* — a scan's own
    // totals, and zero for a status read, which inspects nothing. A pass that
    // truncated reports its partial totals and says so in `truncated`, and a
    // changed-path pass reports the batch it inspected; neither is presented as a
    // project-wide count, which is why they are separate numbers rather than one.
    counts: {
      entries: entries.length,
      exactGroups: entries.filter((entry) => (entry.paths?.length ?? 0) > 1).length,
      findings: input.counts?.findings ?? 0,
      unexamined: input.counts?.unexamined ?? 0,
    },
    proposals,
    // How many review-only rows this pass retired as no-longer-reproducing (spec
    // R9). The service method answers it; the tool path strips it because
    // `ADMIN_OUTPUT`'s curation arm is closed and the tool surface is unchanged.
    reconciled: { retired: Number.isSafeInteger(input.reconciled) ? input.reconciled : 0 },
    truncated: typeof input.truncated === 'string' ? input.truncated : null,
    // The same flag the gates read as `!== false`, reported as the boolean it is:
    // `lib/config.js` validates it (`z.boolean().default(true)`), so the two
    // readings agree on every config the host accepts.
    autoEnabled: env.config.autoCurate === true,
  }
}

/**
 * The bounded proposal queue of one project: pending selection metadata, never candidate bodies.
 *
 * @param {string} dataRoot - the plugin data root.
 * @param {string} projectId - the owning project.
 * @returns {Promise<object>} bounded pending IDs/reasons plus `{total, pending, truncated, unreadable}`.
 */
async function curationProposals(dataRoot, projectId) {
  const all = await listCurationProposals({ dataRoot, projectId })
  const pending = await listCurationProposals({ dataRoot, projectId, state: 'pending' })
  return {
    total: all.total,
    pending: pending.total,
    items: pending.proposals.map(({ proposalId, kind, reason, reviewOnly }) => ({
      proposalId,
      kind,
      reason,
      reviewOnly,
    })),
    // The pending listing's own truncation, not the all-states one: `items` is the
    // pending selection and a proposal record is never deleted, so `all` grows for
    // the life of the project — latching this flag once 200 candidates have ever been
    // parked, even when every pending row was returned. `total` still carries the
    // all-states count for a reader who wants it.
    truncated: pending.truncated,
    unreadable: all.unreadable,
  }
}

// ---------------------------------------------------------------------------
// Projections
// ---------------------------------------------------------------------------

/** The session id provenance is recorded from, when the call carries one. */
function sessionIdOf(exec) {
  const id = exec?.agent?.session?.header?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** The working directory a call runs in, when the call carries one. */
function cwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : null
}

/**
 * Project the index's hits for the wire while keeping the search-level facts.
 *
 * `searchNotes` attaches `truncated`, `truncationReason`, `candidateWindow`,
 * `rowsExamined` and `candidatesScored` to its result array as non-enumerable
 * properties. Rebuilding that array for the wire used to drop every fact, so a
 * search cut short by a bound looked exactly like a complete answer. The facts
 * are copied onto the projected array under the same names — still
 * non-enumerable, so the hits remain a plain JSON list — and a fact the index
 * did not state stays absent rather than becoming a fabricated default.
 *
 * @param {object[]} hits - the decorated array `searchNotes` returned.
 * @returns {object[]} the hit views, carrying the facts the index stated.
 */
function projectHits(hits) {
  const views = hits.map(toHitView)
  for (const fact of SEARCH_FACTS) {
    if (hits[fact] !== undefined) {
      Object.defineProperty(views, fact, { value: hits[fact], enumerable: false })
    }
  }
  return views
}

/**
 * Project one index hit onto the promise spec §9 makes: path, id, project,
 * title, type, status, source, snippet and explainable ranking signals.
 *
 * @param {object} hit - a hit from `searchNotes`.
 * @returns {object} the `mem_search` hit view.
 */
function toHitView(hit) {
  const view = {
    path: String(hit.path),
    title: hit.title ?? '',
    type: hit.type ?? '',
    status: hit.status ?? '',
    source: hit.source ?? '',
    snippet: hit.snippet ?? '',
    scoreSignals: scoreSignalsOf(hit),
  }
  if (typeof hit.id === 'string') view.id = hit.id
  if (typeof hit.projectId === 'string') view.projectId = hit.projectId
  return view
}

/**
 * Turn the index's scoring signals into the ordered, human-readable list the
 * model can use to explain why a hit ranked where it did.
 *
 * @param {object} hit - a hit from `searchNotes`.
 * @returns {string[]} at least one signal.
 */
function scoreSignalsOf(hit) {
  const signals = hit.signals ?? {}
  const out = []
  if (typeof signals.matchedBy === 'string') out.push(`matched-by:${signals.matchedBy}`)
  if (signals.titleExact === true) out.push('title-exact')
  else if (signals.titleContains === true) out.push('title-contains')
  if (signals.phraseContains === true) out.push('phrase-contains')
  if (signals.substringMatch === true) out.push('substring-match')
  if (typeof signals.tokenHits === 'number') out.push(`token-hits:${signals.tokenHits}`)
  if (typeof signals.bm25 === 'number') out.push(`bm25:${signals.bm25}`)
  if (typeof signals.relevance === 'number') out.push(`relevance:${signals.relevance}`)
  if (typeof signals.typeWeight === 'number') out.push(`type-weight:${signals.typeWeight}`)
  if (typeof signals.freshness === 'number') out.push(`freshness:${signals.freshness}`)
  if (signals.history === true) out.push('history')
  if (signals.frontmatterBroken === true) out.push('frontmatter-broken')
  if (signals.repaired === true) out.push('cache-repaired')
  if (signals.verifiedSource === true) out.push('source-verified')
  if (typeof signals.semanticScore === 'number') out.push(`semantic-score:${signals.semanticScore}`)
  if (typeof signals.hybridRank === 'number') out.push(`hybrid-rank:${signals.hybridRank}`)
  if (typeof hit.score === 'number') out.push(`score:${hit.score}`)
  return out.length > 0 ? out : ['score:0']
}

/**
 * Project a `readNote` result onto the `Note` contract.
 *
 * `hash`, `size` and `body` are always present; the frontmatter map and the
 * parse error pass through unchanged (a note without a parseable block is still
 * readable — spec §7), and a field the note does not carry is omitted rather
 * than reported as a fake empty string.
 *
 * @param {object} note - the object `readNote` returns.
 * @returns {object} the `mem_read` view.
 */
function toNoteView(note) {
  const view = {
    path: note.path,
    hash: note.hash,
    size: note.size,
    body: note.body,
    frontmatter: visibleFrontmatter(note.frontmatter),
    tags: Array.isArray(note.tags) ? note.tags : [],
    parseError: note.parseError ?? null,
  }
  for (const key of ['id', 'type', 'title', 'status', 'projectId', 'updated']) {
    if (typeof note[key] === 'string') view[key] = note[key]
  }
  if (typeof note.section === 'string') view.section = note.section
  if (typeof note.sectionBody === 'string') view.sectionBody = note.sectionBody
  return view
}

/**
 * The frontmatter a tool result may carry: `retrieval` is a synthetic query
 * surface, not note content, so it never leaves the vault through `mem_read`.
 *
 * @param {unknown} frontmatter - the note's parsed frontmatter.
 * @returns {object|null} a shallow copy without `retrieval`, or the value as-is.
 */
function visibleFrontmatter(frontmatter) {
  if (frontmatter === null || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    return frontmatter ?? null
  }
  if (!Object.hasOwn(frontmatter, 'retrieval')) return frontmatter
  const visible = { ...frontmatter }
  delete visible.retrieval
  return visible
}

/**
 * Project `openIndex().status()` onto the reported index status.
 *
 * The absolute `dbPath`/`indexDir` of the plugin's own data root are left out,
 * for the same reason the bind view strips `cwd`/`repoRoot`: a tool result
 * carries no machine-local path. Design §7 documents where the index lives
 * (`<dataRoot>/index/index-<sha256(realpath(vault))>.db`), so nothing is lost.
 *
 * @param {object} status - the index status.
 * @returns {object} the `mem_admin(action="index")` result (minus `rebuilt`).
 */
function toIndexStatusView(status) {
  return {
    backend: status.backend ?? null,
    requestedBackend: status.requestedBackend,
    degraded: status.degraded === true,
    reason: status.reason ?? null,
    ready: status.ready === true,
    scanning: status.scanning === true,
    stale: status.stale === true,
    notes: status.notes ?? 0,
    schemaVersion: status.schemaVersion ?? null,
    lastScan: status.lastScan ?? null,
    lastError: status.lastError ?? null,
    boundProjectId: status.boundProjectId ?? null,
    fts: status.fts === true,
  }
}

/**
 * Project one registry row onto the reported project row.
 *
 * @param {object} row - a row from `readRegistry`.
 * @returns {object} the project row.
 */
function toProjectRow(row) {
  return {
    projectId: row.projectId,
    dir: row.dir,
    displayName: row.displayName,
    remote: row.remote ?? '',
  }
}

/**
 * Project one `resolveBinding` result onto a reportable shape.
 *
 * Machine-local absolute paths (`cwd`, `repoRoot`, `projectDir`) stay out: the
 * report carries the vault-relative directory, which is the thing a caller can
 * act on, and never an invented `obsidian://` URI.
 *
 * @param {object} resolution - the result of `resolveBinding`.
 * @returns {object} the resolution view.
 */
function toResolutionView(resolution) {
  const view = { kind: resolution.kind }
  for (const key of ['reason', 'message', 'hint']) {
    if (typeof resolution[key] === 'string') view[key] = resolution[key]
  }
  if (resolution.kind === 'bound') {
    view.projectId = resolution.projectId
    view.slug = resolution.slug
    view.displayName = resolution.displayName
    view.relativeDir = resolution.relativeDir
    view.registered = resolution.registered
    view.pointerCreated = resolution.pointerCreated
    view.pointerInherited = resolution.pointerInherited
    view.vaultExists = resolution.vaultExists
    if (resolution.pointerReplaced === true) view.pointerReplaced = true
    if (typeof resolution.previousProjectId === 'string')
      view.previousProjectId = resolution.previousProjectId
    if (typeof resolution.remote === 'string') view.remote = resolution.remote
    if (typeof resolution.retained === 'boolean') view.retained = resolution.retained
  }
  return view
}

/**
 * Project one lint report onto the reported shape.
 *
 * The report carries a few facts a model does not need to read on every call
 * (`repository.scanned`, the per-snapshot oversized list, the retention policy
 * object); they are dropped or folded here so the schema stays closed and the
 * payload stays bounded, while every finding keeps its path and its reason.
 *
 * @param {object} report - the object `lintVault` returned.
 * @returns {object} the `mem_admin(action="lint")` result.
 */
function toLintView(report) {
  return {
    projectId: report.projectId,
    relativeDir: report.relativeDir,
    generatedAt: report.generatedAt,
    readOnly: report.readOnly === true,
    total: report.total,
    counts: { ...report.counts },
    findings: report.findings.map((finding) => ({
      kind: finding.kind,
      severity: finding.severity,
      path: finding.path ?? null,
      message: finding.message,
    })),
    index: {
      backend: report.index.backend ?? null,
      ready: report.index.ready === true,
      notes: report.index.notes ?? null,
      rows: report.index.rows ?? null,
      files: report.index.files,
      compared: report.index.compared === true,
      reason: report.index.reason ?? null,
    },
    history: {
      policy: { ...report.history.policy },
      directories: report.history.directories,
      bytes: report.history.bytes,
      prunable: report.history.prunable,
      pruned: [...report.history.pruned],
      needsRepair: [...report.history.needsRepair],
      oversized: report.history.oversized === true,
    },
    pending: {
      jobs: report.pending.jobs,
      failed: report.pending.failed,
      invalid: report.pending.invalid,
      known: report.pending.known === true,
    },
    repository: {
      scanned: report.repository.scanned,
      candidates: report.repository.candidates,
      truncated: report.repository.truncated === true,
      known: report.repository.known === true,
    },
    report: {
      status: report.report.status,
      path: report.report.path ?? null,
      message: report.report.message ?? null,
    },
    safetyExclusions: [...report.safetyExclusions],
    ignoreGlobs: [...report.ignoreGlobs],
    truncated: { vault: report.truncated.vault === true, repo: report.truncated.repo === true },
  }
}

/** Project a promotion onto the reported shape. */
function toPromoteView(promoted) {
  return {
    source: promoted.source,
    moved: false,
    id: promoted.id,
    path: promoted.path,
    receipt: promoted.receipt,
  }
}

/** One queued job as the `jobs` result reports it (no `safeInput`, no model text). */
function toJobView(job) {
  return {
    jobId: job.jobId,
    state: job.state,
    sessionId: job.sessionId,
    projectId: job.projectId,
    fromSeq: job.fromSeq,
    toSeq: job.toSeq,
    attempts: Number.isSafeInteger(job.attempts) ? job.attempts : 0,
    createdAt: typeof job.createdAt === 'string' ? job.createdAt : null,
    failedAt: typeof job.failedAt === 'string' ? job.failedAt : null,
    lastError: normalizeJobError(job.lastError),
    outputState: typeof job.output?.state === 'string' ? job.output.state : null,
  }
}

/**
 * `mem_admin(action="bind")`: show, or an explicit identity action.
 *
 * `show` never writes. `local` and `fork` change (or establish) this
 * repository's identity and then bootstrap the identity they produced, so the
 * very first bind creates the vault skeleton. `retain` confirms the current
 * binding and records the origin hint. A refusal — no pointer to fork, a taken
 * directory, an unreadable registry — is reported as `status: 'refused'` with the
 * resolution's own reason, never as a silent success.
 *
 * A bootstrap that refuses before it created project content hands the identity
 * back and does not publish the memo, exactly as the implicit first write does;
 * a bootstrap that writes and then fails keeps the identity, because the
 * skeleton it names really exists.
 *
 * @param {object} args - the forwarded `mem_admin` arguments.
 * @param {object} seams - `{config, dataRoot, home, cwd, exec, onBound}`.
 * @returns {Promise<object>} the `mem_admin` value.
 */
async function bindAction(args, { config, dataRoot, home, cwd, exec, onBound, diagnostics }) {
  const mode = args.mode ?? 'show'
  const key = cwdOf(exec) ?? cwd
  const resolution = await resolveBinding({
    cwd: key,
    vaultRoot: config.vaultPath,
    mode,
    dataRoot,
    home,
  })
  const view = toResolutionView(resolution)
  if (mode === 'show') {
    return { action: 'bind', result: { mode, status: 'shown', resolution: view } }
  }
  if (resolution.kind !== 'bound') {
    // A refusal is the answer a developer most often needs to explain after the
    // fact, and until now it existed only as a return value nobody kept.
    // The ring validates `code` itself and drops anything that is not a short
    // token, so a free-text reason cannot smuggle prose into the window.
    recordDiagnostic(diagnostics, 'bind', { outcome: 'refused', code: resolution.reason })
    return {
      action: 'bind',
      result: { mode, status: 'refused', resolution: view, message: resolution.message },
    }
  }
  if (mode === 'retain') {
    // `retain` confirms and records; it has no bootstrap to refuse, so the memo
    // is published straight away.
    if (typeof onBound === 'function') onBound(key, resolution)
    return {
      action: 'bind',
      result: {
        mode,
        status: 'retained',
        resolution: view,
        remote: resolution.remote,
        retained: resolution.retained === true,
      },
    }
  }
  let boot
  try {
    boot = await bootstrapVault(resolution, {
      initGitOnCreate: config.initGitOnCreate === true,
      home,
      dataRoot,
    })
  } catch (error) {
    // The same policy as the implicit first write: a refusal before the
    // bootstrap created any project content hands the identity back, so the next
    // call retries the bind cleanly instead of finding a pointer the vault never
    // accepted and skipping the preflight that just refused it. A failure after
    // the first write keeps the identity, exactly as `autoBindProject` does.
    if (error?.vaultWritten !== true) await releaseCreatedPointer(resolution)
    throw error
  }
  // Publish the identity this call established (or confirmed) for this working
  // directory, and only once the bootstrap succeeded: `resolveProject` memoizes
  // a miss, and without this the six tools would keep replaying it until the
  // plugin is reloaded — but publishing before the bootstrap would leave the
  // memo pointing at an identity a refusal had just handed back.
  if (typeof onBound === 'function') onBound(key, resolution)
  return {
    action: 'bind',
    result: {
      mode,
      status: mode === 'fork' ? 'forked' : 'bound',
      resolution: view,
      ...(typeof resolution.previousProjectId === 'string'
        ? { previousProjectId: resolution.previousProjectId }
        : {}),
      bootstrapped: true,
      registryUpdated: boot.registryUpdated === true,
      createdPaths: boot.createdPaths,
    },
  }
}

/**
 * `mem_admin(action="jobs")`: list the queue, inspect one job, or retry it.
 *
 * Retrying is never implicit: without `retry: true` the queue is only read.
 *
 * @param {object} args - the forwarded `mem_admin` arguments.
 * @param {object} seams - the queue root, the decisions ring, and `kickQueueWorker`:
 *   the wake-up a successful retry asks for (absent in a harness with no worker).
 * @returns {Promise<object>} the `jobs` result.
 */
async function jobsAction(args, { queueRoot, diagnostics, kickQueueWorker = null }) {
  const retry = args.retry === true
  const jobId = typeof args.jobId === 'string' && args.jobId !== '' ? args.jobId : null
  // A caller that names the project it is displaying (the panel's retry preview)
  // must not revive another project's queue entry. Ownership is checked here, before
  // retryJob, because only the service can see the queue; a refusal leaves the job
  // untouched and names the reason the caller can show.
  const projectId =
    typeof args.projectId === 'string' && args.projectId !== '' ? args.projectId : null
  if (retry && jobId === null) {
    throw new RangeError(
      'mem_admin(action="jobs", retry=true) needs jobId: name the failed job to retry',
    )
  }
  const read = async () => {
    const { jobs } = await readPendingJobs(queueRoot)
    return jobs
  }
  if (retry) {
    if (projectId !== null) {
      const jobs = await read()
      const owned = jobs.find((entry) => entry.jobId === jobId)
      if (owned !== undefined && owned.projectId !== projectId) {
        recordDiagnostic(diagnostics, 'job', { outcome: 'retry-refused', jobId })
        return {
          status: 'refused',
          jobs: jobs.map(toJobView),
          failed: countFailed(jobs),
          message: `the pending job ${jobId} does not belong to project ${projectId}`,
        }
      }
    }
    let revived
    try {
      revived = await retryJob(jobId, { queueRoot })
    } catch (error) {
      if (typeof error?.code === 'string') {
        recordDiagnostic(diagnostics, 'job', {
          outcome: 'retry-refused',
          jobId,
          code: error.code,
        })
        const jobs = await read()
        return {
          status: 'refused',
          jobs: jobs.map(toJobView),
          failed: countFailed(jobs),
          message: `${error.code}: ${error.message}`,
        }
      }
      throw error
    }
    if (revived === null) {
      recordDiagnostic(diagnostics, 'job', { outcome: 'retry-missing', jobId })
      const jobs = await read()
      return {
        status: 'refused',
        jobs: jobs.map(toJobView),
        failed: countFailed(jobs),
        message: `no pending job named ${jobId} exists in the queue`,
      }
    }
    recordDiagnostic(diagnostics, 'job', {
      outcome: 'retried',
      jobId,
      projectId: revived.projectId,
    })
    // A revived job is due immediately, but nothing else would wake the worker: a
    // pass arms its next timer only while work is waiting, so an explicit retry is
    // the one caller that has to ask for one. Fire-and-forget by design — the tool
    // result must not wait for a model call.
    kickQueueWorker?.()
    const jobs = await read()
    return {
      status: 'retried',
      jobs: jobs.map(toJobView),
      failed: countFailed(jobs),
      message: null,
    }
  }
  const jobs = await read()
  const selected = jobId === null ? jobs : jobs.filter((job) => job.jobId === jobId)
  const message =
    jobId !== null && selected.length === 0
      ? `no pending job named ${jobId} exists in the queue`
      : null
  return { status: 'listed', jobs: selected.map(toJobView), failed: countFailed(jobs), message }
}

/** How many queued jobs are in the terminal `failed` state. */
function countFailed(jobs) {
  return jobs.filter((job) => job.state === 'failed').length
}
