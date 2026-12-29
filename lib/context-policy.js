// @ts-check
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { lstatOrNull } from './fs-atomic.js'
import { expandHomePath, isInside, resolveDataRoot, resolveVaultRoot } from './paths.js'
import { isUuidV4 } from './pointer.js'
import {
  canonicalJson,
  ensurePrivateDirChain,
  readPrivateJson,
  writePrivateJsonAtomic,
} from './private-state.js'
import { sha256Hex } from './registry.js'

/** @typedef {{dataRoot?: string, vaultRoot: string, home?: string}} Location */
/** @typedef {Location & {action: string, confirmHistory?: boolean, projectId?: string}} Update */
/** @typedef {{enabled: boolean, history: boolean, capture: boolean, excludedProjects: readonly string[], generation: number, captureGeneration: number}} Policy */

const MAX_BYTES = 256 * 1024
const actions = new Set([
  'enable',
  'disable',
  'enable-history',
  'disable-history',
  'enable-capture',
  'disable-capture',
  'exclude',
  'include',
  'recover',
])

/** @returns {never} */
function fail(code, cause = undefined) {
  throw Object.assign(new Error(code, { cause }), { code })
}

// Do not turn a storage fault into the "unconfigured" snapshot. Callers use
// that snapshot to keep legacy binding and writes available on old installs.
function policyError(error) {
  if (error?.code?.startsWith('policy-')) throw error
  fail('policy-unavailable', error)
}

function snapshot({ enabled, history, capture, excludedProjects, generation, captureGeneration }) {
  return Object.freeze({
    enabled,
    history,
    capture,
    excludedProjects: Object.freeze(excludedProjects),
    generation,
    captureGeneration,
  })
}

const defaults = snapshot({
  enabled: false,
  history: false,
  capture: false,
  excludedProjects: [],
  generation: 0,
  captureGeneration: 0,
})

async function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('policy-arguments')
  const absolute = resolve(path)
  const { root, exists } = await resolveVaultRoot(absolute)
  // macOS exposes its system temporary directories via these two aliases.
  const expected =
    process.platform === 'darwin'
      ? absolute.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1')
      : absolute
  if (root !== expected) fail('policy-unsafe-path')
  return { root, exists }
}

function objectId(stat) {
  if (typeof stat.dev !== 'bigint' || !stat.ino || !(stat.birthtimeNs > 0n)) fail('policy-identity')
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/')
}

async function locate({ vaultRoot, dataRoot = resolveDataRoot(), home = homedir() }) {
  if (!isAbsolute(home)) fail('policy-arguments')
  const [vault, { root }] = await Promise.all([
    directory(expandHomePath(vaultRoot, home)),
    directory(dataRoot),
  ])
  const policies = join(root, 'policies')
  if (isInside(policies, vault.root) || isInside(vault.root, policies)) fail('policy-unsafe-path')
  const stat = vault.exists ? await lstat(vault.root, { bigint: true }) : null
  if (stat && !stat.isDirectory()) fail('policy-vault-required')
  const vaultHash = sha256Hex(vault.root)
  const path = join(policies, vaultHash, 'sharing.json')
  // A path alone survives directory replacement. A copied JSON file must
  // also match the user's local settings store and the vault object.
  const vaultId = stat ? sha256Hex(objectId(stat)) : null
  const owner = sha256Hex(canonicalJson([process.getuid?.(), resolve(home), root]))
  return { root, path, vaultHash, vaultId, owner }
}

async function checkPermissions({ root, path }) {
  for (const part of [root, join(root, 'policies'), dirname(path), path]) {
    const stat = await lstatOrNull(part)
    if (!stat) return false
    const invalid = part === path ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()
    if (invalid) fail('policy-unsafe-path')
    // Existing plugin roots may be 0755. Policy directories and files are private.
    if (
      process.getuid &&
      (stat.uid !== process.getuid() || stat.mode & (part === root ? 0o022 : 0o077))
    ) {
      fail('policy-permissions')
    }
  }
  return true
}

async function load(location, exists = undefined) {
  if (!(exists ?? (await checkPermissions(location)))) return defaults
  const { path, root, vaultId, vaultHash, owner } = location
  const saved = await readPrivateJson(path, { root, maxBytes: MAX_BYTES })
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) fail('policy-invalid')
  if (saved.schema !== 1 && saved.schema !== 2) fail('policy-version')
  if (
    !vaultId ||
    saved.vaultId !== vaultId ||
    saved.vaultHash !== vaultHash ||
    saved.owner !== owner
  )
    fail('policy-identity')
  const { checksum, ...record } = saved
  const { enabled, history, capture, excludedProjects, generation } = record
  // Read first-preview grants in place. Never treat an earlier generation
  // as current across a revocation and subsequent opt-in.
  const captureGeneration = record.schema === 1 ? generation : record.captureGeneration
  if (
    Object.keys(record).length !== (record.schema === 1 ? 9 : 10) ||
    !Number.isSafeInteger(captureGeneration) ||
    captureGeneration < 1 ||
    captureGeneration > generation ||
    ![enabled, history, capture].every((v) => typeof v === 'boolean') ||
    (!enabled && (history || capture)) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !Array.isArray(excludedProjects) ||
    !excludedProjects.every((id, i) => isUuidV4(id) && (!i || excludedProjects[i - 1] < id)) ||
    checksum !== sha256Hex(canonicalJson(record))
  )
    fail('policy-invalid')
  return snapshot({ ...record, captureGeneration })
}

