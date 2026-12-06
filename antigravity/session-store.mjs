// @ts-check
import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { readPrivateJson, withPrivateLock, writePrivateJson } from '../lib/delivery-state.js'
import { FailureStreak } from '../lib/failure-streak.js'
import { fsyncDirectory, lstatOrNull, renameWithRetry } from '../lib/fs-atomic.js'
import { resolveDataRoot } from '../lib/paths.js'
import { sha256Hex } from '../lib/routing.js'

const SESSION_SCHEMA = 1
const ACTIVE_SCHEMA = 1
const MAX_STATE_BYTES = 128 * 1024
const MAX_ACTIVE_BYTES = 128 * 1024
const MAX_ACTIVITY_BYTES = 128 * 1024
const MAX_ACTIVITY_ENTRIES = 120
const MAX_SEEN_PATHS = 512
const MAX_ACTIVE_WORKSPACES = 64

/**
 * Resolve Antigravity private storage root under `<dataRoot>/antigravity`.
 *
 * @param {string} [dataRoot] - plugin private data root.
 * @returns {string} Antigravity private state root.
 */
export function antigravityRoot(dataRoot = resolveDataRoot()) {
  return join(dataRoot, 'antigravity')
}

function assertConversationId(conversationId) {
  if (typeof conversationId !== 'string' || conversationId.trim() === '') {
    throw new RangeError('conversationId must be a non-blank string')
  }
}

function sessionFilePath(dataRoot, conversationId) {
  assertConversationId(conversationId)
  return join(antigravityRoot(dataRoot), 'sessions', `${sha256Hex(conversationId)}.json`)
}

function activeFilePath(dataRoot) {
  return join(antigravityRoot(dataRoot), 'active.json')
}

function activityFilePath(dataRoot, conversationId) {
  assertConversationId(conversationId)
  return join(antigravityRoot(dataRoot), 'activity', `${sha256Hex(conversationId)}.jsonl`)
}

