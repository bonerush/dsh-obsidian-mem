// @ts-check
import { lstat, opendir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { resolveMemoryContext } from './context-identity.js'
import { isInside } from './paths.js'
import { isUuidV4 } from './pointer.js'
import { readPrivateJson, writePrivateJsonAtomic } from './private-state.js'
import { sha256Hex } from './registry.js'
import { unsafeSource } from './user-source.js'

const MAX_DEPTH = 12
const MAX_BYTES = 8192
const digest = (...values) => sha256Hex(JSON.stringify(values))
const allowed = (name) =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 255 &&
  !/[/\\:\p{Cc}]/u.test(name) &&
  name !== '.' &&
  name !== '..' &&
  !unsafeSource(name, true)

async function stamp(directory) {
  const info = await stat(directory, { bigint: true })
  if (!info.isDirectory() || !info.ino || info.birthtimeNs <= 0n)
    throw new Error('Unverified directory')
  return digest(directory, String(info.dev), String(info.ino), String(info.birthtimeNs))
}

async function bucketOf(options, parent) {
  const { home, dataRoot, vaultRoot } = options
  if (
    parent === home ||
    parent === dirname(parent) ||
    isInside(home, parent) ||
    isInside(vaultRoot, parent) ||
    isInside(dataRoot, parent)
  )
    return null
  return join(dataRoot, 'workspaces', digest(vaultRoot, await stamp(parent)))
}

async function privateDirectory(path) {
  const info = await lstat(path)
  return (
    info.isDirectory() &&
    (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077)))
  )
}

/**
 * Record only a relative route, never a title, note or machine path. One
 * atomic file per descendant avoids a shared read/modify/write across hosts.
 * Missing hints affect navigation only and never invalidate a committed write.
 */
export async function rememberWorkspace(options, owner) {
  if (!owner?.areaId) return
  const { dataRoot, vaultRoot } = options
  const cwd = await realpath(options.cwd),
    key = await stamp(cwd)
  let child = cwd
  const parts = []
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const segment = basename(child)
    if (!allowed(segment)) return
    const parent = dirname(child)
    const bucket = await bucketOf({ ...options, vaultRoot: owner.vaultRoot ?? vaultRoot }, parent)
    if (!bucket) return
    parts.unshift(segment)
    const value = {
      schema: 1,
      parts,
      areaId: owner.areaId,
      projectId: owner.projectId ?? null,
      key,
    }
    const file = join(bucket, digest(key, owner.areaId) + '.json')
    const previous = await readPrivateJson(file, { root: dataRoot, maxBytes: MAX_BYTES })
    if (JSON.stringify(previous) !== JSON.stringify(value))
      await writePrivateJsonAtomic(file, value, {
        root: dataRoot,
        maxBytes: MAX_BYTES,
        durable: false,
        beforeRename: async () => {
          if (!(await privateDirectory(dirname(bucket))) || !(await privateDirectory(bucket)))
            throw new Error('Workspace cache unavailable')
        },
      })
    child = parent
  }
}

async function childContext(options, file, entry, parent) {
  const { dataRoot, context, policy } = options
  const row = await readPrivateJson(file, { root: dataRoot, maxBytes: MAX_BYTES })
  if (
    row?.schema !== 1 ||
    !Array.isArray(row.parts) ||
    !row.parts.length ||
    row.parts.length > MAX_DEPTH ||
    !row.parts.every(allowed) ||
    !isUuidV4(row.areaId) ||
    entry !== digest(row.key, row.areaId) + '.json'
  )
    return null
  const own = context.binding?.projectId ?? null
  if (policy.excludedProjects.includes(row.projectId) || (row.projectId !== own && !policy.history))
    return null
  const cwd = join(parent, ...row.parts)
  if (!isInside(cwd, parent) || (await realpath(cwd)) !== cwd || (await stamp(cwd)) !== row.key)
    return null
  const child = await resolveMemoryContext({
    cwd,
    home: options.home,
    dataRoot,
    vaultRoot: context.vaultRoot,
  })
  if (
    !['personal', 'project'].includes(child.kind) ||
    child.areaId !== row.areaId ||
    (child.binding?.projectId ?? null) !== row.projectId ||
    child.binding?.hubVerified === false
  )
    return null
  return { child, name: row.parts.join('/') }
}

/** Manually requested, bounded, local navigation over previously witnessed
 * child directories. The cache never grants access or supplies the content.
 */
export async function workspaceRows(options, overview) {
  const { context, policy, signal } = options
  if (!policy.enabled || policy.excludedProjects.includes(context.binding?.projectId)) return []
  const parent = await realpath(options.cwd)
  const bucket = await bucketOf({ ...options, vaultRoot: context.vaultRoot }, parent)
  if (!bucket) return []
  const rows = []
  try {
    if (!(await privateDirectory(dirname(bucket))) || !(await privateDirectory(bucket))) return []
    const names = []
    for await (const item of await opendir(bucket)) {
      if (item.isFile() && /^[a-f0-9]{64}\.json$/u.test(item.name)) names.push(item.name)
      if (names.length >= 128) break
    }
    for (const entry of names.sort()) {
      signal?.throwIfAborted?.()
      try {
        const found = await childContext(options, join(bucket, entry), entry, parent)
        if (!found) continue
        const text = await overview(found.child)
        if (text)
          rows.push((options.args?.panel ? found.name : JSON.stringify(found.name)) + ' · ' + text)
      } catch {
        // Skip a moved directory, stale association or unreadable private file.
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  signal?.throwIfAborted?.()
  return rows.sort()
}