// A writer can finish both publication and unlock while the reader awaits
// its bytes. Check the file object as well as the lock on both sides.
async function observe(location) {
  const present = await checkPermissions(location)
  const file = present ? await lstat(location.path, { bigint: true }) : null
  if (await lstatOrNull(location.path + '.lock')) fail('policy-locked')
  if (!file) return null
  if (!file.isFile() || file.nlink !== 1n) fail('policy-unsafe-path')
  return objectId(file) + '/' + file.ctimeNs
}

/**
 * Read one immutable policy without creating state or consulting a project.
 * @param {Location} options
 * @returns {Promise<Readonly<Policy>>}
 */
export async function readMemoryPolicy(options) {
  try {
    const { dataRoot = resolveDataRoot(), home = homedir(), vaultRoot } = options
    if (!isAbsolute(dataRoot) || !isAbsolute(home) || !isAbsolute(expandHomePath(vaultRoot, home)))
      fail('policy-arguments')
    // Do not impose a new permission or filesystem requirement on 3.6
    // installations that have never created a policy store. An inaccessible
    // directory, an existing lock or a linked store is not an absent store.
    const verified = await directory(dataRoot)
    if (!(await lstatOrNull(join(verified.root, 'policies')))) return defaults
    const location = await locate(options)
    const before = await observe(location)
    const policy = await load(location, before !== null)
    const fresh = await locate(options)
    if (
      fresh.vaultId !== location.vaultId ||
      fresh.path !== location.path ||
      fresh.owner !== location.owner
    )
      fail('policy-identity')
    if ((await observe(fresh)) !== before) fail('policy-locked')
    return policy
  } catch (error) {
    policyError(error)
  }
}

/** @param {Update} input */
function validate({ dataRoot, vaultRoot, home, action, ...extra }) {
  if (!actions.has(action)) fail('policy-arguments')
  const keys = Object.keys(extra)
  if (action === 'enable-history') {
    if (keys.length !== 1 || keys[0] !== 'confirmHistory' || extra.confirmHistory !== true)
      fail('policy-confirm-history')
  } else if (action === 'exclude' || action === 'include') {
    if (keys.length !== 1 || keys[0] !== 'projectId' || !isUuidV4(extra.projectId))
      fail('policy-arguments')
  } else if (keys.length) fail('policy-arguments')
  return { dataRoot, vaultRoot, home, action, projectId: extra.projectId }
}

function change(current, { action, projectId }) {
  if (!current.enabled && (action === 'enable-history' || action === 'enable-capture'))
    fail('policy-enable-first')
  const next = { ...current }
  if (action === 'enable') next.enabled = true
  else if (action === 'disable') next.enabled = next.history = next.capture = false
  else if (action === 'recover') next.history = next.capture = false
  else if (action === 'enable-history' || action === 'disable-history')
    next.history = action === 'enable-history'
  else if (action === 'enable-capture' || action === 'disable-capture')
    next.capture = action === 'enable-capture'
  else {
    const ids = new Set(current.excludedProjects)
    if (action === 'exclude') ids.add(projectId)
    else ids.delete(projectId)
    next.excludedProjects = [...ids].sort()
  }
  if (action !== 'recover' && canonicalJson(current) === canonicalJson(next)) return current
  if (!Number.isSafeInteger(++next.generation)) fail('policy-version')
  // Switching suggestions cannot change the source-only capture projection.
  // All other policy changes invalidate queued grants conservatively.
  if (action !== 'enable-history' && action !== 'disable-history')
    next.captureGeneration = next.generation
  return snapshot(next)
}

// Publish the entire nonempty directory at once. Two contenders cannot
// replace each other's nonempty directory, and a crash leaves an owner.
async function acquire(lock, token) {
  const temporary = lock + '.' + token
  await mkdir(temporary, { mode: 0o700 })
  try {
    await writeFile(join(temporary, token), '', { flag: 'wx', mode: 0o600 })
    const deadline = Date.now() + 3000
    for (;;) {
      const held = await lstatOrNull(lock)
      if (held && !held.isFile() && !held.isDirectory()) fail('policy-unsafe-path')
      if (!held) {
        try {
          await rename(temporary, lock)
          return
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'ENOTDIR'].includes(error.code))
            throw error
        }
      }
      if (Date.now() >= deadline) fail('policy-lock-timeout')
      await delay(10)
    }
  } catch (error) {
    await unlink(join(temporary, token)).catch(() => {})
    await rmdir(temporary).catch(() => {})
    throw error
  }
}

