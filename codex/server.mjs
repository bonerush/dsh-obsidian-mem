#!/usr/bin/env node
// @ts-check
import { pathToFileURL } from 'node:url'

import {
  PROTOCOL_VERSION,
  SERVER_INFO,
  callMemoryTool as sharedCallMemoryTool,
  jsonSchemaFor,
  listTools,
  serveStdioMcp,
} from '../adapters/mcp-server.mjs'
import { workspaceDispatcher } from '../adapters/context-mcp.mjs'
import { resolveDataRoot } from '../lib/paths.js'
import { openMemory, readSettings, runtimeSettings } from './runtime.mjs'
import { wakeWorker } from './worker.mjs'
import { codexInvocation, codexTurn, permittedStorage, permittedUsage } from './turn-workspace.mjs'

export { PROTOCOL_VERSION, SERVER_INFO, jsonSchemaFor, listTools, openMemory }

/**
 * @param {object} memory
 * @param {string} name
 * @param {object} [args]
 * @param {{abortSignal?: AbortSignal, conversationId?: string, writeGuard?: Function, storageGuard?: Function, usage?: {id: string, current: Function}|null}} [execOptions]
 * @returns {Promise<unknown>}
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

// Workspace resolution and permission to report a memory use are separate.
function usageIdentity(host, policy, memory) {
  if (!host) return null
  try {
    const invocation = codexInvocation(host.clientName, host.metadata)
    if (!invocation || (policy.enabled && host.turn?.session !== invocation.session)) return null
    return {
      id: 'codex:' + invocation.session,
      epoch: invocation.turn,
      current: async () =>
        (await host.current()) && (await permittedUsage(memory, policy, invocation)),
    }
  } catch {
    return null
  }
}

const warn = (message) =>
  process.stderr.write(`${new Date().toISOString()} obsidian-mem(mcp): ${message}\n`)

/**
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, open?: Function }} [io]
 * @returns {Promise<{ close: Function }>}
 */
export async function serve(io = {}) {
  const open = io.open ?? openMemory
  /** @type {{ services: { close: Function }, config: object, dataRoot: string, cwd: string }|null} */
  let memory = null
  /** @type {string|null} */
  let settingsVersion = null
  const fixed = process.env.OBSIDIAN_MEM_CWD ?? null
  const close = async () => {
    await memory?.services.close()
    memory = null
  }
  const openOnce = async (cwd, raw, generation) => {
    const version = JSON.stringify([raw, generation])
    if (memory !== null && (settingsVersion !== version || memory.cwd !== cwd)) {
      await close()
    }
    if (memory === null) {
      memory = open({ cwd, raw })
      settingsVersion = version
    }
    return memory
  }
  const assets = new URL('./marketplace/plugins/dsh-obsidian-mem/assets/', import.meta.url)
  return serveStdioMcp({
    input: io.input,
    output: io.output,
    capabilities: { tools: {} },
    icons: [
      { file: new URL('brain.svg', assets), theme: 'light' },
      { file: new URL('brain-dark.svg', assets), theme: 'dark' },
    ],
    fixedWorkspace: () => fixed,
    warn,
    onCallTool: workspaceDispatcher({
      turnFor: codexTurn,
      fixed,
      close,
      settings() {
        const raw = readSettings(resolveDataRoot())
        const { config, dataRoot, home } = runtimeSettings({ raw, cwd: fixed ?? '' })
        return { raw, location: { vaultRoot: config.vaultPath, dataRoot, home } }
      },
      async invoke({ name, args, cwd, raw, abortSignal, policy, writeGuard, usage: host }) {
        const opened = await openOnce(cwd, raw, policy.generation)
        const usage = usageIdentity(host, policy, opened)
        const storageGuard = async () => {
          const invocation = codexInvocation(host?.clientName, host?.metadata)
          return (
            !invocation ||
            (await permittedStorage(opened.dataRoot, invocation, host.turn?.rootSelected === true))
          )
        }
        return {
          value: await callMemoryTool(opened, name, args, {
            abortSignal,
            writeGuard,
            storageGuard,
            usage,
          }),
        }
      },
    }),
    onClose: close,
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serve().catch((error) => {
    warn(`fatal: ${error?.stack ?? error}`)
    process.exitCode = 1
  })
}
