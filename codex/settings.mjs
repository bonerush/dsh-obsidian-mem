// @ts-check
import { readFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDataRoot } from '../lib/paths.js'
import { readPrivateJson, writePrivateJsonAtomic } from '../lib/private-state.js'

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

// Adapter preferences stay out of DSH's shared configuration schema.
const defaults = Object.freeze({
  enabled: true,
  sessionStart: true,
  userPromptSubmit: true,
  postToolUse: true,
  stop: true,
})
const switchPath = (root) => join(root, 'codex', 'hooks.json')
const valid = (s) =>
  s &&
  typeof s === 'object' &&
  Object.keys(s).length === Object.keys(defaults).length &&
  Object.keys(defaults).every((k) => typeof s[k] === 'boolean')

/** Read only this plugin's switches. Missing preferences preserve existing behavior. */
export async function hookSettings(root = resolveDataRoot()) {
  const flags = await readPrivateJson(switchPath(root), { root, maxBytes: 512 })
  if (flags === null && !lstatSync(switchPath(root), { throwIfNoEntry: false })) return defaults
  // An older profile could decline all automatic lookups through the
  // prompt switch. Carry that choice forward when the tool switch is absent.
  if (flags && !Object.hasOwn(flags, 'postToolUse') && typeof flags.userPromptSubmit === 'boolean')
    flags.postToolUse = flags.userPromptSubmit
  if (!valid(flags)) throw new Error('Invalid hook settings')
  return flags
}

/** Treat unreadable preferences as disabled, especially for passive capture. */
export async function hookEnabled(name) {
  try {
    const flags = await hookSettings()
    return flags.enabled && flags[name] === true
  } catch {
    return false
  }
}

/** Save the main and event switches after the panel has authenticated the request. */
export async function saveHooks(root, flags) {
  if (
    flags &&
    !Object.hasOwn(flags, 'postToolUse') &&
    typeof flags.userPromptSubmit === 'boolean'
  ) {
    const current = await hookSettings(root)
    flags = { ...flags, postToolUse: current.postToolUse && flags.userPromptSubmit }
  }
  if (!valid(flags)) throw new RangeError('Expected five boolean switches')
  await writePrivateJsonAtomic(switchPath(root), flags, { root, maxBytes: 512 })
  return flags
}
