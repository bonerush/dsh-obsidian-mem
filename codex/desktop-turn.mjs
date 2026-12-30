// @ts-check
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { directoryId, isInside, resolveVaultRoot } from '../lib/paths.js'

const HEADER = 128 * 1024
const CHUNK = 1024 * 1024
const MAX_RECORD = 2 * CHUNK
const TAIL = 64 * CHUNK
const EXTENDED = 256 * CHUNK
const pending = new Error('Incomplete desktop metadata')
const fileName =
  /^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-([a-f0-9-]{36})(?:_([a-f0-9-]{36}))?\.jsonl$/iu

// The first rollout uses the thread ID. Desktop can reopen the same thread in
// a fresh file with a second UUIDv7, whose timestamp supplies the new name.
function timestamp(id) {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(id))
    return null
  return Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)
}

function localTime(ms) {
  const offset = new Date(ms).getTimezoneOffset() * 60000
  return new Date(ms - offset).toISOString().slice(0, 19).replaceAll(':', '-')
}

async function trusted(path, folder) {
  const info = await lstat(path, { bigint: true })
  if (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n) return null
  if (process.getuid && (info.uid !== BigInt(process.getuid()) || info.mode & 0o022n)) return null
  return info
}

// A resumed segment can remain open for days. Walk only the calendar
// between the thread and this turn, newest first. Never open another
// thread or pick a segment by mtime or directory enumeration order.
async function* rollouts(root, session, turn) {
  const created = timestamp(session)
  if (created === null || !(await trusted(root, true))) return
  const from = localTime(created).slice(0, 10)
  const to = localTime(Math.max(created, timestamp(turn) ?? 0, Date.now()) + 1000).slice(0, 10)
  let remaining = 32768
  async function* dates(dir, prefix = '') {
    if (!(await trusted(dir, true)) || (await realpath(dir)) !== dir)
      throw new Error('Unsafe session directory')
    if (prefix.length === 10) {
      yield { day: prefix, dir }
      return
    }
    const children = []
    for await (const { name } of await opendir(dir)) {
      if (--remaining < 0) throw new Error('Session listing exceeded its budget')
      if (!(prefix ? /^\d{2}$/u : /^\d{4}$/u).test(name)) continue
      const date = prefix ? prefix + '-' + name : name
      if (date >= from.slice(0, date.length) && date <= to.slice(0, date.length))
        children.push(name)
    }
    for (const name of children.sort().reverse())
      yield* dates(join(dir, name), prefix ? prefix + '-' + name : name)
  }

  const found = []
  let matches = 0
  function* ready(day) {
    found.sort((a, b) => b.time - a.time)
    // A midnight filename can still belong to the preceding second.
    // Keep it until a competing file on the previous day is ruled out.
    while (found.length && localTime(found[0].time).slice(0, 10) >= day) {
      const current = found.shift()
      if (found[0]?.time === current.time) throw new Error('Ambiguous session segment')
      yield current.path
    }
  }
  try {
    for await (const { day, dir } of dates(join(root, 'sessions'))) {
      let count = 0
      for await (const { name } of await opendir(dir)) {
        if (++count > 8192 || --remaining < 0) return
        const match = fileName.exec(name)
        if (!match || match[2] !== session) continue
        const time = match[3] ? timestamp(match[3]) : created
        // The host can create the file just after the second in which
        // the ID was allocated. Both timestamps must still agree.
        if (
          time === null ||
          time < created ||
          !match[1].startsWith(day) ||
          (match[1] !== localTime(time) && match[1] !== localTime(time + 1000))
        )
          return
        found.push({ time, path: join(dir, name) })
        if (++matches > 128) return
      }
      yield* ready(day)
    }
  } catch (error) {
    if (error.code === 'ENOENT') throw pending
    throw error
  }
  if (!matches) throw pending
  yield* ready('')
}

async function readWindow(file, start, size) {
  const { bytesRead, buffer } = await file.read(Buffer.alloc(size), 0, size, start)
  if (bytesRead !== size) throw pending
  return buffer
}

