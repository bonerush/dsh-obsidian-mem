// @ts-check
import { promises as fs, lstatSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** Raised when a path would leave the vault or walk through a symlink. */
export class PathSafetyError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'PathSafetyError'
    this.code = 'unsafe-path'
  }
}

const isNonBlank = (value) => typeof value === 'string' && value.trim() !== ''

/** Require stable physical evidence for background capture. */
export function directoryId(info) {
  if (!info.isDirectory() || !info.ino || info.birthtimeNs <= 0n) return null
  return [info.dev, info.ino, info.birthtimeNs].join('/')
}

/** Pin the physical directory before an event callback first yields to the host. */
export function captureDirectory(cwd, followLinks = false) {
  try {
    if (typeof cwd === 'string' && isAbsolute(cwd))
      return directoryId((followLinks ? statSync : lstatSync)(cwd, { bigint: true }))
  } catch {
    // An unverified event cannot become a new grant during recovery.
  }
  return null
}

/**
 * A Windows short name can expand during realpath. Require evidence for
 * each changed component, never just a matching leaf below a junction.
 * @param {string} path
 * @param {string} actual - already resolved, with any absent suffix intact
 */
export function matchesDirectoryPath(path, actual) {
  let input = resolve(path)
  if (process.platform === 'darwin') input = input.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1')
  if (input === actual) return true
  if (process.platform !== 'win32') return false
  while (input !== actual) {
    const parent = dirname(input)
    const other = dirname(actual)
    if (parent === input || other === actual)
      return parent === input && other === actual && input.toLowerCase() === actual.toLowerCase()
    if (basename(input) !== basename(actual)) {
      const id = captureDirectory(input)
      if (!id || id !== captureDirectory(actual)) return false
    }
    input = parent
    actual = other
  }
  return true
}

/** Keep a Windows home with two native spellings bound to one local owner. */
export async function contextOwnerHome(home) {
  const path = resolve(home)
  if (process.platform !== 'win32') return path
  const { root } = await resolveVaultRoot(path)
  if (!matchesDirectoryPath(path, root)) throw new PathSafetyError('unverified home directory')
  return root
}

/** @param {string} candidate @param {string} parent @returns {boolean} */
export function isInside(candidate, parent) {
  if (typeof candidate !== 'string' || typeof parent !== 'string') return false
  if (!isAbsolute(candidate) || !isAbsolute(parent)) return false
  const root = parent.endsWith(sep) ? parent.slice(0, -sep.length) : parent
  return candidate === root || candidate.startsWith(root + sep)
}

/** @param {string} [dshHome] @returns {string} */
export function resolveDataRoot(dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  if (!isNonBlank(dshHome) || !isAbsolute(dshHome)) {
    throw new RangeError('dshHome must be an absolute, non-blank path')
  }
  return resolve(dshHome, 'data', 'obsidian-mem')
}

/** @param {string} candidate @param {string} [home] @returns {*} */
export function expandHomePath(candidate, home = homedir()) {
  if (typeof candidate !== 'string') return candidate
  if (candidate === '~') return home
  if (candidate.startsWith('~/') || candidate.startsWith(`~${sep}`)) {
    return join(home, candidate.slice(2))
  }
  return candidate
}

/** @param {string} vaultRoot @param {{ home?: string }} [options] @returns {Promise<{ root: string, exists: boolean }>} */
export async function resolveVaultRoot(vaultRoot, { home = homedir() } = {}) {
  if (!isNonBlank(vaultRoot)) throw new RangeError('vaultRoot must be a non-blank path')
  const expanded = expandHomePath(vaultRoot, home)
  if (typeof expanded !== 'string' || !isAbsolute(expanded)) {
    throw new RangeError('vaultRoot must be absolute or start with ~/')
  }
  const absent = []
  let current = resolve(expanded)
  while ((await lstatOrNull(current)) === null) {
    const parent = dirname(current)
    if (parent === current) break
    absent.unshift(basename(current))
    current = parent
  }
  const base = await fs.realpath(current)
  return { root: absent.length === 0 ? base : join(base, ...absent), exists: absent.length === 0 }
}

/** @param {string} relativePath @returns {string[]} */
export function splitRelativeVaultPath(relativePath) {
  if (!isNonBlank(relativePath)) {
    throw new PathSafetyError('relative path must be a non-blank string')
  }
  if (relativePath.includes('\0')) {
    throw new PathSafetyError('relative path must not contain NUL bytes')
  }
  if (isAbsolute(relativePath)) {
    throw new PathSafetyError(`absolute path is not allowed: ${relativePath}`)
  }
  const segments = []
  for (const segment of relativePath.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..')
      throw new PathSafetyError(`path traversal is not allowed: ${relativePath}`)
    segments.push(segment)
  }
  if (segments.length === 0) {
    throw new PathSafetyError(`relative path must name an entry inside the vault: ${relativePath}`)
  }
  return segments
}

/**
 * Resolve a vault-relative path inside the jail, refusing symlinks at every depth.
 * @param {string} vaultRoot
 * @param {string} relativePath
 * @param {{ mustExist?: boolean, home?: string }} [options]
 * @returns {Promise<string>}
 */
export async function resolveVaultFile(
  vaultRoot,
  relativePath,
  { mustExist = false, home = homedir() } = {},
) {
  const segments = splitRelativeVaultPath(relativePath)
  const { root } = await resolveVaultRoot(vaultRoot, { home })
  for (let i = 0; i < segments.length; i += 1) {
    const current = join(root, ...segments.slice(0, i + 1))
    let stat
    try {
      stat = await fs.lstat(current)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (mustExist) throw new Error(`vault path does not exist: ${relativePath}`, { cause: error })
      break
    }
    if (stat.isSymbolicLink()) {
      throw new PathSafetyError(`symlink is not allowed in a vault path: ${relativePath}`)
    }
  }
  const resolved = join(root, ...segments)
  if (!isInside(resolved, root)) {
    throw new PathSafetyError(`path escapes the vault root: ${relativePath}`)
  }
  return resolved
}

/** @param {string} realVaultRoot @param {{ home?: string }} [options] @returns {Promise<boolean>} */
export async function isCloudManagedVaultRoot(realVaultRoot, { home = homedir() } = {}) {
  if (typeof realVaultRoot !== 'string' || !isAbsolute(realVaultRoot) || !isNonBlank(home)) {
    return false
  }
  const stat = await lstatOrNull(realVaultRoot)
  const candidate = stat === null ? realVaultRoot : await fs.realpath(realVaultRoot)
  try {
    const homeRoot = (await resolveVaultRoot(home, { home })).root
    return [
      ['Library', 'Mobile Documents'],
      ['Library', 'CloudStorage'],
    ].some((parts) => isInside(candidate, join(homeRoot, ...parts)))
  } catch {
    return false
  }
}

/**
 * `lstat` that returns `null` on `ENOENT` and rethrows all other errors (leaf copy; cannot impo...
 * @param {string} path
 * @returns {Promise<import('node:fs').Stats|null>}
 */
async function lstatOrNull(path) {
  try {
    return await fs.lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
