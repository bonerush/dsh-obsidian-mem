import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Keep only the recent note paths needed for graph highlights. MCP and hooks may
// run in separate processes, so their cues cannot live in the panel's own heap.
export function workspaceActivity({ queueHome, cwd }) {
  const workspace = createHash('sha256').update(resolve(cwd)).digest('hex')
  const path = join(queueHome, 'activity.sqlite')
  function use(action) {
    mkdirSync(queueHome, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(path)
    try {
      db.exec(`
        PRAGMA busy_timeout = 500;
        CREATE TABLE IF NOT EXISTS activity (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace TEXT NOT NULL, path TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS workspace_cursor ON activity (workspace, cursor);
      `)
      return action(db)
    } finally {
      db.close()
    }
  }
  return {
    record(paths, kind) {
      try {
        use((db) => {
          const at = Date.now()
          const add = db.prepare(
            'INSERT INTO activity(workspace, path, kind, at) VALUES (?, ?, ?, ?)',
          )
          db.exec('BEGIN IMMEDIATE')
          for (const note of paths.slice(0, 80)) add.run(workspace, note, kind, at)
          db.prepare(
            `
            DELETE FROM activity WHERE at < ? OR (workspace = ? AND cursor < (
              SELECT cursor FROM activity WHERE workspace = ? ORDER BY cursor DESC LIMIT 1 OFFSET 79
            ))
          `,
          ).run(at - 30 * 60_000, workspace, workspace)
          db.exec('COMMIT')
        })
      } catch {
        // Graph activity is advisory and does not change the result of a memory call.
      }
    },
    since(after) {
      try {
        return use((db) => {
          const events = db
            .prepare(
              `
            SELECT cursor, path, kind, at FROM activity
            WHERE workspace = ? AND cursor > ? AND at >= ? ORDER BY cursor ASC
          `,
            )
            .all(workspace, after, Date.now() - 30 * 60_000)
          return { cursor: events.at(-1)?.cursor ?? after, events }
        })
      } catch {
        return { cursor: after, events: [] }
      }
    },
  }
}
