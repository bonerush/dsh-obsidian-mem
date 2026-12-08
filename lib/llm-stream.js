// @ts-check
// Shared tool-free LLM stream runner for distillation and automatic curation review.
//
// Sits at L0 (node:crypto only) so `distill.js` (L2) and `curation-auto.js` (L7)
// share one implementation of `resolveStream`, `isToolChunk`, `abortCode`, text-block
// assembly, and tool-call / truncation / error terminal handling without drifting.
import { randomUUID } from 'node:crypto'

/** Raised when a tool-free `llm.stream()` invocation fails at the stream or terminal contract. */
export class LlmStreamError extends Error {
  /**
   * @param {string} code - machine-readable failure code (`stream-invalid`, `tool-call`, `timeout`, `aborted`, `no-adapter`, `stream-error`, `truncated`, `finish-missing`).
   * @param {string} message - diagnostic message.
   * @param {{ cause?: unknown }} [options] - underlying failure, when there is one.
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LlmStreamError'
    this.code = code
  }
}

/**
 * The Unicode code-point length of a string (the budget unit shared by prompts and bounds).
 *
 * @param {string} text - input text.
 * @returns {number} code-point count.
 */
export function codePoints(text) {
  return [...text].length
}

/**
 * Await a thenable stream and require an async iterable.
 *
 * `llm.stream()` returns an iterable synchronously when no `llm/stream` listener is
 * installed, but waterfall middleware can return a thenable; only that is awaited.
 *
 * @param {unknown} value - value returned by `llm.stream()`.
 * @returns {Promise<AsyncIterable<object>>} resolved async iterable stream.
 * @throws {LlmStreamError} with code `stream-invalid` when not async-iterable.
 */
export async function resolveStream(value) {
  const resolved =
    value !== null &&
    typeof value === 'object' &&
    typeof (/** @type {any} */ (value).then) === 'function'
      ? await value
      : value
  if (
    resolved === null ||
    typeof resolved !== 'object' ||
    typeof (/** @type {any} */ (resolved)[Symbol.asyncIterator]) !== 'function'
  ) {
    throw new LlmStreamError('stream-invalid', 'llm.stream did not return an async iterable')
  }
  return /** @type {AsyncIterable<object>} */ (resolved)
}

/**
 * Whether a stream chunk announces a tool call of any shape.
 *
 * @param {object} chunk - one stream chunk.
 * @returns {boolean} true when the chunk represents a tool call or tool block.
 */
export function isToolChunk(chunk) {
  const typed = /** @type {any} */ (chunk)
  if (
    typed.type === 'tool-call-delta' ||
    typed.type === 'tool-call' ||
    typed.type === 'tool-calls'
  ) {
    return true
  }
  const blockType = typed.block?.type
  return typeof blockType === 'string' && blockType.includes('tool')
}

/**
 * Classify a terminal `aborted` chunk from the composed signal, never its message.
 *
 * `failure.message` is identical for a caller cancel and a timeout, so the composed
 * signal's `reason.name` is the verdict; an unknown reason defaults to `aborted`.
 *
 * @param {AbortSignal} requestSignal - composed signal.
 * @param {AbortSignal} timeoutSignal - timeout signal.
 * @param {AbortSignal} callerSignal - caller signal.
 * @returns {'timeout'|'aborted'} classified abort code.
 */
export function abortCode(requestSignal, timeoutSignal, callerSignal) {
  const name = /** @type {any} */ (requestSignal)?.reason?.name
  if (name === 'TimeoutError') return 'timeout'
  if (name === 'AbortError') return 'aborted'
  if (timeoutSignal?.aborted === true) return 'timeout'
  if (callerSignal?.aborted === true) return 'aborted'
  return 'aborted'
}

/**
 * Run one tool-free `llm.stream()` request and collect its text blocks and usage.
 *
 * Only text blocks become output (reasoning deltas are ignored); tool blocks or
 * non-`stop` terminal chunks raise `LlmStreamError`.
 *
 * @param {object} input - stream request parameters.
 * @param {object} input.llm - host `llm` service with `.stream()`.
 * @param {{ provider: string, model: string }} input.route - provider/model route.
 * @param {string} input.system - system prompt.
 * @param {string} input.user - user prompt text.
 * @param {number} input.maxTokens - maximum output tokens.
 * @param {AbortSignal} [input.signal] - optional caller abort signal.
 * @param {number} input.timeoutMs - request timeout in milliseconds.
 * @param {string} [input.label] - error message prefix (`'distill'` or `'review'`).
 * @param {string} [input.truncatedDetail] - optional suffix for `max-tokens` error message.
 * @returns {Promise<{ raw: string, usage: object|null }>} collected text and usage metadata.
 * @throws {LlmStreamError} on stream failure, refusal, tool call, abort, timeout, or truncation.
 */
export async function runToolFreeStream({
  llm,
  route,
  system,
  user,
  maxTokens,
  signal,
  timeoutMs,
  label = 'llm',
  truncatedDetail = 'the output is incomplete',
}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const caller = signal ?? new AbortController().signal
  const requestSignal = AbortSignal.any([caller, timeout])
  const options = {
    provider: route.provider,
    model: route.model,
    system,
    messages: [
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: user }],
        source: { kind: 'user' },
      },
    ],
    maxTokens,
    signal: requestSignal,
  }

  let stream
  try {
    stream = await resolveStream(/** @type {any} */ (llm).stream(options))
  } catch (cause) {
    if (cause instanceof LlmStreamError) throw cause
    throw new LlmStreamError(
      'stream-error',
      `${label}-stream refused: ${/** @type {any} */ (cause)?.message ?? 'unknown'}`,
      { cause },
    )
  }

  const textByIndex = new Map()
  let finishReason = null
  let usage = null
  let sawTool = false
  try {
    for await (const chunk of stream) {
      if (chunk === null || typeof chunk !== 'object') continue
      const typed = /** @type {any} */ (chunk)
      if (typed.type === 'text-delta' && typeof typed.text === 'string') {
        const index = Number.isSafeInteger(typed.index) ? typed.index : 0
        textByIndex.set(index, (textByIndex.get(index) ?? '') + typed.text)
      }
      if (
        typed.type === 'block-end' &&
        typed.block?.type === 'text' &&
        typeof typed.block.text === 'string'
      ) {
        textByIndex.set(Number.isSafeInteger(typed.index) ? typed.index : 0, typed.block.text)
      }
      if (isToolChunk(typed)) sawTool = true
      if (typed.type === 'usage') usage = typed.usage ?? null
      if (typed.type === 'finish') finishReason = typed.reason ?? null
    }
  } catch (cause) {
    throw new LlmStreamError(
      'stream-error',
      `${label}-stream threw: ${/** @type {any} */ (cause)?.message ?? 'unknown'}`,
      { cause },
    )
  }

  const kind = /** @type {any} */ (finishReason)?.kind
  if (sawTool || kind === 'tool-calls') {
    throw new LlmStreamError(
      'tool-call',
      `${label}-finish:${kind ?? 'missing'} — a tool call is never permitted`,
    )
  }
  if (kind === 'aborted') {
    const code = abortCode(requestSignal, timeout, caller)
    throw new LlmStreamError(code, `${label}-finish:aborted (${code})`)
  }
  if (kind === 'error') {
    const failureCode = /** @type {any} */ (finishReason)?.failure?.code
    const code = failureCode === 'NO_ADAPTER' ? 'no-adapter' : 'stream-error'
    throw new LlmStreamError(
      code,
      `${label}-finish:error${typeof failureCode === 'string' ? `:${failureCode}` : ''}`,
    )
  }
  if (kind === 'max-tokens') {
    throw new LlmStreamError('truncated', `${label}-finish:max-tokens — ${truncatedDetail}`)
  }
  if (kind !== 'stop') {
    throw new LlmStreamError('finish-missing', `${label}-finish:${kind ?? 'missing'}`)
  }

  const raw = [...textByIndex]
    .sort(([left], [right]) => left - right)
    .map(([, text]) => text)
    .join('')
  return { raw, usage }
}
