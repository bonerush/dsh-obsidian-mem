// @ts-check
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveDataRoot } from '../lib/paths.js'

import { resolveDshHome } from './config-store.mjs'
import { createPanelRuntime } from './panel-host.mjs'
import { listRecentSessions } from './session-store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const MCP_APP_HTML_PATH = join(HERE, 'mcp-app.html')

/** SEP-1865 MCP App resource URI for the Obsidian Memory global sidebar & inline UI. */
export const PANEL_RESOURCE_URI = 'ui://obsidian-mem/panel.html'

/** MCP App tool names exposed alongside the six core DSH memory tools. */
export const UI_TOOL_NAMES = Object.freeze(['mem_panel', 'mem_app_rpc'])

const UI_TOOL_SET = new Set(UI_TOOL_NAMES)

/**
 * List Antigravity MCP App tools (`mem_panel` entrypoint + `mem_app_rpc` app-only backend bridge).
 *
 * @returns {Array<{name: string, title: string, description: string, inputSchema: object, _meta: object}>} MCP App tool definitions.
 */
export function listUiTools() {
  return [
    {
      name: 'mem_panel',
      title: 'Obsidian Memory',
      description:
        'Open or refresh the interactive Obsidian Memory UI (overview, knowledge graph, search, health curation queue, and settings). All parameters are optional.',
      inputSchema: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['overview', 'graph', 'health', 'search', 'settings'],
            description: 'Optional initial tab to open.',
          },
          query: {
            type: 'string',
            description: 'Optional initial search query (switches to the search view).',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { resourceUri: PANEL_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'global', title: 'Obsidian Memory' }],
        },
      },
    },
    {
      name: 'mem_app_rpc',
      title: 'Obsidian Memory App RPC',
      description: 'Internal app-only JSON dispatcher for the Obsidian Memory MCP App UI.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['bootstrap', 'panel', 'graph', 'settings', 'read_note'],
          },
          sessionId: { type: 'string' },
          cwd: { type: 'string' },
          payload: { type: 'object', additionalProperties: true },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
  ]
}

/**
 * Return true when `name` is an internal or user-facing MCP App tool owned by this module.
 *
 * @param {string} name - tool name from `tools/call`.
 * @returns {boolean} true if handled by {@link createMcpAppController}.
 */
export function isUiTool(name) {
  return UI_TOOL_SET.has(name)
}

/**
 * Load the self-contained SEP-1865 MCP App HTML document served for {@link PANEL_RESOURCE_URI}.
 *
 * @returns {Promise<string>} HTML document string.
 */
export async function readPanelResourceHtml() {
  return fs.readFile(MCP_APP_HTML_PATH, 'utf8')
}

function jsonResponse(structuredContent, summaryText = null) {
  return {
    content: [
      {
        type: 'text',
        text: summaryText ?? JSON.stringify(structuredContent, null, 2),
      },
    ],
    structuredContent,
  }
}

function folderLabel(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return 'workspace'
  const parts = resolve(cwd).split(/[\\/]/u).filter(Boolean)
  return parts[parts.length - 1] ?? cwd
}

/**
 * Create a lazy in-process bridge serving the Antigravity MCP App UI (`mem_panel` / `mem_app_rpc`)
 * over the exact same `panel-host.mjs` routes (`panel`, `graph`, `settings`) and `mem_read`.
 *
 * @param {object} options - host integration callbacks and paths.
 * @param {string} [options.home] - user home directory override.
 * @param {string} [options.dshHome] - `$DSH_HOME` directory override.
 * @param {string} [options.dataRoot] - private data root override.
 * @param {string} [options.profile] - DSH profile override.
 * @param {() => Promise<{cwd: string, conversationId: string|null}>} options.resolveContext - active workspace/session resolver.
 * @param {(opts: {cwd: string, conversationId?: string|null}) => Promise<object>} options.getMemoryHandle - pooled memory service opener.
 * @param {() => number} [options.now] - optional clock seam.
 * @returns {{callTool: (name: string, args?: object) => Promise<object>, close: () => Promise<void>}} controller instance.
 */
