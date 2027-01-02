// @ts-check

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { readPrivateJson, withPrivateLock, writePrivateJson } from './delivery-state.js'
import { directModelRoute } from './config.js'

export const REVIEW_ROUTE_SCHEMA = 1
export const REVIEW_ROUTE_MAX_BYTES = 64 * 1024
export const REVIEW_ROUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REVIEW_ROUTE_MAX_PROJECTS = 200
const PROVIDER_MAX_CHARS = 120
const MODEL_MAX_CHARS = 200

/** @param {{dataRoot?: unknown}} input @returns {string} */
export function reviewRoutePath({ dataRoot } = {}) {
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '') {
    throw new RangeError('a review route state needs a non-blank data root')
  }
  return join(dataRoot, 'review-route.json')
}

function modelId(value, maxChars) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === '' || [...text].length > maxChars) return null
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x20 || code === 0x7f || /\s/u.test(char)) return null
  }
  return text
}

/** @param {unknown} route @returns {{provider: string, model: string}|null} */
export function normalizeReviewRoute(route) {
  if (route === null || typeof route !== 'object' || Array.isArray(route)) return null
  const provider = modelId(/** @type {any} */ (route).provider, PROVIDER_MAX_CHARS)
  const model = modelId(/** @type {any} */ (route).model, MODEL_MAX_CHARS)
  if (provider === null || model === null) return null
  return { provider, model }
}

/** @param {object} config @returns {{provider: string, model: string}|null} */
export function reviewRouteOf(config) {
  return directModelRoute(/** @type {any} */ (config)?.distill) ?? null
}

function toMillis(now) {
  if (now instanceof Date) {
    const value = now.getTime()
    return Number.isFinite(value) ? value : Date.now()
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (typeof now === 'function') return toMillis(now())
  return Date.now()
}

/**
 * @param {{dataRoot?: unknown, projectId?: unknown, route?: unknown, now?: Date|number|Function}} input
 * @returns {Promise<boolean>}
 */
export async function rememberSessionRoute({ dataRoot, projectId, route, now = Date.now } = {}) {
  try {
    const remembered = normalizeReviewRoute(route)
    const key = typeof projectId === 'string' ? projectId.trim() : ''
    if (remembered === null || key === '') return false
    const path = reviewRoutePath({ dataRoot })
    const root = /** @type {string} */ (dataRoot)
    await mkdir(root, { recursive: true, mode: 0o700 })
    const updatedAt = new Date(toMillis(now)).toISOString()
    return await withPrivateLock({ path, root }, async () => {
      const read = await readPrivateJson({ path, root, maxBytes: REVIEW_ROUTE_MAX_BYTES })
      const current =
        read.value?.schema === REVIEW_ROUTE_SCHEMA &&
        read.value.projects !== null &&
        typeof read.value.projects === 'object' &&
        !Array.isArray(read.value.projects)
          ? /** @type {Record<string, any>} */ (read.value.projects)
          : {}
      const projects = { ...current, [key]: { ...remembered, updatedAt } }
      const bounded = Object.entries(projects)
        .sort((left, right) => {
          const l = Date.parse(String(left[1]?.updatedAt ?? ''))
          const r = Date.parse(String(right[1]?.updatedAt ?? ''))
          if (!Number.isFinite(l) && !Number.isFinite(r)) return left[0] < right[0] ? -1 : 1
          if (!Number.isFinite(l)) return 1
          if (!Number.isFinite(r)) return -1
          return r - l
        })
        .slice(0, REVIEW_ROUTE_MAX_PROJECTS)
      await writePrivateJson({
        path,
        root,
        value: { schema: REVIEW_ROUTE_SCHEMA, projects: Object.fromEntries(bounded) },
      })
      return true
    })
  } catch {
    return false
  }
}

/**
 * @param {{dataRoot?: unknown, projectId?: unknown, now?: Date|number|Function}} input
 * @returns {Promise<{provider: string, model: string, updatedAt: string}|null>}
 */
export async function readRememberedRoute({ dataRoot, projectId, now = Date.now } = {}) {
  try {
    const key = typeof projectId === 'string' ? projectId.trim() : ''
    if (key === '') return null
    const path = reviewRoutePath({ dataRoot })
    const root = /** @type {string} */ (dataRoot)
    const read = await readPrivateJson({ path, root, maxBytes: REVIEW_ROUTE_MAX_BYTES })
    if (read.value === null || read.value.schema !== REVIEW_ROUTE_SCHEMA) return null
    const projects = read.value.projects
    if (projects === null || typeof projects !== 'object' || Array.isArray(projects)) return null
    const entry = /** @type {any} */ (projects)[key]
    const remembered = normalizeReviewRoute(entry)
    if (remembered === null) return null
    const updatedAt = typeof entry?.updatedAt === 'string' ? entry.updatedAt : ''
    const at = Date.parse(updatedAt)
    if (!Number.isFinite(at) || toMillis(now) - at > REVIEW_ROUTE_TTL_MS) return null
    return { ...remembered, updatedAt }
  } catch {
    return null
  }
}

/**
 * @param {{config?: object, route?: unknown, dataRoot?: unknown, projectId?: unknown, now?: Date|number|Function}} input
 * @returns {Promise<{provider: string, model: string, source: 'config'|'session'|'remembered'}|null>}
 */
export async function resolveReviewRoute({
  config,
  route,
  dataRoot,
  projectId,
  now = Date.now,
} = {}) {
  const configured = directModelRoute(/** @type {any} */ (config)?.distill)
  if (configured === null) return null
  if (configured) return { ...configured, source: /** @type {const} */ ('config') }
  if (route !== undefined) {
    const active = directModelRoute(route)
    return active ? { ...active, source: /** @type {const} */ ('session') } : null
  }
  const remembered = await readRememberedRoute({ dataRoot, projectId, now })
  if (remembered === null) return null
  return {
    provider: remembered.provider,
    model: remembered.model,
    source: /** @type {const} */ ('remembered'),
  }
}
