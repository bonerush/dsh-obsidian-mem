export const MIN_BRIEF_BUDGET_CHARS = 256

export const DEFAULT_BRIEF_BUDGET_CHARS = 6000

const MAX_FOOTER_FIELD_CHARS = 40

function charCount(text) {
  return [...String(text)].length
}

export function composeBrief({
  sections,
  preamble,
  extras,
  budget,
  footer,
  allowCoverageNote = true,
  omissionNotice = null,
}) {
  const total = totalUnits(sections)
  const routeNotice = typeof omissionNotice === 'function' ? omissionNotice : null
  const includeCoverage = allowCoverageNote !== false && budget >= 600
  const assemble = (
    count,
    notes,
    withCoverage = includeCoverage,
    withRoute = routeNotice !== null,
  ) =>
    renderBrief({
      sections,
      count,
      preamble,
      extras: notes,
      footer,
      coverage: coverageOf(sections, count),
      includeCoverage: withCoverage,
      omissionNotice: withRoute ? routeNotice : null,
    })
  const fits = (count, notes, withCoverage = includeCoverage, withRoute = routeNotice !== null) =>
    assemble(count, notes, withCoverage, withRoute).charCount <= budget
  if (fits(total, extras)) return assemble(total, extras)
  const bounded = Math.max(0, total - 1)
  const bisect = (withCoverage, withRoute) => {
    let low = 0
    let high = bounded
    let best = -1
    while (low <= high) {
      const middle = (low + high) >> 1
      if (fits(middle, extras, withCoverage, withRoute)) {
        best = middle
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    return best
  }
  let best = bisect(includeCoverage, routeNotice !== null)
  if (best >= 0) return assemble(best, extras)
  best = bisect(false, false)
  if (best >= 0) return assemble(best, extras, false, false)
  for (let keep = extras.length - 1; keep >= 0; keep -= 1) {
    const notes = extras.slice(0, keep)
    if (fits(0, notes, false, false)) return assemble(0, notes, false, false)
  }
  throw new RangeError(
    `briefBudgetChars (${budget}) is too small for the brief preamble and footer; the minimum useful budget is ${MIN_BRIEF_BUDGET_CHARS}`,
  )
}

export function renderBrief({
  sections,
  count,
  preamble,
  extras,
  footer,
  coverage,
  includeCoverage = true,
  omissionNotice = null,
}) {
  const included = []
  let seen = 0
  for (const section of sections) {
    const take = Math.max(0, Math.min(section.units.length, count - seen))
    seen += section.units.length
    if (take > 0) included.push({ ...section, units: section.units.slice(0, take) })
  }
  const omitted = coverage.omitted
  const unitsTotal = sections.reduce((total, section) => total + section.units.length, 0)
  const truncated = coverage.shown < unitsTotal
  const notes = [...extras]
  if (omitted > 0) {
    const coverageText = includeCoverage ? coverageNote(coverage) : null
    const routeText =
      coverageText === null && typeof omissionNotice === 'function'
        ? omissionNotice(coverage)
        : null
    notes.push(coverageText ?? routeText ?? `（简报预算已满，省略 ${omitted} 条完整条目。）`)
  }
  const blocks = [preamble, ...included.map(renderSection), ...notes].filter(
    (block) => block !== '',
  )
  const content = blocks.join('\n\n')
  let used = charCount(content)
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const text = `${content}\n\n${footer(used, omitted, includeCoverage ? coverageFooterField(coverage) : null)}`
    const next = charCount(text)
    if (next === used) return { text, charCount: next, omitted, truncated, coverage }
    used = next
  }
  const text = `${content}\n\n${footer(used, omitted, includeCoverage ? coverageFooterField(coverage) : null)}`
  return { text, charCount: charCount(text), omitted, truncated, coverage }
}

function renderSection(section) {
  const lines = section.units.map((unit) => (section.quote ? `> ${unit}` : unit))
  return `## ${section.title}\n${lines.join('\n')}`
}

export function footerFactory({ budget, hotCapacity, hotChars, updated, indexState }) {
  const state =
    indexState.status === 'ready'
      ? 'index ready'
      : `index not-ready: ${clamp(indexState.reason ?? 'unknown')}`
  const revision = clamp(updated)
  return (used, omitted, coverageField = null) => {
    const parts = [
      `${used}/${budget} chars`,
      `hot ${hotChars}/${hotCapacity}`,
      `updated ${revision}`,
      state,
    ]
    if (omitted > 0) parts.push(`omitted ${omitted}`)
    if (coverageField !== null) parts.push(`coverage=${coverageField}`)
    return `<!-- brief: ${parts.join(', ')} -->`
  }
}

export const clamp = (value) => fit(String(value ?? ''), MAX_FOOTER_FIELD_CHARS)

export function totalUnits(sections) {
  return sections.reduce((total, section) => total + section.units.length, 0)
}

export function coverageOf(sections, count) {
  const entries = []
  let considered = 0
  let shown = 0
  let seen = 0
  for (const section of sections) {
    const total = section.considered ?? section.units.length
    const taken = Math.max(0, Math.min(section.units.length, count - seen))
    seen += section.units.length
    considered += total
    shown += taken
    entries.push({
      key: section.key,
      title: section.title,
      considered: total,
      shown: taken,
      omitted: total - taken,
    })
  }
  return { sections: entries, considered, shown, omitted: considered - shown }
}

const COVERAGE_PRIORITY = Object.freeze([
  'hot-constraints',
  'hot-active',
  'conventions',
  'preferences',
  'hub',
  'view',
  'recent',
])
const MAX_COVERAGE_LINE_CHARS = 90
const MAX_COVERAGE_NOTE_CHARS = 300
const MAX_COVERAGE_LINES = 3

function omittedSections(coverage) {
  const rank = (key) => {
    const index = COVERAGE_PRIORITY.indexOf(key)
    return index === -1 ? COVERAGE_PRIORITY.length : index
  }
  const cut = coverage.sections.filter((section) => section.omitted > 0)
  const ordered = cut
    .slice()
    .sort((a, b) => rank(a.key) - rank(b.key))
    .slice(0, MAX_COVERAGE_LINES)
  return { ordered, truncated: cut.length > ordered.length }
}

function coverageNote(coverage) {
  const { ordered, truncated } = omittedSections(coverage)
  if (ordered.length === 0) return null
  const parts = ordered.map((s) =>
    fit(`${s.key} 显示 ${s.shown}/${s.considered}`, MAX_COVERAGE_LINE_CHARS),
  )
  const first = ordered[0]
  const more = truncated ? '等' : ''
  const hint = `其余用 mem_brief(section="${first.key}", offset=${first.shown}, limit=20) 逐页读取。`
  const text = `（记忆覆盖：${parts.join('；')}${more}；${hint}）`
  const points = [...text]
  return points.length <= MAX_COVERAGE_NOTE_CHARS
    ? text
    : points.slice(0, MAX_COVERAGE_NOTE_CHARS - 1).join('') + '）'
}

export function coverageFooterField(coverage) {
  const { ordered } = omittedSections(coverage)
  if (ordered.length === 0) return null
  return ordered.map((s) => `${s.key}:${s.shown}/${s.considered}`).join(',')
}

function fit(text, max) {
  const points = [...text]
  return points.length <= max ? text : points.slice(0, max).join('')
}
