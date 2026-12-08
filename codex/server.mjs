#!/usr/bin/env node
// @ts-check
// Codex (MCP) adapter for the memory layer this repository ships as a DSH plugin.
//
// Why this file exists: DSH and Codex have incompatible extension models. The
// plugin itself is a Cordis host plugin — `ctx.tools.register`, `agent/session-start`,
// `ctx.llm` — and none of that exists in Codex. What *is* portable is everything
// under `lib/` and the shared MCP transport under `adapters/mcp-server.mjs`.
//
// stdout is the protocol channel. Nothing here may print to it: diagnostics go to
// stderr, and `console.log` is never used.
import { pathToFileURL } from 'node:url'

import {
  PROTOCOL_VERSION,
  SERVER_INFO,
  callMemoryTool as sharedCallMemoryTool,
  jsonSchemaFor,
  listTools,
  serveStdioMcp,
} from '../adapters/mcp-server.mjs'
import { resolveDataRoot } from '../lib/paths.js'
import { openMemory, readSettings } from './runtime.mjs'
import { wakeWorker } from './worker.mjs'

export { PROTOCOL_VERSION, SERVER_INFO, jsonSchemaFor, listTools, openMemory }

/**
 * Call one of the six plugin tools on an opened memory layer and shape its
 * result the way the DSH tool wrappers do, waking the detached worker when
 * retrying queued capture jobs under HTTP distillation.
 *
 * @param {object} memory - the handle `openMemory` returned.
 * @param {string} name - a name in `TOOL_NAMES`.
 * @param {object} [args] - parsed arguments object.
 * @param {{abortSignal?: AbortSignal}} [execOptions] - optional execution context.
 * @returns {Promise<unknown>} the JSON-serialisable tool answer.
 * @throws {RangeError} when the tool name or argument key/combination is invalid.
 */
export async function callMemoryTool(memory, name, args = {}, execOptions = {}) {
  return sharedCallMemoryTool(memory, name, args, {
    defaultSessionId: 'codex:mcp',
    onAdminJobsRetry: (opened) => {
      if (/** @type {any} */ (opened)?.config?.distill?.transport === 'http') {
        wakeWorker(/** @type {any} */ (opened).cwd)
      }
    },
    ...execOptions,
  })
}

/** ISO-8601 with milliseconds, for stderr diagnostics only. */
const stamp = () => new Date().toISOString()
const warn = (message) => process.stderr.write(`${stamp()} obsidian-mem(mcp): ${message}\n`)

/**
 * Serve the MCP stdio protocol on one connection.
 *
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, open?: Function }} [io] - injected for tests.
 * @returns {Promise<{ close: Function }>} resolves once the input ends.
 */
export async function serve(io = {}) {
  const open = io.open ?? openMemory

  /** @type {{ services: { close: Function }, config: object, dataRoot: string, cwd: string }|null} */
  let memory = null
  /** @type {string|null} */
  let settingsVersion = null
  let workspace = process.env.OBSIDIAN_MEM_CWD ?? null

  const openOnce = async (awaitRoots) => {
    const refreshed = await awaitRoots()
    if (refreshed !== null) {
      workspace = refreshed[0] ?? process.env.OBSIDIAN_MEM_CWD ?? null
    }
    const cwd = workspace ?? process.cwd()
    const raw = readSettings(resolveDataRoot())
    const version = JSON.stringify(raw)
    if (memory !== null && (settingsVersion !== version || memory.cwd !== cwd)) {
      await memory.services.close()
      memory = null
    }
    if (memory === null) {
      memory = open({ cwd, raw })
      settingsVersion = version
    }
    return memory
  }

  return serveStdioMcp({
    input: io.input,
    output: io.output,
    capabilities: { tools: {} },
    fixedWorkspace: () => process.env.OBSIDIAN_MEM_CWD ?? null,
    warn,
    async onCallTool({ name, args, abortSignal, awaitRoots }) {
      const opened = await openOnce(awaitRoots)
      return {
        value: await callMemoryTool(opened, name, args, { abortSignal }),
      }
    },
    async onClose() {
      await memory?.services?.close?.()
    },
  })
}

const isEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isEntry) {
  serve().catch((error) => {
    warn(`fatal: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}
