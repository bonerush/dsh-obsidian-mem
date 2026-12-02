import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { processQueue, recoverPending } from '../lib/capture.js'
import { autoReviewPendingProposals } from '../lib/curation-auto.js'
import { withVaultLock } from '../lib/transaction.js'
import { distillRoute, openMemory, readSettings } from './runtime.mjs'

export function wakeWorker(cwd) {
  // Preserve the host's network routing and Windows trust store for the model
  // process. Node otherwise ignores the HTTP(S)_PROXY environment by default.
  const flags = []
  if (
    process.allowedNodeEnvironmentFlags.has('--use-env-proxy') &&
    process.env.NODE_USE_ENV_PROXY !== '0'
  )
    flags.push('--use-env-proxy')
  if (
    process.platform === 'win32' &&
    process.allowedNodeEnvironmentFlags.has('--use-system-ca') &&
    process.env.NODE_USE_SYSTEM_CA !== '0'
  )
    flags.push('--use-system-ca')
  const noProxy = [
    process.env.no_proxy ?? process.env.NO_PROXY,
    '127.0.0.1',
    '::1',
    '[::1]',
    'localhost',
  ]
    .filter(Boolean)
    .join(',')
  const child = spawn(process.execPath, [...flags, fileURLToPath(import.meta.url), cwd], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, NO_PROXY: noProxy, no_proxy: noProxy },
  })
  child.on('error', () => {})
  child.unref()
}

export async function drainQueue(cwd) {
  let memory = openMemory({ cwd })
  try {
    const binding = await memory.bindingFor()
    if (binding.kind !== 'bound' || !memory.config.enabled) return
    const queueHome = memory.queueHome
    await withVaultLock(
      binding,
      async () => {
        await withVaultLock(binding, () => recoverPending({ queueRoot: memory.queueRoot }), {
          dataRoot: queueHome,
          home: memory.home,
        })
        let empty = false
        let version = JSON.stringify(readSettings(memory.dataRoot))
        while (true) {
          const { config, queueRoot, services, dataRoot, home, diagnostics } = memory
          if (
            memory.queueHome !== queueHome ||
            !config.enabled ||
            config.distill.transport !== 'http'
          )
            return
          const curation = new Map()
          const llm = distillRoute(memory)
          const pass = await processQueue({
            queueRoot,
            config,
            dataRoot,
            home,
            diagnostics,
            llm,
            index: (project) => services.indexForBinding(project),
            onCurationCompleted: (project, changedPaths) => {
              if (config.autoCurate) {
                const entry = curation.get(project.projectId) ?? { project, paths: new Set() }
                for (const path of changedPaths) entry.paths.add(path)
                curation.set(project.projectId, entry)
              }
            },
          })
          for (const { project, paths } of curation.values()) {
            try {
              const result = await services.curateForBinding(project, { changedPaths: [...paths] })
              if (result?.status === 'scanned' && config.autoReview) {
                await autoReviewPendingProposals({
                  binding: project,
                  dataRoot,
                  home,
                  config,
                  llm,
                  diagnostics,
                })
              }
            } catch {
              // The note is already committed and remains available to the next curation pass.
            }
          }
          if (pass.nextDueAt === null && empty) return
          empty = pass.nextDueAt === null
          await delay(empty ? 1000 : Math.max(100, Math.min(5000, pass.nextDueAt - Date.now())))
          const raw = readSettings(dataRoot)
          const nextVersion = JSON.stringify(raw)
          if (nextVersion !== version) {
            const previous = memory
            memory = openMemory({ cwd, raw })
            version = nextVersion
            await previous.services.close()
          }
        }
      },
      { dataRoot: join(queueHome, 'worker'), lockTimeoutMs: 0, home: memory.home },
    )
  } catch (error) {
    if (error?.code !== 'lock-timeout') throw error
  } finally {
    await memory.services.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await drainQueue(process.argv[2])
}
