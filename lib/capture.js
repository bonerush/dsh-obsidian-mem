// Capture of completed root turns (Task 14).
//
// The design's §10.1 pipeline starts here: a `turn/end(completed)` on a root
// session is projected through a **whitelist** into a bounded, auditable job and
// fsynced into the 0600 pending queue. Two facts from `docs/p0-compatibility.md`
// shape the whole module:
//
//   * **`session/flush` is a per-request checkpoint, not a turn-end signal.** It
//     fires before and inside a turn, so "a flush arrived" never means "the turn
//     ended". The only way to find an unprocessed completed turn is to scan the
//     committed log for a `turn/end` — which is exactly what `flush()` does,
//     because P0 also proved the flush barrier *can* see committed turn ends in
//     a live process.
//   * **The durable forms are structured.** `turn/end.data.reason` is
//     `{kind:'completed'|'aborted'|'error'|…}` (the P0 probe normalised it to a
//     string), `request/context` carries the route, and `assistant/message`
//     content is a part array. Every reader here accepts the structured shape
//     and the probe's normalised string, and refuses anything else.
//
// What may enter `safeInput`, precisely:
//
//   * a `user/message` whose `source.kind === 'user'` — a real user turn. The
//     plugin-injected context messages the host also commits as `user/message`
//     (`source.kind` `plugin:<name>`, `skill-catalog`, `tool`, …) never enter;
//   * the **last** `assistant/message` in the turn whose content contains no
//     `tool-call` part. A pre-tool draft is in the same message as its tool
//     call, so "last tool-call-free text" is the post-tool final answer and the
//     draft is excluded by construction;
//   * a `tool/result`'s name and success flag only. The result body is raw tool
//     output and is never copied;
//   * nothing else. Reasoning/thinking parts, `assistant/attempt`, system
//     messages, request headers, plugin injections and child sessions are all
//     outside the projection.
//
// A deterministic credential scrub guards every surviving message: a hit skips
// that whole message and increments the job's `credentialSkips`, because a
// conversation can quote a secret that no configuration read would have
// revealed. The scrub is a known-pattern best effort, never a claim of
// completeness (§10.1).
//
// `createCapture` is the lifecycle seam the hooks use. Its `sessionEvent` is
// deliberately short — a synchronous eligibility check plus an in-memory claim,
// then a tracked background write — because `session/event` is a committed,
// fire-and-forget notification. `flush` may await real work because
// `session/flush` is an awaited barrier; `disposed` only nudges outstanding
// writes to disk and never reaches for a model.
//
// Two cross-restart invariants live here, and both are about not doing work
// twice:
//
//   * **A durable floor, not the pending files, decides what is finished.** A
//     completed job is deleted (spec §10.1), so after a restart the queue alone
//     cannot say whether a committed turn was already handed off — the back-fill
//     would re-enqueue every finished turn of the session. `enqueueTurn` records
//     each job's seq range in the queue root's `processed/` record (job first,
//     floor second), startup recovery reconciles the floor with every job still
//     on disk, and `flush` consults it. The floor is a *set of ranges*, not one
//     high-water mark, so a capture that failed transiently is never masked by a
//     later turn that advanced past it.
//   * **Read → decide → write is serialized per queue, and the flush back-fill
//     hands its turns over one at a time.** Two interleaved captures would each
//     read the pre-merge queue and both create a job, so the 90-second
//     coalescing rule would silently fail exactly when several turns complete
//     together.
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'

import { saveCurationProposal, snapshotProposalSources } from './curation-proposals.js'
import { classifyResult, failureKind, toolResultMessage } from './failure-streak.js'
import { enqueueChangedSource } from './curation-state.js'
import { recordDiagnostic } from './debug.js'
import { distillCandidates, distillSettings, runPendingJob } from './distill.js'
import { applyCandidate, MemoryError, readNoteById } from './memory.js'
import { applySemanticHabit, loadHabitContext } from './habit-store.js'
import { looksInjected, containsCredential } from './user-source.js'
import { curationSourcesCurrent, retainedCurationOutput } from './habit-curation.js'
export { containsCredential }
import { isCloudManagedVaultRoot, resolveVaultRoot } from './paths.js'
import { parseProjectRelativeDir, readRegistry } from './registry.js'
import { normalizeType } from './routing.js'
import { findTitleTwin } from './search.js'
import {
  PENDING_SCHEMA,
  PendingError,
  defaultQueueRoot,
  deleteJob,
  isProcessed,
  markJob,
  persistJobOutput,
  readPendingJobs,
  readProcessedRecords,
  recordProcessedRange,
  withQueueLock,
  writeJobAtomic,
  writeResultReceipt,
} from './pending.js'
import { isUuidV4 } from './pointer.js'

/** `distill.maxInputChars`' own default, mirrored for the capture path. */
export const DEFAULT_MAX_INPUT_CHARS = 24000
/** `captureIdleMs`' own default: the debounce/coalescing window. */
export const DEFAULT_CAPTURE_IDLE_MS = 90000

/** States in which a job has not yet been claimed by the distillation worker. */
const COALESCIBLE_STATES = new Set(['pending', 'deferred'])

/** Whether the turn ended successfully. Accepts the structured and probe forms. */
export function isCompletedTurnEnd(event) {
  if (event === null || typeof event !== 'object' || event.type !== 'turn/end') return false
  const reason = event.data?.reason
  if (reason === 'completed') return true
  return reason !== null && typeof reason === 'object' && reason.kind === 'completed'
}

/**
 * Whether this is a root session: no parent session and not a subagent.
 *
 * A session whose header cannot be read is refused rather than assumed to be a
 * root — capture must never happen on a turn this code cannot classify.
 */
export function isRootSession(session) {
  const header = session?.header
  if (header === null || typeof header !== 'object') return false
  if (typeof header.parentSession === 'string' && header.parentSession !== '') return false
  if (header.origin === 'subagent') return false
  return true
}

/**
 * Capture one completed turn into the durable queue.
 *
 * Returns `null` for anything that is not a completed, real-user root turn, whose
 * projection is empty after scrubbing, or whose seq range the durable floor (or
 * an existing open job) already covers. Returns the persisted job when it
 * created one or extended an open one; a repeated notification and the flush
 * back-fill for the same turn is therefore one job, not two.
 *
 * @param {object} options - the capture input.
 * @param {object} options.session - the live session (its committed log is the source).
 * @param {object} options.event - the `turn/end` event that closed the turn.
 * @param {object} options.binding - the resolved `kind:'bound'` binding.
 * @param {string} options.queueRoot - absolute queue directory.
 * @param {object} [options.config] - the plugin config (`distill.maxInputChars`, `captureIdleMs`).
 * @param {Function|number} [options.now] - clock, for tests.
 * @param {Function} [options.beforeRename] - crash-injection seam, forwarded to the queue.
 * @param {boolean} [options.coalesce] - whether the session snapshot can replay earlier turns.
 * @param {(reason: string) => void} [options.onSkip] - called with the reason when this
 *   returns `null`. Ten different conditions produce that one `null`, and "a turn ended
 *   and nothing was captured" is the question this seam exists to answer; the sink is
 *   advisory, so a broken one can never lose a capture.
 * @returns {Promise<object|null>} the PendingJob, or `null` when nothing was captured.
 */
export async function enqueueTurn({
  session,
  event,
  binding,
  queueRoot,
  config,
  now = Date.now,
  beforeRename,
  onSkip,
  coalesce = true,
} = {}) {
  // `autoCapture: false` produces NO job at all (spec §10.5 "可关与试跑"): the
  // switch is the user's, so it is read before a single byte is written rather
  // than after a job already exists. An absent field keeps the default-on path
  // every existing caller (and every test) relies on.
  if (config?.autoCapture === false) return skip(onSkip, 'auto-capture-off')
  if (!isCompletedTurnEnd(event)) return skip(onSkip, 'not-turn-end')
  if (!isRootSession(session)) return skip(onSkip, 'not-root-session')
  const sessionId = sessionIdOf(session)
  if (sessionId === null) return skip(onSkip, 'no-session-id')
  const projectId = boundProjectId(binding)
  if (projectId === null) return skip(onSkip, 'no-project-id')
  if (typeof queueRoot !== 'string' || !queueRoot.trim() || !isAbsolute(queueRoot)) {
    throw new RangeError('queueRoot must be an absolute, non-blank path')
  }
  const endSeq = Number.isSafeInteger(event.seq) ? event.seq : null
  if (endSeq === null) return skip(onSkip, 'no-end-seq')
  const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : null
  const maxChars = maxInputCharsOf(config)
  const idleMs = idleMsOf(config)
  const at = typeof now === 'function' ? Number(now()) : Number(now)
  const nowMs = Number.isFinite(at) ? at : Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const fromSeq = turnBoundary(session, endSeq, turn)

  // Read → decide → write is one critical section per queue. Two interleaved
  // captures would each read the pre-merge queue, miss the debounce merge, and
  // silently produce two jobs where the design requires one.
  return withQueueLock(queueRoot, async () => {
    const own = projectTurn(session, {
      fromSeq,
      toSeq: endSeq,
      sessionId,
      projectId,
      turn,
      maxChars,
    })
    if (own.userMessages === 0) return skip(onSkip, 'no-user-messages')
    if (own.segments.length === 0) return skip(onSkip, 'no-segments')

    const { jobs } = await readPendingJobs(queueRoot)
    const { records } = await readProcessedRecords(queueRoot)
    const processed = records.get(sessionId) ?? null
    // The durable floor: this turn's work was already enqueued once, even if the
    // job file has since been deleted on completion.
    if (isProcessed(processed, endSeq)) return skip(onSkip, 'already-processed')

    const open = jobs.filter((job) => job.sessionId === sessionId && job.projectId === projectId)
    const covering = open.find((job) => job.fromSeq <= fromSeq && job.toSeq >= endSeq)
    if (covering !== undefined) {
      // Converge the floor onto a job that predates it (for example one written
      // by an older build), so a later deletion cannot lose the range.
      await recordProcessedRange(queueRoot, {
        sessionId,
        fromSeq: covering.fromSeq,
        toSeq: covering.toSeq,
        jobId: covering.jobId,
        at: nowIso,
      })
      return covering
    }

    const route = routeOf(session)
    const coalescable = coalesce ? pickCoalescable(open, nowMs, idleMs) : undefined
    const base =
      coalescable === undefined
        ? {
            jobId: makeJobId({ projectId, sessionId, fromSeq, toSeq: endSeq }),
            fromSeq,
            toSeq: endSeq,
            createdAt: nowIso,
          }
        : {
            jobId: coalescable.jobId,
            fromSeq: Math.min(coalescable.fromSeq, fromSeq),
            toSeq: Math.max(coalescable.toSeq, endSeq),
            createdAt: coalescable.createdAt,
          }

    // A merged range is re-projected from the committed log rather than
    // concatenated from two stored strings, so the stored whitelist and the
    // stored text can never disagree about which seqs they cover.
    const projection =
      base.fromSeq === fromSeq && base.toSeq === endSeq
        ? own
        : projectTurn(session, { ...base, sessionId, projectId, turn, maxChars })

    const job = {
      schema: PENDING_SCHEMA,
      jobId: base.jobId,
      sessionId,
      projectId,
      fromSeq: base.fromSeq,
      toSeq: base.toSeq,
      state: route === null ? 'deferred' : 'pending',
      route: route ?? null,
      allowedEvents: projection.allowed,
      safeInput: projection.safeInput.text,
      credentialSkips: projection.credentialSkips,
      truncated: projection.safeInput.truncated,
      omitted: projection.safeInput.omitted,
      attempts: 0,
      output: null,
      createdAt: base.createdAt,
      updatedAt: nowIso,
    }
    if (route === null) job.deferredReason = 'no-route'

    // Job first, floor second: a crash between the two leaves work that the
    // queue still owns, never a floor that claims work nothing wrote.
    await writeJobAtomic(queueRoot, job, { beforeRename })
    await recordProcessedRange(queueRoot, {
      sessionId,
      fromSeq: job.fromSeq,
      toSeq: job.toSeq,
      jobId: job.jobId,
      at: nowIso,
    })
    return job
  })
}