function isSameOrNestedPath(child, root) {
  const rel = relative(resolve(root), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function normalizeWorkspaceKey(workspacePath) {
  if (typeof workspacePath !== 'string' || workspacePath.trim() === '') return null
  return resolve(workspacePath)
}

function normalizeStringList(values, limit = Infinity) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  const out = []
  for (const item of values) {
    if (typeof item !== 'string' || item.trim() === '' || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

function emptyConversationState(conversationId, now = Date.now()) {
  return {
    schema: SESSION_SCHEMA,
    conversationId,
    workspacePaths: [],
    cwd: null,
    transcriptPath: null,
    artifactDirectoryPath: null,
    modelName: null,
    updatedAt: now,
    seenPaths: [],
    lastUserTurnKey: null,
    lastUserPrompt: null,
    lastCapturedStepIndex: -1,
    lastCompactionStepIndex: -1,
    briefInjected: false,
    briefEpoch: 1,
    bindHintShown: false,
    lintHintSent: false,
    curationRan: false,
    missNoticed: false,
    turnCount: 0,
    pendingFailureHint: null,
    failureStreak: {
      hard: 0,
      soft: 0,
      softStep: null,
      softTurn: null,
      tools: [],
      kinds: [],
      triggered: false,
      names: [],
    },
  }
}

function normalizeConversationState(raw, conversationId) {
  const base = emptyConversationState(conversationId, 0)
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const workspacePaths = normalizeStringList(raw.workspacePaths, 32)
  const cwd =
    typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd : (workspacePaths[0] ?? null)
  return {
    schema: SESSION_SCHEMA,
    conversationId,
    workspacePaths,
    cwd,
    transcriptPath: typeof raw.transcriptPath === 'string' ? raw.transcriptPath : null,
    artifactDirectoryPath:
      typeof raw.artifactDirectoryPath === 'string' ? raw.artifactDirectoryPath : null,
    modelName: typeof raw.modelName === 'string' ? raw.modelName : null,
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    seenPaths: normalizeStringList(raw.seenPaths, MAX_SEEN_PATHS),
    lastUserTurnKey: typeof raw.lastUserTurnKey === 'string' ? raw.lastUserTurnKey : null,
    lastUserPrompt: typeof raw.lastUserPrompt === 'string' ? raw.lastUserPrompt : null,
    lastCapturedStepIndex: Number.isSafeInteger(raw.lastCapturedStepIndex)
      ? raw.lastCapturedStepIndex
      : -1,
    lastCompactionStepIndex: Number.isSafeInteger(raw.lastCompactionStepIndex)
      ? raw.lastCompactionStepIndex
      : -1,
    briefInjected: raw.briefInjected === true,
    briefEpoch: Number.isSafeInteger(raw.briefEpoch) && raw.briefEpoch >= 1 ? raw.briefEpoch : 1,
    bindHintShown: raw.bindHintShown === true,
    lintHintSent: raw.lintHintSent === true,
    curationRan: raw.curationRan === true,
    missNoticed: raw.missNoticed === true,
    turnCount: Number.isSafeInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0,
    pendingFailureHint:
      raw.pendingFailureHint !== null &&
      typeof raw.pendingFailureHint === 'object' &&
      !Array.isArray(raw.pendingFailureHint)
        ? raw.pendingFailureHint
        : null,
    failureStreak:
      raw.failureStreak !== null &&
      typeof raw.failureStreak === 'object' &&
      !Array.isArray(raw.failureStreak)
        ? raw.failureStreak
        : base.failureStreak,
  }
}

/**
 * Serialize a `FailureStreak` instance into plain JSON for cross-process hook storage.
 *
 * @param {FailureStreak} streak - active streak instance.
 * @returns {object} plain JSON snapshot.
 */
export function serializeFailureStreak(streak) {
  if (!(streak instanceof FailureStreak)) {
    return emptyConversationState('tmp').failureStreak
  }
  return {
    hard: Number.isSafeInteger(streak.hard) ? streak.hard : 0,
    soft: Number.isSafeInteger(streak.soft) ? streak.soft : 0,
    softStep: Number.isSafeInteger(streak.softStep) ? streak.softStep : null,
    softTurn: Number.isSafeInteger(streak.softTurn) ? streak.softTurn : null,
    tools: [...streak.tools].filter((item) => typeof item === 'string').slice(0, 32),
    kinds: [...streak.kinds].filter((item) => typeof item === 'string').slice(0, 32),
    triggered: streak.triggered === true,
    names: [...streak.names.entries()].slice(-64),
  }
}

/**
 * Reconstruct a `FailureStreak` instance from a saved JSON snapshot.
 *
 * @param {unknown} snapshot - serialized streak state.
 * @returns {FailureStreak} hydrated streak instance.
 */
export function hydrateFailureStreak(snapshot) {
  const streak = new FailureStreak()
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return streak
  }
  const raw = /** @type {Record<string, any>} */ (snapshot)
  streak.hard = Number.isSafeInteger(raw.hard) && raw.hard >= 0 ? raw.hard : 0
  streak.soft = Number.isSafeInteger(raw.soft) && raw.soft >= 0 ? raw.soft : 0
  streak.softStep = Number.isSafeInteger(raw.softStep) ? raw.softStep : null
  streak.softTurn = Number.isSafeInteger(raw.softTurn) ? raw.softTurn : null
  streak.triggered = raw.triggered === true
  if (Array.isArray(raw.tools)) {
    for (const tool of raw.tools) {
      if (typeof tool === 'string' && tool !== '') streak.tools.add(tool)
    }
  }
  if (Array.isArray(raw.kinds)) {
    for (const kind of raw.kinds) {
      if (typeof kind === 'string' && kind !== '') streak.kinds.add(kind)
    }
  }
  if (Array.isArray(raw.names)) {
    for (const pair of raw.names) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
        streak.names.set(pair[0], pair[1])
      }
    }
  }
  return streak
}

/**
 * Read private per-conversation state, returning a clean default when missing or untrusted.
 *
 * @param {object} input - lookup inputs.
 * @param {string} [input.dataRoot] - plugin private data root.
 * @param {string} input.conversationId - Antigravity conversation UUID.
 * @returns {Promise<object>} normalized conversation state.
 */
export async function readConversationState({ dataRoot = resolveDataRoot(), conversationId }) {
  const root = antigravityRoot(dataRoot)
  const path = sessionFilePath(dataRoot, conversationId)
  const read = await readPrivateJson({ path, root, maxBytes: MAX_STATE_BYTES })
  if (read.missing || read.symlink || read.corrupt || read.value === null) {
    return emptyConversationState(conversationId, 0)
  }
  return normalizeConversationState(read.value, conversationId)
}

async function touchActiveIndex({ dataRoot, state }) {
  const root = antigravityRoot(dataRoot)
  const path = activeFilePath(dataRoot)
  await withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: MAX_ACTIVE_BYTES })
    const current =
      !read.missing && !read.symlink && !read.corrupt && read.value?.schema === ACTIVE_SCHEMA
        ? read.value
        : { schema: ACTIVE_SCHEMA, updatedAt: 0, latest: null, byWorkspace: {} }

    const summary = {
      conversationId: state.conversationId,
      cwd: state.cwd,
      workspacePaths: state.workspacePaths,
      transcriptPath: state.transcriptPath,
      updatedAt: state.updatedAt,
    }

    const byWorkspace =
      current.byWorkspace !== null &&
      typeof current.byWorkspace === 'object' &&
      !Array.isArray(current.byWorkspace)
        ? { ...current.byWorkspace }
        : {}

    const workspaceKeys = normalizeStringList(
      [state.cwd, ...(state.workspacePaths ?? [])].map(normalizeWorkspaceKey),
    )
    for (const key of workspaceKeys) {
      byWorkspace[key] = summary
    }

    // Cap tracked workspaces by newest update so active.json stays bounded.
    const entries = Object.entries(byWorkspace).sort(
      (left, right) => (right[1]?.updatedAt ?? 0) - (left[1]?.updatedAt ?? 0),
    )
    const boundedWorkspaces = Object.fromEntries(entries.slice(0, MAX_ACTIVE_WORKSPACES))

    await writePrivateJson({
      path,
      root,
      value: {
        schema: ACTIVE_SCHEMA,
        updatedAt: state.updatedAt,
        latest: summary,
        byWorkspace: boundedWorkspaces,
      },
    })
  })
}

