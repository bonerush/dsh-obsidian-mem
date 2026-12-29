import { promises as fs } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { resolveDataRoot } from './paths.js'
import { isUuidV4 } from './pointer.js'
import { writePrivateJsonAtomic } from './private-state.js'
import { sha256Hex } from './registry.js'

export const PENDING_SCHEMA = 1
export const CONTEXT_JOB_SCHEMA = 2
export const PROCESSED_SCHEMA = 1
export const RESULT_RECEIPT_SCHEMA = 1
export const RECEIPTS_DIRNAME = 'receipts'
export const RESULT_KINDS = Object.freeze(['applied', 'no-memory', 'dry-run'])
export const QUEUE_DIR_MODE = 0o700
export const JOB_FILE_MODE = 0o600
export const OUTPUT_STATES = Object.freeze(['raw-durable', 'validated'])
export const PROCESSED_DIRNAME = 'processed'
const MAX_PROCESSED_RANGES = 512
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const CONTEXT_JOB = /^ctx2-[a-f0-9]{32}$/
const HASH = /^[a-f0-9]{64}$/
const hash = (v) => typeof v === 'string' && HASH.test(v)
const REQUIRED_FIELDS = ['jobId', 'sessionId', 'projectId', 'fromSeq', 'toSeq', 'state']
const IDENTITY_FIELDS = ['jobId', 'sessionId', 'projectId', 'fromSeq', 'toSeq', 'createdAt']
export const MAX_REFUSED_ENTRIES = 32
export const MAX_REFUSAL_TEXT = 200
export const MAX_RECEIPT_REFUSALS = 16
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonBlank = (v) => typeof v === 'string' && v !== ''

export class PendingError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'PendingError'
    this.code = code
  }
}

function fail(code, message, cause) {
  throw new PendingError(code, message, cause === undefined ? undefined : { cause })
}

function req(cond, code, message) {
  if (!cond) fail(code, message)
}

function requireAbsPath(value, label) {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw new RangeError(`${label} must be an absolute, non-blank path`)
  }
}

export function isSafeJobId(jobId) {
  return typeof jobId === 'string' && JOB_ID_PATTERN.test(jobId) && !jobId.includes('..')
}

export function jobFileName(jobId) {
  req(isSafeJobId(jobId), 'job-id-invalid', `not a safe pending job id: ${JSON.stringify(jobId)}`)
  // Older workers enumerate *.json and accept unknown schema numbers. Use a
  // distinct extension so they cannot strip an area's target on an update.
  if (CONTEXT_JOB.test(jobId)) return `${jobId}.pending-v2`
  return `${jobId}.json`
}

export function queueRootFor(dataRoot) {
  requireAbsPath(dataRoot, 'dataRoot')
  return join(resolve(dataRoot), 'pending')
}

export function defaultQueueRoot() {
  return queueRootFor(resolveDataRoot())
}

export async function ensureQueueDir(queueRoot) {
  requireAbsPath(queueRoot, 'queueRoot')
  await fs.mkdir(queueRoot, { recursive: true, mode: QUEUE_DIR_MODE })
  await fs.chmod(queueRoot, QUEUE_DIR_MODE)
  return queueRoot
}

/**
 * Persist one pending job atomically and durably (`0600` temp -> fsync -> rename -> dir fsync).
 * @param {string} queueRoot
 * @param {object} job
 * @param {{ beforeRename?: Function }} [options]
 * @returns {Promise<string>}
 */
export async function writeJobAtomic(queueRoot, job, { beforeRename } = {}) {
  const normalized = normalizeJob(job)
  return writeAtomicIn(queueRoot, jobFileName(normalized.jobId), normalized, { beforeRename })
}

async function writeAtomicIn(directory, fileName, value, { beforeRename } = {}) {
  await ensureQueueDir(directory)
  return writePrivateJsonAtomic(join(directory, fileName), value, {
    dirMode: QUEUE_DIR_MODE,
    fileMode: JOB_FILE_MODE,
    chmodDir: true,
    beforeRename,
  })
}

