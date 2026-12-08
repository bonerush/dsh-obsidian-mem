// @ts-check
// Durable review proposals under `<dataRoot>/curation/proposals/<projectId>/` (Task 3).
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { CURATION_REVIEW_CODES } from './curation-codes.js'
import {
  CURATION_FILE_MODE,
  CurationStateError,
  assertCurationDate,
  curationRoot,
  isHex64,
  isPlainObject,
  reqRange,
  requireCurationBinding,
  requireCurationDataRoot,
  requireProjectNotePath,
  writeCurationJson,
} from './curation-state.js'
import { fsyncDirectory } from './fs-atomic.js'
import { sha256Hex } from './index-db.js'
import { resolveVaultRoot } from './paths.js'
import { isUuidV4 } from './pointer.js'
import {
  PrivateStateError,
  canonicalJson,
  readPrivateJson as readRawPrivateJson,
} from './private-state.js'
import { withVaultLock } from './transaction.js'

/** Schema version of one persisted proposal. */
export const PROPOSAL_SCHEMA = 1
export { CURATION_REVIEW_CODES }
/** Valid lifecycle states for a curation proposal. */
export const PROPOSAL_STATES = Object.freeze(['pending', 'applied', 'rejected', 'retired'])
const ALLOWED_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['applied', 'rejected', 'retired']),
  applied: Object.freeze([]),
  rejected: Object.freeze(['retired']),
  retired: Object.freeze([]),
})
const EXECUTABLE_KINDS = Object.freeze({
  supersede: 'supersede',
  'near-duplicate': 'create-separate',
})
/** Scanner finding kinds recorded as review-only proposals. */
export const REVIEW_FINDING_KINDS = Object.freeze([
  'expired-review',
  'dead-wikilink',
  'missing-provenance',
  'near-duplicate',
])
/** Maximum proposal JSON size in bytes. */
export const MAX_PROPOSAL_BYTES = 64 * 1024
/** Maximum rows returned by `listCurationProposals`. */
export const MAX_LIST_LIMIT = 200
/** Maximum length for stored reason/note text. */
export const MAX_REASON_CHARS = 2_048
/** Maximum length for `itemKey` and bounded text fields. */
export const MAX_ITEM_KEY_CHARS = 512

const RECONCILE_REASON = 'a later curation pass examined this evidence and no longer finds it'
const boundedText = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null)
const nonEmpty = (v) => typeof v === 'string' && v !== ''
const pathsOf = (r) => r.sources.map((s) => s.path)
const toRetiredRow = (r) => ({
  proposalId: r.proposalId,
  kind: r.kind,
  state: r.state,
  paths: pathsOf(r),
  reason: r.retiredReason,
})
const isPendingFinding = (r) =>
  r.state === 'pending' && r.operation === null && REVIEW_FINDING_KINDS.includes(r.kind)
const findingPathsOf = (f) =>
  (Array.isArray(f?.paths) && f.paths.length > 0 ? f.paths : [f?.path]).filter(nonEmpty)

/** Raised when a proposal cannot be trusted, placed or edited. */
export class CurationError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: Error}} [options] */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CurationError'
    this.code = code
  }
}

function requireText(value, field, maxChars) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new RangeError(`${field} must be a non-blank string`)
  reqRange(
    maxChars === undefined || /** @type {string} */ (value).length <= maxChars,
    `${field} is ${/** @type {string} */ (value).length} characters, over the ${maxChars} bound`,
  )
  return /** @type {string} */ (value)
}

function normalizeSources(sources) {
  reqRange(Array.isArray(sources), 'a proposal carries an array of sources')
  const byPath = new Map()
  for (const s of sources) {
    reqRange(isPlainObject(s), 'a proposal source must be a plain object')
    const path = requireText(s.path, 'a proposal source path')
    const hash = requireText(s.hash, `the hash of ${path}`)
    reqRange(isHex64(hash), `the hash of ${path} must be the sha256 of its bytes`)
    const id = s.id == null ? null : requireText(s.id, 'a source id')
    if (!byPath.has(path)) byPath.set(path, { id, path, hash })
  }
  return [...byPath.values()].sort((l, r) => (l.path < r.path ? -1 : 1))
}

