// Confirmed panel operations: preview (token + fingerprint) -> confirm (revalidate + single write).
import { createHash, randomBytes } from 'node:crypto'

import { resolveLocale } from './locale.js'
import { dialogCopy } from './panel-copy.js'
import { canonicalJson } from './private-state.js'
import { clipCodepoints, isPlainObject, maskHomePath } from './route-guard.js'

/** The confirmed operation vocabulary; the panel UI and the route both read it. */
export const PANEL_MUTATIONS = Object.freeze([
  'retry-job',
  'compact-hot',
  'refresh-digest',
  'apply-proposal',
  'reject-proposal',
])
/** How long an issued preview stays confirmable. */
export const PREVIEW_TTL_MS = 60_000
/** The per-process preview bound (spec §4: at most 128 tokens). */
export const MAX_PREVIEW_TOKENS = 128

const MAX_JOB_ID_CHARS = 200
const MAX_FACT_CHARS = 160
const PROPOSAL_DECISIONS = Object.freeze({
  'apply-proposal': 'apply',
  'reject-proposal': 'reject',
})
const PROPOSAL_ID_PATTERN = /^[0-9a-f]{64}$/u

/** Operation kinds this build can execute (pinned against lib/curation-review.js). */
export const EXECUTABLE_OPERATION_KINDS = Object.freeze(['create-separate', 'supersede'])

const PROPOSAL_REFUSAL_STATUS = Object.freeze({
  'proposal-missing': 404,
  'proposal-not-current': 409,
  'review-only': 409,
  'source-changed': 409,
  'review-recovery-required': 409,
  'proposal-unreadable': 409,
  'operation-not-executable': 409,
})

const MAX_CANDIDATE_BODY_CHARS = 5_500
const MAX_TARGET_BODY_CHARS = 1_500
const MAX_DOCUMENT_CHARS = 24_000
const MAX_PREVIEW_BYTES = 8 * 1024
const PREVIEW_TOKEN_CHARS = 43
const PREVIEW_PLACEHOLDER_MS = 9_999_999_999_999
const PREVIEW_ENVELOPE_RESERVE = 32
const MAX_DOCUMENT_SOURCES = 8
const MAX_DOCUMENT_TITLE_CHARS = 120
const MAX_DOCUMENT_REASON_CHARS = 500
const MAX_DOCUMENT_PATH_CHARS = 240
const FENCE_MARKER = '```'
const MAX_DOCUMENT_STATUS_CHARS = 40
const MAX_DOCUMENT_STAMP_CHARS = 40

function panelError(code, message, status) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

const fail = (code, message, status = 409) => {
  throw panelError(code, message, status)
}
const kv = (rows) => rows.map(([label, value]) => ({ label, value }))

/**
 * The bounded preview-token table: issue, begin, settle, replay.
 *
 * @param {{now?: () => number, max?: number}} [options] - clock and capacity seams.
 * @returns {object} the token table.
 */
export function createPreviewTokens({ now = Date.now, max = MAX_PREVIEW_TOKENS } = {}) {
  if (typeof now !== 'function') throw new RangeError('the preview clock must be a function')
  if (!Number.isSafeInteger(max) || max < 1)
    throw new RangeError('the preview capacity must be a positive integer')
  const entries = new Map()
  const expired = (entry) => now() > entry.expiresAt
  const makeRoom = () => {
    if (entries.size < max) return
    for (const pred of [(e) => e.state === 'done' || expired(e), (e) => e.state === 'idle'])
      for (const [token, entry] of entries)
        if (pred(entry)) {
          entries.delete(token)
          return
        }
    fail(
      'preview-capacity',
      'too many previews are open in this process; confirm or wait for one to expire',
      503,
    )
  }
  return {
    issue({ sessionId, projectId, operation, args, fingerprint }) {
      if (typeof sessionId !== 'string' || sessionId === '')
        throw new RangeError('a preview token needs a session id')
      if (typeof projectId !== 'string' || projectId === '')
        throw new RangeError('a preview token needs a project id')
      if (!PANEL_MUTATIONS.includes(operation))
        throw new RangeError('a preview token needs a panel mutation')
      if (typeof fingerprint !== 'string' || fingerprint === '')
        throw new RangeError('a preview token needs a fingerprint')
      makeRoom()
      let token
      do token = randomBytes(32).toString('base64url')
      while (entries.has(token))
      const expiresAt = now() + PREVIEW_TTL_MS
      entries.set(token, {
        sessionId,
        projectId,
        operation,
        args,
        fingerprint,
        expiresAt,
        state: 'idle',
        result: null,
      })
      return { token, expiresAt }
    },
    begin({ token, sessionId, projectId }) {
      const entry = entries.get(token)
      if (entry === undefined)
        fail('preview-unknown', 'this preview token is unknown or was evicted')
      if (entry.sessionId !== sessionId || entry.projectId !== projectId)
        fail('preview-mismatch', 'this preview belongs to another session or project')
      if (expired(entry)) {
        entries.delete(token)
        fail('preview-expired', 'this preview expired; preview the operation again')
      }
      if (entry.state === 'running')
        fail('preview-in-progress', 'a confirmation for this preview is already running')
      if (entry.state === 'done') return { kind: 'replay', entry, result: entry.result }
      entry.state = 'running'
      return { kind: 'run', entry }
    },
    settle(token, result) {
      const entry = entries.get(token)
      if (entry !== undefined) [entry.state, entry.result] = ['done', result]
    },
    release(token) {
      const entry = entries.get(token)
      if (entry !== undefined && entry.state === 'running') entry.state = 'idle'
    },
    size: () => entries.size,
  }
}

