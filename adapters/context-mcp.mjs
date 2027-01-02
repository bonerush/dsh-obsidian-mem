// @ts-check
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readMemoryPolicy } from '../lib/context-policy.js'
import { resolveVaultRoot } from '../lib/paths.js'
import { resolveBinding } from '../lib/vault.js'

function inside(directory, parent) {
  const path = relative(parent, directory)
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}

// Codex can start this server inside the checkout or its installed plugin
// cache. Even a real Git repository there is not evidence of an active task.
async function projectLaunch(cwd, { vaultRoot, home }) {
  const checkout = fileURLToPath(new URL('../', import.meta.url))
  const plugins = join(process.env.CODEX_HOME ?? join(home, '.codex'), 'plugins')
  if (inside(cwd, checkout) || inside(cwd, (await resolveVaultRoot(plugins)).root)) return false
  const binding = await resolveBinding({ cwd, vaultRoot, home, mode: 'show' })
  return binding.kind === 'bound' || binding.reason === 'no-pointer'
}

async function workspaceFor(fixed, list, location, previous, turn) {
  if (fixed === null && list?.reason) return { reason: list.reason }
  const fromRoots = fixed === null && list !== null
  const missing = fromRoots ? 'roots-invalid' : 'cwd-missing'
  try {
    const paths = fixed !== null ? [fixed] : (list?.paths ?? [process.cwd()])
    const vault = await resolveVaultRoot(location.vaultRoot, { home: location.home })
    const directories = new Map()
    for (const path of new Set(paths)) {
      if (!isAbsolute(path)) return { reason: missing }
      const cwd = await realpath(path)
      const info = await stat(cwd, { bigint: true })
      if (!info.isDirectory()) return { reason: missing }
      if (inside(cwd, vault.root)) return { reason: 'vault' }
      directories.set(cwd, [cwd, info.dev, info.ino, info.birthtimeNs].join('/'))
    }
    const candidates = turn
      ? [...directories].filter(([, key]) => turn.matches(key))
      : [...directories]
    // A client may advertise the parent workspace while starting this
    // process in the active child. Both observations must agree with this
    // exact turn. Never walk the filesystem in search of a matching hash.
    if (turn && fromRoots && !candidates.length) {
      const child = await realpath(process.cwd())
      if (
        [...directories.keys()].some((parent) => inside(child, parent)) &&
        !inside(child, vault.root)
      ) {
        const info = await stat(child, { bigint: true })
        const key = [child, info.dev, info.ino, info.birthtimeNs].join('/')
        if (info.isDirectory() && turn.matches(key)) candidates.push([child, key])
      }
    }
    const identity = JSON.stringify([...directories.values()].sort())
    if (!candidates.length && turn) return { reason: 'turn-mismatch', identity }
    if (candidates.length !== 1) return { reason: 'ambiguous', identity }
    const [cwd] = candidates[0]
    // A live URI can start pointing to a new directory between tools. Only
    // the host can supply fresh roots, never a model-provided path or id.
    if (previous !== null && previous !== identity) return { reason: missing }
    if (!turn && fixed === null && !fromRoots && !(await projectLaunch(cwd, location))) {
      return { reason: 'cwd-unverified', identity }
    }
    return { cwd, identity }
  } catch {
    return { reason: missing }
  }
}

const workspaceHints = {
  'turn-mismatch':
    'The active turn does not match this workspace. Check the current folder and the prompt hook, then start a new turn.',
  'cwd-unverified':
    'Memory could not confirm the active project. Continue without memory when possible. To reconnect, open the project as a workspace root and check the prompt hook, or set OBSIDIAN_MEM_CWD for this server.',
  'cwd-missing':
    'The selected folder is unavailable or has changed. Reopen the workspace and restart the memory connection.',
  ambiguous:
    'Multiple workspace roots are open. Select one project or verify the current turn with the prompt hook.',
  'roots-empty': 'The host reported no workspace roots. Open the project folder first.',
  'roots-invalid':
    'The host reported an invalid or replaced root. Reopen the workspace to refresh its folders.',
  'roots-timeout':
    'The host did not provide its workspace roots in time. Refresh the workspace connection.',
  'roots-unavailable':
    'The host could not list its workspace roots. Reconnect after the project opens.',
  'roots-changed':
    'The workspace changed during the call. Check the active folder before continuing.',
  'policy-unavailable':
    'The vault sharing settings could not be verified. Check the selected vault and local settings.',
  vault: 'The memory vault cannot be the workspace. Open the project folder instead.',
}

