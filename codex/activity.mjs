// @ts-check
import { createWorkspaceActivity } from '../adapters/activity-store.mjs'

/**
 * @param {{ queueHome: string, cwd: string }} options
 * @returns {{ record: (paths: string[], kind: string) => void, since: (after: number) => { cursor: number, events: Array<object> } }}
 */
export function workspaceActivity({ queueHome, cwd }) {
  return createWorkspaceActivity({ queueHome, cwd })
}
