import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { fsyncDirectory, lstatOrNull, readTextOrNull, renameWithRetry } from './fs-atomic.js'
import { parseNote } from './frontmatter.js'
import { resolveDataRoot, resolveVaultFile } from './paths.js'
import { isUuidV4 } from './pointer.js'
import {
  appendLogEntry,
  failureRecordPath,
  LOG_RELATIVE_PATH,
  makeReceipt,
  readReceiptRecord,
  receiptStorePath,
  renderLogEntry,
  vaultIdentity,
  writeJsonAtomic,
  writeReceiptRecord,
} from './receipts.js'

export const TRANSACTION_SCHEMA = 1
// A legacy worker must leave an interrupted area write for a reader that
// understands its receipt destination, even when the project ID looks valid.
const AREA_TRANSACTION_SCHEMA = 2
const knownSchema = (schema) => schema === TRANSACTION_SCHEMA || schema === AREA_TRANSACTION_SCHEMA
const INDEX_ONLY = Symbol('index-only')

// 3.6 scans every *.json in the journal and must stop on a live area write.
// Once both the vault commit point and the private receipt are durable, the
// remaining reminder concerns only the new index. Keep it out of that scan.
const canRetire = (manifest) =>
  manifest.schema === AREA_TRANSACTION_SCHEMA &&
  manifest.state === 'committed' &&
  manifest.steps?.receipted === true &&
  manifest.steps?.stored === true

export const DEFAULT_LOCK_TIMEOUT_MS = 15_000

export const DEFAULT_LOCK_POLL_MS = 20

const DEFAULT_IO = Object.freeze({ lstat: fs.lstat, readFile: fs.readFile, link: fs.link })
const LINK_UNSUPPORTED_CODES = new Set([
  'EPERM',
  'EACCES',
  'EOPNOTSUPP',
  'ENOTSUP',
  'EXDEV',
  'ENOSYS',
])
const TRANSIENT_READ_CODES = new Set([
  'EDEADLK',
  'EBUSY',
  'EAGAIN',
  'EIO',
  'ETIMEDOUT',
  'EINTR',
  'ENOTCONN',
  'EHOSTDOWN',
  'ESTALE',
])
const ACTIVE_LOCKS = new Map()
const HISTORY_ROOT = '_meta/.history'
const TX_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const VAULT_HASH_PATTERN = /^[0-9a-f]{64}$/
const FAULT_NAMES = [
  'new-note',
  'old-status',
  'moc',
  'publish',
  'receipt',
  'receipt-store',
  'index-notify',
]
const PUBLISHED_STATES = new Set(['written', 'restored', 'quarantined', 'conflict'])
const RESIDENT_FILE_MAX_BYTES = 512

export class TransactionError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'TransactionError'
    this.code = code
    if (options.report !== undefined) this.report = options.report
    if (options.details !== undefined) this.details = options.details
  }
}

class InjectedCrash extends TransactionError {
  constructor(when) {
    super('injected-failure', `failAfter:${when} interrupted the transaction`)
    this.name = 'InjectedCrash'
    this.injected = true
    this.when = when
  }
}

const fail = (code, message, options) => {
  throw new TransactionError(code, message, options)
}

export const newTransactionId = () => `tx-${randomUUID()}`

function parseLockOptions(options = {}) {
  const {
    dataRoot = resolveDataRoot(),
    notifyIndex,
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    pollMs = DEFAULT_LOCK_POLL_MS,
    io,
    home,
  } = options
  if (typeof dataRoot !== 'string' || !dataRoot)
    throw new RangeError('dataRoot must be a non-blank path')
  if (notifyIndex != null && typeof notifyIndex !== 'function') {
    throw new RangeError('notifyIndex must be a function')
  }
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 0) {
    throw new RangeError('lockTimeoutMs must be a non-negative integer')
  }
  if (!Number.isInteger(pollMs) || pollMs <= 0) {
    throw new RangeError('pollMs must be a positive integer')
  }
  return { dataRoot, notifyIndex, lockTimeoutMs, pollMs, io, home }
}

export async function runTransaction(binding, request, options = {}) {
  const { dataRoot, notifyIndex, lockTimeoutMs, pollMs, io, home } = parseLockOptions(options)
  const identity = await vaultIdentity(binding, { home })
  if (!identity.vaultExists)
    fail('vault-missing', `the vault at ${identity.vaultRoot} does not exist`)
  const plan = normalizeRequest(request)
  const fault = normalizeFault(options.failAfter, plan)
  const lock = await acquireLock({ identity, dataRoot, txId: plan.txId, lockTimeoutMs, pollMs, io })
  let simulatedCrash = false
  try {
    const recovery = await reconcile(identity, dataRoot, { io, notifyIndex })
    if (recovery.unresolved.length > 0) {
      fail(
        'recovery-required',
        `unresolved transaction(s) must be repaired before automatic writes resume: ${recovery.unresolved.map((e) => e.txId).join(', ')}`,
        { report: recovery },
      )
    }
    await binding.checkTarget?.(identity)
    if (plan.idempotencyKey !== null || identity.areaId) {
      const stored = await readReceiptRecord(
        receiptStorePath(dataRoot, identity.vaultHash, identity, plan.idempotencyKey ?? plan.txId),
        dataRoot,
      )
      if (stored !== null && plan.idempotencyKey === null)
        fail('txid-in-use', 'The transaction already has a stored receipt')
      if (stored !== null) return stored
    }
    if (
      (await readManifestRecord(manifestPath(dataRoot, identity.vaultHash, plan.txId))) !== null
    ) {
      fail('txid-in-use', `transaction ${plan.txId} already has a manifest for this vault`)
    }
    if ((await lstatOrNull(join(identity.vaultRoot, HISTORY_ROOT, plan.txId))) !== null) {
      fail(
        'txid-in-use',
        `transaction ${plan.txId} already left history in ${HISTORY_ROOT}/${plan.txId}`,
      )
    }
    // A competing writer can claim a preassigned ID or add a backlink while
    // this request waits. Recheck only once a same-key retry has been ruled out.
    await plan.checkUnderLock?.()
    const manifest = await buildManifest(identity, plan, {
      io,
      prepareDirectory: binding.prepareDirectory,
    })
    await writeManifest(manifest, dataRoot)
    try {
      await stage(manifest, identity)
    } catch (error) {
      await discard(manifest, identity, dataRoot)
      throw error
    }
    manifest.state = 'prepared'
    manifest.steps.prepared = true
    await writeManifest(manifest, dataRoot)
    try {
      await applyTargets(manifest, identity, dataRoot, { io, fault })
    } catch (error) {
      if (error instanceof InjectedCrash) {
        simulatedCrash = true
        throw error
      }
      try {
        await rollback(manifest, identity, dataRoot, { io, reason: error.code ?? 'apply-failed' })
      } catch (rollbackError) {
        fail(
          'rollback-failed',
          `transaction ${manifest.txId} failed (${error.code ?? error.message}) and its rollback also failed (${rollbackError.code ?? rollbackError.message}); recovery will retry`,
          { cause: rollbackError, details: { failureCode: error.code ?? 'apply-failed' } },
        )
      }
      throw error
    }
    manifest.state = 'committed'
    await writeManifest(manifest, dataRoot)
    if (fault.afterReceiptCommit) {
      simulatedCrash = true
      throw new InjectedCrash('receipt-store')
    }
    await pruneLogSnapshot(manifest, identity).catch(() => {})
    if (fault.beforeIndexNotify) {
      simulatedCrash = true
      throw new InjectedCrash('index-notify')
    }
    manifest.receipt.result.index = await settleIndexNotification(
      manifest,
      identity,
      dataRoot,
      notifyIndex,
    )
    return manifest.receipt
  } finally {
    if (simulatedCrash) ACTIVE_LOCKS.delete(lock.path)
    else await releaseLock(lock)
  }
}

