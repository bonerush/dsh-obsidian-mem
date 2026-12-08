// Spec §1: private, bounded persistence half of hot delivery receipts.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { continuationFor, hotCursorFor } from './hot-delivery.js'
import {
  PrivateStateError,
  ensurePrivateDirChain,
  readPrivateJson as readRawPrivateJson,
  writePrivateJsonAtomic,
} from './private-state.js'
import { vaultIdentity } from './receipts.js'
import { sha256Hex } from './routing.js'

/** Schema of the delivery state document. */
export const DELIVERY_SCHEMA = 1
/** Hard ceiling on one state file, in bytes. */
export const DELIVERY_STATE_MAX_BYTES = 128 * 1024
/** Maximum acknowledged identities one session state may hold. */
export const MAX_ACKED_IDENTITIES = 512
/** Maximum unacknowledged receipts pending at once. */
export const MAX_PENDING_RECEIPTS = 16
/** Retention window for unacknowledged preparations, in milliseconds. */
export const PENDING_RETENTION_MS = 24 * 60 * 60 * 1000
/** Receipt kinds a delivery may have. */
export const DELIVERY_KINDS = Object.freeze(['full', 'delta', 'continuation'])
/** Producer kind a session-event acknowledgement must carry. */
export const DELIVERY_PRODUCER_KIND = 'plugin:obsidian-mem'

const MAX_RECENT_ACKS = 32,
  STALE_LOCK_MS = 60 * 1000,
  DEFAULT_LOCK_TIMEOUT_MS = 2000,
  BRIEF_MARKER = '<!-- obsidian-mem:brief '
const isRec = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const symlinkError = (p, cause) =>
  new DeliveryStateError('symlink-state', `private state path walks through a symlink: ${p}`, {
    cause,
  })

/** A delivery-state file could not be trusted or written. */
export class DeliveryStateError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: Error}} [options] */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'DeliveryStateError'
    this.code = code
  }
}

/** Identity a delivery state is scoped to (`vaultHash` + `projectId`). @param {object} binding @param {{home?: string}} [options] @returns {Promise<{vaultHash: string, projectId: string}>} */
export async function privateIdentity(binding, options = {}) {
  const { vaultHash, projectId } = await vaultIdentity(binding, options)
  return { vaultHash, projectId }
}

/** Absolute path of one session's delivery state. @param {{dataRoot: string, vaultHash: string, projectId: string, sessionKey: string}} i @returns {string} */
export function deliveryStatePath({ dataRoot, vaultHash, projectId, sessionKey }) {
  if (typeof sessionKey !== 'string' || sessionKey === '')
    throw new RangeError('delivery state needs a non-blank session key')
  return join(dataRoot, 'delivery', vaultHash, projectId, `${sha256Hex(sessionKey)}.json`)
}

async function resolveTarget({ binding, dataRoot, sessionKey, home }) {
  const identity = await privateIdentity(binding, { home: home ?? homedir() })
  return {
    identity,
    path: deliveryStatePath({ dataRoot, ...identity, sessionKey }),
    root: join(dataRoot, 'delivery'),
  }
}

/** Fresh empty state for `epoch`. @param {number} epoch @returns {object} */
export const emptyDeliveryState = (epoch) => ({
  schema: DELIVERY_SCHEMA,
  epoch,
  revision: 0,
  acked: {},
  ackedRevision: {},
  pending: [],
  recentAcks: [],
  continuation: null,
  degraded: false,
})

/** Read one bounded private JSON document without following a symlink. @param {{path: string, root: string, maxBytes: number}} i @returns {Promise<{value: object|null, missing: boolean, corrupt: boolean, symlink: boolean, degraded: boolean}>} */
export async function readPrivateJson({ path, root, maxBytes }) {
  const res = (value, missing, corrupt, symlink, degraded) => ({
    value,
    missing,
    corrupt,
    symlink,
    degraded,
  })
  try {
    const val = await readRawPrivateJson(path, { root, maxBytes, allowMissingOnRead: true })
    return val === null
      ? res(null, true, false, false, false)
      : isRec(val)
        ? res(val, false, false, false, false)
        : res(null, false, true, false, true)
  } catch (e) {
    if (!(e instanceof PrivateStateError)) throw e
    if (e.code === 'state-symlink') return res(null, false, false, true, true)
    if (e.code === 'state-unreadable') throw e.cause ?? e
    return res(null, false, true, false, true)
  }
}

