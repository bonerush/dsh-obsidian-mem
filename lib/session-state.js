import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import {
  privateIdentity,
  readPrivateJson,
  withPrivateLock,
  writePrivateJson,
} from './delivery-state.js'
import { sha256Hex } from './routing.js'

export const SESSION_STATE_SCHEMA = 1
export const SESSION_STATE_MAX_BYTES = 64 * 1024
export const SESSION_STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SESSION_STATE_MAX_FILES = 1000
export const SESSION_STATE_MAX_HASHES = 64
const MAX_HOT_ITEMS = 200
const BRIEF_MARKER = '<!-- obsidian-mem:brief '

/** @param {{dataRoot: string, sessionKey: string}} input @returns {string} */
export function sessionStatePath({ dataRoot, sessionKey }) {
  if (typeof dataRoot !== 'string' || dataRoot === '')
    throw new RangeError('session state needs a data root')
  if (typeof sessionKey !== 'string' || sessionKey === '')
    throw new RangeError('session state needs a non-blank session key')
  return join(dataRoot, 'session-state', sha256Hex(sessionKey) + '.json')
}

/** @returns {object} */
export function emptyBriefState() {
  return {
    sentFull: false,
    lastHotHash: null,
    lastHotItems: [],
    sentHotHashes: [],
    heldTruncatedHashes: [],
    lastFullHash: null,
    lastBriefHash: null,
  }
}

/** @param {unknown} messages @returns {Set<string>} */
export function briefMarkerHashes(messages) {
  const hashes = new Set()
  if (!Array.isArray(messages)) return hashes
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part === null || typeof part !== 'object') continue
      if (part.type !== 'text' || typeof part.text !== 'string') continue
      if (!part.text.startsWith(BRIEF_MARKER)) continue
      hashes.add(sha256Hex(part.text))
      break
    }
  }
  return hashes
}

function normalizeBriefState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.sentFull !== 'boolean') return null
  const hashes = (list) => {
    if (!Array.isArray(list)) return []
    return list
      .filter((entry) => typeof entry === 'string' && entry !== '')
      .slice(0, SESSION_STATE_MAX_HASHES)
  }
  const lastHotHash = typeof value.lastHotHash === 'string' ? value.lastHotHash : null
  const lastFullHash = typeof value.lastFullHash === 'string' ? value.lastFullHash : null
  const lastBriefHash = typeof value.lastBriefHash === 'string' ? value.lastBriefHash : null
  const items = Array.isArray(value.lastHotItems)
    ? value.lastHotItems
        .slice(0, MAX_HOT_ITEMS)
        .filter(
          (item) =>
            item !== null &&
            typeof item === 'object' &&
            typeof item.id === 'string' &&
            typeof item.section === 'string' &&
            typeof item.text === 'string',
        )
    : []
  return {
    sentFull: value.sentFull,
    lastHotHash,
    lastHotItems: items,
    sentHotHashes: hashes(value.sentHotHashes),
    heldTruncatedHashes: hashes(value.heldTruncatedHashes),
    lastFullHash,
    lastBriefHash,
  }
}

/** @param {{dataRoot: string, sessionKey: string, binding?: object|null, home?: string, now?: number}} input @returns {Promise<{state: object, path: string}|null>} */
export async function readSessionState({
  dataRoot,
  sessionKey,
  binding = null,
  home,
  now = Date.now(),
}) {
  let path
  try {
    path = sessionStatePath({ dataRoot, sessionKey })
  } catch {
    return null
  }
  const read = await readPrivateJson({
    path,
    root: join(dataRoot, 'session-state'),
    maxBytes: SESSION_STATE_MAX_BYTES,
  })
  if (read.value === null) return null
  const value = read.value
  if (value.schema !== SESSION_STATE_SCHEMA) return null
  if (typeof value.savedAt !== 'number' || now - value.savedAt > SESSION_STATE_TTL_MS) return null
  if (binding !== null) {
    let identity
    try {
      identity = await privateIdentity(binding, { home })
    } catch {
      return null
    }
    const recorded = value.identity
    if (
      recorded === null ||
      typeof recorded !== 'object' ||
      recorded.vaultHash !== identity.vaultHash ||
      recorded.projectId !== identity.projectId
    ) {
      return null
    }
  }
  const brief = normalizeBriefState(value.brief)
  if (brief === null) return null
  return {
    state: { schema: value.schema, savedAt: value.savedAt, identity: value.identity, brief },
    path,
  }
}

/** @param {{dataRoot: string, sessionKey: string, binding: object, brief: object, home?: string, now?: number}} input @returns {Promise<boolean>} */
export async function saveSessionState({
  dataRoot,
  sessionKey,
  binding,
  brief,
  home,
  now = Date.now(),
}) {
  let path, identity
  try {
    path = sessionStatePath({ dataRoot, sessionKey })
    identity = await privateIdentity(binding, { home })
  } catch {
    return false
  }
  const normalized = normalizeBriefState(brief)
  if (normalized === null) return false
  const value = { schema: SESSION_STATE_SCHEMA, savedAt: now, identity, brief: normalized }
  const root = join(dataRoot, 'session-state')
  try {
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    await withPrivateLock({ path, root }, async () => {
      await writePrivateJson({ path, root, value })
    })
  } catch {
    return false
  }
  try {
    await pruneSessionStates(root, now)
  } catch {
    // GC is best-effort; the record above already landed.
  }
  return true
}

async function rmSafe(path) {
  try {
    await fs.rm(path, { force: true })
    return 1
  } catch {
    return 0
  }
}

async function pruneSessionStates(root, now) {
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return { removed: 0, kept: 0 }
  }
  const records = []
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.lock') && !entry.name.endsWith('.json')))
      continue
    const path = join(root, entry.name)
    try {
      const stat = await fs.lstat(path)
      const ttl = entry.name.endsWith('.lock') ? 60 * 1000 : SESSION_STATE_TTL_MS
      if (now - stat.mtimeMs > ttl) removed += await rmSafe(path)
      else if (entry.name.endsWith('.json')) records.push({ path, mtimeMs: stat.mtimeMs })
    } catch {
      // Best-effort stat; another writer may remove or rename concurrently.
    }
  }
  const overflow = records.length - SESSION_STATE_MAX_FILES
  if (overflow > 0) {
    records.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const record of records.slice(0, overflow)) removed += await rmSafe(record.path)
  }
  return { removed, kept: records.length - Math.max(0, overflow) }
}
