// @ts-check
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import {
  ModelEgressError,
  modelAgentFor,
  resolveCredential,
  resolveEgress,
  resolveEndpoint,
  resolveKeyEnvName,
} from './model-egress.js'

const OPENAI_CHAT = 'openai-chat'
const DEFAULT_TIMEOUT_MS = 60000
const MAX_TIMEOUT_MS = 600000
const BLOCK_INDEX = 0
const DATA_FIELD = 'data:'
const BLOCK_START = Object.freeze({
  type: 'block-start',
  index: BLOCK_INDEX,
  block: Object.freeze({ type: 'text' }),
})
const countOf = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0)
const isAborted = (composed) => composed !== null && composed.aborted === true
const deltaHunk = (text) => ({ type: 'text-delta', index: BLOCK_INDEX, text })
const failureHunk = (code, message) => ({
  type: 'finish',
  reason: { kind: 'error', failure: { code, message } },
})
const envOf = (env) => (env == null ? process.env : typeof env === 'object' ? env : {})

/**
 * @param {{endpoint?: string, egress?: "loopback"|"remote", apiStyle?: "openai-chat", apiKeyEnv?: string, model?: string, provider?: string, timeoutMs?: number, env?: Record<string, string|undefined>}} [config]
 * @returns {{stream: (options?: object) => AsyncIterable<object>, endpoint: string, model: string, provider: string, egress: string, apiStyle: string}}
 */
export function createHttpLlmRoute(config = {}) {
  const s = config !== null && typeof config === 'object' ? config : {}
  const apiStyle = normalizeStyle(s.apiStyle)
  const egress = resolveEgress(s.egress, 'distill.egress')
  const endpoint = resolveEndpoint(s.endpoint, egress, 'distill.endpoint')
  const keyEnv = resolveKeyEnvName(s.apiKeyEnv, 'distill.apiKeyEnv')
  const timeoutMs = normalizeTimeout(s.timeoutMs)
  const routeModel = typeof s.model === 'string' ? s.model.trim() : ''
  const routeProvider = typeof s.provider === 'string' ? s.provider.trim() : ''
  const target = new URL(endpoint + '/chat/completions')
  return {
    endpoint,
    model: routeModel,
    provider: routeProvider,
    egress,
    apiStyle,
    stream: (options) => completions(options),
  }
  async function* completions(options) {
    const call = options !== null && typeof options === 'object' ? options : {}
    let composed = null
    let answer = null
    try {
      const body = JSON.stringify(requestBody(call, routeModel))
      const credential = resolveCredential(keyEnv, envOf(s.env))
      const budget = AbortSignal.timeout(timeoutMs)
      const caller = call.signal instanceof AbortSignal ? call.signal : null
      composed = caller === null ? budget : AbortSignal.any([caller, budget])
      answer = await sendBody(target, body, credential, composed)
      const status = answer.statusCode ?? 0
      if (status < 200 || status >= 300) {
        // The body may repeat the prompt or the credential; it is dropped, not parsed.
        answer.resume()
        yield failureHunk('HTTP_' + status, 'the model endpoint answered HTTP ' + status)
        return
      }
      answer.setEncoding('utf8')
      yield BLOCK_START
      const state = { text: '', usage: null, done: false, failed: false, truncated: false }
      let pending = ''
      for await (const piece of answer) {
        pending += piece
        let nl = pending.indexOf('\n')
        while (nl >= 0) {
          const delta = readSseLine(pending.slice(0, nl), state)
          pending = pending.slice(nl + 1)
          if (delta !== '') yield deltaHunk(delta)
          if (state.failed || state.done) break
          nl = pending.indexOf('\n')
        }
        if (state.failed || state.done) break
      }
      if (!state.failed && !state.done && pending !== '') {
        const delta = readSseLine(pending, state)
        if (delta !== '') yield deltaHunk(delta)
      }
      if (!state.failed && isAborted(composed)) {
        yield abortHunk(composed)
        return
      }
      if (state.failed) {
        yield failureHunk('UPSTREAM', 'the model endpoint reported an error mid-stream')
        return
      }
      yield { type: 'block-end', index: BLOCK_INDEX, block: { type: 'text', text: state.text } }
      if (state.usage !== null) yield { type: 'usage', usage: state.usage }
      yield { type: 'finish', reason: { kind: state.truncated ? 'max-tokens' : 'stop' } }
    } catch (error) {
      if (error instanceof ModelEgressError) yield failureHunk(error.code, error.message)
      else if (composed === null)
        yield failureHunk('REQUEST', 'the model request could not be built')
      else yield abortHunk(composed)
    } finally {
      if (answer !== null && !answer.destroyed) answer.destroy()
    }
  }
}