async function listJsonFiles(directory, pending = false) {
  try {
    return (await fs.readdir(directory))
      .filter(
        (name) =>
          !name.startsWith('.') &&
          (name.endsWith('.json') || (pending && name.endsWith('.pending-v2'))),
      )
      .sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

export async function readPendingJobs(queueRoot) {
  const jobs = []
  const invalid = []
  for (const name of await listJsonFiles(queueRoot, true)) {
    let text
    try {
      text = await fs.readFile(join(queueRoot, name), 'utf8')
    } catch (error) {
      invalid.push({ file: name, reason: `unreadable:${error.code ?? error.message}` })
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      invalid.push({ file: name, reason: 'job-corrupt' })
      continue
    }
    try {
      const job = normalizeJob(parsed)
      req(
        jobFileName(job.jobId) === name,
        'job-corrupt',
        `the job id ${job.jobId} does not match its file name ${name}`,
      )
      jobs.push(job)
    } catch (error) {
      invalid.push({ file: name, reason: error.code ?? 'job-invalid' })
    }
  }
  jobs.sort((a, b) =>
    a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? -1 : 1) : a.jobId < b.jobId ? -1 : 1,
  )
  return { jobs, invalid }
}

export async function loadPending(queueRoot) {
  return (await readPendingJobs(queueRoot)).jobs
}

/**
 * @param {string} jobId
 * @param {object} patch
 * @param {{ queueRoot?: string, beforeRename?: Function }} [options]
 * @returns {Promise<object|null>}
 */
export async function markJob(jobId, patch, { queueRoot = defaultQueueRoot(), beforeRename } = {}) {
  const fileName = jobFileName(jobId)
  req(isObj(patch), 'patch-invalid', 'a pending job patch must be a plain object')
  const existing = await readJobFile(join(queueRoot, fileName))
  if (existing === null) return null
  const next = {
    ...existing,
    ...patch,
    schema: existing.schema,
    updatedAt: new Date().toISOString(),
  }
  for (const field of IDENTITY_FIELDS) next[field] = existing[field]
  if (existing.schema === CONTEXT_JOB_SCHEMA) {
    next.areaId = existing.areaId
    next.target = existing.target
  }
  await writeJobAtomic(queueRoot, next, { beforeRename })
  return normalizeJob(next)
}

/**
 * @param {string} jobId
 * @param {object} output
 * @param {{ queueRoot?: string, beforeRename?: Function }} [options]
 * @returns {Promise<object|null>}
 */
export async function persistJobOutput(
  jobId,
  output,
  { queueRoot = defaultQueueRoot(), beforeRename } = {},
) {
  const fileName = jobFileName(jobId)
  const normalized = normalizeJobOutput(output)
  const path = join(queueRoot, fileName)
  return withLock(`job:${path}`, async () => {
    const existing = await readJobFile(path)
    if (existing === null) return null
    if (existing.output?.state === 'validated') {
      req(
        normalized.state === 'validated' && sameJson(existing.output.items, normalized.items),
        'output-immutable',
        `the pending job ${jobId} already holds validated items; a validated output is never replaced`,
      )
      if (Array.isArray(normalized.refused) && existing.output.refused == null) {
        const annotated = {
          ...existing,
          state: 'validated',
          output: { ...existing.output, refused: normalized.refused },
          updatedAt: new Date().toISOString(),
        }
        await writeJobAtomic(queueRoot, annotated, { beforeRename })
        return normalizeJob(annotated)
      }
      return existing
    }
    const next = {
      ...existing,
      state: normalized.state,
      output: normalized,
      updatedAt: new Date().toISOString(),
    }
    await writeJobAtomic(queueRoot, next, { beforeRename })
    return normalizeJob(next)
  })
}

function normalizeJobOutput(output) {
  req(isObj(output), 'output-invalid', 'a persisted model output must be a plain object')
  req(
    OUTPUT_STATES.includes(output.state),
    'output-invalid',
    `a persisted model output state must be one of ${OUTPUT_STATES.join(', ')}`,
  )
  req(
    typeof output.raw === 'string',
    'output-invalid',
    'a persisted model output must carry the raw model text',
  )
  req(
    !(output.state === 'validated' && !Array.isArray(output.items)),
    'output-invalid',
    'a validated model output must carry its items array',
  )
  req(
    output.items == null || Array.isArray(output.items),
    'output-invalid',
    'a persisted items field must be an array or null',
  )
  req(
    output.usage == null || (typeof output.usage === 'object' && !Array.isArray(output.usage)),
    'output-invalid',
    'a persisted usage field must be an object or null',
  )
  return JSON.parse(
    JSON.stringify({
      state: output.state,
      raw: output.raw,
      items: Array.isArray(output.items) ? output.items : null,
      usage: output.usage ?? null,
      refused: normalizeRefusals(output.refused, MAX_REFUSED_ENTRIES),
    }),
  )
}

export function normalizeJobError(lastError) {
  if (typeof lastError === 'string') return lastError === '' ? null : lastError
  if (lastError === null || typeof lastError !== 'object') return null
  const code = typeof lastError.code === 'string' ? lastError.code : ''
  const message = typeof lastError.message === 'string' ? lastError.message : ''
  if (message === '') return code === '' ? null : code
  const prefix = code === '' ? '' : `${code}: `
  return message.startsWith(prefix) ? message : `${prefix}${message}`
}

function normalizeRefusals(value, limit = MAX_REFUSED_ENTRIES) {
  if (value == null) return null
  req(Array.isArray(value), 'output-invalid', 'a persisted refusal list must be an array or null')
  return value.slice(0, limit).map((entry) => {
    const src = isObj(entry) ? entry : { reason: entry }
    const refusal = {
      index: Number.isSafeInteger(src.index) ? src.index : null,
      reason: boundText(src.reason) ?? 'refused',
    }
    const field = boundText(src.field)
    if (field !== null) refusal.field = field
    const refusedValue = boundText(src.value)
    if (refusedValue !== null) refusal.value = refusedValue
    return refusal
  })
}

function boundText(value) {
  if (value == null) return null
  let text
  if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value) ?? String(value)
    } catch {
      text = '[unprintable]'
    }
  }
  const oneLine = text.replace(/\s+/gu, ' ').trim()
  return oneLine === '' ? null : oneLine.slice(0, MAX_REFUSAL_TEXT)
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function resultReceiptDir(queueRoot, projectId) {
  requireAbsPath(queueRoot, 'queueRoot')
  if (isObj(projectId)) {
    const { projectId: owner, areaId } = projectId
    if (!isUuidV4(areaId) || (owner !== null && !isUuidV4(owner)))
      throw new RangeError('a context result receipt needs a valid owner and area')
    return join(resolve(queueRoot), RECEIPTS_DIRNAME, owner ?? 'library', 'areas', areaId)
  }
  if (!isUuidV4(projectId)) throw new RangeError('a result receipt needs a UUIDv4 project id')
  return join(resolve(queueRoot), RECEIPTS_DIRNAME, projectId)
}