/**
 * Atomically update per-conversation state under a private lock and refresh `active.json`.
 *
 * @param {object} input - target conversation metadata and optional mutator.
 * @param {string} [input.dataRoot] - plugin private data root.
 * @param {string} input.conversationId - Antigravity conversation UUID.
 * @param {string[]} [input.workspacePaths] - open workspace paths from hook/UI payload.
 * @param {string|null} [input.cwd] - explicit working directory override.
 * @param {string|null} [input.transcriptPath] - path to session `transcript.jsonl`.
 * @param {string|null} [input.artifactDirectoryPath] - conversation brain dir.
 * @param {string|null} [input.modelName] - active model name reported by host.
 * @param {number} [input.now] - epoch milliseconds seam.
 * @param {(state: object) => object|Promise<object>} [input.update] - pure or async transform.
 * @returns {Promise<object>} committed normalized state.
 */
export async function updateConversationState({
  dataRoot = resolveDataRoot(),
  conversationId,
  workspacePaths = undefined,
  cwd = undefined,
  transcriptPath = undefined,
  artifactDirectoryPath = undefined,
  modelName = undefined,
  now = Date.now(),
  update = undefined,
}) {
  const root = antigravityRoot(dataRoot)
  const path = sessionFilePath(dataRoot, conversationId)
  const committed = await withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: MAX_STATE_BYTES })
    let next =
      read.missing || read.symlink || read.corrupt || read.value === null
        ? emptyConversationState(conversationId, now)
        : normalizeConversationState(read.value, conversationId)

    if (Array.isArray(workspacePaths) && workspacePaths.length > 0) {
      next.workspacePaths = normalizeStringList(workspacePaths, 32)
      if (!next.cwd && (cwd === undefined || cwd === null)) {
        next.cwd = next.workspacePaths[0]
      }
    }
    if (typeof cwd === 'string' && cwd.trim() !== '') {
      next.cwd = cwd
    }
    if (typeof transcriptPath === 'string' && transcriptPath.trim() !== '') {
      next.transcriptPath = transcriptPath
    }
    if (typeof artifactDirectoryPath === 'string' && artifactDirectoryPath.trim() !== '') {
      next.artifactDirectoryPath = artifactDirectoryPath
    }
    if (typeof modelName === 'string' && modelName.trim() !== '') {
      next.modelName = modelName
    }
    if (typeof update === 'function') {
      const transformed = await update(next)
      if (transformed !== null && typeof transformed === 'object') {
        next = normalizeConversationState(transformed, conversationId)
      }
    }
    next.updatedAt = now
    next.seenPaths = normalizeStringList(next.seenPaths, MAX_SEEN_PATHS)
    await writePrivateJson({ path, root, value: next })
    return next
  })

  if (committed.cwd || (committed.workspacePaths?.length ?? 0) > 0) {
    await touchActiveIndex({ dataRoot, state: committed })
  }
  return committed
}