function normalizeOperation(operation, kind) {
  reqRange(isPlainObject(operation), 'an executable proposal needs an operation object')
  const cand = /** @type {Record<string, any>} */ (operation)
  const expected = EXECUTABLE_KINDS[kind]
  reqRange(
    cand.kind === expected,
    `a ${kind} proposal carries a ${expected} operation, not ${JSON.stringify(cand.kind)}`,
  )
  reqRange(
    isPlainObject(cand.item),
    'an executable proposal carries the whole validated candidate item',
  )
  if (expected !== 'supersede') return { kind: expected, item: cand.item }
  return {
    kind: expected,
    supersedesId: requireText(cand.supersedesId, 'a supersede operation needs the id it replaces'),
    item: cand.item,
  }
}

const reviewOf = (i) => ({
  reason: boundedText(i.reason, MAX_REASON_CHARS),
  title: boundedText(i.title, MAX_ITEM_KEY_CHARS),
  target: boundedText(i.target, MAX_ITEM_KEY_CHARS),
  missing: Array.isArray(i.missing)
    ? i.missing.filter((v) => typeof v === 'string').slice(0, 16)
    : null,
})

function normalizeEvidence(evidence) {
  if (evidence == null) return []
  reqRange(Array.isArray(evidence), 'proposal evidence must be an array of sequence numbers')
  for (const v of evidence) {
    reqRange(
      Number.isSafeInteger(v) && v >= 0,
      `proposal evidence holds only non-negative integers, not ${JSON.stringify(v)}`,
    )
  }
  return [...evidence]
}

/** Directory holding one project's proposals. @param {string} dataRoot @param {string} projectId @returns {string} */
export function curationProposalDir(dataRoot, projectId) {
  requireCurationDataRoot(dataRoot)
  reqRange(isUuidV4(projectId), 'a proposal store needs a UUIDv4 project id')
  return join(curationRoot(dataRoot), 'proposals', projectId)
}

/** Path of one proposal JSON document. @param {string} dataRoot @param {string} projectId @param {string} proposalId @returns {string} */
export function curationProposalPath(dataRoot, projectId, proposalId) {
  const dir = curationProposalDir(dataRoot, projectId)
  reqRange(isHex64(proposalId), 'a proposal id must be the 64-hex sha256 of its identity')
  return join(dir, `${proposalId}.json`)
}

async function publishExclusive(path, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  let handle = null
  try {
    handle = await fs.open(temporary, 'wx', CURATION_FILE_MODE)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await fs.link(temporary, path)
    await fsyncDirectory(dirname(path))
  } finally {
    try {
      await handle?.close()
    } finally {
      await fs.rm(temporary, { force: true })
    }
  }
}

/** @param {string} path @param {string} projectId @param {string} proposalId @returns {Promise<Record<string, any>|null>} */
async function readRecord(path, projectId, proposalId) {
  let raw
  try {
    raw = await readRawPrivateJson(path, { maxBytes: MAX_PROPOSAL_BYTES })
  } catch (error) {
    if (!(error instanceof PrivateStateError)) throw error
    const code =
      error.code === 'state-not-a-file' || error.code === 'state-symlink'
        ? 'state-not-a-file'
        : error.code === 'state-oversize'
          ? 'state-oversize'
          : error.code === 'state-corrupt'
            ? 'state-corrupt'
            : 'state-unreadable'
    throw new CurationStateError(code, error.message, {
      cause: error.cause instanceof Error ? error.cause : error,
    })
  }
  if (raw === null) return null
  if (!isPlainObject(raw))
    throw new CurationStateError('proposal-invalid', 'a proposal must be a plain object')
  if (raw.version !== PROPOSAL_SCHEMA) {
    throw new CurationStateError(
      'proposal-version',
      `a proposal must be version ${PROPOSAL_SCHEMA}, not ${JSON.stringify(raw.version)}`,
    )
  }
  if (raw.proposalId !== proposalId) {
    throw new CurationStateError(
      'proposal-mismatch',
      `${path} carries proposal id ${JSON.stringify(raw.proposalId)}, not ${proposalId}`,
    )
  }
  if (raw.projectId !== projectId) {
    throw new CurationStateError(
      'proposal-mismatch',
      `${path} belongs to project ${JSON.stringify(raw.projectId)}, not ${projectId}`,
    )
  }
  if (!PROPOSAL_STATES.includes(raw.state)) {
    throw new CurationStateError(
      'proposal-state',
      `a stored proposal state must be one of ${PROPOSAL_STATES.join(', ')}, not ${JSON.stringify(raw.state)}`,
    )
  }
  return { ...raw, sources: normalizeSources(raw.sources ?? []) }
}