export async function writeResultReceipt(queueRoot, receipt) {
  const normalized = normalizeResultReceipt(receipt)
  await writeAtomicIn(
    resultReceiptDir(queueRoot, normalized.areaId ? normalized : normalized.projectId),
    `${normalized.jobId}.json`,
    normalized,
  )
  return normalized
}

export async function readResultReceipts(queueRoot, projectId) {
  return (await readResultReceiptFiles(queueRoot, projectId)).receipts
}

async function readResultReceiptFiles(queueRoot, projectId) {
  const directory = resultReceiptDir(queueRoot, projectId)
  const receipts = []
  const invalid = []
  for (const name of await listJsonFiles(directory)) {
    try {
      const parsed = JSON.parse(await fs.readFile(join(directory, name), 'utf8'))
      receipts.push(normalizeResultReceipt(parsed))
    } catch (error) {
      invalid.push({
        file: `${RECEIPTS_DIRNAME}/${projectId}/${name}`,
        reason: error.code ?? 'receipt-invalid',
      })
    }
  }
  receipts.sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.jobId < b.jobId ? -1 : 1))
  return { receipts, invalid }
}

/** @param {string} jobId @param {{ queueRoot?: string }} [options] @returns {Promise<boolean>} */
export async function deleteJob(jobId, { queueRoot = defaultQueueRoot() } = {}) {
  await fs.rm(join(queueRoot, jobFileName(jobId)), { force: true })
  return true
}

