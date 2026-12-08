import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

// The HTTP fence, request reader, static asset server and reply writer shared by
// every browser route this plugin serves (L0, imports Node builtins only).

/** A body larger than this is refused before it is parsed (4 KB, spec §5.2). */
export const MAX_BODY_BYTES = 4096

/** Whether a value is a plain object (`null`/arrays excluded). */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Mask the user's home prefix to `~` and normalize separators to POSIX `/`. */
export function maskHomePath(value) {
  const home = homedir()
  const masked = value.startsWith(home) ? '~' + value.slice(home.length) : value
  return masked.replaceAll('\\', '/')
}

/** Codepoint-safe clip, optionally reserving one character for a trailing ellipsis. */
export function clipCodepoints(value, maxChars, ellipsis = '') {
  const text = typeof value === 'string' ? value : ''
  const points = [...text]
  if (points.length <= maxChars) return text
  const keep = ellipsis ? Math.max(0, maxChars - [...ellipsis].length) : maxChars
  return points.slice(0, keep).join('') + ellipsis
}

/**
 * Keep memory metadata on the same local browser origin as the DSH UI.
 *
 * @param {object} request - the HTTP request.
 * @returns {boolean} whether the request may read memory metadata.
 */
export function trusted(request) {
  const address = request.socket?.remoteAddress?.toLowerCase()
  if (address !== '::1' && address !== '127.0.0.1' && address !== '::ffff:127.0.0.1') return false
  const host = request.headers.host
  if (typeof host !== 'string') return false
  let authority
  try {
    authority = new URL(`http://${host}`)
  } catch {
    return false
  }
  const hostname = authority.hostname
  if (
    hostname !== 'localhost' &&
    hostname !== '[::1]' &&
    !(isIP(hostname) === 4 && hostname.startsWith('127.'))
  )
    return false
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === authority.host
  } catch {
    return false
  }
}

/**
 * Read one small JSON request without letting a local page stream unbounded bytes.
 *
 * @param {object} request - the HTTP request.
 * @param {number} [maxBytes] - maximum UTF-8 byte ceiling (defaults to {@link MAX_BODY_BYTES}).
 * @returns {Promise<object>} the parsed body; it is always a plain object.
 * @throws {RangeError} when the body is too large, not JSON, or not an object.
 */
export async function payloadOf(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > maxBytes) throw new RangeError('request too large')
    chunks.push(buffer)
  }
  const value = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'))
  if (!isPlainObject(value)) throw new RangeError('request must be an object')
  return value
}

/**
 * Write one JSON envelope with the route's fixed headers.
 *
 * @param {object} response - the HTTP response.
 * @param {number} status - the HTTP status.
 * @param {unknown} value - the JSON value to send.
 * @returns {void}
 */
export function reply(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}

/** Write a `{ ok: true, value }` 200 envelope. */
export const ok = (response, value) => reply(response, 200, { ok: true, value })

/** Write a `{ ok: false, error: { code, message } }` error envelope. */
export const fail = (response, status, code, message) =>
  reply(response, status, { ok: false, error: { code, message } })

/**
 * Enforce loopback/same-origin trust and allowed HTTP methods, writing the error
 * response when refused.
 *
 * @param {object} request - the HTTP request.
 * @param {object} response - the HTTP response.
 * @param {string[]} methods - permitted HTTP methods (e.g. `['POST']`).
 * @returns {boolean} true if the caller may continue handling the request.
 */
export function guardRequest(request, response, methods) {
  if (!trusted(request)) {
    fail(response, 403, 'forbidden', 'forbidden')
    return false
  }
  if (!methods.includes(request.method)) {
    fail(response, 405, 'method', `${methods.join(' or ')} required`)
    return false
  }
  return true
}

/**
 * Check custom panel header (and optional non-empty Origin) plus `application/json`
 * Content-Type as a preflight-guarded CSRF fence.
 *
 * @param {object} request - the HTTP request.
 * @param {{ header: string, value: string, allowOrigin?: boolean }} options - fence options.
 * @returns {{ status: number, code: string, message: string }|null} refusal or `null`.
 */
export function csrfJsonRefusal(request, { header, value, allowOrigin = false }) {
  const origin = request.headers.origin
  const originOk = allowOrigin && typeof origin === 'string' && origin !== ''
  if (!originOk && request.headers[header] !== value) {
    return { status: 403, code: 'forbidden', message: 'same-origin request required' }
  }
  const contentType = request.headers['content-type']
  if (
    typeof contentType !== 'string' ||
    !/^application\/json\s*(?:;|$)/iu.test(contentType.trim())
  ) {
    return { status: 400, code: 'bad-request', message: 'content-type application/json required' }
  }
  return null
}

/**
 * Register per-request GET asset routes under `/obsidian-mem/<basename>`, reading
 * from disk on every request so live edits take effect without restarting DSH.
 *
 * @param {object} ctx - host context carrying `webServer`.
 * @param {string[]} files - relative or native absolute JS asset paths.
 * @param {string} baseUrl - caller module `import.meta.url`.
 * @param {string} unavailableMessage - error message when an asset cannot be read.
 * @returns {Function[]} disposers for each registered asset route.
 */
export function registerStaticAssets(ctx, files, baseUrl, unavailableMessage) {
  return files.map((file) => {
    const url = isAbsolute(file) ? pathToFileURL(file) : new URL(file, baseUrl)
    const name = file.split(/[\\/]/u).pop()
    return ctx.webServer.register({
      kind: 'exact',
      path: '/obsidian-mem/' + name,
      handler: (request, response) => {
        if (!trusted(request)) return reply(response, 403, { ok: false })
        if (request.method !== 'GET') return reply(response, 405, { ok: false })
        let source
        try {
          source = readFileSync(url, 'utf8')
        } catch {
          return fail(response, 500, 'asset-unreadable', unavailableMessage)
        }
        response.writeHead(200, {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'x-content-type-options': 'nosniff',
        })
        response.end(source)
      },
    })
  })
}
