// @ts-check
import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { canObserveCapture } from './context-capture.js'
import { resolveMemoryContext } from './context-identity.js'
import { readMemoryPolicy } from './context-policy.js'
import { contextAccess } from './context-search.js'
import { eventScope } from './event-recall.js'
import { localDate, noteReviewFinding } from './note-health.js'
import { captureDirectory, contextOwnerHome, resolveDataRoot } from './paths.js'
import { mentionsTitle, scoreSignalsOf } from './recall-evidence.js'
import { feedbackScores, feedbackStatus, updateFeedback } from './recall-feedback.js'
import { readHitMeta } from './recall-state.js'
import { readRegistry, sha256Hex } from './registry.js'
import { readNote } from './search.js'
import { unsafeSource } from './user-source.js'
import { resolveBinding } from './vault.js'

const guard = (ok) => {
  if (!ok) throw new Error('feedback-unavailable')
}
const digest = (fields) => sha256Hex(JSON.stringify(fields))
const version = (hit) => digest([hit.path, hit.id, readHitMeta(hit).hash])
const enabled = (config) =>
  config.enabled === true &&
  config.injectBrief === true &&
  config.autoCapture === true &&
  config.recallLearning === true

async function stamp(path) {
  try {
    const stat = await lstat(path, { bigint: true })
    guard(!stat.isSymbolicLink())
    return [
      stat.dev,
      stat.ino,
      stat.birthtimeNs,
      stat.mode,
      stat.uid,
      stat.isFile() ? stat.ctimeNs : null,
    ].join('/')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Resolve in read-only mode even when the command explicitly requests a
// reset. No memory identity may be registered as a side effect of learning.
async function locate(options, request = undefined, clear = false) {
  const { cwd, dataRoot: root, home } = options
  const directory = captureDirectory(cwd)
  const policy = await readMemoryPolicy(options)
  const inputs = new Map()
  const context = await resolveMemoryContext({
    async pin(paths) {
      guard(inputs.size + paths.length <= 80)
      await Promise.all(
        paths
          .filter((path) => !inputs.has(path))
          .map(async (path) => inputs.set(path, await stamp(path))),
      )
    },
    ...options,
    expectedContext: request?.selection?.context,
  })
  const { vaultRoot, binding, areaId } = context
  const vault = captureDirectory(vaultRoot)
  guard(
    directory &&
      vault &&
      areaId &&
      (context.kind === 'personal' ||
        (context.kind === 'project' && binding?.registered && binding.hubVerified)),
  )
  if (request) {
    guard(
      policy.enabled === !!request.selection &&
        (request.selection
          ? request.selection.policy.generation === policy.generation
          : request.binding?.projectId === binding?.projectId &&
            request.binding?.vaultRoot === vaultRoot),
    )
    guard(request.generation === undefined || request.generation === policy.generation)
    guard(request.live())
  }
  const owner = digest([
    process.getuid?.(),
    await contextOwnerHome(home),
    root,
    vaultRoot,
    vault,
    binding?.projectId,
    areaId,
  ])
  const scope = {
    owner,
    generation: policy.generation,
    root,
    path: join(root, 'recall-learning', owner + '.json'),
  }
  const check = async () => {
    // Only filesystem checks under the private lease. Re-running context
    // resolution here could invoke Git and stall unrelated DSH processes.
    await Promise.all(
      [...inputs].map(async ([path, prior]) => guard((await stamp(path)) === prior)),
    )
    if (!clear) guard(await canObserveCapture(options, context, policy))
    const fresh = await resolveBinding({ ...options, mode: 'show' })
    if (context.source === 'legacy-pointer')
      guard(
        fresh.kind === 'bound' &&
          fresh.registered &&
          fresh.projectId === binding.projectId &&
          fresh.relativeDir === binding.relativeDir,
      )
    else if (!binding) guard(fresh.reason === 'no-git-root')
    else {
      guard(fresh.reason === 'no-pointer')
      guard(
        (await readRegistry(vaultRoot)).byId.get(binding.projectId)?.dir === binding.relativeDir,
      )
    }
    if (binding) {
      guard(fresh.repoRoot === binding.repoRoot)
      const hub = await readNote(vaultRoot, binding.relativeDir + '/index.md', null)
      guard(hub.projectId === binding.projectId && !hub.parseError)
    }
    guard(
      (await readMemoryPolicy(options)).generation === policy.generation &&
        captureDirectory(cwd) === directory &&
        captureDirectory(vaultRoot) === vault &&
        (!request || request.live()),
    )
  }
  await check()
  return { context, policy, scope, check }
}

async function verifySource({ context, policy }, hit, learned = true) {
  const note = await readNote(context.vaultRoot, hit.path, null)
  guard(
    note.path === hit.path &&
      note.id === (hit.id ?? null) &&
      note.hash === readHitMeta(hit).hash &&
      note.projectId === (hit.projectId ?? null) &&
      !note.parseError,
  )
  if (!policy.enabled)
    guard(
      note.projectId === context.binding.projectId &&
        note.path.startsWith(context.binding.relativeDir + '/'),
    )
  // The delayed message also contains unweighted sources. Their original
  // visibility must survive, including any promoted method's source chain.
  if (!learned || hit.title)
    guard(note.title === hit.title && note.type === hit.type && note.status === hit.status)
  if (!learned && !policy.enabled) return
  const access = await contextAccess(context, policy)
  const role = await access.visible(note, note.frontmatter, note.body)
  if (!learned) return guard(role && scoreSignalsOf(hit).includes('context:' + role))
  guard(
    note.id &&
      note.type === 'gotcha' &&
      ['active', 'accepted'].includes(note.status) &&
      !unsafeSource(note.text, true) &&
      note.body.trim() &&
      note.frontmatter?.superseded_by == null &&
      !noteReviewFinding(note.frontmatter, localDate()) &&
      role === 'here',
  )
}

async function observe(options, proof, receipt = undefined) {
  const { config, dataRoot, home, clock } = options
  const at = clock()
  const { sessionId, cwd, selection, binding, failureSeq, deliverySeq, successSeq, sources } = proof
  const live = () =>
    enabled(config) &&
    config.eventRecall &&
    config.failureRecall &&
    proof.live() &&
    proof.scope === eventScope(cwd, selection, binding)
  guard(
    live() &&
      proof.grade === 'excerpt' &&
      sessionId &&
      sources.length === 1 &&
      Number.isSafeInteger(failureSeq) &&
      Number.isSafeInteger(deliverySeq) &&
      failureSeq < deliverySeq,
  )
  const hit = sources[0]
  const key = digest([
    sessionId,
    proof.scope,
    proof.target,
    proof.identity,
    proof.tool,
    proof.kind,
    failureSeq,
    deliverySeq,
    version(hit),
  ])
  if (receipt)
    guard(receipt.key === key && Number.isSafeInteger(successSeq) && deliverySeq < successSeq)
  const area = await locate(
    { home, dataRoot, cwd, vaultRoot: config.vaultPath },
    { ...proof, live },
  )
  const { owner, generation } = area.scope
  if (receipt) guard(receipt.owner === owner && receipt.generation === generation)
  const verify = async () => {
    await area.check()
    await verifySource(area, hit)
    guard(live())
  }
  const event = receipt
    ? {
        reset: receipt.reset,
        session: sha256Hex(sessionId),
        version: version(hit),
        ambiguous: proof.consulted || proof.promptHits !== 0 || proof.candidateCount !== 1,
      }
    : { exposure: true, at }
  const reset = await updateFeedback(area.scope, event, verify, clock)
  return reset ? { key, reset, owner, generation } : null
}

// Equality includes every projected score component. A protected candidate
// splits the run, so an adjacent promotion cannot pass through it.
function tieKey({ hit, warning, admitted, navigationOnly, revisit, deferred }, prompt, unified) {
  const labels = scoreSignalsOf(hit)
  if (
    !admitted ||
    navigationOnly ||
    revisit ||
    deferred ||
    warning ||
    hit.type !== 'gotcha' ||
    !['active', 'accepted'].includes(hit.status) ||
    !hit.id ||
    !readHitMeta(hit).hash ||
    !labels.includes('source-verified') ||
    labels.includes('title-exact') ||
    !labels.some((s) => s.startsWith('score:') && Number.isFinite(Number(s.slice(6)))) ||
    mentionsTitle(hit, prompt.toLowerCase()) ||
    (unified ? !labels.includes('context:here') : labels.some((s) => s.startsWith('context:')))
  )
    return null
  return JSON.stringify([hit.projectId, hit.status, labels])
}

async function rank(options, request, rows, prompt) {
  const { config, home, dataRoot, clock } = options
  guard(enabled(config) && request.live())
  const keys = rows.map((row) => tieKey(row, prompt, !!request.selection))
  const ties = rows.filter(
    (_, i) => keys[i] && (keys[i] === keys[i - 1] || keys[i] === keys[i + 1]),
  )
  if (!ties.length) return null
  const area = await locate(
    { cwd: request.cwd, home, dataRoot, vaultRoot: config.vaultPath },
    request,
  )
  const now = clock()
  const weights = await feedbackScores(area.scope, now)
  const score = (row) => weights.get(version(row.hit)) ?? 0
  if (!ties.some(score)) return null
  await area.check()
  await Promise.all(ties.map((row) => verifySource(area, row.hit)))
  guard(enabled(config) && request.live())
  const sorted = []
  for (let start = 0; start < rows.length;) {
    let end = start + 1
    while (keys[start] && keys[end] === keys[start]) end++
    sorted.push(...rows.slice(start, end).sort((a, b) => score(b) - score(a)))
    start = end
  }
  if (sorted.every((row, i) => rows[i] === row)) return null
  return {
    sorted,
    async recheck(selected) {
      await area.check()
      const fresh = await feedbackScores(area.scope, now)
      if (!ties.every((row) => (fresh.get(version(row.hit)) ?? 0) === score(row))) return false
      const learned = new Set(ties.map((row) => row.hit))
      await Promise.all(
        [...new Set([...learned, ...selected])].map((hit) =>
          verifySource(area, hit, learned.has(hit)),
        ),
      )
      return request.live()
    },
  }
}

/** Only DSH can attest both a committed hint and a paired, completed retry. */
export function learningHooks({ config, dataRoot, home, clock = Date.now }) {
  if (!enabled(config)) return {}
  const options = { config, dataRoot, home, clock }
  const delivered = new WeakMap()
  return {
    learningLive: () => enabled(config) && config.failureRecall,
    rankPrompt(request) {
      const { cwd, binding, selection } = request
      const scope = eventScope(cwd, selection, binding)
      const live = () =>
        scope && request.live() && enabled(config) && scope === eventScope(cwd, selection, binding)
      return (rows, prompt) => rank(options, { ...request, live }, rows, prompt).catch(() => null)
    },
    onEventExposure(proof) {
      const pending = observe(options, proof).catch(() => null)
      delivered.set(proof.sources, pending)
      return pending
    },
    async onEventRecovery(proof) {
      const pending = delivered.get(proof.sources)
      delivered.delete(proof.sources)
      const receipt = await pending
      if (receipt) await observe(options, proof, receipt).catch(() => null)
    },
  }
}

/** Explicit local maintenance independent of automatic hook settings. */
export async function manageLearning({
  cwd,
  vaultRoot,
  home = homedir(),
  dataRoot = resolveDataRoot(),
  clear = false,
}) {
  try {
    const area = await locate({ cwd, vaultRoot, home, dataRoot }, undefined, clear)
    if (clear) {
      await updateFeedback(area.scope, { clear: true }, area.check, Date.now)
      return { cleared: true }
    }
    const status = await feedbackStatus(area.scope, Date.now())
    await area.check()
    return status
  } catch {
    return clear ? { cleared: false } : feedbackStatus(null, Date.now())
  }
}
