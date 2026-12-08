// What an approved proposal may become, and what a refused one says (Task 7).
import { randomUUID } from 'node:crypto'
import {
  promises as fs,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

import {
  CurationError,
  MAX_REASON_CHARS,
  PROPOSAL_STATES,
  curationProposalDir,
  markCurationProposal,
  readCurationProposal,
} from './curation-proposals.js'
import {
  CurationStateError,
  assertCurationDate,
  isPlainObject,
  reqRange,
  requireCurationBinding,
} from './curation-state.js'
import { parseNote } from './frontmatter.js'
import { renameSyncWithRetry } from './fs-atomic.js'
import { sha256Hex } from './index-db.js'
import { MemoryError, assertPluginOwnedNote, createMemoryWithId, normalizeDeps } from './memory.js'
import { resolveVaultFile } from './paths.js'
import { TransactionError, hasTransactionEvidence } from './transaction.js'

/** Operation kinds this module can execute. */
export const EXECUTABLE_OPERATIONS = Object.freeze(['create-separate', 'supersede'])
const REQUEST_FIELDS = Object.freeze([
  'type',
  'title',
  'body',
  'tags',
  'confidence',
  'assertion',
  'status',
])
const DECISIONS = Object.freeze(['apply', 'reject'])
const nonEmpty = (v) => typeof v === 'string' && v !== ''

const OWNERSHIP_CODES = Object.freeze({
  'human-owned': 'human-owned',
  'ownership-unproven': 'ownership-unproven',
  'ownership-mismatch': 'ownership-mismatch',
})
const STORE_CODES = Object.freeze({
  'proposal-state': 'proposal-not-current',
  'proposal-missing': 'proposal-missing',
})
const TRANSACTION_CODES = Object.freeze({
  'source-changed': 'source-changed',
  'hash-mismatch': 'source-changed',
  'target-changed': 'source-changed',
  'unsafe-path': 'source-unsafe',
  'lock-timeout': 'lock-timeout',
  'invalid-request': 'operation-invalid',
  'target-exists': 'proposal-not-current',
  'txid-in-use': 'proposal-not-current',
})
const MEMORY_CODES = Object.freeze({
  'human-owned': 'human-owned',
  'id-taken': 'proposal-not-current',
})
const STATE_CODES = Object.freeze({
  'state-unreadable': 'proposal-unreadable',
  'state-not-a-file': 'proposal-unreadable',
  'state-oversize': 'proposal-unreadable',
  'state-corrupt': 'proposal-unreadable',
  'proposal-invalid': 'proposal-unreadable',
  'proposal-version': 'proposal-unreadable',
  'proposal-mismatch': 'proposal-unreadable',
  'proposal-state': 'proposal-unreadable',
})

/** One reviewed operation was refused before, or instead of, being applied. */
export class CurationReviewError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: Error}} [options] */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CurationReviewError'
    this.code = code
  }
}

function requestFields(operation) {
  if (!isPlainObject(operation))
    throw new CurationReviewError(
      'operation-invalid',
      'there is no operation object here, so there is nothing to apply',
    )
  if (!EXECUTABLE_OPERATIONS.includes(operation.kind)) {
    throw new CurationReviewError(
      'operation-not-executable',
      `this build applies ${EXECUTABLE_OPERATIONS.join(' and ')} only, not ${JSON.stringify(operation.kind)}`,
    )
  }
  const item = operation.item
  if (!isPlainObject(item))
    throw new CurationReviewError(
      'operation-invalid',
      'the operation carries no validated candidate item to write',
    )
  const req = {}
  for (const f of REQUEST_FIELDS) if (item[f] !== undefined) req[f] = item[f]
  for (const f of ['type', 'title', 'body']) {
    if (typeof req[f] !== 'string' || req[f].trim() === '') {
      throw new CurationReviewError(
        'operation-invalid',
        `the reviewed candidate has no usable ${f}, so it cannot be written`,
      )
    }
  }
  for (const f of ['preassignedId', 'idempotencyKey']) if (nonEmpty(item[f])) req[f] = item[f]
  return req
}

