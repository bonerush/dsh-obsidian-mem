// @ts-check

export const HISTORY_STATUSES = Object.freeze(['superseded', 'archived'])
export const PROVISIONAL_STATUS = 'provisional'
export const RETIRED_SEARCH_STATUSES = Object.freeze([...HISTORY_STATUSES, 'deprecated'])
export const AUTOMATIC_EXCLUDED_STATUSES = Object.freeze([
  ...HISTORY_STATUSES,
  PROVISIONAL_STATUS,
  'deprecated',
  'contested',
  'retired',
  'withdrawn',
  'revoked',
  'retracted',
])

/** @param {unknown} status @returns {boolean} */
export function isAutomaticallyEligible(status) {
  if (typeof status !== 'string') return true
  return !AUTOMATIC_EXCLUDED_STATUSES.includes(status.trim().toLowerCase())
}

const WIKILINK_PATTERN = /!?\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g
const INLINE_CODE_PATTERN = /(`+)(?:[^`]|(?!\1)`)*?\1/gu
const identityText = (v) => (typeof v === 'string' && v.trim() !== '' ? v : null)

/** @param {Date} [now] @returns {string} */
export function localDate(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** @param {string} text @returns {string} */
export function proseWithoutCode(text) {
  return proseLines(text)
    .map((line) => (line === null ? '' : line.replace(INLINE_CODE_PATTERN, ' ')))
    .join('\n')
}

/** @param {string} text @returns {Array<string|null>} */
export function proseLines(text) {
  const lines = []
  let fence = null
  for (const line of text.split('\n')) {
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (opening !== null && opening[1][0] === fence[0] && opening[1].length >= fence.length) {
        fence = null
      }
      lines.push(null)
      continue
    }
    if (opening !== null) {
      fence = opening[1]
      lines.push(null)
      continue
    }
    lines.push(line)
  }
  return lines
}

/** @param {Record<string, any>|null|undefined} data @param {string} today @returns {{kind: string, severity: string, reviewAfter: string}|null} */
export function noteReviewFinding(data, today) {
  const date = typeof data?.review_after === 'string' ? data.review_after : null
  if (date === null || date >= today || HISTORY_STATUSES.includes(data?.status)) return null
  return { kind: 'expired-review', severity: 'info', reviewAfter: date }
}

/**
 * @param {string} body
 * @param {string} path
 * @param {((target: string, path: string) => boolean)|null} resolves
 * @returns {{targets: string[], findings: Array<{kind: string, target: string}>}}
 */
export function noteLinkAudit(body, path, resolves) {
  const [targets, findings] = [[], []]
  if (typeof resolves !== 'function') return { targets, findings }
  const seen = new Set()
  for (const line of proseLines(body ?? '')) {
    if (line === null) continue
    const spans = [...line.matchAll(INLINE_CODE_PATTERN)].map((m) => [
      m.index,
      m.index + m[0].length,
    ])
    for (const match of line.matchAll(WIKILINK_PATTERN)) {
      const bracket = match.index + (line[match.index] === '!' ? 1 : 0)
      if (spans.some(([s, e]) => bracket >= s && bracket < e)) continue
      const target = match[1].trim()
      if (target === '') continue
      targets.push(target)
      if (resolves(target, path) || seen.has(target)) continue
      seen.add(target)
      findings.push({ kind: 'dead-wikilink', target })
    }
  }
  return { targets, findings }
}

/**
 * @param {string} body
 * @param {string} path
 * @param {((target: string, path: string) => boolean)|null} resolves
 * @returns {Array<{kind: string, target: string}>}
 */
export function noteLinkFindings(body, path, resolves) {
  return noteLinkAudit(body, path, resolves).findings
}

/**
 * @param {Record<string, any>|null|undefined} data
 * @returns {{source: string|null, session: string|null, harness: string|null, supersedes: string|null}}
 */
export function noteProvenance(data) {
  return {
    source: identityText(data?.source),
    session: identityText(data?.session),
    harness: identityText(data?.harness),
    supersedes: identityText(data?.supersedes),
  }
}

/**
 * @param {Record<string, any>|null|undefined} data
 * @param {string|null} [projectId]
 * @returns {{kind: string, severity: string, missing: string[]}|null}
 */
export function noteProvenanceFinding(data, projectId = null) {
  if (data?.trust !== 'agent') return null
  const provenance = noteProvenance(data)
  const missing = []
  if (provenance.source === null) missing.push('source')
  if (provenance.harness === null) missing.push('harness')
  if (projectId !== null && data.project !== projectId) missing.push('project')
  if (missing.length === 0) return null
  return { kind: 'missing-provenance', severity: 'warn', missing }
}

/**
 * @param {string} target
 * @param {string} notePath
 * @param {Set<string>} filePaths
 * @param {Set<string>} foldedFiles
 * @returns {boolean}
 */
function resolvesVaultLink(target, notePath, filePaths, foldedFiles) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target) || target.startsWith('mailto:')) return true
  const cleaned = target.replace(/\.md$/i, '').replace(/^\.\//, '')
  if (cleaned === '') return true
  const directory = notePath.includes('/') ? `${notePath.slice(0, notePath.lastIndexOf('/'))}/` : ''
  const candidates = [cleaned, `${directory}${cleaned}`]
  for (const candidate of candidates) {
    if (filePaths.has(candidate) || filePaths.has(`${candidate}.md`)) return true
    const folded = candidate.toLowerCase()
    if (foldedFiles.has(folded) || foldedFiles.has(`${folded}.md`)) return true
  }
  return false
}

/** @param {Iterable<string>} filePaths @returns {(target: string, notePath: string) => boolean} */
export function createVaultLinkResolver(filePaths) {
  const paths = filePaths instanceof Set ? filePaths : new Set(filePaths)
  const folded = new Set([...paths].map((path) => path.toLowerCase()))
  return (target, notePath) => resolvesVaultLink(target, notePath, paths, folded)
}
