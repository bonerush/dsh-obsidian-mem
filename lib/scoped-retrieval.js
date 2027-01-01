// @ts-check
import { blood } from './blood.js'
import { contextAccess } from './context-search.js'
import { openEmbeddingStore, EmbeddingStoreError, EMBEDDING_BATCH_SIZE } from './embedding-store.js'
import { buildHit, denseQueryFor, HYBRID_DENSE_LIMIT } from './hybrid-recall.js'
import { cosineMaxChunkTopK, fuseHybridChannels } from './hybrid-search.js'
import { IndexError, readNote, retrievalTextOf, sha256Hex } from './index-db.js'
import { chunkNoteSections } from './markdown-sections.js'
import { createQueryCache } from './query-cache.js'
import { createRetrievalProvider } from './retrieval-provider.js'
import { unsafeSource } from './user-source.js'

const enabled = (config) =>
  config.contextSemantic === true &&
  config.retrievalEngine === 'hybrid' &&
  config.retrievalProvider?.enabled === true &&
  config.retrievalProvider.egress === 'loopback'
const owned = (context) =>
  context.kind === 'personal' ||
  (context.kind === 'project' && context.binding?.registered && context.binding.hubVerified)
const abort = (signal) => {
  if (signal?.aborted) throw new IndexError('aborted', 'The search was cancelled')
}

// SQL identifies possible paths. Only the current, verified Markdown may
// supply text, tags or aliases. Note IDs can collide across directories.
async function verified(context, home, row, access, automatic, explicit = false) {
  const note = await readNote(context.vaultRoot, row.path, null, { home }).catch(() => null)
  if (!note || note.hash !== row.hash) return undefined
  const role = await access.visible(note, note.frontmatter, note.body, explicit, !automatic)
  return role ? { note, role } : null
}

const blocked = (access, fields) =>
  fields.some(
    (text) => typeof text === 'string' && (access.excludedLink(text) || unsafeSource(text, true)),
  )

// Escaped metadata and adjacent fields can become a forbidden link or a
// credential only after decoding or joining. Check the exact provider text.
function projectPassages(result, access) {
  if (!result) return null
  const { path, hash, title, tags, body, text, frontmatter } = result.note
  const retrieval = retrievalTextOf(frontmatter)
  if (blocked(access, [text, title, body, retrieval, ...tags])) return null
  const source = { path, hash, title, tags, body, retrieval }
  const chunks = chunkNoteSections(source)
  if (
    blocked(
      access,
      chunks.map((c) => c.text),
    )
  )
    return null
  return { ...result, source, count: chunks.length }
}

async function* batches(keys, lookup) {
  for (let offset = 0; offset < keys.length; offset += EMBEDDING_BATCH_SIZE) {
    const rows = await Promise.all(keys.slice(offset, offset + EMBEDDING_BATCH_SIZE).map(lookup))
    yield* rows.filter(Boolean)
  }
}

