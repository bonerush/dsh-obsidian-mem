// @ts-check
import { blood } from './blood.js'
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

function sectionsOf(text, sections) {
  return sections.flatMap((name) => {
    const zone = locateSection(text, name)
    return zone ? [{ name, zone }] : []
  })
}

// The Markdown recognizers are shared with the brief. Give the engine
// lengths and eligibility only. Retain original line identities on return.
function assess(text, archivePath, sections, operation, options = {}) {
  const groups = sections.map(({ name, zone }) => ({ name, zone, lines: zone.body.split('\n') }))
  const selected = new Map()
  for (const chosen of options.chosen ?? []) {
    if (!selected.has(chosen.zone)) selected.set(chosen.zone, new Set())
    selected.get(chosen.zone).add(chosen.index)
  }
  const plans = blood('hot', {
    operation,
    size: charCount(text),
    trigger: Number.isFinite(options.trigger) ? options.trigger : -1,
    must_help: options.mustHelp === true,
    pointer_width: charCount(archiveLine(0, archivePath)) - 1,
    zones: groups.map(({ zone, lines }) =>
      lines.map((line, i) => {
        const complete = isTerminated(i, lines, zone, text)
        const id = complete && HOT_ENTRY_PATTERN.exec(line)?.[1]
        const pointer = complete && isPointerLine(line, archivePath)
        const count = pointer ? pointerCount(line, archivePath) : 0
        return {
          chars: charCount(line),
          entry: !!id,
          pointer,
          count: Number.isSafeInteger(count) ? count : 0,
          excluded: !!id && options.excludeId === id,
          selected: selected.get(zone)?.has(i) ?? false,
        }
      }),
    ),
  })
  return groups.map((group, i) => ({ ...group, plan: plans[i] }))
}

function render(text, groups, archivePath) {
  let result = text
  for (const { zone, lines, plan } of [...groups].sort(
    (a, b) => b.zone.bodyStart - a.zone.bodyStart,
  )) {
    if (!plan.removed.length) continue
    const removed = new Set(plan.removed)
    const body = lines.filter((_, i) => !removed.has(i))
    body.splice(plan.removed[0], 0, archiveLine(plan.count, archivePath))
    result = result.slice(0, zone.bodyStart) + body.join('\n') + result.slice(zone.bodyEnd)
  }
  return result
}

/** Choose the shortest complete prefix that reaches the requested budget. */
export function planArchive(
  text,
  { archivePath, excludeId = null, trigger, sections = [ARCHIVE_SECTION], mustHelp = false },
) {
  if (charCount(text) <= trigger) return { text, archived: [] }
  const groups = assess(text, archivePath, sectionsOf(text, sections), 'plan', {
    excludeId,
    trigger,
    mustHelp,
  })
  return {
    text: render(text, groups, archivePath),
    archived: groups.flatMap(({ lines, plan }) => plan.archived.map((i) => lines[i])),
  }
}

/** Preserve the zone identity used by an explicit plan. */
export function archiveCandidates(text, { archivePath, excludeId = null, sections }) {
  const groups = assess(text, archivePath, sectionsOf(text, sections), 'inspect', { excludeId })
  return {
    zones: groups.map(({ zone }) => zone),
    candidates: groups.flatMap(({ zone, lines, plan }) =>
      plan.candidates.map((index) => ({
        id: entryIdOf(lines[index]),
        index,
        line: lines[index],
        zone,
      })),
    ),
  }
}

/** Apply an explicit candidate selection without touching any other zone. */
export function applyPointers(text, zones, chosen, archivePath) {
  return render(
    text,
    assess(
      text,
      archivePath,
      zones.map((zone) => ({ zone, name: '' })),
      'apply',
      { chosen },
    ),
    archivePath,
  )
}

/** Count complete entries and references using the same criteria as archival. */
export function zoneStats(text, { archivePath, excludeId = null, sections = HOT_SECTIONS }) {
  return assess(text, archivePath, sectionsOf(text, sections), 'inspect', { excludeId }).map(
    ({ zone, name, plan }) => ({
      name,
      chars: charCount(zone.body),
      entries: plan.entries,
      pointers: plan.pointers,
      moveable: plan.candidates.length,
    }),
  )
}

export function totalEligibility(sections) {
  const moveable = (name) => sections.find((z) => z.name === name)?.moveable ?? 0
  return {
    archivable: moveable(ARCHIVE_SECTION),
    compactable: COMPACT_SECTIONS.reduce((sum, name) => sum + moveable(name), 0),
  }
}

export const describeZones = (sections) =>
  sections
    .map(
      (z) =>
        `${z.name}: ${z.chars} chars, ${z.entries} complete entries (${z.pointers} pointers, ${z.moveable} moveable)`,
    )
    .join('; ')

/** Fold legacy pointers only when doing so reclaims space. */
export function foldPointers(text, archivePath) {
  const groups = assess(text, archivePath, sectionsOf(text, COMPACT_SECTIONS), 'fold')
  return {
    text: render(text, groups, archivePath),
    removed: groups.reduce((total, group) => total + group.plan.removed.length, 0),
  }
}
