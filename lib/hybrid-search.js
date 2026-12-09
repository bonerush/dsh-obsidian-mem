// @ts-check
import { RRF_K } from './retrieval-rank.js'

export const HYBRID_LEXICAL_LIMIT = 50
export const LEXICAL_GUARD_TOKEN_HITS = 8
export const LEXICAL_RRF_WEIGHT = 1
export const WEAK_LEXICAL_WEIGHT = 0.05
export const DENSE_RRF_WEIGHT = 2
export const PPR_RRF_WEIGHT = 2.5
export const RERANK_RRF_WEIGHT = 1.5
export const MIN_DENSE_RESCUE_SCORE = 0.15

const cmpPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const rankDiff = (a, b, k) => (a[k] ?? Infinity) - (b[k] ?? Infinity)
const NULL_FIELDS =
  'lexicalHit lexicalRank denseRank semanticScore matchedSection pprRank pprScore pprVia rerankRank rerankScore'.split(
    ' ',
  )
function emptyEntry(path) {
  const entry = { path, score: 0, source: 'dense', hybridRank: 0 }
  for (const field of NULL_FIELDS) entry[field] = null
  return entry
}

export function shouldKeepLexical(lexicalTop) {
  const s = Array.isArray(lexicalTop) ? lexicalTop[0]?.signals : undefined
  return Boolean(s && (s.titleExact || Number(s.tokenHits) >= LEXICAL_GUARD_TOKEN_HITS))
}

function vectorCosine(query, queryNorm, raw) {
  const vector = Array.from(raw, Number)
  if (vector.length !== query.length) return null
  let [dot, norm] = [0, 0]
  for (let i = 0; i < vector.length; i += 1) {
    dot += query[i] * vector[i]
    norm += vector[i] * vector[i]
  }
  const mag = Math.sqrt(norm)
  return mag > 0 ? dot / (queryNorm * mag) : 0
}

/** @param {ArrayLike<number>} qv @param {Map<string, ArrayLike<number>>} vecs @param {{limit?: number}} [opts] */
export const cosineTopK = (qv, vecs, { limit = 50 } = {}) =>
  cosineMaxChunkTopK(qv, vecs, null, { limit }).map(({ path, score }) => ({ path, score }))

/** @param {ArrayLike<number>} qv @param {Map<string, ArrayLike<number>>} vecs @param {Map<string, Array<{sectionId: string, heading: string|null, fromLine: number, toLine: number, vector: ArrayLike<number>}>>|null|undefined} secVecs @param {{limit?: number}} [opts] */
export function cosineMaxChunkTopK(qv, vecs, secVecs, { limit = 50 } = {}) {
  const query = Array.from(qv, Number)
  const queryNorm = Math.sqrt(query.reduce((sum, v) => sum + v * v, 0))
  if (!(queryNorm > 0)) return []
  const scored = []
  for (const [path, raw] of vecs) {
    let best = vectorCosine(query, queryNorm, raw)
    let matchedSection = null
    for (const sec of secVecs?.get(path) ?? []) {
      const s = vectorCosine(query, queryNorm, sec.vector)
      if (s !== null && (best === null || s > best)) {
        const { sectionId, heading = null, fromLine, toLine } = sec
        best = s
        matchedSection = { sectionId, heading, fromLine, toLine }
      }
    }
    if (best !== null) scored.push({ path, score: best, matchedSection })
  }
  scored.sort((a, b) => b.score - a.score || cmpPath(a.path, b.path))
  return scored.slice(0, limit)
}

/** @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number}>, k?: number}} input */
export const weightedRrf = ({ lexicalTop, denseTop, k = RRF_K }) =>
  fuseHybridChannels({ lexicalTop, denseTop, k, uniformLexical: true, minDenseScore: -Infinity })

/** @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number, matchedSection?: object|null}>, pprTop?: Array<{path: string, score: number, via?: string|null}>, rerankTop?: Array<{id: string, score: number}>, k?: number, uniformLexical?: boolean, minDenseScore?: number}} input */
export function fuseHybridChannels(input) {
  const { lexicalTop, denseTop, pprTop = [], rerankTop = [], k = RRF_K } = input
  const uniformLexical = input.uniformLexical === true
  const minDenseScore = input.minDenseScore ?? MIN_DENSE_RESCUE_SCORE
  const entries = new Map()
  const ensure = (path) => entries.get(path) ?? entries.set(path, emptyEntry(path)).get(path)
  lexicalTop.forEach((hit, rank) => {
    const s = hit?.signals ?? {}
    const strong =
      uniformLexical ||
      s.titleExact ||
      s.titleContains ||
      s.phraseContains ||
      Number(s.tokenHits) >= 3
    const w = strong ? LEXICAL_RRF_WEIGHT : Number(s.tokenHits) >= 2 ? 0.25 : WEAK_LEXICAL_WEIGHT
    const e = ensure(hit.path)
    e.score += w / (k + rank + 1)
    Object.assign(e, { source: 'lexical', lexicalHit: hit, lexicalRank: rank })
  })
  let denseIdx = 0
  for (const c of denseTop) {
    if (c.score < minDenseScore) {
      if (entries.has(c.path)) entries.get(c.path).semanticScore = c.score
      continue
    }
    const e = ensure(c.path)
    e.score += DENSE_RRF_WEIGHT / (k + denseIdx + 1)
    Object.assign(e, { denseRank: denseIdx, semanticScore: c.score })
    if (c.matchedSection) e.matchedSection = c.matchedSection
    denseIdx += 1
  }
  pprTop.forEach((c, rank) => {
    if (!(c.score > 0)) return
    const e = ensure(c.path)
    e.score += (PPR_RRF_WEIGHT * Math.min(1, c.score / 0.15)) / (k + rank + 1)
    if (e.lexicalHit === null && e.denseRank === null) e.source = 'ppr'
    Object.assign(e, { pprRank: rank, pprScore: c.score, pprVia: c.via ?? null })
  })
  const maxRr = rerankTop[0]?.score ?? 0
  let rrIdx = 0
  for (const c of rerankTop) {
    if (maxRr > 0 && c.score < maxRr * 0.25) {
      if (entries.has(c.id)) entries.get(c.id).rerankScore = c.score
      continue
    }
    const e = ensure(c.id)
    e.score += RERANK_RRF_WEIGHT / (k + rrIdx + 1)
    Object.assign(e, { rerankRank: rrIdx, rerankScore: c.score })
    rrIdx += 1
  }
  const fused = [...entries.values()].sort(
    (a, b) =>
      b.score - a.score ||
      rankDiff(a, b, 'rerankRank') ||
      rankDiff(a, b, 'lexicalRank') ||
      rankDiff(a, b, 'denseRank') ||
      rankDiff(a, b, 'pprRank') ||
      cmpPath(a.path, b.path),
  )
  fused.forEach((e, rank) => (e.hybridRank = rank))
  return fused
}

/** @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number}>, limit: number}} input */
export function hybridSearch({ lexicalTop, denseTop, limit }) {
  if (!shouldKeepLexical(lexicalTop)) return weightedRrf({ lexicalTop, denseTop }).slice(0, limit)
  return lexicalTop.slice(0, limit).map((hit, rank) => ({
    ...emptyEntry(hit.path),
    source: 'lexical',
    lexicalHit: hit,
    lexicalRank: rank,
    hybridRank: rank,
  }))
}
