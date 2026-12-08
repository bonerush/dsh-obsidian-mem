// @ts-check
// Shared private-state JSON I/O and canonical JSON serialization.
//
// Private plugin documents live outside the vault (under `dataRoot/`) and share
// the same invariants: owner-only permissions (`0700`/`0600`), symlink refusal,
// pre-read size bounds, Windows-safe `ENOENT` vs non-directory parent checks, and
// temporary-file -> fsync -> Windows-retryable rename -> directory fsync.
//
// Sits at L1 above `./fs-atomic.js` (L0) so every private-state writer and
// canonical-hash caller shares one implementation instead of drifting copies.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath, sep } from 'node:path'

import { fsyncDirectory, lstatOrNull, parentIsNotDirectory, renameWithRetry } from './fs-atomic.js'

/** Default private directory mode (`0700`). */
export const PRIVATE_DIR_MODE = 0o700
/** Default private file mode (`0600`). */
export const PRIVATE_FILE_MODE = 0o600

/** Raised when a private-state path or JSON document cannot be trusted. */
export class PrivateStateError extends Error {
  /**
   * @param {string} code - machine-readable reason (`state-unreadable`, `state-not-a-file`, `state-symlink`, `state-oversize`, `state-corrupt`).
   * @param {string} message - diagnostic naming the offending path.
   * @param {{ cause?: unknown }} [options] - underlying failure, when there is one.
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PrivateStateError'
    this.code = code
  }
}

/**
 * Serialize a JSON-shaped value in canonical form (object keys sorted recursively,
 * `undefined` object properties omitted).
 *
 * @param {unknown} value - value to serialize.
 * @returns {string} canonical JSON text.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    const text = JSON.stringify(value)
    return text === undefined ? 'null' : text
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const keys = Object.keys(value)
    .filter((key) => /** @type {Record<string, unknown>} */ (value)[key] !== undefined)
    .sort()
  return `{${keys
    .map(
      (key) =>
        `${JSON.stringify(key)}:${canonicalJson(/** @type {Record<string, unknown>} */ (value)[key])}`,
    )
    .join(',')}}`
}

/**
 * Path segments between `root` and `path`, separator-aware.
 *
 * @param {string} path - candidate private path.
 * @param {string} root - private root directory.
 * @returns {string[]} relative path segments.
 */
function privateChainOf(path, root) {
  if (!isAbsolute(path) || !isAbsolute(root)) return []
  const relative = relativePath(root, path)
  if (relative === '') return []
  return relative.split(sep).filter(Boolean)
}

/**
 * Inspect `root` and every segment down to `path` for symlinks or absence.
 *
 * @param {string} path - target path.
 * @param {string} root - private root directory.
 * @returns {Promise<{missing: boolean, symlink: boolean}>} chain verdict.
 */
async function lstatChain(path, root) {
  const segments = privateChainOf(path, root)
  let current = root
  const rootStat = await lstatOrNull(root)
  if (rootStat === null) return { missing: true, symlink: false }
  if (rootStat.isSymbolicLink()) return { missing: false, symlink: true }
  for (const segment of segments) {
    current = join(current, segment)
    const stat = await lstatOrNull(current)
    if (stat === null) return { missing: true, symlink: false }
    if (stat.isSymbolicLink()) return { missing: false, symlink: true }
  }
  return { missing: false, symlink: false }
}

/**
 * Create (or tighten) one private directory to `dirMode` (`0700`).
 *
 * @param {string} directory - absolute directory path.
 * @param {number} [dirMode] - directory mode (default `0o700`).
 * @returns {Promise<string>} the directory path.
 */
export async function ensurePrivateDir(directory, dirMode = PRIVATE_DIR_MODE) {
  await fs.mkdir(directory, { recursive: true, mode: dirMode })
  await fs.chmod(directory, dirMode)
  return directory
}

/**
 * Ensure `dirname(path)` exists under `root` with `dirMode` while refusing symlinks.
 *
 * @param {string} path - destination file path.
 * @param {string} root - private root directory.
 * @param {number} [dirMode] - directory mode (`0o700`).
 * @returns {Promise<void>} resolves when the directory chain is safe and present.
 * @throws {PrivateStateError} with `state-symlink` if any segment is a symlink.
 */
export async function ensurePrivateDirChain(path, root, dirMode = PRIVATE_DIR_MODE) {
  const rootStat = await lstatOrNull(root)
  if (rootStat !== null && rootStat.isSymbolicLink()) {
    throw new PrivateStateError('state-symlink', `private state root is a symlink: ${root}`)
  }
  const segments = privateChainOf(dirname(path), root)
  let current = root
  for (const segment of segments) {
    current = join(current, segment)
    const stat = await lstatOrNull(current)
    if (stat === null) {
      await fs.mkdir(current, { recursive: true, mode: dirMode })
      continue
    }
    if (stat.isSymbolicLink()) {
      throw new PrivateStateError(
        'state-symlink',
        `private state path walks through a symlink: ${path}`,
      )
    }
    if (!stat.isDirectory()) return
  }
}

