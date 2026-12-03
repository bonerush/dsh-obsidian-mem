#!/usr/bin/env node
// @ts-check
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { validateConfig } from '../lib/config.js'
import { createDiagnostics } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { resolveDataRoot } from '../lib/paths.js'
import { searchEnvelope } from '../lib/tool-schema.js'
import { TOOL_NAMES, TOOL_PARAMETERS, createMemoryServices } from '../lib/tools.js'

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

/** The MCP protocol revision this server advertises. */
export const PROTOCOL_VERSION = '2025-06-18'
/** Server identity returned during MCP `initialize`. */
export const SERVER_INFO = Object.freeze({ name: 'dsh-obsidian-mem', version: '2.2.0' })

const DESCRIPTION = Object.freeze({
  mem_search:
    'Search project memory and return ranked notes with their vault-relative paths. Defaults to the project bound to the current working directory; scope "global" covers Methods/ and _meta/user.md, "all" crosses projects.',
  mem_read: 'Read one note by its vault-relative path, optionally a single ATX section of it.',
  mem_write:
    'Create or update one memory note and index it. Omitting "id" always creates a new note; pass an existing "id" to update it. Nothing is ever deleted — to correct a fact, write the new note with "supersedes".',
  mem_log:
    'Append one entry to the project day log under Daily/. With section "hot" it edits the controlled hot zone instead.',
  mem_brief:
    'The recall brief for the project bound to the current working directory: binding, hot memory, conventions and recent decisions. Call this once when you start work in a repository.',
  mem_admin:
    'Vault maintenance: lint, index status/rebuild, bind (show/local/fork/retain), the project list, promote a note into Methods/, the pending job queue, curation (operation "status" reads the private cursor and review queue, "scan" runs one bounded pass), and diagnostics (a bounded, content-free ring of this process\'s decisions; it empties on restart).',
})

const SERVICE_FOR_TOOL = Object.freeze({
  mem_search: 'search',
  mem_read: 'read',
  mem_write: 'write',
  mem_log: 'log',
  mem_brief: 'brief',
  mem_admin: 'admin',
})

const stamp = () => new Date().toISOString()
const warn = (message) => process.stderr.write(`${stamp()} obsidian-mem(ag-mcp): ${message}\n`)

/**
 * Convert `TOOL_PARAMETERS` entry into JSON Schema so the MCP surface stays
 * pinned to DSH tool schemas.
 *
 * @param {object} params - one entry of `TOOL_PARAMETERS`.
 * @returns {object} JSON Schema object.
 */
export function jsonSchemaFor(params) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(params ?? {})) {
    const property = { type: spec.type }
    if (spec.items !== undefined) property.items = spec.items
    if (spec.enum !== undefined) property.enum = spec.enum
    if (spec.default !== undefined) property.default = spec.default
    if (spec.description !== undefined) property.description = spec.description
    properties[key] = property
    if (spec.required === true) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/**
 * List the six MCP tools in canonical `TOOL_NAMES` order.
 *
 * @returns {Array<{name: string, description: string, inputSchema: object}>} tool descriptors.
 */
export function listTools() {
  return TOOL_NAMES.map((name) => ({
    name,
    description: DESCRIPTION[name],
    inputSchema: jsonSchemaFor(TOOL_PARAMETERS[name]),
  }))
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
 * Open the memory service layer for one working directory, inheriting DSH YAML
 * layers and `<dataRoot>/antigravity-config.json` overrides.
 *
 * @param {object} [options] - runtime overrides and paths.
 * @param {string} [options.cwd] - workspace working directory.
 * @param {string} [options.dshHome] - explicit `$DSH_HOME` directory.
 * @param {string} [options.dataRoot] - explicit private data root.
 * @param {string} [options.profile] - DSH profile name override.
 * @param {string} [options.vaultPath] - explicit vault path override.
 * @param {boolean|string} [options.bindHint] - bind hint toggle override.
 * @param {string} [options.home] - home directory test seam.
 * @param {string|null} [options.conversationId] - default Antigravity conversation id.
 * @param {() => void} [options.kickQueueWorker] - optional callback to wake queue worker on retry.
 * @returns {Promise<{services: object, config: any, dataRoot: string, cwd: string, diagnostics: object, fingerprint: string, conversationId: string|null, flushActivity: () => Promise<void>}>} opened handle.
 */
export async function openMemory(options = {}) {
  const home = options.home ?? homedir()
  const dshHome = resolveDshHome(options.dshHome, home)
  const dataRoot = options.dataRoot ?? resolveDataRoot(dshHome)
  const cwd = options.cwd ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd()
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = options.bindHint ?? process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())

  const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile: options.profile })
  const config = buildEffectiveConfig(loaded, { vaultPath, bindHint })
  applyRetrievalCredentialEnv(config, { dshHome, home })

  let sink = null
  try {
    sink = openDiagnosticJournal({ dataRoot, config })
  } catch {
    // Journal initialization errors must not prevent tool execution.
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
      .finally(() => {
        pendingActivity.delete(task)
      })
    pendingActivity.add(task)
  }

  const kickQueueWorker =
    typeof options.kickQueueWorker === 'function'
      ? options.kickQueueWorker
      : () =>
          wakeQueueWorker({
            dshHome,
            dataRoot,
            home,
            profile: options.profile,
            config,
          })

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
      if (pendingActivity.size === 0) return
      await Promise.all([...pendingActivity])
    },
  }
}

