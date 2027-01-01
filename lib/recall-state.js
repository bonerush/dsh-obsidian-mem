// @ts-check
import { createHash } from 'node:crypto'

import { blood } from './blood.js'

const retention = blood('retention', {})
export const REFRACTORY_MIN_TURNS = retention.minimum
export const FSRS_INIT_STABILITY = retention.initial
export const FSRS_BETA = retention.beta
export const FSRS_MAX_STABILITY = retention.maximum
export const TAU_SAME_QUERY = retention.repeated
export const TAU_NEW_QUERY = retention.different
export const MAX_RECALL_ENTRIES = 64

/** @typedef {{lastTurn: number, stability: number, exposures: number, hash: string|null, sectionId: string|null, lastQueryKey: string|null, hint?: boolean,stamp?: string, titleKey?:string}} RecallEntry */
/** @type {WeakMap<object, {turn: number, entries: Map<string, RecallEntry>,focus?:string,held?:string[]}>} */
const TRACKERS = new WeakMap()
// An event must not advance the user-turn clock or introduce a new raw
// path into adapter state. Apply the ordinary one-turn refractory window.
const eventVersions = new WeakMap()
const eventId = ({ path, hash = null }) =>
  createHash('sha256')
    .update(JSON.stringify([path, hash]))
    .digest('hex')

/** Remember one verified event exposure without changing prompt focus. */
export function recordEventDelivery(seen, item) {
  const tracker = getTracker(seen)
  eventVersions.set(tracker, { turn: tracker.turn, version: eventId(item) })
}

/** Compare an event against the existing tracker without advancing it. */
export function eventSuppressed(seen, item) {
  return shouldSuppressRecall(getTracker(seen), item, '').suppress
}

/** @type {WeakMap<object, {hash: string|null, sectionId: string|null, semanticLead?: boolean}>} */
const HIT_META = new WeakMap()

const entryKey = (p, sec) => `${p}\0${sec ?? '*'}`
const optStr = (v) => (typeof v === 'string' && v !== '' ? v : null)

/** @param {object} hit @param {{hash?: unknown, sectionId?: unknown, semanticLead?: boolean}} meta */
export function recordHitMeta(hit, meta) {
  if (hit && typeof hit === 'object')
    HIT_META.set(hit, {
      hash: optStr(meta?.hash),
      sectionId: optStr(meta?.sectionId),
      semanticLead: meta?.semanticLead,
    })
}

/** @param {any} hit @returns {{hash: string|null, sectionId: string|null, semanticLead?: boolean}} */
export function readHitMeta(hit) {
  const m = hit && typeof hit === 'object' ? HIT_META.get(hit) : undefined
  return {
    hash: m?.hash ?? optStr(hit?.hash),
    semanticLead: m?.semanticLead ?? hit?.signals?.semanticLead,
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
  const event = eventVersions.get(tracker)
  if (event && tracker.turn - event.turn <= REFRACTORY_MIN_TURNS && event.version === eventId(hit))
    return { suppress: true, resetStability: false }
  const sec = optStr(hit?.sectionId)
  const exact = tracker.entries.get(entryKey(hit.path, sec))
  const star = exact ? undefined : tracker.entries.get(entryKey(hit.path, null))
  const entry = exact ?? (sec === null || star?.sectionId === null ? star : undefined)
  if (!entry) return blood('suppress', { seen: false })
  const h = optStr(hit?.hash)
  return blood('suppress', {
    seen: true,
    turns: tracker.turn - entry.lastTurn,
    stability: entry.stability,
    changed: entry.hash !== null && h !== null && entry.hash !== h,
    first: !!entry.hint && !hit.hint,
    repeated: !!queryKey && entry.lastQueryKey === queryKey,
  })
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
    const sNext = blood('stability', keep ? prior.stability : null)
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
    ...(eventVersions.has(tracker) ? { event: eventVersions.get(tracker) } : {}),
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
  eventVersions.delete(tracker)
  if (
    obj?.event &&
    /^[a-f0-9]{64}$/u.test(obj.event.version) &&
    Number.isSafeInteger(obj.event.turn) &&
    obj.event.turn <= tracker.turn
  )
    eventVersions.set(tracker, { turn: obj.event.turn, version: obj.event.version })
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