/**
 * Queue recovery: read every committed job of a queue and reconcile the
 * processed floor with it.
 *
 * Runs at plugin startup, before any new capture. It never rejects: an
 * unreadable queue is reported and treated as empty, because a broken queue
 * must not strand the fiber that owns the six tools and the recall injection.
 *
 * Reconciliation is what closes the window between "the job file is durable"
 * and "the floor is durable": a job present at startup is recorded in the floor
 * **before** Task 16's worker can apply and delete it, so a restart can never
 * re-enqueue work whose job was already handed off.
 *
 * @param {{ queueRoot?: string, warn?: Function }} [options] - the queue and a log sink.
 * @returns {Promise<{jobs: object[], recovered: number, invalid: object[]}>} the recovered jobs.
 */
export async function recoverPending({ queueRoot, warn } = {}) {
  if (typeof queueRoot !== 'string' || !queueRoot.trim() || !isAbsolute(queueRoot)) {
    return { jobs: [], recovered: 0, invalid: [] }
  }
  let jobs
  const invalid = []
  try {
    const result = await readPendingJobs(queueRoot)
    jobs = result.jobs
    invalid.push(...result.invalid)
  } catch (error) {
    warnLine(
      warn,
      `obsidian-mem: pending recovery could not read ${queueRoot}: ${describeError(error)}`,
    )
    return {
      jobs: [],
      recovered: 0,
      invalid: [{ file: queueRoot, reason: error?.code ?? 'queue-unreadable' }],
    }
  }
  try {
    const processed = await readProcessedRecords(queueRoot)
    invalid.push(...processed.invalid)
    for (const job of jobs) {
      await recordProcessedRange(queueRoot, {
        sessionId: job.sessionId,
        fromSeq: job.fromSeq,
        toSeq: job.toSeq,
        jobId: job.jobId,
      })
    }
  } catch (error) {
    warnLine(warn, `obsidian-mem: pending floor reconciliation failed: ${describeError(error)}`)
  }
  if (invalid.length > 0) {
    warnLine(
      warn,
      `obsidian-mem: ${invalid.length} pending file(s) could not be read and were skipped: ${invalid
        .map((entry) => `${entry.file} (${entry.reason})`)
        .join(', ')}`,
    )
  }
  return { jobs, recovered: jobs.length, invalid }
}

/**
 * Return `null` from `enqueueTurn` after telling an advisory sink why.
 *
 * The sink is called through a catch because it is a diagnostic: a caller that
 * passes something broken must still get the pre-existing `null`, exactly as it
 * would have without the seam.
 *
 * @param {Function|undefined} onSkip - the caller's sink.
 * @param {string} reason - the lowercase reason token.
 * @returns {null} always `null`, so the call site reads as one statement.
 */
function skip(onSkip, reason) {
  try {
    if (typeof onSkip === 'function') onSkip(reason)
  } catch {
    /* a diagnostic never changes an outcome */
  }
  return null
}

/**
 * The lifecycle seam the hooks drive.
 *
 * @param {object} options - the capture wiring.
 * @param {string} options.queueRoot - absolute queue directory (never derived here).
 * @param {object} [options.config] - the plugin config.
 * @param {Function} [options.resolveBinding] - cwd → a `kind:'bound'` binding.
 * @param {Function} [options.warn] - one-line log sink for best-effort failures.
 * @param {Function|number} [options.now] - clock, for tests.
 * @param {Function} [options.onEnqueued] - called with each job this seam created
 *   or extended, so the host can hand it to the queue worker (Task 16).
 * @param {object} [options.diagnostics] - the decisions ring; `capture` events land here.
 * @returns {object} the capture surface.
 * @throws {RangeError} when the queue root is not absolute, so a wiring mistake
 *   fails at registration instead of writing next to the process cwd.
 */
export function createCapture({
  queueRoot,
  config,
  resolveBinding,
  warn,
  now,
  onEnqueued,
  diagnostics,
} = {}) {
  if (typeof queueRoot !== 'string' || !queueRoot.trim() || !isAbsolute(queueRoot)) {
    throw new RangeError('createCapture needs an absolute queueRoot')
  }
  /** Jobs known to this process, by id (disk-loaded and freshly captured). */
  const known = new Map()
  /** Turn-end seqs this process already claimed, per session. */
  const claimed = new Map()
  /** Outstanding capture writes, so `disposed`/`settle` can wait for the fsync. */
  const inflight = new Set()
  let recovery = null

  function recover() {
    if (recovery === null) {
      recovery = recoverPending({ queueRoot, warn })
        .then((result) => {
          for (const job of result.jobs) known.set(job.jobId, job)
          return result
        })
        .catch((error) => {
          warnLine(warn, `obsidian-mem: pending recovery failed: ${describeError(error)}`)
          return { jobs: [], recovered: 0, invalid: [] }
        })
    }
    return recovery
  }

  function track(promise) {
    const tracked = Promise.resolve(promise)
      .catch((error) => {
        warnLine(warn, `obsidian-mem: capturing a completed turn failed: ${describeError(error)}`)
        return null
      })
      .finally(() => inflight.delete(tracked))
    inflight.add(tracked)
    return tracked
  }

  async function captureTurn(session, event) {
    // Recovery is the start of the lifecycle: no new capture may run before the
    // queue this process is about to extend has been read.
    await recover()
    // A refusal (unbound repository, cloud-managed vault, …) is a stable answer;
    // anything that throws is transient and releases the claim so the next
    // flush retries rather than dropping the turn.
    const resolved = await resolveBound(resolveBinding, session)
    if (resolved === null) {
      recordDiagnostic(diagnostics, 'capture', { outcome: 'skipped-unbound' })
      return { status: 'skipped' }
    }
    const job = await enqueueTurn({
      session,
      event,
      binding: resolved,
      queueRoot,
      config,
      now,
      onSkip: (reason) =>
        recordDiagnostic(diagnostics, 'capture', {
          outcome: reason,
          projectId: boundProjectId(resolved) ?? undefined,
        }),
    })
    if (job === null) return { status: 'skipped' }
    known.set(job.jobId, job)
    recordDiagnostic(diagnostics, 'capture', {
      outcome: 'captured',
      jobId: job.jobId,
      projectId: job.projectId,
    })
    // Hand the new job to the queue worker. This is a notification, never a
    // control path: a throwing sink must not lose the durable capture.
    try {
      if (typeof onEnqueued === 'function') onEnqueued(job)
    } catch (error) {
      warnLine(
        warn,
        `obsidian-mem: could not hand the captured job to the queue worker: ${describeError(error)}`,
      )
    }
    return { status: 'captured', job }
  }

  /** Claim one turn-end seq and start its tracked capture write. */
  function claimCapture(claims, session, event) {
    const seq = event.seq
    claims.add(seq)
    return track(
      captureTurn(session, event).then(
        () => null,
        (error) => {
          claims.delete(seq)
          throw error
        },
      ),
    )
  }

  /**
   * The `session/event` listener body: short, synchronous, fire-and-forget.
   */
  function sessionEvent(session, event) {
    if (!isCompletedTurnEnd(event) || !isRootSession(session)) return
    const id = sessionIdOf(session)
    if (id === null) return
    const seq = event.seq
    if (!Number.isSafeInteger(seq)) return
    const claims = claimsOf(claimed, id)
    if (claims.has(seq)) return
    claimCapture(claims, session, event)
  }

  /**
   * The `session/flush` barrier body: find any committed completed turn this
   * process has not queued, and queue it.
   *
   * Never a turn-end signal by itself — the scan is the signal. Two floors keep
   * the scan from redoing finished work: the durable processed record (which
   * outlives a job deleted on completion) and the jobs still known to this
   * process.
   */
  async function flush(session) {
    if (!isRootSession(session)) return
    const id = sessionIdOf(session)
    if (id === null) return
    await recover()
    const claims = claimsOf(claimed, id)
    const { records } = await readProcessedRecords(queueRoot)
    const processed = records.get(id) ?? null

    // Collect synchronously (so a concurrent notification cannot claim the same
    // seq), then hand the captures over ONE AT A TIME: the debounce rule merges
    // ranges that are written in sequence, and concurrent captures would each
    // read the same pre-merge queue.
    const targets = []
    for (const event of eventsOf(session)) {
      if (!isCompletedTurnEnd(event)) continue
      const seq = event.seq
      if (!Number.isSafeInteger(seq) || claims.has(seq)) continue
      if (isCovered(known, processed, id, seq)) continue
      claims.add(seq)
      targets.push(event)
    }
    for (const event of targets) await claimCapture(claims, session, event)
  }

  /**
   * The `agent/disposed` body: nudge outstanding writes to disk, nothing else.
   *
   * There is no model call anywhere on this path (ruling: disposal must not
   * wait on one); the only thing awaited is the queue's own `fsync`.
   */
  async function disposed(target) {
    const session =
      target !== null && typeof target === 'object' && target.session !== undefined
        ? target.session
        : target
    const id = sessionIdOf(session)
    if (id !== null) claimed.delete(id)
    await settle()
  }

  /** Await every outstanding capture write, bounded by progress. */
  async function settle() {
    await recover()
    let guard = 0
    while (inflight.size > 0 && guard < 1000) {
      guard += 1
      await Promise.allSettled([...inflight])
    }
  }

  return {
    recover,
    sessionEvent,
    flush,
    disposed,
    settle,
    /** The jobs this process knows about (recovered + captured). */
    knownJobs: () => [...known.values()],
  }
}

