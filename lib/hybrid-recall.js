// @ts-check
import { stat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { openEmbeddingStore } from './embedding-store.js'
import { personalizedPageRank } from './graph-ppr.js'
import * as hs from './hybrid-search.js'
import { IndexError, readNote, sha256Hex, validateSearch } from './index-db.js'
import { AUTOMATIC_EXCLUDED_STATUSES } from './note-health.js'
import { createQueryCache } from './query-cache.js'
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

const COPY_KEYS = [
  'truncated',
  'truncationReason',
  'candidateWindow',
  'rowsExamined',
  'candidatesScored',
]

function attachHybridFacts(hits, lexicalTop, facts, copyLexical) {
  /** @type {PropertyDescriptorMap} */
  const props = {}
  for (const [k, value] of Object.entries({ retrievalEngine: 'hybrid', ...facts })) {
    if (value !== undefined) props[k] = { value, enumerable: false }
  }
  if (copyLexical) {
    for (const k of COPY_KEYS) {
      if (lexicalTop[k] !== undefined) props[k] = { value: lexicalTop[k], enumerable: false }
    }
  }
  return Object.defineProperties(hits, props)
}

/** Build the identical bounded provider input in either scope mode. */
export function denseQueryFor(query, context) {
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

const isAutoHist = (f) =>
  !f?.status && Array.isArray(f?.excludeStatuses) && f.excludeStatuses.length === 0
const isAutoBlocked = (status, f) =>
  !f?.status && !isAutoHist(f) && AUTOMATIC_EXCLUDED_STATUSES.includes(status)

const hasVaultDir = async (root) =>
  typeof root === 'string' && root !== '' && (await stat(root).catch(() => null))?.isDirectory()

async function verifyDiskRow(vaultRoot, entry, row, snapNode, filters) {
  let fresh
  try {
    fresh = await readNote(vaultRoot, entry.path, null)
  } catch {
    return null
  }
  const expectedHash = row?.hash ?? snapNode?.hash
  // A new document at this path cannot inherit the old similarity or graph edge.
  if (expectedHash != null && fresh.hash !== expectedHash) return null
  if (
    (!entry.lexicalHit && isAutoBlocked(fresh.status, filters)) ||
    (filters?.automaticRecall && fresh.parseError)
  )
    return null
  if (filters?.automaticRecall) {
    fresh.evidence = { digest: sha256Hex(fresh.body), reviewAfter: fresh.frontmatter?.review_after }
  }
  return fresh
}

/** Project a fused entry without exposing the verified source body. */
export function buildHit(entry, verifiedRow, fallbackRow) {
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
    id: row.id ?? null,
    projectId: row.projectId ?? row.project ?? null,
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
      repaired: false,
      ...(row.evidence ? { evidence: row.evidence } : {}),
      verifiedSource: Boolean(verifiedRow),
      ...extra,
    },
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
  const { config, dataRoot, vaultRoot, index, provider, store, onWarmError } = options
  const cfg = config?.retrievalProvider ?? {}
  const client = provider ?? rp.createRetrievalProvider(cfg)
  const model = typeof cfg.model === 'string' ? cfg.model : ''
  const dimensions = Number.isInteger(cfg.dimensions) ? cfg.dimensions : 0
  const queries = createQueryCache(client, dimensions)
  const storePromise = Promise.resolve(
    store ?? openEmbeddingStore({ dataRoot, vaultRoot, model, dimensions }),
  )
  let [warming, warmError] = [null, null]
  const shutdown = new AbortController()
  const current = async (row) =>
    Boolean(
      row?.hash && (await readNote(vaultRoot, row.path, null).catch(() => null))?.hash === row.hash,
    )
  async function runRerank(
    queryText,
    stage1,
    denseTop,
    lexicalTop,
    byPath,
    signal,
    { source, filters },
  ) {
    if (cfg.rerank !== true || typeof client.rerank !== 'function' || stage1.length < 2)
      return { rerankTop: [] }
    if ((denseTop[0]?.score ?? 0) < hs.MIN_DENSE_RESCUE_SCORE && lexicalTop.length === 0)
      return { rerankTop: [] }
    const topN = stage1.slice(0, Math.min(10, rp.PROVIDER_MAX_RERANK_CANDIDATES))
    const budget = Math.floor(rp.PROVIDER_MAX_RERANK_CHARS / topN.length) - 16
    const paths = topN.map((e) => e.path)
    const details = await source.candidateNotes(filters, false, paths, signal)
    for (const row of details)
      if (row.hash && byPath.get(row.path)?.hash === row.hash) byPath.set(row.path, row)
    const eligible = await Promise.all(topN.map((e) => current(byPath.get(e.path))))
    const candidates = topN
      .filter((_, i) => eligible[i])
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

  const embed = (request) => client.embed(request)
  function schedule(source, filters, signal) {
    const refresh = async () => {
      if (signal.aborted || (await source.waitReady?.(signal))?.ready === false) return
      const storage = await storePromise
      const inventory = source.embeddingInventory?.()
      let paths
      if (filters && storage.covers) {
        const keys = await source.candidateNotes(filters, true)
        if (!keys.length) return
        if (storage.uncovered) {
          paths = await storage.uncovered(keys, inventory)
          if (paths === null) return
        } else if (await storage.covers(keys, inventory)) return
      }
      // For a scoped refresh, an empty delta can still prune confirmed deletions.
      const rows = await source.candidateNotes(
        filters ?? { kind: 'all', excludeStatuses: [], type: null },
        false,
        paths,
        signal,
      )
      if (signal.aborted || (!rows.length && filters && !paths)) return
      const scope = inventory === undefined && filters ? null : inventory
      await storage.sync(rows, embed, { signal, inventory: scope, verify: current })
      warmError = null
    }
    const pending = (warming ?? Promise.resolve()).then(refresh).catch((error) => {
      if (signal.aborted) return
      warmError = error
      try {
        onWarmError?.(error)
      } catch {
        /* ignore */
      }
    })
    warming = pending
    pending.then(() => {
      if (warming === pending) warming = null
    })
    return pending
  }
  const fallback = (lexicalTop, limit, reason) =>
    attachHybridFacts(
      lexicalTop.slice(0, limit),
      lexicalTop,
      { denseCandidates: 0, embedMs: 0, hybridFallback: reason },
      false,
    )

  /** @param {{query: string, filters: object, lexicalTop: object[], limit: number, context?: string|null, denseQuery?: string|null, signal?: AbortSignal}} input @returns {Promise<object[]>} */
  async function rank(input, source = index) {
    const { query, filters, lexicalTop, limit, context = null, denseQuery = null } = input
    const signal = AbortSignal.any([shutdown.signal, ...(input.signal ? [input.signal] : [])])
    if (signal.aborted) throw new IndexError('aborted', 'the search was cancelled')
    const scoped = ['project', 'global', 'all'].includes(filters?.kind)
    // The vault index treats missing filters as all notes. Only explicit warm() may do that.
    if ('boundProjectId' in source) {
      validateSearch(query, limit, { type: filters?.type, status: filters?.status, denseQuery })
      const id = filters?.projectId
      const mismatch =
        filters?.kind === 'project' &&
        (!id || source.boundProjectId !== id || filters.projectId8 !== String(id).slice(0, 8))
      if (!scoped || mismatch) return fallback(lexicalTop, limit, 'scope-unavailable')
    }
    const prepare = () => scoped && schedule(source, filters, signal)
    const bypass = shouldGuardBypass(lexicalTop, query)
    const graphSnap = await source.graphSnapshot?.(filters)
    if (bypass && (!graphSnap || !hasIncidentLinks(graphSnap, lexicalTop[0].path))) {
      prepare()
      return fallback(lexicalTop, limit, null)
    }
    let snapshot, storage
    try {
      storage = await storePromise
      snapshot = await storage.snapshot()
    } catch {
      return fallback(lexicalTop, limit, 'store-unreadable')
    }
    const rows = await source.candidateNotes(filters, true)
    const byPath = new Map(rows.map((r) => [r.path, r]))
    const [allowed, allowedSections] = [new Map(), new Map()]
    for (const [path, vector] of snapshot.vectors) {
      const row = byPath.get(path)
      if (!row || (snapshot.hashes && snapshot.hashes.get(path) !== row.hash)) continue
      allowed.set(path, vector)
      const secVecs = snapshot.sectionVectors?.get(path)
      if (Array.isArray(secVecs) && secVecs.length > 0) allowedSections.set(path, secVecs)
    }
    // A cached path outside this scope may also be a confirmed deletion.
    if (
      byPath.size &&
      (allowed.size < byPath.size ||
        snapshot.size > allowed.size ||
        (storage.uncovered && !(await storage.covers(rows))))
    )
      prepare()
    if (!allowed.size) return fallback(lexicalTop, limit, 'store-warming')
    const started = Date.now()
    const queryText = denseQueryFor(denseQuery ?? query, context)
    let queryVector
    try {
      queryVector = await queries.get(queryText, source.boundProjectId, filters, signal)
    } catch (error) {
      if (error?.code === 'provider-aborted') throw error
      const reason = error?.code === 'provider-disabled' ? 'provider-disabled' : 'provider-error'
      return fallback(lexicalTop, limit, reason)
    }
    const denseTop = hs.cosineMaxChunkTopK(queryVector, allowed, allowedSections, {
      limit: HYBRID_DENSE_LIMIT,
    })
    const incHist = isAutoHist(filters)
    const pprTop = graphSnap
      ? personalizedPageRank({ snapshot: graphSnap, lexicalTop, denseTop, includeHistory: incHist })
      : []
    const stage1 = hs.fuseHybridChannels({ lexicalTop, denseTop, pprTop })
    const { rerankTop, rerankFallback } = await runRerank(
      queryText,
      stage1,
      denseTop,
      lexicalTop,
      byPath,
      signal,
      { source, filters },
    )
    const fused =
      rerankTop.length > 0
        ? hs.fuseHybridChannels({ lexicalTop, denseTop, pprTop, rerankTop })
        : stage1
    // Do not let a verified title disappear behind dense-only hits while its
    // own embedding is stale or missing. Preserve the order of the other hits.
    const best = lexicalTop[0]
    const anchor =
      best?.signals?.verifiedSource &&
      !allowed.has(best.path) &&
      (best.signals.titleExact || best.signals.titleContains)
        ? fused.findIndex((e) => e.path === best.path)
        : -1
    if (anchor > 0) {
      fused.unshift(...fused.splice(anchor, 1))
      fused.forEach((e, i) => (e.hybridRank = i))
    }
    const snapByPath = new Map((graphSnap?.nodes ?? []).map((n) => [n.path, n]))
    // A real index must fail closed if the vault disappears during encoding.
    const verify = 'boundProjectId' in source || (await hasVaultDir(vaultRoot))
    const hits = []
    for (const e of fused) {
      if (hits.length >= limit) break
      const row = byPath.get(e.path)
      if (filters?.automaticRecall && !row) continue
      if (e.lexicalHit?.hash && e.lexicalHit.hash !== row?.hash) continue
      let verified
      if (
        (verify && (e.lexicalHit === null || e.lexicalHit.hash)) ||
        (filters?.automaticRecall && e.lexicalHit === null)
      )
        verified = await verifyDiskRow(vaultRoot, e, row, snapByPath.get(e.path), filters)
      else if (!e.lexicalHit && e.pprScore !== null && e.denseRank === null) verified = null
      if (verified === null) continue
      const hit = buildHit(e, verified, row)
      if (hit !== null) hits.push(hit)
    }
    if (signal.aborted) throw new IndexError('aborted', 'the search was cancelled')
    const facts = {
      denseCandidates: denseTop.length,
      pprCandidates: pprTop.length,
      embedMs: Math.max(0, Date.now() - started),
      hybridFallback: null,
      rerankFallback,
    }
    return attachHybridFacts(hits, lexicalTop, facts, true)
  }
  return {
    rank,
    warm: () => schedule(index, null, shutdown.signal),
    async close(waitForLocalWarm = false) {
      // A one-shot prompt hook otherwise cancels every cold start before a vector is saved.
      if (waitForLocalWarm && cfg.egress === 'loopback' && warming)
        await Promise.race([warming, delay(1500, undefined, { ref: false })])
      shutdown.abort()
      queries.clear()
      return warming
    },
    status: () => ({
      warming: warming !== null,
      warmError: warmError === null ? null : (warmError.code ?? warmError.message ?? 'error'),
    }),
  }
}
