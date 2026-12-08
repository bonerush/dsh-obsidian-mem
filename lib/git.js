// @ts-check

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import { lstatOrNull } from './fs-atomic.js'
import { PointerError, POINTER_FILENAME, readPointer } from './pointer.js'

const GIT_ENV_STRIPPED = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
]

/** @param {string} cwd @returns {Promise<string|null>} */
export async function findGitRoot(cwd) {
  let current = resolve(cwd)
  for (;;) {
    if ((await lstatOrNull(join(current, '.git'))) !== null) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** @param {string} repoRoot @returns {Promise<string>} */
async function gitCommonDir(repoRoot) {
  return (await runGit(repoRoot, ['rev-parse', '--git-common-dir'])).trim()
}

/** @param {string} repoRoot @returns {Promise<string[]>} */
async function listWorktrees(repoRoot) {
  return parseWorktreeList(await runGit(repoRoot, ['worktree', 'list', '--porcelain']))
}

/**
 * @param {string} repoRoot
 * @returns {Promise<{ok: true, siblings: object[], unreadable: object[]}|{ok: false, reason: string, message: string, detail?: string}>}
 */
export async function scanSiblingPointers(repoRoot) {
  let commonDir
  let listed
  try {
    commonDir = await gitCommonDir(repoRoot)
    listed = await listWorktrees(repoRoot)
  } catch (error) {
    return {
      ok: false,
      reason: 'git-unavailable',
      message: error.code ?? error.message,
      detail: error.stderr?.trim() || undefined,
    }
  }
  if (!commonDir) {
    return {
      ok: false,
      reason: 'git-unavailable',
      message: 'git reported no common directory for this repository',
    }
  }
  const candidates = new Set(listed)
  candidates.add(dirname(isAbsolute(commonDir) ? commonDir : resolve(repoRoot, commonDir)))
  const siblings = []
  const unreadable = []
  for (const candidate of candidates) {
    let real
    try {
      real = await fs.realpath(candidate)
    } catch (error) {
      unreadable.push({ path: candidate, reason: error.code ?? 'unreadable' })
      continue
    }
    if (real === repoRoot) continue
    let stat
    try {
      stat = await fs.lstat(real)
    } catch (error) {
      unreadable.push({ path: real, reason: error.code ?? 'unreadable' })
      continue
    }
    if (!stat.isDirectory()) {
      unreadable.push({ path: real, reason: 'not-a-directory' })
      continue
    }
    let found
    try {
      found = await readPointer(real)
    } catch (error) {
      if (error instanceof PointerError) {
        unreadable.push({ path: join(real, POINTER_FILENAME), reason: error.code })
        continue
      }
      throw error
    }
    if (found !== null) siblings.push({ path: real, pointer: found.pointer })
  }
  return { ok: true, siblings, unreadable }
}

/** @param {string} output @returns {string[]} */
function parseWorktreeList(output) {
  const paths = []
  for (const line of String(output).split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue
    const value = unquoteGitPath(line.slice('worktree '.length).trim())
    if (value) paths.push(value)
  }
  return paths
}

const GIT_UNESCAPE = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' }

/** @param {string} value @returns {string} */
function unquoteGitPath(value) {
  if (!value.startsWith('"') || !value.endsWith('"') || value.length < 2) return value
  return value.slice(1, -1).replace(/\\(.)/g, (whole, char) => GIT_UNESCAPE[char] ?? whole)
}

/** @param {string} cwd @param {string[]} args @returns {Promise<string>} */
export function runGit(cwd, args) {
  const env = { ...process.env }
  for (const key of GIT_ENV_STRIPPED) delete env[key]
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      { cwd, env, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) rejectPromise(error)
        else resolvePromise(stdout)
      },
    )
  })
}