// ---------------------------------------------------------------------------
// The queue worker (Task 16)
// ---------------------------------------------------------------------------

/**
 * The first retry delay; each later failure doubles it up to the ceiling.
 *
 * The backoff is what turns "the provider is down" into a bounded, quiet retry
 * instead of a loop: a job that keeps failing is retried at most every
 * `MAX_RETRY_BACKOFF_MS`, and after `distill.maxRetries` recorded failures it is
 * marked terminal and never retried automatically again.
 */
export const DEFAULT_RETRY_BACKOFF_MS = 30_000
/** The backoff ceiling for a persistently failing job. */
export const MAX_RETRY_BACKOFF_MS = 15 * 60_000
/** Longest a worker timer waits before re-checking, so a new capture is never missed. */
export const MAX_WORKER_WAIT_MS = 5 * 60_000
/**
 * Shortest worker delay. A deadline that is already past still gets one beat
 * instead of a zero-delay timer: a deferred job whose idle window is `0` must
 * never be able to turn the worker into a spin loop.
 */
export const MIN_WORKER_WAIT_MS = 100

/** Tail promise per queue root; two concurrent passes must not share a job. */
const queueRuns = new Map()

/** Run one queue pass after every earlier pass for the same root has settled. */
function withQueueRun(queueRoot, task) {
  const previous = queueRuns.get(queueRoot) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(
    () => {},
    () => {},
  )
  queueRuns.set(queueRoot, settled)
  settled.then(() => {
    if (queueRuns.get(queueRoot) === settled) queueRuns.delete(queueRoot)
  })
  return run
}

/**
 * Apply every due job of one queue, once.
 *
 * This is the whole Task 16 pipeline: `pending → distilling → raw-durable →
 * validated → applying(item 0..N-1) → done`. It is a *pass*, not a daemon: each
 * call reads the queue, works the jobs that are due, and returns a summary plus
 * the earliest time something should be looked at again (`nextDueAt`).
 *
 * The three properties that make it safe to run at startup, unattended:
 *
 *   * **Resume is model-call-free.** A `raw-durable` or `validated` job goes back
 *     through `runPendingJob`, which re-validates the persisted bytes or returns
 *     the persisted items — the model is never asked twice for one job.
 *   * **Applying is item-idempotent.** Each item is written through Task 8's
 *     internal `createMemoryWithId` with the `idempotencyKey` that was persisted
 *     before the first attempt, progress is recorded after each item, and the
 *     transaction receipt replays a repeated key. A crash between any two steps
 *     can therefore finish the job but cannot duplicate an ADR number, a log
 *     entry or a note.
 *   * **Failure is bounded and visible (R43).** Every failure records an attempt
 *     and its reason ON THE JOB; at `distill.maxRetries` attempts the job becomes
 *     `failed` and is kept for inspection, never retried automatically.
 *
 * The optional seams (`beforePersist`/`afterPersist`/`beforeApply`/`afterApply`/
 * `beforeIndex`/`beforeReceipt`/`beforeComplete`, plus `writeMemory`, `index` and
 * `resolveBinding`) exist so a test can inject a fault at exactly one boundary
 * and then prove the resume path; production passes none of them.
 *
 * @param {object} options - the pass wiring.
 * @param {string} options.queueRoot - absolute pending-queue directory.
 * @param {string} [options.dataRoot] - the plugin data root (defaults to the queue root's parent).
 * @param {object} [options.config] - the validated plugin config.
 * @param {object} [options.llm] - the optional `ctx.get('llm')` service.
 * @param {Function} [options.writeMemory] - the per-item apply seam `(binding, job, item, deps)`; defaults to `applyCandidate`.
 * @param {Function} [options.resolveBinding] - `(job) → binding|null`; defaults to a registry lookup in `config.vaultPath`.
 * @param {Function} [options.index] - `(binding) → {refresh()}`; a failed refresh never rolls a write back.
 * @param {string} [options.home] - home seam for `~/` expansion.
 * @param {Function|number} [options.now] - clock (epoch ms), for tests.
 * @param {AbortSignal} [options.signal] - the caller's cancellation signal.
 * @param {Function} [options.isStopped] - `() => boolean`: whether the owning worker has stopped
 *   and this pass is only being allowed to settle. Once it answers `true`, no further job is
 *   started; the rest of the due jobs are deferred as `unloaded` without consuming an attempt.
 * @param {Function} [options.onCurationCompleted] - `(binding, paths, context) => unknown`:
 *   called once per completed job with the paths it really committed, and only those;
 *   advisory — its result is never awaited, and a synchronous throw or a rejected
 *   promise is recorded as a content-free `curation` outcome rather than failing a
 *   job whose vault writes are already durable.
 * @param {number} [options.debounceMs] - idle window a fresh `pending` job waits out.
 * @param {number} [options.retryBackoffMs] - first retry delay.
 * @param {number} [options.maxBackoffMs] - retry delay ceiling.
 * @param {Function} [options.warn] - one-line diagnostic sink.
 * @returns {Promise<{completed: number, deferred: number, failed: number, results: object[], invalid: object[], nextDueAt: number|null}>} the pass summary.
 * @throws {RangeError} when the queue root is not an absolute path.
 */
export async function processQueue(options = {}) {
  const queueRoot = options?.queueRoot
  if (typeof queueRoot !== 'string' || !queueRoot.trim() || !isAbsolute(queueRoot)) {
    throw new RangeError('processQueue needs an absolute queueRoot')
  }
  return withQueueRun(queueRoot, () => runQueuePass(options))
}

/**
 * Run one synchronous pass over a queue (the body of `processQueue`).
 *
 * @param {object} options - the pass wiring (see `processQueue`).
 * @returns {Promise<object>} the pass summary.
 */
async function runQueuePass(options) {
  const {
    queueRoot,
    config,
    llm,
    writeMemory = applyCandidate,
    resolveBinding,
    index,
    home = homedir(),
    signal,
    retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
    maxBackoffMs = MAX_RETRY_BACKOFF_MS,
    warn,
    diagnostics,
  } = options
  const dataRoot =
    typeof options.dataRoot === 'string' && options.dataRoot !== ''
      ? options.dataRoot
      : dirname(resolve(queueRoot))
  const settings = distillSettings(config)
  const idleMs = Number.isSafeInteger(options.debounceMs)
    ? Math.max(0, options.debounceMs)
    : idleMsOf(config)
  // A pass that is only settling must not START another job. The `llm` handle it
  // snapshotted at its own start dies with the plugin tree (measured: `NO_ADAPTER`
  // once the provider fiber is DISPOSED, `docs/p0-compatibility.md` §9), so
  // starting one would record a failure the model never produced and burn the
  // R43 bound — the very defect the stop()/abort() split exists to stop
  // inflicting on the in-flight job.
  const isStopped = typeof options.isStopped === 'function' ? options.isStopped : null
  const clock = options.now ?? Date.now
  const now = () => {
    const value = typeof clock === 'function' ? Number(clock()) : Number(clock)
    return Number.isFinite(value) ? value : Date.now()
  }
  const context = {
    queueRoot,
    dataRoot,
    home,
    config,
    settings,
    llm,
    writeMemory,
    resolveBinding,
    index,
    signal,
    warn,
    diagnostics,
    now,
    retryBackoffMs: Math.max(0, retryBackoffMs),
    maxBackoffMs: Math.max(0, maxBackoffMs),
    maxAttempts: Math.max(1, settings.maxRetries),
    idleMs,
    afterScan: options.afterScan ?? null,
    beforePersist: options.beforePersist ?? null,
    afterPersist: options.afterPersist ?? null,
    beforeApply: options.beforeApply ?? null,
    afterApply: options.afterApply ?? null,
    beforeIndex: options.beforeIndex ?? null,
    beforeReceipt: options.beforeReceipt ?? null,
    beforeComplete: options.beforeComplete ?? null,
    // The one post-commit hint seam (curation Task 6). A context field rather than
    // a parameter of `applyOutcome`, because the job is the unit that reports.
    onCurationCompleted:
      typeof options.onCurationCompleted === 'function' ? options.onCurationCompleted : null,
  }
  const results = []
  const summary = { completed: 0, deferred: 0, failed: 0, results, invalid: [], nextDueAt: null }

  let jobs
  try {
    const read = await readPendingJobs(queueRoot)
    jobs = read.jobs
    summary.invalid = read.invalid
  } catch (error) {
    warnLine(
      warn,
      `obsidian-mem: the pending queue at ${queueRoot} could not be read: ${describeError(error)}`,
    )
    return summary
  }
  if (jobs.length === 0) return summary

  for (const job of jobs) {
    if (signal?.aborted === true) {
      summary.deferred += 1
      results.push({ jobId: job.jobId, status: 'deferred', reason: 'aborted' })
      continue
    }
    if (isStopped !== null && isStopped() === true) {
      // Deferred, not attempted, and deliberately not written: the job keeps its
      // state, its attempt count and its due time, so the next process picks it up
      // exactly where this one left it.
      summary.deferred += 1
      results.push({ jobId: job.jobId, status: 'deferred', reason: 'unloaded' })
      continue
    }
    if (job.state === 'failed') {
      summary.failed += 1
      results.push({ jobId: job.jobId, status: 'failed', reason: job.lastError?.code ?? 'failed' })
      continue
    }
    const at = now()
    const dueAt = dueAtOf(job, idleMs)
    if (dueAt > at) {
      summary.deferred += 1
      results.push({
        jobId: job.jobId,
        status: 'deferred',
        reason: job.output == null && (job.attempts ?? 0) === 0 ? 'debounce' : 'backoff',
        dueAt: new Date(dueAt).toISOString(),
      })
      summary.nextDueAt = summary.nextDueAt === null ? dueAt : Math.min(summary.nextDueAt, dueAt)
      continue
    }
    // A curation job may inherit a route only from a captured turn of this project.
    if (job.origin === 'habit-curation' && !job.route) {
      const route = jobs.find(
        (j) => j.projectId === job.projectId && j.origin !== 'habit-curation' && j.route,
      )?.route
      if (route) {
        job.route = route
        await markJob(job.jobId, { route }, { queueRoot })
      }
    }
    const outcome = await runOneJob(context, job)
    if (outcome.status === 'completed') summary.completed += 1
    else if (outcome.status === 'failed') summary.failed += 1
    else summary.deferred += 1
    if (Number.isFinite(outcome.dueAt)) {
      summary.nextDueAt =
        summary.nextDueAt === null ? outcome.dueAt : Math.min(summary.nextDueAt, outcome.dueAt)
    }
    results.push(outcome)
  }
  return summary
}

