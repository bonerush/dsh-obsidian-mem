import { blood, keysForCall } from './blood.js'
import { extractNoteLinks } from './graph-links.js'
import { localDate } from './note-health.js'

export const APPRAISAL_CODES = Object.freeze([
  'review-overdue',
  'dead-link',
  'unverified',
  'duplicate-title',
  'contested',
])

export const APPRAISAL_SEVERITIES = Object.freeze({
  'review-overdue': 'error',
  'dead-link': 'error',
  unverified: 'warn',
  'duplicate-title': 'warn',
  contested: 'info',
})
export const UNVERIFIED_CONFIDENCE = 0.5
export const DEFAULT_MAX_NOTES = 200
export const DEFAULT_MAX_MS = 500
export const DEFAULT_MAX_FINDINGS = 20
const MAX_LINKS_PER_NOTE = 20,
  MAX_DETAIL_CHARS = 160

const req = (ok, msg) => {
  if (!ok) throw new RangeError(msg)
}

/** Normalize a title for duplicate-title grouping. @param {unknown} title @returns {string} */
export const titleKey = (title) =>
  String(title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()

/** Extract bounded vault-relative wikilink targets from `text`. @param {string} text @returns {string[]} */
export const linkTargets = (text) =>
  extractNoteLinks(String(text ?? ''))
    .filter(
      (t) =>
        t !== '' &&
        !t.startsWith('/') &&
        !t.startsWith('http://') &&
        !t.startsWith('https://') &&
        !t.split('/').includes('..'),
    )
    .slice(0, MAX_LINKS_PER_NOTE)

function optionInt(value, fallback, min, max, name) {
  if (value === undefined) return fallback
  req(
    Number.isSafeInteger(value) && value >= min && value <= max,
    `appraiseNotes.${name} must be an integer in ${min}..${max}`,
  )
  return value
}

const findingOf = (code, record, detail) => ({
  code,
  severity: APPRAISAL_SEVERITIES[code],
  path: String(record.path),
  title: String(record.title ?? ''),
  detail: String(detail).slice(0, MAX_DETAIL_CHARS),
})

// Keep clock reads, Unicode normalization, link resolution and ECMAScript
// decimal rendering at the host boundary. No note bodies enter the report.
function metadata(record, options) {
  const data = record.data ?? {}
  const raw = data.confidence
  const confidence = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
  const status = typeof record.status === 'string' ? record.status : data.status
  return {
    checked: true,
    contested: status === 'contested',
    review:
      typeof data.review_after === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(data.review_after)
        ? data.review_after
        : '',
    assertion: typeof data.assertion === 'string',
    confidence: Number.isFinite(confidence) ? confidence : null,
    decimal: Number.isFinite(confidence) ? String(confidence) : '',
    link: options.resolves
      ? (linkTargets(record.body).find((target) => !options.resolves(target, record)) ?? null)
      : null,
  }
}

/** Appraise a bounded set of note records deterministically within `maxNotes`, `maxMs`, and `maxFindings`. @param {object[]} records @param {object} [options] @returns {{findings: object[], total: number, truncated: boolean, scanned: number}} */
export function appraiseNotes(records, options = {}) {
  req(Array.isArray(records), 'appraiseNotes requires an array of records')
  const maxNotes = optionInt(options.maxNotes, DEFAULT_MAX_NOTES, 1, 1000, 'maxNotes')
  const maxMs = optionInt(options.maxMs, DEFAULT_MAX_MS, 0, 60_000, 'maxMs')
  const maxFindings = optionInt(options.maxFindings, DEFAULT_MAX_FINDINGS, 1, 100, 'maxFindings')
  req(
    options.now === undefined || typeof options.now === 'function',
    'appraiseNotes.now must be a function',
  )
  req(
    options.resolves === undefined || typeof options.resolves === 'function',
    'appraiseNotes.resolves must be a function',
  )
  const now = options.now ?? Date.now,
    started = now(),
    today = options.today ?? localDate(new Date())
  req(
    typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(today),
    'appraiseNotes.today must be YYYY-MM-DD',
  )
  const { id } = keysForCall()
  const rows = Array.from(records.slice(0, maxNotes), (r) => ({
    path: String(r?.path ?? ''),
    group: id(String(r?.type ?? '') + '\u0000' + titleKey(r?.title)),
    kind: typeof r?.type === 'string' ? r.type : '',
    valid: typeof r?.path === 'string',
    checked: false,
  }))
  let scanned = 0
  for (const row of rows) {
    if (now() - started > maxMs) break
    const record = records[scanned++]
    if (row.valid) Object.assign(row, metadata(record, options))
  }
  const report = blood('appraise', {
    records: rows,
    limit: maxFindings,
    today,
    threshold: UNVERIFIED_CONFIDENCE,
  })
  const findings = report.findings.map(({ code, index, detail }) =>
    findingOf(code, records[index], detail),
  )
  return {
    findings,
    total: report.total,
    truncated: scanned < records.length || report.total > findings.length,
    scanned,
  }
}
