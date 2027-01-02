// @ts-check

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { fsyncDirectory, lstatOrNull, parentIsNotDirectory, renameWithRetry } from './fs-atomic.js'

export const PRIVATE_DIR_MODE = 0o700
export const PRIVATE_FILE_MODE = 0o600

export class PrivateStateError extends Error {
  /**
   * @param {string} code - machine-readable reason (`state-unreadable`, `state-not-a-file`, `state-symlink`, `state-oversize`, `state-corrupt`).
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'PrivateStateError'
    this.code = code
  }
}

/** @param {unknown} value @returns {string} */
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

/** @param {string} path @param {string} root @returns {string[]} */
function privateChainOf(path, root) {
  if (!isAbsolute(path) || !isAbsolute(root)) return []
  const relative = relativePath(root, path)
  if (relative === '') return []
  return relative.split(sep).filter(Boolean)
}

/** @param {string} path @param {string} root @returns {Promise<{missing: boolean, symlink: boolean}>} chain verdict. */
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

/** @param {string} directory @param {number} [dirMode] - directory mode (default `0o700`). @returns {Promise<string>} */
export async function ensurePrivateDir(directory, dirMode = PRIVATE_DIR_MODE) {
  await fs.mkdir(directory, { recursive: true, mode: dirMode })
  await fs.chmod(directory, dirMode)
  return directory
}

/**
 * @param {string} path
 * @param {string} root
 * @param {number} [dirMode] - directory mode (`0o700`).
 * @returns {Promise<void>}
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

// A lease is published as a nonempty directory. Only the contender that
// removes this exact owner's child can clean up the directory. A delayed
// rmdir can never remove another owner's nonempty replacement.
async function releaseLease(path, owner) {
  try {
    await fs.rmdir(join(path, owner))
    await fs.rmdir(path)
  } catch {
    // Already released or displaced. Never remove a lock recursively.
  }
}

async function reclaimLease(path, held) {
  if (Date.now() - held.mtimeMs <= 60_000) return
  if (held.isFile() && held.size === 0) {
    // The original empty file format had no owner. unlink cannot remove
    // a directory published in the meantime.
    await fs.unlink(path).catch(() => {})
    return
  }
  if (!held.isDirectory()) return
  const names = await fs.readdir(path).catch(() => null)
  if (!names) return
  if (!names.length) return fs.rmdir(path).catch(() => {})
  const match = names.length === 1 && /^([1-9]\d*)-[a-f0-9-]{36}$/u.exec(names[0])
  if (!match) return
  try {
    process.kill(Number(match[1]), 0)
  } catch (error) {
    // Missing permissions or a reused PID both favor waiting over eviction.
    if (error.code === 'ESRCH') await releaseLease(path, names[0])
  }
}

/** Acquire one short local write lock. Always await the returned release in finally.
 * @param {{path: string, root: string}} target
 * @param {{timeoutMs?: number, signal?: AbortSignal}} [options]
 */
export async function acquirePrivateLock({ path, root }, { timeoutMs = 2000, signal } = {}) {
  await ensurePrivateDirChain(path, root)
  const lock = `${path}.lock`
  const owner = `${process.pid}-${randomUUID()}`
  const deadline = Date.now() + timeoutMs
  for (;;) {
    signal?.throwIfAborted()
    // mkdir is exclusive even when an older writer uses a regular file.
    // On Windows a directory rename can silently replace that file.
    try {
      await fs.mkdir(lock, { mode: PRIVATE_DIR_MODE })
    } catch (error) {
      const held = await lstatOrNull(lock)
      if (!held && !['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EPERM'].includes(error.code)) throw error
      if (held?.isSymbolicLink())
        throw new PrivateStateError('state-symlink', `lock is a symlink: ${lock}`)
      if (held) await reclaimLease(lock, held)
      if (Date.now() >= deadline)
        throw new PrivateStateError('state-lock-timeout', `another writer holds the lock: ${path}`)
      await delay(10, undefined, { signal })
      continue
    }
    try {
      await fs.mkdir(join(lock, owner), { mode: PRIVATE_DIR_MODE })
      // A process paused before marking its empty directory can outlive
      // reclamation. It must never join a successor as a second owner.
      const entries = await fs.readdir(lock)
      if (entries.length !== 1 || entries[0] !== owner)
        throw new PrivateStateError('state-lock-timeout', `lock ownership changed: ${path}`)
      signal?.throwIfAborted()
      return () => releaseLease(lock, owner)
    } catch (error) {
      await releaseLease(lock, owner)
      throw error
    }
  }
}

const unreadable = (path, error) => {
  throw new PrivateStateError(
    'state-unreadable',
    `cannot read ${path}: ${/** @type {any} */ (error)?.code ?? /** @type {any} */ (error)?.message}`,
    { cause: error },
  )
}

/**
 * @param {string} path
 * @param {{ maxBytes?: number, root?: string, allowMissingOnRead?: boolean }} [options] - size bound, optional root for full ancestor symlink checking, and read-race handling.
 * @returns {Promise<*>}
 */
export async function readPrivateJson(path, options = {}) {
  const { maxBytes, root, allowMissingOnRead = false } = options
  if (root !== undefined) {
    let chain
    try {
      chain = await lstatChain(path, root)
    } catch (error) {
      unreadable(path, error)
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
    unreadable(path, error)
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
    unreadable(path, error)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new PrivateStateError('state-corrupt', `${path} is not valid JSON`, { cause: error })
  }
}

/**
 * @param {string} path
 * @param {unknown} value
 * @param {object} [options]
 * @param {string} [options.root] - private root for symlink-safe directory chain creation.
 * @param {boolean} [options.pretty]
 * @param {boolean} [options.durable] - fsync file and directory (default `true`).
 * @param {number} [options.maxBytes]
 * @param {boolean} [options.chmodDir]
 * @param {number} [options.dirMode] - directory mode (default `0o700`).
 * @param {number} [options.fileMode] - file mode (default `0o600`).
 * @param {Function} [options.beforeRename]
 * @returns {Promise<string>}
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
