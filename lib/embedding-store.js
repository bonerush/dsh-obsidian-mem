// @ts-check

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'

import { writePrivateJsonAtomic } from './private-state.js'

export const EMBEDDING_STORE_VERSION = 1
export const EMBEDDING_TEXT_CHARS = 1200
export const EMBEDDING_BATCH_SIZE = 16
export const EMBEDDING_MIN_BATCH_SIZE = 4
const BATCH_TARGET_MS = 2800
const BATCH_SLOW_MS = 3500
const BATCH_FAST_MS = 1200
const CHECKPOINT_BATCHES = 8
const CHECKPOINT_INTERVAL_MS = 30_000

/** @param {number} current @param {number} elapsedMs @returns {number} */
export function nextBatchSize(current, elapsedMs) {
  const floor = Number.isFinite(current) ? Math.floor(current) : EMBEDDING_BATCH_SIZE
  const size = Math.max(EMBEDDING_MIN_BATCH_SIZE, Math.min(EMBEDDING_BATCH_SIZE, floor))
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return size
  if (elapsedMs > BATCH_SLOW_MS) {
    const scaled = Math.floor((size * BATCH_TARGET_MS) / elapsedMs)
    return Math.max(EMBEDDING_MIN_BATCH_SIZE, Math.min(size, scaled))
  }
  if (elapsedMs < BATCH_FAST_MS && size < EMBEDDING_BATCH_SIZE) return size + 1
  return size
}

export class EmbeddingStoreError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: unknown}} [options] */
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'EmbeddingStoreError'
    this.code = code
  }
}

/** @param {string} vaultRoot */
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
  const retrieval =
    typeof note.retrieval === 'string' && note.retrieval !== '' ? note.retrieval + '\n' : ''
  const chars = [...`${note.title ?? ''}\n${retrieval}${note.body ?? ''}`]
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

/**
 * @param {{dataRoot: string, vaultRoot: string, model: string, dimensions: number}} options
 * @returns {Promise<{path: string, sync: Function, snapshot: Function}>}
 */
