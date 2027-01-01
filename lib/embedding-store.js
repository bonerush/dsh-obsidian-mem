// @ts-check
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import { EMBEDDING_TEXT_CHARS, chunkNoteSections } from './markdown-sections.js'
import { acquirePrivateLock, writePrivateJsonAtomic } from './private-state.js'

export { EMBEDDING_TEXT_CHARS }
export const EMBEDDING_STORE_VERSION = 1
// Older v1 writers could join tags by note ID. Only section inputs used
// those tags, and the section ID alone does not cover them.
const SECTION_PROJECTION = 2
export const EMBEDDING_BATCH_SIZE = 16
export const EMBEDDING_MIN_BATCH_SIZE = 4
const [BATCH_TARGET_MS, BATCH_SLOW_MS, BATCH_FAST_MS, CHECKPOINT_BATCHES, CHECKPOINT_INTERVAL_MS] =
  [2800, 3500, 1200, 8, 30_000]

/** @param {number} current @param {number} elapsedMs @returns {number} */
export function nextBatchSize(current, elapsedMs) {
  const floor = Number.isFinite(current) ? Math.floor(current) : EMBEDDING_BATCH_SIZE
  const size = Math.max(EMBEDDING_MIN_BATCH_SIZE, Math.min(EMBEDDING_BATCH_SIZE, floor))
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return size
  if (elapsedMs > BATCH_SLOW_MS)
    return Math.max(
      EMBEDDING_MIN_BATCH_SIZE,
      Math.min(size, Math.floor((size * BATCH_TARGET_MS) / elapsedMs)),
    )
  return elapsedMs < BATCH_FAST_MS && size < EMBEDDING_BATCH_SIZE ? size + 1 : size
}

export class EmbeddingStoreError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: unknown}} [options] */
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'EmbeddingStoreError'
    this.code = code
  }
}

async function vaultRootHash(vaultRoot) {
  const real = await fs.realpath(vaultRoot).catch(() => resolve(vaultRoot))
  return createHash('sha256').update(real).digest('hex')
}

/** @param {{dataRoot: string, vaultRoot: string, model: string, dimensions: number}} options @returns {string} */
export function embeddingStorePath({ dataRoot, vaultRoot, model, dimensions }) {
  const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
  return join(
    dataRoot,
    'index',
    `embeddings-${hash(resolve(vaultRoot))}-${hash(model)}-${dimensions}.json`,
  )
}

/** @param {{title?: string, body?: string, retrieval?: string}} note @returns {string} */
export function embeddingText(note) {
  const ret =
    typeof note.retrieval === 'string' && note.retrieval !== '' ? `${note.retrieval}\n` : ''
  const chars = [...`${note.title ?? ''}\n${ret}${note.body ?? ''}`]
  return chars.length > EMBEDDING_TEXT_CHARS
    ? chars.slice(0, EMBEDDING_TEXT_CHARS).join('')
    : chars.join('')
}

/** @param {unknown} value @param {number} dimensions @returns {Float64Array|null} */
function usableVector(value, dimensions) {
  if (!Array.isArray(value) || value.length !== dimensions) return null
  const numbers = new Float64Array(value.length)
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== 'number' || !Number.isFinite(value[i])) return null
    numbers[i] = value[i]
  }
  return numbers
}

/** @typedef {{sectionId: string, heading: string|null, fromLine: number, toLine: number, vector: Float64Array}} SectionVec */
function parseSectionVectors(raw, vectors, dimensions) {
  const out = new Map()
  if (raw === undefined) return out
  if (typeof raw !== 'object' || raw === null) return null
  for (const [notePath, entries] of Object.entries(raw)) {
    if (!vectors.has(notePath) || !Array.isArray(entries)) continue
    const list = []
    for (const item of entries) {
      const vector = usableVector(item?.vector, dimensions)
      const okMeta =
        item?.projection === SECTION_PROJECTION &&
        item.count === entries.length &&
        typeof item.sectionId === 'string' &&
        Number.isInteger(item?.fromLine) &&
        Number.isInteger(item?.toLine) &&
        (item.heading === null || typeof item.heading === 'string')
      if (!vector || !okMeta) {
        list.length = 0
        break
      }
      list.push({
        sectionId: item.sectionId,
        heading: item.heading,
        fromLine: item.fromLine,
        toLine: item.toLine,
        vector,
      })
    }
    // An explicit empty list certifies this version has only a document chunk.
    // A missing or malformed list in a v1 file still needs a scoped inspection.
    if (!entries.length || list.length) out.set(notePath, list)
  }
  return out
}

