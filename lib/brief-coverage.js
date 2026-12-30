import { blood } from './blood.js'

export const MIN_BRIEF_BUDGET_CHARS = 256
export const DEFAULT_BRIEF_BUDGET_CHARS = 6000

function compose(operation, input) {
  const { sections, preamble, extras = [], budget, footer = '', route, count } = input
  const result = blood(operation, {
    sections: sections.map(({ key, title, units, considered, quote }) => ({
      key,
      title,
      units,
      considered: considered ?? units.length,
      quote: !!quote,
    })),
    preamble,
    extras,
    budget,
    footer,
    coverage: (input.includeCoverage ?? input.allowCoverageNote) !== false,
    offsets: route?.offsets ?? [],
    path: route?.path ?? '',
    exact: count ?? null,
  })
  if (!result)
    throw new RangeError(
      `briefBudgetChars (${budget}) is too small for the brief preamble and footer; the minimum useful budget is ${MIN_BRIEF_BUDGET_CHARS}`,
    )
  const { text, chars, omitted, truncated, coverage } = result
  return { text, charCount: chars, omitted, truncated, coverage }
}

/** Fit complete sections, coverage notices and the footer within the host budget. */
export function composeBrief(input) {
  return compose('brief', input)
}

/** Render a fixed prefix to determine the minimum cost of the priority items. */
export function renderBrief(input) {
  return compose('brief', { ...input, budget: 0 })
}

/** The unified workspace already quotes individual lines before assembly. */
export function composeAreaBrief(sections, preamble, budget) {
  return compose('scoped_brief', { sections, preamble, budget })
}

/** The original limit remains visible even when the compact preview fits a smaller one. */
export function footerFactory({ budget, hotCapacity, hotChars, updated, indexState }) {
  const state =
    indexState.status === 'ready'
      ? 'index ready'
      : `index not-ready: ${clamp(indexState.reason ?? 'unknown')}`
  return `/${budget} chars, hot ${hotChars}/${hotCapacity}, updated ${clamp(updated)}, ${state}`
}

export const clamp = (value) => [...String(value ?? '')].slice(0, 40).join('')

/** Count source items before any presentation limit. */
export function totalUnits(sections) {
  return sections.reduce((total, section) => total + section.units.length, 0)
}

/** Format only the bounded list of skipped sections for diagnostics. */
export function coverageFooterField(coverage) {
  const rows = coverage.sections.filter((row) => row?.omitted > 0)
  if (!rows.length) return null
  return (
    blood(
      'coverage',
      rows.map(({ key, considered, shown, omitted }) => ({
        key,
        title: '',
        considered,
        shown,
        omitted,
      })),
    ) || null
  )
}
