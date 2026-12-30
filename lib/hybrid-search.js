// @ts-check
import { blood, cosines, keysForCall } from './blood.js'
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

/** @param {ArrayLike<number>} qv @param {Map<string, ArrayLike<number>>} vecs @param {{limit?: number}} [opts] */
export const cosineTopK = (qv, vecs, { limit = 50 } = {}) =>
  cosineMaxChunkTopK(qv, vecs, null, { limit }).map(({ path, score }) => ({ path, score }))

/** @param {ArrayLike<number>} qv @param {Map<string, ArrayLike<number>>} vecs @param {Map<string, Array<{sectionId: string, heading: string|null, fromLine: number, toLine: number, vector: ArrayLike<number>}>>|null|undefined} secVecs @param {{limit?: number}} [opts] */
export function cosineMaxChunkTopK(qv, vecs, secVecs, { limit = 50 } = {}) {
  const query = Array.from(qv, Number)
  if (!query.length) return []
  const scored = []
  // Group by contiguous batches. A document may span a batch boundary.
  // Keep the document vector first so ties never replace it with a section.
  const rows = [],
    owners = []
  const flush = () => {
    const scores = cosines(query, rows)
    if (!scores) return false
    for (let i = 0; i < owners.length; i++) {
      const { item, section } = owners[i]
      if (item.score === null || scores[i] > item.score) {
        item.score = scores[i]
        if (section) {
          const { sectionId, heading = null, fromLine, toLine } = section
          item.matchedSection = { sectionId, heading, fromLine, toLine }
        }
      }
    }
    rows.length = owners.length = 0
    return true
  }
  for (const [path, raw] of vecs) {
    const item = { path, score: null, matchedSection: null }
    let queued = false
    for (const section of [null, ...(secVecs?.get(path) ?? [])]) {
      const vector = section ? section.vector : raw
      if (vector.length !== query.length) continue
      if (!queued) scored.push(item)
      queued = true
      rows.push(vector)
      owners.push({ item, section })
      if (rows.length * query.length >= 262144 && !flush()) return []
    }
  }
  if (rows.length && !flush()) return []
  scored.sort((a, b) => b.score - a.score || cmpPath(a.path, b.path))
  return scored.slice(0, limit)
}

/** @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number}>, k?: number}} input */
export const weightedRrf = ({ lexicalTop, denseTop, k = RRF_K }) =>
  fuseHybridChannels({ lexicalTop, denseTop, k, uniformLexical: true, minDenseScore: -Infinity })

/** @param {{lexicalTop: object[], denseTop: Array<{path: string, score: number, matchedSection?: object|null}>, pprTop?: Array<{path: string, score: number, via?: string|null}>, rerankTop?: Array<{id: string, score: number}>, k?: number, uniformLexical?: boolean, minDenseScore?: number}} input */
export function fuseHybridChannels(input) {
  const { lexicalTop, denseTop, pprTop = [], rerankTop = [], k = RRF_K } = input
  const ids = keysForCall()
  const lexical = lexicalTop.map((hit) => {
    const s = hit.signals ?? {}
    return {
      key: ids.id(hit.path),
      exact: !!s.titleExact,
      contains: !!(s.titleContains || s.phraseContains),
      hits: Number(s.tokenHits) >= 3 ? 3 : Number(s.tokenHits) >= 2 ? 2 : 0,
    }
  })
  const channel = (hit) => ({ key: ids.id(hit.path), score: hit.score })
  const dense = denseTop.map(channel)
  const graph = pprTop.map(channel)
  const rerank = rerankTop.map((hit) => ({ key: ids.id(hit.id), score: hit.score }))
  const paths = ids.keys()
  const minimum = input.minDenseScore ?? MIN_DENSE_RESCUE_SCORE
  const result = blood('fusion', {
    paths,
    lexical,
    dense,
    graph,
    rerank,
    k,
    uniform: input.uniformLexical === true,
    minimum: minimum === -Infinity ? -Number.MAX_VALUE : minimum,
  })
  return result.map((item, hybridRank) => {
    const e = emptyEntry(paths[item.key])
    Object.assign(e, { score: item.score, hybridRank })
    if (item.lexical >= 0)
      Object.assign(e, {
        source: 'lexical',
        lexicalHit: lexicalTop[item.lexical],
        lexicalRank: item.lexical,
      })
    if (item.semantic_source >= 0) {
      const hit = denseTop[item.semantic_source]
      e.semanticScore = hit.score
      if (item.dense >= 0)
        Object.assign(e, { denseRank: item.dense, matchedSection: hit.matchedSection ?? null })
    }
    if (item.graph >= 0) {
      const hit = pprTop[item.graph]
      if (item.lexical < 0 && item.dense < 0) e.source = 'ppr'
      Object.assign(e, { pprRank: item.graph, pprScore: hit.score, pprVia: hit.via ?? null })
    }
    if (item.rerank_source >= 0) e.rerankScore = rerankTop[item.rerank_source].score
    if (item.rerank >= 0) e.rerankRank = item.rerank
    return e
  })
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
