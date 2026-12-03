// @ts-check
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createHttpLlmRoute } from '../lib/model-transport.js'
import { readDshCredential } from '../tools/embed-gateway/launch.mjs'

import { resolveDshHome } from './config-store.mjs'

const LOOPBACK_NO_PROXY = Object.freeze(['127.0.0.1', '::1', '[::1]', 'localhost'])

function mergeNoProxy(existing) {
  const seen = new Set()
  const parts = []
  if (typeof existing === 'string' && existing.trim() !== '') {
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

function readCredentialFromDsh(name, credPath, readCredential) {
  const reader = typeof readCredential === 'function' ? readCredential : readDshCredential
  const value = reader(name, credPath)
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/**
 * Resolve runtime environment variables for Antigravity model routes (`distill`
 * and `retrievalProvider`), reading missing `apiKeyEnv` entries from
 * `$DSH_HOME/.credentials.yaml` (`refs:`) and keeping loopback traffic out of
 * system HTTP proxies.
 *
 * Never mutates configuration files and never prints or logs secret values.
 *
 * @param {object|null|undefined} config - validated obsidian-mem config.
 * @param {object} [options] - resolution overrides and test seams.
 * @param {string} [options.dshHome] - explicit `$DSH_HOME` directory.
 * @param {string} [options.home] - user home directory override.
 * @param {Record<string, string|undefined>} [options.env] - base environment.
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {Record<string, string|undefined>} resolved environment dictionary.
 */
export function resolveModelEnvironment(config, options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const credPath = join(dshHome, '.credentials.yaml')
  const out = { ...(options.env ?? process.env) }

  out.NODE_USE_ENV_PROXY ??= '1'
  const mergedNoProxy = mergeNoProxy(out.no_proxy ?? out.NO_PROXY)
  out.NO_PROXY = mergedNoProxy
  out.no_proxy = mergedNoProxy

  const keyNames = [config?.distill?.apiKeyEnv, config?.retrievalProvider?.apiKeyEnv]
  for (const keyName of keyNames) {
    if (typeof keyName !== 'string' || keyName.trim() === '') continue
    const clean = keyName.trim()
    const current = out[clean]
    if (typeof current === 'string' && current.trim() !== '') continue
    const secret = readCredentialFromDsh(clean, credPath, options.readCredential)
    if (secret !== null) out[clean] = secret
  }

  return out
}

/**
 * Populate missing in-process retrieval credentials and loopback `NO_PROXY`
 * entries from `$DSH_HOME/.credentials.yaml` so `lib/retrieval-provider.js`
 * works in Antigravity MCP & hook child processes.
 *
 * @param {object|null|undefined} config - validated obsidian-mem config.
 * @param {object} [options] - resolution overrides and test seams.
 * @param {string} [options.dshHome] - explicit `$DSH_HOME` directory.
 * @param {string} [options.home] - user home directory override.
 * @param {Record<string, string|undefined>} [options.targetEnv] - mutable env object (defaults to `process.env`).
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {Record<string, string|undefined>} mutated `targetEnv`.
 */
export function applyRetrievalCredentialEnv(config, options = {}) {
  const target = options.targetEnv ?? process.env
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const credPath = join(dshHome, '.credentials.yaml')

  const mergedNoProxy = mergeNoProxy(target.no_proxy ?? target.NO_PROXY)
  target.NO_PROXY = mergedNoProxy
  target.no_proxy = mergedNoProxy
  target.NODE_USE_ENV_PROXY ??= '1'

  const keyName = config?.retrievalProvider?.apiKeyEnv
  if (typeof keyName === 'string' && keyName.trim() !== '') {
    const clean = keyName.trim()
    const current = target[clean]
    if (typeof current !== 'string' || current.trim() === '') {
      const secret = readCredentialFromDsh(clean, credPath, options.readCredential)
      if (secret !== null) target[clean] = secret
    }
  }
  return target
}

/**
 * Build an HTTP distillation/auto-review LLM route backed by resolved DSH
 * credentials (`process.env` first, then `$DSH_HOME/.credentials.yaml`).
 *
 * @param {object|null|undefined} config - validated obsidian-mem config.
 * @param {object} [options] - credential resolution options.
 * @param {string} [options.dshHome] - explicit `$DSH_HOME` directory.
 * @param {string} [options.home] - user home directory override.
 * @param {Record<string, string|undefined>} [options.env] - base environment override.
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @returns {object|null} LLM route `{ stream, endpoint, model, provider, egress, apiStyle }`, or `null`.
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
