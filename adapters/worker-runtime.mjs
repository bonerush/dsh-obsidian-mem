// @ts-check
// Shared detached queue worker launcher, stale-aware PID lock guard, and
// bounded capture/curation/review drain loop shared by `codex/worker.mjs` and
// `antigravity/worker.mjs`.
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'

import { processQueue, recoverPending } from '../lib/capture.js'
import { createAutoCurationRunner } from '../lib/curation-runner.js'
import { resolveProxyEnv } from '../lib/model-egress.js'

const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

/**
 * Spawn a detached Node queue worker preserving host proxy and Windows CA trust flags.
 *
 * @param {{
 *   scriptPath: string,
 *   args?: string[],
 *   env?: NodeJS.ProcessEnv | Record<string, string|undefined>,
 *   spawnImpl?: typeof spawn,
 * }} options - script entrypoint, CLI args, environment, and test spawn seam.
 * @returns {boolean} true if spawn succeeded without throwing synchronously.
 */
export function launchDetachedWorker({
  scriptPath,
  args = [],
  env = process.env,
  spawnImpl = spawn,
}) {
  const effectiveEnv = resolveProxyEnv(env)
  /** @type {string[]} */
  const flags = []
  if (
    process.allowedNodeEnvironmentFlags.has('--use-env-proxy') &&
    effectiveEnv.NODE_USE_ENV_PROXY !== '0'
  ) {
    flags.push('--use-env-proxy')
  }
  if (
    process.platform === 'win32' &&
    process.allowedNodeEnvironmentFlags.has('--use-system-ca') &&
    effectiveEnv.NODE_USE_SYSTEM_CA !== '0'
  ) {
    flags.push('--use-system-ca')
  }

  try {
    const child = spawnImpl(process.execPath, [...flags, scriptPath, ...args], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: /** @type {NodeJS.ProcessEnv} */ (effectiveEnv),
    })
    child?.on?.('error', () => {})
    child?.unref?.()
    return true
  } catch {
    return false
  }
}

/**
 * Check whether an OS PID is currently alive (treats `EPERM` as alive).
 *
 * @param {number} pid - process id.
 * @returns {boolean} true when alive or owned by another user.
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'EPERM'
  }
}

/**
 * Acquire a single-flight PID lock file atomically, reclaiming dead/stale locks once.
 *
 * @param {string} lockPath - lock file path.
 * @param {{ staleMs?: number, now?: () => number }} [options] - expiration and clock options.
 * @returns {Promise<(() => Promise<void>)|null>} release callback, or `null` when busy.
 */
export async function tryAcquirePidLock(
  lockPath,
  { staleMs = DEFAULT_STALE_LOCK_MS, now = Date.now } = {},
) {
  await fs.mkdir(dirname(lockPath), { recursive: true })
  const body = JSON.stringify({ pid: process.pid, startedAt: now() })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600)
      await handle.writeFile(body, 'utf8')
      await handle.close()
      return async () => {
        await fs.rm(lockPath, { force: true }).catch(() => {})
      }
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
      try {
        const raw = await fs.readFile(lockPath, 'utf8')
        const parsed = JSON.parse(raw)
        const pid = Number(parsed?.pid)
        const startedAt = Number(parsed?.startedAt)
        const expired = Number.isFinite(startedAt) && now() - startedAt > staleMs
        if (!expired && isProcessAlive(pid)) {
          return null
        }
      } catch {
        // Corrupt or truncated lock payload is treated as stale.
      }
      if (attempt === 0) {
        await fs.rm(lockPath, { force: true }).catch(() => {})
      }
    }
  }
  return null
}

/**
 * Re-export {@link recoverPending} so worker entrypoints do not reach into `lib/capture.js` twice.
 */
export { recoverPending }