let processPreviewTokens = null
const defaultPreviewTokens = () => (processPreviewTokens ??= createPreviewTokens())

/**
 * Bound one operation's arguments to the single reviewed shape it accepts.
 *
 * @param {string} operation - a member of {@link PANEL_MUTATIONS}.
 * @param {unknown} args - the request's argument object, if any.
 * @returns {object} the normalized arguments.
 * @throws {RangeError} for an unknown operation, a foreign key or an out-of-bound value.
 */
export function normalizePanelArgs(operation, args) {
  if (!PANEL_MUTATIONS.includes(operation))
    throw new RangeError(`unknown panel mutation: ${JSON.stringify(operation)}`)
  if (args === undefined) args = {}
  if (!isPlainObject(args)) throw new RangeError('panel mutation arguments must be a plain object')
  const keys = Object.keys(args)
  if (operation === 'retry-job') {
    if (keys.length !== 1 || !keys.includes('jobId'))
      throw new RangeError('retry-job takes exactly one argument: { jobId }')
    const raw = args.jobId
    if (typeof raw !== 'string' || raw.trim() === '')
      throw new RangeError('retry-job jobId must be a non-blank string')
    const jobId = raw.trim()
    if (jobId.length > MAX_JOB_ID_CHARS)
      throw new RangeError(`retry-job jobId is longer than ${MAX_JOB_ID_CHARS} characters`)
    return { jobId }
  }
  if (operation === 'compact-hot') {
    if (keys.length > 0) throw new RangeError('compact-hot takes no arguments')
    return {}
  }
  if (operation in PROPOSAL_DECISIONS) {
    if (keys.length !== 1 || !keys.includes('proposalId'))
      throw new RangeError(operation + ' takes exactly one argument: { proposalId }')
    const raw = args.proposalId
    if (typeof raw !== 'string' || !PROPOSAL_ID_PATTERN.test(raw))
      throw new RangeError(operation + ' proposalId must be 64 lowercase hex characters')
    return { proposalId: raw }
  }
  for (const key of keys)
    if (key !== 'days') throw new RangeError(`refresh-digest does not accept ${key}`)
  const days = args.days === undefined ? 1 : args.days
  if (!Number.isSafeInteger(days) || days < 1 || days > 30)
    throw new RangeError('refresh-digest days must be an integer in 1..30')
  return { days }
}

/**
 * Hash everything a shown preview depends on, order-independently.
 *
 * @param {{projectId: string, operation: string, args?: object, state?: unknown}} input - the preview identity.
 * @returns {string} the 64-character hex fingerprint.
 */
