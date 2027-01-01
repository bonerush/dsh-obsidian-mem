// @ts-check

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

import { WRITE_GUIDANCE } from '../lib/agent-memory.js'
import { executeMemoryTool } from '../lib/tool-registry.js'
import { TOOL_NAMES, TOOL_PARAMETERS } from '../lib/tool-schema.js'

const manifest = new URL('../package.json', import.meta.url)
const { name, version } = JSON.parse(readFileSync(manifest, 'utf8'))
export const PROTOCOL_VERSION = '2025-06-18'
export const SERVER_INFO = Object.freeze({ name, version })
export const TOOL_DESCRIPTIONS = Object.freeze({
  mem_search:
    'Search project memory and return ranked notes with their vault-relative paths. Omit scope for normal recall (project by default, context in unified mode). Use "global" for Methods/ and _meta/user.md. Use "all" only for an explicit request across projects. References never set local rules.',
  mem_read:
    'Read one note by its vault-relative path, preferring view="excerpt" (with section or fromLine/maxLines) for targeted low-token reads and view="full" when full body verification is needed. Only if you apply the note, optionally report its useRef via mem_admin(action="feedback", used=[useRef]).',
  mem_write: WRITE_GUIDANCE,
  mem_log:
    'Append one entry to the project day log under Daily/. With section "hot" it edits the controlled hot zone instead.',
  mem_brief:
    'Recall current constraints, progress, conventions and recent notes. In unified mode request section "workspace" only when asked about progress in known child folders.',
  mem_admin:
    'Vault maintenance: lint, index status/rebuild, bind (show/local/fork/retain), the project list, promote a note into Methods/, the pending job queue, curation (operation "status" reads the private cursor and review queue, "scan" runs one bounded pass), and diagnostics (a bounded, content-free ring of this process\'s decisions; it empties on restart). Unified mode supports only bind (show), projects, promote, hot and feedback. Feedback reports actual agent use, never user approval. Never change sharing or capture for the user.',
})

const SCHEMA_KEYS = ['items', 'enum', 'default', 'description']

/** @param {Record<string, any>} params @returns {object} */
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

export function listTools() {
  return TOOL_NAMES.map((name) => ({
    name,
    description: TOOL_DESCRIPTIONS[name],
    inputSchema: jsonSchemaFor(TOOL_PARAMETERS[name]),
  }))
}

/**
 * @param {{ services: Record<string, any>, cwd?: string, conversationId?: string|null, flushActivity?: () => Promise<void> }} memory
 * @param {string} name
 * @param {Record<string, any>} [args]
 * @param {{ usage?: {id: string, current: Function}|null, writeGuard?: Function, storageGuard?: Function, conversationId?: string|null, defaultSessionId?: string|null, signal?: AbortSignal, abortSignal?: AbortSignal, onAdminJobsRetry?: (memory: any, args: Record<string, any>, result: any) => Promise<void>|void }} [execOptions]
 * @returns {Promise<any>}
 */
