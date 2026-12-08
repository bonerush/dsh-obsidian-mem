// @ts-check
// Shared host-agnostic brief/delta/continuation/hint/recall planner (DSH, Antigravity, Codex).
import { DEFAULT_BRIEF_BUDGET_CHARS, coverageFooterField } from './brief-coverage.js'
import { advanceConventionCursor } from './convention-rotation.js'
import { recordDiagnostic } from './debug.js'
import { DELIVERY_PRODUCER_KIND, ackDelivery, discardDeliveryReceipt } from './delivery-state.js'
import { queryForFailure } from './failure-streak.js'
import { bindHintWithin } from './init-hint.js'
import { promptRecall } from './prompt-recall.js'
import { sha256Hex } from './routing.js'
import {
  SESSION_STATE_MAX_HASHES,
  briefMarkerHashes,
  emptyBriefState,
  readSessionState,
  saveSessionState,
} from './session-state.js'

/** Maximum number of hot version hashes retained per session snapshot. */
export const MAX_SENT_HASHES = SESSION_STATE_MAX_HASHES

const str = (v) => (typeof v === 'string' && v !== '' ? v : null)
const posInt = (v, fb) => (Number.isSafeInteger(v) && v > 0 ? v : fb)
const homeOpt = (home) => (typeof home === 'string' ? { home } : {})

/** Count Unicode code points in `text`. @param {unknown} text @returns {number} */
export const codePointLength = (text) => (typeof text === 'string' ? [...text].length : 0)
/** Configured per-session injection budget in code points. @param {Record<string, any>|null|undefined} config @returns {number} */
export const budgetOf = (config) => posInt(config?.briefBudgetChars, DEFAULT_BRIEF_BUDGET_CHARS)
/** Whether `text` is non-empty and fits within `briefBudgetChars`. @param {unknown} text @param {Record<string, any>|null|undefined} config @returns {boolean} */
export const fitsBriefBudget = (text, config) => fitsRemainingBudget(text, config, 0)
/** Whether `text` fits in remaining budget after `spent` code points. @param {unknown} text @param {Record<string, any>|null|undefined} config @param {number} [spent] @returns {boolean} */
export const fitsRemainingBudget = (text, config, spent = 0) =>
  typeof text === 'string' &&
  text.length > 0 &&
  codePointLength(text) <= Math.max(0, budgetOf(config) - spent)
/** Whether a composed brief answer carries non-blank text safe to inject. @param {unknown} brief @returns {boolean} */
export const usableBrief = (brief) =>
  Boolean(
    brief &&
    typeof brief === 'object' &&
    typeof (/** @type {any} */ (brief).text) === 'string' &&
    /** @type {any} */ (brief).text.trim() !== '',
  )

/** One-line abstention notice emitted when a real search had zero accepted hits. @param {number} [hits] @returns {string} */
export function missNotice(hits) {
  const n = Number.isInteger(hits) && hits > 0 ? `（已检索候选 ${hits} 条）` : ''
  return `未在项目记忆中检索到与本条消息直接相关的内容${n}；若问题依赖项目历史，请先用 mem_search 再回答，不要凭印象猜测。`
}

/** Brief footer coverage summary for diagnostics. @param {any} coverage @returns {string|undefined} */
export const coverageFieldOf = (coverage) =>
  coverage && typeof coverage === 'object' && Array.isArray(coverage.sections)
    ? (coverageFooterField(coverage) ?? undefined)
    : undefined

/** Blank persisted brief observation snapshot. @returns {any} */
export const emptyBriefSnapshot = () => emptyBriefState()

function normalizeHashList(source) {
  const items = source instanceof Set ? [...source] : Array.isArray(source) ? source : []
  /** @type {string[]} */
  const out = []
  for (const x of items) if (typeof x === 'string' && x !== '' && !out.includes(x)) out.push(x)
  return out.slice(-MAX_SENT_HASHES)
}

