// @ts-check

import { randomUUID } from 'node:crypto'

export class LlmStreamError extends Error {
  /** @param {string} code @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LlmStreamError'
    this.code = code
  }
}

/** @param {string} text @returns {number} */
export function codePoints(text) {
  return [...text].length
}

/** @param {unknown} value @returns {Promise<AsyncIterable<object>>} */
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

/** @param {object} chunk @returns {boolean} */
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
 * @param {AbortSignal} requestSignal
 * @param {AbortSignal} timeoutSignal
 * @param {AbortSignal} callerSignal
 * @returns {'timeout'|'aborted'}
 */
export function abortCode(requestSignal, timeoutSignal, callerSignal) {
  const name = /** @type {any} */ (requestSignal)?.reason?.name
  if (name === 'TimeoutError') return 'timeout'
  if (name === 'AbortError') return 'aborted'
  if (timeoutSignal?.aborted === true) return 'timeout'
  if (callerSignal?.aborted === true) return 'aborted'
  return 'aborted'
}

// The DSH service exposes resolveModelInfo, and its adapters expose resolveModel.
async function automaticEffort(lookup, { provider, model }, signal) {
  try {
    const info = await lookup(provider, model, signal)
    if (info?.provider !== provider || info?.id !== model) return
    const efforts = info.reasoning?.efforts
    if (Array.isArray(efforts) && efforts.some((effort) => effort?.id === 'low')) return 'low'
  } catch {
    // Preserve the host default on unknown capability.
  }
}

async function prepare(lookup, route, signal, beforeDispatch) {
  const { promise, resolve } = Promise.withResolvers()
  signal.addEventListener('abort', resolve, { once: true })
  try {
    const pending = automaticEffort(lookup, route, signal).then(async (effort) => {
      if (!signal.aborted) await beforeDispatch?.()
      return effort
    })
    return await Promise.race([pending, promise])
  } finally {
    signal.removeEventListener('abort', resolve)
  }
}

/**
 * @param {object} input
 * @param {object} input.llm
 * @param {{ provider: string, model: string }} input.route
 * @param {string} input.system
 * @param {string} input.user
 * @param {number} input.maxTokens
 * @param {string} [input.reasoningEffort]
 * @param {Function} [input.beforeDispatch]
 * @param {Function} [input.live]
 * @param {AbortSignal} [input.signal]
 * @param {number} input.timeoutMs
 * @param {string} [input.label]
 * @param {string} [input.truncatedDetail]
 * @returns {Promise<{ raw: string, usage: object|null }>}
 */
export async function runToolFreeStream({
  llm,
  route,
  system,
  user,
  maxTokens,
  reasoningEffort = 'auto',
  beforeDispatch,
  live,
  signal,
  timeoutMs,
  label = 'llm',
  truncatedDetail = 'the output is incomplete',
}) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const caller = signal ?? new AbortController().signal
  const requestSignal = AbortSignal.any([caller, timeout])
  if (reasoningEffort === 'auto' && !requestSignal.aborted) {
    const service = /** @type {any} */ (llm)
    const lookup = service.resolveModelInfo ?? service.resolveModel
    if (typeof lookup === 'function')
      reasoningEffort = await prepare(lookup.bind(llm), route, requestSignal, beforeDispatch)
  }
  if (requestSignal.aborted) {
    throw new LlmStreamError(
      abortCode(requestSignal, timeout, caller),
      `${label}-cancelled before dispatch`,
    )
  }
  if (live?.() === false) throw new LlmStreamError('refused', 'session unavailable')
  const options = {
    provider: route.provider,
    model: route.model,
    ...(['low', 'medium', 'high'].includes(reasoningEffort) ? { reasoningEffort } : {}),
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