/** Snapshot exact bytes/hashes of a risky candidate's target note(s) through the vault jail. @param {object} binding @param {{supersedesId?: string|null, twin?: object|null, home?: string}} [input] @returns {Promise<Array<{id: string|null, path: string, hash: string}>>} */
export async function snapshotProposalSources(
  binding,
  { supersedesId = null, twin = null, home } = {},
) {
  const project = requireCurationBinding(binding)
  const wanted = []
  if (nonEmpty(supersedesId)) {
    if (!nonEmpty(twin?.path)) {
      throw new CurationError(
        'proposal-source-missing',
        `the candidate supersedes ${supersedesId}, but no resolved path was supplied to snapshot`,
      )
    }
    wanted.push({ id: supersedesId, path: twin.path })
  } else if (twin != null) {
    if (!nonEmpty(twin.path)) {
      throw new CurationError(
        'proposal-source-missing',
        'the duplicate lookup returned no vault path',
      )
    }
    wanted.push({ id: nonEmpty(twin.id) ? twin.id : null, path: twin.path })
  }
  if (wanted.length === 0) {
    throw new CurationError(
      'proposal-source-missing',
      'a proposal needs at least one source: neither a supersede target nor a twin was supplied',
    )
  }
  const root = (await resolveVaultRoot(project.vaultRoot, { home })).root
  const sources = []
  for (const t of wanted) {
    try {
      await requireProjectNotePath(project, t.path, { home })
    } catch (error) {
      if (error instanceof CurationError) throw error
      const e = /** @type {any} */ (error)
      throw new CurationError(
        'proposal-source-unsafe',
        `${t.path} is not a note this project owns: ${e.code ?? e.message}`,
        { cause: e },
      )
    }
    try {
      const bytes = await fs.readFile(await fs.realpath(join(root, ...t.path.split('/'))))
      sources.push({ id: t.id, path: t.path, hash: sha256Hex(bytes) })
    } catch (error) {
      const e = /** @type {any} */ (error)
      throw new CurationError(
        'proposal-source-unreadable',
        `cannot read ${t.path}: ${e.code ?? e.message}`,
        { cause: e },
      )
    }
  }
  return normalizeSources(sources)
}

/** Persist one proposal idempotently; conflicting content under the same ID throws `proposal-conflict`. @param {object} input @returns {Promise<object>} */
export async function saveCurationProposal(input) {
  return (await saveProposalResult(input)).record
}

function assertMatchesHash(existing, contentHash, proposalId) {
  if (existing === null) {
    throw new CurationError('proposal-conflict', `${proposalId} exists but could not be read back`)
  }
  if (existing.contentHash !== contentHash) {
    throw new CurationError(
      'proposal-conflict',
      `${proposalId} already exists with different content; a decided proposal is never rewritten`,
    )
  }
  return { record: existing, created: false }
}