export function previewFingerprint({ projectId, operation, args, state } = {}) {
  if (typeof projectId !== 'string' || projectId === '')
    throw new RangeError('a preview fingerprint needs a project id')
  if (!PANEL_MUTATIONS.includes(operation))
    throw new RangeError('a preview fingerprint needs a panel mutation')
  const canonical = canonicalJson({ projectId, operation, args: args ?? {}, state: state ?? null })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Preview one operation: read its facts, issue a token, write nothing.
 *
 * @param {object} input - `{operation, args, sessionId, binding, locale, services, exec, tokens, today}`.
 * @returns {Promise<object>} `{operation, projectId, token, expiresAt, preview}`.
 */
export async function previewPanelAction({
  operation,
  args,
  sessionId,
  binding,
  locale,
  services,
  exec,
  tokens,
  today,
} = {}) {
  if (typeof sessionId !== 'string' || sessionId === '')
    throw new RangeError('previewPanelAction needs a session id')
  assertServices(services, 'previewPanelAction')
  const [projectId, copy, normalized] = [
    requireProjectId(binding),
    dialogCopy(resolveLocale({ value: locale })),
    normalizePanelArgs(operation, args),
  ]
  const built = await previewOf(operation, {
    args: normalized,
    services,
    exec,
    binding,
    projectId,
    copy,
    day: dayOf(today, null),
  })
  const fingerprint = previewFingerprint({
    projectId,
    operation,
    args: normalized,
    state: built.state,
  })
  const issued = (tokens ?? defaultPreviewTokens()).issue({
    sessionId,
    projectId,
    operation,
    args: normalized,
    fingerprint,
  })
  const preview = {
    title: built.title,
    confirmLabel: built.confirmLabel,
    facts: built.facts,
    effects: built.effects,
  }
  if (built.warning !== undefined) preview.warning = built.warning
  if (built.markdown !== undefined) preview.markdown = built.markdown
  return { operation, projectId, token: issued.token, expiresAt: issued.expiresAt, preview }
}

/**
 * Confirm one preview: revalidate its fingerprint, run its single mutation, replay on retry.
 *
 * @param {object} input - `{token, sessionId, binding, services, exec, tokens, today}`.
 * @returns {Promise<object>} `{replayed, operation, result}`.
 */
export async function confirmPanelAction({
  token,
  sessionId,
  binding,
  services,
  exec,
  tokens,
  today,
} = {}) {
  if (typeof sessionId !== 'string' || sessionId === '')
    throw new RangeError('confirmPanelAction needs a session id')
  assertServices(services, 'confirmPanelAction')
  const [projectId, store] = [requireProjectId(binding), tokens ?? defaultPreviewTokens()]
  const begun = store.begin({ token, sessionId, projectId })
  if (begun.kind === 'replay')
    return { replayed: true, operation: begun.entry.operation, result: begun.result }
  const entry = begun.entry
  let result
  try {
    const revalidated = await revalidate(entry.operation, {
      args: entry.args,
      services,
      exec,
      binding,
      projectId,
      day: dayOf(today, null),
    })
    const fingerprint = previewFingerprint({
      projectId,
      operation: entry.operation,
      args: entry.args,
      state: revalidated.state,
    })
    if (fingerprint !== entry.fingerprint)
      fail('preview-stale', 'the state behind this preview changed; preview the operation again')
    result = await mutate(entry.operation, {
      args: entry.args,
      services,
      exec,
      binding,
      projectId,
      reviewOnly: revalidated.reviewOnly,
    })
  } catch (error) {
    store.release(token)
    throw error
  }
  store.settle(token, result)
  return { replayed: false, operation: entry.operation, result }
}

// ---------------------------------------------------------------------------
// Preview builders
// ---------------------------------------------------------------------------

async function previewOf(operation, input) {
  if (operation === 'retry-job') return retryPreview(input)
  if (operation === 'compact-hot') return hotPreview(input)
  if (operation === 'refresh-digest') return digestPreview(input)
  return proposalPreview(operation, input)
}

async function retryPreview({ args, services, exec, binding, projectId, copy }) {
  const { job } = await retryState(services, exec, args.jobId)
  if (job === null) fail('job-missing', `no queued job named ${args.jobId}`)
  if (job.projectId !== projectId)
    fail('job-foreign', `the queued job ${args.jobId} belongs to another project`)
  if (job.state !== 'failed')
    fail('job-not-retryable', `the queued job ${args.jobId} is ${job.state}, not failed`)
  const { retry } = copy
  const facts = kv([
    [retry.labels.job, job.jobId],
    [retry.labels.project, projectLabel(binding)],
    [retry.labels.state, String(job.state)],
    [retry.labels.attempts, String(count(job.attempts))],
    [retry.labels.failedAt, typeof job.failedAt === 'string' ? job.failedAt : retry.unknown],
  ])
  const lastError = clip(job.lastError)
  if (lastError !== null) facts.push({ label: retry.labels.error, value: lastError })
  return {
    title: retry.title,
    confirmLabel: retry.confirmLabel,
    facts,
    effects: [...retry.effects],
    warning: retry.warning,
    state: retryIdentity(job),
  }
}

async function hotPreview({ services, exec, copy }) {
  const status = await hotState(services, exec)
  if (status === null) fail('unavailable', 'the hot-zone status is unavailable', 503)
  if (status.missing === true) fail('hot-missing', 'this project has no hot file to compact')
  const sections = Array.isArray(status.sections) ? status.sections : []
  const [used, trigger, compactable] = [
    count(status.used),
    count(status.trigger),
    count(status.compactable),
  ]
  const [belowTrigger, { hot }] = [used <= trigger, copy]
  const facts = [
    ...kv([
      [hot.labels.used, hot.usedValue(used, count(status.capacity))],
      [hot.labels.trigger, hot.triggerValue(trigger)],
      [hot.labels.movable, String(compactable)],
      [hot.labels.archivable, String(count(status.archivable))],
    ]),
    ...sections.map((s) => ({
      label: hot.sectionLabel(String(s?.name ?? '')),
      value: hot.sectionValue(count(s?.entries), count(s?.pointers), count(s?.moveable)),
    })),
  ]
  return {
    title: hot.title,
    confirmLabel: hot.confirmLabel,
    facts,
    effects: belowTrigger ? [...hot.effectsBelow] : hot.effectsAbove(compactable),
    ...(belowTrigger ? { warning: hot.warningBelow(used, trigger) } : {}),
    state: hotIdentity(status),
  }
}

async function digestPreview({ args, services, exec, binding, day, copy }) {
  const digest = await digestState(services, exec, args.days)
  if (digest === null) fail('digest-unavailable', 'the digest collector is unavailable', 503)
  const [notes, collection] = [digest.notes ?? {}, digest.collection ?? {}]
  const reasons = Array.isArray(collection.reasons)
    ? collection.reasons.filter((r) => typeof r === 'string')
    : []
  const relativeDir =
    typeof binding.relativeDir === 'string' && binding.relativeDir !== ''
      ? binding.relativeDir + '/'
      : ''
  const { digest: cd } = copy
  const facts = kv([
    [cd.labels.target, '_meta/digest.md'],
    [cd.labels.project, projectLabel(binding)],
    [cd.labels.window, cd.windowValue(args.days)],
    [cd.labels.created, String(count(notes.created))],
    [cd.labels.updated, String(count(notes.updated))],
    [cd.labels.checked, String(count(collection.inspected))],
  ])
  return {
    title: cd.title,
    confirmLabel: cd.confirmLabel,
    facts,
    effects: cd.effects(relativeDir),
    ...(collection.incomplete === true ? { warning: cd.warning(reasons) } : {}),
    state: digestIdentity(digest, args.days, day),
  }
}

// ---------------------------------------------------------------------------
// Review-proposal preview
// ---------------------------------------------------------------------------

async function proposalPreview(operation, { args, services, binding, copy }) {
  const decision = PROPOSAL_DECISIONS[operation]
  const detail = await readReviewDetail(services, binding, args.proposalId)
  assertDecidable(detail, decision, copy)
  return buildProposalPreview(operation, decision, detail, copy)
}

async function readReviewDetail(services, binding, proposalId) {
  if (typeof services?.reviewDetail !== 'function')
    fail('unavailable', 'this host cannot read the review queue', 503)
  let detail
  try {
    detail = await services.reviewDetail(binding, proposalId)
  } catch (error) {
    throw proposalRefusal(error)
  }
  if (detail === null || typeof detail !== 'object')
    fail('proposal-missing', 'no proposal ' + proposalId + ' exists for this project', 404)
  return detail
}

function proposalRefusal(error) {
  const code = typeof error?.code === 'string' ? error.code : null
  const status = code === null ? undefined : PROPOSAL_REFUSAL_STATUS[code]
  if (status === undefined) return panelError('unavailable', 'the review queue is unavailable', 503)
  const raw = typeof error?.message === 'string' ? error.message.trim() : ''
  return panelError(
    code,
    raw !== '' ? clipText(raw, MAX_FACT_CHARS) : 'the review decision was refused',
    status,
  )
}

function assertDecidable(detail, decision, copy) {
  if (detail.state !== 'pending')
    fail(
      'proposal-not-current',
      `the proposal ${String(detail.proposalId ?? '')} is ${String(detail.state ?? 'unknown')}, and only a pending proposal can be decided`,
    )
  if (decision === 'reject') return
  const view = operationOf(detail)
  if (view === null) fail('review-only', copy.applyProposal.reviewOnlyNote)
  if (!EXECUTABLE_OPERATION_KINDS.includes(view.kind))
    throw proposalRefusal({
      code: 'operation-not-executable',
      message: `the proposal carries a ${String(view.kind)} operation, which this build cannot apply`,
    })
}

function reviewMeta(detail, shared) {
  const view = operationOf(detail)
  const target = targetOf(view, shared)
  const sources = Array.isArray(detail.sources) ? detail.sources : []
  const matched = sources.filter((s) => s?.matched === true && s?.missing !== true).length
  return {
    view,
    target,
    reviewOnly: view === null,
    sources,
    matched,
    kindLabel: shared.kindLabel(typeof detail.kind === 'string' ? detail.kind : ''),
    stateLabel: shared.states[String(detail.state ?? '')] ?? String(detail.state ?? shared.unknown),
  }
}

function buildProposalPreview(operation, decision, detail, copy) {
  const [shared, dialog, meta] = [
    copy.proposal,
    decision === 'apply' ? copy.applyProposal : copy.rejectProposal,
    reviewMeta(detail, copy.proposal),
  ]
  const facts = kv([
    [shared.labels.kind, meta.kindLabel],
    [shared.labels.state, meta.stateLabel],
    [shared.labels.reason, clip(detail.reason) ?? shared.unknown],
    [shared.labels.sources, shared.sourceSummary(meta.matched, meta.sources.length)],
  ])
  if (meta.target !== null)
    facts.push({ label: shared.labels.target, value: clip(meta.target.path) })
  const effects = proposalEffects(decision, shared, meta.reviewOnly, meta.view, meta.target)
  const warning =
    decision === 'apply' && meta.view?.kind === 'supersede'
      ? shared.supersedeWarning(meta.target)
      : undefined
  const base = {
    title: dialog.title,
    confirmLabel: dialog.confirmLabel,
    facts,
    effects,
    ...(warning === undefined ? {} : { warning }),
  }
  const doc = (candidateChars, targetChars, sourceLimit) =>
    proposalDocument({
      decision,
      detail,
      copy,
      meta,
      effects,
      candidateChars,
      targetChars,
      sourceLimit,
    })
  const markdown = fitProposalPreview(operation, (c, t, s) => ({ ...base, markdown: doc(c, t, s) }))
  return { ...base, markdown, state: proposalIdentity(detail, String(detail.proposalId ?? '')) }
}

function fitProposalPreview(operation, build) {
  const fits = (p) =>
    p.markdown.length <= MAX_DOCUMENT_CHARS &&
    previewEnvelopeBytes(p, operation) + PREVIEW_ENVELOPE_RESERVE <= MAX_PREVIEW_BYTES
  const largest = (limit, fn) => {
    let [low, high, best] = [0, limit, null]
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      const projection = fn(mid)
      if (fits(projection)) [best, low] = [projection, mid + 1]
      else high = mid - 1
    }
    return best
  }
  const match =
    largest(MAX_CANDIDATE_BODY_CHARS, (n) =>
      build(n, MAX_TARGET_BODY_CHARS, MAX_DOCUMENT_SOURCES),
    ) ??
    largest(MAX_TARGET_BODY_CHARS, (n) => build(0, n, MAX_DOCUMENT_SOURCES)) ??
    largest(MAX_DOCUMENT_SOURCES, (n) => build(0, 0, n))
  return (match ?? build(0, 0, 0)).markdown
}