function parseStoreJson(raw, { model, dimensions, rootHash }) {
  let p
  try {
    p = JSON.parse(raw)
  } catch {
    return null
  }
  const ok =
    p?.version === EMBEDDING_STORE_VERSION &&
    p.model === model &&
    p.dimensions === dimensions &&
    p.vaultRootHash === rootHash &&
    typeof p.vectors === 'object' &&
    p.vectors &&
    typeof p.hashes === 'object' &&
    p.hashes
  if (!ok) return null
  const [vectors, hashes] = [new Map(), new Map()]
  for (const [notePath, value] of Object.entries(p.vectors)) {
    const vector = usableVector(value, dimensions)
    if (!vector) return null
    vectors.set(notePath, vector)
  }
  for (const [notePath, value] of Object.entries(p.hashes)) {
    if (typeof value !== 'string') return null
    hashes.set(notePath, value)
  }
  if (vectors.size !== hashes.size || [...vectors.keys()].some((p) => !hashes.has(p))) return null
  const sectionVectors = parseSectionVectors(p.sectionVectors, vectors, dimensions)
  return sectionVectors ? { vectors, hashes, sectionVectors, generatedAt: p.generatedAt } : null
}

function commitNoteChunks(item, acc, vectors, sectionVectors, hashes) {
  vectors.set(item.path, acc[0].vector)
  if (acc.length > 1) {
    sectionVectors.set(
      item.path,
      acc.slice(1).map(({ chunk: c, vector }) => ({
        sectionId: c.sectionId ?? '',
        heading: c.heading,
        fromLine: c.fromLine,
        toLine: c.toLine,
        vector,
      })),
    )
  } else sectionVectors.set(item.path, [])
  hashes.set(item.path, item.hash)
}

async function persistStore(
  path,
  { model, dimensions, rootHash, vectors, hashes, sectionVectors },
) {
  const entries = (map, convert) => Object.fromEntries(Array.from(map, ([p, v]) => [p, convert(v)]))
  const payload = {
    version: EMBEDDING_STORE_VERSION,
    model,
    dimensions,
    vaultRootHash: rootHash,
    generatedAt: new Date().toISOString(),
    vectors: entries(vectors, (v) => Array.from(v)),
    hashes: Object.fromEntries(hashes),
    ...(sectionVectors.size && {
      sectionVectors: entries(sectionVectors, (list) =>
        list.map((e) => ({
          ...e,
          projection: SECTION_PROJECTION,
          count: list.length,
          vector: Array.from(e.vector),
        })),
      ),
    }),
  }
  await writePrivateJsonAtomic(path, payload, { pretty: false })
}

function planChangedChunks(notes, vectors, hashes, sectionVectors, dirty) {
  const changed = []
  const pendingChunks = new Map()
  let changedNotes = 0
  let inspected = false
  for (const note of notes) {
    const chunks = chunkNoteSections(note)
    const same = hashes.get(note.path) === note.hash && vectors.has(note.path)
    if (same) {
      if (sectionVectors.get(note.path)?.length === chunks.length - 1) continue
      if (chunks.length <= 1) {
        sectionVectors.set(note.path, [])
        dirty.add(note.path)
        inspected = true
        continue
      }
      // The document was already encoded. Only commit coverage after every
      // missing section is available, even if the provider splits a batch.
      pendingChunks.set(note, [{ vector: vectors.get(note.path) }])
    }
    changedNotes++
    for (const chunk of same ? chunks.slice(1) : chunks)
      changed.push({ note, chunk, totalChunks: chunks.length })
  }
  return { changed, changedNotes, pendingChunks, inspected }
}

