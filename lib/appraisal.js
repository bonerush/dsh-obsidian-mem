// Deterministic memory appraisal rules behind `mem_admin(action='appraise')`.
import { extractNoteLinks } from './graph-links.js'
import { localDate } from './note-health.js'

/** Finding codes in canonical sort order. */
export const APPRAISAL_CODES = Object.freeze([
  'review-overdue',
  'dead-link',
  'unverified',
  'duplicate-title',
  'contested',
])
/** Fixed severity per appraisal code. */
export const APPRAISAL_SEVERITIES = Object.freeze({
  'review-overdue': 'error',
  'dead-link': 'error',
  unverified: 'warn',
  'duplicate-title': 'warn',
  contested: 'info',
})
const PROVENANCE_TYPES = Object.freeze(['decision', 'gotcha', 'convention'])
/** Minimum confidence required before a note counts as verified. */
export const UNVERIFIED_CONFIDENCE = 0.5
/** Default note window bound. */
export const DEFAULT_MAX_NOTES = 200
/** Default wall-clock budget in milliseconds. */
export const DEFAULT_MAX_MS = 500
/** Default maximum returned findings. */
export const DEFAULT_MAX_FINDINGS = 20
const MAX_LINKS_PER_NOTE = 20,
  MAX_DETAIL_CHARS = 160,
  SEVERITY_RANK = { error: 0, warn: 1, info: 2 }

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

function appraiseOneRecord(r, options, today, findings) {
  if (!r || typeof r !== 'object' || typeof r.path !== 'string') return
  const data = r.data && typeof r.data === 'object' ? r.data : {}
  if ((typeof r.status === 'string' ? r.status : data.status) === 'contested')
    findings.push(findingOf('contested', r, 'status is contested; confirm or supersede'))
  if (
    typeof data.review_after === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/u.test(data.review_after) &&
    data.review_after < today
  )
    findings.push(
      findingOf('review-overdue', r, `review_after ${data.review_after} is before ${today}`),
    )
  if (PROVENANCE_TYPES.includes(r.type)) {
    const assertion = typeof data.assertion === 'string' ? data.assertion : null
    const rawConf =
      typeof data.confidence === 'string' && data.confidence.trim() !== ''
        ? Number(data.confidence)
        : data.confidence
    const confidence =
      typeof rawConf === 'number' && Number.isFinite(rawConf) && rawConf >= 0 && rawConf <= 1
        ? rawConf
        : null
    if (assertion === null || (confidence !== null && confidence < UNVERIFIED_CONFIDENCE)) {
      findings.push(
        findingOf(
          'unverified',
          r,
          assertion === null
            ? 'no assertion field'
            : `confidence ${confidence} is below ${UNVERIFIED_CONFIDENCE}`,
        ),
      )
    }
  }
  if (typeof options.resolves === 'function') {
    const dead = linkTargets(r.body).find((t) => !options.resolves(t, r))
    if (dead !== undefined) findings.push(findingOf('dead-link', r, `unresolved wikilink: ${dead}`))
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

  const byTitle = new Map()
  for (const r of records.slice(0, maxNotes)) {
    const key = `${String(r?.type ?? '')}\u0000${titleKey(r?.title)}`
    let list = byTitle.get(key)
    if (!list) byTitle.set(key, (list = []))
    list.push(r)
  }

  const findings = []
  let scanned = 0,
    truncated = false
  for (const r of records) {
    if (scanned >= maxNotes || now() - started > maxMs) {
      truncated = true
      break
    }
    scanned += 1
    appraiseOneRecord(r, options, today, findings)
  }
  for (const group of byTitle.values()) {
    if (group.length < 2 || typeof group[0]?.path !== 'string') continue
    const sample = group
      .map((r) => r.path)
      .slice(0, 3)
      .join(', ')
    findings.push(
      findingOf('duplicate-title', group[0], `${group.length} notes share this title (${sample})`),
    )
  }
  findings.sort(
    (l, r) =>
      SEVERITY_RANK[l.severity] - SEVERITY_RANK[r.severity] ||
      (l.path < r.path ? -1 : l.path > r.path ? 1 : 0),
  )
  const bounded = findings.slice(0, maxFindings)
  return {
    findings: bounded,
    total: findings.length,
    truncated: truncated || findings.length > bounded.length,
    scanned,
  }
}
