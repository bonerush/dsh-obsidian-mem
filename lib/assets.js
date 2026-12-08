import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

import { fsyncDirectory, lstatOrNull, renameWithRetry } from './fs-atomic.js'
import { PathSafetyError, splitRelativeVaultPath } from './paths.js'

/** Packaged skill directory name under `$DSH_HOME/skills/`. */
export const SKILL_NAME = 'obsidian-mem'
/** Agent Skills entrypoint filename required for discovery. */
export const SKILL_DOCUMENT = 'SKILL.md'
/** Manifest recording sha256 hashes of plugin-synced skill assets. */
export const MANIFEST_FILENAME = '.obsidian-mem-manifest.json'
/** Schema version of {@link MANIFEST_FILENAME}. */
export const MANIFEST_VERSION = 1

const MAX_ASSET_BYTES = 8 * 1024 * 1024

/** Error raised when a bundled skill asset is missing, invalid, or conflicts cleanly. */
export class AssetSyncError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AssetSyncError'
    this.code = 'asset-sync'
  }
}

const failAsset = (msg) => {
  throw new AssetSyncError(msg)
}

/** Resolve `<DSH_HOME>/skills/obsidian-mem`. */
export function resolveSkillTargetDir({
  dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh'),
} = {}) {
  if (typeof dshHome !== 'string' || !dshHome.trim() || !isAbsolute(dshHome)) {
    throw new RangeError('dshHome must be an absolute, non-blank path')
  }
  return join(resolve(dshHome), 'skills', SKILL_NAME)
}

/** Absolute path to the packaged `<package>/skills/obsidian-mem/` directory. */
export const bundledSkillSourceDir = () =>
  fileURLToPath(new URL('../skills/obsidian-mem/', import.meta.url))

/** Hash-checked idempotent sync of bundled skill assets into `targetDir`. */
export async function syncSkill({ sourceDir, targetDir } = {}) {
  const assets = await readSourceAssets(sourceDir)
  const target = await inspectTargetDir(targetDir)
  await preflightTargetEntries(target, assets)

  const { manifest, warning } = await readManifest(target)
  const warnings = warning === null ? [] : [warning]
  const recorded = { ...manifest.assets }
  const files = []
  const conflicts = []
  let changed = false

  for (const asset of assets) {
    const absolute = join(target, ...asset.path.split('/'))
    const current = await lstatOrNull(absolute)
    const currentHash = current === null ? null : sha256(await fs.readFile(absolute))
    if (currentHash === asset.hash) {
      files.push({ path: asset.path, status: 'unchanged' })
      continue
    }
    const previous = manifest.assets[asset.path]
    if (currentHash !== null && currentHash !== previous) {
      conflicts.push({
        path: asset.path,
        reason:
          previous === undefined
            ? 'the target file has no record of being written by this plugin, so it was left untouched'
            : 'the target file was changed outside the plugin since its last recorded write, so it was left untouched',
      })
      files.push({ path: asset.path, status: 'conflict' })
      continue
    }
    await writeFileAtomic(absolute, asset.bytes)
    recorded[asset.path] = asset.hash
    changed = true
    files.push({ path: asset.path, status: currentHash === null ? 'created' : 'updated' })
  }

  if (changed) {
    const sorted = Object.fromEntries(
      Object.entries(recorded).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )
    await writeFileAtomic(
      join(target, MANIFEST_FILENAME),
      Buffer.from(
        `${JSON.stringify({ plugin: 'dsh-obsidian-mem', skill: SKILL_NAME, version: MANIFEST_VERSION, assets: sorted }, null, 2)}\n`,
      ),
    )
  }
  return { changed, files, conflicts, warnings }
}

/** Sync the packaged skill and report results/failures non-fatally through `ctx.logger`. */
export async function syncBundledSkill({ ctx, sourceDir, targetDir } = {}) {
  const warn = (msg) => {
    try {
      ctx?.logger?.warn?.(msg)
    } catch {
      /* logging is best-effort */
    }
  }
  try {
    const source = sourceDir ?? bundledSkillSourceDir()
    const target = targetDir ?? resolveSkillTargetDir()
    const result = await syncSkill({ sourceDir: source, targetDir: target })
    for (const msg of result.warnings) warn(`obsidian-mem: skill sync: ${msg}`)
    for (const c of result.conflicts)
      warn(`obsidian-mem: skill sync conflict: ${c.path} — ${c.reason}`)
    if (result.changed) {
      try {
        ctx?.logger?.info?.(`obsidian-mem: skill synced into ${target}`)
      } catch {
        /* logging is best-effort */
      }
    }
    return { ok: true, ...result }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    warn(`obsidian-mem: skill sync failed: ${message}`)
    return { ok: false, changed: false, files: [], conflicts: [], warnings: [], error: message }
  }
}

