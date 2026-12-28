// @ts-check
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Return the same local settings path for capture, the panel and MCP. @param {string} dataRoot */
export const settingsPath = (dataRoot) => join(dataRoot, 'codex', 'settings.json')

/** Read the current settings without loading the memory service. @param {string} dataRoot */
export function readSettings(dataRoot) {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataRoot), 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError('Codex memory settings must be a JSON object')
    }
    return raw
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}
