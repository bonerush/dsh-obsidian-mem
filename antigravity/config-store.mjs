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

export const ANTIGRAVITY_CONFIG_FILE = 'antigravity-config.json'
export const DEFAULT_PACKAGE_NAME = 'dsh-obsidian-mem'
const MAX_CONFIG_BYTES = 256 * 1024
const PROFILE_PRIORITY = ['desktop', 'web', 'cli', 'default']
const PATCH_CONTAINER_KEYS = ['insert', 'update', 'merge', 'patch', 'set', 'plugins', 'override']
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
const cloneJson = (v) => JSON.parse(JSON.stringify(v))

export function resolveDshHome(dshHome, home = homedir()) {
  if (nonBlank(dshHome)) return dshHome
  if (nonBlank(process.env.DSH_HOME)) return process.env.DSH_HOME
  return join(home, '.dsh')
}

export function antigravityConfigPath(dataRoot = resolveDataRoot()) {
  return join(dataRoot, ANTIGRAVITY_CONFIG_FILE)
}

function deepMergeConfig(base, override) {
  if (!isPlainObject(override)) return cloneJson(base)
  const merged = isPlainObject(base) ? cloneJson(base) : {}
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (isPlainObject(value))
      merged[key] = deepMergeConfig(isPlainObject(merged[key]) ? merged[key] : {}, value)
    else merged[key] = Array.isArray(value) ? cloneJson(value) : value
  }
  return merged
}

function matchesPluginRow(node, packageName) {
  if (!isPlainObject(node)) return false
  return (
    node.id === 'obsidian-mem' ||
    node.name === packageName ||
    node.name === DEFAULT_PACKAGE_NAME ||
    node.name === '@deepseek-ai/dsh-obsidian-mem' ||
    (typeof node.name === 'string' && node.name.endsWith(':obsidian-mem'))
  )
}

function applyPatchDoc(doc, packageName, state) {
  if (doc == null) return
  if (Array.isArray(doc)) {
    for (const item of doc) applyPatchDoc(item, packageName, state)
    return
  }
  if (!isPlainObject(doc)) return
  if (matchesPluginRow(doc, packageName)) {
    state.found = true
    if (Object.hasOwn(doc, 'disabled')) state.disabled = doc.disabled === true
    if (Object.hasOwn(doc, 'config'))
      state.config = isPlainObject(doc.config) ? cloneJson(doc.config) : doc.config
  }
  for (const key of PATCH_CONTAINER_KEYS) {
    if (Object.hasOwn(doc, key)) applyPatchDoc(doc[key], packageName, state)
  }
}

function parsePatchFileSync(path, packageName) {
  let stats
  try {
    stats = statSync(path)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null
    throw error
  }
  if (!stats.isFile()) throw new Error(`${path} is not a regular file`)
  if (stats.size > MAX_CONFIG_BYTES)
    throw new RangeError(`${path} exceeds ${MAX_CONFIG_BYTES} byte limit`)
  const parsed = YAML.parse(readFileSync(path, 'utf8') ?? '', { logLevel: 'error' })
  const state = { found: false, disabled: false, config: undefined, hasConfig: false }
  applyPatchDoc(parsed, packageName, state)
  state.hasConfig = state.config !== undefined
  return { ...state, stat: stats }
}

function candidateProfilesSync(dshHome, explicitProfile) {
  if (nonBlank(explicitProfile)) return [explicitProfile.trim()]
  if (nonBlank(process.env.DSH_PROFILE))
    return [/** @type {string} */ (process.env.DSH_PROFILE).trim()]
  try {
    const names = readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
    const prioritized = PROFILE_PRIORITY.filter((p) => names.includes(p))
    for (const name of names.sort()) if (!prioritized.includes(name)) prioritized.push(name)
    return prioritized
  } catch {
    return []
  }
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
  const applyRow = (row) => {
    if (!row.found) return
    found = true
    disabled = row.disabled
    if (row.hasConfig) config = row.config
  }
  for (const candidate of candidateProfilesSync(dshHome, profile)) {
    const profilePatchPath = join(dshHome, 'profiles', candidate, 'cordis.patch.yml')
    try {
      const row = parsePatchFileSync(profilePatchPath, packageName)
      if (row === null) continue
      if (row.found || profile !== undefined || process.env.DSH_PROFILE !== undefined) {
        activeProfile = candidate
        sources.push(profilePatchPath)
        applyRow(row)
        break
      }
    } catch (error) {
      errors.push({
        path: profilePatchPath,
        message: /** @type {any} */ (error)?.message ?? String(error),
      })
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
      applyRow(row)
    }
  } catch (error) {
    errors.push({
      path: homePatchPath,
      message: /** @type {any} */ (error)?.message ?? String(error),
    })
  }
  return { found, disabled, config, profile: activeProfile, sources, errors }
}

/**
 * @param {object} [options]
 * @returns {Promise<{found: boolean, disabled: boolean, config: any, profile: string|null, sources: string[], errors: Array<{path: string, message: string}>}>}
 */
export async function readDshPatchConfig(options = {}) {
  return readDshPatchConfigSync(options)
}

