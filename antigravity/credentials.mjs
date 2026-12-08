// @ts-check
import { homedir } from 'node:os'
import { join } from 'node:path'

import { readDshCredential, resolveProxyEnv } from '../lib/model-egress.js'
import { createHttpLlmRoute } from '../lib/model-transport.js'

import { resolveDshHome } from './config-store.mjs'

function readCredentialFromDsh(name, credPath, readCredential) {
  const reader = typeof readCredential === 'function' ? readCredential : readDshCredential
  const value = reader(name, credPath)
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function populateCredential(env, keyName, credPath, readCredential) {
  if (typeof keyName !== 'string' || keyName.trim() === '') return
  const clean = keyName.trim()
  const current = env[clean]
  if (typeof current === 'string' && current.trim() !== '') return
  const secret = readCredentialFromDsh(clean, credPath, readCredential)
  if (secret !== null) env[clean] = secret
}

const credPathFor = (options = {}) => {
  const home = options.home ?? homedir()
  return join(resolveDshHome(options.dshHome, home), '.credentials.yaml')
}

/**
 * @param {object|null|undefined} config
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {string} [options.home]
 * @param {Record<string, string|undefined>} [options.env]
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {Record<string, string|undefined>}
 */
export function resolveModelEnvironment(config, options = {}) {
  const credPath = credPathFor(options)
  const out = resolveProxyEnv(options.env ?? process.env)
  for (const keyName of [config?.distill?.apiKeyEnv, config?.retrievalProvider?.apiKeyEnv]) {
    populateCredential(out, keyName, credPath, options.readCredential)
  }
  return out
}

/**
 * @param {object|null|undefined} config
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {string} [options.home]
 * @param {Record<string, string|undefined>} [options.targetEnv]
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {Record<string, string|undefined>}
 */
export function applyRetrievalCredentialEnv(config, options = {}) {
  const target = options.targetEnv ?? process.env
  const credPath = credPathFor(options)
  const proxyEnv = resolveProxyEnv(target)
  target.NO_PROXY = proxyEnv.NO_PROXY
  target.no_proxy = proxyEnv.no_proxy
  target.NODE_USE_ENV_PROXY = proxyEnv.NODE_USE_ENV_PROXY
  if (proxyEnv.NODE_USE_SYSTEM_CA !== undefined) {
    target.NODE_USE_SYSTEM_CA = proxyEnv.NODE_USE_SYSTEM_CA
  }
  populateCredential(target, config?.retrievalProvider?.apiKeyEnv, credPath, options.readCredential)
  return target
}

/**
 * @param {object|null|undefined} config
 * @param {object} [options] - credential resolution options.
 * @param {string} [options.dshHome]
 * @param {string} [options.home]
 * @param {Record<string, string|undefined>} [options.env]
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {object|null}
 */
export function buildDistillRoute(config, options = {}) {
  if (config?.distill?.transport !== 'http') return null
  const env = resolveModelEnvironment(config, options)
  return createHttpLlmRoute({
    endpoint: config.distill.endpoint,
    egress: config.distill.egress,
    apiStyle: config.distill.apiStyle,
    apiKeyEnv: config.distill.apiKeyEnv,
    model: config.distill.model,
    provider: config.distill.provider,
    timeoutMs: config.distill.timeoutMs,
    env,
  })
}