function parseOperationField(input, kind, executable) {
  const hasOp = input.operation != null
  if (!executable && hasOp) {
    throw new CurationError(
      'proposal-kind-operation',
      `a ${kind} proposal is review-only and cannot carry an executable operation`,
    )
  }
  let operation = null
  if (hasOp) {
    try {
      operation = normalizeOperation(input.operation, kind)
    } catch (error) {
      throw new CurationError('proposal-operation', /** @type {Error} */ (error).message, {
        cause: /** @type {Error} */ (error),
      })
    }
  }
  if (executable && operation === null && input.reviewOnly !== true) {
    throw new CurationError(
      'proposal-kind-operation',
      `a ${kind} proposal is executable and must carry its operation`,
    )
  }
  return operation
}

async function saveProposalResult(input) {
  reqRange(isPlainObject(input), 'a proposal must be a plain object')
  const dataRoot = requireCurationDataRoot(input.dataRoot)
  const projectId = requireText(input.projectId, 'proposal projectId')
  reqRange(isUuidV4(projectId), 'proposal projectId must be a UUIDv4')
  const itemKey = requireText(input.itemKey, 'proposal itemKey', MAX_ITEM_KEY_CHARS)
  if (typeof input.kind !== 'string' || input.kind.trim() === '') {
    throw new CurationError('proposal-kind', 'proposal kind must be a non-blank string')
  }
  const kind = input.kind
  const executable = EXECUTABLE_KINDS[kind] !== undefined
  if (!executable && !REVIEW_FINDING_KINDS.includes(kind)) {
    throw new CurationError(
      'proposal-kind',
      `proposal kind must be one of ${[...Object.keys(EXECUTABLE_KINDS), ...REVIEW_FINDING_KINDS].join(', ')}, not ${JSON.stringify(kind)}`,
    )
  }
  const operation = parseOperationField(input, kind, executable)
  const sources = normalizeSources(input.sources ?? [])
  const evidence = normalizeEvidence(input.evidence)
  const review = operation === null ? reviewOf(input) : null
  const now = assertCurationDate(input.now ?? new Date(), 'a proposal clock must be a valid Date')
  const reviewed = input.proposalId ?? null
  reqRange(
    reviewed === null || isHex64(reviewed),
    'a proposal id must be the 64-hex sha256 of its identity',
  )
  const proposalId =
    reviewed ??
    sha256Hex(
      canonicalJson({
        projectId,
        itemKey,
        kind,
        sources: Object.fromEntries(sources.map((s) => [s.path, s.hash])),
      }),
    )
  const contentHash = sha256Hex(
    canonicalJson({ projectId, itemKey, kind, review, operation, evidence }),
  )
  const path = curationProposalPath(dataRoot, projectId, proposalId)

  const existing = await readRecord(path, projectId, proposalId)
  if (existing !== null) return assertMatchesHash(existing, contentHash, proposalId)

  const iso = now.toISOString()
  const record = {
    version: PROPOSAL_SCHEMA,
    proposalId,
    projectId,
    itemKey,
    kind,
    state: 'pending',
    reason:
      boundedText(input.reason, MAX_REASON_CHARS) ??
      (operation === null
        ? null
        : operation.kind === 'supersede'
          ? 'a distilled conclusion proposes to supersede an existing note'
          : 'a distilled candidate restates a note that already exists'),
    contentHash,
    sources,
    operation,
    evidence,
    review,
    createdAt: iso,
    seenAt: iso,
    decidedAt: null,
    retiredAt: null,
    retiredReason: null,
  }
  const size = Buffer.byteLength(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
  if (size > MAX_PROPOSAL_BYTES) {
    throw new CurationError(
      'proposal-oversize',
      `this proposal would hold ${size} bytes, over the ${MAX_PROPOSAL_BYTES}-byte bound`,
    )
  }
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    await publishExclusive(path, record)
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'EEXIST') throw error
    return assertMatchesHash(await readRecord(path, projectId, proposalId), contentHash, proposalId)
  }
  return { record, created: true }
}

/** Read one stored proposal or `null`. @param {{dataRoot: string, projectId: string, proposalId: string}} input @returns {Promise<object|null>} */
export function readCurationProposal({ dataRoot, projectId, proposalId }) {
  return readRecord(curationProposalPath(dataRoot, projectId, proposalId), projectId, proposalId)
}

