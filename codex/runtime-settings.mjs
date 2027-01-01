import { homedir } from 'node:os'
import { validateConfig } from '../lib/config.js'
import { resolveDataRoot } from '../lib/paths.js'
import { createHttpLlmRoute } from '../lib/model-transport.js'
import { readSettings } from './settings.mjs'

export function validateSettings(raw) {
  const config = validateConfig(raw)
  if (config.distill.transport === 'http') {
    if (!config.distill.model || !config.distill.provider) {
      throw new Error('HTTP distillation requires distill.provider and distill.model')
    }
    createHttpLlmRoute(config.distill)
  }
  return config
}

/** Resolve exactly the settings used by hooks and MCP, without opening a workspace. */
export function runtimeSettings(options = {}) {
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? process.env.OBSIDIAN_MEM_CWD ?? process.cwd()
  const dataRoot = resolveDataRoot(options.dshHome ?? process.env.DSH_HOME ?? undefined)
  const raw = options.raw ?? readSettings(dataRoot)
  const vaultPath = options.vaultPath ?? process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = options.bindHint ?? process.env.OBSIDIAN_MEM_BIND_HINT
  const config = validateSettings({
    ...raw,
    ...(vaultPath === undefined ? {} : { vaultPath }),
    ...(rawBindHint === undefined
      ? {}
      : { bindHint: !/^(?:0|false)$/i.test(String(rawBindHint).trim()) }),
  })
  return { config, dataRoot, home, cwd }
}

/** A prompt witness needs the current scope only. Opening the service graph
 * here would load the search and capture engines for every agent-led turn. */
export async function eventContext({ cwd }) {
  const state = runtimeSettings({ cwd })
  const { memorySelection } = await import('../lib/context-runtime.js')
  const { resolveBinding } = await import('../lib/vault.js')
  return {
    ...state,
    services: { selectionFor: () => memorySelection(state, cwd), close: async () => {} },
    bindingFor: () =>
      resolveBinding({ cwd, home: state.home, vaultRoot: state.config.vaultPath, mode: 'show' }),
  }
}
