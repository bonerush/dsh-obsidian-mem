// @ts-check
// Shared stdio JSON-RPC MCP transport, JSON Schema derivation, strict
// tool execution delegation (`executeMemoryTool`), and `roots/list` handshake
// used by `codex/server.mjs` and `antigravity/server.mjs`.
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { executeMemoryTool } from '../lib/tool-registry.js'
import { TOOL_NAMES, TOOL_PARAMETERS } from '../lib/tool-schema.js'

/** The MCP protocol revision advertised by shared stdio servers. */
export const PROTOCOL_VERSION = '2025-06-18'
/** Shared server metadata returned during MCP `initialize`. */
export const SERVER_INFO = Object.freeze({ name: 'dsh-obsidian-mem', version: '3.0.0' })

/** Canonical concise MCP descriptions for the six shared memory tools. */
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

/**
 * Convert one `TOOL_PARAMETERS` entry into strict JSON Schema (`additionalProperties: false`).
 *
 * @param {Record<string, any>} params - one entry of `TOOL_PARAMETERS`.
 * @returns {object} JSON Schema object for MCP `inputSchema`.
 */
export function jsonSchemaFor(params) {
  /** @type {Record<string, any>} */
  const properties = {}
  /** @type {string[]} */
  const required = []
  for (const [key, spec] of Object.entries(params ?? {})) {
    /** @type {Record<string, any>} */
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
 * List the six core MCP tool definitions derived from `TOOL_PARAMETERS`.
 *
 * @returns {Array<{name: string, description: string, inputSchema: object}>} tool descriptors.
 */
export function listTools() {
  return TOOL_NAMES.map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: jsonSchemaFor(TOOL_PARAMETERS[name]),
  }))
}

/**
 * Execute one of the six canonical memory tools through {@link executeMemoryTool},
 * wiring cooperative abort signal, optional session header, retry hooks, and
 * cross-process graph activity flushing.
 *
 * @param {{
 *   services: Record<string, any>,
 *   cwd?: string,
 *   conversationId?: string|null,
 *   flushActivity?: () => Promise<void>,
 * }} memory - opened memory handle.
 * @param {string} name - tool name in `TOOL_NAMES`.
 * @param {Record<string, any>} [args] - parsed tool arguments object.
 * @param {{
 *   conversationId?: string|null,
 *   defaultSessionId?: string|null,
 *   signal?: AbortSignal,
 *   abortSignal?: AbortSignal,
 *   onAdminJobsRetry?: (memory: any, args: Record<string, any>, result: any) => Promise<void>|void,
 * }} [execOptions] - host-specific execution options.
 * @returns {Promise<any>} tool result payload (with `searchEnvelope` applied for `mem_search`).
 */
