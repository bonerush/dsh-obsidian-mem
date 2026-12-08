// Optional loopback-default / explicit-remote retrieval provider contract (v0.4 §5).
import http from 'node:http'
import https from 'node:https'

import {
  ModelEgressError,
  redactSecret,
  resolveCredential,
  resolveEgress,
  resolveEndpoint,
  resolveKeyEnvName,
} from './model-egress.js'

export { LOOPBACK_HOSTS } from './model-egress.js'

const API_STYLES = Object.freeze(['embed', 'openai'])
export const PROVIDER_DEFAULT_TIMEOUT_MS = 500
export const PROVIDER_MIN_TIMEOUT_MS = 50
export const PROVIDER_MAX_TIMEOUT_MS = 5000
export const PROVIDER_MAX_RESPONSE_BYTES = 1_048_576
export const PROVIDER_MAX_EMBED_TEXTS = 16
export const PROVIDER_MAX_TEXT_CHARS = 1200
export const PROVIDER_MAX_RERANK_CANDIDATES = 10
export const PROVIDER_MAX_RERANK_CHARS = 8000

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''

/** Content-free coded failure of the retrieval provider contract. */
export class RetrievalProviderError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'RetrievalProviderError'
    this.code = code
    if (options.cause !== undefined) this.cause = options.cause
  }
}

function fail(code, message, cause) {
  throw new RetrievalProviderError(code, message, cause === undefined ? undefined : { cause })
}

function req(cond, message, code = 'provider-config') {
  if (!cond) fail(code, message)
}

function viaEgressRules(read) {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof ModelEgressError)) throw error
    if (error.code === 'non-loopback') {
      fail(
        'provider-non-loopback',
        'provider.endpoint must be a literal loopback address (127.0.0.1 or ::1); remote inference needs a separate explicit egress decision',
        error,
      )
    }
    fail('provider-config', error.message, error)
  }
}

/**
 * Validate an operator's retrieval provider configuration.
 *
 * @param {object|null|undefined} config - explicit provider configuration.
 * @returns {{enabled: false}|{enabled: true, egress: string, apiStyle: string, apiKeyEnv: string, url: string, model: string, dimensions: number, timeoutMs: number, rerank: boolean}} normalized config.
 */
export function validateProviderConfig(config) {
  if (config === undefined || config === null) return { enabled: false }
  req(isObj(config), 'the retrieval provider config must be an object')
  if (config.enabled !== true) return { enabled: false }
  const egress = viaEgressRules(() => resolveEgress(config.egress, 'provider.egress'))
  const url = viaEgressRules(() => resolveEndpoint(config.endpoint, egress, 'provider.endpoint'))
  const apiKeyEnv = viaEgressRules(() => resolveKeyEnvName(config.apiKeyEnv, 'provider.apiKeyEnv'))
  const apiStyle = config.apiStyle == null ? 'embed' : config.apiStyle
  req(
    API_STYLES.includes(apiStyle),
    `provider.apiStyle must be ${API_STYLES.join(' or ')}, got ${JSON.stringify(apiStyle)}`,
  )
  req(nonBlank(config.model), 'provider.model must be a non-blank fingerprint')
  req(config.model.length <= 128, 'provider.model must be at most 128 characters')
  req(
    Number.isInteger(config.dimensions) && config.dimensions >= 1 && config.dimensions <= 8192,
    'provider.dimensions must be an integer between 1 and 8192',
  )
  const timeoutMs = config.timeoutMs === undefined ? PROVIDER_DEFAULT_TIMEOUT_MS : config.timeoutMs
  req(
    Number.isInteger(timeoutMs) &&
      timeoutMs >= PROVIDER_MIN_TIMEOUT_MS &&
      timeoutMs <= PROVIDER_MAX_TIMEOUT_MS,
    `provider.timeoutMs must be an integer between ${PROVIDER_MIN_TIMEOUT_MS} and ${PROVIDER_MAX_TIMEOUT_MS}`,
  )
  req(
    config.rerank === undefined || typeof config.rerank === 'boolean',
    'provider.rerank must be a boolean when present',
  )
  const rerank = config.rerank === true
  req(
    !(apiStyle === 'openai' && rerank),
    'provider.rerank is not available with provider.apiStyle openai: the OpenAI-compatible contract has no /rerank operation',
  )
  return {
    enabled: true,
    egress,
    apiStyle,
    apiKeyEnv,
    url,
    model: config.model,
    dimensions: config.dimensions,
    timeoutMs,
    rerank,
  }
}

