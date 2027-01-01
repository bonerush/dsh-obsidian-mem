import {
  CurationError,
  nextReviewBatch,
  markCurationProposal,
  readCurationProposal,
} from './curation-proposals.js'
import { readProposalEvidence, reviewCurationProposal } from './curation-review.js'
import { assertCurationDate, isPlainObject, reqRange } from './curation-state.js'
import { recordDiagnostic } from './debug.js'
import { LlmStreamError, codePoints, runToolFreeStream } from './llm-stream.js'
import { resolveReviewRoute } from './route-state.js'
import { hasTransactionEvidence } from './transaction.js'

export { reviewRouteOf } from './route-state.js'

export const AUTO_REVIEW_DEFAULTS = Object.freeze({
  maxPerPass: 3,
  minConfidence: 0.8,
  maxInputChars: 12000,
  timeoutMs: 45000,
  maxReasonChars: 500,
})

export const AUTO_REVIEW_SYSTEM_PROMPT = [
  'You are the automatic memory reviewer of an Obsidian project-memory plugin.',
  'A parked candidate is a proposed change to the vault that no human has read yet.',
  'Event numbers are references, not independent evidence. The source conversation is not shown.',
  'Compare the old and new scope, exceptions and counterexamples. Defer if deciding needs an unseen event.',
  'There are two executable operations:',
  '- supersede: publish a distilled conclusion as a new note and move the named existing note to status "superseded";',
  '- create-separate: publish a distilled candidate as its own note beside an existing note it twins.',
  'Apply only when the candidate is self-contained, its evidence supports it, and the operation is obviously safe and useful:',
  'a supersede whose body genuinely replaces the old conclusion, or a create-separate whose body carries a distinct, useful claim the twin does not.',
  'Reject only when the candidate is clearly wrong or harmful: it duplicates the existing note without adding anything, it contradicts its evidence, or publishing it would lose information a reader still needs.',
  'Defer whenever you are not confident: thin or missing evidence, a body that might lose information, a target that is not what the candidate claims, or any uncertainty about the right operation.',
  'Never guess to empty a queue. Deferring is a correct and common answer.',
  'Answer with ONE JSON object only, with exactly these three keys and nothing else:',
  '{"verdict":"apply"|"reject"|"defer","confidence":<number between 0 and 1>,"reason":"<one short sentence>"}',
  'Do not use Markdown, do not add prose before or after the object, and do not call tools.',
].join('\n')

const VERDICTS = Object.freeze(['apply', 'reject', 'defer'])
const ANSWER_KEYS = Object.freeze(['verdict', 'confidence', 'reason'])
const MAX_TARGET_BODY_CHARS = 3000,
  MAX_REQUEST_SOURCES = 20,
  MAX_ANSWER_TOKENS = 600
const CLIP_MARKER = '\n…(truncated)'
const textOf = (v) => (typeof v === 'string' ? v : '')
const optInt = (v, min, max, name) =>
  reqRange(
    Number.isSafeInteger(v) && v >= min && v <= max,
    `${name} must be an integer in ${min}..${max}`,
  )

export class AutoReviewError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'AutoReviewError'
    this.code = code
  }
}

const reqAuto = (ok, code, msg) => {
  if (!ok) throw new AutoReviewError(code, msg)
}

function clipText(text, maxChars) {
  if (maxChars <= 0) return ''
  const pts = [...text]
  if (pts.length <= maxChars) return text
  return maxChars <= CLIP_MARKER.length + 1
    ? pts.slice(0, maxChars).join('')
    : `${pts.slice(0, maxChars - CLIP_MARKER.length).join('')}${CLIP_MARKER}`
}

function eventRefs(proposal) {
  const claimed = proposal.operation?.item?.evidenceSeqs
  const recorded = new Set(Array.isArray(proposal.evidence) ? proposal.evidence : [])
  if (!Array.isArray(claimed)) return []
  return [...new Set(claimed.filter((n) => Number.isSafeInteger(n) && n >= 0 && recorded.has(n)))]
}

