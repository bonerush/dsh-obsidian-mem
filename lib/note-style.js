// @ts-check

export const MAX_SENTENCE_CJK = 60
export const MAX_SENTENCE_WORDS = 25
export const MAX_SENTENCES = 5
const MIN_SENTENCE_CHARS = 4
export const STYLE_SEVERITIES = Object.freeze(['warn', 'downgrade'])
const HEDGE_PATTERNS = Object.freeze([
  /可能|也许|大概|似乎|或许|应该|等等|一些|若干|相关|适当|尽量|建议|最好|基本上|大致/gu,
  /\b(?:should|may|might|probably|possibly|perhaps|seems?|appears?|likely|roughly|approximately|several|various|etc)\b/giu,
])

const DEICTIC_PATTERN = /(?<!应)该(?![当有])|上述|前述|前者|后者|此(?=[\u4e00-\u9fff])/gu

function maskInline(markup) {
  return markup
    .replace(/`[^`]*`/gu, ' ')
    .replace(/\[\[[^\]]*\]\]/gu, ' ')
    .replace(/^>.*$/gmu, ' ')
}

/** @param {string} text @returns {string[]} */
export function splitSentences(text) {
  const masked = maskInline(text)
  return masked
    .split(/(?<=[。！？；])|(?<=[.!?])\s+|(?<=[;])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= MIN_SENTENCE_CHARS)
}

const LATIN_WORD = /\b[A-Za-z][A-Za-z0-9-]*/gu

/** @param {string} sentence @returns {number} */
export function sentenceLength(sentence) {
  const cjk = (sentence.match(/[\u4e00-\u9fff]/gu) ?? []).length
  if (cjk > 0) return cjk
  return (sentence.match(LATIN_WORD) ?? []).length
}

/** @param {string} text @returns {number} */
export function cjkShare(text) {
  const cjk = cjkCount(text)
  const latin = (text.match(/[A-Za-z]/gu) ?? []).length
  const total = cjk + latin
  return total === 0 ? 0 : cjk / total
}

function letterCount(text) {
  return cjkCount(text) + (text.match(/[A-Za-z]/gu) ?? []).length
}

function cjkCount(text) {
  return (text.match(/[\u4e00-\u9fff]/gu) ?? []).length
}

/** @param {string} title @param {string} body @returns {boolean} */
export function languagesAgree(title, body) {
  title = maskInline(title)
  body = maskInline(body)
  if (letterCount(title) === 0 || letterCount(body) === 0) return true
  const titleShare = cjkShare(title)
  const bodyShare = cjkShare(body)
  if (titleShare >= 0.5) return bodyShare >= 0.15
  if (titleShare <= 0.15) return bodyShare <= 0.5
  return true
}

/**
 * @param {{title?: unknown, body?: unknown}} note
 * @returns {Array<{rule: string, severity: 'warn'|'downgrade', message: string}>}
 */
export function styleFindings(note) {
  const title = typeof note?.title === 'string' ? note.title : ''
  const body = typeof note?.body === 'string' ? note.body : ''
  if (body.trim() === '') return []
  /** @type {Array<{rule: string, severity: 'warn'|'downgrade', message: string}>} */
  const findings = []
  /** @type {(rule: string, message: string, severity?: 'warn'|'downgrade') => void} */
  const add = (rule, message, severity = 'warn') => {
    findings.push({ rule, severity, message })
  }
  const sentences = splitSentences(body)
  if (sentences.length > MAX_SENTENCES) {
    add('sentences', `${sentences.length} sentences, beyond ${MAX_SENTENCES}`)
  }
  for (const s of sentences) {
    const len = sentenceLength(s)
    const max = /[\u4e00-\u9fff]/u.test(s) ? MAX_SENTENCE_CJK : MAX_SENTENCE_WORDS
    if (len > max)
      add('sentence-length', `${len} units in one sentence; split it (${first(s, 40)})`)
  }
  const prose = maskInline(body)
  const hedges = matches(prose, ...HEDGE_PATTERNS)
  if (hedges.length > 0)
    add('hedge', `open-ended qualifier ${list(hedges)}; state the bound or drop it`)
  const deictics = matches(prose, DEICTIC_PATTERN)
  if (deictics.length > 0)
    add('deictic', `a reference outside the note (${list(deictics)}); name the object`)
  if (title.trim() !== '' && !languagesAgree(title, body)) {
    add('language', 'body script differs from the title script', 'downgrade')
  }
  return findings
}

/** @param {Array<{severity: string}>} findings @returns {boolean} */
export function shouldDowngrade(findings) {
  return findings.some((finding) => finding.severity === 'downgrade')
}

function matches(text, ...patterns) {
  const found = []
  for (const pattern of patterns) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) found.push(match[0].toLowerCase())
  }
  return [...new Set(found)].sort()
}

function first(text, limit) {
  const trimmed = text.trim().replace(/\s+/gu, ' ')
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`
}

function list(values) {
  const shown = values.slice(0, 4)
  return `${shown.join(', ')}${values.length > shown.length ? ` +${values.length - shown.length}` : ''}`
}
