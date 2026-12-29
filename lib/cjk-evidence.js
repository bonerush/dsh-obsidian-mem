// @ts-check
import { alignExcerpt, indexText, isCjkChar, MAX_QUERY_TOKENS, spreadTerms } from './index-text.js'
import { flatSource, safeExcerpt } from './user-source.js'

const STEP = 20
const HAN_PAIR = /^\p{Script=Han}{2}$/u
const COMMON = /^(?:怎么|这个|那个|什么|如何|刚才|具体)$/u

/** Keep the original term budget. A verbose setup should not hide an identifier at the end. */
export function planContextQuery(plan, query) {
  if (plan.branch !== 'tokens' || !plan.tokens.some(isCjkChar)) return plan
  const tokens =
    plan.tokens.length < MAX_QUERY_TOKENS
      ? plan.tokens
      : spreadTerms([...new Set(indexText(query))])
  return { ...plan, tokens, cjk: true }
}

/**
 * Reward locally rare pairs. Each pair votes at most once per window even
 * when repeated. Accumulate the ranges of windows containing it, avoiding
 * another tokenization at every stride. Fall back on mixed or astral text
 * so the offset arithmetic never cuts through a code point.
 * @param {object} hit
 * @param {string} body
 * @param {string[]} terms
 * @param {string} fallback
 */
export function refineCjkExcerpt(hit, body, terms, fallback) {
  if (!body || body.length <= 140 || terms.length < 2 || !terms.every((t) => HAN_PAIR.test(t)))
    return fallback
  const needles = [...new Set(terms.filter((t) => !COMMON.test(t)))]
  const cap = Math.min(120, [...fallback.slice(0, 240)].length) - 2
  if (needles.length < 2 || cap < 40) return fallback
  const source = flatSource(body.slice(0, 16384)).trim()
  if (source.length !== [...source].length || !source.isWellFormed() || source.length <= cap)
    return fallback
  const last = Math.ceil((source.length - cap) / STEP)
  const windows = new Float64Array(last + 2)
  const weights = new Map()
  for (const t of needles) {
    const hits = []
    for (let at = source.indexOf(t); at >= 0; at = source.indexOf(t, at + 1)) hits.push(at)
    if (!hits.length) continue
    const weight = 1 / Math.sqrt(hits.length)
    weights.set(t, weight)
    let done = -1
    for (const pos of hits) {
      const first = Math.max(done + 1, Math.ceil((pos + t.length - cap) / STEP))
      const end = Math.min(last, Math.floor(pos / STEP))
      if (first <= end) {
        windows[first] += weight
        windows[end + 1] -= weight
        done = end
      }
    }
  }
  const score = (s) => {
    let value = 0
    for (const [term, w] of weights) if (s.includes(term)) value += w
    return value
  }
  let at = -1,
    end = -1,
    best = Math.max(1, score(fallback)),
    sum = 0
  for (let j = 0; j <= last; j++) {
    sum += windows[j]
    if (sum > best + 0.00001) {
      at = j * STEP
      end = at
      best = sum
    } else if (at >= 0 && Math.abs(sum - best) < 0.00001 && j * STEP === end + STEP) end = j * STEP
  }
  if (at < 0) return fallback
  // The leftmost tie often ends at the clue, cutting off the answer.
  // Never average across a lower-scoring gap between separate passages.
  at += Math.floor((end - at) / 2)
  const result =
    (at ? '…' : '') +
    source.slice(at, at + cap) +
    (at + cap < source.length || body.length > 16384 ? '…' : '')
  return safeExcerpt(hit, body, result, fallback, score, alignExcerpt)
}
