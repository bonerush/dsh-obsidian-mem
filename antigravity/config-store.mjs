// @ts-check
import { createHash } from 'node:crypto'
import { promises as fs, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import YAML from 'yaml'

import { validateConfig } from '../lib/config.js'
import { lstatOrNull } from '../lib/fs-atomic.js'
import { resolveDataRoot } from '../lib/paths.js'
import { writeJsonAtomic } from '../lib/receipts.js'

/** File under `dataRoot` storing Antigravity-specific config overrides (`0600`). */
export const ANTIGRAVITY_CONFIG_FILE = 'antigravity-config.json'
/** Default Cordis / package name for obsidian-mem rows. */
export const DEFAULT_PACKAGE_NAME = 'dsh-obsidian-mem'

const MAX_CONFIG_BYTES = 256 * 1024
const PROFILE_PRIORITY = ['desktop', 'web', 'cli', 'default']
const PATCH_CONTAINER_KEYS = ['insert', 'update', 'merge', 'patch', 'set', 'plugins', 'override']

/**
 * Resolve `$DSH_HOME` without touching user files.
 *
 * @param {string} [dshHome] - explicit DSH home override.
 * @param {string} [home] - home directory seam for tests.
 * @returns {string} resolved DSH home directory.
 */
export function resolveDshHome(dshHome, home = homedir()) {
  if (typeof dshHome === 'string' && dshHome.trim() !== '') return dshHome
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '') {
    return process.env.DSH_HOME
  }
  return join(home, '.dsh')
}

/**
 * Location of `<dataRoot>/antigravity-config.json`.
 *
 * @param {string} [dataRoot] - plugin private data root.
 * @returns {string} file path.
 */
export function antigravityConfigPath(dataRoot = resolveDataRoot()) {
  return join(dataRoot, ANTIGRAVITY_CONFIG_FILE)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

function deepMergeConfig(base, override) {
  if (!isPlainObject(override)) return cloneJson(base)
  const merged = isPlainObject(base) ? cloneJson(base) : {}
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = deepMergeConfig(merged[key], value)
    } else if (isPlainObject(value)) {
      merged[key] = deepMergeConfig({}, value)
    } else if (Array.isArray(value)) {
      merged[key] = cloneJson(value)
    } else {
      merged[key] = value
    }
  }
  return merged
}

function matchesPluginRow(node, packageName) {
  if (!isPlainObject(node)) return false
  if (node.id === 'obsidian-mem') return true
  if (node.name === packageName || node.name === DEFAULT_PACKAGE_NAME) return true
  if (node.name === '@deepseek-ai/dsh-obsidian-mem') return true
  return typeof node.name === 'string' && node.name.endsWith(':obsidian-mem')
}

function applyPatchDoc(doc, packageName, state) {
  if (doc === null || doc === undefined) return
  if (Array.isArray(doc)) {
    for (const item of doc) applyPatchDoc(item, packageName, state)
    return
  }
  if (!isPlainObject(doc)) return
  if (matchesPluginRow(doc, packageName)) {
    state.found = true
    if (Object.hasOwn(doc, 'disabled')) {
      state.disabled = doc.disabled === true
    }
    if (Object.hasOwn(doc, 'config')) {
      state.config = isPlainObject(doc.config) ? cloneJson(doc.config) : doc.config
    }
  }
  for (const key of PATCH_CONTAINER_KEYS) {
    if (Object.hasOwn(doc, key)) {
      applyPatchDoc(doc[key], packageName, state)
    }
  }
}

function readBoundedTextSync(path) {
  let stats
  try {
    stats = statSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, text: null, stat: null }
    throw error
  }
  if (!stats.isFile()) {
    throw new Error(`${path} is not a regular file`)
  }
  if (stats.size > MAX_CONFIG_BYTES) {
    throw new RangeError(`${path} exceeds ${MAX_CONFIG_BYTES} byte limit`)
  }
  return { exists: true, text: readFileSync(path, 'utf8'), stat: stats }
}