/**
 * When one job becomes workable.
 *
 * A fresh `pending` job waits out the capture idle window, so a burst of turns
 * coalesces into one distillation. A job that already failed waits out its
 * exponential backoff. Everything else (a durable resume, a retry the user
 * asked for) is due immediately.
 *
 * @param {object} job - the job.
 * @param {number} idleMs - the capture idle window.
 * @returns {number} the epoch-ms time the job may next run.
 */
function dueAtOf(job, idleMs) {
  const next = typeof job.nextAttemptAt === 'string' ? Date.parse(job.nextAttemptAt) : Number.NaN
  if (Number.isFinite(next)) return Math.max(next, 0)
  // An explicit `retryJob` is not debounced: the user asked for this turn, so it
  // is due now even though its attempt counter is back at zero.
  if (
    job.output == null &&
    (job.attempts ?? 0) === 0 &&
    typeof job.retriedAt !== 'string' &&
    (job.state === 'pending' || job.state === 'deferred')
  ) {
    const updated = Date.parse(typeof job.updatedAt === 'string' ? job.updatedAt : job.createdAt)
    if (Number.isFinite(updated)) return Math.max(0, updated + idleMs)
  }
  return 0
}

/**
 * Resolve one job's project and attempt it, or defer it when it cannot be bound.
 *
 * A missing binding is a deferral, not a failure: the repository may simply not
 * be bound yet, and burning attempts on that would terminally fail real work.
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job to work.
 * @returns {Promise<object>} the per-job outcome.
 */
async function runOneJob(context, job) {
  let binding
  try {
    binding =
      typeof context.resolveBinding === 'function'
        ? await context.resolveBinding(job)
        : await resolveRegisteredProject({
            projectId: job.projectId,
            config: context.config,
            home: context.home,
          })
  } catch (error) {
    return failJob(context, job, error)
  }
  if (binding === null || binding === undefined) {
    await markJob(
      job.jobId,
      {
        state:
          job.output?.state === 'validated' || job.output?.state === 'raw-durable'
            ? job.output.state
            : 'deferred',
        deferredReason: 'no-binding',
      },
      { queueRoot: context.queueRoot },
    )
    // Same rule as a missing route: a deferral carries the deadline that makes the
    // worker come back to it on its own.
    recordDiagnostic(context.diagnostics, 'job', {
      outcome: 'deferred',
      jobId: job.jobId,
      code: 'no-binding',
      projectId: job.projectId,
    })
    return {
      jobId: job.jobId,
      status: 'deferred',
      reason: 'no-binding',
      dueAt: context.now() + context.idleMs,
    }
  }
  return attemptJob(context, job, binding)
}

/**
 * Distill (or resume) one job and apply what it produced.
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job.
 * @param {object} binding - the resolved project.
 * @returns {Promise<object>} the per-job outcome.
 */
async function attemptJob(context, job, binding) {
  if (!(await curationSourcesCurrent(binding, job, { home: context.home }))) {
    await applyOutcome(context, job, binding, { items: [] }, { validated: null })
    return { jobId: job.jobId, status: 'completed', reason: 'curation-source-changed' }
  }
  // Claiming clears the previous deferral reason: from here on the job's state
  // describes the work in progress, not the wait that preceded it.
  await markJob(
    job.jobId,
    { state: 'distilling', deferredReason: null },
    { queueRoot: context.queueRoot },
  )
  let outcome
  // What the validated barrier actually wrote, so the refusal audit can be
  // appended to the SAME output without re-reading the queue (Task 15 computes
  // the refusals beside the items but does not pass them through the barrier).
  const barrierState = { validated: null }
  try {
    let habitContext = ''
    if (context.settings.learnHabits && typeof context.index === 'function' && !job.output) {
      try {
        habitContext = await loadHabitContext(binding, await context.index(binding), {
          home: context.home,
          signal: context.signal,
          containsCredential,
        })
      } catch {
        // Retrieval is advisory; an unavailable index must not consume a model retry.
      }
    }
    outcome = await runPendingJob(job, {
      llm: context.llm,
      config: context.settings,
      signal: context.signal,
      habitContext,
      persistOutput: async (jobId, output) => {
        if (context.beforePersist !== null) context.beforePersist(jobId, output)
        const updated = await persistJobOutput(jobId, output, { queueRoot: context.queueRoot })
        if (updated !== null && output.state === 'validated') barrierState.validated = updated
        if (context.afterPersist !== null) context.afterPersist(jobId, output, updated)
        return updated
      },
    })
  } catch (error) {
    return failJob(context, job, error)
  }
  if (outcome !== null && outcome.state === 'deferred') {
    await markJob(
      job.jobId,
      { state: 'deferred', deferredReason: outcome.reason },
      { queueRoot: context.queueRoot },
    )
    // A missing service or route is not a failure, but it is not "done" either:
    // without a deadline the worker arms no timer and the job would wait for an
    // unrelated capture or a restart. Re-check it once per idle window.
    recordDiagnostic(context.diagnostics, 'distill', {
      outcome: 'deferred',
      jobId: job.jobId,
      code: outcome.reason,
      projectId: job.projectId,
      attempts: job.attempts ?? 0,
    })
    return {
      jobId: job.jobId,
      status: 'deferred',
      reason: outcome.reason,
      dueAt: context.now() + context.idleMs,
    }
  }
  try {
    return await applyOutcome(context, job, binding, outcome, barrierState)
  } catch (error) {
    return failJob(context, job, error)
  }
}

/**
 * Make the per-item refusals durable and return the bounded audit.
 *
 * Task 15 reports the candidates an output refused individually (an acted-on
 * foreign `supersedesId`, R43(a)) but its validated barrier carries only
 * `items`/`raw`/`usage`, and a resume reports `refused: []`. The audit therefore
 * gets its own barrier BEFORE anything is applied:
 *
 *   * **The fresh run** already holds the authoritative list, so it is written
 *     straight through.
 *   * **A resume** whose stored output has never been audited
 *     (`output.refused === null`) re-derives the drop set from the persisted
 *     `raw` with the same deterministic validation the first run used. That is
 *     what closes the window between the validated barrier and this write: a
 *     SIGKILL there would otherwise leave the only record of a dropped candidate
 *     nowhere, and `deleteJob` would make the loss permanent.
 *
 * The write is additive: `persistJobOutput` copies `raw`/`items`/`usage` from the
 * file on disk and can only ADD `refused`, so it can never re-mint an identity. If
 * the audit cannot be produced at all the job is failed (bounded, visible, R43b)
 * rather than completed with an unknown drop set — a receipt that says "nothing
 * was refused" when it cannot know would be the exact silence this exists to
 * prevent.
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job.
 * @param {object} outcome - the `runPendingJob` result.
 * @param {{ validated: object|null }} barrierState - the validated output this run wrote, when it wrote one.
 * @returns {Promise<object[]|null>} the bounded, persisted refusal audit (`[]` when nothing was refused, `null` only when there is no durable output to audit).
 * @throws {PendingError} when the stored output cannot be re-derived.
 */
async function auditRefusals(context, job, outcome, barrierState) {
  const persisted =
    barrierState.validated?.output ?? (job.output?.state === 'validated' ? job.output : null)
  if (persisted !== null && Array.isArray(persisted.refused)) return persisted.refused
  const fresh = Array.isArray(outcome?.refused) ? outcome.refused : []
  // On a resume the barrier was not written in this run, so `outcome.refused` is
  // Task 15's deliberately-empty resume answer and the persisted raw is the only
  // authority left.
  const rederived =
    barrierState.validated === null && persisted !== null && typeof persisted.raw === 'string'
      ? rederiveRefusals(context, job, persisted.raw)
      : fresh
  if (persisted === null) return Array.isArray(rederived) ? rederived : null
  if (!Array.isArray(rederived)) {
    throw new PendingError(
      'audit-unavailable',
      `the per-item refusals of job ${job.jobId} could not be re-derived from its persisted output, so completing it would lose the audit`,
    )
  }
  const annotated = await persistJobOutput(
    job.jobId,
    {
      state: 'validated',
      raw: persisted.raw,
      items: persisted.items,
      usage: persisted.usage ?? null,
      refused: rederived,
    },
    { queueRoot: context.queueRoot },
  )
  if (annotated !== null) barrierState.validated = annotated
  return annotated?.output?.refused ?? rederived
}

/**
 * Re-derive one persisted output's refusal set, deterministically and offline.
 *
 * The drop set is a pure function of the raw text, the job's own evidence and the
 * project id — `distillCandidates` performs no I/O and issues no model call, and
 * the survivors' positional idempotency keys are unaffected. A refusal *throw*
 * here (for example a config bound that changed under a stored output) returns
 * `null`, which the caller treats as "cannot audit" rather than as "nothing was
 * refused".
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job whose output is being audited.
 * @param {string} raw - the persisted model text.
 * @returns {object[]|null} the refused items, or `null` when it cannot be derived.
 */
function rederiveRefusals(context, job, raw) {
  try {
    const derived = distillCandidates(raw, job, context.settings)
    return Array.isArray(derived?.refused) ? derived.refused : []
  } catch (error) {
    warnLine(
      context.warn,
      `obsidian-mem: re-deriving the refusal audit of ${job.jobId} failed: ${describeError(error)}`,
    )
    return null
  }
}

/**
 * Apply one distillation result: a receipt-only turn, or item by item.
 *
 * The index refresh is the LAST step of each item and its failure is recorded on
 * the receipt instead of propagating: a committed vault transaction is never
 * undone by a rebuildable index (constraint 6).
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job.
 * @param {object} binding - the resolved project.
 * @param {object} outcome - the `runPendingJob` result.
 * @param {{ validated: object|null }} barrierState - the validated output this run wrote, when it wrote one.
 * @returns {Promise<object>} the per-job outcome.
 */