function readAntigravityOverrideSync(path) {
  const fail = (error, exists = true, stat = null) => ({
    exists,
    valid: false,
    raw: null,
    error,
    stat,
  })
  let lstat
  try {
    lstat = lstatSync(path)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { exists: false, valid: true, raw: null, error: null, stat: null }
    }
    return fail(/** @type {any} */ (error)?.message ?? String(error))
  }
  if (lstat.isSymbolicLink())
    return fail(`${ANTIGRAVITY_CONFIG_FILE} must not be a symlink`, true, lstat)
  if (!lstat.isFile()) return fail(`${ANTIGRAVITY_CONFIG_FILE} must be a regular file`, true, lstat)
  if (lstat.size > MAX_CONFIG_BYTES)
    return fail(`${ANTIGRAVITY_CONFIG_FILE} exceeds ${MAX_CONFIG_BYTES} byte limit`, true, lstat)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return fail(
      `invalid JSON in ${ANTIGRAVITY_CONFIG_FILE}: ${/** @type {any} */ (error)?.message ?? String(error)}`,
      true,
      lstat,
    )
  }
  if (!isPlainObject(parsed))
    return fail(`${ANTIGRAVITY_CONFIG_FILE} root must be a JSON object`, true, lstat)
  const configBody = Object.hasOwn(parsed, 'config') ? parsed.config : parsed
  if (!isPlainObject(configBody))
    return fail(`${ANTIGRAVITY_CONFIG_FILE} config block must be a JSON object`, true, lstat)
  return { exists: true, valid: true, raw: configBody, error: null, stat: lstat }
}

function fingerprintFor(sources, antigravityPath, raw, valid, error) {
  return createHash('sha256')
    .update(JSON.stringify({ sources, antigravityPath, raw, valid, error: error ?? null }))
    .digest('hex')
    .slice(0, 16)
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
  const sources = override.exists ? [...dsh.sources, overridePath] : [...dsh.sources]
  const result = (config, raw, valid, error, fpRaw) => ({
    config,
    raw,
    valid,
    error,
    dsh,
    hasOverride: override.exists,
    antigravityPath: overridePath,
    sources,
    fingerprint: fingerprintFor(sources, overridePath, fpRaw, valid, error),
  })
  if (dsh.errors.length > 0) {
    return result(
      null,
      {},
      false,
      dsh.errors.map((i) => `${i.path}: ${i.message}`).join('; '),
      null,
    )
  }
  if (dsh.found && dsh.config != null && !isPlainObject(dsh.config)) {
    return result(null, dsh.config, false, 'DSH obsidian-mem config must be a mapping object', null)
  }
  if (!override.valid) return result(null, {}, false, override.error, null)
  const baseRaw = isPlainObject(dsh.config) ? dsh.config : {}
  const mergedRaw = override.exists ? deepMergeConfig(baseRaw, override.raw) : cloneJson(baseRaw)
  try {
    const validated = validateConfig(mergedRaw)
    return result(validated, mergedRaw, true, null, validated)
  } catch (error) {
    return result(
      null,
      mergedRaw,
      false,
      /** @type {any} */ (error)?.message ?? String(error),
      mergedRaw,
    )
  }
}

export async function loadEffectiveConfig(options = {}) {
  return loadEffectiveConfigSync(options)
}

/** Re-read both profile and local settings at every worker handoff. */
export function captureGuard(options, fingerprint) {
  return async () => {
    try {
      const live = await loadEffectiveConfig(options)
      return (
        live.valid &&
        live.config?.enabled !== false &&
        live.config?.autoCapture !== false &&
        live.fingerprint === fingerprint
      )
    } catch {
      return false
    }
  }
}

export function resolveRuntimeEnv(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = options.bindHint ?? process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())
  return { home, dshHome, dataRoot, vaultPath, bindHint }
}

export async function loadAntigravityConfig(options = {}) {
  const { dshHome, dataRoot, vaultPath, bindHint } = resolveRuntimeEnv(options)
  const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
  const baseRaw = isPlainObject(loaded?.raw) ? loaded.raw : {}
  const merged = {
    ...baseRaw,
    ...(vaultPath === undefined ? {} : { vaultPath }),
    ...(bindHint === undefined ? {} : { bindHint }),
  }
  if (!loaded.valid && vaultPath === undefined && bindHint === undefined) {
    throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
  }
  return {
    config: validateConfig(merged),
    fingerprint: `${loaded.fingerprint}|${vaultPath ?? ''}|${bindHint ?? ''}`,
  }
}

/** @param {{ dataRoot?: string, config: unknown }} input @returns {Promise<{path: string, config: object}>} */
export async function saveAntigravityConfig({ dataRoot = resolveDataRoot(), config }) {
  const validated = validateConfig(config)
  const targetPath = antigravityConfigPath(dataRoot)
  const existing = await lstatOrNull(targetPath)
  if (existing !== null) {
    if (existing.isSymbolicLink())
      throw new Error(`${ANTIGRAVITY_CONFIG_FILE} must not be a symlink`)
    if (!existing.isFile()) throw new Error(`${ANTIGRAVITY_CONFIG_FILE} must be a regular file`)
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
 * @param {{ dshHome?: string, dataRoot?: string, profile?: string, packageName?: string, onSaved?: Function }} [options]
 * @returns {object}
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
  /** @type {any} */
  let cachedEntry = null
  /** @type {any} */
  let cachedConfig = null
  function snapshot() {
    const loaded = loadEffectiveConfigSync({
      dshHome: resolvedHome,
      dataRoot: resolvedData,
      profile,
      packageName,
    })
    const liveRaw = loaded.valid
      ? loaded.raw
      : isPlainObject(loaded.raw) && Object.keys(loaded.raw).length > 0
        ? loaded.raw
        : { __antigravityInvalidConfig: loaded.error ?? 'invalid configuration' }
    cachedConfig = loaded.config
    cachedEntry = {
      id: 'obsidian-mem',
      options: { id: 'obsidian-mem', name: packageName, config: liveRaw },
    }
    return cachedEntry
  }
  return {
    entries: () => [snapshot()],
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
      const saved = await saveAntigravityConfig({ dataRoot: resolvedData, config: candidate })
      snapshot()
      if (typeof onSaved === 'function') await onSaved(saved.config, previous)
      return saved
    },
  }
}