const previewEnvelopeBytes = (preview, mutation) =>
  Buffer.byteLength(
    JSON.stringify({
      ok: true,
      value: {
        mutation,
        token: 'x'.repeat(PREVIEW_TOKEN_CHARS),
        expiresAt: PREVIEW_PLACEHOLDER_MS,
        preview,
      },
    }),
    'utf8',
  )

function proposalDocument({
  decision,
  detail,
  copy,
  meta,
  effects,
  candidateChars,
  targetChars,
  sourceLimit,
}) {
  const [shared, { view, target, reviewOnly, sources, matched, kindLabel, stateLabel }] = [
    copy.proposal,
    meta,
  ]
  const rawTitle = typeof view?.title === 'string' ? view.title.trim() : ''
  const title =
    rawTitle !== '' ? clipText(rawTitle, MAX_DOCUMENT_TITLE_CHARS) : shared.fallbackTitle
  const createdAt =
    typeof detail.createdAt === 'string' && detail.createdAt !== ''
      ? clipText(detail.createdAt, MAX_DOCUMENT_STAMP_CHARS)
      : shared.unknown
  const rawReason =
    typeof detail.reason === 'string' ? detail.reason.trim().replace(/\s+/gu, ' ') : ''
  const reason = clipText(rawReason, MAX_DOCUMENT_REASON_CHARS) || shared.unknown
  const lines = [
    '# ' + title,
    '',
    '> ' + shared.meta(kindLabel, stateLabel, createdAt),
    '',
    shared.reasonPrefix + reason,
  ]
  if (view !== null) {
    const candidate = clippedBody(
      view.body,
      candidateChars,
      view.bodyTruncated,
      shared.truncatedMarker,
    )
    lines.push(
      '',
      '## ' + shared.bodyHeading,
      '',
      balanceFences(trimTrailingNewlines(candidate.text)),
    )
  }
  lines.push('', '## ' + shared.sourcesHeading, '')
  if (sources.length === 0) lines.push(shared.noSources)
  else if (sourceLimit === 0) lines.push(shared.sourceSummary(matched, sources.length))
  else {
    const shown = sources.slice(0, sourceLimit)
    for (const source of shown) lines.push(sourceLine(shared, source))
    if (sources.length > shown.length) lines.push(shared.moreSources(sources.length - shown.length))
  }
  lines.push('', '## ' + shared.effectHeading, '', ...effects)
  if (decision === 'apply' && view?.kind === 'supersede' && target !== null) {
    const excerpt = clippedBody(
      target.body,
      targetChars,
      view.target.bodyTruncated,
      shared.truncatedMarker,
    )
    const excerptText = trimTrailingNewlines(excerpt.text)
    lines.push(
      '',
      shared.targetExcerptHeading,
      ...(excerptText === '' ? [shared.unknown] : excerptText.split('\n').map((l) => '> ' + l)),
    )
  }
  lines.push('', '---', '', reviewOnly ? shared.footer.reviewOnly : shared.footer[decision])
  return lines.join('\n')
}