/** Write one private JSON document atomically under 0700 symlink-verified parents. @param {{path: string, root: string, value: unknown}} i @returns {Promise<void>} */
export async function writePrivateJson({ path, root, value }) {
  try {
    await writePrivateJsonAtomic(path, value, { root })
  } catch (e) {
    if (e instanceof PrivateStateError && e.code === 'state-symlink') throw symlinkError(path, e)
    throw e
  }
}

/** Run `work` under a short per-state exclusive lock file. @template T @param {{path: string, root: string}} i @param {() => Promise<T>} work @param {{timeoutMs?: number}} [options] @returns {Promise<T>} */
export async function withPrivateLock({ path, root }, work, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  try {
    await ensurePrivateDirChain(path, root)
  } catch (e) {
    if (e instanceof PrivateStateError && e.code === 'state-symlink') throw symlinkError(path, e)
    throw e
  }
  const lockPath = `${path}.lock`,
    deadline = Date.now() + timeoutMs
  let handle
  for (;;) {
    try {
      handle = await fs.open(lockPath, 'wx', 0o600)
      break
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e
      let stale
      try {
        stale = Date.now() - (await fs.lstat(lockPath)).mtimeMs > STALE_LOCK_MS
      } catch (err) {
        if (err?.code === 'ENOENT') stale = true
        else throw err
      }
      if (stale) {
        await fs.rm(lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline)
        throw new DeliveryStateError(
          'state-lock-timeout',
          `another session holds the delivery state lock: ${path}`,
        )
      await delay(10)
    }
  }
  try {
    return await work()
  } finally {
    await handle?.close().catch(() => {})
    await fs.rm(lockPath, { force: true }).catch(() => {})
  }
}

/** Load and normalize one session's delivery state. @param {object} input @returns {Promise<object>} */
export async function readDeliveryState(input) {
  const { epoch, now = Date.now() } = input,
    { identity, path, root } = await resolveTarget(input)
  const read = await readPrivateJson({ path, root, maxBytes: DELIVERY_STATE_MAX_BYTES })
  const base = {
    ...identity,
    path,
    corrupt: read.corrupt,
    symlink: read.symlink,
    degraded: read.degraded,
    pruned: 0,
  }
  if (read.symlink || read.corrupt || read.missing)
    return { ...base, state: emptyDeliveryState(epoch) }
  const v = read.value
  if (v.schema !== DELIVERY_SCHEMA || !Number.isSafeInteger(v.epoch))
    return { ...base, corrupt: true, degraded: true, state: emptyDeliveryState(epoch) }
  if (v.epoch !== epoch) return { ...base, state: emptyDeliveryState(epoch) }
  const state = normalizeState(v, epoch, now)
  return { ...base, state, pruned: state.prunedTally, degraded: base.degraded || state.degraded }
}

function normalizeState(v, epoch, now) {
  const st = emptyDeliveryState(epoch)
  st.degraded = v.degraded === true
  st.revision = Number.isSafeInteger(v.revision) ? v.revision : 0
  const acked = isRec(v.acked) ? v.acked : {},
    revs = isRec(v.ackedRevision) ? v.ackedRevision : {}
  for (const [id, ver] of Object.entries(acked)) {
    if (typeof id === 'string' && typeof ver === 'string') {
      st.acked[id] = ver
      st.ackedRevision[id] = Number.isSafeInteger(revs[id]) ? revs[id] : 0
    }
  }
  trimAcked(st)
  let pruned = 0
  for (const r of Array.isArray(v.pending) ? v.pending : []) {
    if (
      !r ||
      typeof r !== 'object' ||
      typeof r.id !== 'string' ||
      typeof r.messageHash !== 'string' ||
      typeof r.generation !== 'string' ||
      !Number.isSafeInteger(r.revision) ||
      !Number.isSafeInteger(r.at) ||
      !DELIVERY_KINDS.includes(r.kind) ||
      !Array.isArray(r.emitted) ||
      !Array.isArray(r.removed)
    )
      continue
    if (now - r.at > PENDING_RETENTION_MS) {
      pruned += 1
      continue
    }
    st.pending.push(r)
  }
  st.prunedTally = pruned
  while (st.pending.length > MAX_PENDING_RECEIPTS) {
    st.pending.shift()
    st.degraded = true
  }
  const c = v.continuation
  if (
    c &&
    typeof c === 'object' &&
    typeof c.generation === 'string' &&
    Number.isSafeInteger(c.offset) &&
    Number.isSafeInteger(c.candidates)
  ) {
    // Must stay false until host insertion of the creating full message is observed.
    st.continuation = {
      generation: c.generation,
      offset: c.offset,
      candidates: c.candidates,
      prepared: Number.isSafeInteger(c.prepared) ? c.prepared : 0,
      acked: Number.isSafeInteger(c.acked) ? c.acked : 0,
      acknowledged: c.acknowledged === true,
      lastTurn: Number.isSafeInteger(c.lastTurn) ? c.lastTurn : null,
    }
  }
  if (Array.isArray(v.recentAcks))
    st.recentAcks = v.recentAcks.filter((h) => typeof h === 'string').slice(-MAX_RECENT_ACKS)
  return st
}

function trimAcked(st) {
  const ids = Object.keys(st.acked)
  if (ids.length <= MAX_ACKED_IDENTITIES) return
  ids.sort((a, b) => st.ackedRevision[a] - st.ackedRevision[b])
  for (const id of ids.slice(0, ids.length - MAX_ACKED_IDENTITIES)) {
    delete st.acked[id]
    delete st.ackedRevision[id]
  }
  st.degraded = true
}

function recordPending(st, opts) {
  st.revision += 1
  const r = {
    id: randomUUID(),
    revision: st.revision,
    messageHash: sha256Hex(opts.text),
    kind: opts.kind,
    generation: opts.generation,
    at: opts.now,
    turn: opts.turn,
    emitted: opts.emitted.map((u) => ({ id: u.id, version: u.version })),
    removed: (opts.removed ?? []).map((u) => ({ id: u.id, previousVersion: u.previousVersion })),
    rotation: opts.rotation ?? null,
    offset: opts.offset ?? null,
    ...(opts.extra ?? {}),
  }
  st.pending.push(r)
  if (st.pending.length > MAX_PENDING_RECEIPTS) {
    st.pending.shift()
    st.degraded = true
  }
  return r
}

async function lockedUpdate(input, fn) {
  const target = await resolveTarget(input)
  const { path, root } = target,
    now = input.now ?? Date.now()
  return withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: DELIVERY_STATE_MAX_BYTES })
    const v = read.value
    const invalid =
      read.symlink ||
      read.corrupt ||
      read.missing ||
      v.schema !== DELIVERY_SCHEMA ||
      !Number.isSafeInteger(v.epoch) ||
      v.epoch !== input.epoch
    const st = invalid ? emptyDeliveryState(input.epoch) : normalizeState(v, input.epoch, now)
    const degraded =
      read.symlink || read.corrupt ? true : invalid ? read.degraded : read.degraded || st.degraded
    return fn(target, st, degraded, now)
  })
}

