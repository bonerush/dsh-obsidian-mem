import { isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_EVENTS = 80
const MAX_SESSIONS = 64
const HOST_FILE_TOOLS = Object.freeze({
  read: { field: 'file_path', kind: 'read' },
  edit: { field: 'file_path', kind: 'write' },
  write: { field: 'file_path', kind: 'write' },
  grep: { field: 'path', kind: 'read' },
})

/** @param {unknown} name @param {unknown} args @param {unknown} vaultRoot @returns {{kind: string, path: string}|null} */
export function noteTouchFromToolCall(name, args, vaultRoot) {
  const tool = HOST_FILE_TOOLS[name]
  if (tool === undefined || typeof vaultRoot !== 'string' || vaultRoot === '') return null
  let parsed = args
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed)
    } catch {
      return null
    }
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const path = insideVault(parsed[tool.field], vaultRoot)
  return path === null ? null : { kind: tool.kind, path }
}

function insideVault(value, vaultRoot) {
  if (typeof value !== 'string' || value === '') return null
  if (!value.toLowerCase().endsWith('.md')) return null
  const root = resolve(vaultRoot)
  for (const candidate of [resolve(value), resolve(root, value)]) {
    const path = relative(root, candidate)
    if (path !== '' && !path.startsWith('..') && !isAbsolute(path)) return path.split(sep).join('/')
  }
  return null
}

export function createGraphActivity() {
  const bySession = new Map()
  let cursor = 0
  return {
    record(sessionId, paths, kind) {
      if (typeof sessionId !== 'string' || sessionId === '' || !Array.isArray(paths)) return
      for (const path of paths) {
        if (typeof path !== 'string' || path === '') continue
        cursor += 1
        const events = bySession.get(sessionId) ?? []
        events.push({ cursor, path, kind, at: Date.now() })
        if (events.length > MAX_EVENTS) events.shift()
        bySession.delete(sessionId)
        bySession.set(sessionId, events)
      }
      while (bySession.size > MAX_SESSIONS) bySession.delete(bySession.keys().next().value)
    },
    since(sessionId, after = 0) {
      const events = bySession.get(sessionId) ?? []
      return { cursor, events: events.filter((event) => event.cursor > after) }
    },
  }
}