async function applyOutcome(context, job, binding, outcome, barrierState) {
  const { queueRoot, settings, writeMemory } = context
  if (!(await curationSourcesCurrent(binding, job, { home: context.home })))
    outcome = retainedCurationOutput(job)
  const items = Array.isArray(outcome?.items) ? outcome.items : []
  const at = new Date(context.now()).toISOString()
  const refused = await auditRefusals(context, job, outcome, barrierState)
  const header = {
    jobId: job.jobId,
    projectId: job.projectId,
    sessionId: job.sessionId,
    toSeq: job.toSeq,
    attempts: job.attempts ?? 0,
    at,
    dryRun: settings.dryRun === true,
    // `null` means "no durable output to audit" (the receipt then says so instead
    // of claiming nothing was dropped); an array is the bounded reason list.
    refused,
    refusedCount: refused === null ? null : refused.length,
    usage: outcome?.usage ?? null,
    durationMs: Number.isFinite(outcome?.durationMs) ? outcome.durationMs : null,
  }

  if (header.dryRun || items.length === 0) {
    // Nothing is written to the vault: no note, no MOC, no hot file, no log. The
    // receipt is the only durable trace, which is exactly what makes `dryRun`
    // observable without being destructive and what makes an empty result a
    // visible `no-memory` turn instead of a silent drop (constraint 5).
    const receipt = {
      ...header,
      result: items.length === 0 ? 'no-memory' : 'dry-run',
      items: items.map(previewItem),
      index: 'none',
    }
    recordDiagnostic(context.diagnostics, 'distill', {
      outcome: receipt.result,
      jobId: job.jobId,
      projectId: job.projectId,
      attempts: header.attempts,
      ms: boundedMs(header.durationMs),
    })
    await completeJob(context, job, receipt)
    return { jobId: job.jobId, status: 'completed', result: receipt.result }
  }

  await markJob(job.jobId, { state: 'applying' }, { queueRoot })
  const applied = Array.isArray(job.appliedItems) ? [...job.appliedItems] : []
  // What this job really committed to the vault, in item order. R5: a parked
  // candidate writes no byte, so it contributes no path — a hint for a note that
  // does not exist would send the next pass to inspect nothing.
  const committed = []
  const views = []
  let indexState = 'none'
  for (let position = 0; position < items.length; position += 1) {
    const item = items[position]
    const already = applied.find((entry) => entry.idempotencyKey === item.idempotencyKey)
    if (already !== undefined) {
      // The item is done: skip its vault write entirely (its receipt would replay
      // anyway, but skipping is what keeps the ADR allocator untouched).
      views.push({
        ...previewItem(item),
        id: already.id ?? null,
        path: already.path ?? null,
        // A parked item replays with `id` and `path` null and its proposal id in
        // `already`: dropping that field here re-reported a parked candidate as a bare
        // skip, so a replay of a `review` item lost the one handle to its proposal.
        proposalId: already.proposalId ?? null,
        skipped: true,
      })
      continue
    }
    if (context.beforeApply !== null) context.beforeApply(binding, job, item, position)
    const writeDeps = {
      dataRoot: context.dataRoot,
      home: context.home,
      now: new Date(context.now()),
      afterScan: context.afterScan,
      ...(job.origin === 'habit-curation'
        ? { expectedSourceHashes: job.allowedEvents.map(({ path, hash }) => ({ path, hash })) }
        : {}),
      findDuplicate: duplicateLookup(context),
      propose: proposalSeam(context),
    }
    const written =
      item.semanticHabit === true
        ? await applySemanticHabit(binding, job, item, {
            ...writeDeps,
            write: (b, j, candidate) => writeMemory(b, j, candidate, writeDeps),
            read: (id) => readNoteById(binding, id, writeDeps),
          })
        : await writeMemory(binding, job, item, writeDeps)
    if (written?.skipped === true) {
      // A skipped item is otherwise invisible: its receipt reads like any other
      // applied candidate. This is the only place that knows why it was skipped.
      //
      // Currently unreachable through the default seam: `applyCandidate` answers a
      // duplicate with a parked `review`, never a `skipped`, so nothing writes this
      // outcome any more. Kept because `writeMemory` is an injectable seam (a test
      // or a future non-parking apply path may still answer `{skipped: true}`) and
      // because `distill`/`duplicate` may already sit in a persisted journal a
      // reader has to keep decoding.
      recordDiagnostic(context.diagnostics, 'distill', {
        outcome: 'duplicate',
        jobId: job.jobId,
        projectId: job.projectId,
      })
    }
    if (written?.review === true) {
      // A parked candidate writes no vault byte, so this is the only durable trace
      // of *why* the item produced no note. Content-free by construction: an
      // outcome code, the job and the project, and no proposal body. The codec has
      // to list `review` or this one event is persisted as `other` — the parked
      // signal is the whole point of the gate, so losing it turns a review into an
      // unexplained non-write.
      recordDiagnostic(context.diagnostics, 'distill', {
        outcome: 'review',
        jobId: job.jobId,
        projectId: job.projectId,
      })
    }
    if (context.afterApply !== null) context.afterApply(binding, job, item, position, written)
    applied.push({
      idempotencyKey: item.idempotencyKey,
      preassignedId: item.preassignedId,
      proposalId: written?.proposalId ?? null,
      id: written?.id ?? null,
      path: written?.path ?? null,
      at: new Date(context.now()).toISOString(),
    })
    await markJob(job.jobId, { state: 'applying', appliedItems: applied.slice() }, { queueRoot })

    // A `review` outcome is not a committed vault write (curation Task 3, R5): the
    // note does not exist, so there is nothing for the index to look at. Refreshing
    // it here would be a rebuild for a path nobody wrote, and the receipt's
    // `index: 'none'` is the honest report of an item that produced no source.
    if (written?.review === true) {
      views.push({
        ...previewItem(item),
        id: null,
        path: null,
        inbox: false,
        superseded: false,
        conflicts: [],
        proposalId: written.proposalId ?? null,
      })
      continue
    }

    if (typeof context.index === 'function') {
      try {
        if (context.beforeIndex !== null) context.beforeIndex(binding, job, item, position)
        const handle = await context.index(binding)
        if (handle !== null && handle !== undefined && typeof handle.refresh === 'function')
          await handle.refresh()
        if (indexState !== 'failed') indexState = 'refreshed'
      } catch (error) {
        indexState = 'failed'
        // The write is already durable, so a failed refresh is not a failed write
        // — but it is the reason a search right after a write does not see it, and
        // that is invisible from every other surface.
        recordDiagnostic(context.diagnostics, 'index', {
          outcome: 'refresh-failed',
          jobId: job.jobId,
          projectId: job.projectId,
          code: typeof error?.code === 'string' ? error.code : undefined,
        })
        warnLine(
          context.warn,
          `obsidian-mem: refreshing the index after ${written?.path ?? item.preassignedId} failed: ${describeError(error)}`,
        )
      }
    }
    views.push({
      ...previewItem(item),
      id: written?.id ?? null,
      path: written?.path ?? null,
      inbox: written?.inbox === true,
      superseded: written?.superseded === true,
      conflicts: Array.isArray(written?.conflicts) ? written.conflicts : [],
    })
    if (typeof written?.path === 'string' && written.path !== '') committed.push(written.path)
  }

  // After every transaction in this job is durable and after the write's own
  // index refresh, and only while the automatic trigger is on:
  //
  //   1. the durable hint, which is the writer's obligation and not the
  //      callback's — a caller that omits the callback (Codex MCP has no worker to
  //      wake) still leaves the next trusted hook something to service;
  //   2. the advisory call, which may neither delay nor fail the receipt. It is
  //      never awaited and it is never bare: a synchronous throw would reach this
  //      pass's catch and become a failed attempt for a job whose vault work is
  //      already durable — `failJob` consumes an attempt and at `maxAttempts`
  //      marks it terminal, so the receipt below would never be written — and a
  //      rejected promise would surface as an unhandled rejection. Its owner
  //      records its own refusal; this is the backstop for one that throws instead.
  //
  // `autoCurate: false` leaves neither, because a hint nobody will ever service is
  // not a disabled feature but a file that grows for no reason. The dedupe is per
  // job: one pass can service several changed paths at once.
  if (committed.length > 0 && context.config?.autoCurate !== false) {
    const changed = [...new Set(committed)]
    let droppedHints = 0
    for (const path of changed) {
      try {
        const hint = await enqueueChangedSource({
          binding,
          dataRoot: context.dataRoot,
          path,
          home: context.home,
        })
        // The cap's drop is the one outcome a later pass does not repair by itself: a
        // covered path is trusted by its record's presence, so a dropped hint for an
        // edited note leaves the view entry holding the pre-edit hash. A job enqueues one
        // path at a time and one drop is at most one hint, so the job's own total is the
        // sum of the per-enqueue drops, reported once per job as a count and nothing else.
        if (hint.dropped > 0) droppedHints += hint.dropped
      } catch (error) {
        recordDiagnostic(context.diagnostics, 'curation', {
          outcome: 'failed',
          code: typeof error?.code === 'string' ? error.code : undefined,
          projectId: binding.projectId,
        })
      }
    }
    if (droppedHints > 0) {
      recordDiagnostic(context.diagnostics, 'curation', {
        outcome: 'changed-path-dropped',
        projectId: binding.projectId,
        hits: droppedHints,
      })
    }
    if (context.onCurationCompleted !== null) {
      try {
        const answer = context.onCurationCompleted(binding, changed, {
          ...context,
          route: job.route,
        })
        if (answer !== null && typeof answer?.then === 'function') {
          answer.then(undefined, (error) => reportCurationCallbackFailure(context, binding, error))
        }
      } catch (error) {
        reportCurationCallbackFailure(context, binding, error)
      }
    }
  }

  const receipt = { ...header, result: 'applied', items: views, index: indexState }
  recordDiagnostic(context.diagnostics, 'distill', {
    outcome: 'applied',
    jobId: job.jobId,
    projectId: job.projectId,
    attempts: header.attempts,
    ms: boundedMs(header.durationMs),
  })
  // `none` means this wiring had no index seam at all; `refreshed` means every
  // item followed its write. A `failed` refresh was already recorded per item,
  // above, with the code that caused it — recording it twice would push a second
  // entry into a 200-event ring for one fact.
  if (indexState !== 'failed') {
    recordDiagnostic(context.diagnostics, 'index', {
      outcome: indexState,
      jobId: job.jobId,
      projectId: job.projectId,
    })
  }
  await completeJob(context, job, receipt)
  return { jobId: job.jobId, status: 'completed', result: 'applied' }
}

