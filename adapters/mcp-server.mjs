// @ts-check
// Shared stdio JSON-RPC MCP transport, schema builder, and strict tool dispatch.
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { executeMemoryTool } from '../lib/tool-registry.js'
import { TOOL_NAMES, TOOL_PARAMETERS } from '../lib/tool-schema.js'

export const PROTOCOL_VERSION = '2025-06-18'
export const SERVER_INFO = Object.freeze({ name: 'dsh-obsidian-mem', version: '3.0.0' })

export const TOOL_DESCRIPTIONS = Object.freeze({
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

const SCHEMA_KEYS = ['items', 'enum', 'default', 'description']

/**
 * Convert one `TOOL_PARAMETERS` entry into strict JSON Schema (`additionalProperties: false`).
 *
 * @param {Record<string, any>} params - tool parameter definitions.
 * @returns {object} JSON Schema for MCP `inputSchema`.
 */
export function jsonSchemaFor(params) {
  /** @type {Record<string, any>} */
  const properties = {}
  /** @type {string[]} */
  const required = []
  for (const [key, spec] of Object.entries(params ?? {})) {
    /** @type {Record<string, any>} */
    const prop = { type: spec.type }
    for (const k of SCHEMA_KEYS) if (spec[k] !== undefined) prop[k] = spec[k]
    properties[key] = prop
    if (spec.required === true) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/** Return the six canonical MCP tool descriptors derived from `TOOL_PARAMETERS`. */
export function listTools() {
  return TOOL_NAMES.map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: jsonSchemaFor(TOOL_PARAMETERS[name]),
  }))
}

/**
 * Execute a canonical memory tool via {@link executeMemoryTool} with abort signal,
 * optional session header, retry hooks, and graph activity flushing.
 *
 * @param {{ services: Record<string, any>, cwd?: string, conversationId?: string|null, flushActivity?: () => Promise<void> }} memory
 * @param {string} name
 * @param {Record<string, any>} [args]
 * @param {{ conversationId?: string|null, defaultSessionId?: string|null, signal?: AbortSignal, abortSignal?: AbortSignal, onAdminJobsRetry?: (memory: any, args: Record<string, any>, result: any) => Promise<void>|void }} [execOptions]
 * @returns {Promise<any>}
 */
export async function callMemoryTool(memory, name, args = {}, execOptions = {}) {
  const signal = execOptions.abortSignal ?? execOptions.signal
  const conversationId =
    execOptions.conversationId ?? memory?.conversationId ?? execOptions.defaultSessionId ?? null
  const hasConv = typeof conversationId === 'string' && conversationId !== ''
  const exec =
    hasConv || signal !== undefined
      ? {
          ...(signal !== undefined ? { signal } : {}),
          ...(hasConv
            ? { agent: { session: { header: { id: conversationId, cwd: memory?.cwd } } } }
            : {}),
        }
      : undefined
  const result = await executeMemoryTool(memory.services, name, args, exec)
  if (
    name === 'mem_admin' &&
    args?.action === 'jobs' &&
    args?.retry === true &&
    typeof execOptions.onAdminJobsRetry === 'function'
  ) {
    await execOptions.onAdminJobsRetry(memory, args, result)
  }
  if (typeof memory?.flushActivity === 'function') await memory.flushActivity()
  return result
}

function parseRootUris(result) {
  /** @type {string[]} */
  const paths = []
  for (const entry of Array.isArray(result?.roots) ? result.roots : []) {
    if (typeof entry?.uri !== 'string' || !entry.uri.startsWith('file://')) continue
    try {
      paths.push(fileURLToPath(entry.uri))
    } catch {
      // Ignore malformed file:// URIs cleanly.
    }
  }
  return paths
}

function formatToolErrorResult(error) {
  const code = error?.code === undefined ? '' : `${error.code}: `
  return {
    content: [{ type: 'text', text: `${code}${error?.message ?? String(error)}` }],
    isError: true,
  }
}

/**
 * Serve one newline-delimited JSON-RPC 2.0 MCP connection on stdio.
 *
 * @param {{
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   capabilities?: Record<string, any>,
 *   fixedWorkspace?: (() => string|null)|null,
 *   allowRootsChanged?: boolean,
 *   extraTools?: () => Array<object>,
 *   extraMethods?: Record<string, (params: any) => Promise<any>|any>,
 *   onCallTool: (input: { name: string, args: Record<string, any>, abortSignal: AbortSignal, awaitRoots: () => Promise<string[]|null> }) => Promise<{ raw?: boolean, value: any }>,
 *   onClose?: () => Promise<void>|void,
 *   warn?: (message: string) => void,
 * }} options
 * @returns {Promise<{ close: () => void }>}
 */
export async function serveStdioMcp(options) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const warn =
    options.warn ??
    ((msg) => process.stderr.write(`${new Date().toISOString()} obsidian-mem(mcp): ${msg}\n`))
  const send = (msg) => output.write(`${JSON.stringify(msg)}\n`)
  const reply = (id, body) => send({ jsonrpc: '2.0', id, ...body })

  let nextId = 1
  /** @type {Map<any, (roots: string[]) => void>} */
  const pendingResponses = new Map()
  /** @type {Promise<string[]>|null} */
  let pendingRoots = null
  /** @type {Map<string|number, AbortController>} */
  const inFlightCalls = new Map()

  const askRoots = () =>
    new Promise((resolveRoots) => {
      const id = nextId++
      pendingResponses.set(id, resolveRoots)
      send({ jsonrpc: '2.0', id, method: 'roots/list' })
      setTimeout(() => {
        if (pendingResponses.delete(id)) resolveRoots([])
      }, 2000).unref()
    })

  const awaitRoots = async () => {
    if (pendingRoots === null) return null
    const request = pendingRoots
    const refreshed = await request
    if (pendingRoots === request) pendingRoots = null
    return refreshed
  }

  const fixedWorkspace = () =>
    typeof options.fixedWorkspace === 'function' ? options.fixedWorkspace() : null

  const handle = async (message) => {
    const { id, method, params } = message
    if (id === undefined) {
      if (
        method === 'notifications/roots/list_changed' &&
        options.allowRootsChanged !== false &&
        fixedWorkspace() === null
      ) {
        pendingRoots = askRoots()
      }
      return
    }

    if (method === 'initialize') {
      reply(id, {
        result: {
          protocolVersion:
            typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION,
          capabilities: options.capabilities ?? { tools: {} },
          serverInfo: SERVER_INFO,
        },
      })
      if (params?.capabilities?.roots !== undefined && fixedWorkspace() === null)
        pendingRoots = askRoots()
      return
    }
    if (method === 'ping') return reply(id, { result: {} })
    if (method === 'tools/list') {
      return reply(id, { result: { tools: [...listTools(), ...(options.extraTools?.() ?? [])] } })
    }
    if (method === 'tools/call') {
      const name = params?.name
      const controller = new AbortController()
      inFlightCalls.set(id, controller)
      try {
        const outcome = await options.onCallTool({
          name,
          args: params?.arguments ?? {},
          abortSignal: controller.signal,
          awaitRoots,
        })
        const result = outcome?.raw
          ? outcome.value
          : { content: [{ type: 'text', text: JSON.stringify(outcome?.value, null, 2) }] }
        reply(id, { result })
      } catch (error) {
        warn(`${String(name)} failed: ${error?.code ?? ''} ${error?.message ?? error}`)
        reply(id, { result: formatToolErrorResult(error) })
      } finally {
        inFlightCalls.delete(id)
      }
      return
    }
    const extraHandler = options.extraMethods?.[method]
    if (typeof extraHandler === 'function') {
      const outcome = await extraHandler(params)
      return reply(
        id,
        outcome?.error !== undefined
          ? { error: outcome.error }
          : { result: outcome?.result ?? outcome },
      )
    }
    reply(id, { error: { code: -32601, message: `method not found: ${method}` } })
  }

  const lines = createInterface({ input, crlfDelay: Infinity })
  /** @type {any[]} */
  const queue = []
  let working = Promise.resolve()
  lines.on('line', (line) => {
    const text = line.trim()
    if (text === '') return
    let message
    try {
      message = JSON.parse(text)
    } catch {
      warn(`ignoring a line that is not JSON: ${text.slice(0, 120)}`)
      return
    }
    if (message === null || typeof message !== 'object') return
    if (message.method === undefined) {
      const settle = pendingResponses.get(message.id)
      if (settle !== undefined) {
        pendingResponses.delete(message.id)
        settle(parseRootUris(message.result))
      }
      return
    }
    if (message.method === 'notifications/cancelled' && message.params?.requestId !== undefined) {
      inFlightCalls.get(message.params.requestId)?.abort()
      return
    }
    queue.push(message)
    working = working.then(async () => {
      const next = queue.shift()
      if (next !== undefined) await handle(next)
    })
  })

  await new Promise((resolveClose) => lines.on('close', resolveClose))
  for (const controller of inFlightCalls.values()) controller.abort()
  await working
  await options.onClose?.()
  return { close: () => lines.close() }
}
