#!/usr/bin/env node
// @ts-check
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  launchDetachedWorker,
  recoverPending,
  runWorkerDrainLoop,
  tryAcquirePidLock,
} from '../adapters/worker-runtime.mjs'
import { createDiagnostics } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { resolveDataRoot } from '../lib/paths.js'
import { queueRootFor } from '../lib/pending.js'
import { createMemoryServices } from '../lib/services.js'

import { loadEffectiveConfig, resolveDshHome } from './config-store.mjs'
import {
  applyRetrievalCredentialEnv,
  buildDistillRoute,
  resolveModelEnvironment,
} from './credentials.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER_SCRIPT = join(HERE, 'worker.mjs')
const DEFAULT_MAX_PASSES = 12
const DEFAULT_MAX_WAIT_MS = 90_000
const CLI_FLAGS = /** @type {Record<string, string>} */ ({
  '--dsh-home': 'dshHome',
  '--data-root': 'dataRoot',
  '--home': 'home',
  '--profile': 'profile',
})

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(worker): ${message}\n`)

/**
 * Drain due Antigravity capture/distillation jobs once under a single-flight PID lock.
 *
 * @param {object} [options]
 * @returns {Promise<{ran: boolean, reason?: string, completed: number, failed: number, passes: number}>}
 */
export async function drainAntigravityQueue(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const releaseLock = await tryAcquirePidLock(join(dataRoot, 'antigravity', 'worker.lock'), {
    now: options.now,
  })
  const skipped = (reason) => ({ ran: false, reason, completed: 0, failed: 0, passes: 0 })
  if (releaseLock === null) return skipped('busy')

  /** @type {any} */
  let services = null
  try {
    const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
    if (!loaded.valid || loaded.config === null) return skipped('config-invalid')
    const config = loaded.config
    if (config.enabled === false || config.autoCapture === false) return skipped('disabled')
    const llm = buildDistillRoute(config, {
      dshHome,
      home,
      env: options.env,
      readCredential: options.readCredential,
    })
    if (llm === null) return skipped('no-route')

    applyRetrievalCredentialEnv(config, { dshHome, home, readCredential: options.readCredential })
    let sink = null
    try {
      sink = openDiagnosticJournal({ dataRoot, config })
    } catch {
      // Optional journal.
    }
    const diagnostics = createDiagnostics({ logger: { info: warn }, sink })
    services = createMemoryServices({ config, dataRoot, home, diagnostics })

    const queueRoot = queueRootFor(dataRoot)
    const maxPasses =
      Number.isInteger(options.maxPasses) && /** @type {number} */ (options.maxPasses) > 0
        ? /** @type {number} */ (options.maxPasses)
        : DEFAULT_MAX_PASSES
    const maxWaitMs =
      Number.isInteger(options.maxWaitMs) && /** @type {number} */ (options.maxWaitMs) >= 0
        ? /** @type {number} */ (options.maxWaitMs)
        : DEFAULT_MAX_WAIT_MS

    await recoverPending({ queueRoot, warn }).catch(() => {})
    return await runWorkerDrainLoop({
      maxPasses,
      maxWaitMs,
      maxIdleEmptyPasses: 0,
      minDelayMs: 25,
      maxDelayMs: maxWaitMs,
      debounceMs: options.debounceMs,
      now: typeof options.now === 'function' ? options.now : Date.now,
      warn,
      getPass: async () => ({ config, queueRoot, dataRoot, home, diagnostics, services, llm }),
    })
  } finally {
    await services?.close?.().catch(() => {})
    await releaseLock()
  }
}

/**
 * Wake a detached Antigravity queue worker when `config.distill.transport === 'http'`.
 *
 * @param {object} [options]
 * @returns {boolean}
 */
export function wakeQueueWorker(options = {}) {
  const config = /** @type {any} */ (options.config)
  if (
    config?.enabled === false ||
    config?.autoCapture === false ||
    config?.distill?.transport !== 'http'
  )
    return false
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const env = resolveModelEnvironment(config, {
    dshHome,
    home,
    env: options.env,
    readCredential: options.readCredential,
  })
  const args = ['--dsh-home', dshHome, '--data-root', dataRoot, '--home', home]
  if (typeof options.profile === 'string' && options.profile.trim() !== '')
    args.push('--profile', options.profile.trim())
  return launchDetachedWorker({
    scriptPath: WORKER_SCRIPT,
    args,
    env,
    spawnImpl: options.spawnImpl ?? spawn,
  })
}

function parseCliArgs(argv) {
  /** @type {Record<string, string>} */
  const opts = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = CLI_FLAGS[argv[i]]
    if (key !== undefined && argv[i + 1] !== undefined) opts[key] = argv[++i]
  }
  return opts
}

function isMainEntry() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}

if (isMainEntry()) await drainAntigravityQueue(parseCliArgs(process.argv.slice(2)))