/**
 * Record a curation trigger that threw or rejected, from the one place that can.
 *
 * A committed job's trigger is advisory, so its failure may not consume an attempt
 * or delay the receipt. The callback's owner records its own refusals; this covers
 * the owner that throws instead of rejecting. Content-free, like every other
 * `curation` record: an outcome, an error code and the project id — never a path.
 *
 * @param {object} context - the pass context.
 * @param {object} binding - the binding the committed job belongs to.
 * @param {unknown} error - what the callback threw or rejected with.
 * @returns {void}
 */
function reportCurationCallbackFailure(context, binding, error) {
  recordDiagnostic(context.diagnostics, 'curation', {
    outcome: 'failed',
    code: typeof error?.code === 'string' ? error.code : undefined,
    projectId: binding.projectId,
  })
}

/**
 * Finish a job: durable receipt, reconciled floor, then delete.
 *
 * The order is the crash contract. The receipt is the completion marker, so it
 * must be durable before the job disappears; the floor is reconciled so a
 * deletion can never let the capture back-fill re-enqueue the turn; a fault in
 * the floor write is reported but never fails a turn whose vault work is done.
 *
 * @param {object} context - the pass context.
 * @param {object} job - the finished job.
 * @param {object} receipt - the result receipt to persist.
 * @returns {Promise<void>} resolves once the job file is gone.
 */
/**
 * The duplicate lookup handed to `applyCandidate`, or `null` when this wiring
 * has no index to look in — no index means no lookups, never a guess.
 *
 * @param {object} context - the queue worker's context.
 * @returns {Function|null} `(binding, item) → twin|null`.
 */
function duplicateLookup(context) {
  if (typeof context.index !== 'function') return null
  return async (binding, item) => {
    if (typeof item?.title !== 'string' || item.title.trim() === '') return null
    try {
      const handle = await context.index(binding)
      if (handle === null || handle === undefined) return null
      // A handle that cannot search is not a reason to refuse the write: the
      // duplicate rule is an optimisation, and every existing seam that supplies
      // an index for its `refresh` alone must keep working unchanged.
      if (typeof handle.search !== 'function' || typeof handle.waitReady !== 'function') return null
      return await findTitleTwin(handle, { title: item.title, type: normalizeType(item.type) })
    } catch (error) {
      // Fail open, loudly enough to be found: a lookup that cannot answer leaves
      // the candidate to be applied exactly as it was before the rule existed.
      recordDiagnostic(context.diagnostics, 'distill', {
        outcome: 'duplicate-check-failed',
        code: typeof error?.code === 'string' ? error.code : undefined,
      })
      return null
    }
  }
}

/**
 * The proposal seam handed to `applyCandidate`, so a risky candidate can be parked.
 *
 * This is the whole reason the seam exists rather than `lib/memory.js` importing
 * the store itself: the two modules sit at the same layer, and a lateral import is
 * an edge the architecture test refuses. The worker is the layer that may compose
 * them, so it does — the same argument that puts the index lookup here.
 *
 * The snapshot is read here, from the vault's exact bytes and through the store's
 * own jail, rather than handed in by `memory.js`: a hash this seam did not read is
 * a hash no later approval can honestly re-verify.
 *
 * @param {object} context - the queue worker's context.
 * @returns {(binding: object, details: object) => Promise<object>} `(binding, details) → proposal`.
 */
function proposalSeam(context) {
  return async (binding, details) => {
    const { risky, ...rest } = details
    const sources = await snapshotProposalSources(binding, {
      supersedesId: risky?.supersedesId ?? null,
      twin: risky?.twin ?? null,
      home: context.home,
    })
    return saveCurationProposal({
      dataRoot: context.dataRoot,
      home: context.home,
      now: new Date(context.now()),
      sources,
      ...rest,
    })
  }
}

async function completeJob(context, job, receipt) {
  recordDiagnostic(context.diagnostics, 'job', {
    outcome: 'completed',
    jobId: job.jobId,
    projectId: job.projectId,
    attempts: job.attempts ?? 0,
  })
  if (context.beforeReceipt !== null) context.beforeReceipt(receipt)
  await writeResultReceipt(context.queueRoot, receipt)
  try {
    await recordProcessedRange(context.queueRoot, {
      sessionId: job.sessionId,
      fromSeq: job.fromSeq,
      toSeq: job.toSeq,
      jobId: job.jobId,
      at: receipt.at,
    })
  } catch (error) {
    warnLine(
      context.warn,
      `obsidian-mem: reconciling the processed floor for ${job.jobId} failed: ${describeError(error)}`,
    )
  }
  if (context.beforeComplete !== null) context.beforeComplete(job, receipt)
  await deleteJob(job.jobId, { queueRoot: context.queueRoot })
}

/**
 * Record one failed attempt, and terminate the job at the cap (R43).
 *
 * The attempt count and the reason are written to the JOB, so a validation
 * refusal is distinguishable from a pre-validation crash and an operator can see
 * why the turn stopped. At `distill.maxRetries` the job becomes terminal: it is
 * kept for inspection and `retryJob` is the only way back, which is what prevents
 * a startup retry storm.
 *
 * @param {object} context - the pass context.
 * @param {object} job - the job that failed.
 * @param {unknown} error - the cause.
 * @returns {Promise<object>} the failure outcome (`status:'retry'` or `'failed'`).
 */
async function failJob(context, job, error) {
  let current = job
  try {
    current =
      (await readPendingJobs(context.queueRoot)).jobs.find((entry) => entry.jobId === job.jobId) ??
      job
  } catch {
    /* the in-memory job is the best available record of what just failed */
  }
  const attempts = (current.attempts ?? 0) + 1
  const code =
    typeof error?.code === 'string' && error.code !== ''
      ? error.code
      : typeof error?.name === 'string' && error.name !== ''
        ? error.name
        : 'error'
  const at = new Date(context.now()).toISOString()
  const patch = { attempts, lastError: { code, message: describeError(error), at } }
  if (attempts >= context.maxAttempts) {
    patch.state = 'failed'
    patch.failedAt = at
    patch.nextAttemptAt = null
    warnLine(
      context.warn,
      `obsidian-mem: pending job ${job.jobId} failed permanently after ${attempts} attempt(s) (${code}): ${describeError(error)}`,
    )
    recordDiagnostic(context.diagnostics, 'job', {
      outcome: 'failed',
      jobId: job.jobId,
      code,
      attempts,
      projectId: job.projectId,
    })
    await markJob(job.jobId, patch, { queueRoot: context.queueRoot })
    return { jobId: job.jobId, status: 'failed', reason: code, attempts }
  }
  const delay = Math.min(context.maxBackoffMs, context.retryBackoffMs * 2 ** (attempts - 1))
  const dueAt = context.now() + delay
  patch.state =
    current.output?.state === 'validated' || current.output?.state === 'raw-durable'
      ? current.output.state
      : 'pending'
  patch.nextAttemptAt = new Date(dueAt).toISOString()
  warnLine(
    context.warn,
    `obsidian-mem: pending job ${job.jobId} attempt ${attempts} failed (${code}); next attempt in ${delay} ms`,
  )
  recordDiagnostic(context.diagnostics, 'job', {
    outcome: 'retry',
    jobId: job.jobId,
    code,
    attempts,
    projectId: job.projectId,
  })
  await markJob(job.jobId, patch, { queueRoot: context.queueRoot })
  return { jobId: job.jobId, status: 'retry', reason: code, attempts, dueAt }
}

/**
 * One duration as the diagnostics ring accepts it: a whole, non-negative number.
 *
 * The ring refuses anything else rather than rounding it, so the rounding has to
 * be a decision made here. A missing duration stays missing — `0` would claim a
 * measurement nobody took.
 *
 * @param {unknown} value - the measured duration in milliseconds.
 * @returns {number|undefined} the bounded value, or `undefined`.
 */