async function applyTargets(manifest, identity, dataRoot, { io, fault }) {
  for (let i = 0; i < manifest.targets.length; i += 1) {
    const target = manifest.targets[i]
    if (target.isLog && fault.beforeReceipt) throw new InjectedCrash('receipt')
    if (target.mode === 'noop') {
      target.state = 'skipped'
      await writeManifest(manifest, dataRoot)
      continue
    }
    await publish(manifest, target, identity, { io })
    if (fault.afterPublish) {
      fault.afterPublish = false
      throw new InjectedCrash('publish')
    }
    target.state = 'written'
    await writeManifest(manifest, dataRoot)
    if (fault.afterTarget.has(i)) throw new InjectedCrash(fault.afterTarget.get(i))
  }
  manifest.state = 'applying'
  manifest.steps.receipted = true
  await writeManifest(manifest, dataRoot)
}

function normalizeRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    fail('invalid-request', 'runTransaction requires a request object')
  }
  const { txId, checkUnderLock } = request
  if (checkUnderLock !== undefined && typeof checkUnderLock !== 'function') {
    fail('invalid-request', 'checkUnderLock must be a function')
  }
  if (typeof txId !== 'string' || !TX_ID_PATTERN.test(txId)) {
    fail(
      'invalid-tx-id',
      `txId must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}: ${JSON.stringify(txId)}`,
    )
  }
  const creates = request.creates ?? []
  const updates = request.updates ?? []
  if (!Array.isArray(creates) || !Array.isArray(updates)) {
    fail('invalid-request', 'creates and updates must be arrays')
  }
  const idempotencyKey = request.idempotencyKey ?? null
  if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || !idempotencyKey)) {
    fail('invalid-request', 'idempotencyKey must be a non-blank string when present')
  }
  const receipt = request.receipt ?? null
  if (receipt !== null && (typeof receipt !== 'object' || Array.isArray(receipt))) {
    fail('invalid-request', 'receipt must be an object or null')
  }
  const expectedSourceHashes = normalizeExpectedSourceHashes(request.expectedSourceHashes)
  const seen = new Set()
  for (const entry of [...creates, ...updates]) {
    const path = entry?.path
    if (typeof path !== 'string' || !path) {
      fail('invalid-request', 'every create and update needs a non-blank vault-relative path')
    }
    if (seen.has(path))
      fail('duplicate-target', `${path} appears more than once in one transaction`)
    seen.add(path)
  }
  if (receipt !== null && seen.has(LOG_RELATIVE_PATH)) {
    fail(
      'duplicate-target',
      `${LOG_RELATIVE_PATH} is written by the receipt and cannot also be a target`,
    )
  }
  return { txId, idempotencyKey, creates, updates, receipt, expectedSourceHashes, checkUnderLock }
}

function normalizeExpectedSourceHashes(value) {
  if (value == null) return []
  if (!Array.isArray(value))
    fail('invalid-request', 'expectedSourceHashes must be an array of {path, hash} entries')
  const seen = new Set()
  return value.map((entry, i) => {
    const { path, hash } = entry ?? {}
    if (typeof path !== 'string' || !path) {
      fail('invalid-request', `expectedSourceHashes[${i}] needs a non-blank vault-relative path`)
    }
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      fail(
        'invalid-request',
        `expectedSourceHashes[${i}] for ${path} needs the sha256 of the bytes it was read from`,
      )
    }
    if (seen.has(path)) fail('invalid-request', `${path} appears twice in expectedSourceHashes`)
    seen.add(path)
    return { path, hash }
  })
}

async function assertExpectedSourceHashes(identity, sources, { io }) {
  const readFile = io?.readFile ?? DEFAULT_IO.readFile
  for (const source of sources) {
    let absolute
    try {
      absolute = await resolveVaultFile(identity.vaultRoot, source.path)
    } catch (error) {
      fail(
        'source-changed',
        `${source.path} is no longer a safe source inside this vault (${error.code ?? error.message})`,
        { cause: error },
      )
    }
    let bytes
    try {
      bytes = await readFile(absolute)
    } catch (error) {
      fail(
        'source-changed',
        `cannot re-read ${source.path} to verify it: ${error.code ?? error.message}`,
        {
          cause: error,
        },
      )
    }
    const observed = hashBytes(bytes)
    if (observed !== source.hash) {
      fail(
        'source-changed',
        `${source.path} changed after this transaction was planned (expected ${source.hash}, found ${observed})`,
      )
    }
  }
}