/**
 * @param {URL} target
 * @param {string} body
 * @param {string} credential - the header value, or '' for an unauthenticated route.
 * @param {AbortSignal} signal
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
function sendBody(target, body, credential, signal) {
  return new Promise((resolve, reject) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    /** @type {Record<string, string|number>} */
    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'content-length': Buffer.byteLength(body),
    }
    if (credential !== '') headers.authorization = 'Bearer ' + credential
    const socket = send(
      {
        method: 'POST',
        agent: modelAgentFor(target),
        hostname: target.hostname.startsWith('[') ? target.hostname.slice(1, -1) : target.hostname,
        port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port),
        path: target.pathname,
        headers,
        signal,
      },
      resolve,
    )
    socket.on('error', reject)
    socket.end(body)
  })
}

function requestBody(call, routeModel) {
  const model = typeof call.model === 'string' && call.model !== '' ? call.model : routeModel
  if (model === '') throw new TypeError('the http model route needs a model')
  /** @type {{role: string, content: string}[]} */
  const messages = []
  if (typeof call.system === 'string' && call.system !== '') {
    messages.push({ role: 'system', content: call.system })
  }
  if (Array.isArray(call.messages)) {
    for (const m of call.messages) {
      const r = m !== null && typeof m === 'object' ? m : {}
      const role =
        typeof r.role === 'string' && r.role !== '' && r.role !== 'system' ? r.role : 'user'
      messages.push({ role, content: textOf(r.content) })
    }
  }
  /** @type {{model: string, messages: object[], stream: boolean, max_tokens?: number, reasoning_effort?: string}} */
  const body = { model, messages, stream: true }
  if (['low', 'medium', 'high'].includes(call.reasoningEffort))
    body.reasoning_effort = call.reasoningEffort
  const maxTokens = typeof call.maxTokens === 'number' ? call.maxTokens : NaN
  if (Number.isSafeInteger(maxTokens) && maxTokens > 0) body.max_tokens = maxTokens
  return body
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) =>
      p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string' ? p.text : '',
    )
    .join('')
}

function readSseLine(line, state) {
  if (!line.startsWith(DATA_FIELD)) return ''
  const data = line.slice(DATA_FIELD.length).trim()
  if (data === '') return ''
  if (data === '[DONE]') {
    state.done = true
    return ''
  }
  /** @type {any} */
  let payload
  try {
    payload = JSON.parse(data)
  } catch {
    return ''
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return ''
  if (payload.error != null) {
    state.failed = true
    return ''
  }
  if (payload.usage != null) state.usage = usageOf(payload.usage)
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null
  if (!choice || typeof choice !== 'object') return ''
  if (choice.finish_reason === 'length') state.truncated = true
  const delta = choice.delta
  if (
    !delta ||
    typeof delta !== 'object' ||
    typeof delta.content !== 'string' ||
    delta.content === ''
  ) {
    return ''
  }
  state.text += delta.content
  return delta.content
}

function usageOf(raw) {
  const inputTokens = countOf(raw.prompt_tokens)
  const outputTokens = countOf(raw.completion_tokens)
  const totalTokens = countOf(raw.total_tokens)
  const cached = raw.prompt_tokens_details
  const reasoning = raw.completion_tokens_details
  return {
    inputTokens,
    outputTokens,
    totalTokens: totalTokens === 0 ? inputTokens + outputTokens : totalTokens,
    cacheReadTokens: countOf(!cached || typeof cached !== 'object' ? 0 : cached.cached_tokens),
    reasoningTokens: countOf(
      !reasoning || typeof reasoning !== 'object' ? 0 : reasoning.reasoning_tokens,
    ),
  }
}

function abortHunk(composed) {
  if (!isAborted(composed))
    return failureHunk('TRANSPORT', 'the model endpoint could not be reached')
  const timeout = composed.reason?.name === 'TimeoutError'
  return {
    type: 'finish',
    reason: {
      kind: 'aborted',
      failure: {
        code: timeout ? 'TIMEOUT' : 'ABORTED',
        message: timeout
          ? 'the model request exceeded its budget'
          : 'the model request was aborted',
      },
    },
  }
}

function normalizeStyle(apiStyle) {
  if (apiStyle == null) return OPENAI_CHAT
  if (apiStyle !== OPENAI_CHAT) {
    throw new TypeError('apiStyle must be ' + OPENAI_CHAT + ', got ' + JSON.stringify(apiStyle))
  }
  return OPENAI_CHAT
}

function normalizeTimeout(timeoutMs) {
  if (timeoutMs == null) return DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError('timeoutMs must be a positive number of milliseconds')
  }
  return Math.floor(timeoutMs)
}