/** Persist one prepared receipt before host insertion and return the continuation plan. @param {object} input @returns {Promise<object>} */
export async function prepareDeliveryReceipt(input) {
  const {
    kind,
    generation,
    text,
    emitted = [],
    removed = [],
    rotation = null,
    candidates = null,
    turn = null,
  } = input
  if (!DELIVERY_KINDS.includes(kind)) throw new RangeError(`unknown delivery kind: ${String(kind)}`)
  return lockedUpdate(input, async ({ identity, path, root }, st, baseDeg, now) => {
    let continuation = { available: false, reason: 'not-offered', cursor: null }
    if (kind === 'full' && Number.isSafeInteger(candidates)) {
      if (
        !st.continuation ||
        st.continuation.generation !== generation ||
        st.continuation.acknowledged !== true
      ) {
        // Rebase unacknowledged continuation offset/counters onto this full message prefix.
        st.continuation = {
          generation,
          projectId: identity.projectId,
          offset: emitted.length,
          candidates,
          prepared: 0,
          acked: 0,
          acknowledged: false,
          lastTurn: null,
        }
      } else Object.assign(st.continuation, { candidates, projectId: identity.projectId })
      continuation = continuationDecision(st.continuation, turn)
    }
    const receipt = recordPending(st, {
      kind,
      generation,
      text,
      emitted,
      removed,
      rotation,
      now,
      turn,
    })
    await writePrivateJson({ path, root, value: st })
    return {
      receipt: { ...receipt, pending: true },
      continuation,
      state: st,
      degraded: baseDeg || st.degraded,
      vaultHash: identity.vaultHash,
      path,
    }
  })
}