export async function callMemoryTool(memory, name, args = {}, execOptions = {}) {
  const signal = execOptions.abortSignal ?? execOptions.signal
  const conversationId =
    execOptions.conversationId ?? memory?.conversationId ?? execOptions.defaultSessionId ?? null
  const exec =
    (typeof conversationId === 'string' && conversationId !== '') || signal !== undefined
      ? {
          ...(signal !== undefined ? { signal } : {}),
          ...(typeof conversationId === 'string' && conversationId !== ''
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
  if (typeof memory?.flushActivity === 'function') {
    await memory.flushActivity()
  }
  return result
}

function parseRootUris(result) {
  const entries = Array.isArray(result?.roots) ? result.roots : []
  /** @type {string[]} */
  const paths = []
  for (const entry of entries) {
    const uri = entry?.uri
    if (typeof uri !== 'string' || !uri.startsWith('file://')) continue
    try {
      paths.push(fileURLToPath(uri))
    } catch {
      // Ignore malformed file:// URIs cleanly.
    }
  }
  return paths
}

/**
 * Format an error payload for MCP `tools/call` responses.
 *
 * @param {any} error - thrown exception.
 * @returns {{content: Array<{type: 'text', text: string}>, isError: true}} error result envelope.
 */
function formatToolErrorResult(error) {
  const code = error?.code === undefined ? '' : `${error.code}: `
  const message = error?.message ?? String(error)
  return {
    content: [{ type: 'text', text: `${code}${message}` }],
    isError: true,
  }
}

/**
 * Serve one newline-delimited JSON-RPC 2.0 MCP connection on stdio with
 * serialized request execution, `roots/list` negotiation, cancellation signals,
 * and host-pluggable tool/resource/prompt extensions.
 *
 * @param {{
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   capabilities?: Record<string, any>,
 *   fixedWorkspace?: (() => string|null)|null,
 *   allowRootsChanged?: boolean,
 *   extraTools?: () => Array<object>,
 *   extraMethods?: Record<string, (params: any) => Promise<any>|any>,
 *   onCallTool: (input: {
 *     name: string,
 *     args: Record<string, any>,
 *     abortSignal: AbortSignal,
 *     awaitRoots: () => Promise<string[]|null>,
 *   }) => Promise<{ raw?: boolean, value: any }>,
 *   onClose?: () => Promise<void>|void,
 *   warn?: (message: string) => void,
 * }} options - server behavior hooks and stdio streams.
 * @returns {Promise<{ close: () => void }>} resolves when input closes and pending work settles.
 */
export async function serveStdioMcp(options) {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const warn =
    options.warn ??
    ((message) =>
      process.stderr.write(`${new Date().toISOString()} obsidian-mem(mcp): ${message}\n`))
  const send = (message) => output.write(`${JSON.stringify(message)}\n`)

  let nextId = 1
  /** @type {Map<any, (roots: string[]) => void>} */
  const pendingResponses = new Map()
  /** @type {Promise<string[]>|null} */
  let pendingRoots = null
  /** @type {Map<string|number, AbortController>} */
  const inFlightCalls = new Map()

  const askRoots = () =>
    new Promise((resolveRoots) => {
      const id = nextId
      nextId += 1
      pendingResponses.set(id, resolveRoots)
      send({ jsonrpc: '2.0', id, method: 'roots/list' })
      // A client that ignores roots/list must never stall the first tool call.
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

    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion
        const supportsRoots = params?.capabilities?.roots !== undefined
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: typeof asked === 'string' ? asked : PROTOCOL_VERSION,
            capabilities: options.capabilities ?? { tools: {} },
            serverInfo: SERVER_INFO,
          },
        })
        // Never await roots inside initialize: responses ride the same serialized queue.
        if (supportsRoots && fixedWorkspace() === null) {
          pendingRoots = askRoots()
        }
        return
      }
      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} })
        return
      case 'tools/list':
        send({
          jsonrpc: '2.0',
          id,
          result: { tools: [...listTools(), ...(options.extraTools?.() ?? [])] },
        })
        return
      case 'tools/call': {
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
            : {
                content: [{ type: 'text', text: JSON.stringify(outcome?.value, null, 2) }],
              }
          send({ jsonrpc: '2.0', id, result })
        } catch (error) {
          warn(`${String(name)} failed: ${error?.code ?? ''} ${error?.message ?? error}`)
          send({ jsonrpc: '2.0', id, result: formatToolErrorResult(error) })
        } finally {
          inFlightCalls.delete(id)
        }
        return
      }
      default: {
        const extraHandler = options.extraMethods?.[method]
        if (typeof extraHandler === 'function') {
          const outcome = await extraHandler(params)
          if (outcome?.error !== undefined) {
            send({ jsonrpc: '2.0', id, error: outcome.error })
          } else {
            send({ jsonrpc: '2.0', id, result: outcome?.result ?? outcome })
          }
          return
        }
        send({
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `method not found: ${method}` },
        })
      }
    }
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
    // Serialise requests so two tool calls cannot interleave inside one vault lock.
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
