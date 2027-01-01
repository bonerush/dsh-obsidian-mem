import { lstat, realpath, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { resolveMemoryContext } from './context-identity.js'
import { readMemoryPolicy } from './context-policy.js'
import { bindingForContext, ensureContextTarget } from './context-write.js'
import { distillSettings } from './distill.js'
import { toolResultMessage } from './failure-streak.js'
import { lstatOrNull } from './fs-atomic.js'
import { createHttpLlmRoute } from './model-transport.js'
import {
  directoryId,
  isCloudManagedVaultRoot,
  isInside,
  matchesDirectoryPath,
  resolveDataRoot,
} from './paths.js'
import { jobFileName } from './pending.js'
import { isUuidV4 } from './pointer.js'
import {
  canonicalJson,
  ensurePrivateDirChain,
  readPrivateJson,
  writePrivateJsonAtomic,
} from './private-state.js'
import { sha256Hex } from './registry.js'

// A normal MCP binding, even one with a matching area, is never a capture grant.
const observed = new WeakMap()
const MAX_BYTES = 16 * 1024

const parts = (content) =>
  Array.isArray(content)
    ? content.map((part) => ({ type: part?.type, text: part?.text }))
    : typeof content === 'string'
      ? content
      : undefined

/**
 * Take only the event fields consumed by the capture projection. In
 * particular the host may reuse content arrays after delivering turn/end.
 */
export function captureEvent({ seq, type, data }) {
  const copy = { turn: data?.turn }
  if (type === 'turn/end')
    copy.reason = typeof data?.reason === 'string' ? data.reason : data?.reason?.kind
  if (type === 'user/message') {
    copy.content = parts(data?.content)
    copy.source = { kind: data?.source?.kind }
  }
  if (type === 'assistant/message') copy.message = { content: parts(data?.message?.content) }
  if (type === 'tool/call') Object.assign(copy, { callId: data?.callId, name: data?.name })
  if (type === 'tool/result' || type === 'tool/ptc-dispatch') {
    const nested = type === 'tool/ptc-dispatch'
    const result = toolResultMessage(nested ? { message: data } : data)
    if (data?.error != null) copy.error = true
    if (result) {
      const message = {
        role: 'tool',
        isError: result.isError,
        content: parts(result.content),
        toolCallId: result.toolCallId ?? data?.message?.source?.callId,
      }
      if (nested) Object.assign(copy, message, { name: data?.name, rootCallId: data?.rootCallId })
      else copy.message = message
    }
  }
  return { seq, type, data: copy }
}

function denied(code = 'capture-target-changed') {
  throw Object.assign(new Error(code), { code })
}

// Losing the directory while the model is running invalidates the target.
// It is not a transport failure and must not consume the job's retry budget.
function capturePath(cwd) {
  return realpath(cwd).catch(() => denied())
}

async function directory(cwd) {
  if (
    typeof cwd !== 'string' ||
    !isAbsolute(cwd) ||
    !matchesDirectoryPath(cwd, await capturePath(cwd))
  )
    denied()
  return directoryId(await lstat(cwd, { bigint: true })) ?? denied()
}

// Background capture in a newly authorized directory requires more evidence
// than a tool invocation. In particular, don't accept process cwd as evidence.
async function newLocation(cwd, home) {
  const root = await realpath(home)
  const path = await capturePath(cwd)
  if (!matchesDirectoryPath(cwd, path)) return false
  if (root === dirname(root) || path === root || !isInside(path, root)) return false
  const parts = relative(root, path).split(sep)
  if (parts.some((p) => /^(?:\.|downloads?$|tmp$|temp$|library$|appdata$)/iu.test(p))) return false
  const temporary = await realpath(tmpdir())
  if (isInside(temporary, root) && isInside(path, temporary)) return false
  if (process.getuid) {
    for (let dir = path; dir !== root; dir = dirname(dir)) {
      const info = await lstat(dir)
      if (info.uid !== process.getuid() || info.mode & 0o022) return false
    }
  }
  return true
}

function owner(context) {
  return context.binding?.projectId ?? context.reservedProjectId ?? null
}

async function permitted(options, context, policy) {
  if (!policy.enabled || context.kind === 'blocked' || !isUuidV4(context.areaId)) return false
  if (context.kind === 'project' && (!context.binding?.registered || !context.binding.hubVerified))
    return false
  if (policy.excludedProjects.includes(owner(context))) return false
  if (await isCloudManagedVaultRoot(context.vaultRoot, options)) return false
  return (
    context.source === 'legacy-pointer' ||
    (policy.capture && (await newLocation(options.cwd, options.home)))
  )
}

/** Check capture rights without reserving an identity or preparing a write. */
export async function canObserveCapture(options, context, policy) {
  if (!['project', 'personal'].includes(context.kind) || !(await directory(options.cwd)))
    return false
  if (policy.enabled) return permitted(options, context, policy)
  return (
    context.source === 'legacy-pointer' &&
    context.binding?.registered &&
    context.binding.hubVerified &&
    !policy.excludedProjects.includes(owner(context))
  )
}

/**
 * Resolve a completed root turn independently of tool access. A flush snapshot
 * cannot establish where an unobserved historical turn actually happened.
 * Only the legacy branch retains the old process-directory fallback.
 */
export async function resolveCaptureBinding({
  cwd,
  vaultRoot,
  home = homedir(),
  dataRoot = resolveDataRoot(),
  checkpoint = false,
  observedDirectory = undefined,
  resolveBinding,
}) {
  const options = { cwd, vaultRoot, home, dataRoot }
  try {
    const policy = await readMemoryPolicy(options)
    // Disabling unified memory does not erase its exclusions. The current
    // cwd cannot prove ownership of an old, unobserved turn after a switch.
    if (checkpoint && policy.generation > 0) return null
    if (
      observedDirectory !== undefined &&
      policy.generation > 0 &&
      (!observedDirectory || observedDirectory !== (await directory(cwd)))
    )
      return null
    if (!policy.enabled) {
      const bound = await resolveBinding(
        typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd(),
      )
      return bound?.kind === 'bound' && !policy.excludedProjects.includes(bound.projectId)
        ? bound
        : null
    }
    const evidence = observedDirectory ?? (await directory(cwd))
    let context = await resolveMemoryContext(options)
    if (!(await permitted(options, context, policy))) return null
    if (context.kind === 'new-project' && !context.reservedProjectId) {
      context = await resolveMemoryContext({ ...options, reserve: true, expectedContext: context })
      if (!['git', 'local-map'].includes(context.source) || !isUuidV4(owner(context))) return null
    }
    const projectId = owner(context)
    const { atRoot, areaId, source } = context
    const binding = Object.freeze({
      kind: projectId === null ? 'library' : 'bound',
      projectId,
      areaId,
      atRoot,
      vaultRoot: context.vaultRoot,
    })
    const target = Object.freeze({
      kind: projectId === null ? 'library' : 'project',
      source,
      atRoot,
      generation: policy.captureGeneration,
      vaultHash: sha256Hex(context.vaultRoot),
    })
    observed.set(binding, { options, target, evidence })
    return binding
  } catch {
    return null
  }
}

/** Only the exact in-process binding returned by the capture resolver carries a grant. */
export function capturedTarget(binding) {
  return observed.get(binding)?.target
}

function locatorPath(dataRoot, { vaultHash, locator }) {
  return join(dataRoot, 'contexts', vaultHash, 'captures', locator + '.json')
}

async function privateDirectory(path, root) {
  for (const dir of [root, join(root, 'contexts'), dirname(dirname(path)), dirname(path)]) {
    const info = await lstat(dir)
    if (
      !info.isDirectory() ||
      (process.getuid &&
        (info.uid !== process.getuid() || info.mode & (dir === root ? 0o022 : 0o077)))
    )
      denied()
  }
}

// Bind a private locator to one projection in one adapter queue. Copying a
// target from a different turn must not redirect that turn's text.
function identity(job, record, queueRoot) {
  const { jobId, sessionId, projectId, areaId, fromSeq, toSeq, safeInput, allowedEvents, route } =
    job
  const { vaultHash, kind, source, atRoot, generation } = job.target
  return sha256Hex(
    canonicalJson([
      record,
      queueRoot,
      jobId,
      sessionId,
      projectId,
      areaId,
      fromSeq,
      toSeq,
      safeInput,
      allowedEvents,
      route,
      vaultHash,
      kind,
      source,
      atRoot,
      generation,
    ]),
  )
}

function redact(text, cwd, actual) {
  return text
    .replaceAll(cwd, '[cwd]')
    .replaceAll(actual, '[cwd]')
    .replace(/(?<![\p{L}\p{N}_:/\\])(?:[A-Za-z]:[\\/]|\/(?=[^\s/]))[^\s"'<>]+/gu, '[path]')
}

// Hash the actual provider/model pair and normalized HTTP destination.
// Credentials, environment contents and unrelated tuning settings stay out.
function routeHash(config, job) {
  const route = distillSettings(config).route ?? job.route
  const transport = config?.distill?.transport ?? 'host'
  if (transport === 'host') return sha256Hex(canonicalJson([transport, route]))
  const { endpoint, egress, apiStyle } = createHttpLlmRoute(config.distill)
  return sha256Hex(canonicalJson([transport, route, endpoint, egress, apiStyle]))
}

/**
 * Store only a reference in the queue. The short-lived lookup lives beside
 * private project mappings, never in the vault, receipts or model input.
 */
export async function pinCapture(binding, job, queueRoot, config) {
  const { options, evidence, target } = observed.get(binding)
  const { cwd, dataRoot } = options
  if (/[\\/\r\n]/u.test(job.sessionId)) denied()
  const metadata = JSON.stringify([job.allowedEvents, job.route])
  const actual = await capturePath(cwd)
  if (redact(metadata, cwd, actual) !== metadata) denied()
  job.safeInput = redact(job.safeInput, cwd, actual)
  const record = { schema: 1, cwd, evidence, routeHash: routeHash(config, job) }
  const locator = identity(job, record, queueRoot)
  job.target = { ...target, locator }
  const path = locatorPath(dataRoot, job.target)
  await verify(options, record, job)
  await ensurePrivateDirChain(path, dataRoot)
  await privateDirectory(path, dataRoot)
  await writePrivateJsonAtomic(path, record, { root: dataRoot, maxBytes: MAX_BYTES })
  // A failed fsync can follow a successful rename. Preserve the locator
  // whenever the final job file is visible to a recovery worker.
  return async () => {
    if (!(await lstatOrNull(join(queueRoot, jobFileName(job.jobId)))))
      await forgetCapture(job, { dataRoot, queueRoot })
  }
}

async function readRecord(job, { dataRoot, queueRoot }) {
  const path = locatorPath(dataRoot, job.target)
  await privateDirectory(path, dataRoot)
  const record = await readPrivateJson(path, { root: dataRoot, maxBytes: MAX_BYTES })
  const info = await lstat(path)
  if (
    record?.schema !== 1 ||
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.getuid && (info.uid !== process.getuid() || info.mode & 0o077)) ||
    identity(job, record, queueRoot) !== job.target.locator
  )
    denied()
  return { record, path }
}

async function verify(options, record, job, forWrite = false) {
  try {
    const { target, projectId, areaId } = job
    const policy = await readMemoryPolicy(options)
    if (
      !policy.enabled ||
      policy.captureGeneration !== target.generation ||
      (!policy.capture && target.source !== 'legacy-pointer') ||
      policy.excludedProjects.includes(projectId)
    )
      denied('capture-policy-changed')
    if ((await directory(options.cwd)) !== record.evidence) denied()
    const context = await resolveMemoryContext({
      ...options,
      forWrite,
      expectedProjectId: projectId ?? undefined,
    })
    const registered = target.source === 'git' && context.source === 'local-map'
    if (
      owner(context) !== projectId ||
      context.areaId !== areaId ||
      context.atRoot !== target.atRoot ||
      sha256Hex(context.vaultRoot) !== target.vaultHash ||
      (context.source !== target.source && !registered) ||
      !(await permitted(options, context, policy))
    )
      denied()
    if ((await readMemoryPolicy(options)).captureGeneration !== target.generation)
      denied('capture-policy-changed')
    return context
  } catch (error) {
    if (error?.code === 'capture-policy-changed') throw error
    denied()
  }
}

/** A v1 project remains recoverable by UUID, subject to current exclusions. */
export async function verifyLegacyCapture(
  job,
  { config, home, dataRoot, captureAllowed, legacyGeneration },
) {
  if (captureAllowed && !(await captureAllowed())) denied('capture-policy-changed')
  if (!config?.vaultPath) return
  const policy = await readMemoryPolicy({ vaultRoot: config.vaultPath, home, dataRoot }).catch(() =>
    denied('capture-policy-changed'),
  )
  if (
    policy.excludedProjects.includes(job.projectId) ||
    (legacyGeneration !== undefined && policy.captureGeneration !== legacyGeneration) ||
    (policy.enabled &&
      (job.origin === 'habit-curation' || config.enabled === false || config.autoCapture === false))
  )
    denied('capture-policy-changed')
  return policy
}

/** A pre-upgrade UUID permits finishing its turn, never joining new area data. */
export async function withCapturePolicy(job, context) {
  const policy = job.target ? null : await verifyLegacyCapture(job, context)
  const limitToSource = Boolean(job.target || policy?.enabled)
  return {
    ...context,
    legacyGeneration: policy?.captureGeneration,
    limitToSource,
    settings: limitToSource ? { ...context.settings, learnHabits: false } : context.settings,
  }
}

/**
 * Recheck before egress, then materialize a reserved project only when there
 * is an accepted candidate. Transaction callbacks may only perform reads.
 */
export async function restoreCapture(job, worker) {
  const { config, home, dataRoot } = worker
  if (!config?.vaultPath || config.enabled === false || config.autoCapture === false)
    denied('capture-policy-changed')
  const { record } = await readRecord(job, worker).catch(() => denied())
  const options = { cwd: record.cwd, home, dataRoot, vaultRoot: config.vaultPath }
  const check = async (output) => {
    if (record.routeHash !== routeHash(config, job)) denied('capture-route-changed')
    if (output) {
      const text = JSON.stringify(output)
      if (redact(text, record.cwd, await capturePath(record.cwd)) !== text)
        denied('capture-unsafe-output')
    }
    const context = await verify(options, record, job)
    if (worker.captureAllowed && !(await worker.captureAllowed())) denied('capture-policy-changed')
    return context
  }
  await check()
  return {
    check,
    async prepare() {
      await check()
      const current = await verify(options, record, job, true)
      const binding = bindingForContext(current, check)
      await ensureContextTarget(binding, { dataRoot, home })
      return binding
    },
  }
}

/** Compose the policy guard with any existing transaction-time identity check. */
export function guardLegacyWrite(binding, job, context) {
  return {
    ...binding,
    async checkTarget(identity) {
      await binding.checkTarget?.(identity)
      await verifyLegacyCapture(job, context)
    },
  }
}

/** Remove just this job's locator after successful queue removal. */
export async function forgetCapture(job, worker) {
  const { path } = await readRecord(job, worker)
  await unlink(path)
}
