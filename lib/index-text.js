// @ts-check

export const MAX_QUERY_TOKENS = 16
export const MAX_TOKEN_CHARS = 128
// The index includes the entire legacy CJK ranges, even punctuation inside them.
// Subtract them from words so an adjacent Latin run cannot swallow a bigram.
const CJK =
  /[\u3040-\u30ff\u3130-\u318f\u3400-\u4dbf\u4e00-\u9fff\ua960-\ua97f\uac00-\ud7af\uf900-\ufaff\u{20000}-\u{2fa1f}]/u
const FIRST_CJK = new RegExp('^' + CJK.source, 'u')
const WORD = String.raw`[[\p{L}\p{N}\p{M}]--${CJK.source}]`
const RUNS = new RegExp(`${CJK.source}+|${WORD}+`, 'gv')
const HEAD = new RegExp(`^${WORD}+`, 'v')
const TAIL = new RegExp(`${WORD}+$`, 'v')

/** Drop partial words at a cut, so "disarmed" cannot supply "armed". */
export function alignExcerpt(source, quote) {
  const part = quote.replace(/^…|…$/gu, '')
  const start = source.indexOf(part)
  if (start < 0) return ''
  const end = start + part.length
  let text = part
  if (TAIL.test(source.slice(Math.max(0, start - 2), start))) text = text.replace(HEAD, '')
  if (HEAD.test(source.slice(end, end + 2))) text = text.replace(TAIL, '')
  text = text.trim()
  return source.indexOf(text) === source.lastIndexOf(text) ? quote.replace(part, () => text) : ''
}

/** @param {string} char @returns {boolean} */
export const isCjkChar = (char) => FIRST_CJK.test(char)

/** @param {string} text @returns {{tokens: string[], latin: string[], bigrams: string[], loneCjk: string[]}} */
export function tokenizeText(text) {
  const result = { tokens: [], latin: [], bigrams: [], loneCjk: [] }
  const source = typeof text === 'string' ? text : ''
  for (const run of source.match(RUNS) ?? []) {
    if (!isCjkChar(run)) {
      const word = run.toLowerCase()
      if (word.length > MAX_TOKEN_CHARS) continue
      result.tokens.push(word)
      result.latin.push(word)
      continue
    }
    const chars = [...run]
    if (chars.length === 1) result.loneCjk.push(run)
    for (let i = 1; i < chars.length; i += 1) {
      const bigram = chars[i - 1] + chars[i]
      result.tokens.push(bigram)
      result.bigrams.push(bigram)
    }
  }
  return result
}

/** @param {string} text @returns {string[]} */
export const indexText = (text) => tokenizeText(text).tokens

/** Keep contextual sigma word-local. After dense misses, reuse the source's whole words. */
export function queryHits(tokens, ...fields) {
  const raw = tokens.length ? fields.join('\n') : ''
  const text = raw.includes('Σ') ? raw.replace(RUNS, (run) => run.toLowerCase()) : raw.toLowerCase()
  const scan = { misses: 0 }
  return tokens.filter((token) => {
    if (!token || isCjkChar(token)) return token && text.includes(token)
    for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + token.length)) {
      if (scan.misses >= 16) return (scan.words ??= text.match(RUNS) ?? []).includes(token)
      const end = i + token.length
      if (!TAIL.test(text.slice(Math.max(0, i - 2), i)) && !HEAD.test(text.slice(end, end + 2)))
        return true
      scan.misses++
    }
    return false
  }).length
}

/** Keep the ends of a distinct query and sample its middle in source order. */
export function spreadTerms(terms) {
  if (terms.length <= MAX_QUERY_TOKENS) return terms
  const middle = terms.slice(4, -6)
  const sample = Array.from({ length: 6 }, (_, i) => middle[Math.floor((i * middle.length) / 6)])
  return [...terms.slice(0, 4), ...sample, ...terms.slice(-6)]
}

/** Compare sums of reciprocal counts exactly, ignoring terms common to all tied windows. */
export function breakTie(chars, windows) {
  const first = windows[0]
  if (windows.length === 1) return first.i
  const counts = new Map(windows.flatMap((w) => w.terms).map((t) => [t, 0]))
  for (const t of first.terms) if (windows.every((w) => w.terms.includes(t))) counts.delete(t)
  for (const t of indexText(chars.join(''))) if (counts.has(t)) counts.set(t, counts.get(t) + 1)
  const factors = [...counts.values()].map((n) => n || 1)
  const unit = factors.reduce((p, n) => p * n, 1)
  const varying = first.terms.filter((t) => counts.has(t)).length
  const safe = Number.isSafeInteger(unit * varying)
  const big = safe ? 1n : factors.reduce((p, n) => p * BigInt(n), 1n)
  for (const [t, n] of counts) counts.set(t, safe ? unit / (n || 1) : big / BigInt(n || 1))
  const zero = safe ? 0 : 0n
  const score = (w) => w.terms.reduce((sum, t) => sum + (counts.get(t) ?? zero), zero)
  return windows.reduce((best, w) => (score(w) > score(best) ? w : best)).i
}
