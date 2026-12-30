// @ts-check
import { blood, keysForCall } from './blood.js'
import { MAX_QUERY_TOKENS, indexText } from './index-text.js'

export const RRF_K = 60
export const SPARSE_MAX_RECORDS = 256
export const SPARSE_MAX_CHUNK_CHARS = 1200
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

export function rankSparse({ query, records, limit = null }) {
  const queryTokens = sparseQueryTokens(query)
  req(
    limit === null || (Number.isInteger(limit) && limit >= 1),
    'retrieval limit must be a positive integer or null',
  )
  const normalised = requireRecords(records)
  if (normalised.length === 0 || queryTokens.length === 0) return []
  const foldedQuery = foldMatchText(query)
  const ids = keysForCall()
  const ordered = blood('sparse', {
    query: queryTokens.map(ids.id),
    // libm and V8 can differ by an ulp. Use the host logarithm for the
    // bounded frequency table so even the serialized scores remain stable.
    idf_table: Array.from(
      { length: records.length + 1 },
      (_, i) => Math.log((records.length + 1) / (i + 1)) + 1,
    ),
    paths: normalised.map((entry) => entry.key),
    documents: normalised.map((entry) => entry.tokens.map(ids.id)),
    preferred: normalised.map((entry) => entry.matchNames.includes(foldedQuery)),
  })
  return (limit === null ? ordered : ordered.slice(0, limit)).map((entry) => ({
    key: normalised[entry.key].key,
    score: entry.score,
    tokens: queryTokens,
  }))
}

/** Sparse search may prefer exact names only within a score tie. */
export function reciprocalRankFusion(rankings, { k = RRF_K, prefer = null } = {}) {
  req(Array.isArray(rankings), 'rankings must be an array of arrays')
  req(Number.isInteger(k) && k >= 1, 'the RRF constant must be a positive integer')
  const ids = keysForCall()
  const lists = rankings.map((ranking) => {
    req(Array.isArray(ranking), 'each ranking must be an array of keys')
    const seen = new Set()
    return ranking.map((key) => {
      req(
        typeof key === 'string' && key.trim() !== '',
        'each ranking entry must be a non-blank string key',
      )
      req(!seen.has(key), `a ranking lists ${key} more than once`)
      seen.add(key)
      return ids.id(key)
    })
  })
  const paths = ids.keys()
  const preferred = paths.map((key) => !!prefer?.(key))
  return blood('rrf', { lists, paths, k, preferred }).map(({ key, score, ranks }) => ({
    key: paths[key],
    score,
    ranks,
  }))
}
