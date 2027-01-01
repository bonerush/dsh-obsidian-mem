// @ts-check
import { promises as fs } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

import {
  JSONL_ACTIVITY_LIMIT,
  JSONL_ACTIVITY_MAX_BYTES,
  appendJsonlActivity,
  readJsonlActivitySince,
} from '../adapters/activity-store.mjs'
import { readPrivateJson, withPrivateLock, writePrivateJson } from '../lib/delivery-state.js'
import { FailureStreak } from '../lib/failure-streak.js'
import { resolveDataRoot } from '../lib/paths.js'
import { sha256Hex } from '../lib/routing.js'

const SESSION_SCHEMA = 1
const ACTIVE_SCHEMA = 1
const MAX_STATE_BYTES = 128 * 1024
const MAX_ACTIVE_BYTES = 128 * 1024
const MAX_SEEN_PATHS = 512
const MAX_ACTIVE_WORKSPACES = 64
const STRING_FIELDS = [
  'recallScope',
  'captureSeen',
  'captureWitness',
  'transcriptPath',
  'artifactDirectoryPath',
  'modelName',
  'lastUserTurnKey',
  'lastUserPrompt',
]
const BOOL_FIELDS = [
  'recallOptOut',
  'captureOptOut',
  'briefInjected',
  'bindHintShown',
  'lintHintSent',
  'curationRan',
  'missNoticed',
]
const PATCH_TEXT_FIELDS = ['cwd', 'transcriptPath', 'artifactDirectoryPath', 'modelName']
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
const validRead = (r) => !r.missing && !r.symlink && !r.corrupt && r.value !== null

export function antigravityRoot(dataRoot = resolveDataRoot()) {
  return join(dataRoot, 'antigravity')
}

function assertConversationId(conversationId) {
  if (!nonBlank(conversationId)) throw new RangeError('conversationId must be a non-blank string')
}

function sessionFilePath(dataRoot, conversationId) {
  assertConversationId(conversationId)
  return join(antigravityRoot(dataRoot), 'sessions', `${sha256Hex(conversationId)}.json`)
}

function activityFilePath(dataRoot, conversationId) {
  assertConversationId(conversationId)
  return join(antigravityRoot(dataRoot), 'activity', `${sha256Hex(conversationId)}.jsonl`)
}

