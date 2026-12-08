// @ts-check
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  launchDetachedWorker,
  recoverPending,
  runWorkerDrainLoop,
} from '../adapters/worker-runtime.mjs'
import { withVaultLock } from '../lib/transaction.js'
import { distillRoute, openMemory, readSettings } from './runtime.mjs'

/**
 * Wake a detached Codex queue worker process when HTTP distillation runs.
 *
 * @param {string} cwd - workspace working directory.
 * @returns {boolean} true if spawned.
 */
export function wakeWorker(cwd) {
  return launchDetachedWorker({
    scriptPath: fileURLToPath(import.meta.url),
    args: [cwd],
  })
}

/**
 * Drain queued Codex capture jobs for one bound workspace under vault and worker locks.
 *
 * @param {string} cwd - workspace working directory.
 * @returns {Promise<void>} resolves when the queue settles.
 */
export async function drainQueue(cwd) {
  let memory = openMemory({ cwd })
  try {
    const binding = await memory.bindingFor()
    if (binding.kind !== 'bound' || !memory.config.enabled) return
    const queueHome = memory.queueHome
    const startedAt = new Map()
    await withVaultLock(
      binding,
      async () => {
        await withVaultLock(binding, () => recoverPending({ queueRoot: memory.queueRoot }), {
          dataRoot: queueHome,
          home: memory.home,
        })
        let version = JSON.stringify(readSettings(memory.dataRoot))
        await runWorkerDrainLoop({
          startedAt,
          maxIdleEmptyPasses: 1,
          emptyDelayMs: 1000,
          minDelayMs: 100,
          maxDelayMs: 5000,
          getPass: async () => {
            const { config, queueRoot, services, dataRoot, home, diagnostics } = memory
            if (
              memory.queueHome !== queueHome ||
              !config.enabled ||
              config.distill.transport !== 'http'
            ) {
              return null
            }
            return {
              config,
              queueRoot,
              dataRoot,
              home,
              diagnostics,
              services,
              llm: distillRoute(memory),
            }
          },
          onAfterPass: async () => {
            const raw = readSettings(memory.dataRoot)
            const nextVersion = JSON.stringify(raw)
            if (nextVersion !== version) {
              const previous = memory
              memory = openMemory({ cwd, raw })
              version = nextVersion
              await previous.services.close()
            }
          },
        })
      },
      { dataRoot: join(queueHome, 'worker'), lockTimeoutMs: 0, home: memory.home },
    )
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== 'lock-timeout') throw error
  } finally {
    await memory.services.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await drainQueue(process.argv[2])
}