function ownerExited(pid) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

// Renaming the unique old marker is the takeover. A second recovery that
// observed the same dead owner cannot claim this or a later writer's lock.
async function recover(lock, token) {
  const held = await lstatOrNull(lock)
  if (!held) fail('policy-lock-missing')
  if (!held.isDirectory()) fail('policy-lock-unverified')
  const names = await readdir(lock)
  const old = names[0]
  const [pidText, id, ...extra] = old?.split('.') ?? []
  const pid = Number(pidText)
  if (
    names.length !== 1 ||
    !isUuidV4(id) ||
    extra.length ||
    !Number.isInteger(pid) ||
    pid < 1 ||
    pid > 2147483647 ||
    String(pid) !== pidText
  )
    fail('policy-lock-unverified')
  const marker = await lstat(join(lock, old))
  if (
    !marker.isFile() ||
    marker.nlink !== 1 ||
    marker.size !== 0 ||
    (process.getuid && [held, marker].some((s) => s.uid !== process.getuid() || s.mode & 0o077))
  )
    fail('policy-lock-unverified')
  if (!ownerExited(pid)) fail('policy-lock-active')
  await rename(join(lock, old), join(lock, token))
  return old
}

async function verifyHolder(lock, token) {
  if (
    !(await lstatOrNull(lock))?.isDirectory() ||
    !(await lstatOrNull(join(lock, token)))?.isFile()
  )
    fail('policy-locked')
}

async function release(lock, token) {
  // Detach the nonempty lock in one step. A crash during cleanup then
  // cannot leave an empty lock behind or remove a new writer's marker.
  await verifyHolder(lock, token)
  const retired = lock + '.' + token
  await rename(lock, retired)
  await unlink(join(retired, token))
  await rmdir(retired)
}

/**
 * Apply a single trusted local action. Never register this as a model tool.
 * @param {Update} input
 * @param {{generation?:number,vaultId?:string}} [expected] - trusted panel snapshot
 * @returns {Promise<Readonly<Policy>>}
 */
export async function updateMemoryPolicy(input, expected = {}) {
  try {
    const request = validate(input)
    const location = await locate(request)
    const { path, root, vaultId, owner, vaultHash } = location
    if (!vaultId) fail('policy-vault-required')
    const initial = await load(location)
    if (
      (expected.generation !== undefined && initial.generation !== expected.generation) ||
      (expected.vaultId !== undefined && expected.vaultId !== vaultId)
    )
      fail('policy-version')
    const lock = path + '.lock'
    const recovering = request.action === 'recover'
    if (recovering && initial === defaults) fail('policy-recovery-missing')
    // A concurrent grant may still be unpublished. Once a policy exists,
    // even a seemingly redundant revocation must re-read it under the lock.
    if (initial === defaults && change(initial, request) === initial) {
      if (await lstatOrNull(lock)) fail('policy-locked')
      return initial
    }
    await ensurePrivateDirChain(path, root)
    await checkPermissions(location)
    const token = process.pid + '.' + randomUUID()
    const old = recovering ? await recover(lock, token) : null
    if (!recovering) await acquire(lock, token)
    let recovered = false
    try {
      const current = await load(location)
      if (expected.generation !== undefined && current.generation !== expected.generation)
        fail('policy-version')
      if (recovering && current === defaults) fail('policy-recovery-missing')
      const next = change(current, request)
      if (next === current) return current
      const record = { schema: 2, vaultId, owner, vaultHash, ...next }
      const checksum = sha256Hex(canonicalJson(record))
      await writePrivateJsonAtomic(
        path,
        { ...record, checksum },
        {
          root,
          maxBytes: MAX_BYTES,
          beforeRename: async () => {
            await verifyHolder(lock, token)
            const fresh = await locate(request)
            if (fresh.vaultId !== vaultId || fresh.path !== path || fresh.owner !== owner)
              fail('policy-identity')
            if ((await load(fresh)).generation !== current.generation) fail('policy-version')
          },
        },
      )
      recovered = recovering
      return next
    } finally {
      // A failed recovery must keep old grants blocked and remain retryable.
      if (old && !recovered) await rename(join(lock, token), join(lock, old))
      else await release(lock, token)
    }
  } catch (error) {
    policyError(error)
  }
}

/** Resolve the exact vault object a local confirmation will apply to. */
export async function memoryPolicyTarget(options) {
  const { vaultId } = await locate(options)
  return vaultId
}
