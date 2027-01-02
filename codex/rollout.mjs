// @ts-check
import { constants, open, lstat } from 'node:fs/promises'
import { isUtf8 } from 'node:buffer'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'

const HEADER_BYTES = 128 * 1024
const TAIL_BYTES = 8 * 1024 * 1024

function readUserText(event, turnId) {
  if (event.type === 'user_message' && typeof event.message === 'string') return event.message
  if (
    event.type !== 'item_completed' ||
    event.turn_id !== turnId ||
    event.item?.type !== 'UserMessage' ||
    !Array.isArray(event.item.content)
  ) {
    return null
  }
  return event.item.content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

// The previous hook and the completed root must agree. Keep just a digest
// of that observation, never a second transcript or a command in state.
export function eventWitness(input, scope, turn = input.turn_id, text = input.prompt) {
  if (!scope || !turn || !text || !input.transcript_path || !isAbsolute(input.transcript_path))
    return null
  return createHash('sha256')
    .update(JSON.stringify([input.session_id, input.transcript_path, scope, turn, text]))
    .digest('hex')
}

/** Codex also reports the local working directory as a file URL. */
export function sameDirectory(path, cwd) {
  try {
    if (typeof path !== 'string') return false
    const name = path.startsWith('file:') ? fileURLToPath(path) : path
    return isAbsolute(name) && resolve(name) === cwd
  } catch {
    return false
  }
}

function recordCommand(t, row, seq, watch) {
  const event = row.payload
  if (
    row.type === 'response_item' &&
    event.type === 'function_call' &&
    event.name === 'exec_command'
  ) {
    const id = event.call_id
    if (
      !id ||
      t.calls.has(id) ||
      t.calls.size >= 128 ||
      typeof event.arguments !== 'string' ||
      event.arguments.length > 16384
    )
      t.invalid = true
    else t.calls.set(id, event.arguments)
    return
  }
  if (
    row.type !== 'event_msg' ||
    event.type !== 'item_completed' ||
    event.item?.type !== 'CommandExecution'
  )
    return
  const item = event.item
  const args = t.calls.get(item.id)
  t.calls.set(item.id, null)
  const success = item.status === 'completed' && item.exit_code === 0
  const failed =
    item.status === 'failed' &&
    Number.isInteger(item.exit_code) &&
    item.exit_code > 0 &&
    typeof item.aggregated_output === 'string'
  if (
    !args ||
    item.source !== 'unified_exec_startup' ||
    !sameDirectory(item.cwd, watch.cwd) ||
    event.turn_id !== t.id ||
    (!success && !failed)
  ) {
    t.invalid = true
    return
  }
  watch.observe(t.state, {
    cwd: watch.cwd,
    seq,
    name: 'exec_command',
    args,
    error: failed ? item.aggregated_output : null,
    success,
  })
}

// A reader can outlive its root. Check the path again, including replacements.
function snapshotGuard(path, stat) {
  return async () => {
    const latest = await lstat(path).catch(() => null)
    return (
      !!latest?.isFile() &&
      latest.ino === stat.ino &&
      latest.dev === stat.dev &&
      latest.size === stat.size &&
      latest.mtimeMs === stat.mtimeMs &&
      latest.ctimeMs === stat.ctimeMs
    )
  }
}

/** Inspect a bounded header and suffix. Strict readers require intact UTF-8 JSONL. */
export async function readRollout(input, inspect, strict = false) {
  const path = input.transcript_path
  if (typeof path !== 'string' || !isAbsolute(path)) return null
  if (strict && !(await lstat(path)).isFile()) return null
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  const file = await open(path, strict ? flags : 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return null
    const { buffer: header, bytesRead: headLength } = await file.read(
      Buffer.alloc(HEADER_BYTES),
      0,
      HEADER_BYTES,
      0,
    )
    const headerEnd = header.subarray(0, headLength).indexOf(10)
    if (headerEnd < 0 || (strict && !isUtf8(header.subarray(0, headerEnd)))) return null
    const { type, payload: meta } = JSON.parse(header.toString('utf8', 0, headerEnd))
    if (
      type !== 'session_meta' ||
      (meta?.id ?? meta?.session_id) !== input.session_id ||
      !['cli', 'exec', 'vscode'].includes(meta.source) ||
      (meta.thread_source !== undefined && meta.thread_source !== 'user')
    ) {
      return null
    }
    const start = Math.max(headerEnd + 1, stat.size - TAIL_BYTES)
    const size = stat.size - start
    const { buffer: tail, bytesRead } = await file.read(Buffer.alloc(size), 0, size, start)
    const body = tail.subarray(0, bytesRead)
    const boundary = start === headerEnd + 1 ? -1 : body.indexOf(10)
    if (boundary < 0 && start !== headerEnd + 1) return null
    const offset = boundary + 1
    const complete = bytesRead === size && body.at(-1) === 10
    if (strict && (!complete || !isUtf8(body.subarray(offset)))) return null
    return await inspect({
      meta,
      fileId: [stat.dev, stat.ino, stat.birthtimeMs],
      body,
      start,
      offset,
      complete,
      unchanged: snapshotGuard(path, stat),
    })
  } finally {
    await file.close()
  }
}

/** Read current and previous user roots, optionally observing the previous failure. */
export async function readRootTurns(input, watch = null) {
  return readRollout(input, async ({ meta, body, start, offset, complete, unchanged: stable }) => {
    const cwd = resolve(input.cwd)
    const local = (t) => t?.cwd && resolve(t.cwd) === cwd && t.user?.trim()
    let turn = null
    let previousUser = null
    let previousEvent = null
    let active = null
    let currentStarted = false
    if (watch && (!sameDirectory(meta.cwd, cwd) || meta.thread_source !== 'user' || !complete))
      watch = null
    while (offset < body.length) {
      const end = body.indexOf(10, offset)
      if (end < 0) break
      const seq = start + offset
      const line = body.toString('utf8', offset, end)
      offset = end + 1
      let row
      try {
        row = JSON.parse(line)
      } catch {
        turn = null
        active = null
        previousEvent = null
        continue
      }
      const event = row?.payload
      if (!event || typeof event !== 'object') continue
      if (row.type === 'event_msg' && event.type === 'task_started') {
        const id = event.turn_id
        turn =
          typeof id === 'string' && (event.root_turn_id === undefined || event.root_turn_id === id)
            ? { id, seq, cwd: typeof meta.cwd === 'string' ? meta.cwd : '', user: null }
            : null
      }
      if (watch) {
        if (
          row.type === 'session_meta' ||
          row.type === 'compacted' ||
          event.type === 'turn_aborted' ||
          event.type === 'context_compacted'
        ) {
          active = null
          previousEvent = null
        }
        if (row.type === 'event_msg' && event.type === 'task_started') {
          currentStarted = turn?.id === input.turn_id
          if (!currentStarted || active) previousEvent = null
          active =
            turn && !currentStarted
              ? {
                  id: turn.id,
                  calls: new Map(),
                  state: /** @type {ReturnType<typeof watch.create> | null} */ (null),
                  verified: false,
                  user: null,
                  invalid: false,
                }
              : null
        }
        if (row.type === 'turn_context') {
          if (event.turn_id !== turn?.id || !sameDirectory(event.cwd, cwd)) {
            active = null
            previousEvent = null
          } else if (active) active.verified = true
        }
        if (row.type === 'event_msg' && event.type === 'user_message') {
          if (active) {
            if (
              typeof event.message !== 'string' ||
              !event.message ||
              eventWitness(input, watch.scope, active.id, event.message) !== watch.witness ||
              (event.turn_id != null && event.turn_id !== active.id)
            )
              active.invalid = true
          } else if (previousEvent && event.message !== input.prompt) previousEvent = null
        }
        if (row.type === 'event_msg' && event.type === 'task_complete' && currentStarted)
          previousEvent = null
        if (active) {
          if (
            row.type === 'event_msg' &&
            event.type === 'item_completed' &&
            event.item?.type === 'UserMessage'
          ) {
            const user = readUserText(event, active.id)
            if (
              active.user ||
              !user ||
              eventWitness(input, watch.scope, active.id, user) !== watch.witness
            )
              active.invalid = true
            active.user = user
            if (!active.invalid) active.state = watch.create(watch.scope)
          }
          if (active.verified && active.user && !active.invalid)
            recordCommand(active, row, seq, watch)
          if (row.type === 'event_msg' && event.type === 'task_complete') {
            if (
              event.turn_id === active.id &&
              !active.invalid &&
              active.state?.pending &&
              !Array.from(active.calls.values()).some(Boolean)
            )
              previousEvent = active.state
            active = null
          }
        }
      }
      if (turn === null) continue
      if (
        row.type === 'turn_context' &&
        event.turn_id === turn.id &&
        typeof event.cwd === 'string'
      ) {
        turn.cwd = event.cwd
      }
      if (row.type !== 'event_msg') continue
      if (event.type === 'turn_aborted' && event.turn_id === turn.id) {
        turn = null
        active = null
        previousEvent = null
        continue
      }
      if (turn.user === null) turn.user = readUserText(event, turn.id)
      if (
        event.type === 'task_complete' &&
        event.turn_id === turn.id &&
        turn.id !== input.turn_id &&
        local(turn)
      ) {
        previousUser = turn.user
      }
    }
    const unchanged = async () => currentStarted && stable()
    if (previousEvent && !(await unchanged())) previousEvent = null
    return {
      ...(watch ? { previousEvent, unchanged } : {}),
      current: turn?.id === input.turn_id && local(turn) ? turn : null,
      previousUser,
    }
  })
}
