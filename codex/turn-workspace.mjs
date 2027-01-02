// @ts-check
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { memoryPolicyTarget, readMemoryPolicy } from '../lib/context-policy.js'
import { isInside, resolveVaultRoot, captureDirectory, resolveDataRoot } from '../lib/paths.js'
import { hookEnabled, readSettings } from './settings.mjs'
import { requestIntent } from '../lib/recall-cues.js'
import {
  readPrivateJson,
  writePrivateJsonAtomic,
  acquirePrivateLock,
} from '../lib/private-state.js'
import { desktopContext } from './desktop-turn.mjs'
import { sha256Hex } from '../lib/registry.js'

const valid = (id) =>
  typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)
const file = (root, session) => join(root, 'codex-turns', sha256Hex(session) + '.json')
const usageFile = (root, session) => join(root, 'codex-usage', sha256Hex(session) + '.json')
const useStamp = (session, turn, cwd, generation, target) =>
  sha256Hex(JSON.stringify([session, turn, cwd, captureDirectory(cwd), generation, target]))
const proof = (session, turn, vault, identity) =>
  sha256Hex(JSON.stringify([session, turn, vault, identity]))
const mismatch = () => {
  throw new Error('Unverified turn')
}

async function secure(path) {
  for (const part of [dirname(path), path]) {
    const info = await lstat(part).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!info) return false
    if (part === path ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) mismatch()
    if (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) mismatch()
  }
  return true
}

// Serialize the decision before resolving the directory. If the project
// changes during that work, the previous grant must still be retired.
async function refreshUsage(root, session, resolveGrant) {
  const path = usageFile(root, session)
  const release = await acquirePrivateLock({ path, root })
  try {
    const exists = await secure(path)
    const decision = await resolveGrant()
    if (decision || exists)
      await writePrivateJsonAtomic(path, decision ?? {}, { root, maxBytes: 256, durable: false })
  } finally {
    await release()
  }
}

/** An opt-out can veto retention without granting any workspace access. */
export async function revokeUsage({ session_id: session, prompt }) {
  if (!valid(session)) return
  const root = resolveDataRoot()
  const intent = typeof prompt === 'string' ? requestIntent(prompt) : null
  const veto = (intent?.declinesStorage || intent?.refused) && readSettings(root).enabled !== false
  if (!veto && !(await secure(usageFile(root, session)))) return
  await refreshUsage(root, session, async () => ({ blocked: true }))
}

/** A missed hook grants no learning rights and leaves explicit tools available. */
export async function permittedStorage(root, { session, turn }, desktop) {
  const path = usageFile(root, session)
  if (!(await secure(path))) return true
  const current = await readPrivateJson(path, { root, maxBytes: 256 })
  return current?.blocked !== true && (desktop || current?.active === sha256Hex(turn))
}

/** Corroborate a workspace and an active reporting turn independently. */
export async function rememberTurn(input) {
  const { session_id: session, turn_id: turn, cwd } = input
  if (!valid(session) || !valid(turn) || !isAbsolute(cwd)) return
  const { runtimeSettings } = await import('./runtime-settings.mjs')
  const settings = runtimeSettings({ cwd })
  if (!settings.config.enabled) return
  const veto = typeof input.prompt === 'string' && requestIntent(input.prompt).declinesStorage
  await refreshUsage(settings.dataRoot, session, async () => {
    const usage = await witness(input, settings, veto).catch(() => null)
    return veto ? { blocked: true } : { active: sha256Hex(turn), ...(usage ? { usage } : {}) }
  })
}

