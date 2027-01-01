// @ts-check
import { randomBytes } from 'node:crypto'
import { captureDirectory } from './paths.js'
import { assertUsageRefs } from './tool-schema.js'

const TTL = 15 * 60_000
const MAX_PENDING = 128
const grants = new WeakMap()

// Pending receipts keep only this revocable flag, never a host session.
function grantFor(session) {
  if (!grants.has(session)) grants.set(session, { allowed: true })
  return grants.get(session)
}

/** Revocation is permanent for old receipts, even if a later turn opts in. */
export function setUsageAllowed(session, allowed) {
  if (!session || typeof session !== 'object') return
  const grant = grantFor(session)
  if (allowed !== true) grant.allowed = false
  else if (!grant.allowed) grants.delete(session)
}

/** Host-only activity signals must also respect the current turn veto. */
export const usageAllowed = (session) => grants.get(session)?.allowed !== false

/** Capture the original veto before a proactive write starts. A later
 * grant must not reopen a write that was in flight during a refusal. */
export function storagePermission(exec) {
  const owner = exec?.agent?.session
  const grant = owner && grantFor(owner)
  return async () => {
    if (exec?.storageGuard && !(await exec.storageGuard())) return false
    return !owner || (grant.allowed && owner === exec.agent.session)
  }
}

// Keep the exact excerpt and any anchor intact. If the optional field
// cannot fit, the same read without learning remains a valid result.
function attach(value, fields) {
  const out = { ...value, ...fields }
  if (out.view === 'excerpt') {
    const chars = [...JSON.stringify(out)].length
    out.chars = chars + String(chars).length - String(value.chars).length
    if (out.chars > out.maxChars) return null
  }
  return out
}

function offer(value, proof) {
  const newRef = () => randomBytes(16).toString('base64url')
  if (!proof.lines) {
    const useRef = newRef()
    return { out: attach(value, { useRef }), entries: [{ useRef, proof }] }
  }
  // The visible profile lines share an authorization check but each
  // declaration spends a distinct capability. Never truncate the read.
  const entries = proof.lines.map((item) => ({ ...item, useRef: newRef() }))
  while (entries.length) {
    const useRefs = entries.map(({ line, useRef }) => ({ line, useRef }))
    const out = attach(value, { useRefs })
    if (out) return { out, entries }
    entries.pop()
  }
  return { out: null, entries }
}

/** Freeze host identity before the first await. No tool argument carries it. */
export function usageSession(exec, signal) {
  const identity = () => (exec?.usage === undefined ? exec?.agent?.session?.header : exec.usage)
  const { id: sessionId, cwd } = identity() ?? {}
  const epoch = exec?.usage?.epoch
  if (
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    sessionId === 'codex:mcp' ||
    sessionId.length > 256
  )
    return null
  const owner = exec.usage ? null : exec.agent?.session
  const grant = owner && grantFor(owner)
  if (grant?.allowed === false) return null
  const directory = captureDirectory(cwd)
  if (!directory) return null
  const live = async () => {
    if (exec.writeGuard && !(await exec.writeGuard())) return false
    if (exec.usage && !(await exec.usage.current())) return false
    if (!exec.usage && exec.storageGuard && !(await exec.storageGuard())) return false
    const current = identity()
    if (signal?.aborted || current?.id !== sessionId || current.cwd !== cwd) return false
    if (owner && (!grant.allowed || exec.agent?.session !== owner)) return false
    return exec.usage?.epoch === epoch && captureDirectory(cwd) === directory
  }
  return { sessionId, cwd, live, grant, key: JSON.stringify([sessionId, cwd, directory, epoch]) }
}

/** Private to a service lifetime. Only the durable store can credit a version. */
export function createUsageReceipts({ config, home, dataRoot, prepareUsage, clock }) {
  const pending = new Map()
  let closed = false
  const now = () => Number(clock())
  function sweep(at) {
    for (const [key, entry] of pending) {
      if (at < entry.at || at - entry.at >= TTL) pending.delete(key)
    }
  }

  return {
    async issue(value, session, selection, project) {
      if (
        !session ||
        closed ||
        !config.enabled ||
        !config.autoCapture ||
        !config.recallLearning ||
        !(value.path === '_meta/user.md'
          ? config.distill?.learnHabits !== false
          : ['decision', 'convention'].includes(value.type)) ||
        !(value.body ?? value.text)?.trim()
      )
        return value
      try {
        if (!(await session.live())) return value
        const { sessionId, cwd, live } = session
        const proof = await prepareUsage({
          config,
          home,
          dataRoot,
          sessionId,
          cwd,
          live,
          selection,
          binding: selection ? selection.context.binding : await project(),
          path: value.path,
          hash: value.hash,
          view: value,
        })
        if (!proof || !(await live()) || closed) return value
        const { out, entries } = offer(value, proof)
        if (!out) return value
        const at = now()
        sweep(at)
        for (const { useRef, proof: item } of entries) {
          if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value)
          pending.set(useRef, { key: session.key, grant: session.grant, at, proof: item })
        }
        return out
      } catch {
        // An unavailable learning store must never invalidate a valid read.
        return value
      }
    },
    async report(used, session, signal) {
      assertUsageRefs(used)
      let recorded = 0
      if (!session || closed) return { recorded }
      for (const ref of new Set(used)) {
        sweep(now())
        const entry = pending.get(ref)
        if (!entry || entry.key !== session.key) continue
        // Claim before yielding so concurrent calls cannot spend one receipt twice.
        pending.delete(ref)
        const live = async () => {
          if (!(await session.live()) || closed || entry.grant?.allowed === false) return false
          const age = now() - entry.at
          return age >= 0 && age < TTL
        }
        try {
          if ((await live()) && (await entry.proof.record(live))) recorded++
        } catch {
          // A stale version or a revoked grant conveys no information about the note.
        }
        signal?.throwIfAborted?.()
      }
      return { recorded }
    },
    close() {
      closed = true
      pending.clear()
    },
  }
}
