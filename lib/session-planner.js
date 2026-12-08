// @ts-check
// Host-agnostic brief/delta/continuation/hint/budget/delivery planner shared by
// DSH (`lib/hooks.js`), Antigravity (`antigravity/hooks.mjs`), and Codex
// (`codex/session-start.mjs`).
//
// Sits at L5 below `lib/brief.js` (L7) and `lib/hooks.js` (L8): vault reading,
// composition (`buildBrief`), curation, and weekly lint checks stay injected as
// callbacks so no host dependency or upward edge enters the shared planner.
import { DEFAULT_BRIEF_BUDGET_CHARS, coverageFooterField } from './brief-coverage.js'
import { advanceConventionCursor } from './convention-rotation.js'
import { DELIVERY_PRODUCER_KIND, ackDelivery, discardDeliveryReceipt } from './delivery-state.js'
import { bindHintWithin } from './init-hint.js'
import { sha256Hex } from './routing.js'
import { SESSION_STATE_MAX_HASHES, emptyBriefState } from './session-state.js'

/** Maximum number of hot version hashes retained per session snapshot. */
export const MAX_SENT_HASHES = SESSION_STATE_MAX_HASHES

/**
 * Count Unicode code points in a text string (non-strings measure 0).
 *
 * @param {unknown} text - candidate string.
 * @returns {number} Unicode code-point count.
 */
export function codePointLength(text) {
  return typeof text === 'string' ? [...text].length : 0
}

/**
 * Resolve the configured per-session injection budget in Unicode code points.
 *
 * @param {Record<string, any>|null|undefined} config - validated plugin config.
 * @returns {number} positive integer budget.
 */
export function budgetOf(config) {
  const raw = config?.briefBudgetChars
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_BRIEF_BUDGET_CHARS
}

/**
 * Whether `text` is a non-empty string fitting within `briefBudgetChars`.
 *
 * @param {unknown} text - candidate brief or hint text.
 * @param {Record<string, any>|null|undefined} config - validated plugin config.
 * @returns {boolean} true when non-empty and within budget.
 */
export function fitsBriefBudget(text, config) {
  return typeof text === 'string' && text.length > 0 && codePointLength(text) <= budgetOf(config)
}

/**
 * Whether `text` fits in the budget remaining after `spent` code points.
 *
 * @param {unknown} text - candidate hint text.
 * @param {Record<string, any>|null|undefined} config - validated plugin config.
 * @param {number} [spent] - code points already claimed by this turn's recall.
 * @returns {boolean} true when non-empty and within remaining budget.
 */
export function fitsRemainingBudget(text, config, spent = 0) {
  return (
    typeof text === 'string' &&
    text.length > 0 &&
    codePointLength(text) <= Math.max(0, budgetOf(config) - spent)
  )
}

/**
 * Whether a composed brief answer carries non-blank text safe to inject.
 *
 * @param {unknown} brief - raw `buildBrief` answer.
 * @returns {boolean} true when `brief.text` has non-whitespace content.
 */
export function usableBrief(brief) {
  return (
    brief !== null &&
    brief !== undefined &&
    typeof brief === 'object' &&
    typeof (/** @type {any} */ (brief).text) === 'string' &&
    /** @type {any} */ (brief).text.trim() !== ''
  )
}

/**
 * Explicit one-line prompt-recall abstention notice when a real search had no hits.
 *
 * @param {number} [hits] - candidate count from the miss gate, when > 0.
 * @returns {string} host-agnostic Chinese abstention reminder naming `mem_search`.
 */
export function missNotice(hits) {
  const count = Number.isInteger(hits) && hits > 0 ? `（已检索候选 ${hits} 条）` : ''
  return (
    `未在项目记忆中检索到与本条消息直接相关的内容${count}；` +
    '若问题依赖项目历史，请先用 mem_search 再回答，不要凭印象猜测。'
  )
}