function disabledProvider() {
  const reject = async () =>
    fail('provider-disabled', 'the retrieval provider is disabled; no request was made')
  return Object.freeze({
    enabled: false,
    model: null,
    dimensions: null,
    endpoint: null,
    egress: null,
    apiStyle: null,
    embed: reject,
    rerank: reject,
  })
}

/**
 * Build the provider contract for one validated configuration.
 *
 * @param {object|null|undefined} config - operator configuration.
 * @param {{transport?: Function}} [options] - optional transport seam.
 * @returns {object} provider instance with embed and rerank operations.
 */
export function createRetrievalProvider(config, { transport = defaultTransport } = {}) {
  const normalised = validateProviderConfig(config)
  if (!normalised.enabled) return disabledProvider()
  req(typeof transport === 'function', 'the provider transport must be a function')
  const { url, model, dimensions, timeoutMs, egress, apiStyle, apiKeyEnv } = normalised
  const openAi = apiStyle === 'openai'

  async function post(path, body, signal) {
    const secret = requireCredential(apiKeyEnv)
    const headers = secret === '' ? undefined : { authorization: 'Bearer ' + secret }
    try {
      return await sendJson(transport, { url: url + path, body, timeoutMs, signal, headers })
    } catch (error) {
      throw redacted(error, secret)
    }
  }

  return Object.freeze({
    enabled: true,
    model,
    dimensions,
    endpoint: url,
    egress,
    apiStyle,
    async embed({ texts, kind, signal } = {}) {
      const requestTexts = requireEmbedTexts(texts)
      const requestKind = requireEmbedKind(kind)
      const expected = { model, dimensions, count: requestTexts.length }
      if (!openAi) {
        const body = JSON.stringify(
          requestKind === undefined
            ? { model, texts: requestTexts }
            : { model, texts: requestTexts, kind: requestKind },
        )
        return requireEmbedResponse(await post('/embed', body, signal), expected)
      }
      return mapOpenAiResponse(
        await post('/embeddings', JSON.stringify({ model, input: requestTexts }), signal),
        expected,
      )
    },
    async rerank({ query, candidates, signal } = {}) {
      req(
        normalised.rerank === true,
        'this provider is not configured for rerank; enable provider.rerank explicitly',
        'provider-unsupported',
      )
      req(nonBlank(query), 'rerank.query must be a non-blank string', 'provider-request')
      const requestCandidates = requireRerankCandidates(candidates)
      const body = JSON.stringify({ model, query, candidates: requestCandidates })
      return requireRerankResponse(await post('/rerank', body, signal), requestCandidates)
    },
  })
}

function requireCredential(apiKeyEnv) {
  try {
    return resolveCredential(apiKeyEnv)
  } catch (error) {
    if (!(error instanceof ModelEgressError)) throw error
    fail('provider-credential', 'provider.apiKeyEnv: ' + error.message, error)
  }
}

function redacted(error, secret) {
  if (secret === '' || !(error instanceof RetrievalProviderError)) return error
  return new RetrievalProviderError(error.code, redactSecret(error.message, secret), {
    cause: redactCause(error.cause, secret),
  })
}

function redactCause(cause, secret) {
  if (
    !(cause instanceof Error) ||
    typeof cause.message !== 'string' ||
    !cause.message.includes(secret)
  ) {
    return cause
  }
  const copy = new Error(redactSecret(cause.message, secret))
  copy.name = cause.name
  if (typeof cause.stack === 'string') copy.stack = redactSecret(cause.stack, secret)
  return copy
}

