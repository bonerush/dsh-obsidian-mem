// @ts-check
import { openEmbeddingStore } from './embedding-store.js'
import { personalizedPageRank } from './graph-ppr.js'
import * as hs from './hybrid-search.js'
import { readNote } from './index-db.js'
import { AUTOMATIC_EXCLUDED_STATUSES } from './note-health.js'
import * as rp from './retrieval-provider.js'

export const HYBRID_LEXICAL_LIMIT = hs.HYBRID_LEXICAL_LIMIT
export const HYBRID_DENSE_LIMIT = 50
export const HYBRID_CONTEXT_CHARS = 400
const HYBRID_TEXT_CHARS = 1200

const sliceCp = (text, max) => [...String(text ?? '')].slice(0, max).join('')
const secLines = (body, sec) =>
  typeof body !== 'string'
    ? ''
    : sec
      ? body
          .split(/\r?\n/u)
          .slice(Math.max(0, sec.fromLine - 1), sec.toLine)
          .join('\n')
      : body
const secSnippet = (body, sec) => sliceCp(secLines(body, sec).replace(/\s+/gu, ' ').trim(), 160)

function attachHybridFacts(hits, lexicalTop, facts, copyLexical) {
  /** @type {PropertyDescriptorMap} */
  const props = {}
  for (const [k, value] of Object.entries({ retrievalEngine: 'hybrid', ...facts })) {
    if (value !== undefined) props[k] = { value, enumerable: false }
  }
  if (copyLexical) {
    const keys = [
      'truncated',
      'truncationReason',
      'candidateWindow',
      'rowsExamined',
      'candidatesScored',
    ]
    for (const k of keys) {
      if (lexicalTop[k] !== undefined) props[k] = { value: lexicalTop[k], enumerable: false }
    }
  }
  return Object.defineProperties(hits, props)
}

function denseQueryFor(query, context) {
  const q = sliceCp(query, HYBRID_TEXT_CHARS)
  if (typeof context !== 'string' || !context.trim()) return q
  const ctx = sliceCp(context.replace(/\s+/gu, ' ').trim(), HYBRID_CONTEXT_CHARS)
  return sliceCp(`${q}\n${ctx}`, HYBRID_TEXT_CHARS)
}

function rerankText(entry, row, budget) {
  const title = row?.title ?? entry.lexicalHit?.title ?? entry.path
  const sec = entry.matchedSection
  const prefix = `[${title}${sec?.heading ? ` > ${sec.heading}` : ''}]`
  const ret = typeof row?.retrieval === 'string' && row.retrieval !== '' ? `${row.retrieval}\n` : ''
  const body =
    sec && typeof row?.body === 'string'
      ? secLines(row.body, sec).trim()
      : typeof row?.body === 'string'
        ? `${ret}${row.body}`.trim()
        : String(entry.lexicalHit?.snippet ?? '').trim()
  return sliceCp(body === '' ? prefix : `${prefix}\n${body}`, budget)
}

const isAutoHist = (filters) =>
  !filters?.status &&
  Array.isArray(filters?.excludeStatuses) &&
  filters.excludeStatuses.length === 0

function passesDiskFilters(fresh, snapNode, filters, incHist) {
  if (
    !filters?.status &&
    !incHist &&
    fresh.status !== null &&
    AUTOMATIC_EXCLUDED_STATUSES.includes(fresh.status)
  )
    return false
  if (
    filters?.kind === 'global' &&
    fresh.path !== '_meta/user.md' &&
    !fresh.path.startsWith('Methods/')
  )
    return false
  if (filters?.kind === 'project') {
    const id8 = snapNode?.projectDirId8 ?? null
    if (
      fresh.projectId !== filters.projectId &&
      !(fresh.projectId === null && id8 === filters.projectId8)
    )
      return false
  }
  if (filters?.filterProjectId != null && fresh.projectId !== filters.filterProjectId) return false
  if (
    Array.isArray(filters?.excludeStatuses) &&
    fresh.status !== null &&
    filters.excludeStatuses.includes(fresh.status)
  )
    return false
  return (
    (filters?.status == null || fresh.status === filters.status) &&
    (filters?.type == null || fresh.type === filters.type)
  )
}

