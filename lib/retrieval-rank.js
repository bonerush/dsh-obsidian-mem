import { MAX_QUERY_TOKENS, indexText } from './index-text.js'

/** Fixed reciprocal rank fusion constant. */
export const RRF_K = 60
/** Maximum records accepted in a single sparse rank pass. */
export const SPARSE_MAX_RECORDS = 256
/** Maximum chunk length in Unicode code points for sparse ranking. */
export const SPARSE_MAX_CHUNK_CHARS = 1200

const SCORE_TIE_EPSILON = 1e-12
const req = (cond, msg) => {
  if (!cond) throw new RangeError(msg)
}

function sparseQueryTokens(query) {
  req(
    typeof query === 'string' && query.trim() !== '',
    'retrieval query must be a non-blank string',
  )
  const seen = new Set()
  const tokens = []
  for (const token of indexText(query)) {
    if (seen.has(token)) continue
    seen.add(token)
    tokens.push(token)
    if (tokens.length >= MAX_QUERY_TOKENS) break
  }
  return tokens
}

/** Case- and whitespace-folded text for exact title/alias tie-breaking. */
export const foldMatchText = (text) => String(text).trim().toLowerCase().replace(/\s+/gu, ' ')

function requireRecords(records) {
  req(Array.isArray(records), 'retrieval records must be an array')
  req(
    records.length <= SPARSE_MAX_RECORDS,
    `retrieval records must contain at most ${SPARSE_MAX_RECORDS} entries`,
  )
  const keys = new Set()
  return records.map((record) => {
    req(
      record && typeof record === 'object' && !Array.isArray(record),
      'each retrieval record must be an object',
    )
    const { key, text } = record
    req(
      typeof key === 'string' && key.trim() !== '',
      'each retrieval record must carry a non-blank string key',
    )
    req(!keys.has(key), `duplicate retrieval record key: ${key}`)
    req(
      typeof text === 'string' && text.trim() !== '',
      `retrieval record ${key} must carry non-blank text`,
    )
    req(
      [...text].length <= SPARSE_MAX_CHUNK_CHARS,
      `retrieval record ${key} exceeds the ${SPARSE_MAX_CHUNK_CHARS}-code-point chunk bound`,
    )
    const title = record.title ?? null
    req(
      title === null || (typeof title === 'string' && title.trim() !== ''),
      `retrieval record ${key} has a malformed title`,
    )
    const aliases = record.aliases ?? []
    req(
      Array.isArray(aliases) && aliases.every((a) => typeof a === 'string' && a.trim() !== ''),
      `retrieval record ${key} has malformed aliases`,
    )
    keys.add(key)
    return {
      key,
      tokens: indexText(text),
      matchNames: [title, ...aliases].filter((n) => n !== null).map(foldMatchText),
    }
  })
}

function cosineScores(queryTokens, records) {
  const df = new Map()
  for (const doc of records) {
    for (const token of new Set(doc.tokens)) df.set(token, (df.get(token) ?? 0) + 1)
  }
  const idf = new Map()
  for (const [token, freq] of df) idf.set(token, Math.log((records.length + 1) / (freq + 1)) + 1)
  const fallbackIdf = Math.log(records.length + 1) + 1
  const qWeights = new Map()
  for (const t of queryTokens) qWeights.set(t, (qWeights.get(t) ?? 0) + (idf.get(t) ?? fallbackIdf))
  const qNorm = Math.sqrt([...qWeights.values()].reduce((s, w) => s + w * w, 0))

  const scored = []
  for (const record of records) {
    const tf = new Map()
    for (const t of record.tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    let dot = 0
    let norm = 0
    for (const [t, count] of tf) {
      const w = count * (idf.get(t) ?? fallbackIdf)
      norm += w * w
      const qw = qWeights.get(t)
      if (qw !== undefined) dot += w * qw
    }
    const mag = Math.sqrt(norm)
    const score = dot === 0 || mag === 0 || qNorm === 0 ? 0 : dot / (qNorm * mag)
    if (score > 0) scored.push({ key: record.key, score, matchNames: record.matchNames })
  }
  return scored
}

/** Deterministically rank bounded verified records against `query` using TF-IDF cosine. */
export function rankSparse({ query, records, limit = null }) {
  const queryTokens = sparseQueryTokens(query)
  req(
    limit === null || (Number.isInteger(limit) && limit >= 1),
    'retrieval limit must be a positive integer or null',
  )
  const normalised = requireRecords(records)
  if (normalised.length === 0 || queryTokens.length === 0) return []
  const foldedQuery = foldMatchText(query)
  const exact = (entry) => (entry.matchNames.includes(foldedQuery) ? 1 : 0)
  const ordered = cosineScores(queryTokens, normalised).sort((a, b) => {
    const diff = b.score - a.score
    if (Math.abs(diff) > SCORE_TIE_EPSILON) return diff
    return exact(b) - exact(a) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
  return (limit === null ? ordered : ordered.slice(0, limit)).map((e) => ({
    key: e.key,
    score: e.score,
    tokens: queryTokens,
  }))
}

/** Fuse multiple ranked key lists using reciprocal rank fusion (`1 / (k + rank)`). */
export function reciprocalRankFusion(rankings, { k = RRF_K } = {}) {
  req(Array.isArray(rankings), 'rankings must be an array of arrays')
  req(Number.isInteger(k) && k >= 1, 'the RRF constant must be a positive integer')
  const fused = new Map()
  rankings.forEach((ranking, listIndex) => {
    req(Array.isArray(ranking), 'each ranking must be an array of keys')
    const seen = new Set()
    ranking.forEach((key, pos) => {
      req(
        typeof key === 'string' && key.trim() !== '',
        'each ranking entry must be a non-blank string key',
      )
      req(!seen.has(key), `a ranking lists ${key} more than once`)
      seen.add(key)
      let entry = fused.get(key)
      if (!entry) {
        entry = { key, score: 0, ranks: new Array(rankings.length).fill(0) }
        fused.set(key, entry)
      }
      entry.score += 1 / (k + pos + 1)
      entry.ranks[listIndex] = pos + 1
    })
  })
  const bestRank = (entry) => {
    let best = Infinity
    for (const r of entry.ranks) if (r > 0 && r < best) best = r
    return best
  }
  return [...fused.values()].sort((a, b) => {
    const diff = b.score - a.score
    if (Math.abs(diff) > SCORE_TIE_EPSILON) return diff
    return bestRank(a) - bestRank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
}