function requireEmbedTexts(texts) {
  req(
    Array.isArray(texts) && texts.length >= 1 && texts.length <= PROVIDER_MAX_EMBED_TEXTS,
    `embed.texts must contain between 1 and ${PROVIDER_MAX_EMBED_TEXTS} texts`,
    'provider-request',
  )
  for (const text of texts) {
    req(nonBlank(text), 'every embed text must be a non-blank string', 'provider-request')
    req(
      [...text].length <= PROVIDER_MAX_TEXT_CHARS,
      `an embed text exceeds the ${PROVIDER_MAX_TEXT_CHARS}-code-point bound`,
      'provider-request',
    )
  }
  return texts.slice()
}

function requireEmbedKind(kind) {
  if (kind === undefined) return undefined
  req(
    kind === 'query' || kind === 'passage',
    'embed.kind must be either "query" or "passage" when present',
    'provider-request',
  )
  return kind
}

function requireRerankCandidates(candidates) {
  req(
    Array.isArray(candidates) &&
      candidates.length >= 1 &&
      candidates.length <= PROVIDER_MAX_RERANK_CANDIDATES,
    `rerank.candidates must contain between 1 and ${PROVIDER_MAX_RERANK_CANDIDATES} items`,
    'provider-request',
  )
  const ids = new Set()
  let total = 0
  const checked = []
  for (const c of candidates) {
    req(isObj(c), 'every rerank candidate must be an object', 'provider-request')
    req(nonBlank(c.id), 'every rerank candidate needs a non-blank id', 'provider-request')
    req(!ids.has(c.id), 'rerank candidate ids must be unique', 'provider-request')
    req(nonBlank(c.text), 'every rerank candidate needs non-blank text', 'provider-request')
    ids.add(c.id)
    total += [...c.text].length
    checked.push({ id: c.id, text: c.text })
  }
  req(
    total <= PROVIDER_MAX_RERANK_CHARS,
    `rerank candidate text exceeds the ${PROVIDER_MAX_RERANK_CHARS}-code-point bound`,
    'provider-request',
  )
  return checked
}

async function sendJson(transport, { url, body, timeoutMs, signal, headers }) {
  req(
    !(signal != null && signal.aborted === true),
    'the provider request was already cancelled',
    'provider-aborted',
  )
  let response
  try {
    response = await transport({
      url,
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body,
      timeoutMs,
      signal,
    })
  } catch (error) {
    if (error instanceof RetrievalProviderError) throw error
    if (error?.name === 'AbortError')
      fail('provider-aborted', 'the provider request was cancelled', error)
    fail('provider-transport', 'the provider request failed before a response arrived', error)
  }
  req(
    response !== null && typeof response === 'object',
    'the provider transport returned no response object',
    'provider-response',
  )
  const { status, body: text } = response
  req(
    Number.isInteger(status) && status >= 100 && status <= 599,
    'the provider response has no valid status',
    'provider-response',
  )
  req(
    !(status >= 300 && status <= 399),
    'the provider answered with a redirect; redirects are never followed',
    'provider-redirect',
  )
  req(status === 200, 'the provider answered with status ' + status, 'provider-response')
  req(typeof text === 'string', 'the provider response body is not text', 'provider-response')
  req(
    Buffer.byteLength(text, 'utf8') <= PROVIDER_MAX_RESPONSE_BYTES,
    `the provider response exceeded the ${PROVIDER_MAX_RESPONSE_BYTES}-byte bound`,
    'provider-response',
  )
  try {
    return JSON.parse(text)
  } catch {
    fail('provider-response', 'the provider response is not valid JSON')
  }
}

function mapOpenAiResponse(parsed, expected) {
  req(
    isObj(parsed) && Array.isArray(parsed.data),
    'the embeddings response must carry a data array',
    'provider-response',
  )
  const data = orderByIndex(parsed.data, expected.count)
  return requireEmbedResponse(
    {
      model: expected.model,
      dimensions: expected.dimensions,
      vectors: data.map((item) =>
        item !== null && typeof item === 'object' ? item.embedding : undefined,
      ),
    },
    expected,
  )
}