function rowKind(row) {
  const header = row.toString('utf8', 0, 256)
  const type = /^\{(?:"timestamp":"[^"]+",)?(?:"ordinal":\d+,)?"type":"([^"]+)","payload":/u.exec(
    header,
  )?.[1]
  if (!type || type === 'session_meta') return null
  if (type === 'turn_context') return type
  if (type !== 'event_msg') return 'skip'
  const event = /"payload":\{"type":"([^"]+)"/u.exec(header)?.[1]
  if (!event) return null
  return ['task_started', 'task_complete', 'turn_aborted'].includes(event) ? event : 'skip'
}

// Read complete control records, including fields after long instructions.
// An image or tool response can span many chunks. Never assemble its body.
async function* records(file, first, size, tail) {
  let offset = Math.max(first, size - tail)
  let skip = offset > first
  let prefix = Buffer.alloc(0)
  while (offset < size) {
    const block = await readWindow(file, offset, Math.min(CHUNK, size - offset))
    offset += block.length
    for (let pos = 0; pos < block.length;) {
      const end = block.indexOf(10, pos)
      const limit = end < 0 ? block.length : end
      if (!skip && prefix.length <= MAX_RECORD) {
        const part = block.subarray(pos, Math.min(limit, pos + MAX_RECORD + 1 - prefix.length))
        prefix = prefix.length ? Buffer.concat([prefix, part]) : part
        if (end < 0 && prefix.length >= 256 && rowKind(prefix) === 'skip') {
          prefix = Buffer.alloc(0)
          skip = true
        }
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
async function contextRows(file, first, size, cwd, turn, tail) {
  let active,
    confirmed = false,
    waiting = false,
    seen = false
  const earlier = new Set()
  for await (const row of records(file, first, size, tail)) {
    const kind = rowKind(row)
    if (kind === 'skip') continue
    if (!kind || row.length > MAX_RECORD) return null
    const { type, payload: event } = JSON.parse(row.toString('utf8'))
    if (event.turn_id === turn) seen = true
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
  return { current: !!confirmed && active === turn && !earlier.has(turn), earlier, seen }
}

async function readSegment(path, session, turn, cwd, sufficient) {
  const expected = await trusted(path, false)
  if (!expected) return null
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
    let head = await readWindow(file, 0, Math.min(size, HEADER))
    while (head.indexOf(10) < 0 && head.length < Math.min(size, MAX_RECORD)) {
      const more = Math.min(CHUNK, Math.min(size, MAX_RECORD) - head.length)
      head = Buffer.concat([head, await readWindow(file, head.length, more)])
    }
    const end = head.indexOf(10)
    if (end < 0) {
      if (size < MAX_RECORD) throw pending
      return null
    }
    const { type, payload: meta } = JSON.parse(head.toString('utf8', 0, end))
    if (
      type !== 'session_meta' ||
      meta.id !== session ||
      (meta.session_id !== undefined && meta.session_id !== session) ||
      meta.originator !== 'Codex Desktop' ||
      meta.thread_source !== 'user' ||
      meta.source !== 'vscode' ||
      !isAbsolute(meta.cwd) ||
      (await realpath(meta.cwd)) !== cwd
    )
      return null
    let rows = await contextRows(file, end + 1, size, meta.cwd, turn, TAIL)
    // Large results may displace task_started or the preceding hook proof.
    // Only expand a complete but insufficient window, at most once.
    if (rows && size - end - 1 > TAIL && !sufficient(rows)) {
      rows = await contextRows(file, end + 1, size, meta.cwd, turn, EXTENDED)
    }
    const after = await file.stat({ bigint: true })
    if (after.size !== info.size || after.mtimeNs !== info.mtimeNs) throw pending
    if (!rows || after.nlink !== 1n) return null
    return {
      ...rows,
      // A root supplied by Desktop itself can only corroborate the
      // already verified launch folder. It cannot choose another path.
      rootSelected:
        meta.session_id === session &&
        Array.isArray(meta.runtime_workspace_roots) &&
        meta.runtime_workspace_roots.length === 1 &&
        meta.runtime_workspace_roots[0] === meta.cwd,
      fileId: [info.dev, info.ino, info.birthtimeNs].join('/'),
    }
  } finally {
    await file.close()
  }
}

async function inspect({ home, dataRoot, vaultRoot }, session, turn, accepts) {
  const profile = process.env.CODEX_HOME || join(home, '.codex')
  if (!isAbsolute(profile)) return null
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
  const identity = cwd + '/' + id
  let latest
  let priorCount = 0
  for await (const path of rollouts(root, session, turn)) {
    if (!latest) {
      latest = await readSegment(
        path,
        session,
        turn,
        cwd,
        (rows) => rows.current && accepts(identity, rows.earlier),
      )
      if (latest && !latest.seen) throw pending
      if (!latest?.current) return null
      if (accepts(identity, latest.earlier))
        return { identity, rootSelected: latest.rootSelected, fileId: latest.fileId }
      continue
    }

    // Only a previous stamp can require older evidence. A previous file can
    // never select the workspace or restore a turn missing in the latest.
    const prior = await readSegment(
      path,
      session,
      turn,
      cwd,
      (rows) => rows.current || rows.earlier.has(turn) || accepts(identity, rows.earlier),
    )
    if (!prior || prior.current || prior.earlier.has(turn)) return null
    if (accepts(identity, prior.earlier))
      return {
        identity,
        rootSelected: latest.rootSelected,
        fileId: latest.fileId + ':' + prior.fileId,
      }
    if (++priorCount >= 3) break
  }
  return null
}

/** Corroborate only the launch directory. Desktop may still be flushing
 * a new turn or appending events. Never retry a mismatch or the tool itself. */
export async function desktopContext(location, session, turn, accepts) {
  for (const wait of [0, 24, 72, 144]) {
    if (wait) await delay(wait)
    try {
      return await inspect(location, session, turn, accepts)
    } catch (error) {
      if (error !== pending) throw error
    }
  }
  return null
}
