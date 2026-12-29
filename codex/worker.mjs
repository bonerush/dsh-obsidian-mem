// @ts-check
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isMainEntry } from '../adapters/panel-shell.mjs'
import {
  launchDetachedWorker,
  recoverPending,
  runWorkerDrainLoop,
} from '../adapters/worker-runtime.mjs'
import { resolveDataRoot } from '../lib/paths.js'
import { readPendingJobs } from '../lib/pending.js'
import { isUuidV4 } from '../lib/pointer.js'
import { withVaultLock } from '../lib/transaction.js'
import { distillRoute, openMemory, readSettings } from './runtime.mjs'
import { hookEnabled } from './settings.mjs'

/**
 * Existing callers may pass cwd. Never put it on the detached command line.
 * @type {(cwd?: string) => boolean}
 */
export const wakeWorker = () => launchDetachedWorker({ scriptPath: fileURLToPath(import.meta.url) })

/** Drain this adapter's vault queue independently of the directory waking it. */
export async function drainQueue(cwd) {
  const initial = readSettings(resolveDataRoot())
  let memory = openMemory({ cwd, raw: initial })
  let version = JSON.stringify(initial)
  try {
    if (!memory.config.enabled || !memory.config.autoCapture || !(await hookEnabled('stop'))) return
    // Only the vault identity matters for these two locks. Each job must
    // independently prove its own target before processing.
    const { jobs } = await readPendingJobs(memory.queueRoot)
    const first = jobs.find((job) => job.target?.kind === 'library' || isUuidV4(job.projectId))
    if (!first) return
    const binding = {
      kind: first.target?.kind === 'library' ? 'library' : 'bound',
      projectId: first.projectId,
      areaId: first.areaId,
      vaultRoot: memory.config.vaultPath,
    }
    const queueHome = memory.queueHome
    const startedAt = new Map()
    await withVaultLock(
      binding,
      async () => {
        await withVaultLock(binding, () => recoverPending({ queueRoot: memory.queueRoot }), {
          dataRoot: queueHome,
          home: memory.home,
        })
        await runWorkerDrainLoop({
          startedAt,
          maxIdleEmptyPasses: 1,
          emptyDelayMs: 1000,
          minDelayMs: 100,
          maxDelayMs: 5000,
          // A pass can contain many jobs. A pause or route change cannot
          // wait until the next pass to invalidate this settings snapshot.
          captureAllowed: async () => {
            try {
              return (
                (await hookEnabled('stop')) &&
                JSON.stringify(readSettings(memory.dataRoot)) === version
              )
            } catch {
              return false
            }
          },
          getPass: async () => {
            const { config, queueRoot, services, dataRoot, home, diagnostics } = memory
            if (
              memory.queueHome !== queueHome ||
              !config.enabled ||
              !config.autoCapture ||
              !(await hookEnabled('stop')) ||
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

if (isMainEntry(import.meta.url)) {
  await drainQueue(process.argv[2])
}