/**
 * Coverage summary field for a `brief` diagnostic event, matching the brief footer.
 *
 * @param {any} coverage - `buildBrief`'s coverage object, when present.
 * @returns {string|undefined} compact summary when at least one section was cut.
 */
export function coverageFieldOf(coverage) {
  if (coverage === null || typeof coverage !== 'object' || !Array.isArray(coverage.sections)) {
    return undefined
  }
  return coverageFooterField(coverage) ?? undefined
}

/**
 * Return a fresh, blank persisted brief observation snapshot.
 *
 * @returns {{
 *   sentFull: boolean,
 *   lastHotHash: string|null,
 *   lastHotItems: any[],
 *   sentHotHashes: string[],
 *   heldTruncatedHashes: string[],
 *   lastFullHash: string|null,
 *   lastBriefHash: string|null,
 * }} blank brief snapshot.
 */
export function emptyBriefSnapshot() {
  return /** @type {any} */ (emptyBriefState())
}

/**
 * Normalize an array or `Set` snapshot from in-memory or persisted session state.
 *
 * @param {any} [raw] - persisted or in-memory state carrying brief snapshot fields.
 * @returns {{
 *   sentFull: boolean,
 *   lastHotHash: string|null,
 *   lastHotItems: any[],
 *   sentHotHashes: string[],
 *   heldTruncatedHashes: string[],
 *   lastFullHash: string|null,
 *   lastBriefHash: string|null,
 * }} normalized snapshot.
 */