/**
 * Read and parse one private JSON document, refusing symlinks, non-files,
 * oversized payloads, unreadable files, and malformed JSON.
 *
 * @param {string} path - absolute JSON file path.
 * @param {{ maxBytes?: number, root?: string, allowMissingOnRead?: boolean }} [options] - size bound, optional root for full ancestor symlink checking, and read-race handling.
 * @returns {Promise<*>} parsed JSON value, or `null` when missing.
 * @throws {PrivateStateError} when the entry exists (or a parent is non-directory) and cannot be trusted.
 */
export async function readPrivateJson(path, options = {}) {
  const { maxBytes, root, allowMissingOnRead = false } = options
  if (root !== undefined) {
    let chain
    try {
      chain = await lstatChain(path, root)
    } catch (error) {
      throw new PrivateStateError(
        'state-unreadable',
        `cannot read ${path}: ${/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message}`,
        { cause: error },
      )
    }
    if (chain.symlink) {
      throw new PrivateStateError(
        'state-symlink',
        `private state path walks through a symlink: ${path}`,
      )
    }
    if (chain.missing) return null
  }

  let stats
  try {
    stats = await fs.lstat(path)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT' && !(await parentIsNotDirectory(path))) {
      return null
    }
    throw new PrivateStateError(
      'state-unreadable',
      `cannot read ${path}: ${/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message}`,
      { cause: error },
    )
  }
  if (stats.isSymbolicLink()) {
    throw new PrivateStateError('state-symlink', `${path} is a symlink`)
  }
  if (!stats.isFile()) {
    throw new PrivateStateError('state-not-a-file', `${path} is not a regular file`)
  }
  if (maxBytes !== undefined && stats.size > maxBytes) {
    throw new PrivateStateError(
      'state-oversize',
      `${path} holds ${stats.size} bytes, over the ${maxBytes}-byte private-state bound`,
    )
  }
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (error) {
    if (allowMissingOnRead && /** @type {any} */ (error)?.code === 'ENOENT') return null
    throw new PrivateStateError(
      'state-unreadable',
      `cannot read ${path}: ${/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message}`,
      { cause: error },
    )
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new PrivateStateError('state-corrupt', `${path} is not valid JSON`, { cause: error })
  }
}

/**
 * Publish one private JSON document atomically (`0700`/`0600`, exclusive temp file,
 * optional `fsync`, Windows-safe `renameWithRetry`, optional directory `fsync`).
 *
 * @param {string} path - absolute destination path.
 * @param {unknown} value - JSON-serializable value.
 * @param {object} [options] - write controls.
 * @param {string} [options.root] - private root for symlink-safe directory chain creation.
 * @param {boolean} [options.pretty] - format with 2-space indent (default `true`).
 * @param {boolean} [options.durable] - fsync file and directory (default `true`).
 * @param {number} [options.maxBytes] - reject payloads whose UTF-8 byte length exceeds this bound.
 * @param {boolean} [options.chmodDir] - explicitly tighten directory permissions to `dirMode` (default `false`).
 * @param {number} [options.dirMode] - directory mode (default `0o700`).
 * @param {number} [options.fileMode] - file mode (default `0o600`).
 * @param {Function} [options.beforeRename] - crash-injection test seam invoked before rename.
 * @returns {Promise<string>} the destination path.
 * @throws {PrivateStateError} on `state-oversize` or `state-symlink`.
 */
export async function writePrivateJsonAtomic(path, value, options = {}) {
  const {
    root,
    pretty = true,
    durable = true,
    maxBytes,
    chmodDir = false,
    dirMode = PRIVATE_DIR_MODE,
    fileMode = PRIVATE_FILE_MODE,
    beforeRename,
  } = options
  const text = `${pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)}\n`
  if (maxBytes !== undefined) {
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > maxBytes) {
      throw new PrivateStateError(
        'state-oversize',
        `${path} would hold ${bytes} bytes, over its ${maxBytes}-byte bound`,
      )
    }
  }
  const directory = dirname(path)
  if (root !== undefined) {
    await ensurePrivateDirChain(path, root, dirMode)
  }
  if (chmodDir) await ensurePrivateDir(directory, dirMode)
  else await fs.mkdir(directory, { recursive: true, mode: dirMode })
  const existing = await lstatOrNull(path).catch(() => null)
  if (existing !== null && existing.isSymbolicLink()) {
    throw new PrivateStateError('state-symlink', `${path} is a symlink`)
  }
  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`,
  )
  let handle = null
  try {
    handle = await fs.open(temporary, 'wx', fileMode)
    await handle.writeFile(text, 'utf8')
    if (durable) await handle.sync()
    await handle.close()
    handle = null
    if (typeof beforeRename === 'function') await beforeRename({ temporary, target: path })
    await renameWithRetry(temporary, path)
  } catch (error) {
    await handle?.close().catch(() => {})
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  if (durable) await fsyncDirectory(directory)
  return path
}