/** Normalize an array or `Set` snapshot from in-memory or persisted session state. @param {any} [raw] @returns {any} */
export function normalizeBriefSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return emptyBriefSnapshot()
  return {
    sentFull: raw.sentFull === true,
    lastHotHash: typeof raw.lastHotHash === 'string' ? raw.lastHotHash : null,
    lastHotItems: Array.isArray(raw.lastHotItems) ? [...raw.lastHotItems] : [],
    sentHotHashes: normalizeHashList(raw.sentHotHashes),
    heldTruncatedHashes: normalizeHashList(raw.heldTruncatedHashes),
    lastFullHash: typeof raw.lastFullHash === 'string' ? raw.lastFullHash : null,
    lastBriefHash: typeof raw.lastBriefHash === 'string' ? raw.lastBriefHash : null,
  }
}

/** Append a hash to a bounded unique string list. @param {unknown} list @param {unknown} hash @returns {string[]} */
export function appendUniqueHash(list, hash) {
  const next = normalizeHashList(list)
  if (typeof hash === 'string' && hash !== '' && !next.includes(hash)) next.push(hash)
  return next.slice(-MAX_SENT_HASHES)
}

/** Record a hash in a live `Set`, evicting oldest entries beyond `MAX_SENT_HASHES`. @param {Set<string>} set @param {unknown} hash @returns {void} */
export function rememberSentHash(set, hash) {
  if (!(set instanceof Set) || typeof hash !== 'string' || hash === '') return
  set.add(hash)
  while (set.size > MAX_SENT_HASHES) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/** Apply one committed `full` or `delta` update onto a brief snapshot. @param {any} snapshot @param {{kind: 'full'|'delta', text: string, hotHash?: string|null, hotItems?: any[], complete?: boolean, fullHash?: string|null, briefHash?: string|null}} update @returns {any} */
export function applyBriefSnapshot(snapshot, update) {
  const prev = normalizeBriefSnapshot(snapshot),
    complete = update.complete === true,
    isFull = update.kind === 'full'
  const hotHash = typeof update.hotHash === 'string' ? update.hotHash : null
  const hotItems = Array.isArray(update.hotItems) ? [...update.hotItems] : []
  const computed = sha256Hex(update.text)
  const fullHash = isFull ? (str(update.fullHash) ?? computed) : prev.lastFullHash
  const briefHash = isFull ? fullHash : (str(update.briefHash) ?? computed)
  const hold = !complete && (!isFull || hotHash !== null)
  return {
    sentFull: isFull ? true : prev.sentFull,
    lastHotHash: complete ? hotHash : prev.lastHotHash,
    lastHotItems: complete ? hotItems : prev.lastHotItems,
    sentHotHashes: complete ? appendUniqueHash(prev.sentHotHashes, hotHash) : prev.sentHotHashes,
    heldTruncatedHashes: hold
      ? appendUniqueHash(prev.heldTruncatedHashes, hotHash)
      : prev.heldTruncatedHashes,
    lastFullHash: fullHash,
    lastBriefHash: briefHash,
  }
}

/** Build delivery-tracking context for `buildBrief`, or `null` when storage/key absent. @param {{dataRoot?: string|null, sessionKey?: string|null, epoch?: number, turn?: number, home?: string}} [o] @returns {{dataRoot: string, sessionKey: string, epoch: number, turn: number, home?: string}|null} */
export function buildDeliveryContext(o = {}) {
  if (!str(o.dataRoot) || !str(o.sessionKey)) return null
  return {
    dataRoot: /** @type {string} */ (o.dataRoot),
    sessionKey: /** @type {string} */ (o.sessionKey),
    epoch: posInt(o.epoch, 1),
    turn:
      Number.isSafeInteger(o.turn) && /** @type {number} */ (o.turn) >= 0
        ? /** @type {number} */ (o.turn)
        : 0,
    ...homeOpt(o.home),
  }
}

/** Acknowledge a prepared delivery receipt and advance any attached convention rotation cursor. @param {Record<string, any>} o @returns {Promise<any>} */
export async function ackPreparedDelivery(o) {
  const producerKind = o.producerKind ?? DELIVERY_PRODUCER_KIND
  const hash = str(o.messageHash) ?? str(o.deliveryReport?.receipt?.messageHash)
  if (!o.binding || !str(o.dataRoot) || !str(o.sessionKey) || !hash) return null
  const run = async () => {
    const acked = await ackDelivery({
      binding: o.binding,
      dataRoot: o.dataRoot,
      sessionKey: o.sessionKey,
      epoch: posInt(o.epoch, 1),
      messageHash: hash,
      proof: o.proof ?? { kind: 'session-event', verified: true, sourceKind: producerKind },
      producerKind,
      ...homeOpt(o.home),
    })
    const rot = acked?.rotation
    if (
      acked?.acknowledged === true &&
      rot &&
      typeof rot === 'object' &&
      typeof rot.revision === 'number'
    ) {
      await advanceConventionCursor({
        binding: o.binding,
        dataRoot: o.dataRoot,
        expectedRevision: rot.revision,
        fingerprint: rot.fingerprint,
        anchorHash: rot.anchorHash,
        ...homeOpt(o.home),
      })
    }
    return acked
  }
  if (!o.failOpen) return run()
  try {
    return await run()
  } catch {
    return null
  }
}

/** Remove pending receipt for a discarded brief (fail-open). @param {Record<string, any>} o @returns {Promise<void>} */
export async function discardPreparedDelivery(o) {
  const hash = o.deliveryReport?.receipt?.messageHash,
    d = buildDeliveryContext(o)
  if (!str(hash) || !d || !o.binding) return
  try {
    await discardDeliveryReceipt({
      binding: o.binding,
      dataRoot: d.dataRoot,
      sessionKey: d.sessionKey,
      epoch: d.epoch,
      messageHash: hash,
      ...homeOpt(d.home),
    })
  } catch {
    /* expired pending receipts never emit stale data */
  }
}

/** Plan the one-shot unbound-session bind hint within brief budget. @param {Record<string, any>} o @returns {{text: string, diagnostic: {outcome: 'hint-only', code: 'bind-hint'}}|null} */
export function planBindHint(o) {
  const {
    config,
    resolution,
    hasSessionCwd = true,
    alreadyChecked = false,
    alreadySent = false,
  } = o
  if (alreadyChecked || alreadySent || !hasSessionCwd || config?.bindHint === false) return null
  const max = budgetOf(config),
    text = max <= 0 ? null : bindHintWithin(resolution, max)
  return text === null ? null : { text, diagnostic: { outcome: 'hint-only', code: 'bind-hint' } }
}

/** Run `lintHint` once and accept it only when it fits remaining budget. @param {Record<string, any>} o @returns {Promise<{text: string}|null>} */
export async function planLintHint(o) {
  if (typeof o.lintHint !== 'function' || o.alreadyChecked || o.alreadySent || o.signal?.aborted)
    return null
  try {
    const hint = await o.lintHint()
    if (o.signal?.aborted || !hint?.due) return null
    return fitsRemainingBudget(hint.text, o.config, o.spent ?? 0) ? { text: hint.text } : null
  } catch {
    return null
  }
}

async function composeBriefPlan(o, mode, extra, discardStale) {
  const delivery = buildDeliveryContext(o)
  const brief = await o.composeBrief(o.binding, {
    index: o.index,
    config: o.config,
    mode,
    signal: o.signal,
    readyTimeoutMs: o.readyTimeoutMs,
    ...extra,
    ...(o.curationView !== undefined ? { curationView: o.curationView } : {}),
    ...homeOpt(o.home),
    ...(delivery ? { delivery } : {}),
    ...(o.diagnostics ? { diagnostics: o.diagnostics } : {}),
  })
  const report = brief?.delivery ?? null
  const discard = () =>
    discardPreparedDelivery({
      binding: o.binding,
      dataRoot: o.dataRoot,
      sessionKey: o.sessionKey,
      epoch: o.epoch,
      turn: o.turn,
      deliveryReport: report,
      home: o.home,
    })
  if (o.signal?.aborted || !usableBrief(brief) || !fitsBriefBudget(brief.text, o.config)) {
    if (discardStale) await discard()
    return null
  }
  return { brief, preparedDelivery: report, discard }
}

/** Plan a `mode: 'full'` brief injection. @param {Record<string, any>} o @returns {Promise<any>} */
export async function planFullBrief(o) {
  const built = await composeBriefPlan(o, 'full', {}, false)
  if (built === null) return null
  const { brief, preparedDelivery, discard } = built,
    ready = brief.indexState?.status === 'ready'
  if (!ready && o.waitingReady === true) {
    await discard()
    return null
  }
  return {
    kind: 'full',
    text: brief.text,
    ready,
    complete: brief.truncated === false,
    hotHash: typeof brief.hotHash === 'string' ? brief.hotHash : null,
    hotItems: Array.isArray(brief.hotItems) ? brief.hotItems : [],
    fullHash: sha256Hex(brief.text),
    coverage: coverageFieldOf(brief.coverage),
    continuation: brief?.delivery?.continuation ?? null,
    delivery: preparedDelivery,
  }
}

/** Plan a `mode: 'delta'` hot-layer brief injection. @param {Record<string, any>} o @returns {Promise<any>} */
export async function planDeltaBrief(o) {
  const prev = normalizeBriefSnapshot(o.snapshot)
  const built = await composeBriefPlan(o, 'delta', { previousHotItems: prev.lastHotItems }, true)
  if (built === null) return null
  const { brief, preparedDelivery, discard } = built
  const hotHash = typeof brief.hotHash === 'string' ? brief.hotHash : null
  if (
    hotHash === null ||
    hotHash === prev.lastHotHash ||
    prev.sentHotHashes.includes(hotHash) ||
    prev.heldTruncatedHashes.includes(hotHash)
  ) {
    await discard()
    return null
  }
  return {
    kind: 'delta',
    text: brief.text,
    complete: brief.truncated === false,
    hotHash,
    hotItems: Array.isArray(brief.hotItems) ? brief.hotItems : [],
    briefHash: sha256Hex(brief.text),
    coverage: coverageFieldOf(brief.coverage),
    delivery: preparedDelivery,
  }
}

/** Plan a `mode: 'continuation'` brief window. @param {Record<string, any>} o @returns {Promise<any>} */
export async function planContinuationBrief(o) {
  const built = await composeBriefPlan(o, 'continuation', {}, true)
  return built === null
    ? null
    : {
        kind: 'continuation',
        text: built.brief.text,
        continuation: built.brief?.delivery?.continuation ?? null,
        delivery: built.preparedDelivery,
      }
}

/** Orchestrate host-agnostic session brief planning for one turn or hook call. @param {Record<string, any>} o @returns {Promise<any>} */
export async function planSessionBrief(o) {
  const { resolution, config, signal, turn = 0 } = o
  if (!resolution || signal?.aborted === true) return null
  if (resolution.kind !== 'bound') {
    if (!o.bindHintChecked && !o.bindHintSent) o.onBindHintChecked?.()
    const hint = planBindHint({
      config,
      resolution,
      hasSessionCwd: o.hasSessionCwd,
      alreadyChecked: o.bindHintChecked,
      alreadySent: o.bindHintSent,
    })
    return hint === null ? null : { kind: 'bind-hint', ...hint }
  }
  if (typeof o.onHydrate === 'function') await o.onHydrate(resolution)
  let opened
  try {
    opened = await o.resolveHandle(resolution)
  } catch (error) {
    return typeof o.onIndexError === 'function' ? o.onIndexError(error) : null
  }
  if (signal?.aborted === true || !opened) return null
  const base = {
    binding: resolution,
    composeBrief: o.composeBrief,
    index: opened.index,
    config,
    signal,
    dataRoot: o.dataRoot,
    sessionKey: o.sessionKey,
    epoch: o.epoch,
    turn,
    home: o.home,
    diagnostics: o.diagnostics,
  }
  const snapshot = normalizeBriefSnapshot(o.getSnapshot())
  if (!snapshot.sentFull) {
    if (o.waitingReady && typeof o.pollReady === 'function') {
      const readiness = await o.pollReady(opened.index)
      if (signal?.aborted === true || readiness?.ready !== true) return null
    }
    return planFullBrief({
      ...base,
      curationView: opened.curationView,
      readyTimeoutMs: o.fullReadyTimeoutMs,
      waitingReady: o.waitingReady,
    })
  }
  const delta = await planDeltaBrief({ ...base, snapshot, readyTimeoutMs: o.deltaReadyTimeoutMs })
  if (delta !== null) return delta
  if (!str(o.dataRoot)) return null
  const cont =
    typeof o.getContinuationPlan === 'function' ? await o.getContinuationPlan(resolution) : null
  if (!cont || cont.available === false || cont.acknowledged !== true || cont.lastTurn === turn)
    return null
  return planContinuationBrief({ ...base, readyTimeoutMs: o.deltaReadyTimeoutMs })
}

/** Ack delivery, persist snapshot, record brief diagnostic, and append lint hint when due. @param {Record<string, any>} o @returns {Promise<{messages: string[], patch: Record<string, any>, attached: boolean}>} */
export async function finalizeBriefDelivery(o) {
  const { planned, binding, config, dataRoot, sessionKey, epoch, home, diagnostics, snapshot } = o
  /** @type {string[]} */
  const messages = []
  /** @type {Record<string, any>} */
  const patch = {}
  let attached = false
  if (planned?.kind === 'bind-hint') {
    messages.push(planned.text)
    patch.bindHintShown = true
    recordDiagnostic(diagnostics ?? null, 'brief', planned.diagnostic)
    return { messages, patch, attached: true }
  }
  if (planned != null) {
    messages.push(planned.text)
    attached = true
    await ackPreparedDelivery({
      binding,
      dataRoot,
      sessionKey,
      epoch,
      deliveryReport: planned.delivery,
      home,
      failOpen: true,
    })
    if (planned.kind === 'full' || planned.kind === 'delta') {
      await saveBriefSnapshot({
        dataRoot,
        sessionKey,
        binding,
        brief: applyBriefSnapshot(snapshot, planned),
        home,
      })
    }
    if (planned.kind === 'full') {
      patch.briefInjected = true
      recordDiagnostic(diagnostics ?? null, 'brief', {
        outcome: 'injected',
        chars: codePointLength(planned.text),
        ...(o.includeCoverage && planned.coverage ? { coverage: planned.coverage } : {}),
      })
    }
  }
  if (o.checkLint && binding?.kind === 'bound') {
    const lint = await planLintHint({
      lintHint: o.lintHint,
      config,
      spent: planned ? codePointLength(planned.text) : 0,
      alreadySent: o.lintHintSent,
    })
    if (lint !== null) {
      messages.push(lint.text)
      patch.lintHintSent = true
    }
  }
  return { messages, patch, attached }
}

/** Run `promptRecall` and record its `'recall'` diagnostic event without throwing. @param {Record<string, any>} o @returns {Promise<{ok: boolean, decision: any}>} */
export async function executePromptRecall(o) {
  try {
    const decision = await promptRecall({
      prompt: o.prompt,
      search: o.search,
      seenPaths: o.seenPaths,
      maxChars: o.maxChars,
      context: o.context ?? null,
      signal: o.signal,
      exec: o.exec,
    })
    recordDiagnostic(o.diagnostics ?? null, 'recall', {
      outcome: decision.outcome,
      ...(o.trigger ? { code: o.trigger } : {}),
      hits: decision.hits,
      ...(o.includeCounts ? { accepted: decision.accepted, injected: decision.injected } : {}),
      chars: decision.chars,
    })
    return { ok: true, decision }
  } catch (error) {
    if (o.recordError !== false) {
      const code =
        o.trigger ??
        (o.includeErrorCode && typeof (/** @type {any} */ (error)?.code) === 'string'
          ? /** @type {any} */ (error).code
          : undefined)
      recordDiagnostic(o.diagnostics ?? null, 'recall', {
        outcome: 'search-failed',
        ...(code ? { code } : {}),
      })
    }
    return { ok: false, decision: null }
  }
}

/** Feed unseen events into `FailureStreak` and consume a query when triggered. @param {any} streak @param {any[]} events @param {number} lastSeq @returns {{lastSeq: number, query: string|null}} */
export function consumeFailureQuery(streak, events, lastSeq) {
  let seqMax = lastSeq
  for (const ev of events) {
    const seq = Number.isSafeInteger(ev?.seq) ? ev.seq : null
    if (seq !== null && seq > seqMax) {
      seqMax = seq
      streak.observe(ev)
    }
  }
  const run = streak.consume()
  return { lastSeq: seqMax, query: run === null ? null : queryForFailure(run) }
}

/** Execute failure-triggered recall, resetting `triggered` on abort/error. @param {Record<string, any>} o @returns {Promise<any>} */
export async function runFailureRecall(o) {
  const res = await executePromptRecall({
    prompt: o.query,
    search: o.search,
    seenPaths: o.seenPaths,
    maxChars: o.maxChars,
    signal: o.signal,
    exec: o.exec,
    diagnostics: o.diagnostics ?? null,
    trigger: 'failure',
    recordError: o.recordError,
  })
  if (!res.ok || res.decision.outcome === 'aborted') o.streak.triggered = false
  return res.ok ? res.decision : null
}

/** Return the one-shot abstention notice when a real search completed with zero accepted hits. @param {Record<string, any>} o @returns {string|null} */
export const missNoticeFor = (o) =>
  !o.promptLookupUsed || o.hasMap || o.hasAttachment || o.hasHint || o.alreadySent
    ? null
    : o.outcome === 'below-floor' || o.outcome === 'no-hits'
      ? missNotice(o.hits)
      : null

/** Probe persisted session state and adopt it when `claimed` carries the full brief hash. @param {{dataRoot?: string|null, sessionKey: string, binding: object, claimed?: any[], home?: string}} o @returns {Promise<{code: 'resume-delta'|'resume-full'|null, brief: any}>} */
export async function hydrateBriefSnapshot(o) {
  if (!str(o.dataRoot)) return { code: null, brief: null }
  let record
  try {
    record = await readSessionState({
      dataRoot: /** @type {string} */ (o.dataRoot),
      sessionKey: o.sessionKey,
      binding: o.binding,
      ...homeOpt(o.home),
    })
  } catch {
    return { code: null, brief: null }
  }
  const brief = record?.state?.brief
  if (!brief || brief.sentFull !== true) return { code: null, brief: null }
  if (
    typeof brief.lastFullHash !== 'string' ||
    brief.lastFullHash !== brief.lastBriefHash ||
    !briefMarkerHashes(o.claimed).has(brief.lastFullHash)
  ) {
    return { code: 'resume-full', brief: null }
  }
  return { code: 'resume-delta', brief }
}

/** Persist a brief snapshot via `saveSessionState` (fail-open). @param {{dataRoot?: string|null, sessionKey: string, binding: object, brief: any, home?: string}} o @returns {Promise<void>} */
export async function saveBriefSnapshot(o) {
  if (!str(o.dataRoot)) return
  try {
    await saveSessionState({
      dataRoot: /** @type {string} */ (o.dataRoot),
      sessionKey: o.sessionKey,
      binding: o.binding,
      brief: normalizeBriefSnapshot(o.brief),
      ...homeOpt(o.home),
    })
  } catch {
    /* losing a snapshot only costs one extra brief after restart */
  }
}

/** Apply a planned `full`, `delta`, `continuation`, or `bind-hint` result onto live `Set`-backed session state. @param {any} state @param {any} planned @param {number} turn @returns {void} */
export function commitBriefPlan(state, planned, turn) {
  if (planned.kind === 'bind-hint') {
    state.bindHintSent = true
    return
  }
  if (planned.kind === 'continuation') {
    state.continuation = planned.continuation?.available === true ? planned.continuation : null
    state.lastContinuationTurn = turn
    return
  }
  if (planned.kind === 'full') {
    if (!planned.ready) {
      state.waitingReady = true
      return
    }
    Object.assign(state, {
      sentFull: true,
      waitingReady: false,
      lastFullHash: planned.fullHash,
      lastBriefHash: planned.fullHash,
      continuation: planned.continuation?.available === true ? planned.continuation : null,
      lastContinuationTurn: turn,
    })
  } else if (planned.kind === 'delta') {
    state.lastBriefHash = planned.briefHash
    state.continuation = null
  }
  rememberSentHash(
    planned.complete ? state.sentHotHashes : state.heldTruncatedHashes,
    planned.hotHash,
  )
  if (planned.complete) {
    state.lastHotHash = planned.hotHash
    state.lastHotItems = planned.hotItems
  }
}

/** Read stdin as UTF-8 text when not attached to an interactive TTY. @returns {Promise<string>} */
export async function readHookStdin() {
  if (process.stdin.isTTY === true) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}