function normalizeResultReceipt(receipt) {
  req(isObj(receipt), 'receipt-invalid', 'a result receipt must be a plain object')
  req(
    isSafeJobId(receipt.jobId),
    'receipt-invalid',
    `a result receipt must name a safe job id: ${JSON.stringify(receipt.jobId)}`,
  )
  req(
    (receipt.areaId === undefined || isUuidV4(receipt.areaId)) &&
      (isUuidV4(receipt.projectId) || (receipt.projectId === null && isUuidV4(receipt.areaId))),
    'receipt-invalid',
    'a result receipt must name a UUIDv4 project id',
  )
  req(nonBlank(receipt.sessionId), 'receipt-invalid', 'a result receipt must name its session')
  req(
    Number.isSafeInteger(receipt.toSeq) && receipt.toSeq >= 0,
    'receipt-invalid',
    'a result receipt must carry a non-negative integer toSeq',
  )
  req(
    RESULT_KINDS.includes(receipt.result),
    'receipt-invalid',
    `a result receipt result must be one of ${RESULT_KINDS.join(', ')}`,
  )
  req(
    receipt.items == null || Array.isArray(receipt.items),
    'receipt-invalid',
    'a result receipt items field must be an array',
  )
  const refused = normalizeRefusals(receipt.refused, MAX_RECEIPT_REFUSALS)
  return JSON.parse(
    JSON.stringify({
      schema: RESULT_RECEIPT_SCHEMA,
      jobId: receipt.jobId,
      projectId: receipt.projectId,
      ...(receipt.areaId ? { areaId: receipt.areaId } : {}),
      sessionId: receipt.sessionId,
      toSeq: receipt.toSeq,
      result: receipt.result,
      dryRun: receipt.dryRun === true,
      attempts:
        Number.isSafeInteger(receipt.attempts) && receipt.attempts >= 0 ? receipt.attempts : 0,
      at: nonBlank(receipt.at) ? receipt.at : new Date().toISOString(),
      items: Array.isArray(receipt.items) ? receipt.items : [],
      refused,
      refusedCount:
        refused === null
          ? null
          : Number.isSafeInteger(receipt.refusedCount) && receipt.refusedCount >= refused.length
            ? receipt.refusedCount
            : refused.length,
      index: nonBlank(receipt.index) ? receipt.index : 'none',
      usage: receipt.usage != null && typeof receipt.usage === 'object' ? receipt.usage : null,
      durationMs: Number.isFinite(receipt.durationMs) ? Math.round(receipt.durationMs) : null,
    }),
  )
}

export function processedRecordPath(queueRoot, sessionId) {
  req(nonBlank(sessionId), 'processed-invalid', 'a processed record needs a session id')
  return join(queueRoot, PROCESSED_DIRNAME, `${sha256Hex(sessionId)}.json`)
}

export function isProcessed(record, seq) {
  if (!record || !Array.isArray(record.ranges) || !Number.isSafeInteger(seq)) return false
  return record.ranges.some(([from, to]) => from <= seq && seq <= to)
}

export async function readProcessedRecords(queueRoot) {
  const directory = join(queueRoot, PROCESSED_DIRNAME)
  const records = new Map()
  const invalid = []
  for (const name of await listJsonFiles(directory)) {
    try {
      const record = normalizeProcessed(
        JSON.parse(await fs.readFile(join(directory, name), 'utf8')),
      )
      const existing = records.get(record.sessionId)
      if (existing === undefined || record.ranges.length >= existing.ranges.length)
        records.set(record.sessionId, record)
    } catch (error) {
      invalid.push({
        file: `${PROCESSED_DIRNAME}/${name}`,
        reason: error.code ?? 'processed-invalid',
      })
    }
  }
  return { records, invalid }
}

export async function loadProcessedRecords(queueRoot) {
  return (await readProcessedRecords(queueRoot)).records
}

export async function recordProcessedRange(
  queueRoot,
  { sessionId, fromSeq, toSeq, jobId = null, at = new Date().toISOString() },
) {
  req(
    Number.isSafeInteger(fromSeq) &&
      Number.isSafeInteger(toSeq) &&
      fromSeq >= 0 &&
      toSeq >= fromSeq,
    'processed-invalid',
    `not a valid processed range: ${fromSeq}..${toSeq}`,
  )
  const path = processedRecordPath(queueRoot, sessionId)
  return withLock(`record:${path}`, async () => {
    let existing
    try {
      existing = normalizeProcessed(JSON.parse(await fs.readFile(path, 'utf8')))
    } catch (error) {
      if (error.code === 'ENOENT') existing = null
      else throw error
    }
    if (existing !== null && existing.ranges.some(([from, to]) => from <= fromSeq && to >= toSeq))
      return existing
    const record = {
      schema: PROCESSED_SCHEMA,
      sessionId,
      ranges: mergeRanges([...(existing?.ranges ?? []), [fromSeq, toSeq]]),
      jobId,
      updatedAt: at,
    }
    await writeAtomicIn(join(queueRoot, PROCESSED_DIRNAME), `${sha256Hex(sessionId)}.json`, record)
    return normalizeProcessed(record)
  })
}

const locks = new Map()

function withLock(key, task) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(
    () => {},
    () => {},
  )
  locks.set(key, settled)
  settled.then(() => {
    if (locks.get(key) === settled) locks.delete(key)
  })
  return run
}