/** Persist one continuation receipt for an unfinished full generation. @param {object} input @returns {Promise<object>} */
export async function prepareContinuationReceipt(input) {
  const { generation, text, emitted, turn } = input
  return lockedUpdate(input, async ({ identity, path, root }, st, baseDeg, now) => {
    const plan = st.continuation
    const reply = (stale, receipt, continuation) => ({
      stale,
      receipt,
      continuation,
      state: st,
      degraded: baseDeg || st.degraded,
      vaultHash: identity.vaultHash,
      path,
    })
    if (!plan || plan.generation !== generation)
      return reply(true, null, { available: false, reason: 'stale', cursor: null })
    if (plan.acknowledged !== true)
      return reply(false, null, {
        available: false,
        reason: 'unacknowledged',
        cursor: null,
        acknowledged: false,
      })
    plan.projectId = identity.projectId
    const retry = st.pending.some(
      (p) => p.kind === 'continuation' && p.generation === generation && p.offset === plan.offset,
    )
    const dec = continuationFor({
      candidates: plan.candidates,
      offset: plan.offset,
      attempts: plan.prepared,
      turn,
      lastTurn: plan.lastTurn,
    })
    if (!dec.available) return reply(false, null, { ...dec, cursor: null })
    const receipt = recordPending(st, {
      kind: 'continuation',
      generation,
      text,
      emitted,
      now,
      turn,
      offset: plan.offset,
      extra: { counted: !retry },
    })
    if (!retry) plan.prepared += 1
    plan.lastTurn = turn
    await writePrivateJson({ path, root, value: st })
    return reply(false, { ...receipt, pending: true }, continuationDecision(plan, turn))
  })
}

/** Acknowledge one observed host insertion when backed by a trusted proof. @param {object} input @returns {Promise<object>} */
export async function ackDelivery(input) {
  const { messageHash, proof, producerKind = DELIVERY_PRODUCER_KIND } = input
  if (
    !isRec(proof) ||
    proof.verified !== true ||
    (proof.kind !== 'transcript' &&
      (proof.kind !== 'session-event' || proof.sourceKind !== producerKind))
  ) {
    return { acknowledged: false, duplicate: false, conflict: true, reason: 'untrusted-proof' }
  }
  return lockedUpdate(input, async ({ path, root }, st, baseDeg) => {
    const index = st.pending.findIndex((r) => r.messageHash === messageHash)
    if (index === -1) {
      return st.recentAcks.includes(messageHash)
        ? { acknowledged: false, duplicate: true, conflict: false, reason: 'duplicate' }
        : { acknowledged: false, duplicate: false, conflict: true, reason: 'unknown-receipt' }
    }
    const receipt = st.pending[index]
    const fresher = (id) =>
      st.ackedRevision[id] !== undefined && st.ackedRevision[id] > receipt.revision
    for (const u of receipt.emitted) {
      if (typeof u?.id === 'string' && typeof u?.version === 'string' && !fresher(u.id)) {
        st.acked[u.id] = u.version
        st.ackedRevision[u.id] = receipt.revision
      }
    }
    for (const u of receipt.removed) {
      if (typeof u?.id === 'string' && st.acked[u.id] === u.previousVersion && !fresher(u.id)) {
        delete st.acked[u.id]
        delete st.ackedRevision[u.id]
      }
    }
    let continuationAdvanced = false,
      continuationAcknowledged = false
    const plan = st.continuation
    if (
      receipt.kind === 'continuation' &&
      plan &&
      plan.generation === receipt.generation &&
      plan.offset === receipt.offset
    ) {
      plan.offset += receipt.emitted.length
      plan.acked += 1
      continuationAdvanced = true
    }
    if (
      receipt.kind === 'full' &&
      plan &&
      plan.generation === receipt.generation &&
      plan.acknowledged !== true
    ) {
      Object.assign(plan, {
        acknowledged: true,
        offset: receipt.emitted.length,
        prepared: 0,
        acked: 0,
        lastTurn: null,
      })
      continuationAcknowledged = true
    }
    st.pending.splice(index, 1)
    st.recentAcks.push(messageHash)
    if (st.recentAcks.length > MAX_RECENT_ACKS) st.recentAcks.shift()
    trimAcked(st)
    await writePrivateJson({ path, root, value: st })
    return {
      acknowledged: true,
      duplicate: false,
      conflict: false,
      receipt,
      rotation: receipt.rotation ?? null,
      continuationAdvanced,
      continuationAcknowledged,
      continuation:
        plan === null
          ? null
          : { ...continuationDecision(plan, 0), acknowledged: plan.acknowledged === true },
      degraded: baseDeg || st.degraded,
      state: st,
    }
  })
}