async function verifyPprRow(vaultRoot, entry, row, snapNode, filters) {
  let fresh
  try {
    fresh = await readNote(vaultRoot, entry.path, null)
  } catch {
    return null
  }
  const incHist = isAutoHist(filters)
  const expectedHash = row?.hash ?? snapNode?.hash
  const changed = expectedHash !== undefined && fresh.hash !== expectedHash
  if (changed && !passesDiskFilters(fresh, snapNode, filters, incHist)) return null
  if (
    !changed &&
    !filters?.status &&
    !incHist &&
    fresh.status !== null &&
    AUTOMATIC_EXCLUDED_STATUSES.includes(fresh.status)
  )
    return null
  return {
    path: fresh.path,
    title: fresh.title ?? row?.title ?? '',
    type: fresh.type ?? row?.type ?? '',
    status: fresh.status ?? row?.status ?? '',
    updated: fresh.updated ?? row?.updated ?? null,
    hash: fresh.hash,
    body: fresh.body,
    repaired: changed,
  }
}

function buildHit(entry, verifiedRow, fallbackRow) {
  const row = verifiedRow ?? fallbackRow
  const extra = {
    semanticScore: entry.semanticScore,
    hybridRank: entry.hybridRank,
    ...(entry.rerankScore !== null ? { rerankScore: entry.rerankScore } : {}),
    ...(entry.pprScore !== null
      ? { pprScore: entry.pprScore, ...(entry.pprVia ? { via: entry.pprVia } : {}) }
      : {}),
    ...(entry.matchedSection ? { sectionId: entry.matchedSection.sectionId } : {}),
  }
  if (entry.lexicalHit !== null) {
    const snip =
      entry.matchedSection && row && !entry.lexicalHit.signals?.phraseContains
        ? secSnippet(row.body, entry.matchedSection)
        : ''
    return {
      ...entry.lexicalHit,
      snippet: snip || entry.lexicalHit.snippet,
      signals: { ...entry.lexicalHit.signals, ...extra },
    }
  }
  if (row === undefined) return null
  return {
    path: row.path,
    title: row.title ?? '',
    type: row.type ?? '',
    status: row.status ?? '',
    updated: row.updated ?? null,
    hash: row.hash ?? null,
    source: '',
    snippet: secSnippet(typeof row.body === 'string' ? row.body : '', entry.matchedSection ?? null),
    score: entry.semanticScore ?? entry.pprScore ?? 0,
    backend: null,
    signals: {
      matchedBy: entry.denseRank !== null ? 'dense' : 'ppr',
      tokenHits: 0,
      titleExact: false,
      titleContains: false,
      phraseContains: false,
      substringMatch: false,
      history: false,
      frontmatterBroken: false,
      repaired: Boolean(row.repaired),
      verifiedSource: true,
      ...extra,
    },
  }
}

async function runRerank(client, cfg, queryText, stage1, denseTop, lexicalTop, byPath, signal) {
  if (cfg.rerank !== true || typeof client.rerank !== 'function' || stage1.length < 2)
    return { rerankTop: [] }
  if ((denseTop[0]?.score ?? 0) < hs.MIN_DENSE_RESCUE_SCORE && lexicalTop.length === 0)
    return { rerankTop: [] }
  const topN = stage1.slice(0, Math.min(10, rp.PROVIDER_MAX_RERANK_CANDIDATES))
  const budget = Math.floor(rp.PROVIDER_MAX_RERANK_CHARS / topN.length) - 16
  const candidates = topN
    .map((e) => ({ id: e.path, text: rerankText(e, byPath.get(e.path), budget) }))
    .filter((c) => c.text.trim() !== '')
  if (candidates.length < 2) return { rerankTop: [] }
  try {
    const ranked = await client.rerank({ query: queryText, candidates, signal })
    return { rerankTop: [...ranked].sort((a, b) => b.score - a.score) }
  } catch (error) {
    if (error?.code === 'provider-aborted') throw error
    return {
      rerankTop: [],
      rerankFallback: typeof error?.code === 'string' ? error.code : 'provider-error',
    }
  }
}

function shouldGuardBypass(lexicalTop, query) {
  if (!hs.shouldKeepLexical(lexicalTop)) return false
  const s = lexicalTop[0]?.signals ?? {}
  if (s.titleExact || s.titleContains || s.phraseContains) return true
  return !/[\u4e00-\u9fff]/u.test(query)
}

function hasIncidentLinks(graphSnap, path) {
  const node = graphSnap?.nodes?.find((n) => n.path === path)
  return Boolean(
    node && graphSnap.links.some((l) => l.srcId === node.nodeId || l.targetId === node.nodeId),
  )
}