const FAULT_APPLIERS = {
  'new-note': (p, f) => {
    if (p.creates.length === 0)
      throw new RangeError('failAfter "new-note" needs at least one create')
    f.afterTarget.set(0, 'new-note')
  },
  'old-status': (p, f) => {
    if (p.updates.length === 0)
      throw new RangeError('failAfter "old-status" needs at least one update')
    f.afterTarget.set(p.creates.length, 'old-status')
  },
  moc: (p, f) => {
    if (p.updates.length === 0) throw new RangeError('failAfter "moc" needs at least one update')
    f.afterTarget.set(p.creates.length + p.updates.length - 1, 'moc')
  },
  publish: (_p, f) => {
    f.afterPublish = true
  },
  receipt: (p, f) => {
    if (p.receipt === null) throw new RangeError('failAfter "receipt" needs a receipt')
    f.beforeReceipt = true
  },
  'receipt-store': (p, f) => {
    if (p.receipt === null) throw new RangeError('failAfter "receipt-store" needs a receipt')
    f.afterReceiptCommit = true
  },
  'index-notify': (_p, f) => {
    f.beforeIndexNotify = true
  },
}

function normalizeFault(failAfter, plan) {
  const fault = {
    afterTarget: new Map(),
    afterPublish: false,
    beforeReceipt: false,
    afterReceiptCommit: false,
    beforeIndexNotify: false,
  }
  if (failAfter == null || failAfter === false) return fault
  if (typeof failAfter !== 'string' || !FAULT_APPLIERS[failAfter]) {
    throw new RangeError(`failAfter must be one of ${FAULT_NAMES.join(', ')}`)
  }
  FAULT_APPLIERS[failAfter](plan, fault)
  return fault
}

async function buildManifest(identity, plan, { io, prepareDirectory }) {
  await assertExpectedSourceHashes(identity, plan.expectedSourceHashes ?? [], { io })
  const targets = []
  for (const [i, entry] of plan.creates.entries()) {
    const contents = toBytes(entry.contents, `creates[${i}]`)
    const absolute = await resolveVaultFile(identity.vaultRoot, entry.path)
    if ((await lstatOrNull(absolute)) !== null) {
      fail('target-exists', `${entry.path} already exists; a create never overwrites`)
    }
    await prepareDirectory?.(entry.path)
    await assertParentDirectory(identity.vaultRoot, entry.path)
    targets.push(
      makeTarget({
        index: i,
        txId: plan.txId,
        path: entry.path,
        mode: 'create',
        beforeHash: null,
        beforeBytes: null,
        afterBytes: contents,
      }),
    )
  }
  for (const [offset, entry] of plan.updates.entries()) {
    const index = plan.creates.length + offset
    const hasTransform = entry.transform !== undefined
    if (hasTransform && typeof entry.transform !== 'function') {
      fail('invalid-request', `updates[${offset}].transform must be a function`)
    }
    if (!hasTransform && entry.contents === undefined) {
      fail(
        'missing-expected-hash',
        `updates[${offset}] for ${entry.path} needs contents or a transform`,
      )
    }
    if (!hasTransform && entry.hash !== null && !/^[0-9a-f]{64}$/.test(String(entry.hash ?? ''))) {
      fail(
        'missing-expected-hash',
        `updates[${offset}] for ${entry.path} needs an expected sha256 hash`,
      )
    }
    const absolute = await resolveVaultFile(identity.vaultRoot, entry.path)
    const current = await readGuarded(absolute, entry.path, {
      io,
      mustExist: !hasTransform && entry.hash !== null,
    })
    if (current !== null) {
      await assertParentDirectory(identity.vaultRoot, entry.path)
      assertOwnership(entry, current, entry.path)
    }
    let afterBytes
    if (hasTransform) {
      if (current !== null && entry.hash === null) {
        fail('target-exists', `${entry.path} exists, but the transaction requires it to be created`)
      }
      if (typeof entry.hash === 'string' && entry.hash !== '*') {
        if (current === null)
          fail('hash-mismatch', `${entry.path} is missing (expected ${entry.hash})`)
        const observed = hashBytes(current)
        if (observed !== entry.hash) {
          fail(
            'hash-mismatch',
            `${entry.path} changed after it was read (expected ${entry.hash}, found ${observed})`,
          )
        }
      }
      const produced = await entry.transform(current === null ? null : Buffer.from(current))
      afterBytes = produced == null ? null : toBytes(produced, `updates[${offset}].transform()`)
    } else {
      const observed = hashBytes(current)
      if (observed !== entry.hash) {
        fail(
          'hash-mismatch',
          `${entry.path} changed after it was read (expected ${entry.hash}, found ${observed})`,
        )
      }
      afterBytes = toBytes(entry.contents, `updates[${offset}]`)
    }
    const mode =
      afterBytes === null
        ? 'noop'
        : current === null
          ? 'create'
          : afterBytes.equals(current)
            ? 'noop'
            : 'update'
    if (mode === 'create') await prepareDirectory?.(entry.path)
    targets.push(
      makeTarget({
        index,
        txId: plan.txId,
        path: entry.path,
        mode,
        beforeHash: current === null ? null : hashBytes(current),
        beforeBytes: current,
        afterBytes,
      }),
    )
  }
  const receipt = makeReceipt({
    txId: plan.txId,
    idempotencyKey: plan.idempotencyKey,
    sessionId: plan.receipt?.sessionId ?? null,
    fromSeq: plan.receipt?.fromSeq ?? null,
    toSeq: plan.receipt?.toSeq ?? null,
    action: String(plan.receipt?.action ?? 'write'),
    paths: targets.map((t) => t.path),
    beforeHashes: Object.fromEntries(targets.map((t) => [t.path, t.beforeHash])),
    afterHashes: Object.fromEntries(targets.map((t) => [t.path, t.afterHash])),
    result: {
      status: 'applied',
      created: targets.filter((t) => t.mode === 'create').length,
      updated: targets.filter((t) => t.mode === 'update').length,
      skipped: targets.filter((t) => t.mode === 'noop').length,
      index: 'queued',
      stored: false,
    },
  })
  if (plan.receipt !== null)
    targets.push(await buildLogTarget(identity, plan, receipt, targets.length, { io }))
  receipt.result.status = targets.some((t) => t.mode !== 'noop') ? 'applied' : 'no-op'
  const nowIso = new Date().toISOString()
  return {
    schema: identity.areaId ? AREA_TRANSACTION_SCHEMA : TRANSACTION_SCHEMA,
    txId: plan.txId,
    idempotencyKey: plan.idempotencyKey,
    vaultHash: identity.vaultHash,
    vaultRoot: identity.vaultRoot,
    projectId: identity.projectId,
    areaId: identity.areaId,
    pid: process.pid,
    processStartedAt: processStartTime(),
    startedAt: nowIso,
    updatedAt: nowIso,
    state: 'preparing',
    steps: { prepared: false, receipted: false, stored: false, indexNotified: false },
    receipt,
    targets,
  }
}