/** Pending message hashes of one session. @param {object} input @returns {Promise<{hashes: string[], vaultHash: string, path: string}>} */
export async function pendingDeliveryHashes(input) {
  const read = await readDeliveryState(input)
  return {
    hashes: read.state.pending.map((r) => r.messageHash),
    vaultHash: read.vaultHash,
    path: read.path,
  }
}

/** Message hashes of structured developer injections in a bounded Codex rollout transcript. @param {string} transcript @returns {Set<string>} */
export function transcriptDeliveryHashes(transcript) {
  const hashes = new Set()
  if (typeof transcript !== 'string' || transcript === '') return hashes
  const walk = (n) => {
    if (Array.isArray(n)) {
      for (const x of n) walk(x)
      return
    }
    if (!n || typeof n !== 'object') return
    if (n.role === 'developer' && Array.isArray(n.content)) {
      for (const p of n.content) {
        if (
          p &&
          typeof p === 'object' &&
          p.type === 'input_text' &&
          typeof p.text === 'string' &&
          p.text.startsWith(BRIEF_MARKER)
        ) {
          hashes.add(sha256Hex(p.text))
        }
      }
    }
    for (const v of Object.values(n)) walk(v)
  }
  for (const line of transcript.split('\n'))
    if (line.trim() !== '')
      try {
        walk(JSON.parse(line))
      } catch {
        /* ignore */
      }
  return hashes
}

/** Reconcile a Codex rollout's structured injections against pending receipts. @param {object} input @returns {Promise<{reconciled: object[], truncated: boolean}>} */
export async function reconcileTranscript(input) {
  const {
    transcript,
    truncated = false,
    proofKind = 'transcript',
    producerKind = DELIVERY_PRODUCER_KIND,
    now = Date.now(),
  } = input
  if (truncated) return { reconciled: [], truncated: true }
  const observed = transcriptDeliveryHashes(transcript)
  if (observed.size === 0) return { reconciled: [], truncated: false }
  const pending = await pendingDeliveryHashes({ ...input, now }),
    reconciled = []
  for (const hash of pending.hashes) {
    if (!observed.has(hash)) continue
    const acked = await ackDelivery({
      ...input,
      messageHash: hash,
      proof: { kind: proofKind, verified: true },
      producerKind,
      now,
    })
    if (acked.acknowledged) reconciled.push({ messageHash: hash, receipt: acked.receipt })
  }
  return { reconciled, truncated: false }
}

function continuationDecision(plan, turn) {
  const dec = continuationFor({
    candidates: plan.candidates,
    offset: plan.offset,
    attempts: plan.prepared,
    turn: Number.isSafeInteger(turn) ? turn : 0,
    lastTurn: plan.lastTurn,
  })
  if (!dec.available) return { ...dec, cursor: null, acknowledged: plan.acknowledged === true }
  const pid = typeof plan.projectId === 'string' && plan.projectId !== '' ? plan.projectId : null
  return {
    ...dec,
    acknowledged: plan.acknowledged === true,
    cursor:
      pid === null
        ? null
        : hotCursorFor({ projectId: pid, sourceHash: plan.generation, offset: plan.offset }),
  }
}

/** Current stored delivery epoch, or 0 when absent/unreadable. @param {object} input @returns {Promise<number>} */
export async function deliveryStateEpoch(input) {
  const { path, root } = await resolveTarget(input)
  const v = (await readPrivateJson({ path, root, maxBytes: DELIVERY_STATE_MAX_BYTES })).value
  return v !== null && Number.isSafeInteger(v.epoch) && v.epoch > 0 ? v.epoch : 0
}

/** Drop one preparation whose message was deliberately not emitted. @param {object} input @returns {Promise<{discarded: boolean}>} */
export async function discardDeliveryReceipt(input) {
  if (typeof input.messageHash !== 'string' || input.messageHash === '') return { discarded: false }
  return lockedUpdate(input, async ({ path, root }, st) => {
    const idx = st.pending.findIndex((r) => r.messageHash === input.messageHash)
    if (idx === -1) return { discarded: false }
    const [r] = st.pending.splice(idx, 1),
      plan = st.continuation
    if (plan && plan.generation === r.generation) {
      if (r.kind === 'full' && plan.acknowledged !== true) st.continuation = null
      if (r.kind === 'continuation' && r.counted === true && plan.offset === r.offset)
        plan.prepared = Math.max(0, plan.prepared - 1)
    }
    await writePrivateJson({ path, root, value: st })
    return { discarded: true }
  })
}