/** List one project's proposals shallowly, bounded by `limit`. @param {{dataRoot: string, projectId: string, state?: string|null, limit?: number}} input @returns {Promise<{projectId: string, total: number, truncated: boolean, proposals: object[], unreadable: string[], missingDir?: boolean}>} */
export async function listCurationProposals({
  dataRoot,
  projectId,
  state = null,
  limit = MAX_LIST_LIMIT,
}) {
  reqRange(
    state === null || PROPOSAL_STATES.includes(state),
    `a proposal state filter must be one of ${PROPOSAL_STATES.join(', ')}`,
  )
  reqRange(
    Number.isSafeInteger(limit) && limit > 0 && limit <= MAX_LIST_LIMIT,
    `a proposal listing limit must be an integer in 1..${MAX_LIST_LIMIT}`,
  )
  /** @type {any[]} */
  const rows = []
  const { unreadable, missingDir } = await visitProposalRecords(dataRoot, projectId, (r) => {
    if (state !== null && r.state !== state) return
    rows.push({
      proposalId: r.proposalId,
      kind: r.kind,
      state: r.state,
      reason: r.reason,
      reviewOnly: r.operation === null,
      itemKey: r.itemKey,
      paths: pathsOf(r),
      createdAt: r.createdAt,
      seenAt: r.seenAt,
      decidedAt: r.decidedAt,
      decidedBy: r.decidedBy ?? null,
    })
  })
  if (missingDir)
    return { projectId, total: 0, truncated: false, proposals: [], unreadable, missingDir: true }
  rows.sort((l, r) =>
    l.createdAt === r.createdAt
      ? l.proposalId < r.proposalId
        ? -1
        : 1
      : l.createdAt > r.createdAt
        ? -1
        : 1,
  )
  return {
    projectId,
    total: rows.length,
    truncated: rows.length > limit,
    proposals: rows.slice(0, limit),
    unreadable,
  }
}

async function visitProposalRecords(dataRoot, projectId, visit) {
  const dir = curationProposalDir(dataRoot, projectId)
  let names
  try {
    names = await fs.readdir(dir)
  } catch (error) {
    const e = /** @type {any} */ (error)
    if (e.code === 'ENOENT') return { unreadable: [], missingDir: true }
    throw new CurationStateError('state-unreadable', `cannot list ${dir}: ${e.code ?? e.message}`, {
      cause: e,
    })
  }
  const unreadable = []
  for (const name of names.sort()) {
    if (!/^[0-9a-f]{64}\.json$/u.test(name)) continue
    const id = name.slice(0, -5)
    try {
      const record = await readRecord(join(dir, name), projectId, id)
      if (record !== null) visit(record)
    } catch (error) {
      if (!(error instanceof CurationStateError)) throw error
      unreadable.push(id)
    }
  }
  return { unreadable, missingDir: false }
}

/** Stable identity key shared by `recordCurationFindings` and `reconcileCurationFindings`. @param {string} kind @param {string[]} paths @returns {string} */
export const curationFindingKey = (kind, paths) => `scan:${kind}:${[...paths].sort().join('|')}`