function parsePatchFileSync(path, packageName) {
  const file = readBoundedTextSync(path)
  if (!file.exists) return null
  const parsed = YAML.parse(file.text ?? '', { logLevel: 'error' })
  const state = { found: false, disabled: false, config: undefined, hasConfig: false }
  applyPatchDoc(parsed, packageName, state)
  state.hasConfig = state.config !== undefined
  return { ...state, stat: file.stat }
}

function candidateProfilesSync(dshHome, explicitProfile) {
  if (typeof explicitProfile === 'string' && explicitProfile.trim() !== '') {
    return [explicitProfile.trim()]
  }
  const envProfile = process.env.DSH_PROFILE
  if (typeof envProfile === 'string' && envProfile.trim() !== '') {
    return [envProfile.trim()]
  }
  const profilesRoot = join(dshHome, 'profiles')
  let entries
  try {
    entries = readdirSync(profilesRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  const prioritized = []
  for (const preferred of PROFILE_PRIORITY) {
    if (names.includes(preferred)) prioritized.push(preferred)
  }
  for (const name of names.sort()) {
    if (!prioritized.includes(name)) prioritized.push(name)
  }
  return prioritized
}

function readDshPatchConfigSync({
  dshHome = resolveDshHome(),
  profile = undefined,
  packageName = DEFAULT_PACKAGE_NAME,
} = {}) {
  const sources = []
  const errors = []
  let activeProfile = null
  let disabled = false
  let config = null
  let found = false

  for (const candidate of candidateProfilesSync(dshHome, profile)) {
    const profilePatchPath = join(dshHome, 'profiles', candidate, 'cordis.patch.yml')
    try {
      const row = parsePatchFileSync(profilePatchPath, packageName)
      if (row === null) continue
      if (row.found || profile !== undefined || process.env.DSH_PROFILE !== undefined) {
        activeProfile = candidate
        sources.push(profilePatchPath)
        if (row.found) {
          found = true
          disabled = row.disabled
          if (row.hasConfig) config = row.config
        }
        break
      }
    } catch (error) {
      errors.push({ path: profilePatchPath, message: error?.message ?? String(error) })
      if (profile !== undefined || process.env.DSH_PROFILE !== undefined) {
        activeProfile = candidate
        break
      }
    }
  }

  const homePatchPath = join(dshHome, 'cordis.patch.yml')
  try {
    const row = parsePatchFileSync(homePatchPath, packageName)
    if (row !== null) {
      sources.push(homePatchPath)
      if (row.found) {
        found = true
        disabled = row.disabled
        if (row.hasConfig) config = row.config
      }
    }
  } catch (error) {
    errors.push({ path: homePatchPath, message: error?.message ?? String(error) })
  }

  return { found, disabled, config, profile: activeProfile, sources, errors }
}

/**
 * Read DSH profile and home `cordis.patch.yml` layers read-only.
 *
 * Never modifies `$DSH_HOME`. Supports list and `insert`/`update`/`patch`
 * patch layouts used by Cordis.
 *
 * @param {object} [options] - DSH home and optional profile / package name.
 * @returns {Promise<{found: boolean, disabled: boolean, config: any, profile: string|null, sources: string[], errors: Array<{path: string, message: string}>}>} parsed DSH layer state.
 */
export async function readDshPatchConfig(options = {}) {
  return readDshPatchConfigSync(options)
}

function readAntigravityOverrideSync(path) {
  let lstat
  try {
    lstat = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, valid: true, raw: null, error: null, stat: null }
    }
    return {
      exists: true,
      valid: false,
      raw: null,
      error: error?.message ?? String(error),
      stat: null,
    }
  }
  if (lstat.isSymbolicLink()) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `${ANTIGRAVITY_CONFIG_FILE} must not be a symlink`,
      stat: lstat,
    }
  }
  if (!lstat.isFile()) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `${ANTIGRAVITY_CONFIG_FILE} must be a regular file`,
      stat: lstat,
    }
  }
  if (lstat.size > MAX_CONFIG_BYTES) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `${ANTIGRAVITY_CONFIG_FILE} exceeds ${MAX_CONFIG_BYTES} byte limit`,
      stat: lstat,
    }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `invalid JSON in ${ANTIGRAVITY_CONFIG_FILE}: ${error?.message ?? String(error)}`,
      stat: lstat,
    }
  }
  if (!isPlainObject(parsed)) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `${ANTIGRAVITY_CONFIG_FILE} root must be a JSON object`,
      stat: lstat,
    }
  }
  const configBody = Object.hasOwn(parsed, 'config') ? parsed.config : parsed
  if (!isPlainObject(configBody)) {
    return {
      exists: true,
      valid: false,
      raw: null,
      error: `${ANTIGRAVITY_CONFIG_FILE} config block must be a JSON object`,
      stat: lstat,
    }
  }
  return { exists: true, valid: true, raw: configBody, error: null, stat: lstat }
}

