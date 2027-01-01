// @ts-check
import { blood } from './blood.js'
import { FOCUS_LOOKUP } from './recall-focus.js'
import {
  DEFAULT_LIMIT,
  DEFAULT_READY_TIMEOUT_MS,
  IndexError,
  validateSearch,
  indexText,
  readNote,
} from './index-db.js'
import {
  SPARSE_MAX_RECORDS,
  SPARSE_MAX_CHUNK_CHARS,
  foldMatchText,
  rankSparse,
  reciprocalRankFusion,
} from './retrieval-rank.js'
import { HYBRID_LEXICAL_LIMIT } from './hybrid-search.js'
import { AUTOMATIC_EXCLUDED_STATUSES, RETIRED_SEARCH_STATUSES } from './note-health.js'

export { readNote }
export { MAX_NOTE_BYTES, SUPERSEDED_STATUSES } from './index-db.js'

export const LOCAL_LOOKUP = Symbol('local lexical search')
export const SEARCH_SCOPES = Object.freeze(['project', 'global', 'all'])
export const RETRIEVAL_ENGINES = Object.freeze(['lexical', 'sparse', 'hybrid'])
export const SPARSE_MAX_SOURCES = 24
export const SPARSE_FALLBACK_REASONS = Object.freeze([
  'vault-root-unavailable',
  'no-lexical-candidates',
  'no-sparse-terms',
  'no-source-verified-candidates',
])

export const TITLE_TWIN_OVERLAP = 0.8

/**
 * @param {{ scope?: 'project'|'global'|'all', projectId?: string|null, boundProjectId?: string|null, type?: string|null, status?: string|null, includeHistory?: boolean }} [input]
 */
export function resolveScope(input = {}) {
  const {
    scope = 'project',
    projectId = null,
    boundProjectId = null,
    type = null,
    status = null,
    includeHistory = false,
  } = input
  if (!SEARCH_SCOPES.includes(scope))
    throw new RangeError(`scope must be one of ${SEARCH_SCOPES.join(', ')}`)
  const base = {
    excludeStatuses: includeHistory ? [] : [...RETIRED_SEARCH_STATUSES],
    type,
    ...(status === null ? {} : { status }),
  }
  if (scope === 'project') {
    if (boundProjectId == null) {
      throw new IndexError(
        'project-unbound',
        'scope "project" needs a bound project. Use scope "global" for shared methods or "context" for the current directory.',
      )
    }
    if (projectId != null && projectId !== boundProjectId) {
      throw new IndexError(
        'project-mismatch',
        `scope "project" is bound to ${boundProjectId}; refusing to search ${projectId} instead of silently crossing projects`,
      )
    }
    return {
      kind: 'project',
      projectId: boundProjectId,
      projectId8: String(boundProjectId).slice(0, 8),
      ...base,
    }
  }
  if (scope === 'global') return { kind: 'global', ...base }
  return { kind: 'all', filterProjectId: projectId ?? null, ...base }
}

export function chunkNoteText(text, maxChars = SPARSE_MAX_CHUNK_CHARS) {
  const source = typeof text === 'string' ? text : ''
  if (!source.trim()) return []
  if (!Number.isSafeInteger(maxChars) || maxChars < 1)
    throw new RangeError('Chunk width must be a positive integer')
  return blood('sparse_windows', { text: source, width: maxChars })
}

const normalizeAliases = (raw) =>
  (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []).filter(
    (v) => typeof v === 'string' && v.trim(),
  )

async function readVerifiedCandidates(vaultRoot, hits, signal) {
  const verified = []
  for (const hit of hits) {
    if (signal?.aborted) throw new IndexError('aborted', 'the search was cancelled')
    try {
      const note = await readNote(vaultRoot, hit.path, null)
      if (note.hash === hit.hash) verified.push({ hit, note })
    } catch {
      continue
    }
  }
  return verified
}

function buildSparseRecords(verified, query) {
  const prepared = verified.map(({ hit, note }) => {
    const title = note.title ?? hit.title ?? null
    const body = typeof note.body === 'string' ? note.body : ''
    return {
      path: hit.path,
      title,
      aliases: normalizeAliases(note.frontmatter?.aliases),
      chunks: chunkNoteText(title === null ? body : `${title}\n${body}`),
    }
  })
  const records = []
  const keyToPath = new Map()
  const folded = foldMatchText(query)
  const exact = ({ title, aliases }) =>
    (title !== null && foldMatchText(title) === folded) ||
    aliases.some((a) => foldMatchText(a) === folded)
  const matches = new Set(prepared.filter(exact).map((e) => e.path))
  let slot = 0
  let placed = true
  while (placed && records.length < SPARSE_MAX_RECORDS) {
    placed = false
    for (const entry of prepared) {
      const text = entry.chunks[slot]
      if (text === undefined) continue
      placed = true
      const key = `${entry.path}\u0000c${slot}`
      keyToPath.set(key, entry.path)
      records.push({ key, text, title: entry.title, aliases: entry.aliases })
      if (records.length >= SPARSE_MAX_RECORDS) break
    }
    slot += 1
  }
  return { records, keyToPath, matches }
}