export function withQueueLock(queueRoot, task) {
  return withLock(`queue:${queueRoot}`, task)
}

async function readJobFile(path) {
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail(
      'job-unreadable',
      `cannot read the pending job at ${path}: ${error.code ?? error.message}`,
      error,
    )
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    fail('job-corrupt', `the pending job at ${path} is not valid JSON`, error)
  }
  return normalizeJob(parsed)
}

function normalizeJob(job) {
  req(isObj(job), 'job-invalid', 'a pending job must be a plain object')
  const scoped = job.schema === CONTEXT_JOB_SCHEMA
  for (const field of REQUIRED_FIELDS) {
    if (scoped && field === 'projectId') continue
    req(job[field] != null, 'job-invalid', `a pending job must carry ${field}`)
  }
  req(
    isSafeJobId(job.jobId),
    'job-id-invalid',
    `not a safe pending job id: ${JSON.stringify(job.jobId)}`,
  )
  req(nonBlank(job.sessionId), 'job-invalid', 'a pending job must name its session')
  if (scoped) {
    req(isContextJob(job), 'job-invalid', 'a context job must carry the complete captured target')
  } else {
    req(
      !CONTEXT_JOB.test(job.jobId) &&
        job.target === undefined &&
        job.areaId === undefined &&
        (job.schema === undefined || job.schema === PENDING_SCHEMA) &&
        nonBlank(job.projectId),
      'job-invalid',
      'a pending job must name its project',
    )
  }
  for (const field of ['fromSeq', 'toSeq']) {
    req(
      Number.isSafeInteger(job[field]) && job[field] >= 0,
      'job-invalid',
      `a pending job must carry a non-negative integer ${field}`,
    )
  }
  req(job.fromSeq <= job.toSeq, 'job-invalid', 'a pending job range must not end before it starts')
  req(nonBlank(job.state), 'job-invalid', 'a pending job must carry a state')
  req(
    Array.isArray(job.allowedEvents),
    'job-invalid',
    'a pending job must carry its allowedEvents list',
  )
  req(typeof job.safeInput === 'string', 'job-invalid', 'a pending job must carry its safeInput')
  return JSON.parse(JSON.stringify({ schema: PENDING_SCHEMA, ...job }))
}

/** Validate the v2 owner and area before distillation or reading durable state. */
export function isContextJob(job) {
  const target = job?.target
  if (
    !isObj(job) ||
    job.schema !== CONTEXT_JOB_SCHEMA ||
    !isObj(target) ||
    Object.keys(target).length !== 6 ||
    !isUuidV4(job.areaId) ||
    !isSafeJobId(job.jobId) ||
    !CONTEXT_JOB.test(job.jobId) ||
    job.origin !== undefined ||
    typeof target.atRoot !== 'boolean' ||
    !hash(target.vaultHash) ||
    !hash(target.locator) ||
    !Number.isSafeInteger(target.generation) ||
    target.generation < 1
  )
    return false
  if (target.kind === 'library')
    return job.projectId === null && !target.atRoot && target.source === 'personal'
  return (
    target.kind === 'project' &&
    isUuidV4(job.projectId) &&
    ['legacy-pointer', 'worktree', 'local-map', 'git'].includes(target.source)
  )
}

function normalizeProcessed(record) {
  req(isObj(record), 'processed-invalid', 'a processed record must be a plain object')
  req(nonBlank(record.sessionId), 'processed-invalid', 'a processed record must name its session')
  req(Array.isArray(record.ranges), 'processed-invalid', 'a processed record must carry ranges')
  const ranges = record.ranges.map((entry) => {
    req(
      Array.isArray(entry) && entry.length === 2,
      'processed-invalid',
      'every processed range must be a [from,to] pair',
    )
    const [from, to] = entry
    req(
      Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && to >= from,
      'processed-invalid',
      `not a valid processed range: ${from}..${to}`,
    )
    return [from, to]
  })
  return JSON.parse(
    JSON.stringify({
      schema: PROCESSED_SCHEMA,
      sessionId: record.sessionId,
      ranges: mergeRanges(ranges),
      jobId: typeof record.jobId === 'string' ? record.jobId : null,
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    }),
  )
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [from, to] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && from <= last[1] + 1) {
      if (to > last[1]) last[1] = to
      continue
    }
    merged.push([from, to])
  }
  while (merged.length > MAX_PROCESSED_RANGES) {
    merged.splice(0, 2, [merged[0][0], merged[1][1]])
  }
  return merged
}
