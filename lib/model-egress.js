// @ts-check

import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const EGRESS_MODES = Object.freeze(['loopback', 'remote'])
export const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', '::1'])
export const LOOPBACK_NO_PROXY = Object.freeze(['127.0.0.1', '::1', '[::1]', 'localhost'])
/** The longest accepted apiKeyEnv name; an env var name, not a secret. */
export const MAX_KEY_ENV_CHARS = 128

// A refusal from the egress or credential rules, with a neutral code.
export class ModelEgressError extends Error {
  /** @param {string} code @param {string} message - the rule that failed; never the credential or the text. */
  constructor(code, message) {
    super(message)
    this.name = 'ModelEgressError'
    this.code = code
  }
}

/** @param {unknown} egress @param {string} label @returns {"loopback"|"remote"} */
export function resolveEgress(egress, label = 'egress') {
  if (egress === undefined || egress === null) return 'loopback'
  if (egress !== 'loopback' && egress !== 'remote') {
    throw new ModelEgressError(
      'egress-mode',
      label + ' must be ' + EGRESS_MODES.join(' or ') + ', got ' + JSON.stringify(egress),
    )
  }
  return egress
}

/** @param {string} host @returns {boolean} */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (LOOPBACK_HOSTS.includes(bare)) return true
  return isIP(bare) === 4 && bare.split('.')[0] === '127'
}

function literalLoopback({ hostname }) {
  return LOOPBACK_HOSTS.includes(hostname.startsWith('[') ? hostname.slice(1, -1) : hostname)
}

/**
 * An ambient proxy on the global agent could receive local prompts and credentials.
 * Use a one-request agent only for the exact literals allowed by the loopback policy.
 * @param {URL} target
 * @returns {false | undefined}
 */
export function modelAgentFor(target) {
  return literalLoopback(target) ? false : undefined
}

/** @param {unknown} endpoint @param {"loopback"|"remote"} egress @param {string} label @returns {string} */
export function resolveEndpoint(endpoint, egress, label = 'endpoint') {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') {
    throw new ModelEgressError('endpoint-blank', label + ' must be a non-blank URL')
  }
  let parsed
  try {
    parsed = new URL(endpoint)
  } catch {
    throw new ModelEgressError('endpoint-invalid', label + ' is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ModelEgressError('endpoint-scheme', label + ' must use http or https')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ModelEgressError('endpoint-credentials', label + ' must not carry credentials')
  }
  if (endpoint.trim().includes('?') || endpoint.trim().includes('#')) {
    throw new ModelEgressError('endpoint-query', label + ' must not carry a query or fragment')
  }
  if (egress === 'loopback' && !literalLoopback(parsed)) {
    throw new ModelEgressError(
      'non-loopback',
      label + ' must be a literal loopback address (127.0.0.1 or ::1) unless egress is remote',
    )
  }
  return parsed.href.replace(/\/+$/, '')
}

/**
 * Validate the name of the environment variable a credential is read from.
 * @param {unknown} apiKeyEnv
 * @param {string} label
 * @returns {string}
 * @throws {ModelEgressError} with credential-env-invalid.
 */
export function resolveKeyEnvName(apiKeyEnv, label = 'apiKeyEnv') {
  if (apiKeyEnv === undefined || apiKeyEnv === null) return ''
  if (typeof apiKeyEnv !== 'string') {
    throw new ModelEgressError('credential-env-invalid', label + ' must be a string')
  }
  const name = apiKeyEnv.trim()
  if (name === '') return ''
  if ([...name].length > MAX_KEY_ENV_CHARS || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new ModelEgressError(
      'credential-env-invalid',
      label + ' must name an environment variable (letters, digits and underscore)',
    )
  }
  return name
}

/**
 * Read the credential a route needs, at the moment a request is about to be sent.
 * @param {string} keyEnv
 * @param {{[key: string]: string|undefined}} [env]
 * @returns {string}
 * @throws {ModelEgressError} with credential-missing when the named variable is
 */
export function resolveCredential(keyEnv, env = process.env) {
  if (keyEnv === '' || keyEnv === undefined || keyEnv === null) return ''
  const value = env[keyEnv]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ModelEgressError(
      'credential-missing',
      'the configured credential is absent: environment variable ' + keyEnv + ' is not set',
    )
  }
  return value.trim()
}

/**
 * Replace every occurrence of a secret in one string.
 * @param {string} text - the string that may contain the secret.
 * @param {string} secret - the value to remove; "" is a no-op.
 * @returns {string} the redacted string.
 */
export function redactSecret(text, secret) {
  if (typeof text !== 'string') return text
  if (typeof secret !== 'string' || secret === '') return text
  return text.split(secret).join('***')
}

/**
 * Read one NAME: value entry out of DSH's secret store (`refs:` map).
 * @param {string} name - the credential name to look up.
 * @param {string} [file]
 * @returns {string|null}
 */
export function readDshCredential(name, file = join(homedir(), '.dsh', '.credentials.yaml')) {
  if (typeof name !== 'string' || name === '' || typeof file !== 'string' || file === '') {
    return null
  }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let inRefs = false
  for (const raw of text.split(/\r?\n/u)) {
    if (/^\S/u.test(raw)) {
      inRefs = /^refs:\s*$/u.test(raw)
      continue
    }
    if (!inRefs) continue
    const match = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/u.exec(raw)
    if (match === null || match[1] !== name) continue
    const value = match[2].trim().replace(/^["']|["']$/gu, '')
    return value === '' ? null : value
  }
  return null
}

function mergeNoProxy(noProxyLower, noProxyUpper) {
  const seen = new Set()
  const parts = []
  for (const existing of [noProxyLower, noProxyUpper]) {
    if (typeof existing !== 'string' || existing.trim() === '') continue
    for (const raw of existing.split(',')) {
      const trimmed = raw.trim()
      if (trimmed !== '' && !seen.has(trimmed)) {
        seen.add(trimmed)
        parts.push(trimmed)
      }
    }
  }
  for (const item of LOOPBACK_NO_PROXY) {
    if (!seen.has(item)) {
      seen.add(item)
      parts.push(item)
    }
  }
  return parts.join(',')
}

/**
 * Resolve runtime environment variables for Node HTTP(S) proxy and Windows CA
 * @param {{[key: string]: string|undefined}} [env]
 * @param {{platform?: string}} [options]
 * @returns {{[key: string]: string|undefined}}
 */
export function resolveProxyEnv(env = process.env, options = {}) {
  const platform = options.platform ?? process.platform
  /** @type {{[key: string]: string|undefined}} */
  const out = { ...(env ?? {}) }
  if (typeof out.NODE_USE_ENV_PROXY !== 'string' || out.NODE_USE_ENV_PROXY.trim() === '') {
    out.NODE_USE_ENV_PROXY = '1'
  }
  if (
    platform === 'win32' &&
    (typeof out.NODE_USE_SYSTEM_CA !== 'string' || out.NODE_USE_SYSTEM_CA.trim() === '')
  ) {
    out.NODE_USE_SYSTEM_CA = '1'
  }
  const merged = mergeNoProxy(out.no_proxy, out.NO_PROXY)
  out.NO_PROXY = merged
  out.no_proxy = merged
  return out
}