function attachEngineMeta(hits, engine, lexical, defaultWindow, extra) {
  const props = {
    truncated: { value: lexical.truncated === true, enumerable: false },
    truncationReason: { value: lexical.truncationReason ?? null, enumerable: false },
    candidateWindow: { value: lexical.candidateWindow ?? defaultWindow, enumerable: false },
    rowsExamined: { value: lexical.rowsExamined ?? lexical.length, enumerable: false },
    candidatesScored: { value: lexical.candidatesScored ?? lexical.length, enumerable: false },
    retrievalEngine: { value: engine, enumerable: false },
  }
  for (const [k, value] of Object.entries(extra)) props[k] = { value, enumerable: false }
  return Object.defineProperties(hits, props)
}

async function searchSparse(index, { query, filters, limit, signal }) {
  const lexical = await index.search({ query, filters, limit: SPARSE_MAX_SOURCES, signal })
  const fallback = (reason, sparseVerified = 0, sparseRecords = 0) =>
    attachEngineMeta(lexical.slice(0, limit), 'sparse', lexical, SPARSE_MAX_SOURCES, {
      sparseSources: lexical.length,
      sparseVerified,
      sparseRecords,
      sparseFallback: reason,
    })
  if (lexical.length === 0) return fallback('no-lexical-candidates')
  let status
  try {
    status = typeof index.status === 'function' ? index.status() : null
  } catch {
    status = null
  }
  const vaultRoot = typeof status?.vaultRoot === 'string' ? status.vaultRoot : null
  if (vaultRoot === null) return fallback('vault-root-unavailable')
  const verified = await readVerifiedCandidates(vaultRoot, lexical, signal)
  if (verified.length === 0) return fallback('no-source-verified-candidates')
  const { records, keyToPath, matches } = buildSparseRecords(verified, query)
  const ranked = rankSparse({ query, records })
  if (ranked.length === 0) return fallback('no-sparse-terms', verified.length, records.length)
  const sparseScore = new Map()
  for (const { key, score } of ranked) {
    const path = keyToPath.get(key)
    if (path !== undefined && !sparseScore.has(path)) sparseScore.set(path, score)
  }
  const byPath = new Map(lexical.map((h) => [h.path, h]))
  const ordered = reciprocalRankFusion([lexical.map((h) => h.path), [...sparseScore.keys()]], {
    prefer: (key) => matches.has(key),
  })
  const hits = ordered.slice(0, limit).map((entry) => {
    const hit = byPath.get(entry.key)
    return {
      ...hit,
      signals: {
        ...(hit.signals ?? {}),
        retrievalEngine: 'sparse',
        fusedScore: entry.score,
        lexicalRank: entry.ranks[0] || null,
        sparseRank: entry.ranks[1] || null,
        sparseScore: sparseScore.get(entry.key) ?? null,
      },
    }
  })
  return attachEngineMeta(hits, 'sparse', lexical, SPARSE_MAX_SOURCES, {
    sparseSources: lexical.length,
    sparseVerified: verified.length,
    sparseRecords: records.length,
    sparseFallback: null,
  })
}

async function searchHybrid(index, { hybrid, ...request }) {
  const { query, filters, limit, signal } = request
  const lexical = await index.search({
    query,
    filters,
    limit: HYBRID_LEXICAL_LIMIT,
    signal,
    focusBody: request.focusBody,
  })
  const fallback = (reason) =>
    attachEngineMeta(lexical.slice(0, limit), 'hybrid', lexical, HYBRID_LEXICAL_LIMIT, {
      denseCandidates: 0,
      embedMs: 0,
      hybridFallback: reason,
    })
  if (typeof hybrid?.rank !== 'function') return fallback('provider-unavailable')
  let fused
  try {
    fused = await hybrid.rank({ ...request, lexicalTop: lexical })
  } catch (error) {
    if (error instanceof IndexError) throw error
    if (error?.code === 'provider-aborted')
      throw new IndexError('aborted', 'the search was cancelled')
    // The scoped adapter converts provider failures itself. A workspace or
    // policy error cannot be treated as a successful lexical search.
    if (filters.contextGate) throw error
    return fallback('provider-error')
  }
  return attachEngineMeta(fused.slice(0, limit), 'hybrid', lexical, HYBRID_LEXICAL_LIMIT, {
    denseCandidates: Number.isInteger(fused.denseCandidates) ? fused.denseCandidates : 0,
    embedMs: Number.isInteger(fused.embedMs) ? fused.embedMs : 0,
    hybridFallback: typeof fused.hybridFallback === 'string' ? fused.hybridFallback : null,
  })
}