/**
 * Look up the recorded working directory for one Antigravity conversation.
 *
 * @param {string} dataRoot - plugin private data root.
 * @param {string} conversationId - Antigravity conversation UUID.
 * @returns {Promise<string|null>} recorded workspace cwd, or `null`.
 */
export async function findSessionCwd(dataRoot, conversationId) {
  if (typeof conversationId !== 'string' || conversationId.trim() === '') return null
  const state = await readConversationState({ dataRoot, conversationId })
  return state.cwd ?? state.workspacePaths[0] ?? null
}

/**
 * Return the active conversation metadata globally or for a specific workspace.
 *
 * @param {object} [options] - lookup options.
 * @param {string} [options.dataRoot] - plugin private data root.
 * @param {string|null} [options.workspacePath] - workspace path filter.
 * @returns {Promise<{conversationId: string, cwd: string|null, workspacePaths: string[], transcriptPath: string|null, updatedAt: number}|null>} active session summary, or `null`.
 */
export async function readActiveSession({
  dataRoot = resolveDataRoot(),
  workspacePath = null,
} = {}) {
  const root = antigravityRoot(dataRoot)
  const path = activeFilePath(dataRoot)
  const read = await readPrivateJson({ path, root, maxBytes: MAX_ACTIVE_BYTES })
  if (read.missing || read.symlink || read.corrupt || read.value === null) {
    return null
  }
  const key = normalizeWorkspaceKey(workspacePath)
  if (key !== null) {
    const match = read.value.byWorkspace?.[key]
    if (match && typeof match.conversationId === 'string') {
      return match
    }
    // Check prefix match in case the caller gave a subdirectory inside a tracked workspace.
    const candidates = Object.entries(read.value.byWorkspace ?? {})
      .filter(([rootKey]) => isSameOrNestedPath(key, rootKey))
      .sort((left, right) => resolve(right[0]).length - resolve(left[0]).length)
    if (candidates.length > 0 && typeof candidates[0][1]?.conversationId === 'string') {
      return candidates[0][1]
    }
    return null
  }
  const latest = read.value.latest
  return latest && typeof latest.conversationId === 'string' ? latest : null
}

/**
 * List most recently active Antigravity sessions stored under `dataRoot`.
 *
 * @param {object} [options] - lookup options.
 * @param {string} [options.dataRoot] - plugin private data root.
 * @param {number} [options.limit] - maximum sessions to return.
 * @returns {Promise<Array<{conversationId: string, cwd: string|null, workspacePaths: string[], updatedAt: number}>>} sorted recent sessions.
 */
