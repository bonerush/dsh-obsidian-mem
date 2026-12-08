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
  const out = resolveProxyEnv(options.env ?? process.env)

  for (const keyName of [config?.distill?.apiKeyEnv, config?.retrievalProvider?.apiKeyEnv]) {
    populateCredential(out, keyName, credPath, options.readCredential)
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