function unavailable(name, reason) {
  if (reason === 'policy-changed')
    throw Object.assign(new Error('Memory settings changed before delivery.'), { code: reason })
  const message =
    workspaceHints[reason] ??
    'No verified workspace. Check the active project and its vault settings.'
  if (name === 'mem_brief') return { value: { status: 'unbound', reason, message } }
  throw Object.assign(new Error(message), { code: reason })
}

// A local session can only corroborate these explicit reads on its own.
// A mutation still needs an exact hook proof or a host-selected root.
// A Desktop runtime root also requires an existing registered project.
function inspection(name, args) {
  if (['mem_search', 'mem_brief', 'mem_read'].includes(name)) return true
  if (name !== 'mem_admin') return false
  return (
    (args?.action === 'bind' && (args.mode ?? 'show') === 'show') ||
    args?.action === 'projects' ||
    (args?.action === 'hot' && (args.operation ?? 'status') === 'status')
  )
}

/**
 * Keep the host-specific legacy workspace choice when unconfigured. In
 * unified mode only a trusted launch directory or a unique host root may
 * select a target. No field from a tool's arguments selects a workspace.
 * @param {{fixed:string|null,settings:Function,invoke:Function,close:Function,turnFor?: Function}} options
 */
export function workspaceDispatcher({ fixed, settings, invoke, close, turnFor }) {
  /** @type {import('../adapters/mcp-server.mjs').RootList|null} */
  let roots = null
  let identity = null
  let launchRefusal = null
  const knownPolicies = new Map()

  return async function dispatch({
    name,
    args,
    abortSignal,
    awaitRootList,
    rootsSignal,
    clientName,
    metadata,
  }) {
    const refreshed = await awaitRootList()
    if (refreshed !== null) {
      roots = refreshed
      identity = null
    }

    const { raw, location } = await settings()
    const policy = await readMemoryPolicy(location).catch(() => null)
    const store = JSON.stringify(location)
    if (!policy || policy.generation < (knownPolicies.get(store) ?? 0)) {
      await close()
      return unavailable(name, 'policy-unavailable')
    }
    knownPolicies.set(store, policy.generation)
    // The activity journal can yield after the service has checked its
    // results. Never ship those bytes under a different sharing decision.
    const rejectDelivery = (reason, value) => {
      const receipt = value?.receipt ?? value?.result?.receipt ?? value
      if (
        receipt?.txId &&
        typeof receipt.txId === 'string' &&
        /^[a-z0-9-]{1,80}$/iu.test(receipt.txId)
      ) {
        throw Object.assign(
          new Error(
            'Write committed. Do not retry. Check receipt ' +
              receipt.txId +
              '. Details withheld after a context change.',
          ),
          { code: 'write-committed' },
        )
      }
      return unavailable(name, reason)
    }
    const deliver = async (result) => {
      const { value } = result

      if (policy.enabled && rootsSignal.aborted) return rejectDelivery('roots-changed', value)
      let sameSettings = false
      try {
        sameSettings = JSON.stringify(await settings()) === JSON.stringify({ raw, location })
      } catch {
        // A setting being replaced is not evidence of unchanged consent.
      }
      const current = await readMemoryPolicy(location).catch(() => null)
      if (policy.enabled && rootsSignal.aborted) return rejectDelivery('roots-changed', value)
      // The legacy Antigravity app saves its own settings asynchronously.
      // Its acknowledgement may race the new fingerprint. This exception
      // admits only an acknowledged settings save, never a memory read.
      const saved =
        !policy.enabled &&
        name === 'mem_app_rpc' &&
        args?.action === 'settings' &&
        args?.payload?.action === 'save' &&
        value?.structuredContent?.ok === true &&
        !!value.structuredContent.value?.attempt
      if (!current || current.generation !== policy.generation || (!sameSettings && !saved)) {
        await close()
        return rejectDelivery('policy-changed', value)
      }
      return result
    }

    let writeGuard, turn
    const feedback = name === 'mem_admin' && args?.action === 'feedback'
    const explicit = fixed !== null || roots !== null
    // The feedback store rechecks this under its write lock. Post-delivery
    // checks alone cannot revoke an already committed observation.
    const current = async () => {
      if (roots?.reason || (!policy.enabled && roots && roots.paths.length !== 1)) return false
      if (turn && ((!explicit && turn.rootSelected === false) || !(await turn.current())))
        return false
      if (JSON.stringify(await settings()) !== JSON.stringify({ raw, location })) return false
      return !rootsSignal.aborted
    }
    const execute = (cwd, signal) =>
      invoke({
        name,
        args,
        abortSignal: signal,
        cwd,
        raw,
        policy,
        roots,
        location,
        writeGuard,
        usage:
          ['mem_read', 'mem_write', 'mem_search'].includes(name) || feedback
            ? { clientName, metadata, turn, current }
            : null,
      })
    if (!policy.enabled)
      return deliver(await execute(fixed ?? roots?.paths[0] ?? process.cwd(), abortSignal))
    if (refreshed !== null) await close()
    try {
      turn = await turnFor?.(location, clientName, metadata)
    } catch {
      return unavailable(name, 'turn-mismatch')
    }
    const boundWrite = !explicit && (name === 'mem_write' || name === 'mem_log' || feedback)
    const recover = turnFor && metadata && (explicit || boundWrite || inspection(name, args))
    if (
      launchRefusal &&
      (fixed !== null || !roots) &&
      !((turn || recover) && launchRefusal === 'cwd-unverified')
    )
      return unavailable(name, launchRefusal)
    let target = await workspaceFor(fixed, roots, location, identity, turn)
    if (recover && ['cwd-unverified', 'turn-mismatch'].includes(target.reason)) {
      // A stale stamp must not veto an already unique explicit root when
      // Desktop confirms exactly that folder. Never use this to pick one of
      // several roots, refine a parent root or override a fixed selection.
      const named = explicit ? await workspaceFor(fixed, roots, location, identity, null) : null
      if (!named?.reason) {
        const desktop = await turnFor(location, clientName, metadata, { desktop: true }).catch(
          () => null,
        )
        // A prompt hook can finish during discovery. Give its exact proof
        // one last look before invoking anything. Never replay a tool call.
        const local = boundWrite && !desktop?.rootSelected ? null : desktop
        const proof = local ?? (await turnFor(location, clientName, metadata).catch(() => null))
        if (proof) {
          const candidate = await workspaceFor(fixed, roots, location, identity, proof)
          if (!candidate.reason && (!named || named.cwd === candidate.cwd)) {
            if (boundWrite && local) writeGuard = () => local.current().catch(() => false)
            turn = proof
            target = candidate
          }
        }
      }
    }
    if (rootsSignal.aborted) return unavailable(name, 'roots-changed')
    if (target.reason) {
      // Later turn evidence can select one of these same directories.
      // A replacement or unreadable root still needs a fresh host list.
      if (target.identity) identity ??= target.identity
      if (target.reason === 'turn-mismatch' || target.reason === 'ambiguous')
        return unavailable(name, target.reason)
      if (fixed !== null || roots === null) launchRefusal = target.reason
      else if (!roots.reason) roots = { ...roots, reason: target.reason }
      await close()
      return unavailable(name, target.reason)
    }
    identity = target.identity

    const signal = AbortSignal.any([abortSignal, rootsSignal])
    let result
    try {
      result = await execute(target.cwd, signal)
    } catch (error) {
      if (!rootsSignal.aborted) throw error
      return unavailable(name, 'roots-changed')
    }
    if (rootsSignal.aborted) return rejectDelivery('roots-changed', result.value)
    if (turn && !(await turn.current().catch(() => false)))
      return rejectDelivery('turn-mismatch', result.value)
    const verified = await workspaceFor(fixed, roots, location, identity, turn)
    if (verified.reason) return rejectDelivery(verified.reason, result.value)
    return deliver(result)
  }
}
