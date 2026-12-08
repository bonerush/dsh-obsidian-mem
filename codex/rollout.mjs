// @ts-check
import { open } from 'node:fs/promises'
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

export async function readRootTurns(input) {
  if (typeof input.transcript_path !== 'string' || !isAbsolute(input.transcript_path)) return null
  const file = await open(input.transcript_path, 'r')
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
    if (headerEnd < 0) return null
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
    let offset = boundary + 1
    const cwd = resolve(input.cwd)
    const local = (t) => t?.cwd && resolve(t.cwd) === cwd && t.user?.trim()
    let turn = null
    let previousUser = null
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
    return { current: turn?.id === input.turn_id && local(turn) ? turn : null, previousUser }
  } finally {
    await file.close()
  }
}