/**
 * Drain queued distillation jobs across one or more bounded passes, batching
 * per-project curation + awaited cooldown-gated automatic review via
 * {@link createAutoCurationRunner}.
 *
 * @param {{
 *   getPass: (passIndex: number) => Promise<{
 *     config: any,
 *     queueRoot: string,
 *     dataRoot: string,
 *     home: string,
 *     diagnostics?: any,
 *     services: Record<string, any>,
 *     llm: any,
 *   }|null>,
 *   startedAt?: Map<string, number>,
 *   maxPasses?: number,
 *   maxWaitMs?: number,
 *   maxIdleEmptyPasses?: number,
 *   emptyDelayMs?: number,
 *   minDelayMs?: number,
 *   maxDelayMs?: number,
 *   debounceMs?: number,
 *   now?: () => number,
 *   warn?: (message: string) => void,
 *   onAfterPass?: () => Promise<void>,
 * }} options - pass resolver, wait ceilings, and reload hook.
 * @returns {Promise<{ran: true, completed: number, failed: number, passes: number}>} summary counts.
 */
export async function runWorkerDrainLoop(options) {
  const {
    getPass,
    startedAt = new Map(),
    maxPasses = Infinity,
    maxWaitMs = Infinity,
    maxIdleEmptyPasses = 0,
    emptyDelayMs = 1000,
    minDelayMs = 25,
    maxDelayMs = 5000,
    debounceMs,
    now = Date.now,
    warn,
    onAfterPass,
  } = options

  const loopStartedAt = now()
  let completed = 0
  let failed = 0
  let passes = 0
  let idleEmptyPasses = 0
  const processPending = /** @type {(opts: Record<string, any>) => Promise<any>} */ (processQueue)

  for (let passIndex = 0; passIndex < maxPasses; passIndex += 1) {
    const ctx = await getPass(passIndex)
    if (ctx === null) break
    const { config, queueRoot, dataRoot, home, diagnostics, services, llm } = ctx

    /** @type {Map<string, { project: any, paths: Set<string>, context: any }>} */
    const curationBatch = new Map()
    const onCurationCompleted =
      config.autoCurate !== false
        ? (project, changedPaths, context) => {
            const key = project.projectId
            const entry = curationBatch.get(key) ?? {
              project,
              paths: new Set(),
              context,
            }
            for (const item of changedPaths ?? []) entry.paths.add(item)
            if (context !== undefined) entry.context = context
            curationBatch.set(key, entry)
          }
        : undefined

    passes += 1
    const pass = await processPending({
      queueRoot,
      dataRoot,
      config,
      llm,
      index: (binding) => services.indexForBinding(binding),
      home,
      now,
      ...(warn ? { warn } : {}),
      diagnostics,
      ...(debounceMs !== undefined ? { debounceMs } : {}),
      ...(onCurationCompleted ? { onCurationCompleted } : {}),
    })
    completed += pass.completed ?? 0
    failed += pass.failed ?? 0

    if (curationBatch.size > 0) {
      const curationRunner = createAutoCurationRunner({
        config,
        dataRoot,
        services,
        diagnostics,
        getLlm: () => llm,
        now,
        startedAt,
        awaitReview: true,
      })
      for (const item of curationBatch.values()) {
        await curationRunner.curateChanged(item.project, [...item.paths], item.context)
      }
    }

    if (pass.nextDueAt === null) {
      if (idleEmptyPasses >= maxIdleEmptyPasses) break
      idleEmptyPasses += 1
    } else {
      idleEmptyPasses = 0
    }

    let waitMs =
      pass.nextDueAt === null
        ? emptyDelayMs
        : Math.max(
            minDelayMs,
            Math.min(maxDelayMs, pass.nextDueAt - now() + (minDelayMs === 25 ? 25 : 0)),
          )
    if (Number.isFinite(maxWaitMs)) {
      const remaining = maxWaitMs - (now() - loopStartedAt)
      if (remaining <= 0) break
      waitMs = Math.min(waitMs, remaining)
    }

    await sleep(waitMs)
    if (typeof onAfterPass === 'function') {
      await onAfterPass()
    }
  }

  return { ran: true, completed, failed, passes }
}