/**
 * Dispatch one `mem_*` MCP tool call against an opened memory handle.
 *
 * @param {object} memory - handle returned by {@link openMemory}.
 * @param {string} name - tool name in `TOOL_NAMES`.
 * @param {object} [args] - tool arguments object.
 * @param {{conversationId?: string|null}} [execOptions] - optional active conversation id for graph activity tracking.
 * @returns {Promise<unknown>} JSON-serializable tool result.
 */
export async function callMemoryTool(memory, name, args = {}, execOptions = {}) {
  const service = SERVICE_FOR_TOOL[name]
  if (service === undefined) {
    throw new RangeError(
      `unknown tool ${JSON.stringify(name)}; this server exposes ${TOOL_NAMES.join(', ')}`,
    )
  }
  const conversationId = execOptions.conversationId ?? memory.conversationId ?? null
  const exec =
    typeof conversationId === 'string' && conversationId !== ''
      ? { agent: { session: { header: { id: conversationId, cwd: memory.cwd } } } }
      : undefined
  const result = await memory.services[service](args, undefined, exec)
  if (typeof memory.flushActivity === 'function') {
    await memory.flushActivity()
  }
  return service === 'search' ? searchEnvelope(result) : result
}

/**
 * Pool opened `createMemoryServices` handles across multiple Antigravity workspaces,
 * hot-reloading whenever effective config changes on disk.
 *
 * @param {object} [defaults] - shared `dshHome`, `dataRoot`, `profile`, `vaultPath`, `bindHint`, `home`.
 * @param {(opts: object) => Promise<object>} [open] - injectable opener seam.
 * @returns {{acquire: (opts: {cwd: string, conversationId?: string|null}) => Promise<object>, close: () => Promise<void>}} workspace pool.
 */