async function buildLogTarget(identity, plan, receipt, index, { io }) {
  const absolute = await resolveVaultFile(identity.vaultRoot, LOG_RELATIVE_PATH)
  await assertParentDirectory(identity.vaultRoot, LOG_RELATIVE_PATH)
  const current = await readGuarded(absolute, LOG_RELATIVE_PATH, { io, mustExist: false })
  const afterBytes = Buffer.from(
    appendLogEntry(current ? current.toString('utf8') : '', renderLogEntry(receipt)),
    'utf8',
  )
  const mode = current === null ? 'create' : afterBytes.equals(current) ? 'noop' : 'update'
  const target = makeTarget({
    index,
    txId: plan.txId,
    path: LOG_RELATIVE_PATH,
    mode,
    beforeHash: current === null ? null : hashBytes(current),
    beforeBytes: current,
    afterBytes: mode === 'noop' ? null : afterBytes,
  })
  target.isLog = true
  return target
}

function makeTarget({ index, txId, path, mode, beforeHash, beforeBytes, afterBytes }) {
  const directory = parentRelative(path)
  const file = basename(path)
  return {
    index,
    path,
    mode,
    isLog: false,
    beforeHash,
    afterHash: afterBytes === null ? beforeHash : hashBytes(afterBytes),
    tempPath: mode === 'noop' ? null : joinRelative(directory, `.${file}.${txId}.tmp`),
    snapshotPath:
      mode === 'update' ? joinRelative(HISTORY_ROOT, `${txId}/${index}__${file}`) : null,
    state: 'pending',
    observedHash: null,
    reason: null,
    beforeBytes,
    afterBytes,
  }
}

async function stage(manifest, identity) {
  for (const target of manifest.targets) {
    if (target.mode === 'noop') continue
    await assertParentDirectory(identity.vaultRoot, target.path)
    await writeExclusive(
      await resolveVaultFile(identity.vaultRoot, target.tempPath),
      target.afterBytes,
    )
    if (target.mode === 'update') {
      const snapshotAbsolute = await resolveVaultFile(identity.vaultRoot, target.snapshotPath)
      await fs.mkdir(dirname(snapshotAbsolute), { recursive: true })
      await writeExclusive(snapshotAbsolute, target.beforeBytes)
      await fsyncDirectory(dirname(snapshotAbsolute))
    }
  }
}

async function publish(manifest, target, identity, { io }) {
  const absolute = await resolveVaultFile(identity.vaultRoot, target.path)
  const tempAbsolute = await resolveVaultFile(identity.vaultRoot, target.tempPath)
  if (target.mode === 'create') {
    if ((await lstatOrNull(absolute)) !== null) {
      fail(
        'target-exists',
        `${target.path} appeared while transaction ${manifest.txId} was running`,
      )
    }
    await fs.link(tempAbsolute, absolute)
    await fs.rm(tempAbsolute, { force: true }).catch(() => {})
  } else {
    const current = await readGuarded(absolute, target.path, { io })
    if (hashBytes(current) !== target.beforeHash) {
      fail(
        'target-changed',
        `${target.path} changed after it was read; refusing to overwrite the newer revision`,
      )
    }
    await renameWithRetry(tempAbsolute, absolute)
  }
  await fsyncDirectory(dirname(absolute))
}

async function rollback(manifest, identity, dataRoot, { io, reason = 'failed' }) {
  const conflicts = []
  const prepared = manifest.steps?.prepared === true
  let publishedAny = false
  for (const target of [...manifest.targets].reverse()) {
    if (target.mode === 'noop') continue
    const absolute = await resolveVaultFile(identity.vaultRoot, target.path)
    let current = null
    let failure = null
    try {
      current = await readGuarded(absolute, target.path, { io, mustExist: false })
    } catch (error) {
      failure = error
    }
    const currentHash = current === null ? null : hashBytes(current)
    const tempExists =
      prepared && typeof target.tempPath === 'string'
        ? (await lstatOrNull(await resolveVaultFile(identity.vaultRoot, target.tempPath))) !== null
        : false
    if (!isPublished({ target, prepared, tempExists, currentHash })) continue
    publishedAny = true
    if (currentHash === target.afterHash) {
      if (target.mode === 'create') {
        const destination = await resolveHistoryTarget(identity, manifest.txId, target, 'created')
        await renameWithRetry(absolute, destination)
        await fsyncDirectory(dirname(absolute))
        await fsyncDirectory(dirname(destination))
        target.state = 'quarantined'
      } else {
        await replaceFileAtomic(
          absolute,
          await fs.readFile(await resolveVaultFile(identity.vaultRoot, target.snapshotPath)),
        )
        target.state = 'restored'
      }
      await writeManifest(manifest, dataRoot)
      continue
    }
    const alreadyUndone =
      failure === null &&
      (target.mode === 'create' ? current === null : currentHash === target.beforeHash)
    if (alreadyUndone) {
      target.state = target.mode === 'create' ? 'quarantined' : 'restored'
      await writeManifest(manifest, dataRoot)
      continue
    }
    target.state = 'conflict'
    target.observedHash = currentHash
    target.reason = failure === null ? 'external-edit' : (failure.code ?? 'unreadable')
    conflicts.push(target)
    if (target.mode === 'create' && current !== null) {
      const dest = await resolveHistoryTarget(identity, manifest.txId, target, 'external')
      await writeExclusive(dest, current)
      await fsyncDirectory(dirname(dest))
    }
    await writeManifest(manifest, dataRoot)
  }
  await cleanupStaging(manifest, identity)
  if (!publishedAny && conflicts.length === 0) {
    await removeManifest(manifest, dataRoot)
    return { conflicts, published: false }
  }
  manifest.state = conflicts.length > 0 ? 'needs-manual-repair' : 'rolled-back'
  await writeManifest(manifest, dataRoot)
  await writeFailureRecord(manifest, identity, dataRoot, conflicts, reason)
  if (conflicts.length === 0) await removeManifest(manifest, dataRoot)
  return { conflicts, published: true }
}