/** Build deterministic, bounded judge prompt pair `{ system, user }` without network I/O. @param {{proposal: object, target: object|null}} input @returns {{system: string, user: string}} */
export function buildAutoReviewRequest({ proposal, target }) {
  reqRange(isPlainObject(proposal), 'building an automatic review needs the stored proposal record')
  const op = proposal.operation
  reqRange(isPlainObject(op), 'an automatic review only asks about an executable proposal')
  const item = op.item ?? {}
  const sources = Array.isArray(proposal.sources)
    ? proposal.sources.slice(0, MAX_REQUEST_SOURCES)
    : []
  const prefix = [
    'CANDIDATE TO REVIEW',
    `kind: ${textOf(proposal.kind)}`,
    `operation: ${textOf(op.kind)}`,
    `assertion: ${textOf(item.assertion) || 'unknown'} | status: ${textOf(item.status) || 'unknown'}`,
    `event refs: ${eventRefs(proposal).slice(0, 64).join(',') || 'none'}`,
    `reason: ${textOf(proposal.reason) || '(none)'}`,
    `title: ${textOf(item.title)}`,
    '',
    'CANDIDATE BODY',
    '',
  ].join('\n')
  const targetLines =
    target == null
      ? ['(none: the candidate touches no readable existing note)']
      : [
          `path: ${textOf(target.path)}`,
          `title: ${textOf(target.title)}`,
          `status: ${textOf(target.status)}`,
          'body:',
          clipText(textOf(target.body), MAX_TARGET_BODY_CHARS),
        ]
  const suffix = [
    '',
    'CURRENT EVIDENCE (vault-relative paths as they were scanned)',
    ...(sources.length === 0
      ? ['(none)']
      : sources.map((s) => `- ${textOf(s?.path) || '(unnamed)'}`)),
    '',
    op.kind === 'supersede'
      ? 'NOTE THE SUPERSEDE WOULD MOVE'
      : 'EXISTING NOTE THIS CANDIDATE WOULD SIT BESIDE',
    ...targetLines,
    '',
    'ANSWER WITH ONE JSON OBJECT ONLY, exactly:',
    '{"verdict":"apply"|"reject"|"defer","confidence":<number 0..1>,"reason":"<one short sentence>"}',
  ].join('\n')
  const budget = Math.max(
    0,
    AUTO_REVIEW_DEFAULTS.maxInputChars - codePoints(prefix) - codePoints(suffix) - 1,
  )
  return {
    system: AUTO_REVIEW_SYSTEM_PROMPT,
    user: clipText(
      `${prefix}${clipText(textOf(item.body), budget)}${suffix}`,
      AUTO_REVIEW_DEFAULTS.maxInputChars,
    ),
  }
}

/** Parse strict single-object judge answer `{ verdict, confidence, reason }`. @param {unknown} text @returns {{verdict: 'apply'|'reject'|'defer', confidence: number, reason: string}} */
export function parseAutoReviewAnswer(text) {
  const source = typeof text === 'string' ? text.trim() : ''
  reqAuto(source !== '', 'empty-answer', 'the reviewer answered nothing')
  let value
  try {
    value = JSON.parse(source)
  } catch (cause) {
    throw new AutoReviewError(
      'not-json',
      'the reviewer answer is not exactly one JSON object',
      /** @type {Error} */ (cause),
    )
  }
  reqAuto(isPlainObject(value), 'not-object', 'the reviewer answer must be one JSON object')
  const keys = Object.keys(value)
  const extra = keys.filter((k) => !ANSWER_KEYS.includes(k))
  reqAuto(
    extra.length === 0,
    'extra-keys',
    `the reviewer answer carries keys the contract does not define: ${extra.join(', ')}`,
  )
  const missing = ANSWER_KEYS.filter((k) => !keys.includes(k))
  reqAuto(
    missing.length === 0,
    'missing-keys',
    `the reviewer answer is missing ${missing.join(', ')}`,
  )
  reqAuto(
    VERDICTS.includes(value.verdict),
    'verdict',
    `the reviewer verdict must be one of ${VERDICTS.join(', ')}, not ${JSON.stringify(value.verdict)}`,
  )
  const c = value.confidence
  reqAuto(
    typeof c === 'number' && Number.isFinite(c) && c >= 0 && c <= 1,
    'confidence',
    `the reviewer confidence must be a finite number in 0..1, not ${JSON.stringify(c)}`,
  )
  reqAuto(typeof value.reason === 'string', 'reason', 'the reviewer reason must be a string')
  return {
    verdict: value.verdict,
    confidence: c,
    reason: clipText(value.reason, AUTO_REVIEW_DEFAULTS.maxReasonChars),
  }
}

const refusalCodeOf = (error) =>
  error instanceof CurationError
    ? error.code
    : typeof (/** @type {any} */ (error)?.code) === 'string'
      ? /** @type {any} */ (error).code
      : null