function fingerprintFor(sources, antigravityPath, raw, valid, error) {
  const hash = createHash('sha256')
  hash.update(JSON.stringify({ sources, antigravityPath, raw, valid, error: error ?? null }))
  return hash.digest('hex').slice(0, 16)
}

function loadEffectiveConfigSync({
  dshHome = resolveDshHome(),
  dataRoot = resolveDataRoot(dshHome),
  profile = undefined,
  packageName = DEFAULT_PACKAGE_NAME,
} = {}) {
  const resolvedHome = resolveDshHome(dshHome)
  const resolvedData = dataRoot ?? resolveDataRoot(resolvedHome)
  const dsh = readDshPatchConfigSync({ dshHome: resolvedHome, profile, packageName })
  const overridePath = antigravityConfigPath(resolvedData)
  const override = readAntigravityOverrideSync(overridePath)

  const sources = [...dsh.sources]
  if (override.exists) sources.push(overridePath)

  if (dsh.errors.length > 0) {
    const message = dsh.errors.map((item) => `${item.path}: ${item.message}`).join('; ')
    return {
      config: null,
      raw: {},
      valid: false,
      error: message,
      dsh,
      hasOverride: override.exists,
      antigravityPath: overridePath,
      sources,
      fingerprint: fingerprintFor(sources, overridePath, null, false, message),
    }
  }
  if (dsh.found && dsh.config !== undefined && dsh.config !== null && !isPlainObject(dsh.config)) {
    const message = 'DSH obsidian-mem config must be a mapping object'
    return {
      config: null,
      raw: dsh.config,
      valid: false,
      error: message,
      dsh,
      hasOverride: override.exists,
      antigravityPath: overridePath,
      sources,
      fingerprint: fingerprintFor(sources, overridePath, null, false, message),
    }
  }
  if (!override.valid) {
    return {
      config: null,
      raw: {},
      valid: false,
      error: override.error,
      dsh,
      hasOverride: override.exists,
      antigravityPath: overridePath,
      sources,
      fingerprint: fingerprintFor(sources, overridePath, null, false, override.error),
    }
  }

  const baseRaw = isPlainObject(dsh.config) ? dsh.config : {}
  const mergedRaw = override.exists ? deepMergeConfig(baseRaw, override.raw) : cloneJson(baseRaw)
  try {
    const validated = validateConfig(mergedRaw)
    return {
      config: validated,
      raw: mergedRaw,
      valid: true,
      error: null,
      dsh,
      hasOverride: override.exists,
      antigravityPath: overridePath,
      sources,
      fingerprint: fingerprintFor(sources, overridePath, validated, true, null),
    }
  } catch (error) {
    const message = error?.message ?? String(error)
    return {
      config: null,
      raw: mergedRaw,
      valid: false,
      error: message,
      dsh,
      hasOverride: override.exists,
      antigravityPath: overridePath,
      sources,
      fingerprint: fingerprintFor(sources, overridePath, mergedRaw, false, message),
    }
  }
}