const isPublished = ({ target, prepared, tempExists, currentHash }) =>
  PUBLISHED_STATES.has(target.state) ||
  (prepared && (!tempExists || (target.mode === 'create' && currentHash === target.afterHash)))

async function discard(manifest, identity, dataRoot) {
  assertManifestIdentity(manifest, 'discard')
  await cleanupStaging(manifest, identity)
  await fs
    .rm(join(identity.vaultRoot, HISTORY_ROOT, manifest.txId), { recursive: true, force: true })
    .catch(() => {})
  await removeManifest(manifest, dataRoot)
}

async function cleanupStaging(manifest, identity) {
  for (const target of manifest.targets) {
    if (target.tempPath == null) continue
    try {
      await fs
        .rm(await resolveVaultFile(identity.vaultRoot, target.tempPath), { force: true })
        .catch(() => {})
    } catch {
      continue
    }
  }
}

export async function withVaultLock(binding, task, options = {}) {
  if (typeof task !== 'function') throw new RangeError('withVaultLock requires a task function')
  const { dataRoot, notifyIndex, lockTimeoutMs, pollMs, io, home } = parseLockOptions(options)
  const recover = options.recover ?? false
  if (typeof recover !== 'boolean') throw new RangeError('recover must be a boolean')
  const identity = await vaultIdentity(binding, { home })
  const lock = await acquireLock({
    identity,
    dataRoot,
    txId: 'vault-lock',
    lockTimeoutMs,
    pollMs,
    io,
  })
  try {
    if (recover) {
      const report = await reconcile(identity, dataRoot, { io, notifyIndex })
      if (report.unresolved.length > 0) {
        fail(
          'recovery-required',
          `unresolved transaction(s) must be repaired before this vault mutation resumes: ${report.unresolved.map((e) => e.txId).join(', ')}`,
          { report },
        )
      }
    }
    return await task({ identity, dataRoot })
  } finally {
    await releaseLock(lock)
  }
}

export async function hasTransactionEvidence(binding, key, options = {}) {
  if (typeof key !== 'string' || !key.trim()) throw new RangeError('a transaction key is required')
  return withVaultLock(
    binding,
    async ({ identity, dataRoot }) => {
      if (
        await readReceiptRecord(
          receiptStorePath(dataRoot, identity.vaultHash, identity, key),
          dataRoot,
        )
      ) {
        return true
      }
      const directory = transactionsDirectory(dataRoot, identity.vaultHash)
      for (const name of await listManifestNames(directory)) {
        const manifest = await readManifestRecord(join(directory, name))
        if (!manifest) continue
        if (!knownSchema(manifest.schema) || manifest.vaultHash !== identity.vaultHash) {
          fail('manifest-schema', 'transaction evidence has an untrusted identity or schema')
        }
        if (
          manifest.projectId === identity.projectId &&
          manifest.areaId === identity.areaId &&
          manifest.idempotencyKey === key
        )
          return true
      }
      return false
    },
    { ...options, recover: false },
  )
}

export async function recoverTransactions(binding, options = {}) {
  const { dataRoot, notifyIndex, lockTimeoutMs, pollMs, io, home } = parseLockOptions(options)
  const identity = await vaultIdentity(binding, { home })
  const lock = await acquireLock({
    identity,
    dataRoot,
    txId: 'recovery',
    lockTimeoutMs,
    pollMs,
    io,
  })
  try {
    return await reconcile(identity, dataRoot, { io, notifyIndex })
  } finally {
    await releaseLock(lock)
  }
}

async function reconcile(identity, dataRoot, { io, notifyIndex }) {
  const directory = transactionsDirectory(dataRoot, identity.vaultHash)
  const report = {
    vaultHash: identity.vaultHash,
    scanned: 0,
    committed: [],
    rolledBack: [],
    discarded: [],
    unresolved: [],
    pendingIndexNotifications: [],
  }
  for (const name of await listManifestNames(directory)) {
    const manifest = await readManifestRecord(join(directory, name))
    if (!manifest) continue
    report.scanned += 1
    try {
      if (manifest.vaultHash !== identity.vaultHash) {
        fail('manifest-corrupt', 'a transaction belongs to a different vault')
      }
      if (!knownSchema(manifest.schema)) {
        fail(
          'manifest-schema',
          `transaction ${manifest.txId} was written by unsupported schema ${JSON.stringify(manifest.schema)}`,
        )
      }
      if (manifest.steps?.receipted) {
        await rollForward(manifest, identity, dataRoot, notifyIndex)
        report.committed.push(manifest.txId)
        if (!manifest.steps.indexNotified) {
          report.pendingIndexNotifications.push({ txId: manifest.txId, receipt: manifest.receipt })
        }
        if (!manifest.steps.stored)
          report.unresolved.push(unresolvedEntry(manifest, 'receipt-store-unavailable'))
        continue
      }
      if (manifest.state === 'rolled-back') {
        await removeManifest(manifest, dataRoot)
      } else if (manifest.state === 'needs-manual-repair') {
        report.unresolved.push(unresolvedEntry(manifest, 'needs-manual-repair'))
      } else if (manifest.steps?.prepared !== true) {
        await discard(manifest, identity, dataRoot)
        report.discarded.push(manifest.txId)
      } else {
        const outcome = await rollback(manifest, identity, dataRoot, {
          io,
          reason: 'process-crash',
        })
        if (outcome.conflicts.length > 0) {
          const reasons = new Set(outcome.conflicts.map((t) => t.reason))
          report.unresolved.push(
            unresolvedEntry(
              manifest,
              reasons.size === 1 ? [...reasons][0] : 'rollback-conflict',
              outcome.conflicts.map((t) => t.path),
            ),
          )
        } else {
          ;(outcome.published ? report.rolledBack : report.discarded).push(manifest.txId)
        }
      }
    } catch (error) {
      report.unresolved.push({
        txId: manifest.txId,
        state: manifest.state,
        reason: error.code ?? 'recovery-failed',
        message: error.message,
        paths: manifest.targets.filter((t) => t.state === 'written').map((t) => t.path),
      })
    }
  }
  return report
}