export async function openEmbeddingStore({ dataRoot, vaultRoot, model, dimensions }) {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new EmbeddingStoreError('store-config', 'dimensions must be a positive integer')
  }
  const path = embeddingStorePath({ dataRoot, vaultRoot, model, dimensions })
  const rootHash = await vaultRootHash(vaultRoot)
  /** @type {{key: string, vectors: Map<string, Float64Array>, hashes: Map<string, string>, generatedAt: string}|null} */
  let cache = null
  /** @returns {Promise<{key: string, vectors: Map<string, Float64Array>, hashes: Map<string, string>, generatedAt: string}|null>} */
  async function readState() {
    let stat
    try {
      stat = await fs.stat(path)
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
    const key = stat.mtimeMs + ':' + stat.size + ':' + stat.ino
    if (cache && cache.key === key) return cache
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(path, 'utf8'))
    } catch {
      return null
    }
    if (
      !parsed ||
      parsed.version !== EMBEDDING_STORE_VERSION ||
      parsed.model !== model ||
      parsed.dimensions !== dimensions ||
      parsed.vaultRootHash !== rootHash ||
      typeof parsed.vectors !== 'object' ||
      parsed.vectors === null ||
      typeof parsed.hashes !== 'object' ||
      parsed.hashes === null
    ) {
      return null
    }
    const vectors = new Map()
    const hashes = new Map()
    for (const [notePath, value] of Object.entries(parsed.vectors)) {
      const vector = usableVector(value, dimensions)
      if (!vector) return null
      vectors.set(notePath, vector)
    }
    for (const [notePath, value] of Object.entries(parsed.hashes)) {
      if (typeof value !== 'string') return null
      hashes.set(notePath, value)
    }
    if (vectors.size !== hashes.size) return null
    const state = { key, vectors, hashes, generatedAt: parsed.generatedAt }
    cache = state
    return state
  }
  /**
   * @param {Array<{path: string, hash: string, title?: string, body?: string}>} notes
   * @param {(request: {texts: string[], kind: string, signal?: AbortSignal}) => Promise<{vectors: number[][]}>} embed
   * @param {{signal?: AbortSignal, batchSize?: number, checkpointBatches?: number, now?: () => number}} [options]
   * @returns {Promise<{embedded: number, reused: number, pruned: number, total: number, batches: number}>}
   */
  async function sync(notes, embed, options = {}) {
    const state = await readState()
    const vectors = new Map(state?.vectors ?? [])
    const hashes = new Map(state?.hashes ?? [])
    const now = typeof options.now === 'function' ? options.now : () => Date.now()
    const fixedBatchSize = Number.isInteger(options.batchSize) && options.batchSize > 0
    let batchSize = fixedBatchSize ? options.batchSize : EMBEDDING_BATCH_SIZE
    const checkpointBatches =
      Number.isInteger(options.checkpointBatches) && options.checkpointBatches > 0
        ? options.checkpointBatches
        : CHECKPOINT_BATCHES
    const wanted = new Set()
    /** @type {Array<{path: string, hash: string, text: string}>} */
    const changed = []
    for (const note of notes) {
      wanted.add(note.path)
      if (hashes.get(note.path) === note.hash && vectors.has(note.path)) continue
      changed.push({ path: note.path, hash: note.hash, text: embeddingText(note) })
    }
    const pruned = [...vectors.keys()].filter((notePath) => !wanted.has(notePath)).length
    /** @returns {Promise<void>} */
    async function writeState() {
      const nextVectors = new Map()
      const nextHashes = new Map()
      for (const note of notes) {
        const vector = vectors.get(note.path)
        if (vector === undefined) continue
        nextVectors.set(note.path, vector)
        nextHashes.set(note.path, note.hash)
      }
      await writePrivateJsonAtomic(
        path,
        {
          version: EMBEDDING_STORE_VERSION,
          model,
          dimensions,
          vaultRootHash: rootHash,
          generatedAt: new Date().toISOString(),
          vectors: Object.fromEntries(
            [...nextVectors].map(([notePath, vector]) => [notePath, Array.from(vector)]),
          ),
          hashes: Object.fromEntries(nextHashes),
        },
        { pretty: false },
      )
      cache = null
    }
    let batches = 0
    let lastElapsedMs = 0
    const embedSlice = async (slice) => {
      const started = now()
      let response
      try {
        response = await embed({
          texts: slice.map((entry) => entry.text),
          kind: 'passage',
          signal: options.signal,
        })
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'store-embed-failed'
        if (code === 'provider-timeout' && slice.length > 1) {
          batchSize = Math.max(EMBEDDING_MIN_BATCH_SIZE, Math.floor(slice.length / 2))
          const middle = Math.floor(slice.length / 2)
          const left = await embedSlice(slice.slice(0, middle))
          const right = await embedSlice(slice.slice(middle))
          return { vectors: left.vectors.concat(right.vectors), retried: true }
        }
        if (error instanceof EmbeddingStoreError) throw error
        throw new EmbeddingStoreError(code, 'embedding request failed', { cause: error })
      }
      batches += 1
      lastElapsedMs = Math.max(0, now() - started)
      const batchVectors = response?.vectors
      if (!Array.isArray(batchVectors) || batchVectors.length !== slice.length) {
        throw new EmbeddingStoreError(
          'provider-invalid-response',
          'embedding response length mismatch',
        )
      }
      return { vectors: batchVectors, retried: false }
    }
    let progress = false
    let pending = 0
    let lastCheckpointAt = now()
    try {
      let start = 0
      while (start < changed.length) {
        const batch = changed.slice(start, start + batchSize)
        const { vectors: batchVectors, retried } = await embedSlice(batch)
        for (let index = 0; index < batch.length; index += 1) {
          const vector = usableVector(batchVectors[index], dimensions)
          if (!vector) {
            throw new EmbeddingStoreError(
              'provider-invalid-response',
              'embedding vector has the wrong shape',
            )
          }
          vectors.set(batch[index].path, vector)
          hashes.set(batch[index].path, batch[index].hash)
        }
        start += batch.length
        progress = true
        pending += 1
        if (!retried && !fixedBatchSize) batchSize = nextBatchSize(batchSize, lastElapsedMs)
        if (pending >= checkpointBatches || now() - lastCheckpointAt >= CHECKPOINT_INTERVAL_MS) {
          await writeState()
          progress = false
          pending = 0
          lastCheckpointAt = now()
        }
      }
    } catch (error) {
      if (progress) await writeState().catch(() => {})
      throw error
    }
    const reused = notes.length - changed.length
    const mustWrite = changed.length > 0 || pruned > 0 || state === null
    if (mustWrite) await writeState()
    return { embedded: changed.length, reused, pruned, total: notes.length, batches }
  }
  /** @returns {Promise<{vectors: Map<string, Float64Array>, size: number, generatedAt: string}>} */
  async function snapshot() {
    const state = await readState()
    return {
      vectors: new Map(state?.vectors ?? []),
      size: state?.vectors.size ?? 0,
      generatedAt: state?.generatedAt ?? '',
    }
  }
  return { path, sync, snapshot }
}
