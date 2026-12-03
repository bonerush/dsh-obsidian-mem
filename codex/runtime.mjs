import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { validateConfig } from '../lib/config.js'
import { createDiagnostics } from '../lib/debug.js'
import { openDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { renameSyncWithRetry } from '../lib/fs-atomic.js'
import { createHttpLlmRoute } from '../lib/model-transport.js'
import { resolveDataRoot } from '../lib/paths.js'
import { createMemoryServices } from '../lib/services.js'
import { resolveBinding } from '../lib/vault.js'
import { readDshCredential } from '../tools/embed-gateway/launch.mjs'
import { workspaceActivity } from './activity.mjs'

export function settingsPath(dataRoot) {
  return join(dataRoot, 'codex', 'settings.json')
}

export function readSettings(dataRoot) {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dataRoot), 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
      throw new TypeError('Codex memory settings must be a JSON object')
    return raw
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
}

export function validateSettings(raw) {
  const config = validateConfig(raw)
  if (config.distill.transport === 'http') {
    if (!config.distill.model || !config.distill.provider)
      throw new Error('HTTP distillation requires distill.provider and distill.model')
    createHttpLlmRoute(config.distill)
  }
  return config
}

export function saveSettings(dataRoot, raw) {
  savePrivateJson(settingsPath(dataRoot), validateSettings(raw))
}

function distillCredentialPath(dataRoot) {
  return join(dataRoot, 'codex', 'distill-credential.json')
}

export function saveDistillCredentialRef(dataRoot, { endpoint, apiKeyEnv, ref }) {
  savePrivateJson(distillCredentialPath(dataRoot), { endpoint, apiKeyEnv, ref })
}

export function distillRoute({ dataRoot, config }) {
  const { distill } = config
  let credential
  if (distill.apiKeyEnv && !process.env[distill.apiKeyEnv]?.trim()) {
    try {
      const source = JSON.parse(readFileSync(distillCredentialPath(dataRoot), 'utf8'))
      if (
        source.endpoint === distill.endpoint &&
        source.apiKeyEnv === distill.apiKeyEnv &&
        typeof source.ref === 'string' &&
        /^[\w.-]+$/u.test(source.ref)
      ) {
        credential = readDshCredential(
          source.ref,
          join(dirname(dirname(dataRoot)), '.credentials.yaml'),
        )
      }
    } catch {
      // The transport reports a missing credential if neither approved source has one.
    }
  }
  return createHttpLlmRoute({
    ...distill,
    ...(credential ? { env: { [distill.apiKeyEnv]: credential } } : {}),
  })
}

function savePrivateJson(target, value) {
  const temporary = target + '.' + randomUUID() + '.tmp'
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSyncWithRetry(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function openMemory(options = {}) {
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
  const vaultPathKey = config.vaultPath.startsWith('~/')
    ? resolve(home, config.vaultPath.slice(2))
    : resolve(config.vaultPath)
  const vaultKey = createHash('sha256').update(vaultPathKey).digest('hex')
  const queueHome = join(dataRoot, 'codex', 'queues', vaultKey)
  const queueRoot = join(queueHome, 'pending')
  const activity = workspaceActivity({ queueHome, cwd })
  let sink = null
  try {
    sink = openDiagnosticJournal({ dataRoot, config })
  } catch {
    // The memory tools remain usable when the optional journal is unavailable.
  }
  const diagnostics = createDiagnostics({
    logger: { info: (line) => process.stderr.write(line + '\n') },
    sink,
  })
  const services = createMemoryServices({
    config,
    dataRoot,
    cwd,
    home,
    diagnostics,
    queueRoot,
    onAccess: (_sessionId, paths, kind) => activity.record(paths, kind),
  })
  const bindingFor = (workingDirectory = cwd) =>
    resolveBinding({ cwd: workingDirectory, vaultRoot: config.vaultPath, mode: 'show', home })
  return {
    services,
    config,
    dataRoot,
    cwd,
    home,
    diagnostics,
    queueHome,
    queueRoot,
    bindingFor,
    activity,
  }
}
