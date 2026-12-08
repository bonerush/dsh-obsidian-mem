// @ts-check
import { openEmbeddingStore } from './embedding-store.js'
import {
  HYBRID_LEXICAL_LIMIT,
  cosineTopK,
  hybridSearch,
  shouldKeepLexical,
} from './hybrid-search.js'
import { createRetrievalProvider } from './retrieval-provider.js'

export { HYBRID_LEXICAL_LIMIT }
/** Maximum dense shortlist candidates pulled from cosine similarity. */
export const HYBRID_DENSE_LIMIT = 50
/** Previous-turn context code points appended to the dense query. */
export const HYBRID_CONTEXT_CHARS = 400
const HYBRID_TEXT_CHARS = 1200

function attachHybridFacts(hits, lexicalTop, facts, copyLexical) {
  const props = {
    retrievalEngine: { value: 'hybrid', enumerable: false },
    denseCandidates: { value: facts.denseCandidates, enumerable: false },
    embedMs: { value: facts.embedMs, enumerable: false },
    hybridFallback: { value: facts.hybridFallback, enumerable: false },
  }
  if (copyLexical) {
    for (const k of [
      'truncated',
      'truncationReason',
      'candidateWindow',
      'rowsExamined',
      'candidatesScored',
    ]) {
      if (lexicalTop[k] !== undefined) props[k] = { value: lexicalTop[k], enumerable: false }
    }
  }
  return Object.defineProperties(hits, props)
}

function denseQueryFor(query, context) {
  if (typeof context !== 'string' || !context.trim())
    return [...query].slice(0, HYBRID_TEXT_CHARS).join('')
  const tail = [...context.replace(/\s+/gu, ' ').trim()].slice(0, HYBRID_CONTEXT_CHARS).join('')
  return [...[...query].slice(0, HYBRID_TEXT_CHARS), '\n', ...tail]
    .join('')
    .slice(0, HYBRID_TEXT_CHARS)
}

function denseHit(row, entry) {
  const body = typeof row.body === 'string' ? row.body : ''
  return {
    path: row.path,
    title: row.title ?? '',
    type: row.type ?? '',
    status: row.status ?? '',
    updated: row.updated ?? null,
    hash: row.hash ?? null,
    source: '',
    snippet: [...body.replace(/\s+/gu, ' ').trim()].slice(0, 160).join(''),
    score: entry.semanticScore ?? 0,
    backend: null,
    signals: {
      matchedBy: 'dense',
      tokenHits: 0,
      titleExact: false,
      titleContains: false,
      phraseContains: false,
      substringMatch: false,
      history: false,
      frontmatterBroken: false,
      repaired: false,
      verifiedSource: true,
      semanticScore: entry.semanticScore,
      hybridRank: entry.hybridRank,
    },
  }
}

/**
 * Create the lazy per-project hybrid recall runtime (`{ rank, warm, status }`).
 * @param {{ config?: object, dataRoot?: string, vaultRoot?: string, index?: object, provider?: object|null, store?: object|null, onWarmError?: (error: Error) => void }} [options]
 */
export function createHybridRecall(options = {}) {
  const {
    config,
    dataRoot,
    vaultRoot,
    index,
    provider = null,
    store = null,
    onWarmError = null,
  } = options
  const providerBlock = config?.retrievalProvider ?? {}
  const client = provider ?? createRetrievalProvider(providerBlock)
  const storePromise = Promise.resolve(
    store ??
      openEmbeddingStore({
        dataRoot,
        vaultRoot,
        model: typeof providerBlock.model === 'string' ? providerBlock.model : '',
        dimensions: Number.isInteger(providerBlock.dimensions) ? providerBlock.dimensions : 0,
      }),
  )
  let warming = null
  let warmError = null
  const embedPassages = async (request) => client.embed({ ...request, kind: 'passage' })

  function warm() {
    if (warming !== null) return warming
    const pending = (async () => {
      const readiness = await index.waitReady?.()
      if (readiness?.ready === false) return
      const vectorsStore = await storePromise
      await vectorsStore.sync(
        await index.candidateNotes({ kind: 'all', excludeStatuses: [], type: null }),
        embedPassages,
      )
      warmError = null
    })()
    pending.catch((error) => {
      warmError = error
      try {
        onWarmError?.(error)
      } catch {
        // Reporting a failed warm must not become a second failure.
      }
    })
    warming = pending.catch(() => {})
    warming.finally(() => {
      warming = null
    })
    return warming
  }

  const fallback = (lexicalTop, limit, reason) =>
    attachHybridFacts(
      lexicalTop.slice(0, limit),
      lexicalTop,
      { denseCandidates: 0, embedMs: 0, hybridFallback: reason },
      false,
    )

  /**
   * Fuse lexical and dense rankings (warming lazily or falling back to lexical on failure).
   * @param {{query: string, filters: object, lexicalTop: object[], limit: number, context?: string|null, denseQuery?: string|null, signal?: AbortSignal}} input
   * @returns {Promise<object[]>}
   */
  async function rank({
    query,
    filters,
    lexicalTop,
    limit,
    context = null,
    denseQuery = null,
    signal,
  }) {
    if (shouldKeepLexical(lexicalTop)) return fallback(lexicalTop, limit, null)
    let snapshot
    try {
      snapshot = await (await storePromise).snapshot()
    } catch {
      return fallback(lexicalTop, limit, 'store-unreadable')
    }
    if (snapshot.size === 0) {
      warm()
      return fallback(lexicalTop, limit, 'store-warming')
    }
    const started = Date.now()
    let queryVector
    try {
      const res = await client.embed({
        texts: [denseQueryFor(denseQuery ?? query, context)],
        kind: 'query',
        signal,
      })
      queryVector = res.vectors[0]
    } catch (error) {
      if (error?.code === 'provider-aborted') throw error
      return fallback(
        lexicalTop,
        limit,
        error?.code === 'provider-disabled' ? 'provider-disabled' : 'provider-error',
      )
    }
    const rows = await index.candidateNotes(filters)
    const byPath = new Map(rows.map((r) => [r.path, r]))
    const allowed = new Map()
    for (const [path, vector] of snapshot.vectors) if (byPath.has(path)) allowed.set(path, vector)
    const denseTop = cosineTopK(queryVector, allowed, { limit: HYBRID_DENSE_LIMIT })
    const hits = hybridSearch({ lexicalTop, denseTop, limit })
      .map((entry) => {
        if (entry.lexicalHit !== null) {
          return {
            ...entry.lexicalHit,
            signals: {
              ...entry.lexicalHit.signals,
              semanticScore: entry.semanticScore,
              hybridRank: entry.hybridRank,
            },
          }
        }
        const row = byPath.get(entry.path)
        return row === undefined ? null : denseHit(row, entry)
      })
      .filter((h) => h !== null)
    return attachHybridFacts(
      hits,
      lexicalTop,
      {
        denseCandidates: denseTop.length,
        embedMs: Math.max(0, Date.now() - started),
        hybridFallback: null,
      },
      true,
    )
  }

  return {
    rank,
    warm,
    status: () => ({
      warming: warming !== null,
      warmError: warmError === null ? null : (warmError.code ?? warmError.message ?? 'error'),
    }),
  }
}
