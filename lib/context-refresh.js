// @ts-check
import { lstat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { isInside, resolveVaultFile, splitRelativeVaultPath } from './paths.js'

const KEY = 'verified_context_v1'
const MAX_BYTES = 12 * 1024 * 1024

function stamp(info, hash) {
  if (!info?.isFile() || !info.ino || !info.birthtimeNs || !info.ctimeNs || !info.mtimeNs || !hash)
    return null
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size, hash].join(
    '/',
  )
}

function previous(db, interval, now) {
  try {
    const text = db
      .prepare('SELECT value FROM kv WHERE key=? AND length(value)<=?')
      .get(KEY, MAX_BYTES)?.value
    if (!text) return null
    const { at, keys } = JSON.parse(text)
    if (
      !Number.isSafeInteger(at) ||
      at > now ||
      now - at >= interval ||
      !Array.isArray(keys) ||
      keys.length > 50000
    )
      return null
    return { at, keys: new Set(keys) }
  } catch {
    return null
  }
}

/** Avoid opening unchanged bodies in every short-lived host process. Check
 * directories once per metadata pass and files in small parallel batches.
 * Only previously verified index hashes can match. Any uncertainty uses the
 * normal path and byte checks, also applied to every eventual search result.
 */
export async function contextRefresh(state, files, existing, force) {
  const now = Date.now()
  const old = force ? null : previous(state.db, state.fullVerifyIntervalMs, now)
  const keys = new Set(),
    unchanged = new Set()
  const parents = new Map()
  const root = state.vaultRoot
  const probe = async (path) => {
    const prior = existing.get(path)
    if (!prior) return
    try {
      const parts = splitRelativeVaultPath(path),
        dir = posix.dirname(path)
      if (!parents.has(dir))
        parents.set(dir, dir === '.' ? root : resolveVaultFile(root, dir, { mustExist: true }))
      const absolute = join(await parents.get(dir), parts.at(-1))
      if (!isInside(absolute, root)) return
      const info = await lstat(absolute, { bigint: true })
      const key = stamp(info, prior.hash)
      if (key && old.keys.has(key) && info.size <= BigInt(state.maxFileBytes)) {
        keys.add(key)
        unchanged.add(path)
      }
    } catch {
      // A race, link or I/O issue needs the normal scanner's error policy.
    }
  }
  if (old?.keys.size) {
    for (let offset = 0; offset < files.length; offset += 32)
      await Promise.all(files.slice(offset, offset + 32).map(probe))
  }
  return {
    unchanged,
    remember(info, hash) {
      const key = stamp(info, hash)
      if (key) keys.add(key)
    },
    save() {
      if (old && old.keys.size === keys.size && unchanged.size === keys.size) return
      const data = JSON.stringify({ at: old?.at ?? now, keys: [...keys] })
      if (data.length <= MAX_BYTES)
        state.db.prepare('INSERT OR REPLACE INTO kv(key,value) VALUES (?,?)').run(KEY, data)
    },
  }
}