async function ranked(
  { lexicalTop, limit },
  candidates,
  snapshot,
  queryVector,
  automatic,
  lookup,
  changed,
) {
  const vectors = new Map(),
    sections = new Map()
  // Keep only keys and vectors as the corpus grows. Read display text for the shortlist.
  const votes = new Set()
  for await (const { note } of batches(candidates, lookup)) {
    const { path, hash } = note
    if (votes.has(hash)) continue
    votes.add(hash)
    vectors.set(path, snapshot.vectors.get(path))
    if (snapshot.sectionVectors.has(path)) sections.set(path, snapshot.sectionVectors.get(path))
  }
  // A disappearing runner-up can turn a near tie into an apparent winner.
  // Keep the lexical evidence until a fresh request covers the new versions.
  if (changed() || !vectors.size) return lexicalTop.slice()
  const denseTop = cosineMaxChunkTopK(queryVector, vectors, sections, { limit: HYBRID_DENSE_LIMIT })
  const lexical = new Map(lexicalTop.map((h) => [h.path, h]))
  // Test the margin before truncation, even if the caller requested one hit.
  const lead = blood(
    'weak_lead',
    denseTop.map(({ path, score }) => ({
      score,
      tokens: lexical.get(path)?.signals.tokenHits ?? 0,
    })),
  )
  // In particular, preserve the original lexical lead's single-topic test.
  if (!automatic && lead === null) return lexicalTop.slice()
  const winner = lead === null ? null : denseTop[lead].path
  const eligible = automatic
    ? denseTop
    : denseTop.filter((d) => d.path === winner || lexical.has(d.path))
  const fused = fuseHybridChannels({ lexicalTop, denseTop: eligible })
  const hits = []
  const project = async (entry) => {
    const { note, role } = entry.lexicalHit
      ? {}
      : ((await lookup({ path: entry.path, hash: snapshot.hashes.get(entry.path) })) ?? {})
    if (!entry.lexicalHit && !note) return null
    if (automatic && note)
      note.evidence = { digest: sha256Hex(note.body), reviewAfter: note.frontmatter?.review_after }
    // Lexical excerpts already carry verified phrase, focus and quote evidence.
    const hit = buildHit(entry, entry.lexicalHit ? undefined : note, undefined)
    hit.signals.context ??= role
    hit.signals.semanticLead = entry.path === winner
    hit.signals.lexicalLead = entry.lexicalHit === lexicalTop[0]
    hit.score = entry.score
    return hit
  }
  // A duplicate that also matched lexically cannot spend another display slot.
  const seen = new Set()
  const unique = fused.filter((entry) => {
    const hash = entry.lexicalHit?.hash ?? snapshot.hashes.get(entry.path)
    if (seen.has(hash)) return false
    seen.add(hash)
    return true
  })
  const shortlist = unique.slice(0, limit)
  for await (const hit of batches(shortlist, project)) hits.push(hit)
  if (hits.length !== shortlist.length) return lexicalTop.slice()
  return Object.assign(hits, { denseCandidates: denseTop.length })
}

/** Keep one local provider and ephemeral query cache per service. No graph,
 * rerank or unscoped warm path is available from a unified search. */