function isSameOrNestedPath(child, root) {
  const rel = relative(resolve(root), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function normalizeStringList(values, limit = Infinity) {
  if (!Array.isArray(values)) return []
  const seen = new Set()
  /** @type {string[]} */
  const out = []
  for (const item of values) {
    if (!nonBlank(item) || seen.has(item)) continue
    seen.add(item)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

export function emptyConversationState(conversationId, now = Date.now()) {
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
    recallState: null,
    recallScope: null,
    captureSeen: null,
    captureWitness: null,
    lastUserTurnKey: null,
    userPositionFloor: -1,
    pendingUserTurns: 0,
    lastUserPrompt: null,
    recallOptOut: false,
    captureOptOut: false,
    usageProof: null,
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
    events: null,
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
  if (!isObj(raw)) return base
  const workspacePaths = normalizeStringList(raw.workspacePaths, 32)
  const out = {
    ...base,
    workspacePaths,
    cwd: nonBlank(raw.cwd) ? raw.cwd : (workspacePaths[0] ?? null),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    seenPaths: normalizeStringList(raw.seenPaths, MAX_SEEN_PATHS),
    recallState: isObj(raw.recallState) ? raw.recallState : null,
    userPositionFloor: Number.isSafeInteger(raw.userPositionFloor) ? raw.userPositionFloor : -1,
    pendingUserTurns: Number.isSafeInteger(raw.pendingUserTurns) ? raw.pendingUserTurns : 0,
    lastCapturedStepIndex: Number.isSafeInteger(raw.lastCapturedStepIndex)
      ? raw.lastCapturedStepIndex
      : -1,
    lastCompactionStepIndex: Number.isSafeInteger(raw.lastCompactionStepIndex)
      ? raw.lastCompactionStepIndex
      : -1,
    briefEpoch: Number.isSafeInteger(raw.briefEpoch) && raw.briefEpoch >= 1 ? raw.briefEpoch : 1,
    turnCount: Number.isSafeInteger(raw.turnCount) && raw.turnCount >= 0 ? raw.turnCount : 0,
    usageProof: isObj(raw.usageProof) ? raw.usageProof : null,
    events: isObj(raw.events) ? raw.events : null,
    pendingFailureHint: isObj(raw.pendingFailureHint) ? raw.pendingFailureHint : null,
    failureStreak: isObj(raw.failureStreak) ? raw.failureStreak : base.failureStreak,
  }
  for (const k of STRING_FIELDS) out[k] = typeof raw[k] === 'string' ? raw[k] : null
  for (const k of BOOL_FIELDS) out[k] = raw[k] === true
  return out
}

export function serializeFailureStreak(streak) {
  if (!(streak instanceof FailureStreak)) return emptyConversationState('tmp').failureStreak
  return {
    hard: Number.isSafeInteger(streak.hard) ? streak.hard : 0,
    soft: Number.isSafeInteger(streak.soft) ? streak.soft : 0,
    softStep: Number.isSafeInteger(streak.softStep) ? streak.softStep : null,
    softTurn: Number.isSafeInteger(streak.softTurn) ? streak.softTurn : null,
    tools: [...streak.tools].filter((i) => typeof i === 'string').slice(0, 32),
    kinds: [...streak.kinds].filter((i) => typeof i === 'string').slice(0, 32),
    triggered: streak.triggered === true,
    names: [...streak.names.entries()].slice(-64),
  }
}

export function hydrateFailureStreak(snapshot) {
  const streak = new FailureStreak()
  if (!isObj(snapshot)) return streak
  const raw = /** @type {Record<string, any>} */ (snapshot)
  streak.hard = Number.isSafeInteger(raw.hard) && raw.hard >= 0 ? raw.hard : 0
  streak.soft = Number.isSafeInteger(raw.soft) && raw.soft >= 0 ? raw.soft : 0
  streak.softStep = Number.isSafeInteger(raw.softStep) ? raw.softStep : null
  streak.softTurn = Number.isSafeInteger(raw.softTurn) ? raw.softTurn : null
  streak.triggered = raw.triggered === true
  for (const tool of Array.isArray(raw.tools) ? raw.tools : []) {
    if (typeof tool === 'string' && tool !== '') streak.tools.add(tool)
  }
  for (const kind of Array.isArray(raw.kinds) ? raw.kinds : []) {
    if (typeof kind === 'string' && kind !== '') streak.kinds.add(kind)
  }
  for (const pair of Array.isArray(raw.names) ? raw.names : []) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') {
      streak.names.set(pair[0], pair[1])
    }
  }
  return streak
}

/** @param {{ dataRoot?: string, conversationId: string }} input @returns {Promise<object>} */
export async function readConversationState({ dataRoot = resolveDataRoot(), conversationId }) {
  const root = antigravityRoot(dataRoot)
  const read = await readPrivateJson({
    path: sessionFilePath(dataRoot, conversationId),
    root,
    maxBytes: MAX_STATE_BYTES,
  })
  return validRead(read)
    ? normalizeConversationState(read.value, conversationId)
    : emptyConversationState(conversationId, 0)
}

// A veto needs no workspace grant. In particular a missing cwd must not
// promote the last active directory or touch the workspace routing index.
export async function revokeConversationRecall(
  dataRoot,
  conversationId,
  refused = false,
  declinesStorage = false,
) {
  if (!conversationId) return
  const root = antigravityRoot(dataRoot)
  const path = sessionFilePath(dataRoot, conversationId)
  if (!refused && !declinesStorage) {
    const state = await readConversationState({ dataRoot, conversationId })
    if (!state.events && !state.usageProof && !state.captureWitness) return
  }
  await withPrivateLock({ path, root }, async () => {
    const cur = await readConversationState({ dataRoot, conversationId })
    cur.usageProof = null
    cur.captureWitness = null
    if (declinesStorage)
      Object.assign(cur, { captureOptOut: true, pendingFailureHint: null, failureStreak: null })
    cur.events = null
    if (refused)
      Object.assign(cur, {
        recallOptOut: true,
        lastUserPrompt: null,
        pendingFailureHint: null,
        failureStreak: null,
      })
    await writePrivateJson({ path, root, value: cur })
  })
}

async function touchActiveIndex({ dataRoot, state }) {
  const root = antigravityRoot(dataRoot)
  const path = join(root, 'active.json')
  await withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: MAX_ACTIVE_BYTES })
    const current =
      validRead(read) && read.value?.schema === ACTIVE_SCHEMA
        ? read.value
        : { schema: ACTIVE_SCHEMA, updatedAt: 0, latest: null, byWorkspace: {} }
    const summary = {
      conversationId: state.conversationId,
      cwd: state.cwd,
      workspacePaths: state.workspacePaths,
      transcriptPath: state.transcriptPath,
      updatedAt: state.updatedAt,
    }
    const byWorkspace = isObj(current.byWorkspace) ? { ...current.byWorkspace } : {}
    const workspaceKeys = normalizeStringList(
      [state.cwd, ...(state.workspacePaths ?? [])].map((w) => (nonBlank(w) ? resolve(w) : null)),
    )
    for (const key of workspaceKeys) byWorkspace[key] = summary
    const boundedWorkspaces = Object.fromEntries(
      Object.entries(byWorkspace)
        .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
        .slice(0, MAX_ACTIVE_WORKSPACES),
    )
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
 * @param {{ dataRoot?: string, conversationId: string, workspacePaths?: string[], cwd?: string|null, transcriptPath?: string|null, artifactDirectoryPath?: string|null, modelName?: string|null, recallScope?: string, now?: number, update?: (state: object) => object|Promise<object> }} input
 * @returns {Promise<object>}
 */
export async function updateConversationState({
  dataRoot = resolveDataRoot(),
  conversationId,
  workspacePaths = undefined,
  cwd = undefined,
  transcriptPath = undefined,
  artifactDirectoryPath = undefined,
  modelName = undefined,
  recallScope = undefined,
  now = Date.now(),
  update = undefined,
}) {
  const root = antigravityRoot(dataRoot)
  const path = sessionFilePath(dataRoot, conversationId)
  const patches = /** @type {Record<string, unknown>} */ ({
    cwd,
    transcriptPath,
    artifactDirectoryPath,
    modelName,
  })
  const committed = await withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: MAX_STATE_BYTES })
    let next = validRead(read)
      ? normalizeConversationState(read.value, conversationId)
      : emptyConversationState(conversationId, now)
    // A conversation can move between workspaces, or be rebound at the same cwd.
    // Clear old hints and query context under the same lock as the incoming event.
    if (recallScope !== undefined && recallScope !== next.recallScope) {
      const previous = next
      next = emptyConversationState(conversationId, now)
      next.recallScope = recallScope
      next.recallOptOut = previous.recallOptOut
      next.captureOptOut = previous.captureOptOut
      next.lastCapturedStepIndex = previous.lastCapturedStepIndex
      // Remember a stale transcript position across a move, never its grant.
      next.captureSeen = previous.captureSeen
      if (previous.recallScope === null && previous.cwd === cwd)
        next.transcriptPath = previous.transcriptPath
    }
    if (Array.isArray(workspacePaths) && workspacePaths.length > 0) {
      next.workspacePaths = normalizeStringList(workspacePaths, 32)
      if (!next.cwd && cwd == null) next.cwd = next.workspacePaths[0]
    }
    if (nonBlank(cwd) && cwd !== next.cwd) next.usageProof = null
    for (const k of PATCH_TEXT_FIELDS) if (nonBlank(patches[k])) next[k] = patches[k]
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
  if (committed.cwd || (committed.workspacePaths?.length ?? 0) > 0)
    await touchActiveIndex({ dataRoot, state: committed })
  return committed
}