async function rollForward(manifest, identity, dataRoot, notifyIndex) {
  if (manifest[INDEX_ONLY] && !notifyIndex && !manifest.steps.indexNotified) return
  manifest.state = 'committed'
  if (manifest.receipt == null) {
    await removeManifest(manifest, dataRoot)
    return
  }
  await pruneLogSnapshot(manifest, identity).catch(() => {})
  await settleIndexNotification(manifest, identity, dataRoot, notifyIndex)
}

async function settleIndexNotification(manifest, identity, dataRoot, notifyIndex) {
  if (!manifest.steps.indexNotified) {
    if (typeof notifyIndex === 'function') {
      try {
        await notifyIndex(manifest.receipt)
        manifest.steps.indexNotified = true
        manifest.receipt.result.index = 'notified'
      } catch (error) {
        manifest.receipt.result.index = 'stale'
        manifest.steps.indexError = String(error?.code ?? error?.message ?? 'error')
      }
    } else if (manifest.receipt.result.index !== 'stale') {
      manifest.receipt.result.index = 'queued'
    }
  }
  if (!manifest.steps.stored) {
    try {
      const storedReceipt = {
        ...manifest.receipt,
        result: { ...manifest.receipt.result, stored: true },
      }
      // Recovery scans the whole vault. Its caller may own a different area
      // or even a different project from the interrupted transaction.
      await writeReceiptRecord(
        receiptStorePath(
          dataRoot,
          identity.vaultHash,
          manifest,
          manifest.idempotencyKey ?? manifest.txId,
        ),
        storedReceipt,
        dataRoot,
      )
      manifest.receipt.result.stored = true
      manifest.steps.stored = true
      delete manifest.steps.storeError
    } catch (error) {
      manifest.steps.storeError = String(error?.code ?? error?.message ?? 'error')
    }
  }
  if (manifest.steps.indexNotified && manifest.steps.stored)
    await removeManifest(manifest, dataRoot)
  else await writeManifest(manifest, dataRoot)
  return manifest.receipt.result.index
}

export async function listPendingIndexNotifications(binding, options = {}) {
  const { dataRoot = resolveDataRoot(), home } = options
  const identity = await vaultIdentity(binding, { home })
  const directory = transactionsDirectory(dataRoot, identity.vaultHash)
  const pending = []
  for (const name of await listManifestNames(directory)) {
    const manifest = await readManifestRecord(join(directory, name))
    if (manifest?.steps?.receipted && !manifest.steps?.indexNotified) {
      pending.push({ txId: manifest.txId, receipt: manifest.receipt })
    }
  }
  return pending
}

export async function markIndexNotified(binding, options = {}) {
  const { dataRoot = resolveDataRoot(), txId, home } = options
  if (typeof txId !== 'string' || !TX_ID_PATTERN.test(txId)) fail('invalid-tx-id', 'Unsafe txId')
  const identity = await vaultIdentity(binding, { home })
  const manifest = await readManifestRecord(manifestPath(dataRoot, identity.vaultHash, txId))
  if (!manifest?.steps?.receipted || manifest.steps?.stored !== true) return false
  manifest.steps.indexNotified = true
  await writeManifest(manifest, dataRoot)
  await removeManifest(manifest, dataRoot)
  return true
}

const unresolvedEntry = (manifest, reason, paths) => ({
  txId: manifest.txId,
  state: manifest.state,
  reason,
  message: `transaction ${manifest.txId} needs manual repair (${reason}); automatic writes are paused`,
  paths:
    paths ??
    manifest.targets
      .filter((t) => t.state === 'written' || t.state === 'conflict')
      .map((t) => t.path),
})

const transactionsDirectory = (dataRoot, vaultHash) => join(dataRoot, 'transactions', vaultHash)
const manifestPath = (dataRoot, vaultHash, txId) =>
  join(transactionsDirectory(dataRoot, vaultHash), `${txId}.json`)

async function writeManifest(manifest, dataRoot) {
  assertManifestIdentity(manifest, 'writeManifest')
  manifest.updatedAt = new Date().toISOString()
  const path = manifestPath(dataRoot, manifest.vaultHash, manifest.txId)
  const current = manifest[INDEX_ONLY] ? path + '.index' : path
  await writeJsonAtomic(current, serializeManifest(manifest), dataRoot)
  if (!manifest[INDEX_ONLY] && canRetire(manifest)) {
    await renameWithRetry(path, path + '.index')
    await fsyncDirectory(dirname(path))
    manifest[INDEX_ONLY] = true
  }
}

async function removeManifest(manifest, dataRoot) {
  assertManifestIdentity(manifest, 'removeManifest')
  const directory = transactionsDirectory(dataRoot, manifest.vaultHash)
  const name = manifest.txId + (manifest[INDEX_ONLY] ? '.json.index' : '.json')
  await fs.rm(join(directory, name), { force: true })
  await fsyncDirectory(directory)
}

function serializeManifest(manifest) {
  return {
    schema: manifest.schema,
    txId: manifest.txId,
    idempotencyKey: manifest.idempotencyKey,
    vaultHash: manifest.vaultHash,
    projectId: manifest.projectId,
    areaId: manifest.areaId,
    pid: manifest.pid,
    processStartedAt: manifest.processStartedAt,
    startedAt: manifest.startedAt,
    updatedAt: manifest.updatedAt,
    state: manifest.state,
    steps: manifest.steps,
    receipt: manifest.receipt,
    targets: manifest.targets.map((t) => ({
      index: t.index,
      path: t.path,
      mode: t.mode,
      isLog: t.isLog === true,
      beforeHash: t.beforeHash,
      afterHash: t.afterHash,
      tempPath: t.tempPath,
      snapshotPath: t.snapshotPath,
      state: t.state,
      observedHash: t.observedHash,
      reason: t.reason,
    })),
  }
}