/** @param {{dataRoot: string, vaultRoot: string, model: string, dimensions: number}} options @returns {Promise<{path: string, sync: Function, snapshot: Function, covers: Function, uncovered: Function}>} */
export async function openEmbeddingStore({ dataRoot, vaultRoot, model, dimensions }) {
  if (!Number.isInteger(dimensions) || dimensions <= 0)
    throw new EmbeddingStoreError('store-config', 'dimensions must be a positive integer')
  const path = embeddingStorePath({ dataRoot, vaultRoot, model, dimensions })
  const rootHash = await vaultRootHash(vaultRoot)
  /** @type {{key: string, vectors: Map<string, Float64Array>, hashes: Map<string, string>, sectionVectors: Map<string, SectionVec[]>, generatedAt: string}|null} */
  let cache = null
  async function readState(fresh = false) {
    try {
      const stat = await fs.stat(path)
      const key = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
      if (!fresh && cache?.key === key) return cache
      const parsed = parseStoreJson(await fs.readFile(path, 'utf8'), {
        model,
        dimensions,
        rootHash,
      })
      return parsed ? (cache = { key, ...parsed }) : null
    } catch (cause) {
      if (cause.code === 'ENOENT') return null
      throw new EmbeddingStoreError('store-unreadable', 'Cannot read embedding cache', { cause })
    }
  }
  /**
   * @param {Array<{path: string, hash: string, title?: string, body?: string, retrieval?: string, tags?: string[]}>} notes
   * @param {(request: {texts: string[], kind: string, signal?: AbortSignal}) => Promise<{vectors: number[][]}>} embed
   * @param {{signal?: AbortSignal, batchSize?: number, checkpointBatches?: number, now?: () => number, inventory?: Map<string,string>|null, verify?: Function, checkScope?: Function}} [options]
   */
  async function sync(notes, embed, options = {}) {
    const state = await readState()
    const [vectors, hashes, sectionVectors] = [
      new Map(state?.vectors ?? []),
      new Map(state?.hashes ?? []),
      new Map(state?.sectionVectors ?? []),
    ]
    const now = typeof options.now === 'function' ? options.now : () => Date.now()
    const fixedBatch = Number.isInteger(options.batchSize) && options.batchSize > 0
    let batchSize = fixedBatch ? options.batchSize : EMBEDDING_BATCH_SIZE
    const ckptBatches =
      Number.isInteger(options.checkpointBatches) && options.checkpointBatches > 0
        ? options.checkpointBatches
        : CHECKPOINT_BATCHES
    // A scoped slice can prove that a note changed, never that another note vanished.
    const { inventory = new Map(notes.map((n) => [n.path, n.hash])) } = options
    const dirty = new Set()
    let pruned = 0
    if (inventory)
      for (const p of vectors.keys()) {
        if (inventory.has(p)) continue
        for (const map of [vectors, hashes, sectionVectors]) map.delete(p)
        dirty.add(p)
      }
    const { changed, changedNotes, pendingChunks, inspected } = planChangedChunks(
      notes,
      vectors,
      hashes,
      sectionVectors,
      dirty,
    )
    // Commit only completed changes since the last checkpoint. The provider
    // runs outside the lock, so another handle may have revised any path.
    const writeState = async () => {
      if (!dirty.size && (state || notes.length)) return
      let release
      try {
        release = await acquirePrivateLock(
          { path, root: dataRoot },
          { timeoutMs: 250, signal: options.signal },
        )
        const latest = await readState(true)
        const merged = {
          vectors: new Map(latest?.vectors),
          hashes: new Map(latest?.hashes),
          sectionVectors: new Map(latest?.sectionVectors),
        }
        let changed = false
        for (const p of dirty) {
          if (latest?.hashes.get(p) !== state?.hashes.get(p)) continue
          changed = true
          if (!hashes.has(p)) {
            for (const map of Object.values(merged)) map.delete(p)
            pruned++
          } else {
            merged.hashes.set(p, hashes.get(p))
            merged.vectors.set(p, vectors.get(p))
            merged.sectionVectors.set(p, sectionVectors.get(p))
          }
        }
        options.signal?.throwIfAborted()
        if (changed || !latest) await persistStore(path, { model, dimensions, rootHash, ...merged })
        dirty.clear()
        cache = null
      } catch (cause) {
        options.signal?.throwIfAborted()
        throw new EmbeddingStoreError('store-unwritable', 'Cannot write embedding cache', { cause })
      } finally {
        await release?.()
      }
    }
    let [batches, lastElapsedMs] = [0, 0]
    const invalidErr = (msg) => new EmbeddingStoreError('provider-invalid-response', msg)
    const verifiedItems = async (slice) => {
      await options.checkScope?.()
      if (options.verify) {
        const checks = new Map(slice.map(({ note }) => [note.path, note]))
        await Promise.all(
          Array.from(checks, async ([p, item]) => {
            if (!(await options.verify(item))) checks.delete(p)
          }),
        )
        slice = slice.filter((item) => checks.has(item.note.path))
      }
      options.signal?.throwIfAborted()
      return slice
    }
    const embedSlice = async (slice) => {
      // Verify distinct sources before every dispatch, including timeout retries.
      slice = await verifiedItems(slice)
      if (!slice.length) return { items: [], retried: false }
      const started = now()
      let res
      try {
        res = await embed({
          texts: slice.map((e) => e.chunk.text),
          kind: 'passage',
          signal: options.signal,
        })
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'store-embed-failed'
        if (code === 'provider-timeout' && slice.length > 1) {
          batchSize = Math.max(EMBEDDING_MIN_BATCH_SIZE, Math.floor(slice.length / 2))
          const mid = Math.floor(slice.length / 2)
          const [l, r] = [await embedSlice(slice.slice(0, mid)), await embedSlice(slice.slice(mid))]
          return { items: l.items.concat(r.items), retried: true }
        }
        if (error instanceof EmbeddingStoreError) throw error
        throw new EmbeddingStoreError(code, 'embedding request failed', { cause: error })
      }
      // A revoked selection must not commit a late response or continue the next batch.
      const valid = options.checkScope ? new Set(await verifiedItems(slice)) : null
      batches += 1
      lastElapsedMs = Math.max(0, now() - started)
      if (!Array.isArray(res?.vectors) || res.vectors.length !== slice.length)
        throw invalidErr('embedding response length mismatch')
      const items = slice.map((item, i) => ({ item, vector: res.vectors[i] }))
      return { items: valid ? items.filter(({ item }) => valid.has(item)) : items, retried: false }
    }
    let embedded = 0
    let [progress, pending, lastCkpt] = [inspected, 0, now()]
    try {
      for (let start = 0; start < changed.length;) {
        const batch = changed.slice(start, start + batchSize)
        let { items, retried } = await embedSlice(batch)
        // Earlier halves can change while a later retry is awaiting its response.
        if (retried && options.checkScope) {
          const valid = new Set(await verifiedItems(items.map(({ item }) => item)))
          items = items.filter(({ item }) => valid.has(item))
        }
        options.signal?.throwIfAborted()
        for (const { item, vector: raw } of items) {
          const { note, chunk, totalChunks } = item
          const vector = usableVector(raw, dimensions)
          if (!vector) throw invalidErr('embedding vector has the wrong shape')
          const acc = pendingChunks.get(note) ?? pendingChunks.set(note, []).get(note)
          acc.push({ chunk, vector })
          if (acc.length === totalChunks) {
            embedded++
            pendingChunks.delete(note)
            commitNoteChunks(note, acc, vectors, sectionVectors, hashes)
            dirty.add(note.path)
          }
        }
        start += batch.length
        if (!items.length) continue
        progress = true
        pending += 1
        if (!retried && !fixedBatch) batchSize = nextBatchSize(batchSize, lastElapsedMs)
        if (pending >= ckptBatches || now() - lastCkpt >= CHECKPOINT_INTERVAL_MS) {
          progress = false
          await writeState()
          pending = 0
          lastCkpt = now()
        }
      }
    } catch (error) {
      if (progress) await writeState().catch(() => {})
      throw error
    }
    if (dirty.size || (state === null && !notes.length)) await writeState()
    const total = notes.length
    return { embedded, reused: total - changedNotes, pruned, total, batches }
  }
  /** @returns {Promise<{vectors: Map<string, Float64Array>, hashes: Map<string, string>, sectionVectors: Map<string, SectionVec[]>, covered: Set<string>, size: number, generatedAt: string}>} */
  async function snapshot() {
    const state = await readState()
    /** @type {Map<string, SectionVec[]>} */
    const secMap = new Map()
    for (const [p, l] of state?.sectionVectors ?? [])
      if (l.length)
        secMap.set(
          p,
          l.map((e) => ({ ...e })),
        )
    return {
      vectors: new Map(state?.vectors ?? []),
      hashes: new Map(state?.hashes ?? []),
      sectionVectors: secMap,
      covered: new Set(state?.sectionVectors.keys()),
      size: state?.vectors.size ?? 0,
      generatedAt: state?.generatedAt ?? '',
    }
  }
  // null means no work. An empty list means only inventory pruning is due.
  async function uncovered(rows, inventory) {
    const state = await readState()
    const paths = []
    for (const { path, hash } of rows)
      if (!hash || state?.hashes.get(path) !== hash || !state.sectionVectors.has(path))
        paths.push(path)
    if (paths.length || !state) return paths
    if (inventory && [...state.hashes.keys()].some((p) => !inventory.has(p))) return []
    return null
  }
  const covers = async (rows, inventory) => (await uncovered(rows, inventory)) === null
  return { path, sync, snapshot, covers, uncovered }
}
