// @ts-check
// Shared cross-process graph activity stores (SQLite for Codex, locked JSONL for Antigravity).
import { promises as fs, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { withPrivateLock } from '../lib/delivery-state.js'
import { fsyncDirectory, lstatOrNull, renameWithRetry } from '../lib/fs-atomic.js'
import { sha256Hex } from '../lib/routing.js'

export const ACTIVITY_TTL_MS = 30 * 60_000
export const WORKSPACE_ACTIVITY_LIMIT = 80
export const JSONL_ACTIVITY_LIMIT = 120
export const JSONL_ACTIVITY_MAX_BYTES = 128 * 1024

/** Filter non-empty string note paths up to a positive limit. */
export function normalizeActivityPaths(paths, limit = WORKSPACE_ACTIVITY_LIMIT) {
  if (!Array.isArray(paths)) return []
  /** @type {string[]} */
  const out = []
  for (const item of paths) {
    if (typeof item === 'string' && item !== '') {
      out.push(item)
      if (out.length >= limit) break
    }
  }
  return out
}

/**
 * Synchronous cross-process workspace graph activity store backed by SQLite (fail-open).
 *
 * @param {{ queueHome: string, cwd: string, ttlMs?: number, maxEntries?: number }} options
 * @returns {{ record: (paths: string[], kind: string) => void, since: (after: number) => { cursor: number, events: Array<{cursor: number, path: string, kind: string, at: number}> } }}
 */
export function createWorkspaceActivity({
  queueHome,
  cwd,
  ttlMs = ACTIVITY_TTL_MS,
  maxEntries = WORKSPACE_ACTIVITY_LIMIT,
}) {
  const workspace = sha256Hex(resolve(cwd))
  const path = join(queueHome, 'activity.sqlite')

  function use(action) {
    mkdirSync(queueHome, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(path)
    try {
      db.exec(
        'PRAGMA busy_timeout=500;' +
          'CREATE TABLE IF NOT EXISTS activity(cursor INTEGER PRIMARY KEY AUTOINCREMENT,workspace TEXT NOT NULL,path TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL);' +
          'CREATE INDEX IF NOT EXISTS workspace_cursor ON activity(workspace,cursor);',
      )
      return action(db)
    } finally {
      db.close()
    }
  }

  return {
    record(paths, kind) {
      const notes = normalizeActivityPaths(paths, maxEntries)
      if (notes.length === 0 || typeof kind !== 'string' || kind === '') return
      try {
        use((db) => {
          const at = Date.now()
          const add = db.prepare('INSERT INTO activity(workspace,path,kind,at) VALUES (?,?,?,?)')
          db.exec('BEGIN IMMEDIATE')
          for (const note of notes) add.run(workspace, note, kind, at)
          db.prepare(
            `DELETE FROM activity WHERE at < ? OR (workspace = ? AND cursor < (SELECT cursor FROM activity WHERE workspace = ? ORDER BY cursor DESC LIMIT 1 OFFSET ${Math.max(0, maxEntries - 1)}))`,
          ).run(at - ttlMs, workspace, workspace)
          db.exec('COMMIT')
        })
      } catch {
        // Advisory cue only.
      }
    },
    since(after) {
      try {
        return use((db) => {
          const events =
            /** @type {Array<{cursor: number, path: string, kind: string, at: number}>} */ (
              db
                .prepare(
                  'SELECT cursor,path,kind,at FROM activity WHERE workspace = ? AND cursor > ? AND at >= ? ORDER BY cursor ASC',
                )
                .all(workspace, after, Date.now() - ttlMs)
            )
          return { cursor: events.at(-1)?.cursor ?? after, events }
        })
      } catch {
        return { cursor: after, events: [] }
      }
    },
  }
}

async function readJsonlLines({ path, root, maxBytes }) {
  const lstat = await lstatOrNull(path)
  if (lstat === null) return { events: [], missing: true, symlink: false }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > maxBytes) {
    return { events: [], missing: false, symlink: lstat.isSymbolicLink() }
  }
  const rel = relative(resolve(root), resolve(path))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel))
    return { events: [], missing: false, symlink: true }
  /** @type {Array<{cursor: number, path: string, kind: string, at: number}>} */
  const events = []
  for (const line of (await fs.readFile(path, 'utf8')).split('\n')) {
    if (!line.trim()) continue
    try {
      const p = JSON.parse(line)
      if (
        p &&
        typeof p === 'object' &&
        Number.isSafeInteger(p.cursor) &&
        typeof p.path === 'string' &&
        typeof p.kind === 'string'
      ) {
        events.push({
          cursor: p.cursor,
          path: p.path,
          kind: p.kind,
          at: Number.isFinite(p.at) ? p.at : 0,
        })
      }
    } catch {
      // Skip corrupt lines.
    }
  }
  return { events, missing: false, symlink: false }
}

async function writeJsonlAtomic(path, lines) {
  const dir = dirname(path)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${Date.now()}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`)
  let handle = null
  try {
    handle = await fs.open(tmp, 'wx', 0o600)
    await handle.writeFile(lines.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await renameWithRetry(tmp, path)
  } catch (error) {
    await handle?.close().catch(() => {})
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  await fsyncDirectory(dir)
}

/**
 * Append bounded graph activity events atomically under a private lock to a JSONL log.
 *
 * @param {{ root: string, path: string, paths: string[], kind: string, at?: number, maxBytes?: number, maxEntries?: number }} options
 * @returns {Promise<number>}
 */
export async function appendJsonlActivity({
  root,
  path,
  paths,
  kind,
  at = Date.now(),
  maxBytes = JSONL_ACTIVITY_MAX_BYTES,
  maxEntries = JSONL_ACTIVITY_LIMIT,
}) {
  const notes = normalizeActivityPaths(paths, maxEntries)
  if (notes.length === 0 || typeof kind !== 'string' || kind === '') return 0
  return withPrivateLock({ path, root }, async () => {
    const existing = await readJsonlLines({ path, root, maxBytes })
    if (existing.symlink) return 0
    const events = [...existing.events]
    let cursor = events.length > 0 ? events[events.length - 1].cursor : 0
    for (const notePath of notes) events.push({ cursor: ++cursor, path: notePath, kind, at })
    await writeJsonlAtomic(path, events.slice(-maxEntries))
    return cursor
  })
}

/**
 * Read bounded graph activity events newer than `after` from a JSONL log.
 *
 * @param {{ root: string, path: string, after?: number, maxBytes?: number }} options
 * @returns {Promise<{cursor: number, events: Array<{cursor: number, path: string, kind: string, at: number}>}>}
 */
export async function readJsonlActivitySince({
  root,
  path,
  after = 0,
  maxBytes = JSONL_ACTIVITY_MAX_BYTES,
}) {
  const { events } = await readJsonlLines({ path, root, maxBytes })
  const latestCursor = events.length > 0 ? events[events.length - 1].cursor : 0
  const floor = Number.isSafeInteger(after) ? after : 0
  return { cursor: latestCursor, events: events.filter((event) => event.cursor > floor) }
}