export async function findSessionCwd(dataRoot, conversationId) {
  if (!nonBlank(conversationId)) return null
  const state = await readConversationState({ dataRoot, conversationId })
  return state.cwd ?? state.workspacePaths[0] ?? null
}

/**
 * @param {{ dataRoot?: string, workspacePath?: string|null }} [options]
 * @returns {Promise<{conversationId: string, cwd: string|null, workspacePaths: string[], transcriptPath: string|null, updatedAt: number}|null>}
 */
export async function readActiveSession({
  dataRoot = resolveDataRoot(),
  workspacePath = null,
} = {}) {
  const root = antigravityRoot(dataRoot)
  const read = await readPrivateJson({
    path: join(root, 'active.json'),
    root,
    maxBytes: MAX_ACTIVE_BYTES,
  })
  if (!validRead(read)) return null
  const key = nonBlank(workspacePath) ? resolve(/** @type {string} */ (workspacePath)) : null
  if (key !== null) {
    const match = read.value.byWorkspace?.[key]
    if (match && typeof match.conversationId === 'string') return match
    const candidates = Object.entries(read.value.byWorkspace ?? {})
      .filter(([rootKey]) => isSameOrNestedPath(key, rootKey))
      .sort((a, b) => resolve(b[0]).length - resolve(a[0]).length)
    return candidates.length > 0 && typeof candidates[0][1]?.conversationId === 'string'
      ? candidates[0][1]
      : null
  }
  const latest = read.value.latest
  return latest && typeof latest.conversationId === 'string' ? latest : null
}

