import {
  ARCHIVED_PREFIX,
  ARCHIVE_SECTION,
  ARCHIVE_TITLE,
  COMPACT_SECTIONS,
  HOT_ENTRY_PATTERN,
  HOT_SECTIONS,
  archiveLink,
  charCount,
  entryIdOf,
  isPointerLine,
  isTerminated,
  locateSection,
} from './hot-text.js'

/** Aggregate pointer line left in a zone after archival. */
export const archiveLine = (count, archivePath) =>
  `- ${ARCHIVED_PREFIX} ${count} 条 → ${archiveLink(archivePath)}|${ARCHIVE_TITLE}]]`

const AGGREGATE_POINTER_PATTERN = new RegExp(`^- ${ARCHIVED_PREFIX} (\\d+) 条 → \\[\\[`)

function pointerCount(line, archivePath) {
  const aggregate = AGGREGATE_POINTER_PATTERN.exec(line)
  if (aggregate) return Number(aggregate[1])
  if (!isPointerLine(line, archivePath)) return 0
  const ids = entryIdOf(line)
  return ids ? ids.split(',').length : 0
}

function pointerLinesOf(lines, zone, text, archivePath) {
  const found = []
  for (let index = 0; index < lines.length; index += 1) {
    const count = pointerCount(lines[index], archivePath)
    if (count > 0 && isTerminated(index, lines, zone, text)) found.push({ index, count })
  }
  return found
}

/** Plan the minimal prefix of eligible entries to move so `text` shrinks below `trigger`. */
export function planArchive(
  text,
  { archivePath, excludeId = null, trigger, sections = [ARCHIVE_SECTION], mustHelp = false },
) {
  const { zones, candidates } = archiveCandidates(text, { archivePath, excludeId, sections })
  if (candidates.length === 0 || charCount(text) <= trigger) return { text, archived: [] }
  let plan = { text, archived: [] }
  for (let take = 1; take <= candidates.length; take += 1) {
    const chosen = candidates.slice(0, take)
    const nextText = applyPointers(text, zones, chosen, archivePath)
    plan = { text: nextText, archived: chosen.map((entry) => entry.line) }
    if (charCount(nextText) <= trigger) return plan
  }
  return mustHelp && charCount(plan.text) >= charCount(text) ? { text, archived: [] } : plan
}

/** Locate sections and eligible complete non-pointer entries in drain order. */
export function archiveCandidates(text, { archivePath, excludeId = null, sections }) {
  const zones = []
  const candidates = []
  for (const name of sections) {
    const zone = locateSection(text, name)
    if (!zone) continue
    zones.push(zone)
    const lines = zone.body.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const match = HOT_ENTRY_PATTERN.exec(line)
      if (
        match &&
        match[1] !== excludeId &&
        isTerminated(index, lines, zone, text) &&
        !isPointerLine(line, archivePath)
      ) {
        candidates.push({ id: match[1], index, line, zone })
      }
    }
  }
  return { zones, candidates }
}

/** Remove `chosen` entries from `zones` and splice one aggregate pointer per affected zone. */
export function applyPointers(text, zones, chosen, archivePath) {
  const byZone = new Map()
  for (const entry of chosen) {
    const indices = byZone.get(entry.zone) ?? []
    indices.push(entry.index)
    byZone.set(entry.zone, indices)
  }
  let next = text
  for (const zone of [...zones].sort((a, b) => b.bodyStart - a.bodyStart)) {
    const entryIndices = byZone.get(zone)
    if (!entryIndices) continue
    const lines = zone.body.split('\n')
    const pointers = pointerLinesOf(lines, zone, text, archivePath)
    const removed = new Set([...entryIndices, ...pointers.map((p) => p.index)])
    const count = entryIndices.length + pointers.reduce((sum, p) => sum + p.count, 0)
    const insertAt = Math.min(...removed)
    const kept = []
    let before = 0
    for (let i = 0; i < lines.length; i += 1) {
      if (removed.has(i)) continue
      if (i < insertAt) before += 1
      kept.push(lines[i])
    }
    kept.splice(before, 0, archiveLine(count, archivePath))
    next = `${next.slice(0, zone.bodyStart)}${kept.join('\n')}${next.slice(zone.bodyEnd)}`
  }
  return next
}

/** Compute per-zone `{ name, chars, entries, pointers, moveable }` counters. */
export function zoneStats(text, { archivePath, excludeId = null, sections = HOT_SECTIONS }) {
  const stats = []
  for (const name of sections) {
    const zone = locateSection(text, name)
    if (!zone) continue
    const lines = zone.body.split('\n')
    let entries = 0
    let pointers = 0
    let moveable = 0
    for (let i = 0; i < lines.length; i += 1) {
      const match = HOT_ENTRY_PATTERN.exec(lines[i])
      const pointer = isPointerLine(lines[i], archivePath)
      if ((!match && !pointer) || !isTerminated(i, lines, zone, text)) continue
      if (pointer) pointers += 1
      else {
        entries += 1
        if (match[1] !== excludeId) moveable += 1
      }
    }
    stats.push({ name, chars: charCount(zone.body), entries, pointers, moveable })
  }
  return stats
}

/** Derive automatic (`archivable`) and explicit (`compactable`) moveable counts. */
export function totalEligibility(sections) {
  const moveable = (name) => sections.find((z) => z.name === name)?.moveable ?? 0
  return {
    archivable: moveable(ARCHIVE_SECTION),
    compactable: COMPACT_SECTIONS.reduce((sum, name) => sum + moveable(name), 0),
  }
}

/** Human-readable semicolon-joined summary of zone statistics. */
export const describeZones = (sections) =>
  sections
    .map(
      (z) =>
        `${z.name}: ${z.chars} chars, ${z.entries} complete entries (${z.pointers} pointers, ${z.moveable} moveable)`,
    )
    .join('; ')

/** Fold legacy per-entry archive pointer lines per zone into a single aggregate pointer line. */
export function foldPointers(text, archivePath) {
  let next = text
  let removed = 0
  for (const name of COMPACT_SECTIONS) {
    const zone = locateSection(next, name)
    if (!zone) continue
    const lines = zone.body.split('\n')
    const pointers = pointerLinesOf(lines, zone, next, archivePath)
    if (pointers.length === 0) continue
    const aggregate = archiveLine(
      pointers.reduce((sum, p) => sum + p.count, 0),
      archivePath,
    )
    const first = pointers[0].index
    const dropped = new Set(pointers.slice(1).map((p) => p.index))
    const nextBody = lines
      .flatMap((line, i) => (i === first ? [aggregate] : dropped.has(i) ? [] : [line]))
      .join('\n')
    if (charCount(nextBody) >= charCount(zone.body)) continue
    next = `${next.slice(0, zone.bodyStart)}${nextBody}${next.slice(zone.bodyEnd)}`
    removed += pointers.length
  }
  return { text: next, removed }
}