function proposalEffects(decision, shared, reviewOnly, view, target) {
  if (reviewOnly) return [shared.reviewOnlyEffect]
  if (decision === 'reject') return [...shared.rejectEffects]
  if (view?.kind === 'supersede') return shared.supersedeEffects(target)
  return [...shared.createEffects]
}

const operationOf = (detail) => (isPlainObject(detail.operation) ? detail.operation : null)

function targetOf(view, shared) {
  const target = view?.target
  if (!isPlainObject(target)) return null
  return {
    path: displayPath(target.path) || shared.unknown,
    status:
      clipText(String(target.status ?? '').trim(), MAX_DOCUMENT_STATUS_CHARS) || shared.unknown,
    body: target.body,
    bodyTruncated: target.bodyTruncated === true,
  }
}

function sourceLine(shared, source) {
  const matched = source?.matched === true && source?.missing !== true
  return `- ${matched ? shared.matchMark : shared.missMark} ${displayPath(source?.path) || shared.unknown} — ${matched ? shared.sourceMatch : shared.sourceMissing}`
}

function displayPath(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === '' ? '' : clipText(maskHomePath(text), MAX_DOCUMENT_PATH_CHARS)
}

function clippedBody(value, maxChars, bodyTruncated, marker) {
  const text = typeof value === 'string' ? value : ''
  const points = [...text]
  if (points.length > maxChars) return { text: points.slice(0, maxChars).join('') + marker }
  return { text: bodyTruncated === true ? text + marker : text }
}