function boundedMs(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/**
 * Resolve the project a job belongs to from the vault registry.
 *
 * A pending job is path-free by design (the `.obsidian-mem` pointer carries no
 * local path), so the only honest way to find its vault directory is the project
 * registry the binding wrote. An unregistered project is `null` — a deferral, not
 * a failure — while a registry that cannot be read is a real error the caller
 * records as a failed attempt.
 *
 * R14 applies here too: a cloud-managed vault refuses reads and writes, so it is
 * a refusal rather than a directory to write into.
 *
 * @param {{ projectId?: string, config?: object, home?: string }} input - the job's project and the plugin's vault.
 * @returns {Promise<object|null>} a `kind:'bound'` binding, or `null` when unregistered.
 * @throws {MemoryError} when the vault is cloud-managed.
 */
export async function resolveRegisteredProject({ projectId, config, home = homedir() } = {}) {
  if (typeof projectId !== 'string' || projectId === '') return null
  const vault = await resolveVaultRoot(config?.vaultPath, { home })
  if (await isCloudManagedVaultRoot(vault.root, { home })) {
    throw new MemoryError(
      'vault-cloud-managed',
      `the vault at ${vault.root} is under a cloud-managed directory; obsidian-mem refuses to apply captured memories there`,
    )
  }
  const registry = await readRegistry(vault.root)
  const row = registry.byId.get(projectId)
  if (row === undefined) return null
  const shape = parseProjectRelativeDir(row.dir)
  if (shape === null) return null
  return {
    kind: 'bound',
    projectId,
    slug: shape.slug,
    displayName: row.displayName,
    schema: 1,
    vaultRoot: vault.root,
    relativeDir: row.dir,
  }
}

/**
 * Explicitly requeue one terminally failed job.
 *
 * Only a `failed` job may be revived: a job that is still retrying on its own
 * does not need help, and silently resetting its attempt counter would defeat the
 * bound. The restored state is the one the job's durable output names, so a
 * resume continues where it stopped instead of re-calling the model.
 *
 * @param {string} jobId - the failed job's id.
 * @param {{ queueRoot?: string }} [options] - the queue root (defaults to the production root).
 * @returns {Promise<object|null>} the requeued job, or `null` when it does not exist.
 * @throws {PendingError} when the job exists but is not `failed`.
 */
export async function retryJob(jobId, { queueRoot = defaultQueueRoot() } = {}) {
  const { jobs } = await readPendingJobs(queueRoot)
  const job = jobs.find((entry) => entry.jobId === jobId)
  if (job === undefined) return null
  if (job.state !== 'failed') {
    throw new PendingError(
      'retry-not-failed',
      `the pending job ${jobId} is ${job.state}, not failed; retryJob only requeues a job that exhausted its attempts`,
    )
  }
  const outputState = job.output?.state
  const state =
    outputState === 'validated' || outputState === 'raw-durable' ? outputState : 'pending'
  return markJob(
    jobId,
    {
      state,
      attempts: 0,
      nextAttemptAt: null,
      failedAt: null,
      retriedAt: new Date().toISOString(),
      previousAttempts: job.attempts ?? 0,
    },
    { queueRoot },
  )
}

/**
 * The one-model-facing summary of a candidate, as a receipt records it.
 *
 * @param {object} item - a validated item.
 * @returns {object} the receipt's item view.
 */
function previewItem(item) {
  return {
    idempotencyKey: item.idempotencyKey ?? null,
    preassignedId: item.preassignedId ?? null,
    type: item.type,
    title: item.title,
    status: item.status ?? null,
    assertion: item.assertion ?? null,
    confidence: typeof item.confidence === 'number' ? item.confidence : null,
    inbox: item.inbox === true,
    supersedesId: item.supersedesId ?? null,
    evidenceSeqs: Array.isArray(item.evidenceSeqs) ? item.evidenceSeqs : [],
    downgrades: Array.isArray(item.downgrades) ? item.downgrades : [],
  }
}

/**
 * The lifecycle wrapper the host starts on plugin startup.
 *
 * `start` runs one pass immediately and then schedules exactly one timer for the
 * earliest debounce/backoff deadline the pass reported — no polling, and no timer
 * at all when the queue has nothing waiting. A second `start`/`kick` while a pass
 * is running is the same pass (single-flight).
 *
 * `stop` and `abort` are two different things, and the difference is measured
 * rather than stylistic (`docs/p0-compatibility.md` §9):
 *
 *   * **`stop()` is the lifecycle seam the host's fiber disposer drives.** It
 *     stops scheduling and lets an in-flight pass settle. It deliberately does
 *     NOT abort the model call: DSH disposes the whole plugin tree the moment a
 *     headless run's session completes, and that disposal lands while the
 *     worker's call is still streaming. `ctx.llm.stream()` reports a caller-side
 *     abort as a terminal `finish.reason.kind === 'aborted'`, so aborting here
 *     records a failed attempt the model never produced, consumes the R43 bound,
 *     and is why the automatic write never completed in a real host. The stream
 *     itself survives the tree teardown (measured: a 7.2 s stream kept producing
 *     for 4.7 s after its provider fiber was DISPOSED), so letting it settle
 *     finishes the documented pipeline; every step after it is already crash-safe
 *     and item-idempotent, so a process that dies mid-apply still resumes.
 *     Settling is exactly ONE job: the pass deferred-and-not-started every job
 *     after the one already in flight (`isStopped`), because the `llm` handle the
 *     pass snapshotted at its start is dead from the disposal onwards — starting
 *     another job with it would fail that job for a reason the model never
 *     produced, i.e. the same defect one job later.
 *   * **`abort()` is a real cancellation** (a user or a test asking for the work
 *     to stop). It aborts the in-flight pass, whose terminal `aborted` is then a
 *     truthful reason for the recorded attempt.
 *
 * @param {object} options - the `processQueue` wiring plus `getLlm`.
 * @param {Function} [options.getLlm] - reads `ctx.get('llm')` at use time (P0: it is undefined during `apply`).
 * @returns {{start: Function, kick: Function, setOnCurationCompleted: Function, pass: Function, stop: Function, abort: Function, isRunning: Function}} the worker.
 */
export function createQueueWorker(options = {}) {
  // `onCurationCompleted` and `getLlm` are read here rather than spread into the
  // pass: neither belongs to `processQueue`'s contract, and the callback is
  // re-read on every pass so a caller can arm it after construction.
  const { getLlm, warn, now = Date.now, onCurationCompleted, ...rest } = options
  let curationCallback = typeof onCurationCompleted === 'function' ? onCurationCompleted : null
  let stopped = false
  let timer = null
  let running = null
  const controller = new AbortController()
  const clock = () => {
    const value = typeof now === 'function' ? Number(now()) : Number(now)
    return Number.isFinite(value) ? value : Date.now()
  }

  /** Stop scheduling new passes; an in-flight pass keeps the signal it was given. */
  function halt() {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function schedule(dueAt) {
    if (stopped) return
    // A past deadline still waits one beat: some jobs report a deadline of "now"
    // (a zero idle window, a zero backoff), and a 0 ms timer would spin.
    const delay = Math.min(Math.max(MIN_WORKER_WAIT_MS, dueAt - clock()), MAX_WORKER_WAIT_MS)
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void pass()
    }, delay)
    // The worker must never be the reason a host process stays alive.
    if (typeof timer.unref === 'function') timer.unref()
  }

  async function pass() {
    if (stopped) return null
    if (running !== null) return running
    running = processQueue({
      ...rest,
      now,
      llm: typeof getLlm === 'function' ? getLlm() : getLlm,
      ...(curationCallback === null ? {} : { onCurationCompleted: curationCallback }),
      signal: controller.signal,
      // The pass snapshots `llm` once, and that snapshot dies with the plugin
      // tree; once this worker has stopped, the pass may only finish the job it
      // already started, never begin another (`docs/p0-compatibility.md` §9).
      isStopped: () => stopped,
      warn,
    })
    try {
      const result = await running
      if (!stopped && Number.isFinite(result?.nextDueAt)) schedule(result.nextDueAt)
      return result
    } catch (error) {
      warnLine(warn, `obsidian-mem: the pending queue worker failed: ${describeError(error)}`)
      return null
    } finally {
      running = null
    }
  }

  return {
    start() {
      if (!stopped) void pass()
    },
    kick() {
      if (!stopped) void pass()
    },
    /**
     * Arm the post-commit hint after construction, or disarm it with `null`.
     *
     * The assembly builds the worker inside `registerHooks` and the callback needs
     * the service set built *before* it, so the two cannot be passed to each other
     * in one call. A stopped worker never calls it: see `pass`.
     */
    setOnCurationCompleted(handler) {
      curationCallback = typeof handler === 'function' ? handler : null
    },
    pass,
    stop() {
      halt()
    },
    /**
     * Cancel an in-flight pass on purpose.
     *
     * Deliberately not called by `stop()` and, today, not called by the host at
     * all (R50): the host only ever unloads the plugin, which is not a caller
     * cancellation. It is kept because a genuine cancellation must remain
     * expressible without editing this module, and because it is the only path
     * whose `aborted` reason is truthful rather than manufactured.
     */
    abort() {
      halt()
      controller.abort()
    },
    isRunning: () => running !== null,
  }
}

// ---------------------------------------------------------------------------
// The projection
// ---------------------------------------------------------------------------

/**
 * Project one committed seq range through the whitelist.
 *
 * @param {object} session - the session whose log is read.
 * @param {object} range - `{fromSeq,toSeq,sessionId,projectId,turn,maxChars}`.
 * @returns {object} `{allowed, segments, safeInput, credentialSkips, userMessages}`.
 */
function projectTurn(session, range) {
  const { fromSeq, toSeq, sessionId, projectId, turn, maxChars } = range
  // The projection is restricted to COMPLETED turn windows. A coalesced range
  // can span more than one turn, and an aborted/errored turn between two
  // completed ones must not have its user message absorbed just because it sits
  // inside the merged seq range.
  const events = completedTurnEvents(
    eventsOf(session, fromSeq, toSeq + 1).filter(
      (event) => Number.isSafeInteger(event?.seq) && event.seq >= fromSeq && event.seq <= toSeq,
    ),
  )
  const allowed = []
  const segments = []
  let credentialSkips = 0
  let userMessages = 0

  // The final answer is the LAST tool-call-free assistant message in the turn.
  // It is located before the ordered pass so a single pass can keep
  // `allowedEvents` in seq order.
  let finalSeq = null
  for (const event of events) {
    if (event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (hasToolCall(content)) continue
    if (textOfContent(content) === '') continue
    finalSeq = event.seq
  }

  const toolNames = new Map()
  const nestedRoots = new Set()
  for (const event of events) {
    if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      toolNames.set(event.data.callId, event.data.name)
    }
    if (
      event.type === 'tool/ptc-dispatch' &&
      typeof event.data?.rootCallId === 'string' &&
      classifyResult({ ...event.data, message: event.data }, event.data.name) !== 'ok'
    ) {
      nestedRoots.add(event.data.rootCallId)
    }
  }

  for (const event of events) {
    const seq = event.seq
    if (event.type === 'user/message') {
      // Only a real user message. The host commits plugin/skill/tool context as
      // `user/message` too, and none of it may enter the snapshot.
      if (event.data?.source?.kind !== 'user') continue
      const body = textOfContent(event.data?.content)
      if (body === '') continue
      if (looksInjected(body)) continue
      userMessages += 1
      if (containsCredential(body)) {
        credentialSkips += 1
        continue
      }
      allowed.push({ kind: 'user', seq, source: 'user' })
      segments.push({ kind: 'user', seq, header: `--- user (seq ${seq}) ---`, text: body })
      continue
    }
    if (event.type === 'assistant/message' && seq === finalSeq) {
      const body = textOfContent(event.data?.message?.content)
      if (containsCredential(body)) {
        credentialSkips += 1
        continue
      }
      allowed.push({ kind: 'assistant-final', seq })
      segments.push({
        kind: 'assistant-final',
        seq,
        header: `--- assistant final (seq ${seq}) ---`,
        text: body,
      })
      continue
    }
    if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
      const nested = event.type === 'tool/ptc-dispatch'
      const data = nested ? { ...event.data, message: event.data } : event.data
      const part = toolResultMessage(data)
      if (part === null) continue
      const callId =
        typeof part.toolCallId === 'string' ? part.toolCallId : event.data?.message?.source?.callId
      if (!nested && nestedRoots.has(callId)) continue
      const name = nested
        ? event.data?.name
        : typeof callId === 'string'
          ? (toolNames.get(callId) ?? null)
          : null
      const classification = classifyResult(data, name ?? '')
      const ok = classification !== 'hard'
      // Name and outcome only: the result body is raw tool output and is never
      // copied into the snapshot.
      allowed.push({
        kind: 'tool',
        seq,
        name,
        ok,
        turn: event.data?.turn ?? null,
        ...(!ok ? { failureKind: failureKind(data) } : {}),
        ...(classification === 'soft' ? { verified: false } : {}),
      })
      segments.push({
        kind: 'tool',
        seq,
        header: `--- tool ${name ?? 'unknown'} ${classification === 'soft' ? 'unverified' : ok ? 'ok' : 'failed'}${!ok ? ` ${failureKind(data)}` : ''} (seq ${seq}) ---`,
        text: '',
      })
    }
  }

  return {
    allowed,
    segments,
    credentialSkips,
    userMessages,
    safeInput: buildSafeInput({ sessionId, projectId, turn, fromSeq, toSeq, segments, maxChars }),
  }
}

