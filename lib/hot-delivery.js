import { createHash } from 'node:crypto'

/** Bounded hot-continuation cursor prefix. */
export const HOT_CURSOR_PREFIX = 'hd1'
/** Hard cursor character limit in tool arguments and briefs. */
export const HOT_CURSOR_MAX_CHARS = 256
/** Maximum automatic continuations per unchanged hot generation. */
export const MAX_AUTO_CONTINUATIONS = 2

const MAX_CURSOR_OFFSET = 10000
const PROJECT_CURSOR_PATTERN = /^[A-Za-z0-9._-]{1,64}$/u
const SOURCE_HASH_PATTERN = /^[0-9a-f]{64}$/u
const OFFSET_PATTERN = /^[0-9]{1,5}$/u

/** Render one injectable brief navigation line for a hot item. */
export function renderHotUnit(item) {
  const source = item?.source ?? null
  return `- [${item?.id ?? ''}] ${item?.text ?? ''}${source === null ? '' : ` — ${source}`}`
}

/** Code-point count of a rendered hot unit line. */
export const hotUnitCost = (item) => [...renderHotUnit(item)].length

/** Sha256 version over `(section, renderedLine)` for delivery acknowledgement. */
export const hotUnitVersion = (item) =>
  createHash('sha256')
    .update(JSON.stringify([item?.section ?? '', renderHotUnit(item)]), 'utf8')
    .digest('hex')

/** Normalize complete hot items into versioned injectable units. */
export const prepareHotUnits = (items) =>
  (Array.isArray(items) ? items : []).map((item) => ({
    id: item.id,
    section: item.section,
    text: item.text,
    source: item.source ?? null,
    version: hotUnitVersion(item),
    line: renderHotUnit(item),
    cost: hotUnitCost(item),
  }))

/** Partition normalized hot units into injectable vs oversized given `budget` and `reserveChars`. */
export function splitOversizedHotUnits(units, { budget, reserveChars }) {
  const injectable = []
  const oversized = []
  for (const unit of Array.isArray(units) ? units : []) {
    if (unit.cost + reserveChars > budget) {
      oversized.push({
        id: unit.id,
        version: unit.version,
        section: unit.section,
        source: unit.source,
        chars: unit.cost,
      })
    } else {
      injectable.push(unit)
    }
  }
  return { injectable, oversized }
}

/** Derive which unit records a composed brief actually emitted from `coverage`. */
export function emittedHotUnits({ mode, injectable = [], changed = [], coverage }) {
  const sections = Array.isArray(coverage?.sections) ? coverage.sections : []
  const shownOf = (key) => {
    const shown = sections.find((e) => e?.key === key)?.shown
    return Number.isSafeInteger(shown) && shown > 0 ? shown : 0
  }
  const emitted =
    mode === 'delta'
      ? changed.slice(0, shownOf('delta'))
      : [
          ...injectable.filter((u) => u.section === '强约束').slice(0, shownOf('hot-constraints')),
          ...injectable.filter((u) => u.section === '进行中').slice(0, shownOf('hot-active')),
        ]
  return { emitted, units: emitted }
}

/** Return id-sorted withdrawal records for acknowledged units absent from `currentIds`. */
export function removedHotUnits({ currentIds, acked }) {
  const removed = []
  for (const [id, previousVersion] of acked instanceof Map ? acked : new Map()) {
    if (!currentIds.has(id)) removed.push({ id, previousVersion })
  }
  return removed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

const cursorError = (message, withCode = true) => {
  const error = new RangeError(message)
  if (withCode) error.code = 'invalid-cursor'
  return error
}

/** Encode a bounded verifiable hot-continuation cursor. */
export function hotCursorFor({ projectId, sourceHash, offset }) {
  if (typeof projectId !== 'string' || !PROJECT_CURSOR_PATTERN.test(projectId)) {
    throw new RangeError('a hot cursor needs a filesystem-safe project id')
  }
  if (typeof sourceHash !== 'string' || !SOURCE_HASH_PATTERN.test(sourceHash)) {
    throw new RangeError('a hot cursor needs the full hot source hash')
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_CURSOR_OFFSET) {
    throw cursorError(`a hot cursor offset must be an integer between 0 and ${MAX_CURSOR_OFFSET}`)
  }
  const cursor = `${HOT_CURSOR_PREFIX}:${projectId}:${sourceHash}:${offset}`
  if (cursor.length > HOT_CURSOR_MAX_CHARS) {
    throw new RangeError(`a hot cursor must stay within ${HOT_CURSOR_MAX_CHARS} characters`)
  }
  return cursor
}

/** Decode and strictly validate a continuation cursor. */
export function parseHotCursor(cursor) {
  const invalid = (reason) => cursorError(`invalid hot continuation cursor: ${reason}`)
  if (typeof cursor !== 'string' || !cursor) throw invalid('not a string')
  if (cursor.length > HOT_CURSOR_MAX_CHARS) throw invalid('too long')
  const parts = cursor.split(':')
  if (parts.length !== 4) throw invalid('expected hd1:<projectId>:<sourceHash>:<offset>')
  const [prefix, projectId, sourceHash, rawOffset] = parts
  if (prefix !== HOT_CURSOR_PREFIX) throw invalid(`unknown prefix ${JSON.stringify(prefix)}`)
  if (!PROJECT_CURSOR_PATTERN.test(projectId)) throw invalid('project id')
  if (!SOURCE_HASH_PATTERN.test(sourceHash)) throw invalid('source hash')
  if (!OFFSET_PATTERN.test(rawOffset)) throw invalid('offset')
  const offset = Number(rawOffset)
  if (!Number.isSafeInteger(offset) || offset > MAX_CURSOR_OFFSET) {
    throw invalid('offset out of bounds')
  }
  return { projectId, sourceHash, offset }
}

/** Decide whether a pre-step should prepare another automatic continuation. */
export function continuationFor({ candidates, offset, attempts, turn, lastTurn = null }) {
  const remaining = Math.max(0, candidates - offset)
  const base = { offset, remaining, retry: attempts > 0 }
  if (remaining === 0) return { available: false, ...base, reason: 'complete' }
  if (attempts >= MAX_AUTO_CONTINUATIONS) return { available: false, ...base, reason: 'exhausted' }
  if (lastTurn !== null && lastTurn === turn) {
    return { available: false, ...base, reason: 'same-turn' }
  }
  return { available: true, ...base, reason: attempts > 0 ? 'retry' : 'next-window' }
}

/** Pack whole units into one continuation window without exceeding `budget - overheadChars`. */
export function packContinuation({ units, offset, budget, overheadChars }) {
  const list = Array.isArray(units) ? units : []
  const start = Number.isSafeInteger(offset) ? Math.max(0, offset) : 0
  const available = Math.max(0, budget - overheadChars)
  const packed = []
  let used = 0
  for (let i = start; i < list.length && used + list[i].cost + 1 <= available; i += 1) {
    packed.push(list[i])
    used += list[i].cost + 1
  }
  return {
    units: packed,
    nextOffset: start + packed.length,
    lines: packed.map((u) => u.line),
    charCount: overheadChars + used,
  }
}
