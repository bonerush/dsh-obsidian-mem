// @ts-check
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { directoryId, isInside, resolveVaultRoot } from '../lib/paths.js'

const HEADER = 128 * 1024
const CHUNK = 1024 * 1024
const TAIL = 64 * CHUNK
const pending = new Error('Incomplete desktop metadata')

// Desktop names each rollout with its UUIDv7 creation time in local time.
// Never search the profile, inspect a neighbouring session or accept a path
// from MCP arguments. A different naming convention simply supplies no proof.
function coordinates(session) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(session))
    return null
  const created = Number.parseInt(session.replaceAll('-', '').slice(0, 12), 16)
  const offset = new Date(created).getTimezoneOffset() * 60000
  const date = new Date(created - offset).toISOString().slice(0, 19)
  return [
    ...date.slice(0, 10).split('-'),
    'rollout-' + date.replaceAll(':', '-') + '-' + session + '.jsonl',
  ]
}

async function readWindow(file, start, size) {
  const { bytesRead, buffer } = await file.read(Buffer.alloc(size), 0, size, start)
  if (bytesRead !== size) throw pending
  return buffer
}

// A single tool result or image can be larger than the entire old tail
// window. Retain only a bounded line prefix across chunks, never its body.
async function* records(file, first, size) {
  let offset = Math.max(first, size - TAIL)
  let skip = offset > first
  let prefix = Buffer.alloc(0)
  while (offset < size) {
    const block = await readWindow(file, offset, Math.min(CHUNK, size - offset))
    offset += block.length
    for (let pos = 0; pos < block.length;) {
      const end = block.indexOf(10, pos)
      const limit = end < 0 ? block.length : end
      if (!skip && prefix.length < HEADER) {
        const part = block.subarray(pos, Math.min(limit, pos + HEADER - prefix.length))
        prefix = prefix.length ? Buffer.concat([prefix, part]) : part
      }
      if (end < 0) break
      if (!skip && prefix.length) yield prefix
      skip = false
      prefix = Buffer.alloc(0)
      pos = end + 1
    }
  }
  if (prefix.length || skip) throw pending
}

// Read only top-level host events. A turn mentioned in a message, tool
// output or quoted transcript cannot corroborate the running session.
async function contextRows(file, first, size, cwd, turn) {
  let active,
    confirmed = false,
    waiting = false
  const earlier = new Set()
  for await (const row of records(file, first, size)) {
    const header = row.toString('utf8', 0, 256)
    const kind = /^\{(?:"timestamp":"[^"]+",)?(?:"ordinal":\d+,)?"type":"([^"]+)","payload":/u.exec(
      header,
    )?.[1]
    if (!kind || kind === 'session_meta') return null
    if (kind === 'event_msg') {
      const event = /"payload":\{"type":"([^"]+)"/u.exec(header)?.[1]
      if (!event) return null
      if (!['task_started', 'task_complete', 'turn_aborted'].includes(event)) continue
    } else if (kind !== 'turn_context') continue
    const { type, payload: event } = JSON.parse(row.toString('utf8'))
    if (type === 'event_msg') {
      if (confirmed && active) earlier.add(active)
      active =
        event.type === 'task_started' && event.turn_id === event.root_turn_id ? event.turn_id : null
      confirmed = false
      waiting = active === turn
    } else {
      waiting = false
      confirmed =
        active &&
        active === event.turn_id &&
        active === event.root_turn_id &&
        event.cwd === cwd &&
        !event.disabled_plugin_ids?.some((id) => id.split('@')[0] === 'dsh-obsidian-mem')
    }
  }
  if (waiting) throw pending
  return confirmed && active === turn && !earlier.has(turn) ? earlier : null
}

async function inspect({ home, dataRoot, vaultRoot }, session, turn) {
  const parts = coordinates(session)
  const profile = process.env.CODEX_HOME || join(home, '.codex')
  if (!parts || !isAbsolute(profile)) return null
  const root = await realpath(profile)
  const cwd = await realpath(process.cwd())
  const vault = await resolveVaultRoot(vaultRoot, { home })
  if (
    isInside(vault.root, cwd) ||
    isInside(cwd, vault.root) ||
    isInside(cwd, root) ||
    isInside(cwd, await realpath(dataRoot)) ||
    isInside(await realpath(home), cwd)
  )
    return null
  const dir = await stat(cwd, { bigint: true })
  const id = directoryId(dir)
  if (!id) return null
  let path = root,
    expected
  for (const part of ['', 'sessions', ...parts]) {
    path = join(path, part)
    const info = await lstat(path, { bigint: true })
    if (part === parts.at(-1)) expected = info
    if (part === parts.at(-1) ? !info.isFile() || info.nlink !== 1n : !info.isDirectory())
      return null
    if (process.getuid && (info.uid !== BigInt(process.getuid()) || info.mode & 0o022n)) return null
  }
  if ((await realpath(path)) !== path) return null
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const info = await file.stat({ bigint: true })
    if (
      !info.isFile() ||
      info.nlink !== 1n ||
      info.ino !== expected.ino ||
      info.dev !== expected.dev ||
      info.birthtimeNs !== expected.birthtimeNs
    )
      return null
    const size = Number(info.size)
    const head = await readWindow(file, 0, Math.min(size, HEADER))
    const end = head.indexOf(10)
    if (end < 0) {
      if (size < HEADER) throw pending
      return null
    }
    const { type, payload: meta } = JSON.parse(head.toString('utf8', 0, end))
    if (
      type !== 'session_meta' ||
      meta.id !== session ||
      meta.originator !== 'Codex Desktop' ||
      meta.thread_source !== 'user' ||
      meta.source !== 'vscode' ||
      !isAbsolute(meta.cwd) ||
      (await realpath(meta.cwd)) !== cwd
    )
      return null
    const earlier = await contextRows(file, end + 1, size, meta.cwd, turn)
    const after = await file.stat({ bigint: true })
    if (after.size !== info.size || after.mtimeNs !== info.mtimeNs) throw pending
    if (!earlier || after.nlink !== 1n) return null
    return {
      identity: cwd + '/' + id,
      earlier,
      fileId: [info.dev, info.ino, info.birthtimeNs].join('/'),
    }
  } finally {
    await file.close()
  }
}

/** Corroborate only the launch directory. Desktop may still be flushing
 * a new turn or appending events. Never retry a mismatch or the tool itself. */
export async function desktopContext(location, session, turn) {
  for (const wait of [0, 24, 72, 144]) {
    if (wait) await delay(wait)
    try {
      return await inspect(location, session, turn)
    } catch (error) {
      if (error !== pending) throw error
    }
  }
  return null
}
