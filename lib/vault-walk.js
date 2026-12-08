// @ts-check
// Shared bounded, deterministic vault tree walker and Markdown listing helpers.
//
// Sits at L0 (node:fs/promises + node:path only) so index-db (L2), frontmatter (L1),
// lint (L5), memory (L5), curation-scan (L6), and brief (L7) share one BFS traversal
// that refuses symlinks and enforces depth/count bounds while keeping each caller's
// own safety exclusions (`_meta/`, `.obsidian/`, `.history/`, `pending/`).
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

/** Default lexicographic entry comparator matching code-unit order. */
function defaultSortEntries(left, right) {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * Walk a vault directory tree breadth-first in deterministic entry order.
 *
 * Depth is measured in vault-relative path segments (top-level children are depth 1).
 * Symlinks are never followed, and callers control exclusions, count bounds,
 * read-error handling, and cooperative yield/deadline hooks.
 *
 * @param {string} root - absolute root directory to walk.
 * @param {object} [options] - walk configuration and visitor callbacks.
 * @param {string} [options.startDir] - relative subdirectory below `root` to start at (default `''`).
 * @param {number} [options.maxDepth] - deepest directory segment depth to descend below (default `Infinity`).
 * @param {boolean} [options.skipDotEntries] - skip names starting with `.` (default `true`).
 * @param {boolean} [options.skipSymlinks] - skip symbolic links (default `true`).
 * @param {(relative: string, name: string, entry: import('node:fs').Dirent) => boolean} [options.shouldExclude] - return true to skip an entry.
 * @param {(left: import('node:fs').Dirent, right: import('node:fs').Dirent) => number} [options.sortEntries] - directory entry comparator.
 * @param {Function} [options.readdir] - `fs.readdir`-compatible function (test/IO seam).
 * @param {() => boolean|Promise<boolean>} [options.shouldStop] - checked before each `readdir`; returning true stops early.
 * @param {(relative: string, error: unknown) => 'continue'|'throw'|void|Promise<'continue'|'throw'|void>} [options.onReadError] - handle `readdir` failures (`ENOENT` continues by default).
 * @param {(info: {entry: import('node:fs').Dirent, name: string, relative: string, absolute: string, depth: number}) => Promise<'stop'|void>|'stop'|void} [options.onEntry] - per-entry hook run before type dispatch.
 * @param {(info: {entry: import('node:fs').Dirent, name: string, relative: string, absolute: string, depth: number}) => Promise<'stop'|'skip'|void>|'stop'|'skip'|void} [options.onDirectory] - directory visitor; returning `'skip'` skips descending.
 * @param {(info: {entry: import('node:fs').Dirent, name: string, relative: string, absolute: string, depth: number}) => Promise<'stop'|void>|'stop'|void} [options.onFile] - regular-file visitor.
 * @param {(info: {entry: import('node:fs').Dirent, name: string, relative: string, absolute: string}) => void} [options.onSymlink] - invoked when a symlink is skipped.
 * @param {(info: {entry: import('node:fs').Dirent, name: string, relative: string, absolute: string}) => void} [options.onNonFile] - invoked for entries that are neither file, directory, nor symlink.
 * @param {(info: {relative: string, depth: number}) => void} [options.onDepthLimit] - invoked when a directory reaches `maxDepth`.
 * @returns {Promise<{ stopped: boolean }>} whether `shouldStop` halted traversal early.
 */
export async function walkVaultTree(root, options = {}) {
  const {
    startDir = '',
    maxDepth = Infinity,
    skipDotEntries = true,
    skipSymlinks = true,
    shouldExclude,
    sortEntries = defaultSortEntries,
    readdir = fs.readdir,
    shouldStop,
    onReadError,
    onEntry,
    onDirectory,
    onFile,
    onSymlink,
    onNonFile,
    onDepthLimit,
  } = options

  const queue = [startDir]
  while (queue.length > 0) {
    if (shouldStop !== undefined && (await shouldStop())) {
      return { stopped: true }
    }
    const directory = /** @type {string} */ (queue.shift())
    const absoluteDir = directory === '' ? root : join(root, ...directory.split('/'))
    let entries
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true })
    } catch (error) {
      if (onReadError !== undefined) {
        const verdict = await onReadError(directory, error)
        if (verdict === 'continue' || verdict === undefined) continue
        throw error
      }
      if (/** @type {any} */ (error)?.code === 'ENOENT') continue
      throw error
    }
    const sorted = [...entries].sort(sortEntries)
    for (const entry of sorted) {
      const name = String(entry.name)
      const relative = directory === '' ? name : `${directory}/${name}`
      const absolute = join(absoluteDir, name)
      const depth = relative.split('/').length
      if (onEntry !== undefined) {
        if ((await onEntry({ entry, name, relative, absolute, depth })) === 'stop') {
          return { stopped: false }
        }
      }
      if (skipSymlinks && typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        onSymlink?.({ entry, name, relative, absolute })
        continue
      }
      if (skipDotEntries && name.startsWith('.')) continue
      if (shouldExclude !== undefined && shouldExclude(relative, name, entry)) continue
      if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
        const action =
          onDirectory !== undefined
            ? await onDirectory({ entry, name, relative, absolute, depth })
            : undefined
        if (action === 'stop') return { stopped: false }
        if (action === 'skip') continue
        if (depth >= maxDepth) {
          onDepthLimit?.({ relative, depth })
          continue
        }
        queue.push(relative)
        continue
      }
      if (typeof entry.isFile === 'function' && !entry.isFile()) {
        onNonFile?.({ entry, name, relative, absolute })
        continue
      }
      if (onFile !== undefined) {
        if ((await onFile({ entry, name, relative, absolute, depth })) === 'stop') {
          return { stopped: false }
        }
      }
    }
  }
  return { stopped: false }
}

/**
 * List sorted `.md` filenames in one directory (skipping symlinks and dotfiles).
 *
 * @param {string} absoluteDir - resolved absolute directory path.
 * @param {{ readdir?: Function }} [options] - optional `readdir` seam.
 * @returns {Promise<string[]>} sorted Markdown filenames, or `[]` when missing.
 */
export async function listDirectoryMarkdown(absoluteDir, { readdir = fs.readdir } = {}) {
  let entries
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true })
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return []
    throw error
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        !entry.isSymbolicLink() &&
        !entry.name.startsWith('.') &&
        entry.name.toLowerCase().endsWith('.md'),
    )
    .map((entry) => entry.name)
    .sort()
}
