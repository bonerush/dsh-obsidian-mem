// @ts-check

import { promises as fs, renameSync } from 'node:fs'

/** True where permission bits are real and enforced (POSIX), false on Windows. */
export const HAS_POSIX_MODES = process.platform !== 'win32'
/** How many times a transient Windows rename failure is retried. */
export const RENAME_RETRY_ATTEMPTS = 12
export const RENAME_RETRY_DELAY_MS = 10
// is impossible". Windows reports `EPERM` for an open destination and `AACES` /
const TRANSIENT_RENAME_CODES = Object.freeze(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])

/**
 * @param {string} from
 * @param {string} to
 * @param {{attempts?: number, delayMs?: number, platform?: string}} [options]
 * @returns {Promise<number>}
 */
export async function renameWithRetry(from, to, options = {}) {
  const attempts = options.attempts ?? RENAME_RETRY_ATTEMPTS
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    await fs.rename(from, to)
    return 1
  }
  let last
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to)
      return attempt
    } catch (error) {
      last = error
      if (!TRANSIENT_RENAME_CODES.includes(error.code)) throw error
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt))
        continue
      }
      break
    }
  }
  if (last?.code === 'EPERM' && (await replaceByUnlink(from, to))) return attempts + 1
  throw last
}

/**
 * Replace a destination Windows will not let us rename over, by unlinking it first.
 * @param {string} from
 * @param {string} to
 * @returns {Promise<boolean>}
 */
async function replaceByUnlink(from, to) {
  try {
    await fs.rm(to, { force: true })
    await fs.rename(from, to)
    return true
  } catch {
    return false
  }
}

/**
 * Whether an `ENOENT` from a path read may really mean "a parent is a file".
 * @param {string} path - the path whose read answered `ENOENT`.
 * @returns {Promise<boolean>}
 */
export async function parentIsNotDirectory(path) {
  let parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')))
  if (parent === '') return false
  for (;;) {
    let stat
    try {
      stat = await fs.lstat(parent)
    } catch (error) {
      if (error.code !== 'ENOENT') return true
      const next = parent.slice(0, Math.max(parent.lastIndexOf('/'), parent.lastIndexOf('\\')))
      if (next === parent || next === '') return false
      parent = next
      continue
    }
    return !stat.isDirectory()
  }
}

/** @param {string} path @returns {Promise<import('node:fs').Stats|null>} */
export async function lstatOrNull(path) {
  try {
    return await fs.lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** @param {string} path */
export async function readTextOrNull(path) {
  try {
    return await fs.readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/** @param {object} stats @returns {boolean} */
export function isPrivateMode(stats) {
  if (!HAS_POSIX_MODES) return true
  return (stats.mode & 0o077) === 0
}

/**
 * @param {string} from
 * @param {string} to
 * @param {{attempts?: number, delayMs?: number, platform?: string}} [options]
 * @returns {number}
 */
export function renameSyncWithRetry(from, to, options = {}) {
  const attempts = options.attempts ?? RENAME_RETRY_ATTEMPTS
  const delayMs = options.delayMs ?? RENAME_RETRY_DELAY_MS
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    renameSync(from, to)
    return 1
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      renameSync(from, to)
      return attempt
    } catch (error) {
      if (!TRANSIENT_RENAME_CODES.includes(error.code) || attempt === attempts) throw error
      sleepSync(delayMs * attempt)
    }
  }
  throw new Error(`renameSyncWithRetry exhausted ${attempts} attempts for ${from}`)
}

/** @param {number} milliseconds @returns {void} */
function sleepSync(milliseconds) {
  if (milliseconds <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/** `fsync` a directory so a rename inside it survives a crash. @param {string} directory @returns {Promise<void>} */
export async function fsyncDirectory(directory) {
  let handle
  try {
    handle = await fs.open(directory, 'r')
  } catch (error) {
    if (['EISDIR', 'EACCES', 'EPERM', 'EINVAL', 'ENOTSUP', 'ENOENT'].includes(error.code)) return
    throw error
  }
  try {
    await handle.sync()
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EPERM', 'EACCES'].includes(error.code)) throw error
  } finally {
    await handle.close()
  }
}
