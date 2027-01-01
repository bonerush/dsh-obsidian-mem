// @ts-check

import { homedir } from 'node:os'

import { syncBundledSkill } from './assets.js'
import { buildBrief } from './brief.js'
import { Config, validateConfig } from './config.js'
import { resolveCaptureBinding } from './context-capture.js'
import { createAutoCurationRunner } from './curation-runner.js'
import { createHttpLlmRoute } from './model-transport.js'
import { readCurationView } from './curation-view.js'
import { createDiagnostics, recordDiagnostic } from './debug.js'
import { openSafeDiagnosticJournal } from './diagnostic-journal.js'
import { createGraphActivity, noteTouchFromToolCall } from './graph-activity.js'
import { registerGraphRoute } from './graph-route.js'
import { registerPanelRoute } from './panel-route.js'
import { registerSettingsRoute } from './settings-route.js'
import { registerHooks } from './hooks.js'
import { weeklyLintHint } from './lint.js'
import { queueRootFor } from './pending.js'
import { expandHomePath, resolveDataRoot } from './paths.js'
import { learningHooks } from './recall-learning.js'
import { resolveScope } from './search.js'
import { createMemoryServices, registerTools } from './tools.js'
import { resolveBinding } from './vault.js'

export { Config }

export const name = 'obsidian-mem'
export const inject = ['tools']
export const PACKAGE_NAME = 'dsh-obsidian-mem'
const autoReviewStartedAt = new Map()

/** @param {object} ctx @param {unknown} raw @returns {Function|undefined} */
export function apply(ctx, raw) {
  const config = validateConfig(raw)
  if (!config.enabled) return
  const dataRoot = resolveDataRoot()
  const home = homedir()
  const vaultRoot = expandHomePath(config.vaultPath, home)
  const sink = openSafeDiagnosticJournal({ dataRoot, config })
  const diagnostics = createDiagnostics({ logger: ctx?.logger?.('obsidian-mem'), sink })
  const graphActivity = createGraphActivity()
  let queueWorker = null
  /** @type {any} */
  let services = null
  const curation = createAutoCurationRunner({
    config,
    dataRoot,
    getServices: () => services,
    diagnostics,
    getLlm: () => modelRoute ?? ctx.get('llm'),
    startedAt: autoReviewStartedAt,
  })
  const modelRoute =
    config.distill.transport === 'http'
      ? createHttpLlmRoute({
          endpoint: config.distill.endpoint,
          egress: config.distill.egress,
          apiStyle: config.distill.apiStyle,
          apiKeyEnv: config.distill.apiKeyEnv,
          model: config.distill.model,
          provider: config.distill.provider,
          timeoutMs: config.distill.timeoutMs,
        })
      : null
  services = createMemoryServices({
    config,
    dataRoot,
    home,
    diagnostics,
    kickQueueWorker: () => queueWorker?.kick(),
    onCurationHint: curation.curateChanged,
    onAccess: (sessionId, paths, kind) => graphActivity.record(sessionId, paths, kind),
  })
  registerTools(ctx, services)
  const disposers = registerHooks(ctx, {
    ...learningHooks({ config, dataRoot, home }),
    diagnostics,
    resolveBinding: (cwd) =>
      resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home }),
    selectionFor: services.selectionFor,
    contextBrief: services.brief,
    resolveCaptureBinding: (cwd, details) =>
      resolveCaptureBinding({
        ...details,
        cwd,
        vaultRoot: config.vaultPath,
        dataRoot,
        home,
        resolveBinding: (working) =>
          resolveBinding({ cwd: working, vaultRoot: config.vaultPath, mode: 'show', home }),
      }),
    index: (exec) => services.index(exec),
    search: (args, signal, exec) => services.search(args, signal, exec),
    onRecall: (sessionId, paths) => graphActivity.record(sessionId, paths, 'recall'),
    onToolCall: (sessionId, name, args) => {
      const touch = noteTouchFromToolCall(name, args, vaultRoot)
      if (touch !== null) graphActivity.record(sessionId, [touch.path], touch.kind)
    },
    buildBrief: async (binding, options) => {
      const view =
        options?.mode === 'delta' || options?.mode === 'continuation'
          ? null
          : await readCurationView({ dataRoot, projectId: binding.projectId }).catch(() => null)
      return buildBrief(binding, {
        ...options,
        curationView: view?.complete === true ? view : null,
        diagnostics,
      })
    },
    config,
    queueRoot: queueRootFor(dataRoot),
    dataRoot,
    home,
    indexForBinding: (binding) => services.indexForBinding(binding),
    ...(modelRoute === null ? {} : { llm: modelRoute }),
    lintHint: () => weeklyLintHint({ vaultPath: config.vaultPath, home }),
    onQueueWorker: (worker) => {
      queueWorker = worker
    },
    ...(config.autoCurate !== false
      ? { onCurationCompleted: curation.curateChanged, onCurationDue: curation.curateDue }
      : {}),
  })
  ctx.inject(['webServer', 'sessions'], (webCtx) => {
    const resolveWebBinding = (cwd) =>
      resolveBinding({ cwd, vaultRoot: config.vaultPath, mode: 'show', home })
    webCtx.effect(() => {
      const disposeGraph = registerGraphRoute(webCtx, {
        activity: graphActivity,
        services,
        resolveBinding: resolveWebBinding,
      })
      const disposePanel = registerPanelRoute(webCtx, {
        services,
        resolveBinding: resolveWebBinding,
        scopeOf: resolveScope,
      })
      const disposeSettings = registerSettingsRoute(webCtx, {
        editor: () => ctx.get('configEditor'),
        dataRoot,
        packageName: PACKAGE_NAME,
      })
      return () => {
        for (const dispose of [disposePanel, disposeGraph, disposeSettings]) dispose()
      }
    }, 'obsidian-mem: web routes')
  })
  ctx.effect(async () => {
    const outcome = await syncBundledSkill({ ctx })
    recordDiagnostic(diagnostics, 'skill', {
      outcome:
        outcome?.ok === true ? (outcome.changed === true ? 'synced' : 'unchanged') : 'failed',
    })
    return () => {}
  }, 'obsidian-mem: skill sync')
  return () => {
    curation.dispose()
    for (const dispose of disposers) dispose()
  }
}