/**
 * Load effective obsidian-mem config for Antigravity, inheriting DSH layers
 * read-only and applying `<dataRoot>/antigravity-config.json` on top.
 *
 * @param {object} [options] - `dshHome`, `dataRoot`, `profile`, `packageName`.
 * @returns {Promise<object>} loaded effective config, validity, and provenance.
 */
export async function loadEffectiveConfig(options = {}) {
  return loadEffectiveConfigSync(options)
}

/**
 * Persist validated config into `<dataRoot>/antigravity-config.json` atomically (`0600`).
 * Never writes into `$DSH_HOME/cordis.patch.yml`.
 *
 * @param {object} input - destination and config payload.
 * @param {string} [input.dataRoot] - private data root (defaults to `resolveDataRoot()`).
 * @param {unknown} input.config - raw or validated configuration object.
 * @returns {Promise<{path: string, config: object}>} persisted file path and validated config.
 */
export async function saveAntigravityConfig({ dataRoot = resolveDataRoot(), config }) {
  const validated = validateConfig(config)
  const targetPath = antigravityConfigPath(dataRoot)
  const existing = await lstatOrNull(targetPath)
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`${ANTIGRAVITY_CONFIG_FILE} must not be a symlink`)
    }
    if (!existing.isFile()) {
      throw new Error(`${ANTIGRAVITY_CONFIG_FILE} must be a regular file`)
    }
  }
  await fs.mkdir(dataRoot, { recursive: true })
  await writeJsonAtomic(targetPath, {
    version: 1,
    updatedAt: new Date().toISOString(),
    config: validated,
  })
  return { path: targetPath, config: validated }
}

/**
 * Build a settings editor adapter compatible with `lib/settings-route.js`.
 *
 * Reads live inherited+override state synchronously on `entries()`/`configuration()`
 * and persists writes exclusively to `<dataRoot>/antigravity-config.json`.
 *
 * @param {object} [options] - `dshHome`, `dataRoot`, `profile`, `packageName`, `onSaved`.
 * @returns {object} `configEditor`-compatible object (`entries`, `configuration`, `edit`).
 */
export function createSettingsEditor({
  dshHome,
  dataRoot,
  profile,
  packageName = DEFAULT_PACKAGE_NAME,
  onSaved,
} = {}) {
  const resolvedHome = resolveDshHome(dshHome)
  const resolvedData = dataRoot ?? resolveDataRoot(resolvedHome)

  let cachedEntry = null
  let cachedConfig = null

  function snapshot() {
    const loaded = loadEffectiveConfigSync({
      dshHome: resolvedHome,
      dataRoot: resolvedData,
      profile,
      packageName,
    })
    // When stored config is invalid, keep a sentinel invalid field so `rowDecision`
    // in lib/settings-route.js enters `reason: 'config-invalid'` cleanly.
    const liveRaw = loaded.valid
      ? loaded.raw
      : isPlainObject(loaded.raw) && Object.keys(loaded.raw).length > 0
        ? loaded.raw
        : { __antigravityInvalidConfig: loaded.error ?? 'invalid configuration' }
    cachedConfig = loaded.config
    cachedEntry = {
      id: 'obsidian-mem',
      options: {
        id: 'obsidian-mem',
        name: packageName,
        config: liveRaw,
      },
    }
    return cachedEntry
  }

  return {
    entries() {
      return [snapshot()]
    },
    configuration() {
      const entry = cachedEntry ?? snapshot()
      return [
        {
          entry,
          inherited: {},
          override: isPlainObject(entry.options.config) ? entry.options.config : {},
        },
      ]
    },
    async edit(entry, updater) {
      const previous = cachedConfig
      const currentRaw = isPlainObject(entry?.options?.config) ? entry.options.config : {}
      const candidate = typeof updater === 'function' ? updater(currentRaw) : updater
      const saved = await saveAntigravityConfig({
        dataRoot: resolvedData,
        config: candidate,
      })
      snapshot()
      if (typeof onSaved === 'function') {
        await onSaved(saved.config, previous)
      }
      return saved
    },
  }
}