export function createMemoryPool(defaults = {}, open = openMemory) {
  const home = defaults.home ?? homedir()
  const dshHome = resolveDshHome(defaults.dshHome, home)
  const dataRoot = defaults.dataRoot ?? resolveDataRoot(dshHome)
  const vaultPath = defaults.vaultPath ?? process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = defaults.bindHint ?? process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())

  /** @type {Map<string, any>} */
  const handles = new Map()

  return {
    async acquire({ cwd, conversationId = null }) {
      const targetCwd = resolve(cwd)
      const loaded = await loadEffectiveConfig({
        dshHome,
        dataRoot,
        profile: defaults.profile,
      })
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

function parseRootUris(rootsResult) {
  const list = Array.isArray(rootsResult?.roots) ? rootsResult.roots : []
  const paths = []
  for (const item of list) {
    const uri = item?.uri
    if (typeof uri !== 'string' || !uri.startsWith('file://')) continue
    try {
      paths.push(resolve(fileURLToPath(uri)))
    } catch {
      // Ignore malformed file URI.
    }
  }
  return paths
}

function sameOrNested(child, root) {
  const resolvedChild = resolve(child)
  const resolvedRoot = resolve(root)
  return resolvedChild === resolvedRoot || resolvedChild.startsWith(`${resolvedRoot}/`)
}

/**
 * Serve MCP JSON-RPC 2.0 on stdio, dynamically routing each tool call to the
 * active workspace root and Antigravity conversation.
 *
 * @param {{input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, open?: (opts: object) => Promise<object>, dshHome?: string, dataRoot?: string, home?: string}} [io] - transport and test seams.
 * @returns {Promise<{close: () => Promise<void>}>} closes cleanly when input ends or `close()` runs.
 */
export async function serve(io = {}) {
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  const home = io.home ?? homedir()
  const dshHome = resolveDshHome(io.dshHome, home)
  const dataRoot = io.dataRoot ?? resolveDataRoot(dshHome)
  const pool = createMemoryPool({ home, dshHome, dataRoot }, io.open ?? openMemory)
  /** @type {ReturnType<typeof createMcpAppController> | null} */
  let mcpApp = null

  const send = (message) => output.write(`${JSON.stringify(message)}\n`)
  const fixedCwd = process.env.OBSIDIAN_MEM_CWD ?? null

  /** @type {string[]|null} */
  let clientRoots = null
  /** @type {Promise<string[]>|null} */
  let pendingRoots = null
  let nextId = 1
  const pendingResponses = new Map()

  const askRoots = () =>
    new Promise((resolveRoots) => {
      const id = nextId
      nextId += 1
      pendingResponses.set(id, resolveRoots)
      send({ jsonrpc: '2.0', id, method: 'roots/list' })
      setTimeout(() => {
        if (pendingResponses.delete(id)) resolveRoots([])
      }, 2000).unref()
    })

  const resolveContext = async () => {
    if (pendingRoots !== null) {
      const refreshed = await pendingRoots
      pendingRoots = null
      if (refreshed.length > 0) clientRoots = refreshed
    }
    const active = await readActiveSession({ dataRoot }).catch(() => null)
    if (fixedCwd !== null && fixedCwd.trim() !== '') {
      const matched = await readActiveSession({ dataRoot, workspacePath: fixedCwd }).catch(
        () => null,
      )
      return {
        cwd: fixedCwd,
        conversationId: matched?.conversationId ?? active?.conversationId ?? null,
      }
    }
    if (clientRoots !== null && clientRoots.length > 0) {
      if (active?.cwd && clientRoots.some((root) => sameOrNested(active.cwd, root))) {
        return { cwd: active.cwd, conversationId: active.conversationId }
      }
      const root = clientRoots[0]
      const scoped = await readActiveSession({ dataRoot, workspacePath: root }).catch(() => null)
      return {
        cwd: root,
        conversationId: scoped?.conversationId ?? active?.conversationId ?? null,
      }
    }
    if (active?.cwd) {
      return { cwd: active.cwd, conversationId: active.conversationId }
    }
    return { cwd: process.cwd(), conversationId: active?.conversationId ?? null }
  }

  const getMcpApp = () => {
    if (mcpApp === null) {
      mcpApp = createMcpAppController({
        home,
        dshHome,
        dataRoot,
        resolveContext,
        getMemoryHandle: (opts) => pool.acquire(opts),
      })
    }
    return mcpApp
  }

  const handleToolCall = async (id, params) => {
    const name = params?.name
    try {
      if (isUiTool(name)) {
        const result = await getMcpApp().callTool(name, params?.arguments ?? {})
        send({ jsonrpc: '2.0', id, result })
        return
      }
      const { cwd, conversationId } = await resolveContext()
      const opened = await pool.acquire({ cwd, conversationId })
      const result = await callMemoryTool(opened, name, params?.arguments ?? {}, {
        conversationId,
      })
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      })
    } catch (error) {
      warn(`${name} failed: ${error?.code ?? ''} ${error?.message ?? error}`)
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: `${error?.code === undefined ? '' : `${error.code}: `}${error?.message ?? String(error)}`,
            },
          ],
          isError: true,
        },
      })
    }
  }

  const handle = async (message) => {
    const { id, method, params } = message
    if (method === undefined) {
      const settle = pendingResponses.get(id)
      if (settle === undefined) return
      pendingResponses.delete(id)
      settle(parseRootUris(message.result))
      return
    }
    if (id === undefined) {
      if (method === 'notifications/roots/list_changed' && fixedCwd === null) {
        pendingRoots = askRoots()
      }
      return
    }
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion
        const supportsRoots = params?.capabilities?.roots !== undefined
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: typeof asked === 'string' ? asked : PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: SERVER_INFO,
          },
        })
        if (supportsRoots && fixedCwd === null) {
          pendingRoots = askRoots()
        }
        return
      }
      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} })
        return
      case 'prompts/list':
        send({ jsonrpc: '2.0', id, result: { prompts: [] } })
        return
      case 'tools/list':
        send({ jsonrpc: '2.0', id, result: { tools: [...listTools(), ...listUiTools()] } })
        return
      case 'resources/list':
        send({
          jsonrpc: '2.0',
          id,
          result: {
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
          },
        })
        return
      case 'resources/read': {
        if (params?.uri !== PANEL_RESOURCE_URI) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `unknown resource uri: ${String(params?.uri)}` },
          })
          return
        }
        const html = await readPanelResourceHtml()
        send({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: PANEL_RESOURCE_URI,
                mimeType: 'text/html;profile=mcp-app',
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        })
        return
      }
      case 'tools/call':
        await handleToolCall(id, params)
        return
      default:
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        })
    }
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  const queue = []
  let working = Promise.resolve()
  lines.on('line', (line) => {
    const text = line.trim()
    if (text === '') return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      warn(`ignoring invalid JSON line: ${text.slice(0, 120)}`)
      return
    }
    queue.push(message)
    working = working.then(async () => {
      const next = queue.shift()
      if (next !== undefined) await handle(next)
    })
  })

  await new Promise((resolveClose) => lines.on('close', resolveClose))
  await working
  if (mcpApp !== null) await mcpApp.close().catch(() => {})
  await pool.close()
  return {
    close: async () => {
      lines.close()
      if (mcpApp !== null) await mcpApp.close().catch(() => {})
      await pool.close()
    },
  }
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
  serve().catch((error) => {
    warn(`fatal: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}
