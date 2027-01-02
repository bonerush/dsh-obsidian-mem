#!/usr/bin/env node
// @ts-check
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { workspaceDispatcher } from '../adapters/context-mcp.mjs'

import {
  PROTOCOL_VERSION,
  SERVER_INFO,
  callMemoryTool,
  jsonSchemaFor,
  listTools,
  serveStdioMcp,
} from '../adapters/mcp-server.mjs'
import { isMainEntry } from '../adapters/panel-shell.mjs'
import { createDiagnostics } from '../lib/debug.js'
import { openSafeDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { createMemoryServices } from '../lib/tools.js'
import { captureDirectory } from '../lib/paths.js'
import { sha256Hex } from '../lib/routing.js'

import { loadAntigravityConfig, loadEffectiveConfig, resolveRuntimeEnv } from './config-store.mjs'
import { applyRetrievalCredentialEnv } from './credentials.mjs'
import {
  PANEL_RESOURCE_URI,
  createMcpAppController,
  isUiTool,
  listUiTools,
  readPanelResourceHtml,
} from './mcp-app.mjs'
import { appendGraphActivity, readActiveSession, readConversationState } from './session-store.mjs'
import { wakeQueueWorker } from './worker.mjs'

export { PROTOCOL_VERSION, SERVER_INFO, callMemoryTool, jsonSchemaFor, listTools }

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(ag-mcp): ${message}\n`)

/**
 * @param {object} [options]
 * @returns {Promise<{services: object, config: any, dataRoot: string, cwd: string, diagnostics: object, fingerprint: string, conversationId: string|null, flushActivity: () => Promise<void>}>}
 */
export async function openMemory(options = {}) {
  const { home, dshHome, dataRoot } = resolveRuntimeEnv(options)
  const cwd = options.cwd ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd()
  const { config, fingerprint } = await loadAntigravityConfig(options)
  applyRetrievalCredentialEnv(config, { dshHome, home })
  const sink = openSafeDiagnosticJournal({ dataRoot, config })
  const diagnostics = createDiagnostics({
    logger: { info: (line) => process.stderr.write(`${line}\n`) },
    sink,
  })
  const pendingActivity = new Set()
  const onAccess = (sessionId, paths, kind) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const task = appendGraphActivity({ dataRoot, conversationId: sessionId, paths, kind })
      .catch(() => {})
      .finally(() => pendingActivity.delete(task))
    pendingActivity.add(task)
  }
  const kickQueueWorker =
    typeof options.kickQueueWorker === 'function'
      ? options.kickQueueWorker
      : () => wakeQueueWorker({ dshHome, dataRoot, home, profile: options.profile, config })
  const services = createMemoryServices({
    config,
    dataRoot,
    cwd,
    home,
    diagnostics,
    kickQueueWorker,
    onAccess,
  })
  return {
    services,
    config,
    dataRoot,
    cwd,
    diagnostics,
    fingerprint,
    conversationId:
      typeof options.conversationId === 'string' && options.conversationId !== ''
        ? options.conversationId
        : null,
    async flushActivity() {
      if (pendingActivity.size > 0) await Promise.all([...pendingActivity])
    },
  }
}

/**
 * @param {object} [defaults]
 * @param {(opts: object) => Promise<object>} [open]
 * @returns {{acquire: (opts: {cwd: string, conversationId?: string|null}) => Promise<object>, close: () => Promise<void>}}
 */
export function createMemoryPool(defaults = {}, open = openMemory) {
  const { home, dshHome, dataRoot, vaultPath, bindHint } = resolveRuntimeEnv(defaults)
  /** @type {Map<string, any>} */
  const handles = new Map()
  return {
    async acquire({ cwd, conversationId = null }) {
      const targetCwd = resolve(cwd)
      const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: defaults.profile })
      const fingerprint = `${loaded.fingerprint}|${vaultPath ?? ''}|${bindHint ?? ''}`
      const existing = handles.get(targetCwd)
      if (existing !== undefined && existing.fingerprint === fingerprint) {
        if (conversationId) existing.conversationId = conversationId
        return existing
      }
      if (existing !== undefined) {
        handles.delete(targetCwd)
        await existing.services?.close?.().catch(() => {})
      }
      const next = await open({
        ...defaults,
        home,
        dshHome,
        dataRoot,
        cwd: targetCwd,
        conversationId,
      })
      handles.set(targetCwd, next)
      return next
    },
    async close() {
      const closing = [...handles.values()]
      handles.clear()
      await Promise.all(closing.map((entry) => entry.services?.close?.().catch(() => {})))
    },
  }
}

// The activity index can be refreshed by a panel or a different chat in
// this same folder. It can corroborate a host identity but cannot supply it.
async function usageIdentity(
  dataRoot,
  { cwd, conversationId: selected },
  host,
  generation,
  fingerprint,
) {
  const meta = host?.metadata
  const conversationId = meta?.conversationId
  if (
    typeof host?.clientName !== 'string' ||
    !/^antigravity$/iu.test(host.clientName) ||
    typeof conversationId !== 'string' ||
    !conversationId.trim() ||
    conversationId.trim() !== conversationId ||
    [
      selected ?? undefined,
      meta.threadId,
      meta.sessionId,
      meta.conversation_id,
      meta.session_id,
    ].some((id) => id !== undefined && id !== conversationId)
  )
    return null
  const state = await readConversationState({ dataRoot, conversationId })
  const proof = state.usageProof
  if (
    !proof ||
    proof.ready !== true ||
    typeof proof.nonce !== 'string' ||
    !proof.nonce ||
    proof.generation !== generation ||
    proof.settings !== sha256Hex(fingerprint) ||
    !Number.isSafeInteger(proof.at) ||
    !proof.directory ||
    !isAbsolute(state.cwd)
  )
    return null
  const current = async () => {
    const latest = await readActiveSession({ dataRoot })
    if (latest?.conversationId !== conversationId || latest.cwd !== state.cwd) return false
    const live = await readConversationState({ dataRoot, conversationId })
    const age = Date.now() - proof.at
    return (
      age >= 0 &&
      age < 15 * 60_000 &&
      !live.recallOptOut &&
      !live.captureOptOut &&
      live.usageProof?.nonce === proof.nonce &&
      live.usageProof.ready === true &&
      live.cwd === latest.cwd &&
      live.updatedAt === latest.updatedAt &&
      captureDirectory(live.cwd) === proof.directory &&
      (await realpath(live.cwd)) === (await realpath(cwd)) &&
      (await host.current())
    )
  }
  return { id: 'antigravity:' + conversationId, epoch: proof.nonce, current }
}

function sameOrNested(child, root) {
  const rel = relative(resolve(root), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, open?: (opts: object) => Promise<object>, dshHome?: string, dataRoot?: string, home?: string}} [io]
 * @returns {Promise<{close: () => Promise<void>}>}
 */
export async function serve(io = {}) {
  const { home, dshHome, dataRoot } = resolveRuntimeEnv(io)
  const pool = createMemoryPool({ home, dshHome, dataRoot }, io.open ?? openMemory)
  /** @type {ReturnType<typeof createMcpAppController> | null} */
  let mcpApp = null
  let appTarget = null
  const fixedCwd = process.env.OBSIDIAN_MEM_CWD ?? null
  /** @type {string[]|null} */
  let clientRoots = null
  const resolveContext = async (awaitRoots) => {
    if (typeof awaitRoots === 'function') {
      const refreshed = await awaitRoots()
      if (refreshed !== null && refreshed.length > 0)
        clientRoots = refreshed.map((item) => resolve(item))
    }
    const active = await readActiveSession({ dataRoot }).catch(() => null)
    const fallbackId = active?.conversationId ?? null
    if (fixedCwd !== null && fixedCwd.trim() !== '') {
      const matched = await readActiveSession({ dataRoot, workspacePath: fixedCwd }).catch(
        () => null,
      )
      return { cwd: fixedCwd, conversationId: matched?.conversationId ?? fallbackId }
    }
    if (clientRoots !== null && clientRoots.length > 0) {
      if (active?.cwd && clientRoots.some((root) => sameOrNested(active.cwd, root))) {
        return { cwd: active.cwd, conversationId: active.conversationId }
      }
      const root = clientRoots[0]
      const scoped = await readActiveSession({ dataRoot, workspacePath: root }).catch(() => null)
      return { cwd: root, conversationId: scoped?.conversationId ?? fallbackId }
    }
    if (active?.cwd) return { cwd: active.cwd, conversationId: active.conversationId }
    return { cwd: process.cwd(), conversationId: fallbackId }
  }
  const getMcpApp = async (workspace) => {
    const key = JSON.stringify(workspace)
    if (mcpApp && key !== appTarget) {
      await mcpApp.close()
      mcpApp = null
    }
    appTarget = key
    return (mcpApp ??= createMcpAppController({
      home,
      dshHome,
      dataRoot,
      workspace,
      resolveContext: () => resolveContext(undefined),
      getMemoryHandle: (opts) => pool.acquire(opts),
    }))
  }
  const cleanup = async () => {
    if (mcpApp !== null) await mcpApp.close().catch(() => {})
    await pool.close()
  }
  const base = await serveStdioMcp({
    input: io.input,
    output: io.output,
    capabilities: { tools: {}, resources: { subscribe: false, listChanged: false } },
    icons: [{ file: new URL('./plugin/assets/logo.svg', import.meta.url) }],
    fixedWorkspace: () => fixedCwd,
    warn,
    extraTools: listUiTools,
    extraMethods: {
      'prompts/list': () => ({ prompts: [] }),
      'resources/list': () => ({
        resources: [
          {
            uri: PANEL_RESOURCE_URI,
            name: 'Obsidian Memory Panel',
            description:
              'Interactive project memory overview, knowledge graph, search, health curation queue, and settings panel',
            mimeType: 'text/html;profile=mcp-app',
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      }),
      'resources/read': async (params) => {
        if (params?.uri !== PANEL_RESOURCE_URI) {
          return {
            error: { code: -32602, message: `unknown resource uri: ${String(params?.uri)}` },
          }
        }
        return {
          contents: [
            {
              uri: PANEL_RESOURCE_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: await readPanelResourceHtml(),
              _meta: { ui: { prefersBorder: false } },
            },
          ],
        }
      },
    },
    onCallTool: workspaceDispatcher({
      fixed: fixedCwd,
      close: cleanup,
      async settings() {
        const { config, fingerprint } = await loadAntigravityConfig({ dshHome, dataRoot, home })
        return { raw: fingerprint, location: { vaultRoot: config.vaultPath, dataRoot, home } }
      },
      async invoke({ name, args, cwd, roots, policy, location, raw, abortSignal, usage: host }) {
        const chosen = policy.enabled
          ? { cwd, conversationId: null }
          : await resolveContext(() => roots?.paths)
        if (isUiTool(name)) {
          const workspace = policy.enabled
            ? { cwd, vaultPath: location.vaultRoot, generation: policy.generation }
            : null
          const app = await getMcpApp(workspace)
          return { raw: true, value: await app.callTool(name, args) }
        }
        const usage =
          name === 'mem_write' || name === 'mem_search'
            ? null
            : await usageIdentity(dataRoot, chosen, host, policy.generation, raw).catch(() => null)
        // A refusal may veto a proactive save. It never selects a workspace.
        const storageGuard = async () => {
          const native = host?.metadata?.conversationId
          const active = await readActiveSession({ dataRoot, workspacePath: chosen.cwd })
          const owner =
            /^antigravity$/iu.test(host?.clientName) && typeof native === 'string' && native.trim()
              ? native
              : null
          const ids = owner ? [owner] : [chosen.conversationId, active?.conversationId]
          for (const conversationId of new Set(ids)) {
            if (typeof conversationId !== 'string' || !conversationId) continue
            const state = await readConversationState({ dataRoot, conversationId })
            if (state.captureOptOut || state.recallOptOut) return false
          }
          return true
        }
        const opened = await pool.acquire(chosen)
        return {
          value: await callMemoryTool(opened, name, args, {
            usage,
            storageGuard,
            conversationId: chosen.conversationId,
            abortSignal,
          }),
        }
      },
    }),
    onClose: cleanup,
  })
  return {
    close: async () => {
      base.close()
      await cleanup()
    },
  }
}

if (isMainEntry(import.meta.url)) {
  serve().catch((error) => {
    warn(`fatal: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}