/** Transition one proposal's state and record provenance under the vault lock. @param {{binding: object, dataRoot: string, proposalId: string, state: string, reason?: string|null, decidedBy?: 'human'|'auto'|null, decidedByModel?: string|null, decisionNote?: string|null, now?: Date, home?: string}} input @returns {Promise<object>} */
export async function markCurationProposal({
  binding,
  dataRoot,
  proposalId,
  state,
  reason = null,
  decidedBy = null,
  decidedByModel = null,
  decisionNote = null,
  now = new Date(),
  home,
}) {
  const project = requireCurationBinding(binding)
  const path = curationProposalPath(dataRoot, project.projectId, proposalId)
  if (typeof state !== 'string' || !PROPOSAL_STATES.includes(state)) {
    throw new CurationError(
      'proposal-state',
      `a proposal state must be one of ${PROPOSAL_STATES.join(', ')}, not ${JSON.stringify(state)}`,
    )
  }
  reqRange(
    decidedBy === null || decidedBy === 'human' || decidedBy === 'auto',
    "a proposal's decidedBy must be 'human', 'auto' or null",
  )
  assertCurationDate(now, 'a proposal clock must be a valid Date')
  const model = boundedText(decidedByModel, MAX_REASON_CHARS)
  const note = boundedText(decisionNote, MAX_REASON_CHARS)
  const transitionReason = boundedText(reason, MAX_REASON_CHARS)
  return withVaultLock(
    project,
    async () => {
      const existing = await readRecord(path, project.projectId, proposalId)
      if (existing === null)
        throw new CurationError(
          'proposal-missing',
          `no proposal ${proposalId} exists for this project`,
        )
      if (existing.state === state) return existing
      if (!ALLOWED_TRANSITIONS[existing.state].includes(state)) {
        throw new CurationError(
          'proposal-state',
          `${proposalId} is ${existing.state} and cannot become ${state}`,
        )
      }
      const iso = now.toISOString()
      const updated = {
        ...existing,
        state,
        reason: transitionReason ?? existing.reason ?? null,
        decidedAt: iso,
        retiredAt: state === 'retired' ? iso : existing.retiredAt,
        retiredReason:
          state === 'retired'
            ? (transitionReason ?? existing.retiredReason)
            : existing.retiredReason,
        decidedBy: decidedBy ?? existing.decidedBy ?? null,
        decidedByModel: model ?? existing.decidedByModel ?? null,
        decisionNote: note ?? existing.decisionNote ?? null,
      }
      await writeCurationJson(path, updated, { durable: true })
      return updated
    },
    { dataRoot, home },
  )
}

async function readFindingSources(project, kind, paths, home) {
  for (const p of paths) await requireProjectNotePath(project, p, { home })
  const sources = []
  for (const p of [...paths].sort()) {
    try {
      const bytes = await fs.readFile(join(project.vaultRoot, ...p.split('/')))
      sources.push({ id: null, path: p, hash: sha256Hex(bytes) })
    } catch (error) {
      const e = /** @type {any} */ (error)
      throw new CurationError(
        'proposal-source-unreadable',
        `cannot read ${p} to record a ${kind} finding: ${e.code ?? e.message}`,
        { cause: e },
      )
    }
  }
  return sources
}

/** Record judgment-dependent scan findings as review-only proposals and retire stale ones. @param {{binding: object, dataRoot: string, findings: object[], home?: string, now?: Date}} input @returns {Promise<{projectId: string, created: object[], updated: object[], retired: object[], replayed: object[], skipped: number, unreadable: string[], processingTruncated: boolean}>} */
export async function recordCurationFindings({
  binding,
  dataRoot,
  findings,
  home,
  now = new Date(),
}) {
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  reqRange(Array.isArray(findings), 'recordCurationFindings needs an array of findings')
  const created = [],
    updated = [],
    retired = [],
    replayed = []
  let skipped = 0
  /** @type {Map<string, string[]>} */
  const openBySubject = new Map()
  const pending = await visitProposalRecords(dataRoot, project.projectId, (row) => {
    if (!isPendingFinding(row)) return
    let ids = openBySubject.get(row.itemKey)
    if (!ids) openBySubject.set(row.itemKey, (ids = []))
    ids.push(row.proposalId)
  })
  for (const f of findings) {
    reqRange(f !== null && typeof f === 'object', 'a curation finding must be a plain object')
    if (!REVIEW_FINDING_KINDS.includes(f.kind)) {
      skipped += 1
      continue
    }
    const paths = findingPathsOf(f)
    reqRange(paths.length > 0, `a ${f.kind} finding must name the note or notes it is about`)
    const itemKey = curationFindingKey(f.kind, paths)
    const saved = await saveProposalResult({
      dataRoot,
      now,
      projectId: project.projectId,
      itemKey,
      kind: f.kind,
      reviewOnly: true,
      reason: f.message,
      title: f.title,
      target: f.target,
      missing: f.missing,
      sources: await readFindingSources(project, f.kind, paths, home),
    })
    const rec = saved.record
    const row = {
      proposalId: rec.proposalId,
      kind: rec.kind,
      state: rec.state,
      paths: pathsOf(rec),
      reason: rec.reason,
      operation: rec.operation,
    }
    ;(saved.created ? created : replayed).push(row)
    for (const proposalId of openBySubject.get(itemKey) ?? []) {
      if (proposalId === rec.proposalId) continue
      const stale = await markCurationProposal({
        binding: project,
        dataRoot,
        proposalId,
        state: 'retired',
        reason: 'a later scan found that this finding\u2019s evidence has changed',
        now,
        home,
      })
      retired.push(toRetiredRow(stale))
    }
  }
  return {
    projectId: project.projectId,
    created,
    updated,
    retired,
    replayed,
    skipped,
    unreadable: pending.unreadable,
    processingTruncated: false,
  }
}