export async function listRecentSessions({ dataRoot = resolveDataRoot(), limit = 20 } = {}) {
  const root = antigravityRoot(dataRoot)
  const sessionsDir = join(root, 'sessions')
  let entries
  try {
    entries = await fs.readdir(sessionsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const path = join(sessionsDir, entry.name)
    const read = await readPrivateJson({ path, root, maxBytes: MAX_STATE_BYTES })
    if (read.missing || read.symlink || read.corrupt || read.value === null) continue
    if (typeof read.value.conversationId !== 'string' || read.value.conversationId === '') continue
    out.push({
      conversationId: read.value.conversationId,
      cwd: read.value.cwd ?? read.value.workspacePaths?.[0] ?? null,
      workspacePaths: Array.isArray(read.value.workspacePaths) ? read.value.workspacePaths : [],
      updatedAt: Number.isFinite(read.value.updatedAt) ? read.value.updatedAt : 0,
    })
  }
  out.sort((left, right) => right.updatedAt - left.updatedAt)
  return out.slice(0, Math.max(0, limit))
}

async function readActivityLines({ path, root }) {
  const lstat = await lstatOrNull(path)
  if (lstat === null) return { events: [], missing: true, symlink: false }
  if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_ACTIVITY_BYTES) {
    return { events: [], missing: false, symlink: lstat.isSymbolicLink() }
  }
  // Verify no ancestor directory inside `root` is a symlink.
  const rel = relative(resolve(root), resolve(path))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { events: [], missing: false, symlink: true }
  }
  const text = await fs.readFile(path, 'utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        Number.isSafeInteger(parsed.cursor) &&
        typeof parsed.path === 'string' &&
        typeof parsed.kind === 'string'
      ) {
        events.push({
          cursor: parsed.cursor,
          path: parsed.path,
          kind: parsed.kind,
          at: Number.isFinite(parsed.at) ? parsed.at : 0,
        })
      }
    } catch {
      // Skip partial/corrupt trailing line safely.
    }
  }
  return { events, missing: false, symlink: false }
}

async function writeLinesAtomic(path, lines) {
  const dir = dirname(path)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${Date.now()}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`)
  let handle
  try {
    handle = await fs.open(tmp, 'wx', 0o600)
    await handle.writeFile(lines.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await renameWithRetry(tmp, path)
  } catch (error) {
    await handle?.close().catch(() => {})
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  await fsyncDirectory(dir)
}

/**
 * Append cross-process graph activity events for one conversation (`search`, `read`, `write`).
 *
 * @param {object} input - event batch details.
 * @param {string} [input.dataRoot] - plugin private data root.
 * @param {string} input.conversationId - Antigravity conversation UUID.
 * @param {string[]} input.paths - vault-relative note paths.
 * @param {string} input.kind - event kind (`search` | `read` | `write` | ...).
 * @param {number} [input.at] - epoch milliseconds seam.
 * @returns {Promise<number>} highest cursor after appending.
 */
export async function appendGraphActivity({
  dataRoot = resolveDataRoot(),
  conversationId,
  paths,
  kind,
  at = Date.now(),
}) {
  if (typeof conversationId !== 'string' || conversationId.trim() === '') return 0
  if (!Array.isArray(paths) || paths.length === 0) return 0
  const root = antigravityRoot(dataRoot)
  const path = activityFilePath(dataRoot, conversationId)
  return withPrivateLock({ path, root }, async () => {
    const existing = await readActivityLines({ path, root })
    if (existing.symlink) return 0
    const events = [...existing.events]
    let cursor = events.length > 0 ? events[events.length - 1].cursor : 0
    for (const notePath of paths) {
      if (typeof notePath !== 'string' || notePath === '') continue
      cursor += 1
      events.push({ cursor, path: notePath, kind, at })
    }
    const trimmed = events.slice(-MAX_ACTIVITY_ENTRIES)
    await writeLinesAtomic(path, trimmed)
    return cursor
  })
}

/**
 * Read graph activity events with `cursor > after` for one conversation.
 *
 * @param {object} input - poll arguments.
 * @param {string} [input.dataRoot] - plugin private data root.
 * @param {string} input.conversationId - Antigravity conversation UUID.
 * @param {number} [input.after] - previously observed cursor.
 * @returns {Promise<{cursor: number, events: Array<{cursor: number, path: string, kind: string, at: number}>}>} latest cursor and unseen events.
 */
export async function readGraphActivitySince({
  dataRoot = resolveDataRoot(),
  conversationId,
  after = 0,
}) {
  if (typeof conversationId !== 'string' || conversationId.trim() === '') {
    return { cursor: 0, events: [] }
  }
  const root = antigravityRoot(dataRoot)
  const path = activityFilePath(dataRoot, conversationId)
  const { events } = await readActivityLines({ path, root })
  const latestCursor = events.length > 0 ? events[events.length - 1].cursor : 0
  const floor = Number.isSafeInteger(after) ? after : 0
  return {
    cursor: latestCursor,
    events: events.filter((event) => event.cursor > floor),
  }
}
