// @ts-check
import { createWorkspaceActivity } from '../adapters/activity-store.mjs'

/**
 * Open a synchronous per-workspace graph activity store backed by SQLite.
 *
 * @param {{ queueHome: string, cwd: string }} options - queue home and workspace path.
 * @returns {{ record: (paths: string[], kind: string) => void, since: (after: number) => { cursor: number, events: Array<object> } }} activity store.
 */
export function workspaceActivity({ queueHome, cwd }) {
  return createWorkspaceActivity({ queueHome, cwd })
}