async function reviewOneCandidate(ctx, row) {
  const { binding, dataRoot, home, route, model, llm, now } = ctx
  const { minConfidence, maxInputChars, timeoutMs, signal, hasEvidence } = ctx
  const proposal = await readCurationProposal({
    dataRoot,
    projectId: binding.projectId,
    proposalId: row.proposalId,
  })
  if (proposal === null || proposal.state !== 'pending' || proposal.operation === null)
    return { kind: 'skip' }
  let request
  try {
    const evidence = await readProposalEvidence(binding, proposal, { maxBodyChars: maxInputChars })
    if (evidence.sources.some((s) => s.matched !== true)) {
      let started
      try {
        started = await hasEvidence(binding, proposal.itemKey, { dataRoot, home })
      } catch {
        return { kind: 'refused', code: 'review-recovery-required' }
      }
      if (started === true) return { kind: 'refused', code: 'review-recovery-required' }
      await markCurationProposal({
        binding,
        dataRoot,
        proposalId: proposal.proposalId,
        state: 'retired',
        reason: 'an automatic review found the evidence changed before a decision',
        decidedBy: 'auto',
        now,
        home,
      })
      return { kind: 'retired' }
    }
    const notes = Array.isArray(evidence?.notes) ? evidence.notes : []
    const target =
      (proposal.operation?.kind === 'supersede'
        ? notes.find((n) => n.id === proposal.operation.supersedesId)
        : undefined) ??
      notes[0] ??
      null
    if (!isPlainObject(proposal.operation?.item))
      return { kind: 'refused', code: 'proposal-invalid' }
    if (
      !target ||
      proposal.operation.item.inbox === true ||
      target.bodyTruncated ||
      !target.body.trim() ||
      codePoints(target.body) > MAX_TARGET_BODY_CHARS
    )
      return { kind: 'deferred' }
    if (proposal.operation.kind === 'supersede') {
      const { item, supersedesId } = proposal.operation
      if (
        target.id !== supersedesId ||
        !['active', 'accepted'].includes(target.status) ||
        !['stated', 'observed'].includes(item.assertion) ||
        !['active', 'accepted'].includes(item.status) ||
        eventRefs(proposal).length === 0
      )
        return { kind: 'deferred' }
    }
    request = buildAutoReviewRequest({ proposal, target })
  } catch (error) {
    if (error instanceof RangeError) return { kind: 'refused', code: 'proposal-invalid' }
    throw error
  }
  const user = clipText(request.user, maxInputChars)
  if (
    proposal.operation.kind === 'supersede' &&
    (user !== request.user || user.includes(CLIP_MARKER))
  )
    return { kind: 'deferred' }
  if (ctx.allowCuration && !(await ctx.allowCuration())) return { kind: 'deferred' }
  let raw
  try {
    raw = (
      await runToolFreeStream({
        llm,
        route,
        live: ctx.live,
        reasoningEffort: ctx.config?.distill?.reasoningEffort,
        beforeDispatch: async () => {
          if (ctx.allowCuration && !(await ctx.allowCuration())) {
            throw new LlmStreamError('refused', 'review disabled during model lookup')
          }
        },
        system: request.system,
        user,
        maxTokens: MAX_ANSWER_TOKENS,
        signal,
        timeoutMs,
        label: 'review',
        truncatedDetail: 'an incomplete answer is never a verdict',
      })
    ).raw
  } catch (error) {
    if (error instanceof LlmStreamError) return { kind: 'deferred', chars: 0 }
    throw error
  }
  const chars = codePoints(user)
  let verdict
  try {
    verdict = parseAutoReviewAnswer(raw)
  } catch (error) {
    if (error instanceof AutoReviewError) return { kind: 'deferred', chars }
    throw error
  }
  if (
    user !== request.user ||
    user.includes(CLIP_MARKER) ||
    (verdict.verdict !== 'apply' && verdict.verdict !== 'reject') ||
    verdict.confidence < minConfidence
  )
    return { kind: 'deferred', chars }
  if ((ctx.allowCuration && !(await ctx.allowCuration())) || ctx.live?.() === false)
    return { kind: 'deferred', chars }
  const answer = await reviewCurationProposal({
    dataRoot,
    proposalId: proposal.proposalId,
    decision: verdict.verdict,
    binding,
    now,
    home,
    reviewer: { kind: 'auto', model, note: verdict.reason },
  })
  return answer.status === 'applied' || answer.status === 'rejected'
    ? { kind: answer.status, chars }
    : { kind: 'refused', code: answer.code, chars }
}

const makeSummary = (status, extra = {}) => ({
  status,
  inspected: 0,
  applied: [],
  rejected: [],
  retired: [],
  deferred: [],
  refused: [],
  model: null,
  truncated: false,
  ...extra,
})