/** @param {{ config?: object, dataRoot?: string, vaultRoot?: string, index?: object, provider?: object|null, store?: object|null, onWarmError?: (error: Error) => void }} [options] */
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
  const cfg = config?.retrievalProvider ?? {}
  const client = provider ?? rp.createRetrievalProvider(cfg)
  const storePromise = Promise.resolve(
    store ??
      openEmbeddingStore({
        dataRoot,
        vaultRoot,
        model: typeof cfg.model === 'string' ? cfg.model : '',
        dimensions: Number.isInteger(cfg.dimensions) ? cfg.dimensions : 0,
      }),
  )
  let [warming, warmError] = [null, null]
  const embedPassages = async (request) => client.embed({ ...request, kind: 'passage' })
  function warm() {
    if (warming !== null) return warming
    const pending = (async () => {
      const readiness = await index.waitReady?.()
      if (readiness?.ready === false) return
      const rows = await index.candidateNotes({ kind: 'all', excludeStatuses: [], type: null })
      await (await storePromise).sync(rows, embedPassages)
      warmError = null
    })()
    pending.catch((error) => {
      warmError = error
      try {
        onWarmError?.(error)
      } catch {
        /* ignore */
      }
    })
    warming = pending.catch(() => {})
    warming.finally(() => (warming = null))
    return warming
  }
  const fallback = (lexicalTop, limit, reason) =>
    attachHybridFacts(
      lexicalTop.slice(0, limit),
      lexicalTop,
      {
        denseCandidates: 0,
        embedMs: 0,
        hybridFallback: reason,
      },
      false,
    )

  /** @param {{query: string, filters: object, lexicalTop: object[], limit: number, context?: string|null, denseQuery?: string|null, signal?: AbortSignal}} input @returns {Promise<object[]>} */
  async function rank(input) {
    const { query, filters, lexicalTop, limit, context = null, denseQuery = null, signal } = input
    const bypass = shouldGuardBypass(lexicalTop, query)
    if (bypass && lexicalTop[0]?.signals?.titleExact) return fallback(lexicalTop, limit, null)
    const graphSnap =
      typeof index?.graphSnapshot === 'function' ? await index.graphSnapshot(filters) : null
    if (bypass && (!graphSnap || !hasIncidentLinks(graphSnap, lexicalTop[0].path)))
      return fallback(lexicalTop, limit, null)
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
    const queryText = denseQueryFor(denseQuery ?? query, context)
    let queryVector
    try {
      queryVector = (await client.embed({ texts: [queryText], kind: 'query', signal })).vectors[0]
    } catch (error) {
      if (error?.code === 'provider-aborted') throw error
      const reason = error?.code === 'provider-disabled' ? 'provider-disabled' : 'provider-error'
      return fallback(lexicalTop, limit, reason)
    }
    const rows = await index.candidateNotes(filters)
    const byPath = new Map(rows.map((r) => [r.path, r]))
    const [allowed, allowedSections] = [new Map(), new Map()]
    for (const [path, vector] of snapshot.vectors) {
      if (!byPath.has(path)) continue
      allowed.set(path, vector)
      const secVecs = snapshot.sectionVectors?.get(path)
      if (Array.isArray(secVecs) && secVecs.length > 0) allowedSections.set(path, secVecs)
    }
    const denseTop = hs.cosineMaxChunkTopK(queryVector, allowed, allowedSections, {
      limit: HYBRID_DENSE_LIMIT,
    })
    const incHist =
      !filters?.status &&
      Array.isArray(filters?.excludeStatuses) &&
      filters.excludeStatuses.length === 0
    const pprTop = graphSnap
      ? personalizedPageRank({ snapshot: graphSnap, lexicalTop, denseTop, includeHistory: incHist })
      : []
    const stage1 = hs.fuseHybridChannels({ lexicalTop, denseTop, pprTop })
    const { rerankTop, rerankFallback } = await runRerank(
      client,
      cfg,
      queryText,
      stage1,
      denseTop,
      lexicalTop,
      byPath,
      signal,
    )
    const fused =
      rerankTop.length > 0
        ? hs.fuseHybridChannels({ lexicalTop, denseTop, pprTop, rerankTop })
        : stage1
    const snapByPath = new Map((graphSnap?.nodes ?? []).map((n) => [n.path, n]))
    const hits = []
    for (const e of fused) {
      if (hits.length >= limit) break
      const row = byPath.get(e.path)
      const verified =
        e.lexicalHit === null && e.pprScore !== null && vaultRoot
          ? await verifyPprRow(vaultRoot, e, row, snapByPath.get(e.path), filters)
          : undefined
      if (verified === null) continue
      const hit = buildHit(e, verified, row)
      if (hit !== null) hits.push(hit)
    }
    return attachHybridFacts(
      hits,
      lexicalTop,
      {
        denseCandidates: denseTop.length,
        pprCandidates: pprTop.length,
        embedMs: Math.max(0, Date.now() - started),
        hybridFallback: null,
        rerankFallback,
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