/**
 * Render the bounded model-facing text from the whitelisted segments.
 *
 * The budget is spent newest-first — "超限按最近完成的回合裁剪" — so a coalesced
 * job always keeps its most recent evidence and records the seqs it dropped.
 * A final hard clamp makes the bound unconditional even for one oversized
 * message.
 *
 * @param {object} input - `{sessionId,projectId,turn,fromSeq,toSeq,segments,maxChars}`.
 * @returns {{text: string, truncated: boolean, omitted: object|null}} the rendered value.
 */
function buildSafeInput({ sessionId, projectId, turn, fromSeq, toSeq, segments, maxChars }) {
  const preamble = `[obsidian-mem pending] session=${sessionId} project=${projectId} turn=${turn ?? '?'} seq ${fromSeq}-${toSeq}`
  const budget = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_INPUT_CHARS
  const blocks = segments.map((segment) => ({
    seq: segment.seq,
    text: `${segment.header}\n${segment.text}`.trimEnd(),
  }))
  const keep = []
  const omittedSeqs = []
  let used = codePointLength(preamble)

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const cost = codePointLength(blocks[index].text) + 1
    if (used + cost <= budget) {
      keep.push(index)
      used += cost
      continue
    }
    omittedSeqs.push(blocks[index].seq)
  }
  // Nothing fit: still hand the model the newest evidence, clamped, instead of
  // an empty job that claims completeness.
  if (keep.length === 0 && blocks.length > 0) {
    const newest = blocks.length - 1
    const room = budget - codePointLength(preamble) - 1
    if (room > 1) {
      keep.push(newest)
      const at = omittedSeqs.indexOf(blocks[newest].seq)
      if (at >= 0) omittedSeqs.splice(at, 1)
    }
  }
  keep.sort((left, right) => left - right)
  const body = keep.map((index) => blocks[index].text).join('\n')
  const assembled = body === '' ? preamble : `${preamble}\n${body}`
  const text = clampCodePoints(assembled, budget)
  const sorted = [...omittedSeqs].sort((left, right) => left - right)
  return {
    text,
    truncated: sorted.length > 0 || codePointLength(assembled) > budget,
    omitted:
      sorted.length === 0
        ? null
        : { seqs: sorted, fromSeq: sorted[0], toSeq: sorted[sorted.length - 1] },
  }
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** The session id a session-shaped value carries, or `null`. */
function sessionIdOf(session) {
  const id = session?.header?.id ?? session?.id
  return typeof id === 'string' && id !== '' ? id : null
}

/** The cwd a session-shaped value carries, mirroring `lib/hooks.js`. */
function cwdOf(session) {
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd()
}

/** The committed events of a session, optionally a half-open range. */
function eventsOf(session, from, to) {
  if (session === null || typeof session !== 'object') return []
  const snapshot =
    typeof session.snapshotEvents === 'function' ? session.snapshotEvents(from, to) : null
  if (Array.isArray(snapshot)) return snapshot
  return Array.isArray(session.events) ? session.events : []
}

/** The `turn/start` seq that opened the turn which `endSeq` closed. */
function turnBoundary(session, endSeq, turn) {
  let fromSeq = 0
  for (const event of eventsOf(session, 0, endSeq + 1)) {
    if (event?.type !== 'turn/start') continue
    if (!Number.isSafeInteger(event.seq) || event.seq > endSeq) continue
    if (turn !== null && event.data?.turn !== turn) continue
    fromSeq = event.seq
  }
  return fromSeq
}

/** The concatenated `text` parts of a message content array. */
function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (
      part !== null &&
      typeof part === 'object' &&
      part.type === 'text' &&
      typeof part.text === 'string'
    ) {
      parts.push(part.text)
    }
  }
  return parts.join('\n').trim()
}

/** Whether a message content array carries a tool call. */
function hasToolCall(content) {
  return (
    Array.isArray(content) &&
    content.some((part) => part !== null && typeof part === 'object' && part.type === 'tool-call')
  )
}

/**
 * Restrict a raw event slice to the events of its completed turns.
 *
 * A single turn's `[turn/start, turn/end]` slice contains nothing else, but a
 * **coalesced** range can span several turns — including an aborted or errored
 * one that happens to sit between two completed ones. Without this filter the
 * merged projection would absorb the aborted turn's user message, which
 * constraint 1 forbids. Every event that carries a `turn` must match its
 * window; a `user/message` (which may carry none) is placed by seq position.
 *
 * @param {object[]} events - the candidate events, already sliced to the range.
 * @returns {object[]} the subset inside a completed turn window.
 */
function completedTurnEvents(events) {
  const starts = new Map()
  const windows = []
  for (const event of events) {
    if (event.type === 'turn/start' && Number.isSafeInteger(event.data?.turn)) {
      starts.set(event.data.turn, event.seq)
      continue
    }
    if (!isCompletedTurnEnd(event) || !Number.isSafeInteger(event.data?.turn)) continue
    // Without a `turn/start` this event cannot be attributed to a turn: anchor
    // the window on the turn end itself rather than on seq 0, which would widen
    // it over earlier turns (and admit their turn-field-less user messages).
    const start = starts.has(event.data.turn) ? starts.get(event.data.turn) : event.seq
    windows.push({ turn: event.data.turn, start: Math.min(start, event.seq), end: event.seq })
  }
  return events.filter((event) => {
    const turn = event.data?.turn
    return windows.some(
      (window) =>
        event.seq >= window.start &&
        event.seq <= window.end &&
        (!Number.isSafeInteger(turn) || turn === window.turn),
    )
  })
}

/** The last recorded route, or `null` when the session has none. */
function routeOf(session) {
  if (
    session === null ||
    typeof session !== 'object' ||
    typeof session.requestContext !== 'function'
  )
    return null
  let context
  try {
    context = session.requestContext()
  } catch {
    return null
  }
  const provider = typeof context?.provider === 'string' ? context.provider.trim() : ''
  const model = typeof context?.model === 'string' ? context.model.trim() : ''
  return provider !== '' && model !== '' ? { provider, model } : null
}

/** The UUIDv4 project id of a `kind:'bound'` binding, or `null`. */
function boundProjectId(binding) {
  if (binding === null || typeof binding !== 'object' || Array.isArray(binding)) return null
  if (binding.kind !== undefined && binding.kind !== 'bound') return null
  return isUuidV4(binding.projectId) ? binding.projectId : null
}

/** Resolve the session cwd to a bound binding, or `null` for a refusal.
 *
 * A rejection is deliberately NOT caught here: the caller distinguishes a
 * stable refusal (no capture, keep the claim) from a transient failure (release
 * the claim so the next flush retries).
 */
async function resolveBound(resolveBinding, session) {
  if (typeof resolveBinding !== 'function') return null
  const resolution = await resolveBinding(cwdOf(session))
  return resolution !== null && typeof resolution === 'object' && resolution.kind === 'bound'
    ? resolution
    : null
}

// ---------------------------------------------------------------------------
// The queue policy
// ---------------------------------------------------------------------------

/**
 * The open job a new turn should extend: same session/project, not yet claimed
 * by the worker, and touched within the idle window.
 *
 * The most recently ended job wins, so a session that somehow accumulated more
 * than one open job still extends the newest one.
 */
function pickCoalescable(open, nowMs, idleMs) {
  let best
  for (const job of open) {
    if (!COALESCIBLE_STATES.has(job.state)) continue
    const updated = Date.parse(job.updatedAt)
    if (!Number.isFinite(updated) || nowMs - updated > idleMs) continue
    if (best === undefined || job.toSeq > best.toSeq) best = job
  }
  return best
}

/** Whether a turn-end seq is already covered by the floor or a known job. */
function isCovered(known, processed, sessionId, seq) {
  if (isProcessed(processed, seq)) return true
  for (const job of known.values()) {
    if (job.sessionId !== sessionId) continue
    if (job.fromSeq <= seq && job.toSeq >= seq) return true
  }
  return false
}

/** The deterministic, filesystem-safe id of a capture range. */
function makeJobId({ projectId, sessionId, fromSeq, toSeq }) {
  const digest = createHash('sha256')
    .update(`${projectId}\n${sessionId}\n${fromSeq}\n${toSeq}`, 'utf8')
    .digest('hex')
  return `job-${digest.slice(0, 32)}`
}

/** The effective `distill.maxInputChars`. */
function maxInputCharsOf(config) {
  const raw = config?.distill?.maxInputChars
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_INPUT_CHARS
}

/** The effective `captureIdleMs`. */
function idleMsOf(config) {
  const raw = config?.captureIdleMs
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_CAPTURE_IDLE_MS
}

/** The per-session claimed-seq set, created on first use. */
function claimsOf(claimed, sessionId) {
  let claims = claimed.get(sessionId)
  if (claims === undefined) {
    claims = new Set()
    claimed.set(sessionId, claims)
  }
  return claims
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** The code-point length of a string (the budget unit the spec counts in). */
function codePointLength(text) {
  return [...text].length
}

/** Clamp to a code-point budget, marking the cut. */
function clampCodePoints(text, max) {
  if (max <= 0) return ''
  const points = [...text]
  if (points.length <= max) return text
  if (max === 1) return '…'
  return `${points.slice(0, max - 1).join('')}…`
}

/** Call the best-effort log sink without letting it break the caller. */
function warnLine(warn, message) {
  try {
    if (typeof warn === 'function') warn(message)
  } catch {
    /* the host log is a diagnostic sink, never a control path */
  }
}

/** One clamped, single-line description of a thrown value. */
function describeError(error) {
  if (error === null || error === undefined) return 'unknown error'
  let message
  try {
    message =
      typeof error?.message === 'string' && error.message !== '' ? error.message : String(error)
  } catch {
    message = 'unprintable error'
  }
  const code = typeof error?.code === 'string' && error.code !== '' ? `${error.code}: ` : ''
  return `${code}${message}`.replace(/\s+/gu, ' ').trim().slice(0, 200)
}
