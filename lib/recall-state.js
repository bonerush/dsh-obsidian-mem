// @ts-check
import { createHash } from 'node:crypto'

export const REFRACTORY_MIN_TURNS = 1
export const FSRS_INIT_STABILITY = 0.8
export const FSRS_BETA = 0.25
export const FSRS_MAX_STABILITY = 8.0
export const TAU_SAME_QUERY = 0.72
export const TAU_NEW_QUERY = 0.85
export const MAX_RECALL_ENTRIES = 64

/** @typedef {{lastTurn: number, stability: number, exposures: number, hash: string|null, sectionId: string|null, lastQueryKey: string|null, hint?: boolean,stamp?: string, titleKey?:string}} RecallEntry */
/** @type {WeakMap<object, {turn: number, entries: Map<string, RecallEntry>,focus?:string,held?:string[]}>} */
const TRACKERS = new WeakMap()
/** @type {WeakMap<object, {hash: string|null, sectionId: string|null}>} */
const HIT_META = new WeakMap()

const entryKey = (p, sec) => `${p}\0${sec ?? '*'}`
const optStr = (v) => (typeof v === 'string' && v !== '' ? v : null)

/** @param {object} hit @param {{hash?: unknown, sectionId?: unknown}} meta */
export function recordHitMeta(hit, meta) {
  if (hit && typeof hit === 'object')
    HIT_META.set(hit, { hash: optStr(meta?.hash), sectionId: optStr(meta?.sectionId) })
}

/** @param {any} hit @returns {{hash: string|null, sectionId: string|null}} */
export function readHitMeta(hit) {
  const m = hit && typeof hit === 'object' ? HIT_META.get(hit) : undefined
  return {
    hash: m?.hash ?? optStr(hit?.hash),
    sectionId: m?.sectionId ?? optStr(hit?.sectionId) ?? optStr(hit?.signals?.sectionId),
  }
}