export function createScopedRetrieval({ config, dataRoot, home }) {
  const shutdown = new AbortController()
  let runtime
  let pending
  function forSelection(index, selection) {
    const { context, policy } = selection
    if (!enabled(config)) {
      runtime?.queries.clear()
      runtime = undefined
      return null
    }
    if (
      !policy.enabled ||
      !owned(context) ||
      policy.excludedProjects.includes(context.binding?.projectId)
    )
      return null
    const { vaultRoot } = context
    const identity = () => JSON.stringify([vaultRoot, config.retrievalProvider])
    if (runtime?.identity !== identity()) {
      const client = createRetrievalProvider(config.retrievalProvider)
      const { model, dimensions } = client
      runtime = {
        identity: identity(),
        client,
        queries: createQueryCache(client, dimensions),
        safeProjections: new Set(),
        store: openEmbeddingStore({ dataRoot, vaultRoot, model, dimensions }),
      }
    }
    const active = runtime
    const check = async (signal) => {
      abort(signal)
      const live = await selection.check().catch((error) => {
        active.queries.clear()
        throw error
      })
      abort(signal)
      if (
        runtime !== active ||
        !enabled(config) ||
        active.identity !== identity() ||
        !owned(live) ||
        live.binding?.relativeDir !== context.binding?.relativeDir
      ) {
        active.queries.clear()
        throw new IndexError('context-changed', 'Memory settings or workspace changed')
      }
      return contextAccess(live, policy)
    }
    async function recheck(hits, explicit, automatic, signal) {
      const access = await check(signal)
      const keep = []
      const verify = async (hit) => {
        abort(signal)
        const result = await verified(
          context,
          home,
          hit,
          access,
          automatic,
          explicit && hit.signals.matchedBy !== 'dense',
        )
        if (hit.signals.semanticScore != null && !projectPassages(result, access)) return null
        return result?.role === hit.signals.context ? hit : null
      }
      for await (const hit of batches(hits, verify)) keep.push(hit)
      hits.splice(0, hits.length, ...keep)
    }
    async function rank(input) {
      const { filters, lexicalTop, query } = input
      if (
        lexicalTop.some(
          (h) => h.signals.titleExact || h.signals.titleContains || h.signals.phraseContains,
        )
      )
        return lexicalTop
      const signal = AbortSignal.any([shutdown.signal, ...(input.signal ? [input.signal] : [])])
      const automatic = filters.automaticRecall
      let access = filters.access
      const text = denseQueryFor(input.denseQuery ?? query, input.context)
      const inputs = [query, input.denseQuery, input.context, text]
      if (blocked(access, inputs)) return lexicalTop
      const checkScope = async () => {
        access = await check(signal)
        if (access.exclusionKey !== filters.access.exclusionKey || blocked(access, inputs))
          throw new IndexError('context-changed', 'The query is no longer permitted')
      }
      let changed = false
      const inspect = async (row, scoring) => {
        abort(signal)
        const result = await verified(context, home, row, access, automatic)
        // A denied same-version row is outside the corpus. An unreadable or
        // changed row could be the runner-up, so we cannot certify a margin.
        if (result === undefined) changed = true
        if (!result || !['here', 'ancestor'].includes(result.role)) return null
        // The byte hash covers every decoded field and composed passage.
        // Remember only a clean content scan. Never cache authorization or
        // reuse this shortcut for provider inputs or with excluded projects.
        if (!scoring || access.excluded.length) return projectPassages(result, access)
        const safe = active.safeProjections
        if (!safe.has(row.hash)) {
          if (!projectPassages(result, access)) return null
          if (safe.size >= 1024) safe.delete(safe.values().next().value)
          safe.add(row.hash)
        }
        return result
      }
      const lookup = (row) => inspect(row, false)
      // Explicit project reads keep their normal lexical scope. Only their
      // semantic lane follows local area hints, including private notes here.
      const keys = await index.candidateNotes({ ...filters, semanticInventory: true }, true)
      if (!keys.length) return lexicalTop
      const candidates = []
      let snapshot
      try {
        const store = await active.store
        const delta = new Set(await store.uncovered(keys, null))
        // Inspect only missing versions and potential covered copies before
        // warming. Other covered rows get one full pass after query encoding.
        const missing = new Set(keys.filter((k) => delta.has(k.path)).map((k) => k.hash))
        const warm = []
        for (const row of keys) (missing.has(row.hash) ? warm : candidates).push(row)
        warm.sort((a, b) => Number(delta.has(a.path)) - Number(delta.has(b.path)))
        const seen = new Set()
        const notes = []
        let budget = EMBEDDING_BATCH_SIZE
        for await (const { source, count } of batches(warm, lookup)) {
          const { path, hash } = source
          if (seen.has(hash)) continue
          seen.add(hash)
          candidates.push({ path, hash })
          if (!delta.has(path)) continue
          budget -= count
          if (budget < 0) break
          notes.push(source)
        }
        if (!candidates.length) return lexicalTop
        // Never wait behind another area's warm. A partial corpus cannot
        // establish a winning margin, even when the first cosine is high.
        if (notes.length && !pending) {
          pending = store.sync(notes, active.client.embed, {
            inventory: null,
            signal,
            checkScope,
            verify: lookup,
          })
          try {
            await pending
          } finally {
            pending = null
          }
        }
        if (changed || budget < 0) return lexicalTop
        snapshot = await store.snapshot()
        if (
          candidates.some(
            ({ path, hash }) => snapshot.hashes.get(path) !== hash || !snapshot.covered.has(path),
          )
        )
          return lexicalTop
      } catch (error) {
        abort(signal)
        if (!(error instanceof EmbeddingStoreError)) throw error
        return lexicalTop
      }
      const binding = context.binding?.projectId
      let vector = active.queries.peek(text, binding, filters)
      let embedMs = 0
      if (!vector) {
        const first = await batches(candidates, lookup).next()
        if (first.done || changed) return lexicalTop
        await checkScope()
        const started = Date.now()
        try {
          vector = await active.queries.get(text, binding, filters, signal)
        } catch {
          abort(signal)
          return lexicalTop
        }
        embedMs = Date.now() - started
      }
      await checkScope()
      const result = await ranked(
        input,
        candidates,
        snapshot,
        vector,
        automatic,
        (row) => inspect(row, true),
        () => changed,
      )
      abort(signal)
      return Object.assign(result, { embedMs })
    }
    return { selectionKey: selection.key, rank, recheck }
  }
  return {
    forSelection,
    close() {
      shutdown.abort()
      runtime?.queries.clear()
      return pending?.catch(() => {})
    },
  }
}