export async function callMemoryTool(memory, name, args = {}, execOptions = {}) {
  const signal = execOptions.abortSignal ?? execOptions.signal
  const conversationId =
    execOptions.conversationId ?? memory?.conversationId ?? execOptions.defaultSessionId ?? null
  const hasConv = typeof conversationId === 'string' && conversationId !== ''
  const exec =
    hasConv ||
    signal !== undefined ||
    execOptions.writeGuard ||
    execOptions.usage ||
    execOptions.storageGuard
      ? {
          // Activity tracking may use a fallback ID. An explicit null always
          // disables learning, including on a reused Antigravity handle.
          usage: execOptions.usage
            ? { ...execOptions.usage, cwd: memory.cwd }
            : execOptions.usage === null || !execOptions.conversationId
              ? null
              : undefined,
          ...(signal !== undefined ? { signal } : {}),
          ...(execOptions.writeGuard ? { writeGuard: execOptions.writeGuard } : {}),
          ...(execOptions.storageGuard ? { storageGuard: execOptions.storageGuard } : {}),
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

/** @typedef {{ paths: string[], reason: string|null }} RootList */

/** @returns {RootList} */
function parseRootUris(result) {
  if (!Array.isArray(result?.roots)) return { paths: [], reason: 'roots-invalid' }
  if (result.roots.length === 0) return { paths: [], reason: 'roots-empty' }
  /** @type {string[]} */
  const paths = []
  let invalid = false
  for (const entry of result.roots) {
    if (typeof entry?.uri !== 'string' || !entry.uri.startsWith('file://')) continue
    try {
      paths.push(fileURLToPath(entry.uri))
      // URL parsing can silently strip controls, trailing spaces, queries
      // and fragments, or supply "/" for an absent path.
      if (
        !entry.uri.isWellFormed() ||
        /[\\?#\p{Cc}]| $/u.test(entry.uri) ||
        /\/(?:\.|%2e){1,2}(?:\/|$)/iu.test(entry.uri) ||
        !entry.uri.includes('/', 'file://'.length)
      )
        invalid = true
    } catch {
      // Keep the legacy path list, but never turn a partial reply into unique evidence.
    }
  }
  return { paths, reason: invalid || paths.length !== result.roots.length ? 'roots-invalid' : null }
}

function formatToolErrorResult(error) {
  const code = error?.code === undefined ? '' : `${error.code}: `
  return {
    content: [{ type: 'text', text: `${code}${error?.message ?? String(error)}` }],
    isError: true,
  }
}

// Icons are optional decoration. Never block MCP startup on a missing asset
// or send a local filesystem URL to a client. Older protocols stay unchanged.
function serverInfo(protocol, assets) {
  if (!assets?.length || protocol < '2025-11-25') return SERVER_INFO
  try {
    const icons = assets.map(({ file, theme }) => ({
      src: 'data:image/svg+xml;base64,' + readFileSync(file).toString('base64'),
      mimeType: 'image/svg+xml',
      sizes: ['any'],
      theme,
    }))
    return { ...SERVER_INFO, icons }
  } catch {
    return SERVER_INFO
  }
}

/**
 * @param {{
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   capabilities?: Record<string, any>,
 *   icons?: {file: URL, theme?: 'light'|'dark'}[],
 *   fixedWorkspace?: (() => string|null)|null,
 *   allowRootsChanged?: boolean,
 *   extraTools?: () => Array<object>,
 *   extraMethods?: Record<string, (params: any) => Promise<any>|any>,
 *   onCallTool: (input: { clientName:string|undefined, metadata:object|undefined, name: string, args: Record<string, any>, abortSignal: AbortSignal, awaitRoots: () => Promise<string[]|null>, awaitRootList: () => Promise<RootList|null>, rootsSignal: AbortSignal }) => Promise<{ raw?: boolean, value: any }>,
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
  let clientName
  /** @type {Map<any, (roots: RootList) => void>} */
  const pendingResponses = new Map()
  /** @type {Promise<RootList>|null} */
  let pendingRoots = null
  let initialRequest = false
  let initialized = false
  let rootRevision = new AbortController()
  /** @type {Map<string|number, AbortController>} */
  const inFlightCalls = new Map()
  const askRoots = () =>
    new Promise((resolveRoots) => {
      const id = nextId++
      pendingResponses.set(id, resolveRoots)
      send({ jsonrpc: '2.0', id, method: 'roots/list' })
      setTimeout(() => {
        if (pendingResponses.delete(id)) resolveRoots({ paths: [], reason: 'roots-timeout' })
      }, 2000).unref()
    })
  const awaitRootList = async () => {
    if (pendingRoots === null) return null
    const request = pendingRoots
    const revision = rootRevision
    const refreshed = await request
    if (pendingRoots === request) pendingRoots = null
    // Some clients wait for this first query before notifying initialized,
    // others reject it until they are ready. Retry discovery once, before
    // dispatch, and never revive a superseded request or replay a tool.
    if (
      initialRequest &&
      initialized &&
      revision === rootRevision &&
      ['roots-timeout', 'roots-unavailable'].includes(refreshed.reason)
    ) {
      initialRequest = false
      return askRoots()
    }
    initialRequest = false
    return refreshed
  }
  const awaitRoots = async () => (await awaitRootList())?.paths ?? null
  const fixedWorkspace = () =>
    typeof options.fixedWorkspace === 'function' ? options.fixedWorkspace() : null
  const refresh = (message) =>
    message.id === undefined &&
    message.method === 'notifications/roots/list_changed' &&
    options.allowRootsChanged !== false &&
    fixedWorkspace() === null
  const handle = async ({ message, rootsSignal }) => {
    const { id, method, params } = message
    if (id === undefined) {
      if (method === 'notifications/initialized') initialized = true
      if (refresh(message)) {
        initialRequest = false
        pendingRoots = askRoots()
      }
      return
    }
    if (method === 'initialize') {
      clientName = params?.clientInfo?.name
      const protocolVersion =
        typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION
      reply(id, {
        result: {
          protocolVersion,
          capabilities: options.capabilities ?? { tools: {} },
          serverInfo: serverInfo(protocolVersion, options.icons),
        },
      })
      if (params?.capabilities?.roots !== undefined && fixedWorkspace() === null) {
        initialRequest = true
        pendingRoots = askRoots()
      }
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
          clientName,
          metadata: params?._meta,
          abortSignal: controller.signal,
          awaitRoots,
          awaitRootList,
          rootsSignal,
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
        settle(
          message.error
            ? { paths: [], reason: 'roots-unavailable' }
            : parseRootUris(message.result),
        )
      }
      return
    }
    if (message.method === 'notifications/cancelled' && message.params?.requestId !== undefined) {
      inFlightCalls.get(message.params.requestId)?.abort()
      return
    }
    // Refreshes wait in the serial queue. Invalidate earlier calls at receipt
    // so clients that watch this signal cannot publish a stale result first.
    if (refresh(message)) {
      rootRevision.abort()
      rootRevision = new AbortController()
    }
    queue.push({ message, rootsSignal: rootRevision.signal })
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