/** Apply one approved memory operation through the exclusive-create transaction path. @param {object} binding @param {{operation: object, expectedSourceHashes?: Array<{path: string, hash: string}>, idempotencyKey?: string}} request @param {object} [deps] @returns {Promise<object>} */
export async function applyReviewedMemory(binding, request, deps = {}) {
  const options = normalizeDeps(deps)
  reqRange(isPlainObject(request), 'a reviewed operation must be a plain object')
  const write = {
    ...requestFields(request.operation),
    ...(request.operation.kind === 'supersede'
      ? { supersedes: request.operation.supersedesId }
      : {}),
    ...(nonEmpty(request.idempotencyKey) ? { idempotencyKey: request.idempotencyKey } : {}),
  }
  return createMemoryWithId(binding, write, {
    ...options,
    expectedSourceHashes: Array.isArray(request.expectedSourceHashes)
      ? request.expectedSourceHashes
      : [],
  })
}

async function probeProjectSource(project, path) {
  if (!nonEmpty(path) || !path.startsWith(`${project.relativeDir}/`)) {
    return {
      ok: false,
      code: 'source-unsafe',
      message: `${path} is not inside ${project.relativeDir}, so this project does not own it`,
    }
  }
  const abs = join(project.vaultRoot, ...path.split('/'))
  let stats
  try {
    stats = await fs.lstat(abs)
  } catch (cause) {
    return {
      ok: false,
      code: cause.code === 'ENOENT' ? 'source-changed' : 'source-unsafe',
      message: `cannot read ${path}: ${cause.code ?? cause.message}`,
      cause,
    }
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    return {
      ok: false,
      code: 'source-unsafe',
      message: `${path} is not a regular file in the vault, so it is never treated as evidence`,
    }
  }
  try {
    const bytes = await fs.readFile(abs)
    return { ok: true, bytes, hash: sha256Hex(bytes) }
  } catch (cause) {
    return {
      ok: false,
      code: 'source-changed',
      message: `cannot read ${path}: ${cause.code ?? cause.message}`,
      cause,
    }
  }
}

async function assertSourcesHeld(binding, proposal) {
  const project = requireCurationBinding(binding)
  for (const s of proposal.sources) {
    const res = await probeProjectSource(project, s.path)
    if (!res.ok)
      throw new CurationReviewError(
        res.code === 'source-unsafe' ? 'source-unsafe' : 'source-changed',
        res.message,
        res.cause ? { cause: res.cause } : undefined,
      )
    if (res.hash !== s.hash) {
      throw new CurationReviewError(
        'source-changed',
        `${s.path} changed after this proposal was scanned, so the decision no longer refers to what was read`,
      )
    }
    if (proposal.operation?.kind !== 'supersede') continue
    try {
      assertPluginOwnedNote(parseNote(res.bytes), s.path, { expectId: s.id ?? undefined })
    } catch (error) {
      if (!(error instanceof MemoryError)) throw error
      const code = OWNERSHIP_CODES[error.code]
      if (code === undefined) throw error
      throw new CurationReviewError(code, error.message, { cause: error })
    }
  }
}

const claimPath = (dataRoot, proposalId, project) =>
  join(curationProposalDir(dataRoot, project.projectId), `${proposalId}.claim`)