/**
 * @param {{ dataRoot?: string, limit?: number }} [options]
 * @returns {Promise<Array<{conversationId: string, cwd: string|null, workspacePaths: string[], updatedAt: number}>>}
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
    const read = await readPrivateJson({
      path: join(sessionsDir, entry.name),
      root,
      maxBytes: MAX_STATE_BYTES,
    })
    if (
      !validRead(read) ||
      typeof read.value.conversationId !== 'string' ||
      read.value.conversationId === ''
    )
      continue
    out.push({
      conversationId: read.value.conversationId,
      cwd: read.value.cwd ?? read.value.workspacePaths?.[0] ?? null,
      workspacePaths: Array.isArray(read.value.workspacePaths) ? read.value.workspacePaths : [],
      updatedAt: Number.isFinite(read.value.updatedAt) ? read.value.updatedAt : 0,
    })
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, limit))
}

export async function appendGraphActivity({
  dataRoot = resolveDataRoot(),
  conversationId,
  paths,
  kind,
  at = Date.now(),
}) {
  if (!nonBlank(conversationId) || !Array.isArray(paths) || paths.length === 0) return 0
  return appendJsonlActivity({
    root: antigravityRoot(dataRoot),
    path: activityFilePath(dataRoot, conversationId),
    paths,
    kind,
    at,
    maxBytes: JSONL_ACTIVITY_MAX_BYTES,
    maxEntries: JSONL_ACTIVITY_LIMIT,
  })
}

/**
 * @param {{ dataRoot?: string, conversationId: string, after?: number }} input
 * @returns {Promise<{cursor: number, events: Array<{cursor: number, path: string, kind: string, at: number}>}>}
 */
export async function readGraphActivitySince({
  dataRoot = resolveDataRoot(),
  conversationId,
  after = 0,
}) {
  if (!nonBlank(conversationId)) return { cursor: 0, events: [] }
  return readJsonlActivitySince({
    root: antigravityRoot(dataRoot),
    path: activityFilePath(dataRoot, conversationId),
    after,
    maxBytes: JSONL_ACTIVITY_MAX_BYTES,
  })
}