function assertManifestIdentity(manifest, where) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('manifest-corrupt', `the transaction manifest at ${where} is not a JSON object`)
  }
  if (typeof manifest.txId !== 'string' || !TX_ID_PATTERN.test(manifest.txId)) {
    fail(
      'manifest-corrupt',
      `the transaction manifest at ${where} carries an unsafe txId ${JSON.stringify(manifest.txId)}; expected [A-Za-z0-9][A-Za-z0-9._-]{0,127}`,
    )
  }
  if (typeof manifest.vaultHash !== 'string' || !VAULT_HASH_PATTERN.test(manifest.vaultHash)) {
    fail(
      'manifest-corrupt',
      `the transaction manifest at ${where} carries an unsafe vaultHash ${JSON.stringify(manifest.vaultHash)}; expected 64 lowercase hex characters`,
    )
  }
  const { projectId, areaId } = manifest
  if (
    (manifest.schema === TRANSACTION_SCHEMA && areaId !== undefined) ||
    (manifest.schema === AREA_TRANSACTION_SCHEMA && areaId === undefined) ||
    (projectId !== null && !isUuidV4(projectId)) ||
    ((projectId === null || areaId !== undefined) && !isUuidV4(areaId))
  ) {
    fail(
      'manifest-corrupt',
      `the transaction manifest at ${where} carries an unsafe receipt target`,
    )
  }
}

async function readManifestRecord(path) {
  let text
  try {
    text = await readTextOrNull(path)
    if (text === null && path.endsWith('.json')) {
      path += '.index'
      text = await readTextOrNull(path)
    }
  } catch (error) {
    fail('manifest-unreadable', `cannot read the transaction manifest at ${path}`, { cause: error })
  }
  if (text === null) return null
  try {
    const manifest = JSON.parse(text)
    manifest.targets = Array.isArray(manifest.targets) ? manifest.targets : []
    assertManifestIdentity(manifest, path)
    if (path.endsWith('.index')) {
      if (!canRetire(manifest))
        fail('manifest-corrupt', 'An unfinished transaction cannot be an index reminder')
      manifest[INDEX_ONLY] = true
    }
    const name = manifest.txId + (manifest[INDEX_ONLY] ? '.json.index' : '.json')
    if (basename(path) !== name || basename(dirname(path)) !== manifest.vaultHash) {
      fail('manifest-corrupt', 'The transaction identity does not match its journal path')
    }
    return manifest
  } catch (error) {
    if (error instanceof TransactionError) throw error
    fail('manifest-corrupt', `the transaction manifest at ${path} is not valid JSON`, {
      cause: error,
    })
  }
}

async function listManifestNames(directory) {
  try {
    return (await fs.readdir(directory)).filter((name) => /\.json(?:\.index)?$/.test(name)).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function resolveHistoryTarget(identity, txId, target, label) {
  const relative = joinRelative(
    HISTORY_ROOT,
    `${txId}/${target.index}__${label}__${basename(target.path)}`,
  )
  const absolute = await resolveVaultFile(identity.vaultRoot, relative)
  await fs.mkdir(dirname(absolute), { recursive: true })
  return absolute
}

async function pruneLogSnapshot(manifest, identity) {
  for (const target of manifest.targets) {
    if (target.isLog !== true || typeof target.snapshotPath !== 'string') continue
    const absolute = await resolveVaultFile(identity.vaultRoot, target.snapshotPath)
    await fs.rm(absolute, { force: true }).catch(() => {})
    await fs.rmdir(dirname(absolute)).catch(() => {})
  }
}

async function writeFailureRecord(manifest, identity, dataRoot, conflicts, reason) {
  const record = {
    ...serializeManifest(manifest),
    failure: {
      reason,
      conflicts: conflicts.map((t) => ({
        path: t.path,
        mode: t.mode,
        observedHash: t.observedHash,
        detail: t.reason,
      })),
      at: new Date().toISOString(),
    },
  }
  await writeJsonAtomic(
    failureRecordPath(dataRoot, identity.vaultHash, manifest, manifest.txId),
    record,
    dataRoot,
  )
  const absolute = await resolveVaultFile(
    identity.vaultRoot,
    joinRelative(HISTORY_ROOT, `${manifest.txId}/manifest.json`),
  )
  await fs.mkdir(dirname(absolute), { recursive: true })
  await writeJsonAtomic(absolute, record)
}

async function acquireLock({ identity, dataRoot, txId, lockTimeoutMs, pollMs, io }) {
  const path = join(dataRoot, 'locks', `vault-${identity.vaultHash}.lock`)
  const directory = dirname(path)
  await fs.mkdir(directory, { recursive: true })
  const token = randomUUID()
  const link = io?.link ?? DEFAULT_IO.link
  const record = `${JSON.stringify(
    {
      schema: 1,
      vaultHash: identity.vaultHash,
      vaultRoot: identity.vaultRoot,
      pid: process.pid,
      ppid: process.ppid,
      processStartedAt: processStartTime(),
      token,
      txId,
      acquiredAt: new Date().toISOString(),
    },
    null,
    2,
  )}\n`
  const deadline = Date.now() + lockTimeoutMs
  for (let attempt = 0; ; attempt += 1) {
    const temporary = join(directory, `.${token}.${attempt}.lock.tmp`)
    await writeExclusive(temporary, Buffer.from(record, 'utf8'))
    let published = false
    try {
      await link(temporary, path)
      published = true
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => {})
      if (LINK_UNSUPPORTED_CODES.has(error.code)) {
        published = await writeExclusive(path, record, { encoding: 'utf8', onExistThrow: false })
      } else if (error.code !== 'EEXIST') {
        throw error
      }
    }
    if (published) {
      ACTIVE_LOCKS.set(path, token)
      await fs.rm(temporary, { force: true }).catch(() => {})
      await fsyncDirectory(directory)
      await sweepLockTemps(directory)
      return { path, token, vaultHash: identity.vaultHash }
    }
    const held = await readLockRecord(path)
    const corrupt = held?.corrupt === true
    if (held && !held.corrupt && isStaleLock(held.record, path)) {
      await fs.rm(path, { force: true })
      continue
    }
    if (Date.now() >= deadline) {
      if (corrupt)
        fail(
          'lock-corrupt',
          `the vault lock at ${path} is unreadable; inspect and remove it by hand`,
        )
      fail('lock-timeout', `another process holds the vault lock at ${path}`)
    }
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
  }
}

async function sweepLockTemps(directory) {
  let names
  try {
    names = await fs.readdir(directory)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith('.lock.tmp')) continue
    const absolute = join(directory, name)
    let record
    try {
      record = JSON.parse(await fs.readFile(absolute, 'utf8'))
    } catch {
      record = null
    }
    if (record !== null && Number.isInteger(record.pid) && isProcessAlive(record.pid)) continue
    if (record === null) {
      try {
        if (Date.now() - (await fs.stat(absolute)).mtimeMs < 60_000) continue
      } catch {
        continue
      }
    }
    await fs.rm(absolute, { force: true }).catch(() => {})
  }
}