async function witness(
  { session_id: session, turn_id: turn, cwd, prompt },
  { config, dataRoot, home },
  veto,
) {
  const location = { vaultRoot: config.vaultPath, home, dataRoot }
  const policy = await readMemoryPolicy(location)
  const eligible =
    config.autoCapture &&
    config.recallLearning &&
    config.injectBrief &&
    typeof prompt === 'string' &&
    !veto
  if (!policy.enabled && !eligible) return
  const resolved = await realpath(cwd)
  const info = await stat(resolved, { bigint: true })
  if (!info.isDirectory() || !info.ino || info.birthtimeNs <= 0n) return
  const vault = await resolveVaultRoot(config.vaultPath, { home })
  const profile = await resolveVaultRoot(process.env.CODEX_HOME || join(home, '.codex'), { home })
  if (
    isInside(await realpath(home), resolved) ||
    isInside(resolved, profile.root) ||
    isInside(resolved, vault.root) ||
    isInside(resolved, await realpath(dataRoot)) ||
    isInside(vault.root, resolved)
  )
    return
  const target = await memoryPolicyTarget(location)
  const usage = eligible ? useStamp(session, turn, resolved, policy.generation, target) : null
  if (!policy.enabled) {
    // A legacy prompt must never create a workspace-selection credential.
    // Only bound callers can later use the independent reporting nonce.
    const { resolveBinding } = await import('../lib/vault.js')
    const binding = await resolveBinding({ ...location, cwd, mode: 'show' })
    if (
      binding.kind !== 'bound' ||
      !binding.registered ||
      policy.excludedProjects.includes(binding.projectId)
    )
      return
    return usage
  }
  const path = file(dataRoot, session)
  await secure(path)
  const stamp = proof(
    session,
    turn,
    target,
    [resolved, info.dev, info.ino, info.birthtimeNs].join('/'),
  )
  await writePrivateJsonAtomic(path, { stamp }, { root: dataRoot, maxBytes: 256, durable: false })
  return usage
}

/** Only the current prompt, with a live permission to retain observations,
 * may spend a use reference. A Desktop fallback is never sufficient. */
export async function permittedUsage({ dataRoot, cwd, config, home }, policy, { session, turn }) {
  const path = usageFile(dataRoot, session)
  if (!(await hookEnabled('userPromptSubmit')) || !(await secure(path))) return false
  const grant = await readPrivateJson(path, { root: dataRoot, maxBytes: 256 })
  const target = await memoryPolicyTarget({ dataRoot, home, vaultRoot: config.vaultPath })
  return grant?.usage === useStamp(session, turn, await realpath(cwd), policy.generation, target)
}

/** Read identity only from consistent, native host metadata. This grants no path. */
export function codexInvocation(clientName, meta) {
  if (clientName !== 'codex-mcp-client') return null
  const facts = meta?.['x-codex-turn-metadata']
  if (!facts) return null
  const { session_id: session, turn_id: turn } = facts
  if (!valid(session) || !valid(turn)) return null
  if (
    (meta.threadId === undefined && meta.sessionId === undefined) ||
    [meta.threadId, meta.sessionId, facts.thread_id].some(
      (id) => id !== undefined && id !== session,
    )
  )
    mismatch()
  return { session, turn }
}

/** A match can distinguish verified roots or confirm the launch directory
 * on Codex clients that don't advertise roots.
 */
export async function codexTurn(location, clientName, meta, { desktop = false } = {}) {
  const invocation = codexInvocation(clientName, meta)
  if (!invocation) return null
  const { session, turn } = invocation
  const path = file(location.dataRoot, session)
  const read = async () => {
    if (!(await secure(path))) return null
    const data = await readPrivateJson(path, { root: location.dataRoot, maxBytes: 256 })
    if (!/^[a-f0-9]{64}$/u.test(data?.stamp)) mismatch()
    return data.stamp
  }
  const stamp = await read()
  if (!stamp && !desktop) return null
  const target = await memoryPolicyTarget(location)
  if (desktop) {
    const exact = (identity) => proof(session, turn, target, identity)
    const check = () =>
      desktopContext(
        location,
        session,
        turn,
        (identity, earlier) =>
          !stamp ||
          stamp === exact(identity) ||
          [...earlier].some((id) => stamp === proof(session, id, target, identity)),
      )
    const host = await check()
    if (!host) return null
    return {
      session,
      rootSelected: host.rootSelected,
      matches: (identity) => identity === host.identity,
      current: async () => {
        const now = await check()
        if (now?.fileId !== host.fileId || now.identity !== host.identity) return false
        if (host.rootSelected && !now.rootSelected) return false
        // The prompt hook may have finished while this call was running.
        // Accept only an unchanged stamp or proof for this exact invocation.
        const fresh = await read()
        return fresh === stamp || fresh === exact(host.identity)
      },
    }
  }
  return {
    session,
    matches: (identity) => stamp === proof(session, turn, target, identity),
    current: async () => stamp === (await read()),
  }
}
