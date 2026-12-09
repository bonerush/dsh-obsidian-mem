// @ts-check

export const MAX_QUERY_TOKENS = 16
export const MAX_TOKEN_CHARS = 128
const CJK_RANGES = Object.freeze([
  [0x3040, 0x30ff], // hiragana + katakana
  [0x3130, 0x318f], // hangul compatibility jamo
  [0x3400, 0x4dbf], // CJK unified ideographs extension A
  [0x4e00, 0x9fff], // CJK unified ideographs
  [0xa960, 0xa97f], // hangul jamo extended-A
  [0xac00, 0xd7af], // hangul syllables
  [0xf900, 0xfaff], // CJK compatibility ideographs
  [0x20000, 0x2fa1f], // CJK extensions B+ (surrogate pairs)
])
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u

/** @param {string} char @returns {boolean} */
export function isCjkChar(char) {
  const code = char.codePointAt(0)
  return CJK_RANGES.some(([low, high]) => code >= low && code <= high)
}

/** @param {string} text @returns {{tokens: string[], latin: string[], bigrams: string[], loneCjk: string[]}} */
export function tokenizeText(text) {
  const tokens = []
  const latin = []
  const bigrams = []
  const loneCjk = []
  const source = typeof text === 'string' ? text : ''
  let run = ''
  let runIsCjk = false
  const flush = () => {
    if (run === '') return
    if (!runIsCjk) {
      const word = run.toLowerCase()
      if (word.length <= MAX_TOKEN_CHARS) {
        tokens.push(word)
        latin.push(word)
      }
    } else {
      const chars = [...run]
      if (chars.length === 1) {
        loneCjk.push(chars[0])
      } else {
        for (let i = 0; i + 1 < chars.length; i += 1) {
          const bigram = chars[i] + chars[i + 1]
          tokens.push(bigram)
          bigrams.push(bigram)
        }
      }
    }
    run = ''
  }
  for (const char of source) {
    if (isCjkChar(char)) {
      if (!runIsCjk) flush()
      runIsCjk = true
      run += char
    } else if (WORD_CHAR.test(char)) {
      if (runIsCjk) flush()
      runIsCjk = false
      run += char
    } else {
      flush()
    }
  }
  flush()
  return { tokens, latin, bigrams, loneCjk }
}

/** @param {string} text @returns {string[]} */
export function indexText(text) {
  return tokenizeText(text).tokens
}