export function normalizeBriefSnapshot(raw) {
  const base = emptyBriefSnapshot()
  if (raw === null || raw === undefined || typeof raw !== 'object') return base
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

/**
 * Normalize a `Set<string>` or `string[]` hash collection to a bounded string list.
 *
 * @param {unknown} source - candidate hash collection.
 * @returns {string[]} bounded array of distinct non-empty hashes.
 */
function normalizeHashList(source) {
  const items = source instanceof Set ? [...source] : Array.isArray(source) ? source : []
  /** @type {string[]} */
  const out = []
  for (const item of items) {
    if (typeof item === 'string' && item !== '' && !out.includes(item)) out.push(item)
  }
  return out.slice(-MAX_SENT_HASHES)
}

/**
 * Append a hash to a bounded string array without duplicates.
 *
 * @param {unknown} list - existing hash array (or Set).
 * @param {unknown} hash - candidate hash string.
 * @returns {string[]} updated hash list capped at `MAX_SENT_HASHES`.
 */
export function appendUniqueHash(list, hash) {
  const next = normalizeHashList(list)
  if (typeof hash === 'string' && hash !== '' && !next.includes(hash)) {
    next.push(hash)
  }
  return next.slice(-MAX_SENT_HASHES)
}

/**
 * Record a hash in a live `Set`, evicting oldest entries beyond `MAX_SENT_HASHES`.
 *
 * @param {Set<string>} set - live in-memory hash set.
 * @param {unknown} hash - candidate hash string.
 * @returns {void}
 */
export function rememberSentHash(set, hash) {
  if (!(set instanceof Set) || typeof hash !== 'string' || hash === '') return
  set.add(hash)
  while (set.size > MAX_SENT_HASHES) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

/**
 * Apply one committed brief (`full` or `delta`) onto a brief snapshot.
 *
 * @param {any} snapshot - previous snapshot (persisted or live).
 * @param {{
 *   kind: 'full'|'delta',
 *   text: string,
 *   hotHash?: string|null,
 *   hotItems?: any[],
 *   complete?: boolean,
 *   fullHash?: string|null,
 *   briefHash?: string|null,
 * }} update - committed brief metadata.
 * @returns {{
 *   sentFull: boolean,
 *   lastHotHash: string|null,
 *   lastHotItems: any[],
 *   sentHotHashes: string[],
 *   heldTruncatedHashes: string[],
 *   lastFullHash: string|null,
 *   lastBriefHash: string|null,
 * }} next snapshot.
 */
export function applyBriefSnapshot(snapshot, update) {
  const prev = normalizeBriefSnapshot(snapshot)
  const complete = update.complete === true
  const hotHash = typeof update.hotHash === 'string' ? update.hotHash : null
  const hotItems = Array.isArray(update.hotItems) ? [...update.hotItems] : []
  const computedHash = sha256Hex(update.text)

  if (update.kind === 'full') {
    const fullHash =
      typeof update.fullHash === 'string' && update.fullHash !== '' ? update.fullHash : computedHash
    return {
      sentFull: true,
      lastHotHash: complete ? hotHash : prev.lastHotHash,
      lastHotItems: complete ? hotItems : prev.lastHotItems,
      sentHotHashes: complete ? appendUniqueHash(prev.sentHotHashes, hotHash) : prev.sentHotHashes,
      heldTruncatedHashes:
        !complete && hotHash !== null
          ? appendUniqueHash(prev.heldTruncatedHashes, hotHash)
          : prev.heldTruncatedHashes,
      lastFullHash: fullHash,
      lastBriefHash: fullHash,
    }
  }

  const briefHash =
    typeof update.briefHash === 'string' && update.briefHash !== ''
      ? update.briefHash
      : computedHash
  return {
    sentFull: prev.sentFull,
    lastHotHash: complete ? hotHash : prev.lastHotHash,
    lastHotItems: complete ? hotItems : prev.lastHotItems,
    sentHotHashes: complete ? appendUniqueHash(prev.sentHotHashes, hotHash) : prev.sentHotHashes,
    heldTruncatedHashes: !complete
      ? appendUniqueHash(prev.heldTruncatedHashes, hotHash)
      : prev.heldTruncatedHashes,
    lastFullHash: prev.lastFullHash,
    lastBriefHash: briefHash,
  }
}

/**
 * Build the delivery-tracking context passed to `buildBrief`, or `null` when
 * private state storage or a session key is absent.
 *
 * @param {{
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   home?: string,
 * }} [options] - session identity and storage options.
 * @returns {{dataRoot: string, sessionKey: string, epoch: number, turn: number, home?: string}|null} delivery context or `null`.
 */
export function buildDeliveryContext(options = {}) {
  const { dataRoot, sessionKey, epoch, turn, home } = options
  if (typeof dataRoot !== 'string' || dataRoot === '') return null
  if (typeof sessionKey !== 'string' || sessionKey === '') return null
  const normalizedEpoch =
    Number.isSafeInteger(epoch) && /** @type {number} */ (epoch) >= 1
      ? /** @type {number} */ (epoch)
      : 1
  const normalizedTurn =
    Number.isSafeInteger(turn) && /** @type {number} */ (turn) >= 0
      ? /** @type {number} */ (turn)
      : 0
  return {
    dataRoot,
    sessionKey,
    epoch: normalizedEpoch,
    turn: normalizedTurn,
    ...(typeof home === 'string' ? { home } : {}),
  }
}

/**
 * Acknowledge a prepared delivery receipt and advance any attached convention
 * rotation cursor when the host committed or injected the message.
 *
 * @param {{
 *   binding?: object|null,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   deliveryReport?: any,
 *   messageHash?: string|null,
 *   proof?: object,
 *   producerKind?: string,
 *   home?: string,
 *   failOpen?: boolean,
 * }} options - delivery target and receipt hash or report.
 * @returns {Promise<any>} acknowledgement outcome from `ackDelivery`, or `null` when skipped/failed-open.
 */
export async function ackPreparedDelivery(options) {
  const {
    binding,
    dataRoot,
    sessionKey,
    epoch,
    deliveryReport,
    messageHash,
    proof,
    producerKind = DELIVERY_PRODUCER_KIND,
    home,
    failOpen = false,
  } = options
  const hash =
    typeof messageHash === 'string' && messageHash !== ''
      ? messageHash
      : deliveryReport?.receipt?.messageHash
  if (binding === null || binding === undefined) return null
  if (typeof dataRoot !== 'string' || dataRoot === '') return null
  if (typeof sessionKey !== 'string' || sessionKey === '') return null
  if (typeof hash !== 'string' || hash === '') return null

  const normalizedEpoch =
    Number.isSafeInteger(epoch) && /** @type {number} */ (epoch) >= 1
      ? /** @type {number} */ (epoch)
      : 1
  const run = async () => {
    const acked = await ackDelivery({
      binding,
      dataRoot,
      sessionKey,
      epoch: normalizedEpoch,
      messageHash: hash,
      proof: proof ?? {
        kind: 'session-event',
        verified: true,
        sourceKind: producerKind,
      },
      producerKind,
      ...(typeof home === 'string' ? { home } : {}),
    })
    const rotation = acked?.rotation
    if (
      acked?.acknowledged === true &&
      rotation !== null &&
      typeof rotation === 'object' &&
      typeof rotation.revision === 'number'
    ) {
      await advanceConventionCursor({
        binding,
        dataRoot,
        expectedRevision: rotation.revision,
        fingerprint: rotation.fingerprint,
        anchorHash: rotation.anchorHash,
        ...(typeof home === 'string' ? { home } : {}),
      })
    }
    return acked
  }

  if (!failOpen) return run()
  try {
    return await run()
  } catch {
    return null
  }
}

/**
 * Remove the pending receipt for a composed brief that was discarded before
 * reaching the host (fail-open).
 *
 * @param {{
 *   binding?: object|null,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   deliveryReport?: any,
 *   home?: string,
 * }} options - delivery target and `buildBrief` delivery report.
 * @returns {Promise<void>} resolves once cleanup finishes or fails open.
 */
export async function discardPreparedDelivery(options) {
  const { binding, dataRoot, sessionKey, epoch, turn, deliveryReport, home } = options
  const messageHash = deliveryReport?.receipt?.messageHash
  if (typeof messageHash !== 'string' || messageHash === '') return
  const delivery = buildDeliveryContext({ dataRoot, sessionKey, epoch, turn, home })
  if (delivery === null || binding === null || binding === undefined) return
  try {
    await discardDeliveryReceipt({
      binding,
      dataRoot: delivery.dataRoot,
      sessionKey: delivery.sessionKey,
      epoch: delivery.epoch,
      messageHash,
      ...(delivery.home === undefined ? {} : { home: delivery.home }),
    })
  } catch {
    // Cleanup is best effort: leaving one expired pending receipt never emits stale data.
  }
}

/**
 * Plan the one-shot unbound-session hint within the configured brief budget.
 *
 * @param {{
 *   config?: Record<string, any>|null,
 *   resolution?: any,
 *   hasSessionCwd?: boolean,
 *   alreadyChecked?: boolean,
 *   alreadySent?: boolean,
 * }} options - hint planning inputs.
 * @returns {{text: string, diagnostic: {outcome: 'hint-only', code: 'bind-hint'}}|null} planned hint or `null`.
 */
export function planBindHint({
  config,
  resolution,
  hasSessionCwd = true,
  alreadyChecked = false,
  alreadySent = false,
}) {
  if (alreadyChecked || alreadySent) return null
  if (config?.bindHint === false || !hasSessionCwd) return null
  if (resolution === null || resolution === undefined) return null
  const text = bindHintWithin(resolution, budgetOf(config))
  if (typeof text !== 'string' || text === '') return null
  return {
    text,
    diagnostic: {
      outcome: 'hint-only',
      code: 'bind-hint',
    },
  }
}

/**
 * Plan the one-shot weekly maintenance reminder within remaining session budget.
 *
 * @param {{
 *   lintHint?: (() => Promise<any>)|null,
 *   config?: Record<string, any>|null,
 *   spent?: number,
 *   signal?: AbortSignal,
 *   alreadyChecked?: boolean,
 *   alreadySent?: boolean,
 * }} options - weekly hint inputs.
 * @returns {Promise<{text: string}|null>} hint text or `null`.
 */
export async function planLintHint({
  lintHint,
  config,
  spent = 0,
  signal,
  alreadyChecked = false,
  alreadySent = false,
}) {
  if (typeof lintHint !== 'function' || alreadyChecked || alreadySent) return null
  let hint
  try {
    hint = await lintHint()
  } catch {
    return null
  }
  if (signal?.aborted === true) return null
  if (hint === null || hint === undefined || hint.due !== true) return null
  const text = typeof hint.text === 'string' ? hint.text : ''
  if (text.trim() === '' || !fitsRemainingBudget(text, config, spent)) return null
  return { text }
}

/**
 * Plan a `mode: 'full'` brief injection and discard its receipt when unusable,
 * unready after an earlier wait, or over budget.
 *
 * @param {{
 *   binding: object,
 *   composeBrief: (binding: object, options: Record<string, any>) => Promise<any>,
 *   index: object,
 *   config?: Record<string, any>,
 *   curationView?: any,
 *   signal?: AbortSignal,
 *   readyTimeoutMs?: number,
 *   waitingReady?: boolean,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   home?: string,
 *   diagnostics?: any,
 * }} options - full-brief planning options.
 * @returns {Promise<{
 *   kind: 'full',
 *   text: string,
 *   ready: boolean,
 *   complete: boolean,
 *   hotHash: string|null,
 *   hotItems: any[],
 *   fullHash: string,
 *   coverage: string|undefined,
 *   continuation: any,
 *   delivery: any,
 * }|null>} planned full brief or `null`.
 */
export async function planFullBrief(options) {
  const {
    binding,
    composeBrief,
    index,
    config,
    curationView,
    signal,
    readyTimeoutMs,
    waitingReady = false,
    dataRoot,
    sessionKey,
    epoch,
    turn,
    home,
    diagnostics,
  } = options
  const delivery = buildDeliveryContext({ dataRoot, sessionKey, epoch, turn, home })
  const brief = await composeBrief(binding, {
    index,
    config,
    mode: 'full',
    ...(curationView !== undefined ? { curationView } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
    ...(delivery !== null ? { delivery } : {}),
    ...(typeof home === 'string' ? { home } : {}),
    ...(diagnostics !== undefined ? { diagnostics } : {}),
  })
  const preparedDelivery = brief?.delivery ?? null
  const discard = () =>
    discardPreparedDelivery({
      binding,
      dataRoot,
      sessionKey,
      epoch,
      turn,
      deliveryReport: preparedDelivery,
      home,
    })

  if (signal?.aborted === true || !usableBrief(brief)) {
    await discard()
    return null
  }
  const ready = brief.indexState?.status === 'ready'
  if (!ready && waitingReady) {
    await discard()
    return null
  }
  if (!fitsBriefBudget(brief.text, config)) {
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

/**
 * Plan a `mode: 'delta'` hot-layer brief injection, discarding its receipt on
 * repeated/unchanged/unusable/over-budget outputs.
 *
 * @param {{
 *   binding: object,
 *   composeBrief: (binding: object, options: Record<string, any>) => Promise<any>,
 *   index: object,
 *   config?: Record<string, any>,
 *   snapshot?: any,
 *   signal?: AbortSignal,
 *   readyTimeoutMs?: number,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   home?: string,
 *   diagnostics?: any,
 * }} options - delta planning options.
 * @returns {Promise<{
 *   kind: 'delta',
 *   text: string,
 *   complete: boolean,
 *   hotHash: string,
 *   hotItems: any[],
 *   briefHash: string,
 *   coverage: string|undefined,
 *   delivery: any,
 * }|null>} planned delta or `null`.
 */
export async function planDeltaBrief(options) {
  const {
    binding,
    composeBrief,
    index,
    config,
    snapshot,
    signal,
    readyTimeoutMs,
    dataRoot,
    sessionKey,
    epoch,
    turn,
    home,
    diagnostics,
  } = options
  const prev = normalizeBriefSnapshot(snapshot)
  const delivery = buildDeliveryContext({ dataRoot, sessionKey, epoch, turn, home })
  let brief
  try {
    brief = await composeBrief(binding, {
      index,
      config,
      mode: 'delta',
      previousHotItems: prev.lastHotItems,
      ...(signal !== undefined ? { signal } : {}),
      ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
      ...(delivery !== null ? { delivery } : {}),
      ...(typeof home === 'string' ? { home } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    })
  } catch {
    return null
  }
  const preparedDelivery = brief?.delivery ?? null
  const discard = () =>
    discardPreparedDelivery({
      binding,
      dataRoot,
      sessionKey,
      epoch,
      turn,
      deliveryReport: preparedDelivery,
      home,
    })

  if (signal?.aborted === true || !usableBrief(brief)) {
    await discard()
    return null
  }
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
  if (!fitsBriefBudget(brief.text, config)) {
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

/**
 * Plan a `mode: 'continuation'` brief window, discarding unusable/over-budget receipts.
 *
 * @param {{
 *   binding: object,
 *   composeBrief: (binding: object, options: Record<string, any>) => Promise<any>,
 *   index: object,
 *   config?: Record<string, any>,
 *   signal?: AbortSignal,
 *   readyTimeoutMs?: number,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   home?: string,
 *   diagnostics?: any,
 * }} options - continuation planning options.
 * @returns {Promise<{
 *   kind: 'continuation',
 *   text: string,
 *   continuation: any,
 *   delivery: any,
 * }|null>} planned continuation or `null`.
 */
export async function planContinuationBrief(options) {
  const {
    binding,
    composeBrief,
    index,
    config,
    signal,
    readyTimeoutMs,
    dataRoot,
    sessionKey,
    epoch,
    turn,
    home,
    diagnostics,
  } = options
  const delivery = buildDeliveryContext({ dataRoot, sessionKey, epoch, turn, home })
  let brief
  try {
    brief = await composeBrief(binding, {
      index,
      config,
      mode: 'continuation',
      ...(signal !== undefined ? { signal } : {}),
      ...(readyTimeoutMs !== undefined ? { readyTimeoutMs } : {}),
      ...(delivery !== null ? { delivery } : {}),
      ...(typeof home === 'string' ? { home } : {}),
      ...(diagnostics !== undefined ? { diagnostics } : {}),
    })
  } catch {
    return null
  }
  const preparedDelivery = brief?.delivery ?? null
  const discard = () =>
    discardPreparedDelivery({
      binding,
      dataRoot,
      sessionKey,
      epoch,
      turn,
      deliveryReport: preparedDelivery,
      home,
    })

  if (signal?.aborted === true || brief === null || typeof brief !== 'object') {
    await discard()
    return null
  }
  const text = typeof brief.text === 'string' ? brief.text : ''
  if (text.trim() === '' || !fitsBriefBudget(text, config)) {
    await discard()
    return null
  }
  return {
    kind: 'continuation',
    text,
    continuation: brief?.delivery?.continuation ?? null,
    delivery: preparedDelivery,
  }
}

/**
 * Orchestrate host-agnostic session brief planning for one user turn or hook call.
 *
 * Resolves unbound `bindHint` first; for bound projects runs optional hydration,
 * lazily opens the index handle (reporting index errors via `onIndexError`),
 * then selects `full`, `delta`, or acknowledged `continuation` according to the
 * session snapshot and budget rules.
 *
 * @param {{
 *   resolution: any,
 *   config?: Record<string, any>,
 *   hasSessionCwd?: boolean,
 *   bindHintChecked?: boolean,
 *   bindHintSent?: boolean,
 *   onBindHintChecked?: (() => void)|null,
 *   waitingReady?: boolean,
 *   pollReady?: ((index: object) => Promise<any>)|null,
 *   onHydrate?: ((binding: object) => Promise<void>)|null,
 *   getSnapshot: () => any,
 *   resolveHandle: (binding: object) => Promise<{index: object, curationView?: any}|null>,
 *   onIndexError?: ((error: unknown) => any)|null,
 *   composeBrief: (binding: object, options: Record<string, any>) => Promise<any>,
 *   getContinuationPlan?: ((binding: object) => Promise<any>|any)|null,
 *   dataRoot?: string|null,
 *   sessionKey?: string|null,
 *   epoch?: number,
 *   turn?: number,
 *   home?: string,
 *   signal?: AbortSignal,
 *   fullReadyTimeoutMs?: number,
 *   deltaReadyTimeoutMs?: number,
 *   diagnostics?: any,
 * }} options - session planning inputs and host callbacks.
 * @returns {Promise<any>} planned action (`bind-hint`, `unavailable`, `full`, `delta`, `continuation`) or `null`.
 */
export async function planSessionBrief(options) {
  const {
    resolution,
    config,
    hasSessionCwd = true,
    bindHintChecked = false,
    bindHintSent = false,
    onBindHintChecked = null,
    waitingReady = false,
    pollReady = null,
    onHydrate = null,
    getSnapshot,
    resolveHandle,
    onIndexError = null,
    composeBrief,
    getContinuationPlan = null,
    dataRoot,
    sessionKey,
    epoch,
    turn = 0,
    home,
    signal,
    fullReadyTimeoutMs,
    deltaReadyTimeoutMs,
    diagnostics,
  } = options

  const isAborted = () => Boolean(signal?.aborted)
  if (resolution === null || resolution === undefined || isAborted()) return null
  if (resolution.kind !== 'bound') {
    if (!bindHintChecked && !bindHintSent && typeof onBindHintChecked === 'function') {
      onBindHintChecked()
    }
    const hint = planBindHint({
      config,
      resolution,
      hasSessionCwd,
      alreadyChecked: bindHintChecked,
      alreadySent: bindHintSent,
    })
    return hint === null ? null : { kind: 'bind-hint', ...hint }
  }

  const binding = resolution
  if (typeof onHydrate === 'function') {
    await onHydrate(binding)
  }

  let opened
  try {
    opened = await resolveHandle(binding)
  } catch (error) {
    return typeof onIndexError === 'function' ? onIndexError(error) : null
  }
  if (isAborted() || opened === null || opened === undefined) return null
  const { index, curationView } = opened
  const snapshot = normalizeBriefSnapshot(getSnapshot())

  if (!snapshot.sentFull) {
    if (waitingReady && typeof pollReady === 'function') {
      const readiness = await pollReady(index)
      if (isAborted() || readiness?.ready !== true) return null
    }
    return planFullBrief({
      binding,
      composeBrief,
      index,
      config,
      curationView,
      signal,
      readyTimeoutMs: fullReadyTimeoutMs,
      waitingReady,
      dataRoot,
      sessionKey,
      epoch,
      turn,
      home,
      diagnostics,
    })
  }

  const delta = await planDeltaBrief({
    binding,
    composeBrief,
    index,
    config,
    snapshot,
    signal,
    readyTimeoutMs: deltaReadyTimeoutMs,
    dataRoot,
    sessionKey,
    epoch,
    turn,
    home,
    diagnostics,
  })
  if (delta !== null) return delta

  if (typeof dataRoot !== 'string' || dataRoot === '') return null
  const contPlan =
    typeof getContinuationPlan === 'function' ? await getContinuationPlan(binding) : null
  if (
    contPlan === null ||
    contPlan === undefined ||
    contPlan.available === false ||
    contPlan.acknowledged !== true ||
    contPlan.lastTurn === turn
  ) {
    return null
  }
  return planContinuationBrief({
    binding,
    composeBrief,
    index,
    config,
    signal,
    readyTimeoutMs: deltaReadyTimeoutMs,
    dataRoot,
    sessionKey,
    epoch,
    turn,
    home,
    diagnostics,
  })
}