/** Retire pending review-only proposals whose inspected evidence no longer reproduces. @param {{binding: object, dataRoot: string, home?: string, scan: object, now?: Date}} input @returns {Promise<{retired: Array<{proposalId: string, kind: string, state: string, paths: string[], reason: string|null}>, scanned: number, truncated: false, reason: string|null}>} */
export async function reconcileCurationFindings({
  binding,
  dataRoot,
  home,
  scan,
  now = new Date(),
}) {
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  assertCurationDate(now, 'a reconciliation clock must be a valid Date')
  reqRange(isPlainObject(scan), 'reconciling findings needs the pass that just ran')
  reqRange(
    Array.isArray(scan.examinedPaths) && Array.isArray(scan.findings),
    'a pass names the paths it examined and the findings it published',
  )
  const examined = new Set(scan.examinedPaths.filter((p) => typeof p === 'string'))
  const currentKeys = new Set()
  let resolverTruncated = false
  for (const f of scan.findings) {
    if (!f || typeof f !== 'object') continue
    if (f.kind === 'resolver-truncated') resolverTruncated = true
    const paths = findingPathsOf(f)
    if (typeof f.kind === 'string' && paths.length > 0)
      currentKeys.add(curationFindingKey(f.kind, paths))
  }
  const complete = scan.complete === true,
    truncated = scan.truncated === true
  /** @type {Array<{proposalId: string, kind: string, paths: string[]}>} */
  const pendingRows = []
  let visited
  try {
    visited = await visitProposalRecords(dataRoot, project.projectId, (r) => {
      if (isPendingFinding(r))
        pendingRows.push({ proposalId: r.proposalId, kind: r.kind, paths: pathsOf(r) })
    })
  } catch (error) {
    if (error instanceof CurationStateError)
      return { retired: [], scanned: 0, truncated: false, reason: error.code }
    throw error
  }
  const retired = []
  for (const row of pendingRows) {
    if (row.paths.length === 0 || !row.paths.every((p) => examined.has(p))) continue
    if (currentKeys.has(curationFindingKey(row.kind, row.paths))) continue
    if (row.kind === 'dead-wikilink' && (resolverTruncated || !complete)) continue
    if (row.kind === 'near-duplicate' && !(complete && !truncated)) continue
    try {
      retired.push(
        toRetiredRow(
          await markCurationProposal({
            binding: project,
            dataRoot,
            proposalId: row.proposalId,
            state: 'retired',
            reason: RECONCILE_REASON,
            now,
            home,
          }),
        ),
      )
    } catch (error) {
      if (
        error instanceof CurationError &&
        (error.code === 'proposal-state' || error.code === 'proposal-missing')
      )
        continue
      throw error
    }
  }
  return {
    retired,
    scanned: pendingRows.length,
    truncated: false,
    reason: visited.unreadable.length > 0 ? 'state-unreadable' : null,
  }
}
