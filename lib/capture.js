import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'

import { blood } from './blood.js'
import {
  captureEvent,
  capturedTarget,
  forgetCapture,
  guardLegacyWrite,
  pinCapture,
  restoreCapture,
  verifyLegacyCapture,
  withCapturePolicy,
} from './context-capture.js'
import { saveCurationProposal, snapshotProposalSources } from './curation-proposals.js'
import { classifyResult, failureKind, projectResult, toolResultMessage } from './failure-streak.js'
import { enqueueChangedSource } from './curation-state.js'
import { recordDiagnostic } from './debug.js'
import { distillCandidates, distillSettings, runPendingJob } from './distill.js'
import { applyCandidate, MemoryError, readNoteById } from './memory.js'
import { applySemanticHabit, loadHabitContext } from './habit-store.js'
import { looksInjected, containsCredential } from './user-source.js'
import { requestIntent } from './recall-cues.js'
import { curationSourcesCurrent, retainedCurationOutput } from './habit-curation.js'
export { containsCredential }
import { captureDirectory, isCloudManagedVaultRoot, resolveVaultRoot } from './paths.js'
import { parseProjectRelativeDir, readRegistry } from './registry.js'
import { directModelRoute } from './config.js'
import { normalizeType } from './routing.js'
import { findTitleTwin } from './search.js'
import {
  CONTEXT_JOB_SCHEMA,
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

export const DEFAULT_MAX_INPUT_CHARS = 24000
export const DEFAULT_CAPTURE_IDLE_MS = 90000
export const DEFAULT_RETRY_BACKOFF_MS = 30_000
export const MAX_RETRY_BACKOFF_MS = 15 * 60_000
export const MAX_WORKER_WAIT_MS = 5 * 60_000
export const MIN_WORKER_WAIT_MS = 100
const COALESCIBLE_STATES = new Set(['pending', 'deferred'])
const STALE_CAPTURE = new Set([
  'capture-target-changed',
  'capture-policy-changed',
  'capture-route-changed',
  'context-changed',
  'no-binding',
  'unloaded',
])
const queueRuns = new Map()
const isObj = (v) => v !== null && typeof v === 'object'
const isAbsPath = (v) => typeof v === 'string' && v.trim() !== '' && isAbsolute(v)
const nonBlank = (v) => typeof v === 'string' && v !== ''
const errCode = (e) => (nonBlank(e?.code) ? e.code : undefined)
const outputStateOf = (job) =>
  job.output?.state === 'validated' || job.output?.state === 'raw-durable' ? job.output.state : null
const resolveNow = (clock) => {
  const v = typeof clock === 'function' ? Number(clock()) : Number(clock)
  return Number.isFinite(v) ? v : Date.now()
}
const diagJob = (ctx, scope, outcome, job, extra) =>
  recordDiagnostic(ctx.diagnostics, scope, {
    outcome,
    jobId: job.jobId,
    projectId: job.projectId,
    ...extra,
  })

function isCompletedTurnEnd(event) {
  if (!isObj(event) || event.type !== 'turn/end') return false
  const reason = event.data?.reason
  return reason === 'completed' || (isObj(reason) && reason.kind === 'completed')
}

export function isRootSession(session) {
  const header = session?.header
  if (!isObj(header)) return false
  if (nonBlank(header.parentSession) || header.origin === 'subagent' || header.delegationDepth > 0)
    return false
  return true
}

/** @param {object} [options] @returns {Promise<object|null>} */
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
  if (config?.autoCapture === false) return skip(onSkip, 'auto-capture-off')
  if (!isCompletedTurnEnd(event)) return skip(onSkip, 'not-turn-end')
  if (!isRootSession(session)) return skip(onSkip, 'not-root-session')
  const sessionId = sessionIdOf(session)
  if (sessionId === null) return skip(onSkip, 'no-session-id')
  const target = capturedTarget(binding)
  if (!target && binding?.areaId !== undefined) return skip(onSkip, 'no-capture-grant')
  const projectId = boundProjectId(binding)
  if (projectId === null && target?.kind !== 'library') return skip(onSkip, 'no-project-id')
  if (!isAbsPath(queueRoot)) throw new RangeError('queueRoot must be an absolute, non-blank path')
  const endSeq = Number.isSafeInteger(event.seq) ? event.seq : null
  if (endSeq === null) return skip(onSkip, 'no-end-seq')
  const turn = Number.isSafeInteger(event.data?.turn) ? event.data.turn : null
  const maxChars = maxInputCharsOf(config)
  const idleMs = idleMsOf(config)
  const nowMs = resolveNow(now)
  const nowIso = new Date(nowMs).toISOString()
  const fromSeq = turnBoundary(session, endSeq, turn)
  if (fromSeq === null || turn === null) return skip(onSkip, 'no-turn-start')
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
    if (isProcessed(records.get(sessionId) ?? null, endSeq))
      return skip(onSkip, 'already-processed')
    const open = jobs.filter(
      (job) =>
        job.sessionId === sessionId &&
        job.projectId === projectId &&
        job.areaId === (target ? binding.areaId : undefined),
    )
    const covering = open.find((job) => job.fromSeq <= fromSeq && job.toSeq >= endSeq)
    if (covering !== undefined) {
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
    // Re-projecting A..A could accidentally include an intervening B turn.
    const prior =
      coalesce && !target
        ? pickCoalescable(open, nowMs, idleMs, session, fromSeq, maxChars, route)
        : null
    const base = {
      jobId:
        prior?.jobId ??
        makeJobId({
          projectId,
          sessionId,
          fromSeq,
          toSeq: endSeq,
          areaId: target && binding.areaId,
        }),
      fromSeq: prior?.fromSeq ?? fromSeq,
      toSeq: endSeq,
      createdAt: prior?.createdAt ?? nowIso,
    }
    const projection = prior
      ? projectTurn(session, { ...base, sessionId, projectId, turn, maxChars })
      : own
    const job = {
      schema: target ? CONTEXT_JOB_SCHEMA : PENDING_SCHEMA,
      ...(target ? { target, areaId: binding.areaId } : {}),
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
      ...(route === null ? { deferredReason: 'no-route' } : {}),
    }
    let abandon
    if (target) {
      try {
        abandon = await pinCapture(binding, job, queueRoot, config)
      } catch {
        return skip(onSkip, 'capture-target-changed')
      }
    }
    try {
      await writeJobAtomic(queueRoot, job, { beforeRename })
    } catch (error) {
      if (abandon) await abandon().catch(() => {})
      throw error
    }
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

export async function recoverPending({ queueRoot, warn } = {}) {
  if (!isAbsPath(queueRoot)) return { jobs: [], recovered: 0, invalid: [] }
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
    const list = invalid.map((e) => `${e.file} (${e.reason})`).join(', ')
    warnLine(
      warn,
      `obsidian-mem: ${invalid.length} pending file(s) could not be read and were skipped: ${list}`,
    )
  }
  return { jobs, recovered: jobs.length, invalid }
}

function skip(onSkip, reason) {
  try {
    if (typeof onSkip === 'function') onSkip(reason)
  } catch {
    /* a diagnostic never changes an outcome */
  }
  return null
}

/** @param {object} [options] @returns {object} */
export function createCapture({
  queueRoot,
  config,
  resolveBinding,
  resolveCaptureBinding,
  warn,
  now,
  onEnqueued,
  diagnostics,
} = {}) {
  if (!isAbsPath(queueRoot)) throw new RangeError('createCapture needs an absolute queueRoot')
  const known = new Map()
  const claimed = new Map()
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
  async function captureTurn(session, event, checkpoint) {
    if (config?.autoCapture === false) return { status: 'skipped' }
    // The event handler is synchronous. Hold on to this turn's directory
    // before the first await, even if the host reuses a mutable header.
    const cwd = session?.header?.cwd
    const observedDirectory = resolveCaptureBinding && captureDirectory(cwd)
    const route = routeOf(session)
    event = captureEvent(event)
    session = {
      header: { ...session.header, id: sessionIdOf(session) },
      events: eventsOf(session, 0, event.seq + 1).map(captureEvent),
      requestContext: () => route,
    }
    await recover()
    const resolved =
      typeof resolveCaptureBinding === 'function'
        ? await resolveCaptureBinding(cwd, { checkpoint, observedDirectory })
        : await resolveBound(resolveBinding, session)
    if (resolved == null) {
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
  function claimCapture(claims, session, event, checkpoint = false) {
    const seq = event.seq
    claims.add(seq)
    return track(
      captureTurn(session, event, checkpoint).then(
        () => null,
        (error) => {
          claims.delete(seq)
          throw error
        },
      ),
    )
  }
  function sessionEvent(session, event) {
    if (!isCompletedTurnEnd(event) || !isRootSession(session)) return
    const id = sessionIdOf(session)
    const seq = event.seq
    if (id === null || !Number.isSafeInteger(seq)) return
    const claims = claimsOf(claimed, id)
    if (!claims.has(seq)) claimCapture(claims, session, event)
  }
  async function flush(session) {
    if (!isRootSession(session)) return
    const id = sessionIdOf(session)
    if (id === null) return
    await recover()
    const claims = claimsOf(claimed, id)
    const processed = (await readProcessedRecords(queueRoot)).records.get(id) ?? null
    const targets = []
    for (const event of eventsOf(session)) {
      if (!isCompletedTurnEnd(event)) continue
      const seq = event.seq
      if (!Number.isSafeInteger(seq) || claims.has(seq) || isCovered(known, processed, id, seq))
        continue
      claims.add(seq)
      targets.push(event)
    }
    for (const event of targets) await claimCapture(claims, session, event, true)
  }
  async function disposed(target) {
    const session = isObj(target) && target.session !== undefined ? target.session : target
    const id = sessionIdOf(session)
    if (id !== null) claimed.delete(id)
    await settle()
  }
  async function settle() {
    await recover()
    let guard = 0
    while (inflight.size > 0 && guard < 1000) {
      guard += 1
      await Promise.allSettled([...inflight])
    }
  }
  return { recover, sessionEvent, flush, disposed, settle, knownJobs: () => [...known.values()] }
}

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
 * @param {object} [options]
 * @returns {Promise<{completed: number, deferred: number, failed: number, results: object[], invalid: object[], nextDueAt: number|null}>}
 */
export async function processQueue(options = {}) {
  if (!isAbsPath(options?.queueRoot))
    throw new RangeError('processQueue needs an absolute queueRoot')
  return withQueueRun(options.queueRoot, () => runQueuePass(options))
}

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
  const dataRoot = nonBlank(options.dataRoot) ? options.dataRoot : dirname(resolve(queueRoot))
  const settings = distillSettings(config)
  const idleMs = Number.isSafeInteger(options.debounceMs)
    ? Math.max(0, options.debounceMs)
    : idleMsOf(config)
  const isStopped = typeof options.isStopped === 'function' ? options.isStopped : null
  const clock = options.now ?? Date.now
  const now = () => resolveNow(clock)
  const hook = (fn) => fn ?? null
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
    isStopped,
    captureAllowed: hook(options.captureAllowed),
    afterScan: hook(options.afterScan),
    beforePersist: hook(options.beforePersist),
    afterPersist: hook(options.afterPersist),
    beforeApply: hook(options.beforeApply),
    afterApply: hook(options.afterApply),
    beforeIndex: hook(options.beforeIndex),
    beforeReceipt: hook(options.beforeReceipt),
    beforeComplete: hook(options.beforeComplete),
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
  const pushNext = (due) => {
    if (Number.isFinite(due))
      summary.nextDueAt = summary.nextDueAt === null ? due : Math.min(summary.nextDueAt, due)
  }
  for (const job of jobs) {
    if (signal?.aborted === true) {
      summary.deferred += 1
      results.push({ jobId: job.jobId, status: 'deferred', reason: 'aborted' })
      continue
    }
    if (isStopped !== null && isStopped() === true) {
      summary.deferred += 1
      results.push({ jobId: job.jobId, status: 'deferred', reason: 'unloaded' })
      continue
    }
    if (job.state === 'failed') {
      summary.failed += 1
      results.push({ jobId: job.jobId, status: 'failed', reason: job.lastError?.code ?? 'failed' })
      continue
    }
    const dueAt = dueAtOf(job, idleMs)
    if (dueAt > now()) {
      summary.deferred += 1
      results.push({
        jobId: job.jobId,
        status: 'deferred',
        reason: job.output == null && (job.attempts ?? 0) === 0 ? 'debounce' : 'backoff',
        dueAt: new Date(dueAt).toISOString(),
      })
      pushNext(dueAt)
      continue
    }
    if (job.origin === 'habit-curation' && !job.route && !job.requireExplicitRoute) {
      const route = jobs.find(
        (j) =>
          !j.target && j.projectId === job.projectId && j.origin !== 'habit-curation' && j.route,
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
    pushNext(outcome.dueAt)
    results.push(outcome)
  }
  return summary
}

function dueAtOf(job, idleMs) {
  if (STALE_CAPTURE.has(job.deferredReason)) return 0
  const next = typeof job.nextAttemptAt === 'string' ? Date.parse(job.nextAttemptAt) : Number.NaN
  if (Number.isFinite(next)) return Math.max(next, 0)
  if (
    job.output == null &&
    (job.attempts ?? 0) === 0 &&
    typeof job.retriedAt !== 'string' &&
    COALESCIBLE_STATES.has(job.state)
  ) {
    const updated = Date.parse(typeof job.updatedAt === 'string' ? job.updatedAt : job.createdAt)
    if (Number.isFinite(updated)) return Math.max(0, updated + idleMs)
  }
  return 0
}

async function runOneJob(context, job) {
  let binding
  try {
    context = await withCapturePolicy(job, context)
    if (job.target) binding = await restoreCapture(job, context)
    else {
      binding =
        typeof context.resolveBinding === 'function'
          ? await context.resolveBinding(job)
          : await resolveRegisteredProject({
              projectId: job.projectId,
              config: context.config,
              home: context.home,
            })
    }
  } catch (error) {
    return failJob(context, job, error)
  }
  if (binding == null || (!job.target && binding.projectId !== job.projectId))
    return deferCapture(context, job, 'no-binding')
  return attemptJob(context, job, binding)
}

async function attemptJob(context, job, binding) {
  if (!(await curationSourcesCurrent(binding, job, { home: context.home }))) {
    await applyOutcome(context, job, binding, { items: [] }, { validated: null })
    return { jobId: job.jobId, status: 'completed', reason: 'curation-source-changed' }
  }
  await markJob(
    job.jobId,
    { state: 'distilling', deferredReason: null },
    { queueRoot: context.queueRoot },
  )
  let outcome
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
        // Advisory only.
      }
    }
    if (job.target) await binding.check()
    else await verifyLegacyCapture(job, context)
    if (!job.output && context.isStopped?.()) return deferCapture(context, job, 'unloaded')
    outcome = await runPendingJob(job, {
      llm: context.llm,
      config: context.settings,
      signal: context.signal,
      habitContext,
      beforeDispatch: async () => {
        if (job.target) await binding.check()
        else await verifyLegacyCapture(job, context)
        if (context.isStopped?.()) throw Object.assign(new Error('unloaded'), { code: 'unloaded' })
      },
      persistOutput: async (jobId, output) => {
        if (context.beforePersist !== null) context.beforePersist(jobId, output)
        if (job.target) await binding.check(output)
        else await verifyLegacyCapture(job, context)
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
    diagJob(context, 'distill', 'deferred', job, {
      code: outcome.reason,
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

async function auditRefusals(context, job, outcome, barrierState) {
  const persisted =
    barrierState.validated?.output ?? (job.output?.state === 'validated' ? job.output : null)
  if (persisted !== null && Array.isArray(persisted.refused)) return persisted.refused
  const fresh = Array.isArray(outcome?.refused) ? outcome.refused : []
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

async function applyOutcome(context, job, binding, outcome, barrierState) {
  const { queueRoot, settings, writeMemory } = context
  if (!(await curationSourcesCurrent(binding, job, { home: context.home }))) {
    outcome = retainedCurationOutput(job)
  }
  const items = Array.isArray(outcome?.items) ? outcome.items : []
  const at = new Date(context.now()).toISOString()
  const refused = await auditRefusals(context, job, outcome, barrierState)
  const header = {
    jobId: job.jobId,
    projectId: job.projectId,
    ...(job.target ? { areaId: job.areaId } : {}),
    sessionId: job.sessionId,
    toSeq: job.toSeq,
    attempts: job.attempts ?? 0,
    at,
    dryRun: settings.dryRun === true,
    refused,
    refusedCount: refused === null ? null : refused.length,
    usage: outcome?.usage ?? null,
    durationMs: Number.isFinite(outcome?.durationMs) ? outcome.durationMs : null,
  }
  if (header.dryRun || items.length === 0) {
    const receipt = {
      ...header,
      result: items.length === 0 ? 'no-memory' : 'dry-run',
      items: items.map(previewItem),
      index: 'none',
    }
    diagJob(context, 'distill', receipt.result, job, {
      attempts: header.attempts,
      ms: boundedMs(header.durationMs),
    })
    await completeJob(context, job, receipt)
    return { jobId: job.jobId, status: 'completed', result: receipt.result }
  }
  if (job.target) binding = await binding.prepare()
  else binding = guardLegacyWrite(binding, job, context)
  await markJob(job.jobId, { state: 'applying' }, { queueRoot })
  const applied = Array.isArray(job.appliedItems) ? [...job.appliedItems] : []
  const committed = []
  const views = []
  let indexState = 'none'
  for (let position = 0; position < items.length; position += 1) {
    let item = items[position]
    if (
      context.limitToSource &&
      (item.supersedesId || item.semanticHabit || item.tags?.includes('user-habit'))
    ) {
      item = { ...item, inbox: true, supersedesId: null, semanticHabit: false }
    }
    const already = applied.find((entry) => entry.idempotencyKey === item.idempotencyKey)
    if (already !== undefined) {
      views.push({
        ...previewItem(item),
        id: already.id ?? null,
        path: already.path ?? null,
        proposalId: already.proposalId ?? null,
        skipped: true,
      })
      continue
    }
    if (context.beforeApply !== null) context.beforeApply(binding, job, item, position)
    if (!job.target) await verifyLegacyCapture(job, context)
    const writeDeps = {
      dataRoot: context.dataRoot,
      home: context.home,
      now: new Date(context.now()),
      afterScan: context.afterScan,
      ...(job.origin === 'habit-curation'
        ? { expectedSourceHashes: job.allowedEvents.map(({ path, hash }) => ({ path, hash })) }
        : {}),
      findDuplicate: context.limitToSource ? null : duplicateLookup(context),
      propose: context.limitToSource ? null : proposalSeam(context),
    }
    const written =
      item.semanticHabit === true
        ? await applySemanticHabit(binding, job, item, {
            ...writeDeps,
            write: (b, j, candidate) => writeMemory(b, j, candidate, writeDeps),
            read: (id) => readNoteById(binding, id, writeDeps),
          })
        : await writeMemory(binding, job, item, writeDeps)
    if (written?.skipped === true) diagJob(context, 'distill', 'duplicate', job)
    if (written?.review === true) diagJob(context, 'distill', 'review', job)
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
        if (handle != null && typeof handle.refresh === 'function') await handle.refresh()
        if (indexState !== 'failed') indexState = 'refreshed'
      } catch (error) {
        indexState = 'failed'
        diagJob(context, 'index', 'refresh-failed', job, { code: errCode(error) })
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
    if (nonBlank(written?.path)) committed.push(written.path)
  }
  if (!context.limitToSource) {
    await verifyLegacyCapture(job, context)
    await notifyCuration(context, binding, job, committed)
  }
  const receipt = { ...header, result: 'applied', items: views, index: indexState }
  diagJob(context, 'distill', 'applied', job, {
    attempts: header.attempts,
    ms: boundedMs(header.durationMs),
  })
  if (indexState !== 'failed') diagJob(context, 'index', indexState, job)
  await completeJob(context, job, receipt)
  return { jobId: job.jobId, status: 'completed', result: 'applied' }
}

async function notifyCuration(context, binding, job, committed) {
  if (committed.length === 0 || context.config?.autoCurate === false) return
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
      if (hint.dropped > 0) droppedHints += hint.dropped
    } catch (error) {
      reportCurationCallbackFailure(context, binding, error)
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
      const answer = context.onCurationCompleted(binding, changed, { ...context, route: job.route })
      if (answer !== null && typeof answer?.then === 'function') {
        answer.then(undefined, (error) => reportCurationCallbackFailure(context, binding, error))
      }
    } catch (error) {
      reportCurationCallbackFailure(context, binding, error)
    }
  }
}

function reportCurationCallbackFailure(context, binding, error) {
  recordDiagnostic(context.diagnostics, 'curation', {
    outcome: 'failed',
    code: errCode(error),
    projectId: binding.projectId,
  })
}

function duplicateLookup(context) {
  if (typeof context.index !== 'function') return null
  return async (binding, item) => {
    if (typeof item?.title !== 'string' || item.title.trim() === '') return null
    try {
      const handle = await context.index(binding)
      if (
        handle == null ||
        typeof handle.search !== 'function' ||
        typeof handle.waitReady !== 'function'
      )
        return null
      return await findTitleTwin(handle, { title: item.title, type: normalizeType(item.type) })
    } catch (error) {
      recordDiagnostic(context.diagnostics, 'distill', {
        outcome: 'duplicate-check-failed',
        code: errCode(error),
      })
      return null
    }
  }
}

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
  diagJob(context, 'job', 'completed', job, { attempts: job.attempts ?? 0 })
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
  if (job.target)
    await forgetCapture(job, context).catch(() => {
      warnLine(context.warn, 'obsidian-mem: could not remove a completed capture locator')
    })
}

// A missing owner or permission needs a new wake-up, not a retry timer.
async function deferCapture(context, job, reason) {
  await markJob(
    job.jobId,
    { state: outputStateOf(job) ?? 'deferred', deferredReason: reason, nextAttemptAt: null },
    { queueRoot: context.queueRoot },
  )
  diagJob(context, 'job', 'deferred', job, { code: reason })
  return { jobId: job.jobId, status: 'deferred', reason }
}

async function failJob(context, job, error) {
  if (
    error?.code === 'unloaded' ||
    error?.code === 'capture-policy-changed' ||
    (job.target && STALE_CAPTURE.has(error?.code))
  )
    return deferCapture(context, job, error.code)
  let current = job
  try {
    current =
      (await readPendingJobs(context.queueRoot)).jobs.find((entry) => entry.jobId === job.jobId) ??
      job
  } catch {
    /* keep in-memory job */
  }
  const attempts = (current.attempts ?? 0) + 1
  const code = errCode(error) ?? (nonBlank(error?.name) ? error.name : 'error')
  const at = new Date(context.now()).toISOString()
  const message = job.target ? code : describeError(error)
  const patch = { attempts, lastError: { code, message, at } }
  if (attempts >= context.maxAttempts) {
    Object.assign(patch, { state: 'failed', failedAt: at, nextAttemptAt: null })
    warnLine(
      context.warn,
      `obsidian-mem: pending job ${job.jobId} failed permanently after ${attempts} attempt(s) (${code}): ${message}`,
    )
    diagJob(context, 'job', 'failed', job, { code, attempts })
    await markJob(job.jobId, patch, { queueRoot: context.queueRoot })
    return { jobId: job.jobId, status: 'failed', reason: code, attempts }
  }
  const delay = Math.min(context.maxBackoffMs, context.retryBackoffMs * 2 ** (attempts - 1))
  const dueAt = context.now() + delay
  patch.state = outputStateOf(current) ?? 'pending'
  patch.nextAttemptAt = new Date(dueAt).toISOString()
  warnLine(
    context.warn,
    `obsidian-mem: pending job ${job.jobId} attempt ${attempts} failed (${code}); next attempt in ${delay} ms`,
  )
  diagJob(context, 'job', 'retry', job, { code, attempts })
  await markJob(job.jobId, patch, { queueRoot: context.queueRoot })
  return { jobId: job.jobId, status: 'retry', reason: code, attempts, dueAt }
}

function boundedMs(value) {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

async function resolveRegisteredProject({ projectId, config, home = homedir() } = {}) {
  if (!nonBlank(projectId)) return null
  const vault = await resolveVaultRoot(config?.vaultPath, { home })
  if (await isCloudManagedVaultRoot(vault.root, { home })) {
    throw new MemoryError(
      'vault-cloud-managed',
      `the vault at ${vault.root} is under a cloud-managed directory; obsidian-mem refuses to apply captured memories there`,
    )
  }
  const row = (await readRegistry(vault.root)).byId.get(projectId)
  const shape = row ? parseProjectRelativeDir(row.dir) : null
  if (!row || !shape) return null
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

export async function retryJob(jobId, { queueRoot = defaultQueueRoot() } = {}) {
  const job = (await readPendingJobs(queueRoot)).jobs.find((entry) => entry.jobId === jobId)
  if (job === undefined) return null
  if (job.state !== 'failed') {
    throw new PendingError(
      'retry-not-failed',
      `the pending job ${jobId} is ${job.state}, not failed; retryJob only requeues a job that exhausted its attempts`,
    )
  }
  return markJob(
    jobId,
    {
      state: outputStateOf(job) ?? 'pending',
      attempts: 0,
      nextAttemptAt: null,
      failedAt: null,
      retriedAt: new Date().toISOString(),
      previousAttempts: job.attempts ?? 0,
    },
    { queueRoot },
  )
}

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
 * @param {object} [options]
 * @returns {{start: Function, kick: Function, setOnCurationCompleted: Function, pass: Function, stop: Function, abort: Function, isRunning: Function}}
 */
export function createQueueWorker(options = {}) {
  const { getLlm, warn, now = Date.now, onCurationCompleted, ...rest } = options
  let curationCallback = typeof onCurationCompleted === 'function' ? onCurationCompleted : null
  let stopped = false
  let timer = null
  let running = null
  const controller = new AbortController()
  const clock = () => resolveNow(now)
  function halt() {
    stopped = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  function schedule(dueAt) {
    if (stopped) return
    const delay = Math.min(Math.max(MIN_WORKER_WAIT_MS, dueAt - clock()), MAX_WORKER_WAIT_MS)
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void pass()
    }, delay)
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
    setOnCurationCompleted(handler) {
      curationCallback = typeof handler === 'function' ? handler : null
    },
    pass,
    stop: halt,
    abort() {
      halt()
      controller.abort()
    },
    isRunning: () => running !== null,
  }
}

function projectTurn(session, { fromSeq, toSeq, sessionId, projectId, turn, maxChars }) {
  const events = completedTurnEvents(
    eventsOf(session, fromSeq, toSeq + 1).filter(
      (event) => Number.isSafeInteger(event?.seq) && event.seq >= fromSeq && event.seq <= toSeq,
    ),
  )
  const allowed = []
  const segments = []
  let credentialSkips = 0
  let userMessages = 0
  let finalSeq = null
  const toolNames = new Map()
  const nestedRoots = new Set()
  for (const event of events) {
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content
      if (!hasToolCall(content) && textOfContent(content) !== '') finalSeq = event.seq
    } else if (event.type === 'tool/call' && typeof event.data?.callId === 'string') {
      toolNames.set(event.data.callId, event.data.name)
    } else if (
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
      if (event.data?.source?.kind !== 'user') continue
      const body = textOfContent(event.data?.content)
      if (body === '' || looksInjected(body)) continue
      userMessages += 1
      if (containsCredential(body)) {
        credentialSkips += 1
        continue
      }
      allowed.push({ kind: 'user', seq, source: 'user' })
      segments.push({ kind: 'user', seq, header: `--- user (seq ${seq}) ---`, text: body })
    } else if (event.type === 'assistant/message' && seq === finalSeq) {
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
    } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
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
      const classification = projectResult(data, name ?? '')
      if (classification === 'refused') continue
      const ok = classification !== 'hard'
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

function buildSafeInput({ sessionId, projectId, turn, fromSeq, toSeq, segments, maxChars }) {
  const preamble = `[obsidian-mem pending] session=${sessionId} project=${projectId} turn=${turn ?? '?'} seq ${fromSeq}-${toSeq}`
  const budget = Number.isSafeInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_MAX_INPUT_CHARS
  const blocks = segments.map((s) => ({ seq: s.seq, text: `${s.header}\n${s.text}`.trimEnd() }))
  const { keep, omit, clipped } = blood('capture_window', {
    header: codePointLength(preamble),
    budget,
    costs: blocks.map((block) => codePointLength(block.text)),
  })
  const body = keep.map((i) => blocks[i].text).join('\n')
  const assembled = body === '' ? preamble : `${preamble}\n${body}`
  const sorted = omit.map((i) => blocks[i].seq).sort((a, b) => a - b)
  return {
    text: clampCodePoints(assembled, budget),
    truncated: clipped,
    omitted:
      sorted.length === 0
        ? null
        : { seqs: sorted, fromSeq: sorted[0], toSeq: sorted[sorted.length - 1] },
  }
}

function sessionIdOf(session) {
  const id = session?.header?.id ?? session?.id
  return nonBlank(id) ? id : null
}

function cwdOf(session) {
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : process.cwd()
}

function eventsOf(session, from, to) {
  if (!isObj(session)) return []
  const snapshot =
    typeof session.snapshotEvents === 'function' ? session.snapshotEvents(from, to) : null
  if (Array.isArray(snapshot)) return snapshot
  return Array.isArray(session.events) ? session.events : []
}

function turnBoundary(session, endSeq, turn) {
  let fromSeq = null
  for (const event of eventsOf(session, 0, endSeq + 1)) {
    if (!Number.isSafeInteger(event?.seq) || event.seq >= endSeq) continue
    if (event.type === 'turn/end') fromSeq = null
    if (event.type === 'turn/start') fromSeq = event.data?.turn === turn ? event.seq : null
  }
  return fromSeq
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((p) => isObj(p) && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim()
}

function hasToolCall(content) {
  return Array.isArray(content) && content.some((p) => isObj(p) && p.type === 'tool-call')
}

// Project only closed, non-overlapping root turns. Reapply storage
// refusals on every replay: an idle job can span a previously skipped turn.
// Roll back the open suffix in O(1) instead of searching each time window.
function completedTurnEvents(events) {
  const selected = []
  let turn = null
  let offset = 0
  for (const event of events) {
    const n = event.data?.turn
    if (event.type === 'turn/start') {
      selected.length = offset
      turn = Number.isSafeInteger(n) ? n : null
    }
    if (turn === null) continue
    if (event.type === 'turn/end') {
      if (n === turn && isCompletedTurnEnd(event)) offset = selected.length
      turn = null
    } else if (
      event.type === 'user/message' &&
      event.data?.source?.kind === 'user' &&
      requestIntent(textOfContent(event.data.content)).declinesStorage
    ) {
      turn = null
    } else if (!Number.isSafeInteger(n) || n === turn) selected.push(event)
  }
  selected.length = offset
  return selected
}

function routeOf(session) {
  try {
    return directModelRoute(session?.requestContext?.()) ?? null
  } catch {
    return null
  }
}

/** Snapshot the model with the host identity that owns it before any asynchronous handoff.
 * @param {Function} getSession @param {object} config @param {boolean} [useRoute] */
export function curationSource(getSession, config, useRoute = true) {
  const session = getSession()
  const { id, cwd } = session?.header ?? {}
  const directory = captureDirectory(cwd, true)
  const root = isRootSession(session)
  const eligible =
    useRoute &&
    root &&
    id &&
    cwd &&
    config?.distill?.transport !== 'http' &&
    config?.autoCapture !== false
  const live = () =>
    getSession() === session &&
    session?.header?.id === id &&
    session?.header?.cwd === cwd &&
    isRootSession(session) === root &&
    captureDirectory(cwd, true) === directory
  // Only an absent session permits a previously observed project route.
  // A present session with no verifiable model must wait for an override.
  return { route: eligible ? routeOf(session) : session ? null : undefined, live }
}

function boundProjectId(binding) {
  if (!isObj(binding) || Array.isArray(binding)) return null
  if (binding.kind !== undefined && binding.kind !== 'bound') return null
  return isUuidV4(binding.projectId) ? binding.projectId : null
}

async function resolveBound(resolveBinding, session) {
  if (typeof resolveBinding !== 'function') return null
  const resolution = await resolveBinding(cwdOf(session))
  return isObj(resolution) && resolution.kind === 'bound' ? resolution : null
}

function pickCoalescable(open, nowMs, idleMs, session, fromSeq, maxChars, route) {
  const index = blood('merge_target', {
    start: fromSeq,
    idle: idleMs,
    open: open.map((job) => ({
      edge: job.toSeq,
      age: nowMs - Date.parse(job.updatedAt),
      waiting: COALESCIBLE_STATES.has(job.state),
      truncated: !!job.truncated || job.omitted != null,
      output: !!job.output,
      started: !!(job.attempts || job.appliedItems?.length || job.retriedAt),
      stale: STALE_CAPTURE.has(job.deferredReason),
      route: job.route?.provider === route?.provider && job.route?.model === route?.model,
    })),
  })
  if (index === null) return
  const best = open[index]
  // A reused session log must still reproduce the authorized projection.
  const prior = eventsOf(session, best.toSeq, best.toSeq + 1).find((e) => e.seq === best.toSeq)
  if (!isCompletedTurnEnd(prior)) return
  const saved = projectTurn(session, { ...best, turn: prior.data.turn, maxChars })
  if (
    saved.safeInput.truncated ||
    saved.safeInput.text !== best.safeInput ||
    JSON.stringify(saved.allowed) !== JSON.stringify(best.allowedEvents)
  )
    return
  if (best.toSeq + 1 === fromSeq) return best
  // An aborted turn is never projected. A completed one, even when it
  // produced no job, is a hard boundary. Missing evidence is a gap too.
  let expected = best.toSeq + 1
  for (const event of eventsOf(session, expected, fromSeq)) {
    if (event.seq <= best.toSeq || event.seq >= fromSeq) continue
    if (event.seq !== expected++ || isCompletedTurnEnd(event)) return
  }
  return expected === fromSeq ? best : undefined
}

function isCovered(known, processed, sessionId, seq) {
  if (isProcessed(processed, seq)) return true
  for (const job of known.values()) {
    if (job.sessionId === sessionId && job.fromSeq <= seq && job.toSeq >= seq) return true
  }
  return false
}

function makeJobId({ projectId, sessionId, fromSeq, toSeq, areaId }) {
  if (areaId)
    return (
      'ctx2-' +
      createHash('sha256')
        .update(JSON.stringify([projectId, areaId, sessionId, fromSeq, toSeq]))
        .digest('hex')
        .slice(0, 32)
    )
  return `job-${createHash('sha256').update(`${projectId}\n${sessionId}\n${fromSeq}\n${toSeq}`, 'utf8').digest('hex').slice(0, 32)}`
}

function maxInputCharsOf(config) {
  const raw = config?.distill?.maxInputChars
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_INPUT_CHARS
}

function idleMsOf(config) {
  const raw = config?.captureIdleMs
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : DEFAULT_CAPTURE_IDLE_MS
}

function claimsOf(claimed, sessionId) {
  let claims = claimed.get(sessionId)
  if (claims === undefined) {
    claims = new Set()
    claimed.set(sessionId, claims)
  }
  return claims
}

function codePointLength(text) {
  return [...text].length
}

function clampCodePoints(text, max) {
  if (max <= 0) return ''
  const points = [...text]
  if (points.length <= max) return text
  return max === 1 ? '…' : `${points.slice(0, max - 1).join('')}…`
}

function warnLine(warn, message) {
  try {
    if (typeof warn === 'function') warn(message)
  } catch {
    /* ignore sink errors */
  }
}

function describeError(error) {
  if (error == null) return 'unknown error'
  let message
  try {
    message = nonBlank(error?.message) ? error.message : String(error)
  } catch {
    message = 'unprintable error'
  }
  const code = nonBlank(error?.code) ? `${error.code}: ` : ''
  return `${code}${message}`.replace(/\s+/gu, ' ').trim().slice(0, 200)
}