async function releaseLock(lock) {
  ACTIVE_LOCKS.delete(lock.path)
  const held = await readLockRecord(lock.path)
  if (held && !held.corrupt && held.record.token !== lock.token) return
  await fs.rm(lock.path, { force: true }).catch(() => {})
  await fsyncDirectory(dirname(lock.path))
}

function isStaleLock(record, path) {
  if (!Number.isInteger(record.pid) || record.pid <= 0) return false
  return record.pid === process.pid
    ? ACTIVE_LOCKS.get(path) !== record.token
    : !isProcessAlive(record.pid)
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function readLockRecord(path) {
  const text = await readTextOrNull(path)
  if (text === null) return null
  try {
    const record = JSON.parse(text)
    if (
      !record ||
      typeof record !== 'object' ||
      Array.isArray(record) ||
      typeof record.token !== 'string'
    ) {
      return { corrupt: true, record: {} }
    }
    return { corrupt: false, record }
  } catch {
    return { corrupt: true, record: {} }
  }
}

const processStartTime = () => Date.now() - Math.round(process.uptime() * 1000)
const parentRelative = (relative) => {
  const i = relative.lastIndexOf('/')
  return i === -1 ? '' : relative.slice(0, i)
}
const joinRelative = (directory, name) => (directory === '' ? name : `${directory}/${name}`)

async function assertParentDirectory(vaultRoot, relativePath) {
  const parent = parentRelative(relativePath)
  if (!parent) return
  const info = await lstatOrNull(await resolveVaultFile(vaultRoot, parent))
  if (!info)
    fail('missing-parent-directory', `${relativePath} has no parent directory in the vault`)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    fail('missing-parent-directory', `the parent of ${relativePath} is not a directory`)
  }
}

function assertOwnership(entry, bytes, path) {
  if (!/^---[ \t]*\r?\n/.test(bytes.subarray(0, 8).toString('latin1'))) {
    if (entry.own?.id !== undefined) {
      fail(
        'ownership-unproven',
        `${path} has no frontmatter, so it cannot be the note ${entry.own.id} claims to be`,
      )
    }
    return
  }
  let note
  try {
    note = parseNote(bytes)
  } catch (error) {
    fail(
      'ownership-unproven',
      `${path} has frontmatter this plugin cannot parse, so ownership cannot be proven`,
      {
        cause: error,
      },
    )
  }
  const data = note.data ?? {}
  if (data.trust === 'owner') {
    fail(
      'human-owned',
      `${path} declares trust:owner; the plugin never rewrites a human-owned note`,
    )
  }
  if (entry.own?.id !== undefined && data.id !== entry.own.id) {
    fail(
      'ownership-mismatch',
      `${path} carries id ${JSON.stringify(data.id)}, not ${JSON.stringify(entry.own.id)}`,
    )
  }
}

async function readGuarded(absolute, relative, { io, mustExist = true }) {
  const lstat = io?.lstat ?? DEFAULT_IO.lstat
  const readFile = io?.readFile ?? DEFAULT_IO.readFile
  let info
  try {
    info = await lstat(absolute)
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (mustExist) fail('target-missing', `${relative} does not exist`)
      return null
    }
    throw unreadableTarget(relative, error)
  }
  if (info.isSymbolicLink()) fail('unsafe-path', `${relative} is a symlink`)
  if (!info.isFile()) fail('target-not-a-file', `${relative} is not a regular file`)
  if (info.size > 0 && info.blocks === 0 && info.size > RESIDENT_FILE_MAX_BYTES) {
    fail(
      'offloaded-file',
      `${relative} reports ${info.size} bytes with 0 allocated blocks (an on-demand download placeholder); refusing to treat it as empty`,
    )
  }
  let bytes
  try {
    bytes = await readFile(absolute)
  } catch (error) {
    throw unreadableTarget(relative, error)
  }
  if (bytes.length === 0 && info.size > 0) {
    fail(
      'short-read',
      `${relative} reported ${info.size} bytes but read back empty; refusing to overwrite it`,
    )
  }
  return bytes
}

function unreadableTarget(relative, error) {
  const wrapped = new TransactionError(
    'unreadable-target',
    `cannot safely read ${relative} (${error.code ?? error.message}); a failed read is never an empty file`,
    { cause: error },
  )
  wrapped.transient = TRANSIENT_READ_CODES.has(error.code)
  return wrapped
}

async function writeExclusive(path, data, { mode = 0o600, encoding, onExistThrow = true } = {}) {
  let handle
  try {
    handle = await fs.open(path, 'wx', mode)
  } catch (error) {
    if (!onExistThrow && error.code === 'EEXIST') return false
    throw error
  }
  try {
    await (encoding ? handle.writeFile(data, encoding) : handle.writeFile(data))
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(path, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  return true
}

async function replaceFileAtomic(path, bytes) {
  const directory = dirname(path)
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`)
  await writeExclusive(temporary, bytes)
  try {
    await renameWithRetry(temporary, path)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  await fsyncDirectory(directory)
}

function toBytes(value, label) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  fail('invalid-request', `${label}.contents must be a string, Buffer or Uint8Array`)
}

const hashBytes = (bytes) => createHash('sha256').update(bytes).digest('hex')