/**
 * Execute a validated query against pre-resolved filters after index readiness.
 * @param {object} index
 * @param {{query: string, filters: object, limit: number, signal?: AbortSignal, focusBody?: boolean, engine?: string, hybrid?: object|null, context?: string|null, denseQuery?: string|null}} request
 */
export async function executeSearch(index, request) {
  const {
    query,
    filters,
    limit,
    signal,
    focusBody,
    engine = 'lexical',
    hybrid,
    context,
    denseQuery,
  } = request
  const base = { query, filters, limit, signal }
  if (engine === 'sparse') return searchSparse(index, base)
  if (engine === 'hybrid')
    return searchHybrid(index, {
      ...base,
      hybrid,
      context,
      denseQuery,
      focusBody: filters.contextGate && focusBody,
    })
  return index.search({ ...base, focusBody })
}

/**
 * @param {object} index
 * @param {{ query?: string, scope?: 'project'|'global'|'all', type?: string|null, status?: string|null, projectId?: string|null, includeHistory?: boolean, automaticRecall?: boolean, limit?: number, engine?: 'lexical'|'sparse'|'hybrid', hybrid?: object|null, hybridContext?: string|null, denseQuery?: string|null, signal?: AbortSignal, readyTimeoutMs?: number }} [options]
 * @returns {Promise<object[]>}
 */
export async function searchNotes(index, options = {}) {
  if (
    !index ||
    typeof index !== 'object' ||
    typeof index.search !== 'function' ||
    typeof index.waitReady !== 'function'
  ) {
    throw new RangeError('searchNotes requires the object returned by openIndex()')
  }
  const {
    query,
    scope = 'project',
    status = null,
    type = null,
    projectId = null,
    includeHistory = false,
    limit = DEFAULT_LIMIT,
    engine = 'lexical',
    denseQuery = null,
    signal,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  } = options
  validateSearch(query, limit, { type, status, denseQuery })
  if (!RETRIEVAL_ENGINES.includes(engine)) {
    throw new RangeError(`engine must be one of ${RETRIEVAL_ENGINES.join(', ')}`)
  }
  const boundProjectId = index.boundProjectId ?? null
  const scoped = resolveScope({ scope, projectId, boundProjectId, type, status, includeHistory })
  const filters = options.automaticRecall
    ? {
        ...scoped,
        automaticRecall: true,
        excludeStatuses: [...AUTOMATIC_EXCLUDED_STATUSES],
        ...(options.hybridContext && denseQuery
          ? { recallFocus: [...new Set(indexText(denseQuery))].slice(0, 16) }
          : {}),
      }
    : scoped
  const readiness = await index.waitReady(signal, readyTimeoutMs)
  if (!readiness.ready) {
    if (readiness.reason === 'aborted') throw new IndexError('aborted', 'the search was cancelled')
    throw new IndexError('index-not-ready', `the memory index is not ready: ${readiness.reason}`, {
      details: readiness,
    })
  }
  const finish = async (hits) => {
    const ref = options[FOCUS_LOOKUP]
    if (!ref || !options.automaticRecall || scope !== 'project' || !index.focusCandidates)
      return hits
    const group = await index.focusCandidates(
      ref,
      { ...filters, focused: true, recallFocus: indexText(denseQuery ?? query).slice(0, 16) },
      limit,
      signal,
      hits,
    )
    if (signal?.aborted) throw new IndexError('aborted', 'the search was cancelled')
    ref.valid = group.length > 0
    if (ref.valid) {
      const paths = new Set(group.map((h) => h.path))
      // Keep every original candidate through conflict resolution. A focused group
      // is bounded independently and must not displace a named rival at rank N.
      hits.splice(0, hits.length, ...group, ...hits.filter((h) => !paths.has(h.path)))
    }
    return hits
  }
  const focusBody = scope === 'project' && !options[FOCUS_LOOKUP] && !('recallFocus' in filters)
  return finish(
    await executeSearch(index, {
      query,
      filters,
      limit,
      signal,
      focusBody,
      engine,
      hybrid: options.hybrid ?? null,
      context: options.hybridContext ?? null,
      denseQuery,
    }),
  )
}

export function titleOverlap(left, right) {
  const a = new Set(indexText(String(left)))
  const b = new Set(indexText(String(right)))
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared += 1
  return shared / Math.min(a.size, b.size)
}

/**
 * @param {object} index
 * @param {{ title?: string, type?: string|null, signal?: AbortSignal }} [options]
 * @returns {Promise<object|null>}
 */
export async function findTitleTwin(index, { title = '', type = null, signal } = {}) {
  if (typeof title !== 'string' || !title.trim()) return null
  const hits = await searchNotes(index, { query: title, scope: 'project', type, limit: 8, signal })
  let best = null
  for (const hit of hits) {
    const score = titleOverlap(title, hit.title ?? '')
    if (score >= TITLE_TWIN_OVERLAP && (best === null || score > best.score)) {
      best = { id: hit.id ?? null, path: hit.path, title: hit.title ?? '', score }
    }
  }
  return best
}
