#!/usr/bin/env node
// @ts-check
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  PROTOCOL_VERSION,
  SERVER_INFO,
  callMemoryTool,
  jsonSchemaFor,
  listTools,
  serveStdioMcp,
} from '../adapters/mcp-server.mjs'
import { validateConfig } from '../lib/config.js'
import { createDiagnostics } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { resolveDataRoot } from '../lib/paths.js'
import { createMemoryServices } from '../lib/tools.js'

import { loadEffectiveConfig, resolveDshHome } from './config-store.mjs'
import { applyRetrievalCredentialEnv } from './credentials.mjs'
import {
  PANEL_RESOURCE_URI,
  createMcpAppController,
  isUiTool,
  listUiTools,
  readPanelResourceHtml,
} from './mcp-app.mjs'
import { appendGraphActivity, readActiveSession } from './session-store.mjs'
import { wakeQueueWorker } from './worker.mjs'

export { PROTOCOL_VERSION, SERVER_INFO, callMemoryTool, jsonSchemaFor, listTools }

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(ag-mcp): ${message}\n`)

function resolveRuntimeEnv(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = options.bindHint ?? process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())
  return { home, dshHome, dataRoot, vaultPath, bindHint }
}

function buildEffectiveConfig(loaded, { vaultPath, bindHint }) {
  const baseRaw =
    loaded?.raw !== null && typeof loaded?.raw === 'object' && !Array.isArray(loaded.raw)
      ? loaded.raw
      : {}
  const merged = {
    ...baseRaw,
    ...(vaultPath === undefined ? {} : { vaultPath }),
    ...(bindHint === undefined ? {} : { bindHint }),
  }
  if (!loaded.valid && vaultPath === undefined && bindHint === undefined) {
    throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
  }
  return validateConfig(merged)
}

/**
 * Open the memory service layer for one working directory, inheriting DSH YAML layers and private overrides.
 *
 * @param {object} [options]
 * @returns {Promise<{services: object, config: any, dataRoot: string, cwd: string, diagnostics: object, fingerprint: string, conversationId: string|null, flushActivity: () => Promise<void>}>}
 */
export async function openMemory(options = {}) {
  const { home, dshHome, dataRoot, vaultPath, bindHint } = resolveRuntimeEnv(options)
  const cwd = options.cwd ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd()
  const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
  const config = buildEffectiveConfig(loaded, { vaultPath, bindHint })
  applyRetrievalCredentialEnv(config, { dshHome, home })

  let sink = null
  try {
    sink = openDiagnosticJournal({ dataRoot, config })
  } catch {
    // Journal failures must not block tool execution.
  }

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
    fingerprint: `${loaded.fingerprint}|${vaultPath ?? ''}|${bindHint ?? ''}`,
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
 * Pool opened `createMemoryServices` handles across Antigravity workspaces with config hot-reload.
 *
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

function sameOrNested(child, root) {
  const rel = relative(resolve(root), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Serve MCP JSON-RPC 2.0 on stdio, dynamically routing each call to the active workspace and conversation.
 *
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, open?: (opts: object) => Promise<object>, dshHome?: string, dataRoot?: string, home?: string}} [io]
 * @returns {Promise<{close: () => Promise<void>}>}
 */
export async function serve(io = {}) {
  const { home, dshHome, dataRoot } = resolveRuntimeEnv(io)
  const pool = createMemoryPool({ home, dshHome, dataRoot }, io.open ?? openMemory)
  /** @type {ReturnType<typeof createMcpAppController> | null} */
  let mcpApp = null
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

  const getMcpApp = () =>
    (mcpApp ??= createMcpAppController({
      home,
      dshHome,
      dataRoot,
      resolveContext: () => resolveContext(undefined),
      getMemoryHandle: (opts) => pool.acquire(opts),
    }))

  const cleanup = async () => {
    if (mcpApp !== null) await mcpApp.close().catch(() => {})
    await pool.close()
  }

  const base = await serveStdioMcp({
    input: io.input,
    output: io.output,
    capabilities: { tools: {}, resources: { subscribe: false, listChanged: false } },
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
    async onCallTool({ name, args, abortSignal, awaitRoots }) {
      if (isUiTool(name)) return { raw: true, value: await getMcpApp().callTool(name, args) }
      const { cwd, conversationId } = await resolveContext(awaitRoots)
      const opened = await pool.acquire({ cwd, conversationId })
      return { value: await callMemoryTool(opened, name, args, { conversationId, abortSignal }) }
    },
    onClose: cleanup,
  })

  return {
    close: async () => {
      base.close()
      await cleanup()
    },
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve().catch((error) => {
    warn(`fatal: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}