export function createMcpAppController(options) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  let runtimePromise = null

  async function getRuntime() {
    if (runtimePromise === null) {
      // Background capture worker runs inside the persistent Sidecar; keep false here to avoid duplicate queues.
      runtimePromise = createPanelRuntime({
        home,
        dshHome,
        dataRoot,
        profile: options.profile,
        startQueueWorker: false,
        now: options.now,
      })
    }
    return runtimePromise
  }

  async function resolveTargetSession({ sessionId = null, cwd = null } = {}) {
    const runtime = await getRuntime()
    const ctx = await options.resolveContext()
    const targetCwd =
      typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : (ctx.cwd ?? null)
    const targetConversation =
      typeof sessionId === 'string' && sessionId.trim() !== ''
        ? sessionId.trim()
        : cwd
          ? null
          : (ctx.conversationId ?? null)

    const qs = new URLSearchParams()
    if (targetConversation) qs.set('conversationId', targetConversation)
    if (targetCwd) qs.set('workspaceUri', pathToFileURL(targetCwd).href)
    const reply = await runtime.dispatch(
      'GET',
      `/obsidian-mem/antigravity/session?${qs.toString()}`,
    )
    const info = JSON.parse(reply.body)
    return {
      sessionId: info.sessionId ?? targetConversation ?? null,
      cwd: info.cwd ?? targetCwd ?? null,
    }
  }

  async function buildBootstrap() {
    const [activeSession, recentSessions, ctx] = await Promise.all([
      resolveTargetSession(),
      listRecentSessions({ dataRoot, limit: 20 }).catch(() => []),
      options.resolveContext(),
    ])
    const sessions = []
    const seenCwd = new Set()
    const pushSession = (entry) => {
      if (!entry || !entry.sessionId) return
      const cwdKey = entry.cwd ? resolve(entry.cwd) : `id:${entry.sessionId}`
      if (seenCwd.has(cwdKey)) return
      seenCwd.add(cwdKey)
      sessions.push({
        sessionId: entry.sessionId,
        cwd: entry.cwd ?? null,
        label: folderLabel(entry.cwd ?? entry.sessionId),
        updatedAt: entry.updatedAt ?? 0,
      })
    }

    pushSession({
      sessionId: activeSession.sessionId,
      cwd: activeSession.cwd ?? ctx.cwd ?? null,
      updatedAt: Date.now(),
    })
    for (const row of recentSessions) {
      pushSession({
        sessionId: row.conversationId,
        cwd: row.cwd ?? row.workspacePaths?.[0] ?? null,
        updatedAt: row.updatedAt ?? 0,
      })
    }

    return {
      activeSession,
      sessions,
    }
  }

  async function dispatchPost(path, payload) {
    const runtime = await getRuntime()
    const reply = await runtime.dispatch(
      'POST',
      path,
      {
        'content-type': 'application/json',
        'x-obsidian-mem-panel': '1',
      },
      JSON.stringify(payload ?? {}),
    )
    return JSON.parse(reply.body)
  }

  return {
    async callTool(name, args = {}) {
      if (name === 'mem_panel') {
        const boot = await buildBootstrap()
        const initialQuery = typeof args?.query === 'string' ? args.query.trim() : ''
        const initialView = initialQuery !== '' ? 'search' : (args?.view ?? 'overview')
        const targetLabel = boot.activeSession?.cwd
          ? folderLabel(boot.activeSession.cwd)
          : 'Obsidian Memory'
        return jsonResponse(
          {
            initialView,
            initialQuery,
            ...boot,
          },
          `Opened Obsidian Memory (${targetLabel}, view=${initialView}).`,
        )
      }

      if (name === 'mem_app_rpc') {
        const action = args?.action
        if (action === 'bootstrap') {
          return jsonResponse(await buildBootstrap())
        }
        if (action === 'settings') {
          const envelope = await dispatchPost(
            '/obsidian-mem/settings',
            args?.payload ?? { action: 'read' },
          )
          return jsonResponse(envelope)
        }
        if (action === 'panel' || action === 'graph') {
          const target = await resolveTargetSession({
            sessionId: args?.sessionId,
            cwd: args?.cwd,
          })
          const payload = {
            ...(args?.payload ?? {}),
            ...(target.sessionId ? { sessionId: target.sessionId } : {}),
          }
          const routePath = action === 'panel' ? '/obsidian-mem/panel' : '/obsidian-mem/graph'
          const envelope = await dispatchPost(routePath, payload)
          return jsonResponse({ ...envelope, resolvedSession: target })
        }
        if (action === 'read_note') {
          const target = await resolveTargetSession({
            sessionId: args?.sessionId,
            cwd: args?.cwd,
          })
          if (!target.cwd) {
            return jsonResponse({ ok: false, error: { message: 'No active workspace directory.' } })
          }
          const notePath = args?.payload?.path
          if (typeof notePath !== 'string' || notePath.trim() === '') {
            return jsonResponse({ ok: false, error: { message: 'Note path is required.' } })
          }
          const opened = await options.getMemoryHandle({
            cwd: target.cwd,
            conversationId: target.sessionId,
          })
          const note = await opened.services.read({
            path: notePath.trim(),
            ...(args?.payload?.section ? { section: args.payload.section } : {}),
          })
          return jsonResponse({ ok: true, value: note })
        }
        throw new RangeError(`unsupported mem_app_rpc action: ${String(action)}`)
      }

      throw new RangeError(`unknown MCP App tool: ${String(name)}`)
    },

    async close() {
      if (runtimePromise === null) return
      const runtime = await runtimePromise.catch(() => null)
      runtimePromise = null
      await runtime?.close?.().catch(() => {})
    },
  }
}
