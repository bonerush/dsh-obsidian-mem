// @ts-check
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'

/** Repository-root pointer file (committed; four fields, no machine-local path). */
export const POINTER_FILENAME = '.obsidian-mem'
/** The only pointer schema this plugin understands. */
export const POINTER_SCHEMA = 1
/** Upper bound for the pointer file in bytes. */
export const MAX_POINTER_BYTES = 4096

/** A pointer that exists but cannot be trusted. */
export class PointerError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: Error }} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PointerError'
    this.code = code
  }
}

const fail = (code, message, cause) => {
  throw new PointerError(code, message, cause === undefined ? undefined : { cause })
}
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const POINTER_KEYS = ['displayName', 'projectId', 'schema', 'slug']

/** @param {unknown} value @returns {boolean} */
export const isUuidV4 = (value) => typeof value === 'string' && UUID_V4.test(value)

/** @param {unknown} value @returns {boolean} */
export const isValidSlug = (value) => typeof value === 'string' && SLUG.test(value)

/**
 * Turn a directory or display name into a vault-safe lowercase slug.
 * @param {unknown} name
 * @returns {string}
 */
export function slugify(name) {
  return (
    String(name ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 63)
      .replace(/-+$/g, '') || 'project'
  )
}

/**
 * Parse and strictly validate schema-1 `.obsidian-mem` pointer bytes.
 * @param {Buffer} bytes
 * @param {{ path?: string }} [options]
 * @returns {Readonly<{projectId: string, slug: string, displayName: string, schema: number}>}
 */
export function parsePointerBytes(bytes, { path = POINTER_FILENAME } = {}) {
  if (bytes.length > MAX_POINTER_BYTES) {
    fail('pointer-oversize', `${path} is larger than ${MAX_POINTER_BYTES} bytes`)
  }
  const raw = bytes.toString('utf8')
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    fail('pointer-corrupt', `${path} is not valid JSON: ${error.message}`, error)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('pointer-corrupt', `${path} must be a JSON object`)
  }
  if (value.schema !== POINTER_SCHEMA) {
    fail(
      'pointer-unsupported-schema',
      `${path} uses schema ${JSON.stringify(value.schema)}; only schema ${POINTER_SCHEMA} is supported`,
    )
  }
  const actual = Object.keys(value).sort()
  if (actual.length !== 4 || actual.some((k, i) => k !== POINTER_KEYS[i])) {
    fail(
      'pointer-corrupt',
      `${path} must contain exactly ${POINTER_KEYS.join(', ')} (found ${actual.length ? actual.join(', ') : 'nothing'})`,
    )
  }
  if (!isUuidV4(value.projectId)) fail('pointer-corrupt', `${path} has no UUIDv4 projectId`)
  if (!isValidSlug(value.slug)) fail('pointer-corrupt', `${path} has an invalid slug`)
  if (
    typeof value.displayName !== 'string' ||
    !value.displayName.trim() ||
    value.displayName.length > 200 ||
    // eslint-disable-next-line no-control-regex -- detecting control characters in displayName
    /[\u0000-\u001f\u007f]/.test(value.displayName)
  ) {
    fail('pointer-corrupt', `${path} has an invalid displayName`)
  }
  const { projectId, slug, displayName } = value
  return Object.freeze({ projectId, slug, displayName, schema: POINTER_SCHEMA })
}

/**
 * Read the pointer at a repository root (`null` if missing; throws if unreadable/untrusted).
 * @param {string} repoRoot
 * @returns {Promise<{path: string, pointer: object, bytes: Buffer}|null>}
 */
export async function readPointer(repoRoot) {
  const path = join(repoRoot, POINTER_FILENAME)
  let stat
  try {
    stat = await fs.lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail('pointer-unreadable', `cannot read ${path}: ${error.code ?? error.message}`, error)
  }
  if (!stat.isFile()) fail('pointer-not-a-file', `${path} is not a regular file`)
  let bytes
  try {
    bytes = await fs.readFile(path)
  } catch (error) {
    fail('pointer-unreadable', `cannot read ${path}: ${error.code ?? error.message}`, error)
  }
  return { path, pointer: parsePointerBytes(bytes, { path }), bytes }
}

/**
 * Exclusively create `.obsidian-mem`; returns `false` on `EEXIST` and cleans up partial writes.
 * @param {string} path
 * @param {object} pointer
 * @returns {Promise<boolean>}
 */
export async function createPointerExclusive(path, pointer) {
  const bytes = Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`, 'utf8')
  let handle
  try {
    handle = await fs.open(path, 'wx', 0o644)
  } catch (error) {
    if (error.code === 'EEXIST') return false
    throw error
  }
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(path, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  return true
}

/**
 * Derive a fresh schema-1 pointer for a repository root.
 * @param {string} repoRoot
 * @returns {{projectId: string, slug: string, displayName: string, schema: number}}
 */
export function newPointer(repoRoot) {
  const name = basename(repoRoot)
  const displayName =
    name
      // eslint-disable-next-line no-control-regex -- sanitizing a directory name into a display name
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200) || slugify(name)
  return { projectId: randomUUID(), slug: slugify(name), displayName, schema: POINTER_SCHEMA }
}

/**
 * Whether two pointers have identical identity fields.
 * @param {object} left
 * @param {object} right
 * @returns {boolean}
 */
export function samePointer(left, right) {
  return POINTER_KEYS.every((k) => left[k] === right[k])
}
