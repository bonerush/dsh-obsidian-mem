// @ts-check
import { IndexError, readNote } from './index-db.js'
import { blood } from './blood.js'
import { validateAnchor } from './read-anchor.js'

export const MAX_EXCERPT_LINES = 200
export const DEFAULT_EXCERPT_LINES = 40
export const MIN_EXCERPT_CHARS = 512
export const MAX_EXCERPT_CHARS = 24_000
export const DEFAULT_EXCERPT_CHARS = 4_000
export const MAX_TOC_ENTRIES = 24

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
  // Parse recovery can expose frontmatter as body text. Only pass the
  // verified body and public metadata to the projection engine.
  if (needle !== null && note.parseError != null)
    fail(RangeError, 'around requires a readable note body')
  const field = (key) => (typeof note[key] === 'string' ? note[key] : '')
  const answer = blood('excerpt', {
    path: note.path,
    hash: note.hash,
    body: note.body,
    title: field('title'),
    kind: field('type'),
    status: field('status'),
    section:
      args.section == null
        ? null
        : String(args.section)
            .replace(/^\s*#+\s*/u, '')
            .trim(),
    start: fromLine,
    max_lines: maxLines,
    max_chars: maxChars,
    around: needle,
  })
  if (answer.code === 'range') fail(RangeError, answer.message)
  if (!answer.value) fail(IndexError, answer.code, answer.message)
  const { value } = answer
  if (needle !== null) {
    // Anchored excerpts have always placed the paging envelope first.
    const { fromLine, toLine, text, truncated, chars, ...base } = value
    return { kind: 'excerpt', value: { ...base, text, fromLine, toLine, truncated, chars } }
  }
  return { kind: 'excerpt', value }
}