// Serialize claim mutations across processes via SQLite OS lock without holding the vault lock.
async function withClaimGuard(path, task) {
  let db
  try {
    const { DatabaseSync } = await import('node:sqlite')
    const guard = join(dirname(path), '.review-lock.sqlite')
    const nofollow =
      Number.isInteger(constants.O_NOFOLLOW) && constants.O_NOFOLLOW !== 0
        ? constants.O_NOFOLLOW
        : 0
    let existing = null
    try {
      existing = lstatSync(guard)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (existing !== null && (!existing.isFile() || existing.isSymbolicLink())) {
      throw new Error('review guard must be a regular, non-symlink private file with one hardlink')
    }
    const fd = openSync(guard, constants.O_RDWR | constants.O_CREAT | nofollow, 0o600)
    try {
      const opened = fstatSync(fd),
        named = lstatSync(guard)
      if (
        !opened.isFile() ||
        !named.isFile() ||
        opened.nlink !== 1 ||
        named.nlink !== 1 ||
        opened.ino !== named.ino ||
        opened.dev !== named.dev
      ) {
        throw new Error(
          'review guard must be a regular, non-symlink private file with one hardlink',
        )
      }
    } finally {
      closeSync(fd)
    }
    db = new DatabaseSync(guard)
    db.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE')
    const answer = task()
    db.exec('COMMIT')
    return answer
  } catch (cause) {
    throw new CurationReviewError(
      'review-lock-unavailable',
      `review claim guard is unavailable: ${cause.message}`,
      { cause },
    )
  } finally {
    db?.close()
  }
}

function readClaim(path) {
  try {
    const held = JSON.parse(readFileSync(path, 'utf8'))
    if (!held || typeof held.claimId !== 'string' || !Number.isInteger(held.pid) || held.pid <= 0) {
      throw new Error('review claim has no trustworthy owner; inspect it with reviewers stopped')
    }
    return held
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function claimIsStale(held) {
  if (!held || !Number.isInteger(held.pid) || held.pid <= 0) return false
  try {
    process.kill(held.pid, 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

async function claimReview({ dataRoot, proposalId, project, now }) {
  const path = claimPath(dataRoot, proposalId, project)
  return withClaimGuard(path, () => {
    const held = readClaim(path)
    if (held !== null && !claimIsStale(held)) return null
    const mine = { claimId: randomUUID(), pid: process.pid, at: now.toISOString() }
    const staged = join(dirname(path), `.${basename(path)}.${mine.claimId}.new`)
    const fd = openSync(staged, 'wx', 0o600)
    try {
      writeFileSync(fd, `${JSON.stringify(mine)}\n`, 'utf8')
      fsyncSync(fd)
      renameSyncWithRetry(staged, path)
      return mine.claimId
    } finally {
      closeSync(fd)
      rmSync(staged, { force: true })
    }
  })
}

const releaseClaim = ({ dataRoot, proposalId, project, claimId }) =>
  withClaimGuard(claimPath(dataRoot, proposalId, project), () => {
    const p = claimPath(dataRoot, proposalId, project)
    if (readClaim(p)?.claimId === claimId) rmSync(p, { force: true })
  }).catch(() => {})

function refusalCode(error) {
  if (error instanceof CurationReviewError) return error.code
  if (error instanceof CurationError) return STORE_CODES[error.code] ?? null
  if (error instanceof CurationStateError) return STATE_CODES[error.code] ?? null
  if (error instanceof TransactionError) return TRANSACTION_CODES[error.code] ?? null
  if (error instanceof MemoryError) return MEMORY_CODES[error.code] ?? null
  return null
}

function reviewerOf(reviewer) {
  if (reviewer == null) return { kind: 'human', model: null, note: null }
  reqRange(isPlainObject(reviewer), 'a reviewer must be an object carrying its kind')
  reqRange(
    reviewer.kind === 'human' || reviewer.kind === 'auto',
    `a reviewer kind must be 'human' or 'auto', not ${JSON.stringify(reviewer.kind)}`,
  )
  for (const f of ['model', 'note']) {
    reqRange(
      reviewer[f] == null || typeof reviewer[f] === 'string',
      `a reviewer ${f} must be a string, not ${JSON.stringify(reviewer[f])}`,
    )
  }
  return { kind: reviewer.kind, model: reviewer.model ?? null, note: reviewer.note ?? null }
}

const boundedSentence = (text) => {
  const pts = [...text]
  return pts.length <= MAX_REASON_CHARS ? text : pts.slice(0, MAX_REASON_CHARS).join('')
}
const rethrowOrRefuse = (error) => {
  const code = refusalCode(error)
  if (code === null) throw error
  return { status: 'refused', code, message: error.message }
}

function checkProposalPending(proposal, proposalId, notPendingMessage) {
  if (proposal === null)
    return {
      status: 'refused',
      code: 'proposal-missing',
      message: `no proposal ${proposalId} exists for this project`,
    }
  if (!PROPOSAL_STATES.includes(proposal.state) || proposal.state !== 'pending') {
    return { status: 'refused', code: 'proposal-not-current', message: notPendingMessage }
  }
  return null
}

async function rejectClaimedProposal(current, markOpts, provenance, project, ctx) {
  let started
  try {
    started = await hasTransactionEvidence(project, current.itemKey, ctx)
  } catch (cause) {
    if (cause instanceof TransactionError && cause.code === 'lock-timeout') throw cause
    throw new CurationReviewError(
      'review-recovery-required',
      `cannot establish that this proposal is safe to reject: ${cause.message}`,
      { cause },
    )
  }
  if (started) {
    throw new CurationReviewError(
      'review-recovery-required',
      'this proposal has a partial or committed application; rejection changes no source bytes. If you still approve it, confirm apply in the interactive review; otherwise inspect the transaction for manual resolution',
    )
  }
  const reason =
    provenance.kind === 'human'
      ? 'a human reviewed this candidate and rejected it'
      : provenance.note === null || provenance.note.trim() === ''
        ? 'an automatic review rejected this candidate'
        : boundedSentence(`an automatic review rejected this candidate: ${provenance.note}`)
  const rec = await markCurationProposal({ ...markOpts, state: 'rejected', reason })
  return { status: 'rejected', record: { proposalId: rec.proposalId, state: rec.state } }
}

/** Decide one parked proposal: claim it, verify invariants, then apply or reject. @param {object} input @returns {Promise<{status: string, receipt?: object, record?: object, code?: string, message?: string}>} */
export async function reviewCurationProposal(input) {
  const {
    dataRoot,
    proposalId,
    decision,
    binding,
    now = new Date(),
    home,
    lockTimeoutMs,
    pollMs,
    failAfter,
    notifyIndex,
    io,
    recover,
    reviewer = { kind: 'human' },
  } = input
  reqRange(DECISIONS.includes(decision), `a review decision must be one of ${DECISIONS.join(', ')}`)
  assertCurationDate(now, 'a review clock must be a valid Date')
  const provenance = reviewerOf(reviewer),
    project = requireCurationBinding(binding)

  let proposal
  try {
    proposal = await readCurationProposal({ dataRoot, projectId: project.projectId, proposalId })
  } catch (error) {
    return rethrowOrRefuse(error)
  }
  const invalid = checkProposalPending(
    proposal,
    proposalId,
    `${proposalId} is ${proposal?.state}, and only a pending proposal is decided`,
  )
  if (invalid !== null) return invalid

  let claimId
  try {
    claimId = await claimReview({ dataRoot, proposalId, project, now })
  } catch (error) {
    return rethrowOrRefuse(error)
  }
  if (claimId === null) {
    return {
      status: 'refused',
      code: 'proposal-not-current',
      message: `another review is deciding ${proposalId}; decide it again once that run has finished`,
    }
  }

  try {
    const current = await readCurationProposal({
      dataRoot,
      projectId: project.projectId,
      proposalId,
    })
    const stale = checkProposalPending(
      current,
      proposalId,
      `${proposalId} is ${current?.state}; it was decided while this review was claiming it`,
    )
    if (stale !== null) return stale
    const markOpts = {
      binding: project,
      dataRoot,
      proposalId,
      decidedBy: provenance.kind,
      decidedByModel: provenance.model,
      decisionNote: provenance.note,
      now,
      home,
    }
    if (decision === 'reject') {
      return await rejectClaimedProposal(current, markOpts, provenance, project, {
        dataRoot,
        home,
        lockTimeoutMs,
        pollMs,
      })
    }
    if (current.operation === null) {
      return {
        status: 'refused',
        code: 'review-only',
        message: `${proposalId} is a ${current.kind} finding: evidence to read, with no operation to apply`,
      }
    }
    if (!EXECUTABLE_OPERATIONS.includes(current.operation.kind)) {
      return {
        status: 'refused',
        code: 'operation-not-executable',
        message: `${proposalId} carries a ${current.operation.kind} operation, which has no generic apply`,
      }
    }
    await assertSourcesHeld(project, current)
    const receipt = await applyReviewedMemory(
      project,
      {
        operation: current.operation,
        idempotencyKey: current.itemKey,
        expectedSourceHashes: current.sources.map(({ path, hash }) => ({ path, hash })),
      },
      { dataRoot, home, now, recover, lockTimeoutMs, pollMs, failAfter, notifyIndex, io },
    )
    const rec = await markCurationProposal({ ...markOpts, state: 'applied' })
    return { status: 'applied', receipt, record: { proposalId: rec.proposalId, state: rec.state } }
  } catch (error) {
    return rethrowOrRefuse(error)
  } finally {
    await releaseClaim({ dataRoot, proposalId, project, claimId })
  }
}

/** Re-read current source bytes and parsed note metadata for each source named by `proposal`. @param {object} binding @param {object} proposal @param {{maxBodyChars?: number}} [options] @returns {Promise<{sources: object[], notes: object[]}>} */
export async function readProposalEvidence(binding, proposal, { maxBodyChars = 16_000 } = {}) {
  const project = requireCurationBinding(binding)
  reqRange(
    proposal && typeof proposal === 'object' && Array.isArray(proposal.sources),
    'reading proposal evidence needs the stored proposal record',
  )
  reqRange(
    Number.isSafeInteger(maxBodyChars) && maxBodyChars > 0,
    'the evidence body bound must be a positive integer',
  )
  const sources = [],
    notes = []
  for (const s of proposal.sources) {
    const path = typeof s?.path === 'string' ? s.path : '',
      hash = typeof s?.hash === 'string' ? s.hash : ''
    const res = path === '' ? { ok: false } : await probeProjectSource(project, path)
    if (!res.ok) {
      sources.push({ path, hash, currentHash: null, matched: false, missing: true })
      continue
    }
    sources.push({ path, hash, currentHash: res.hash, matched: res.hash === hash, missing: false })
    const note = {
      path,
      id: nonEmpty(s?.id) ? s.id : null,
      title: '',
      status: '',
      body: '',
      bodyTruncated: false,
    }
    try {
      const parsed = parseNote(res.bytes)
      note.title = typeof parsed.data?.title === 'string' ? parsed.data.title : ''
      note.status = typeof parsed.data?.status === 'string' ? parsed.data.status : ''
      const pts = [...parsed.body]
      note.bodyTruncated = pts.length > maxBodyChars
      note.body = note.bodyTruncated ? pts.slice(0, maxBodyChars).join('') : parsed.body
    } catch {
      note.body = ''
    }
    notes.push(note)
  }
  return { sources, notes }
}

/** Render human-readable proposal summary with sources, body, and supersede effect. @param {object} proposal @param {{vaultRoot: string}} [options] @returns {Promise<string>} */
export async function renderCurationProposal(proposal, { vaultRoot } = {}) {
  const lines = [
    `proposal  ${proposal.proposalId}`,
    `kind      ${proposal.kind}`,
    `state     ${proposal.state}`,
    `reason    ${proposal.reason ?? '(none)'}`,
  ]
  if (proposal.operation === null) {
    lines.push('operation (none: this record is evidence to read, not a plan to apply)')
  } else {
    const item = proposal.operation.item ?? {}
    lines.push(`operation ${proposal.operation.kind}`, `title     ${item.title ?? '(none)'}`)
    if (proposal.operation.kind === 'supersede')
      lines.push(`supersedes ${proposal.operation.supersedesId}`)
    lines.push('--- body ---', String(item.body ?? '').trimEnd())
  }
  lines.push('--- sources ---', ...proposal.sources.map((s) => `${s.hash}  ${s.path}`))
  if (proposal.operation?.kind === 'supersede') {
    const target = proposal.sources.find((s) => s.id === proposal.operation.supersedesId)
    if (target !== undefined) {
      reqRange(
        nonEmpty(vaultRoot),
        'rendering a review needs the vault root its paths are relative to',
      )
      const abs = await resolveVaultFile(vaultRoot, target.path).catch(() => null)
      const bytes = abs === null ? null : await fs.readFile(abs).catch(() => null)
      if (bytes !== null) {
        lines.push(
          `--- effect on ${target.path} ---`,
          `status    ${parseNote(bytes).data?.status ?? '(none)'} -> superseded`,
          'linked by a new line pointing at the new note',
        )
      }
    }
  }
  lines.push(
    '--- confirm ---',
    `type exactly:  apply ${proposal.proposalId}`,
    `          or:  reject ${proposal.proposalId}`,
    '',
  )
  return lines.join('\n')
}
