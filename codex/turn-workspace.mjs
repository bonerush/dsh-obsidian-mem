// @ts-check
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { memoryPolicyTarget, readMemoryPolicy } from '../lib/context-policy.js'
import { isInside, resolveVaultRoot } from '../lib/paths.js'
import { readPrivateJson, writePrivateJsonAtomic } from '../lib/private-state.js'
import { sha256Hex } from '../lib/registry.js'

const valid = (id) =>
  typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(id)
const file = (root, session) => join(root, 'codex-turns', sha256Hex(session) + '.json')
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

/** Record just enough to corroborate a candidate directory. The hook has no
 * need to open the memory service, read the vault or save any prompt text.
 */
export async function rememberTurn(input) {
  const { session_id: session, turn_id: turn, cwd } = input
  if (!valid(session) || !valid(turn) || !isAbsolute(cwd)) return
  const { runtimeSettings } = await import('./runtime.mjs')
  const { config, home, dataRoot } = runtimeSettings({ cwd })
  const location = { vaultRoot: config.vaultPath, home, dataRoot }
  if (!config.enabled || !(await readMemoryPolicy(location)).enabled) return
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
  const path = file(dataRoot, session)
  await secure(path)
  const stamp = proof(
    session,
    turn,
    target,
    [resolved, info.dev, info.ino, info.birthtimeNs].join('/'),
  )
  await writePrivateJsonAtomic(path, { stamp }, { root: dataRoot, maxBytes: 256, durable: false })
}

/** Match only host metadata, never fields in tools/call arguments. A match
 * cannot nominate any path. It can distinguish verified roots or confirm
 * the launch directory on Codex clients that don't advertise roots.
 */
export async function codexTurn(location, clientName, meta) {
  if (clientName !== 'codex-mcp-client') return null
  const facts = meta?.['x-codex-turn-metadata']
  if (!facts) return null
  const { session_id: session, turn_id: turn } = facts
  if (!valid(session) || !valid(turn)) return null
  if (meta.threadId !== session || meta.sessionId !== session || facts.thread_id !== session)
    mismatch()
  const path = file(location.dataRoot, session)
  const read = async () => {
    if (!(await secure(path))) return null
    const data = await readPrivateJson(path, { root: location.dataRoot, maxBytes: 256 })
    if (!/^[a-f0-9]{64}$/u.test(data?.stamp)) mismatch()
    return data.stamp
  }
  const stamp = await read()
  if (!stamp) return null
  const target = await memoryPolicyTarget(location)
  return {
    matches: (identity) => stamp === proof(session, turn, target, identity),
    current: async () => stamp === (await read()),
  }
}