function balanceFences(text) {
  const fenceLines = text.split('\n').filter((line) => line.startsWith(FENCE_MARKER))
  return fenceLines.length % 2 === 0 ? text : text + '\n' + FENCE_MARKER
}

const trimTrailingNewlines = (text) => text.replace(/\n+$/u, '')

function proposalIdentity(detail, proposalId) {
  const sources = Array.isArray(detail.sources) ? detail.sources : []
  return {
    proposalId: String(detail.proposalId ?? proposalId),
    state: String(detail.state ?? ''),
    itemKey: String(detail.itemKey ?? ''),
    sources: sources.map((source) => ({
      path: String(source?.path ?? ''),
      hash: String(source?.hash ?? ''),
    })),
  }
}

// ---------------------------------------------------------------------------
// Fingerprint states and revalidation
// ---------------------------------------------------------------------------

async function revalidate(operation, input) {
  if (operation === 'retry-job') {
    const { job } = await retryState(input.services, input.exec, input.args.jobId)
    return { state: job === null ? { missing: true, jobId: input.args.jobId } : retryIdentity(job) }
  }
  if (operation === 'compact-hot') {
    const status = await hotState(input.services, input.exec)
    return { state: status === null ? { unavailable: true } : hotIdentity(status) }
  }
  if (operation in PROPOSAL_DECISIONS) return proposalRevalidate(input)
  const digest = await digestState(input.services, input.exec, input.args.days)
  return {
    state:
      digest === null ? { unavailable: true } : digestIdentity(digest, input.args.days, input.day),
  }
}

