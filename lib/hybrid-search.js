// @ts-check
import { RRF_K } from './retrieval-rank.js'

/** Lexical shortlist cap fused with dense candidates in hybrid mode. */
export const HYBRID_LEXICAL_LIMIT = 50
/** Minimum lexical token hits treating the top lexical hit as an exact literal anchor. */
export const LEXICAL_GUARD_TOKEN_HITS = 8
/** Weighted RRF weights (dense outweighs lexical 2:1). */
export const LEXICAL_RRF_WEIGHT = 1
export const DENSE_RRF_WEIGHT = 2

/** Whether the top lexical hit anchors directly in title, phrase, or >= 8 query tokens. */
export function shouldKeepLexical(lexicalTop) {
  const s = Array.isArray(lexicalTop) ? lexicalTop[0]?.signals : undefined
  if (!s) return false
  return Boolean(
    s.titleExact ||
    s.titleContains ||
    s.phraseContains ||
    Number(s.tokenHits) >= LEXICAL_GUARD_TOKEN_HITS,
  )
}

/**
 * Top-k cosine similarity shortlist over stored dense vectors (descending, tie-broken by path).
 * @param {ArrayLike<number>} queryVector
 * @param {Map<string, ArrayLike<number>>} vectors
 * @param {{limit?: number}} [options]
 * @returns {Array<{path: string, score: number}>}
 */
export function cosineTopK(queryVector, vectors, { limit = 50 } = {}) {
  const query = Array.from(queryVector, Number)
  const queryNorm = Math.sqrt(query.reduce((sum, v) => sum + v * v, 0))
  if (!(queryNorm > 0)) return []
  const scored = []
  for (const [path, raw] of vectors) {
    const vector = Array.from(raw, Number)
    if (vector.length !== query.length) continue
    let dot = 0
    let norm = 0
    for (let i = 0; i < vector.length; i += 1) {
      dot += query[i] * vector[i]
      norm += vector[i] * vector[i]
    }
    const mag = Math.sqrt(norm)
    scored.push({ path, score: mag > 0 ? dot / (queryNorm * mag) : 0 })
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return scored.slice(0, limit)
}

/**
 * Weighted reciprocal rank fusion of lexical and dense candidate shortlists.
 * @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number}>, k?: number}} input
 * @returns {Array<{path: string, score: number, source: 'lexical'|'dense', lexicalHit: object|null, lexicalRank: number|null, denseRank: number|null, semanticScore: number|null, hybridRank: number}>}
 */
export function weightedRrf({ lexicalTop, denseTop, k = RRF_K }) {
  const entries = new Map()
  const ensure = (path) => {
    let e = entries.get(path)
    if (!e) {
      e = {
        path,
        score: 0,
        source: 'dense',
        lexicalHit: null,
        lexicalRank: null,
        denseRank: null,
        semanticScore: null,
        hybridRank: 0,
      }
      entries.set(path, e)
    }
    return e
  }
  lexicalTop.forEach((hit, rank) => {
    const e = ensure(hit.path)
    e.score += LEXICAL_RRF_WEIGHT / (k + rank + 1)
    e.source = 'lexical'
    e.lexicalHit = hit
    e.lexicalRank = rank
  })
  denseTop.forEach((candidate, rank) => {
    const e = ensure(candidate.path)
    e.score += DENSE_RRF_WEIGHT / (k + rank + 1)
    e.denseRank = rank
    e.semanticScore = candidate.score
  })
  const fused = [...entries.values()].sort(
    (a, b) =>
      b.score - a.score ||
      (a.lexicalRank ?? Infinity) - (b.lexicalRank ?? Infinity) ||
      (a.denseRank ?? Infinity) - (b.denseRank ?? Infinity) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  )
  fused.forEach((e, rank) => {
    e.hybridRank = rank
  })
  return fused
}

/**
 * Guard literal lexical anchors or fuse lexical and dense rankings up to `limit`.
 * @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number}>, limit: number}} input
 */
export function hybridSearch({ lexicalTop, denseTop, limit }) {
  if (shouldKeepLexical(lexicalTop)) {
    return lexicalTop.slice(0, limit).map((hit, rank) => ({
      path: hit.path,
      score: 0,
      source: 'lexical',
      lexicalHit: hit,
      lexicalRank: rank,
      denseRank: null,
      semanticScore: null,
      hybridRank: rank,
    }))
  }
  return weightedRrf({ lexicalTop, denseTop }).slice(0, limit)
}
