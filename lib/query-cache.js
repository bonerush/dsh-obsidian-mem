// @ts-check
import { createHash } from 'node:crypto'

const MAX_QUERIES = 32
const TTL = 60_000
const aborted = () => Object.assign(new Error('Query cancelled'), { code: 'provider-aborted' })

// Each runtime owns a single provider and vault. Include the binding even for
// global searches, and the selection key (including policy generation) for areas.
function digest(text, provider, binding, filters) {
  const scope = [
    provider.endpoint,
    provider.apiStyle,
    provider.egress,
    provider.model,
    provider.dimensions,
    binding,
    filters?.selectionKey,
    filters?.area?.areaId,
    filters?.kind,
    filters?.projectId,
    filters?.filterProjectId,
    filters?.automaticRecall === true,
    filters?.type,
    filters?.status,
    filters?.excludeStatuses,
  ]
  return createHash('sha256')
    .update(JSON.stringify([text, scope]))
    .digest('hex')
}

/** Share only query encodings. A caller's cancellation detaches its own wait. */
export function createQueryCache(provider, dimensions) {
  const entries = new Map()

  async function encode(key, text, job) {
    try {
      const result = await provider.embed({
        texts: [text],
        kind: 'query',
        signal: job.controller.signal,
      })
      const vector = result.vectors[0]
      if (
        !vector?.length ||
        (dimensions && vector.length !== dimensions) ||
        !vector.every(Number.isFinite)
      )
        throw new Error('Invalid query vector')
      if (entries.get(key) === job) entries.set(key, { vector, expires: Date.now() + TTL })
      for (const waiter of job.waiters) waiter.resolve(vector)
    } catch (error) {
      if (entries.get(key) === job) entries.delete(key)
      for (const waiter of job.waiters) waiter.reject(error)
    }
  }

  // This synchronous probe never joins a pending job or starts a request.
  const peek = (text, binding, filters) => settled(digest(text, provider, binding, filters))
  function settled(key, now = Date.now()) {
    const entry = entries.get(key)
    if (!entry?.vector || entry.expires <= now) return undefined
    entries.delete(key)
    entries.set(key, entry)
    return entry.vector
  }

  async function get(text, binding, filters, signal) {
    if (signal.aborted) throw aborted()
    const key = digest(text, provider, binding, filters)
    const now = Date.now()
    for (const [id, entry] of entries) if (entry.expires <= now) entries.delete(id)
    const vector = settled(key, now)
    if (vector) return vector
    let job = entries.get(key)
    const start = !job
    if (start) {
      if (entries.size === MAX_QUERIES) {
        // Never evict work another caller is still waiting for.
        const oldest = [...entries].find(([, entry]) => entry.vector)
        if (!oldest) throw new Error('Query capacity reached')
        entries.delete(oldest[0])
      }
      job = { controller: new AbortController(), waiters: new Set() }
      entries.set(key, job)
    }
    const waiter = Promise.withResolvers()
    const cancel = () => {
      job.waiters.delete(waiter)
      waiter.reject(aborted())
      if (!job.waiters.size) {
        if (entries.get(key) === job) entries.delete(key)
        job.controller.abort()
      }
    }
    job.waiters.add(waiter)
    signal.addEventListener('abort', cancel, { once: true })
    if (start) void encode(key, text, job)
    try {
      return await waiter.promise
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  return { get, peek, clear: () => entries.clear() }
}
