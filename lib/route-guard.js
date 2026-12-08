// @ts-check
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MAX_BODY_BYTES = 4096

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function maskHomePath(value) {
  const home = homedir()
  const masked = value.startsWith(home) ? '~' + value.slice(home.length) : value
  return masked.replaceAll('\\', '/')
}

export function clipCodepoints(value, maxChars, ellipsis = '') {
  const text = typeof value === 'string' ? value : ''
  const points = [...text]
  if (points.length <= maxChars) return text
  const keep = ellipsis ? Math.max(0, maxChars - [...ellipsis].length) : maxChars
  return points.slice(0, keep).join('') + ellipsis
}

/** @param {object} request @returns {boolean} */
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

/** @param {object} request @param {number} [maxBytes] @returns {Promise<object>} */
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

/** @param {object} response @param {number} status @param {unknown} value @returns {void} */
export function reply(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(value))
}

export const ok = (response, value) => reply(response, 200, { ok: true, value })
export const fail = (response, status, code, message) =>
  reply(response, status, { ok: false, error: { code, message } })

/** @param {object} request @param {object} response @param {string[]} methods @returns {boolean} */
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
 * @param {object} request
 * @param {{ header: string, value: string, allowOrigin?: boolean }} options
 * @returns {{ status: number, code: string, message: string }|null}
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

/** @param {object} ctx @param {string[]} files @param {string} baseUrl @param {string} unavailableMessage @returns {Function[]} */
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