async function readSourceAssets(sourceDir) {
  if (typeof sourceDir !== 'string' || !sourceDir.trim() || !isAbsolute(sourceDir)) {
    throw new RangeError('sourceDir must be an absolute, non-blank path')
  }
  const root = resolve(sourceDir)
  const stat = await lstatOrNull(root)
  if (!stat) failAsset(`the packaged skill directory does not exist: ${root}`)
  if (!stat.isDirectory()) failAsset(`the packaged skill source is not a directory: ${root}`)

  const assets = []
  await collectAssets(root, '', assets)
  const doc = assets.find((a) => a.path === SKILL_DOCUMENT)
  if (!doc) failAsset(`${SKILL_DOCUMENT} is missing from the packaged skill: ${root}`)
  validateSkillDocument(doc.bytes, doc.path)
  return assets.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function collectAssets(root, prefix, into) {
  const dir = join(root, ...prefix.split('/').filter(Boolean))
  for (const entry of await fs.readdir(dir)) {
    const absolute = join(dir, entry)
    const relative = prefix ? `${prefix}/${entry}` : entry
    const stat = await fs.lstat(absolute)
    if (stat.isSymbolicLink()) {
      failAsset(`the packaged skill contains a symlink, which is never shipped: ${relative}`)
    }
    if (stat.isDirectory()) {
      await collectAssets(root, relative, into)
      continue
    }
    if (!stat.isFile()) failAsset(`the packaged skill contains a non-regular file: ${relative}`)
    if (stat.size > MAX_ASSET_BYTES) {
      failAsset(`the packaged asset is larger than ${MAX_ASSET_BYTES} bytes: ${relative}`)
    }
    const bytes = await fs.readFile(absolute)
    into.push({ path: relative, bytes, hash: sha256(bytes) })
  }
}

function validateSkillDocument(bytes, label) {
  const text = bytes.toString('utf8')
  if (!/^---\r?\n/.test(text)) failAsset(`${label} must begin with YAML frontmatter (---)`)
  const bodyStart = text.indexOf('\n') + 1
  const closing = text.indexOf('\n---', bodyStart)
  if (closing === -1) failAsset(`${label} frontmatter is not closed with ---`)
  let data
  try {
    data = parseYaml(text.slice(bodyStart, closing).replace(/\r$/, ''))
  } catch (error) {
    failAsset(
      `${label} frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    failAsset(`${label} frontmatter must be a mapping`)
  }
  if (data.name !== SKILL_NAME) {
    failAsset(
      `${label} frontmatter name must be "${SKILL_NAME}", found ${JSON.stringify(data.name)}`,
    )
  }
  if (typeof data.description !== 'string' || !data.description.trim()) {
    failAsset(`${label} frontmatter needs a non-blank description`)
  }
}

async function inspectTargetDir(targetDir) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || !isAbsolute(targetDir)) {
    throw new RangeError('targetDir must be an absolute, non-blank path')
  }
  const target = resolve(targetDir)
  const stat = await lstatOrNull(target)
  if (stat?.isSymbolicLink())
    throw new PathSafetyError(`symlink is not allowed as a skill target: ${target}`)
  if (stat && !stat.isDirectory())
    throw new PathSafetyError(`the skill target is not a directory: ${target}`)
  return target
}

async function preflightTargetEntries(target, assets) {
  for (const relative of [...assets.map((a) => a.path), MANIFEST_FILENAME]) {
    const segments = splitRelativeVaultPath(relative)
    let current = target
    for (const seg of segments.slice(0, -1)) {
      current = join(current, seg)
      const stat = await lstatOrNull(current)
      if (!stat) break
      if (stat.isSymbolicLink())
        throw new PathSafetyError(`symlink is not allowed in the skill target: ${relative}`)
      if (!stat.isDirectory()) failAsset(`${relative} cannot be written: ${seg} is not a directory`)
    }
    const stat = await lstatOrNull(join(target, ...segments))
    if (stat?.isSymbolicLink())
      throw new PathSafetyError(`symlink is not allowed in the skill target: ${relative}`)
    if (stat && !stat.isFile())
      failAsset(`${relative} exists in the skill target as a non-file entry`)
  }
}

async function readManifest(target) {
  let raw
  try {
    raw = await fs.readFile(join(target, MANIFEST_FILENAME), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { manifest: { assets: {} }, warning: null }
    throw error
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not a mapping')
    if (!parsed.assets || typeof parsed.assets !== 'object' || Array.isArray(parsed.assets)) {
      throw new Error('assets is not a mapping')
    }
    const assets = {}
    for (const [k, v] of Object.entries(parsed.assets)) {
      if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw new Error(`bad hash for ${k}`)
      assets[splitRelativeVaultPath(k).join('/')] = v
    }
    if (parsed.skill !== undefined && parsed.skill !== SKILL_NAME)
      throw new Error('written by another skill')
    return { manifest: { assets }, warning: null }
  } catch (error) {
    return {
      manifest: { assets: {} },
      warning: `the skill manifest was ignored (${error instanceof Error ? error.message : String(error)}), so no target file can be proven to be plugin-owned`,
    }
  }
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function writeFileAtomic(path, bytes) {
  const dir = dirname(path)
  await fs.mkdir(dir, { recursive: true })
  const temp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`)
  const handle = await fs.open(temp, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  try {
    await renameWithRetry(temp, path)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
  await fsyncDirectory(dir)
}