function orderByIndex(data, count) {
  if (!data.some((item) => item !== null && typeof item === 'object' && item.index !== undefined)) {
    return data
  }
  const seen = new Set()
  for (const item of data) {
    const index = item === null || typeof item !== 'object' ? undefined : item.index
    req(
      Number.isInteger(index) && index >= 0 && index < count && !seen.has(index),
      'the embeddings response index must be a distinct integer per requested text',
      'provider-response',
    )
    seen.add(index)
  }
  return [...data].sort((left, right) => left.index - right.index)
}

function requireEmbedResponse(parsed, { model, dimensions, count }) {
  req(isObj(parsed), 'the embed response must be an object', 'provider-response')
  req(
    parsed.model === model,
    'the embed response does not name the configured model fingerprint',
    'provider-model',
  )
  req(
    parsed.dimensions === dimensions,
    'the embed response dimensions do not match the configured dimensions',
    'provider-response',
  )
  req(
    Array.isArray(parsed.vectors) && parsed.vectors.length === count,
    'the embed response must carry one vector per requested text',
    'provider-response',
  )
  const vectors = []
  for (const vector of parsed.vectors) {
    req(
      Array.isArray(vector) && vector.length === dimensions,
      'every embed vector must have exactly the configured dimensions',
      'provider-response',
    )
    for (const value of vector) {
      req(
        typeof value === 'number' && Number.isFinite(value),
        'every embed component must be a finite number',
        'provider-response',
      )
    }
    vectors.push(vector.slice())
  }
  return { model, dimensions, vectors }
}

function requireRerankResponse(parsed, candidates) {
  req(
    Array.isArray(parsed) && parsed.length <= candidates.length,
    'the rerank response must be an array no longer than the candidate list',
    'provider-response',
  )
  const ids = new Set(candidates.map((c) => c.id))
  const seen = new Set()
  const ranked = []
  for (const item of parsed) {
    req(isObj(item), 'every rerank item must be an object', 'provider-response')
    req(
      typeof item.id === 'string' && ids.has(item.id),
      'a rerank item names an id that was not among the candidates',
      'provider-response',
    )
    req(!seen.has(item.id), 'a rerank id appears more than once', 'provider-response')
    req(
      typeof item.score === 'number' && Number.isFinite(item.score),
      'every rerank score must be a finite number',
      'provider-response',
    )
    seen.add(item.id)
    ranked.push({ id: item.id, score: item.score })
  }
  return ranked
}

function defaultTransport({ url, method, headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const library = target.protocol === 'https:' ? https : http
    let settled = false
    const settle = (err, val) => {
      if (settled) return
      settled = true
      if (err) reject(err)
      else resolve(val)
    }
    const mkErr = (code, msg, cause) =>
      new RetrievalProviderError(code, msg, cause ? { cause } : undefined)
    const request = library.request(target, { method, headers }, (response) => {
      const chunks = []
      let size = 0
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > PROVIDER_MAX_RESPONSE_BYTES) {
          request.destroy(
            mkErr(
              'provider-response',
              `the provider response exceeded the ${PROVIDER_MAX_RESPONSE_BYTES}-byte bound`,
            ),
          )
          return
        }
        chunks.push(chunk)
      })
      response.on('end', () =>
        settle(null, {
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      )
      response.on('error', (err) =>
        settle(mkErr('provider-transport', 'the provider response stream failed', err)),
      )
    })
    request.setTimeout(timeoutMs, () =>
      request.destroy(mkErr('provider-timeout', 'the provider request exceeded its timeout')),
    )
    request.on('error', (err) => {
      if (err instanceof RetrievalProviderError) return settle(err)
      const aborted = signal != null && signal.aborted === true
      settle(
        mkErr(
          aborted ? 'provider-aborted' : 'provider-transport',
          aborted ? 'the provider request was cancelled' : 'the provider request failed',
          err,
        ),
      )
    })
    if (signal != null) {
      signal.addEventListener(
        'abort',
        () => request.destroy(mkErr('provider-aborted', 'the provider request was cancelled')),
        { once: true },
      )
    }
    request.end(body)
  })
}
