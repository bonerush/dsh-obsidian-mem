import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import { createDiagnostics } from '../lib/debug.js'
import { openSafeDiagnosticJournal } from '../lib/diagnostic-journal.js'
import { renameSyncWithRetry } from '../lib/fs-atomic.js'
import { readDshCredential } from '../lib/model-egress.js'
import { createHttpLlmRoute } from '../lib/model-transport.js'
import { createMemoryServices } from '../lib/services.js'
import { resolveBinding } from '../lib/vault.js'
import { workspaceActivity } from './activity.mjs'

import { runtimeSettings, validateSettings } from './runtime-settings.mjs'
export { runtimeSettings, validateSettings }
import { settingsPath, readSettings } from './settings.mjs'
export { settingsPath, readSettings }
const distillCredentialPath = (dataRoot) => join(dataRoot, 'codex', 'distill-credential.json')

export function saveSettings(dataRoot, raw) {
  savePrivateJson(settingsPath(dataRoot), validateSettings(raw))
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
      // Transport reports missing credential when absent.
    }
  }
  return createHttpLlmRoute({
    ...distill,
    ...(credential ? { env: { [distill.apiKeyEnv]: credential } } : {}),
  })
}

function savePrivateJson(target, value) {
  const temporary = `${target}.${randomUUID()}.tmp`
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    renameSyncWithRetry(temporary, target)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function openMemory(options = {}) {
  const { config, dataRoot, home, cwd } = runtimeSettings(options)
  const vaultPathKey = config.vaultPath.startsWith('~/')
    ? resolve(home, config.vaultPath.slice(2))
    : resolve(config.vaultPath)
  const queueHome = join(
    dataRoot,
    'codex',
    'queues',
    createHash('sha256').update(vaultPathKey).digest('hex'),
  )
  const queueRoot = join(queueHome, 'pending')
  const activity = workspaceActivity({ queueHome, cwd })
  const sink = openSafeDiagnosticJournal({ dataRoot, config })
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
  return {
    services,
    config,
    dataRoot,
    cwd,
    home,
    diagnostics,
    queueHome,
    queueRoot,
    bindingFor: (dir = cwd) =>
      resolveBinding({ cwd: dir, vaultRoot: config.vaultPath, mode: 'show', home }),
    activity,
  }
}
