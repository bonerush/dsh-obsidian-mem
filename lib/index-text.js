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
