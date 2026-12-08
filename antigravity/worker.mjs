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

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(worker): ${message}\n`)

/**
 * Drain due Antigravity capture/distillation jobs once (waiting through
 * debounce/retry windows within bounded `maxWaitMs`) under a single-flight lock.
 *
 * @param {object} [options] - worker configuration and test seams.
 * @param {string} [options.dshHome] - `$DSH_HOME` directory.
 * @param {string} [options.dataRoot] - private plugin data root.
 * @param {string} [options.profile] - explicit DSH profile name.
 * @param {string} [options.home] - user home directory override.
 * @param {Record<string, string|undefined>} [options.env] - base environment override.
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @param {() => number} [options.now] - clock seam (epoch ms).
 * @param {number} [options.debounceMs] - optional debounce override for queue pass.
 * @param {number} [options.maxPasses] - maximum passes in one worker run.
 * @param {number} [options.maxWaitMs] - maximum wait budget across passes.
 * @returns {Promise<{ran: boolean, reason?: string, completed: number, failed: number, passes: number}>} drain outcome.
 */
export async function drainAntigravityQueue(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const lockPath = join(dataRoot, 'antigravity', 'worker.lock')

  const releaseLock = await tryAcquirePidLock(lockPath, { now: options.now })
  if (releaseLock === null) {
    return { ran: false, reason: 'busy', completed: 0, failed: 0, passes: 0 }
  }

  /** @type {any} */
  let services = null
  try {
    const loaded = await loadEffectiveConfig({
      dshHome,
      dataRoot,
      profile: options.profile,
    })
    if (!loaded.valid || loaded.config === null) {
      return { ran: false, reason: 'config-invalid', completed: 0, failed: 0, passes: 0 }
    }
    const config = loaded.config
    if (config.enabled === false || config.autoCapture === false) {
      return { ran: false, reason: 'disabled', completed: 0, failed: 0, passes: 0 }
    }

    const llm = buildDistillRoute(config, {
      dshHome,
      home,
      env: options.env,
      readCredential: options.readCredential,
    })
    if (llm === null) {
      return { ran: false, reason: 'no-route', completed: 0, failed: 0, passes: 0 }
    }

    applyRetrievalCredentialEnv(config, {
      dshHome,
      home,
      readCredential: options.readCredential,
    })

    let sink = null
    try {
      sink = openDiagnosticJournal({ dataRoot, config })
    } catch {
      // Optional journal.
    }
    const diagnostics = createDiagnostics({ logger: { info: warn }, sink })
    services = createMemoryServices({
      config,
      dataRoot,
      home,
      diagnostics,
    })

    const clock = typeof options.now === 'function' ? options.now : Date.now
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
      now: clock,
      warn,
      getPass: async () => ({
        config,
        queueRoot,
        dataRoot,
        home,
        diagnostics,
        services,
        llm,
      }),
    })
  } finally {
    await services?.close?.().catch(() => {})
    await releaseLock()
  }
}

/**
 * Wake a detached Antigravity queue worker process when HTTP distillation is
 * configured (`config.distill.transport === 'http'`). Never throws or blocks.
 *
 * @param {object} [options] - runtime paths, config, and spawn test seam.
 * @param {string} [options.dshHome] - explicit `$DSH_HOME` directory.
 * @param {string} [options.dataRoot] - explicit data root directory.
 * @param {string} [options.home] - user home directory override.
 * @param {string} [options.profile] - explicit DSH profile name.
 * @param {object} [options.config] - already loaded effective config.
 * @param {Record<string, string|undefined>} [options.env] - base environment override.
 * @param {(name: string, file?: string) => string|null} [options.readCredential] - credential reader seam.
 * @param {typeof spawn} [options.spawnImpl] - child process spawn test seam.
 * @returns {boolean} true if a detached worker process was spawned.
 */
export function wakeQueueWorker(options = {}) {
  const config = /** @type {any} */ (options.config)
  if (config?.enabled === false || config?.autoCapture === false) return false
  if (config?.distill?.transport !== 'http') return false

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
  if (typeof options.profile === 'string' && options.profile.trim() !== '') {
    args.push('--profile', options.profile.trim())
  }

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
    const flag = argv[i]
    const value = argv[i + 1]
    if (value === undefined) continue
    if (flag === '--dsh-home') {
      opts.dshHome = value
      i += 1
    } else if (flag === '--data-root') {
      opts.dataRoot = value
      i += 1
    } else if (flag === '--home') {
      opts.home = value
      i += 1
    } else if (flag === '--profile') {
      opts.profile = value
      i += 1
    }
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

if (isMainEntry()) {
  await drainAntigravityQueue(parseCliArgs(process.argv.slice(2)))
}
