// @ts-check
import { IndexError, readNote } from './index-db.js'
import { extractMarkdownSections } from './markdown-sections.js'
import { anchorWindow, validateAnchor } from './read-anchor.js'

export const MAX_EXCERPT_LINES = 200
export const DEFAULT_EXCERPT_LINES = 40
export const MIN_EXCERPT_CHARS = 512
export const MAX_EXCERPT_CHARS = 24_000
export const DEFAULT_EXCERPT_CHARS = 4_000
export const MAX_TOC_ENTRIES = 24

const excerptBase = (note) => {
  /** @type {Record<string, string>} */
  const out = { view: 'excerpt', path: note.path, hash: note.hash }
  for (const k of ['title', 'type', 'status']) {
    if (typeof note[k] === 'string' && note[k] !== '') out[k] = note[k]
  }
  return { ...out, lineBase: 'body' }
}
const cpLen = (s) => [...String(s)].length
const fail = (Err, a, b) => {
  throw b === undefined ? new Err(a) : new Err(a, b)
}

const BOUNDS = {
  fromLine: [1, 1, Number.MAX_SAFE_INTEGER],
  maxLines: [DEFAULT_EXCERPT_LINES, 1, MAX_EXCERPT_LINES],
  maxChars: [DEFAULT_EXCERPT_CHARS, MIN_EXCERPT_CHARS, MAX_EXCERPT_CHARS],
}

function intBound(raw, spec, name) {
  const [fallback, min, max] = spec
  if (raw === undefined) return fallback
  if (!Number.isSafeInteger(raw) || raw < min || raw > max)
    fail(RangeError, `${name} must be an integer between ${min} and ${max}`)
  return raw
}

function resolveRange(note, bodyLines, sections, args, fromLine, maxLines) {
  if (args.section !== undefined && args.section !== null) {
    const wanted = String(args.section)
      .replace(/^\s*#+\s*/u, '')
      .trim()
    const q = JSON.stringify(wanted)
    const matches = sections.filter((s) => s.heading === wanted)
    if (matches.length === 0)
      fail(IndexError, 'section-not-found', `no heading ${q} in ${note.path}`)
    if (matches.length > 1) {
      const ranges = matches.map((m) => `L${m.fromLine}-${m.toLine}`).join(', ')
      fail(IndexError, 'ambiguous-section', `heading ${q} matched multiple ranges (${ranges})`)
    }
    let end = matches[0].toLine
    const startIdx = sections.indexOf(matches[0])
    for (let j = startIdx + 1; j < sections.length && sections[j].level > matches[0].level; j += 1)
      end = sections[j].toLine
    return { start: matches[0].fromLine, end, sectionName: matches[0].heading }
  }
  const total = bodyLines.length
  if (total === 0 && fromLine === 1) return { start: 1, end: 0, sectionName: null }
  if (fromLine > total)
    fail(IndexError, 'range-not-found', `fromLine ${fromLine} exceeds note body length (${total})`)
  return { start: fromLine, end: Math.min(total, fromLine + maxLines - 1), sectionName: null }
}

function finalizePayload(draft, maxChars) {
  let obj = { ...draft, chars: 0 }
  for (let pass = 0; pass < 6; pass += 1) {
    const len = cpLen(JSON.stringify(obj))
    if (len === obj.chars) break
    obj = { ...obj, chars: len }
  }
  const len = cpLen(JSON.stringify(obj))
  return len <= maxChars ? { ...obj, chars: len } : null
}

function bisectMax(hi, build) {
  let [lo, best] = [0, null]
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const built = build(mid)
    if (built) [best, lo] = [built, mid + 1]
    else hi = mid - 1
  }
  return best
}