const count = (value) => (Number.isFinite(value) ? value : 0)
const pickCounts = (obj, keys) => Object.fromEntries(keys.map((k) => [k, count(obj?.[k])]))

function retryIdentity(job) {
  return {
    jobId: String(job.jobId ?? ''),
    state: String(job.state ?? ''),
    attempts: count(job.attempts),
    projectId: String(job.projectId ?? ''),
  }
}

const HOT_COUNT_KEYS = ['used', 'capacity', 'trigger', 'ratio', 'archivable', 'compactable']
const HOT_SECTION_KEYS = ['chars', 'entries', 'pointers', 'moveable']

function hotIdentity(status) {
  const sections = Array.isArray(status.sections) ? status.sections : []
  return {
    missing: status.missing === true,
    ...pickCounts(status, HOT_COUNT_KEYS),
    sections: sections.map((section) => ({
      name: String(section?.name ?? ''),
      ...pickCounts(section, HOT_SECTION_KEYS),
    })),
  }
}

function digestIdentity(digest, days, day) {
  const notes = digest.notes ?? {}
  const collection = digest.collection ?? {}
  return {
    day: day ?? String(digest.window?.to ?? '').slice(0, 10),
    days,
    notes: {
      ...pickCounts(notes, ['created', 'updated', 'superseded']),
      byType: (Array.isArray(notes.byType) ? notes.byType : []).map((row) => ({
        type: String(row?.type ?? ''),
        ...pickCounts(row, ['created', 'updated']),
      })),
    },
    hot: digest.hot == null ? null : hotIdentity(digest.hot),
    queue: digest.queue == null ? null : pickCounts(digest.queue, ['queued', 'failed', 'deferred']),
    appraisal:
      digest.appraisal == null
        ? null
        : {
            total: count(digest.appraisal.total),
            truncated: digest.appraisal.truncated === true,
            scanned: count(digest.appraisal.scanned),
          },
    recent: (Array.isArray(digest.recent) ? digest.recent : []).map((row) => ({
      path: String(row?.path ?? ''),
      title: String(row?.title ?? ''),
      type: String(row?.type ?? ''),
      status: String(row?.status ?? ''),
      updated: row?.updated ?? null,
    })),
    collection: {
      inspected: count(collection.inspected),
      truncated: collection.truncated === true,
      incomplete: collection.incomplete === true,
      reasons: (Array.isArray(collection.reasons) ? collection.reasons : []).map(String),
    },
  }
}

async function proposalRevalidate({ args, services, binding }) {
  try {
    const detail = await readReviewDetail(services, binding, args.proposalId)
    return {
      state: proposalIdentity(detail, args.proposalId),
      reviewOnly: operationOf(detail) === null,
    }
  } catch (error) {
    if (error?.code === 'proposal-missing' || error?.code === 'proposal-unreadable')
      return { state: { missing: true, proposalId: args.proposalId }, reviewOnly: false }
    throw error
  }
}

// ---------------------------------------------------------------------------
// Service reads and single writes
// ---------------------------------------------------------------------------

async function retryState(services, exec, jobId) {
  const value = await services.admin({ action: 'jobs', jobId }, undefined, exec)
  const jobs = Array.isArray(value?.result?.jobs) ? value.result.jobs : []
  return { job: jobs.find((e) => e !== null && typeof e === 'object' && e.jobId === jobId) ?? null }
}

async function adminResult(services, exec, action, extra) {
  const value = await services.admin({ action, ...extra }, undefined, exec)
  if (value?.action !== action) return null
  return value.result !== null && typeof value.result === 'object' ? value.result : null
}