/** Review up to `maxPerPass` parked executable proposals of one bound project, rotating through pending candidates. @param {object} input @returns {Promise<{status: 'reviewed'|'skipped'|'failed', reason?: string, inspected: number, applied: string[], rejected: string[], retired: string[], deferred: string[], refused: Array<{proposalId: string, code: string}>, model: string|null, truncated: boolean}>} */
export async function autoReviewPendingProposals(input) {
  const {
    binding,
    dataRoot,
    config = {},
    llm = null,
    now = new Date(),
    diagnostics = null,
    maxPerPass = AUTO_REVIEW_DEFAULTS.maxPerPass,
    minConfidence = AUTO_REVIEW_DEFAULTS.minConfidence,
    maxInputChars = AUTO_REVIEW_DEFAULTS.maxInputChars,
    timeoutMs = AUTO_REVIEW_DEFAULTS.timeoutMs,
    clock = () => Date.now(),
    signal,
    hasEvidence = hasTransactionEvidence,
  } = input
  assertCurationDate(now, 'an automatic review clock must be a valid Date')
  reqRange(typeof clock === 'function', 'an automatic review accepts only a function as clock')
  optInt(maxPerPass, 1, AUTO_REVIEW_DEFAULTS.maxPerPass, 'maxPerPass')
  reqRange(
    typeof minConfidence === 'number' &&
      Number.isFinite(minConfidence) &&
      minConfidence >= 0 &&
      minConfidence <= 1,
    'minConfidence must be a finite number in 0..1',
  )
  optInt(maxInputChars, 256, AUTO_REVIEW_DEFAULTS.maxInputChars, 'maxInputChars')
  optInt(timeoutMs, 1000, AUTO_REVIEW_DEFAULTS.timeoutMs, 'timeoutMs')
  reqRange(
    signal == null || typeof (/** @type {any} */ (signal).aborted) === 'boolean',
    'an automatic review accepts only an AbortSignal as signal',
  )
  reqRange(
    typeof hasEvidence === 'function',
    'an automatic review accepts only a function as hasEvidence',
  )
  if (input.allowCuration && !(await input.allowCuration()))
    return makeSummary('skipped', { reason: 'unified-mode' })
  if (config?.autoReview === false) return makeSummary('skipped', { reason: 'disabled' })
  const projectId = /** @type {any} */ (binding)?.projectId
  const route = await resolveReviewRoute({ config, route: input.route, dataRoot, projectId, now })
  if (route === null || typeof (/** @type {any} */ (llm)?.stream) !== 'function')
    return makeSummary('skipped', { reason: 'no-route' })
  const model = `${route.provider}/${route.model}`,
    started = clock()
  let listing
  try {
    listing = await nextReviewBatch(dataRoot, projectId, maxPerPass)
  } catch (error) {
    const code = refusalCodeOf(error)
    if (code === null) throw error
    recordDiagnostic(diagnostics, 'curation', {
      outcome: 'failed',
      code,
      projectId: typeof projectId === 'string' ? projectId : undefined,
    })
    return makeSummary('failed', { reason: code, model })
  }
  const { proposals: rows, truncated } = listing
  if (rows.length === 0) return makeSummary('skipped', { reason: 'no-pending', truncated })
  const summary = makeSummary('reviewed', { model, truncated }),
    ctx = { ...input, route, model, now, minConfidence, maxInputChars, timeoutMs, hasEvidence }
  let inputChars = 0
  for (const row of rows) {
    summary.inspected += 1
    let outcome
    try {
      outcome = await reviewOneCandidate(ctx, row)
    } catch (error) {
      const code = refusalCodeOf(error)
      if (code === null) throw error
      summary.refused.push({ proposalId: row.proposalId, code })
      continue
    }
    inputChars += outcome.chars ?? 0
    if (outcome.kind === 'refused')
      summary.refused.push({ proposalId: row.proposalId, code: outcome.code ?? 'review-refused' })
    else if (outcome.kind !== 'skip') summary[outcome.kind].push(row.proposalId)
  }
  recordDiagnostic(diagnostics, 'curation', {
    outcome: 'auto-reviewed',
    projectId: typeof projectId === 'string' ? projectId : undefined,
    hits: summary.applied.length + summary.rejected.length + summary.retired.length,
    attempts: summary.inspected,
    chars: inputChars,
    ms: Math.max(0, Math.round(clock() - started)),
  })
  return summary
}