function packExcerpt(note, bodyLines, fullToc, range, maxLines, maxChars) {
  const { start, end, sectionName } = range
  const total = bodyLines.length
  const slice = end >= start ? bodyLines.slice(start - 1, end) : []
  const base = excerptBase(note)
  const makeDraft = (k, clippedFirst, activeToc, includeHint = true) => {
    const text = clippedFirst !== null ? clippedFirst : slice.slice(0, k).join('\n')
    const toLine = k > 0 ? start + k - 1 : clippedFirst !== null ? start : Math.max(0, start - 1)
    const clipped = clippedFirst !== null || k < slice.length
    const truncated = Boolean(clipped || (sectionName !== null ? toLine < end : toLine < total))
    const nextLine = clippedFirst !== null ? start + 1 : toLine + 1
    const nextHint =
      includeHint && truncated && nextLine <= total
        ? `mem_read(path=${JSON.stringify(note.path)}, view="excerpt", fromLine=${nextLine}, maxLines=${maxLines})`
        : null
    return {
      ...base,
      section: sectionName,
      fromLine: start,
      toLine,
      text,
      truncated,
      maxChars,
      nextHint,
      toc: activeToc,
    }
  }
  const runFit = (includeHint) => {
    const toc = fullToc.slice()
    while (toc.length > 0 && !finalizePayload(makeDraft(0, null, toc, includeHint), maxChars - 120))
      toc.pop()
    const best = bisectMax(slice.length, (mid) =>
      finalizePayload(makeDraft(mid, null, toc, includeHint), maxChars),
    )
    if (best && (slice.length === 0 || best.toLine >= start)) return best
    if (slice.length > 0) {
      const chars = [...slice[0]]
      const clipped = bisectMax(chars.length, (cMid) =>
        finalizePayload(makeDraft(0, chars.slice(0, cMid).join(''), toc, includeHint), maxChars),
      )
      if (clipped && clipped.text.length > 0) return clipped
    }
    return best
  }
  const fitsText = (p) => Boolean(p && (slice.length === 0 || p.text.length > 0))
  const first = runFit(true)
  if (fitsText(first)) return first
  const noHint = runFit(false)
  if (fitsText(noHint)) return noHint
  const minimal =
    slice.length === 0 ? finalizePayload(makeDraft(0, null, [], false), maxChars) : null
  if (minimal) return minimal
  fail(
    IndexError,
    'budget-too-small',
    `minimum excerpt envelope exceeds maxChars (${maxChars}) for ${note.path}`,
  )
}

/** @param {{vaultRoot: string, home?: string, args: Record<string, any>, signal?: AbortSignal, check?: Function}} input */
export async function readNoteProjection({ vaultRoot, home, args, signal, check }) {
  const view = args.view ?? 'full'
  const { around } = args
  if (view !== 'full' && view !== 'excerpt') fail(RangeError, 'view must be "full" or "excerpt"')
  if (
    around !== undefined &&
    (view !== 'excerpt' || args.section !== undefined || args.fromLine !== undefined)
  )
    fail(RangeError, 'around requires view="excerpt" without section or fromLine')
  const needle = around === undefined ? null : validateAnchor(around)
  if (view === 'full') {
    if (args.fromLine !== undefined || args.maxLines !== undefined || args.maxChars !== undefined)
      fail(RangeError, 'fromLine, maxLines, and maxChars are only allowed when view is "excerpt"')
    const note = await readNote(vaultRoot, args.path, args.section, { home, check })
    return { kind: 'full', note }
  }
  if (args.section != null && (args.fromLine !== undefined || args.maxLines !== undefined))
    fail(RangeError, 'section is mutually exclusive with fromLine and maxLines in view="excerpt"')
  const fromLine = intBound(args.fromLine, BOUNDS.fromLine, 'fromLine')
  const maxLines = intBound(args.maxLines, BOUNDS.maxLines, 'maxLines')
  const maxChars = intBound(args.maxChars, BOUNDS.maxChars, 'maxChars')
  const note = await readNote(vaultRoot, args.path, null, { home })
  await check?.(note)
  signal?.throwIfAborted?.()
  if (needle !== null) {
    // Parse recovery may expose frontmatter or replacement characters as body text.
    if (note.parseError != null) fail(RangeError, 'around requires a readable note body')
    const passageAt = anchorWindow(note.body, needle, maxLines, maxChars)
    const base = { ...excerptBase(note), section: null, maxChars, nextHint: null, toc: [] }
    const value = bisectMax(maxChars, (radius) => {
      const span = passageAt(radius)
      // Folded whitespace may hide an arbitrarily long raw match.
      if (span.text.length > 2 * maxChars) return null
      return finalizePayload({ ...base, ...span }, maxChars)
    })
    if (!value) fail(IndexError, 'budget-too-small', 'around and metadata exceed maxChars')
    return { kind: 'excerpt', value }
  }
  const bodyLines = note.body === '' ? [] : note.body.split(/\r?\n/u)
  const sections = extractMarkdownSections(note.body)
  const toc = []
  for (const { heading, level, fromLine: f, toLine: t } of sections) {
    if (heading !== null && toc.length < MAX_TOC_ENTRIES)
      toc.push({ heading, level, fromLine: f, toLine: t })
  }
  const range = resolveRange(note, bodyLines, sections, args, fromLine, maxLines)
  return { kind: 'excerpt', value: packExcerpt(note, bodyLines, toc, range, maxLines, maxChars) }
}