/** Bind scalar fields without retaining slices or invoking an object’s custom serialization. */
export function excerptKey(hit) {
  const { path = null, projectId = null, id = null, snippet } = hit
  const { hash } = readHitMeta(hit)
  if ((path && !hash) || ('hash' in hit && hit.hash !== hash)) return null
  const { digest = null } = hit.evidence ?? hit.signals.evidence
  const labels = ['title', 'type', 'status'].map((k) => hit[k] ?? '')
  const fields = [path, projectId, id, hash, digest, path ? snippet : null, ...labels]
  if (fields.some((v) => v !== null && typeof v !== 'string')) return null
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** @param {string|string[]} queryInput @returns {string} */
export function queryKeyFor(queryInput) {
  const distinctWords = (text) => new Set(text.toLowerCase().split(/\s+/u))
  const terms = Array.isArray(queryInput) ? queryInput : distinctWords(String(queryInput ?? ''))
  const text = Array.from(terms, String).filter(Boolean).sort().join(' ')
  return createHash('sha256').update(text).digest('hex').slice(0, 12)
}

function getTracker(seen) {
  if (!seen || typeof seen !== 'object')
    return { turn: 0, entries: new Map(), focus: undefined, held: undefined }
  return TRACKERS.get(seen) ?? TRACKERS.set(seen, { turn: 0, entries: new Map() }).get(seen)
}

/** @param {any} seen @param {string|string[]} queryInput */
export function beginRecallTurn(seen, queryInput) {
  const tracker = getTracker(seen)
  tracker.turn += 1
  if (seen && typeof seen[Symbol.iterator] === 'function') {
    for (const p of seen) {
      if (typeof p !== 'string' || p === '' || tracker.entries.has(entryKey(p, null))) continue
      tracker.entries.set(entryKey(p, null), {
        lastTurn: tracker.turn - 1,
        stability: FSRS_INIT_STABILITY,
        exposures: 1,
        hash: null,
        sectionId: null,
        lastQueryKey: null,
      })
    }
  }
  return { tracker, queryKey: queryKeyFor(queryInput) }
}

/** @param {{turn: number, entries: Map<string, RecallEntry>}} tracker @param {{path: string, hash?: string|null, sectionId?: string|null, hint?: boolean}} hit @param {string} queryKey */
export function shouldSuppressRecall(tracker, hit, queryKey) {
  const sec = optStr(hit?.sectionId)
  const exact = tracker.entries.get(entryKey(hit.path, sec))
  const star = exact ? undefined : tracker.entries.get(entryKey(hit.path, null))
  const entry = exact ?? (sec === null || star?.sectionId === null ? star : undefined)
  if (!entry) return { suppress: false, reason: 'unseen', resetStability: false }
  const h = optStr(hit?.hash)
  if (entry.hash !== null && h !== null && entry.hash !== h)
    return { suppress: false, reason: 'hash-changed', resetStability: true }
  if (entry.hint && !hit.hint)
    return { suppress: false, reason: 'first-excerpt', resetStability: true }
  const dt = Math.max(0, tracker.turn - entry.lastTurn)
  if (dt <= REFRACTORY_MIN_TURNS)
    return { suppress: true, reason: 'refractory', resetStability: false }
  const rWm = (1 + (19 / 81) * (dt / Math.max(0.1, entry.stability))) ** -0.5
  const tau = queryKey && entry.lastQueryKey === queryKey ? TAU_SAME_QUERY : TAU_NEW_QUERY
  return {
    suppress: rWm > tau,
    reason: rWm > tau ? 'fsrs-refractory' : 'decayed',
    resetStability: false,
  }
}

/** @param {any} seen @param {string} queryKey @param {Array<{path: string, hash?: string|null, sectionId?: string|null, resetStability?: boolean, hint?: boolean, stamp?: string, titleKey?:string}>} items */
export function recordRecallDeliveries(seen, queryKey, items) {
  const tracker = getTracker(seen)
  for (const item of items) {
    const sec = optStr(item.sectionId)
    const k = entryKey(item.path, sec)
    const prior =
      tracker.entries.get(k) ??
      (sec === null ? null : tracker.entries.get(entryKey(item.path, null)))
    const keep = Boolean(prior) && !item.resetStability
    const sNext = keep
      ? Math.min(FSRS_MAX_STABILITY, prior.stability * (1 + FSRS_BETA))
      : FSRS_INIT_STABILITY
    const next = {
      lastTurn: tracker.turn,
      stability: sNext,
      exposures: keep ? prior.exposures + 1 : 1,
      hash: optStr(item.hash),
      sectionId: sec,
      lastQueryKey: queryKey || null,
      hint: item.hint === true,
      stamp: item.stamp,
      titleKey: item.titleKey,
    }
    tracker.entries.set(k, next)
    if (sec !== null) tracker.entries.set(entryKey(item.path, null), { ...next })
    if (seen && typeof seen.add === 'function') seen.add(item.path)
  }
  if (tracker.entries.size > MAX_RECALL_ENTRIES) {
    const dead = [...tracker.entries.entries()].sort((a, b) => a[1].lastTurn - b[1].lastTurn)
    for (const [k] of dead.slice(0, tracker.entries.size - MAX_RECALL_ENTRIES))
      tracker.entries.delete(k)
  }
}

/** @param {any} seen */
export function serializeRecallTracker(seen) {
  const tracker = getTracker(seen)
  const rows = [...tracker.entries.entries()]
    .filter(([k]) => !k.endsWith('\0*') || !tracker.entries.get(k)?.sectionId)
    .sort((a, b) => a[1].lastTurn - b[1].lastTurn)
    .slice(-MAX_RECALL_ENTRIES)
    .map(([k, e]) => [
      k.split('\0')[0],
      e.lastTurn,
      e.stability,
      e.exposures,
      e.hash,
      e.sectionId,
      e.lastQueryKey,
      ...(e.stamp
        ? [!!e.hint, e.stamp, ...(e.titleKey ? [e.titleKey] : [])]
        : e.hint
          ? [true]
          : []),
    ])
  return {
    turn: tracker.turn,
    entries: rows,
    ...(tracker.held?.length ? { held: tracker.held } : {}),
    ...(tracker.focus ? { focus: tracker.focus } : {}),
  }
}

/** @param {any} seen @param {unknown} raw */
export function hydrateRecallTracker(seen, raw) {
  const tracker = getTracker(seen)
  tracker.entries.clear()
  const obj = raw && typeof raw === 'object' ? /** @type {any} */ (raw) : null
  tracker.turn = obj && Number.isSafeInteger(obj.turn) && obj.turn >= 0 ? obj.turn : 0
  tracker.held = Array.isArray(obj?.held)
    ? obj.held.slice(-8).filter((v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v))
    : []
  tracker.focus =
    typeof obj?.focus === 'string' &&
    /^[a-f0-9]{64}:[a-f0-9]{64}(?:\/[1-9]\d{0,14}:[a-f0-9]{64}){1,3}$/u.test(obj.focus)
      ? obj.focus
      : obj?.focus === undefined
        ? undefined
        : ''
  for (const row of Array.isArray(obj?.entries) ? obj.entries.slice(-MAX_RECALL_ENTRIES) : []) {
    if (!Array.isArray(row) || row.length < 7 || typeof row[0] !== 'string') continue
    const [path, lastTurn, stability, exposures, hash, sectionId, lastQueryKey] = row
    if (!Number.isSafeInteger(lastTurn) || !Number.isFinite(stability) || stability <= 0) continue
    const rec = {
      lastTurn,
      stability: Math.min(FSRS_MAX_STABILITY, stability),
      exposures: Number.isSafeInteger(exposures) && exposures > 0 ? exposures : 1,
      hash: optStr(hash),
      sectionId: optStr(sectionId),
      lastQueryKey: optStr(lastQueryKey),
      hint: row[7] === true,
      titleKey:
        typeof row[9] === 'string' && /^\d{1,3}:[a-f0-9]{64}$/u.test(row[9]) ? row[9] : undefined,
      stamp: typeof row[8] === 'string' && /^[a-f0-9]{64}$/u.test(row[8]) ? row[8] : undefined,
    }
    tracker.entries.set(entryKey(path, rec.sectionId), rec)
    if (rec.sectionId !== null) tracker.entries.set(entryKey(path, null), { ...rec })
  }
}