const hotState = (services, exec) => adminResult(services, exec, 'hot', { operation: 'status' })
const digestState = (services, exec, days) =>
  adminResult(services, exec, 'digest', { days, operation: 'read' })

async function mutate(operation, input) {
  if (operation === 'retry-job') return mutateRetry(input)
  if (operation === 'compact-hot') return mutateHot(input)
  if (operation === 'refresh-digest') return mutateDigest(input)
  return mutateProposal(operation, input)
}

async function mutateRetry({ args, services, exec, projectId }) {
  const result = (
    await services.admin(
      { action: 'jobs', retry: true, jobId: args.jobId, projectId },
      undefined,
      exec,
    )
  )?.result
  if (result?.status !== 'retried') {
    const message = typeof result?.message === 'string' ? result.message : 'the retry was refused'
    if (/does not belong to project/u.test(message)) fail('job-foreign', message)
    if (/not failed|retry-not-failed/u.test(message)) fail('job-not-retryable', message)
    if (/no pending job/u.test(message)) fail('job-missing', message)
    fail('unavailable', message, 503)
  }
  const jobs = Array.isArray(result.jobs) ? result.jobs : []
  const job = jobs.find((entry) => entry?.jobId === args.jobId)
  return {
    status: 'retried',
    jobId: args.jobId,
    state: typeof job?.state === 'string' ? job.state : null,
  }
}

async function mutateHot({ services, exec }) {
  const result = await adminResult(services, exec, 'hot', { operation: 'compact' })
  if (result === null) fail('unavailable', 'the hot-zone compact returned no report', 503)
  return {
    status: 'compacted',
    ...pickCounts(result, ['moved', 'folded', 'reclaimed', 'used', 'capacity', 'trigger']),
  }
}

async function mutateDigest({ args, services, exec }) {
  const result = await adminResult(services, exec, 'digest', {
    days: args.days,
    operation: 'refresh',
  })
  const publication = result?.publication
  if (publication === null || typeof publication !== 'object')
    fail('digest-unavailable', 'the digest writer returned no publication', 503)
  return {
    status: typeof publication.status === 'string' ? publication.status : 'unknown',
    path: publication.path ?? null,
    id: publication.id ?? null,
    charCount: count(publication.charCount),
    txId: publication.txId ?? null,
    window: result.window ?? null,
  }
}

async function mutateProposal(operation, { args, services, binding, reviewOnly }) {
  if (typeof services?.reviewDecision !== 'function')
    fail('unavailable', 'this host cannot decide a review proposal', 503)
  let value
  try {
    value = await services.reviewDecision(binding, args.proposalId, PROPOSAL_DECISIONS[operation], {
      kind: 'human',
    })
  } catch (error) {
    throw proposalRefusal(error)
  }
  if (value === null || typeof value !== 'object')
    fail('unavailable', 'the review decision returned no result', 503)
  if (value.status === 'refused') throw proposalRefusal(value)
  if (value.status !== 'applied' && value.status !== 'rejected')
    fail('unavailable', 'the review decision returned no outcome', 503)
  const receipt = isPlainObject(value.receipt) ? value.receipt : null
  return {
    status: value.status,
    proposalId: args.proposalId,
    path: value.status === 'applied' ? displayPath(receipt?.path) || null : null,
    reviewOnly: reviewOnly === true,
  }
}

function assertServices(services, caller) {
  if (services === null || typeof services !== 'object' || typeof services.admin !== 'function')
    throw new RangeError(caller + ' requires the memory services (`services.admin`)')
}

function requireProjectId(binding) {
  if (
    !isPlainObject(binding) ||
    binding.kind !== 'bound' ||
    typeof binding.projectId !== 'string' ||
    binding.projectId === ''
  )
    fail('unbound', 'a confirmed panel operation needs a bound project')
  return binding.projectId
}

function projectLabel(binding) {
  for (const key of ['displayName', 'slug']) {
    if (typeof binding[key] === 'string' && binding[key] !== '') return binding[key]
  }
  return binding.projectId
}

function dayOf(today, fallback) {
  if (typeof today === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(today)) return today
  if (typeof fallback === 'string' && fallback.length >= 10) return fallback.slice(0, 10)
  return null
}

function clip(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const text = value.trim().replace(/\s+/gu, ' ')
  const points = [...text]
  return points.length <= MAX_FACT_CHARS ? text : points.slice(0, MAX_FACT_CHARS).join('') + '…'
}

const clipText = (value, maxChars) => clipCodepoints(value, maxChars, '…')
