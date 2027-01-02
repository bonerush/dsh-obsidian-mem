import { homedir } from 'node:os'

import { agentStatus } from './agent-memory.js'
import { appraiseNotes } from './appraisal.js'
import { buildBrief, pageBrief } from './brief.js'
import { curationSource, retryJob } from './capture.js'
import { buildContextBrief, contextGraph } from './context-brief.js'
import { describeContext } from './context-identity.js'
import { readMemoryPolicy } from './context-policy.js'
import {
  adminContext,
  contextWriter,
  memorySelection,
  projectList,
  protectAgentProject,
  readGuard,
  requireSelection,
} from './context-runtime.js'
import { searchContext } from './context-search.js'
import { rememberWorkspace } from './context-workspace.js'
import { autoReviewPendingProposals } from './curation-auto.js'
import {
  listCurationProposals,
  readCurationProposal,
  reconcileCurationFindings,
  recordCurationFindings,
} from './curation-proposals.js'
import { readProposalEvidence, reviewCurationProposal } from './curation-review.js'
import { DEFAULT_MAX_MS, DEFAULT_MAX_NOTES, scanCuration } from './curation-scan.js'
import {
  CurationStateError,
  ackChangedSources,
  enqueueChangedSource,
  readChangedSources,
  readCurationCursor,
  requireCurationBinding,
} from './curation-state.js'
import { buildCurationView, readCurationView } from './curation-view.js'
import { createDiagnostics, recordDiagnostic } from './debug.js'
import { writeDigestNote } from './digest-write.js'
import { collectDigest } from './digest.js'
import { enqueueHabitCuration } from './habit-curation.js'
import { compactHot, hotStatus, updateHot } from './hot.js'
import { createHybridRecall } from './hybrid-recall.js'
import { DEFAULT_READY_TIMEOUT_MS, IndexError, openIndex } from './index-db.js'
import { lintVault } from './lint.js'
import { MemoryError, appendLog, promoteNote, writeMemory } from './memory.js'
import { localDate } from './note-health.js'
import { normalizeJobError, queueRootFor, readPendingJobs } from './pending.js'
import { readNoteProjection } from './read-projection.js'
import { CURRENT_REQUEST } from './recall-cues.js'
import { scoreSignalsOf } from './recall-evidence.js'
import { FOCUS_LOOKUP } from './recall-focus.js'
import { manageLearning, prepareUsage } from './recall-learning.js'
import { recordHitMeta } from './recall-state.js'
import { resolveReviewRoute } from './route-state.js'
import { normalizeType } from './routing.js'
import { createScopedRetrieval } from './scoped-retrieval.js'
import { LOCAL_LOOKUP, readNote, searchNotes } from './search.js'
import {
  DEFAULT_SEARCH_LIMIT,
  IMPLICIT_SCOPE,
  SEARCH_FACTS,
  WRITE_OPTIONS,
  assertNotAborted,
} from './tool-schema.js'
import { createUsageReceipts, storagePermission, usageSession } from './usage-receipts.js'
import {
  bootstrapVault,
  isCloudManagedVaultRoot,
  readRegistry,
  releaseCreatedPointer,
  resolveBinding,
  resolveVaultRoot,
} from './vault.js'

const HOT_SECTIONS = Object.freeze(
  new Map([
    ['hot', '进行中'],
    ['强约束', '强约束'],
    ['进行中', '进行中'],
    ['已完成', '已完成'],
  ]),
)
const BRIEF_UNBOUND = Object.freeze({
  status: 'unbound',
  message:
    'mem_brief needs a bound project: this working directory has no .obsidian-mem pointer, so there is no project memory to recall',
})
const APPRAISE_READ_BUDGET_MS = 2000,
  REVIEW_RECENT_LIMIT = 6,
  MAX_DETAIL_BODY_CHARS = 16_000,
  MAX_DETAIL_TARGET_BODY_CHARS = 4_000,
  MAX_ACK_PATHS = 512,
  CURATION_DUE_MS = 86_400_000

const str = (v) => (typeof v === 'string' && v !== '' ? v : null)
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
const isObj = (v) => v !== null && typeof v === 'object'
const req = (ok, msg) => {
  if (!ok) throw new RangeError(msg)
}
const sessionIdOf = (exec) => str(exec?.agent?.session?.header?.id)
const cwdOf = (exec) => str(exec?.agent?.session?.header?.cwd)
// Only a standalone caller can use an explicitly supplied launch directory.
const requestCwd = (s, exec) => (exec?.agent ? cwdOf(exec) : s.launchCwd)
const selectRequest = (s, exec, options = {}) => {
  const getCwd = () => requestCwd(s, exec)
  return memorySelection(s, getCwd(), { ...options, getCwd })
}
const diagErr = (diag, scope, outcome, error, projectId) =>
  recordDiagnostic(diag, scope, {
    outcome,
    code: str(error?.code) ?? undefined,
    ...(projectId ? { projectId } : {}),
  })
const requireEnum = (val, allowed, fallback, msg) => {
  const c = val ?? fallback
  req(allowed.includes(c), msg(c))
  return c
}
const pick = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k]]))
const pickBools = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k] === true]))
const pickNulls = (src, keys) => Object.fromEntries(keys.map((k) => [k, src[k] ?? null]))
const pickStr = (src, keys) =>
  Object.fromEntries(keys.filter((k) => typeof src[k] === 'string').map((k) => [k, src[k]]))

function vaultRoot(s) {
  if (s.vaultPromise !== null) return s.vaultPromise
  s.vaultPromise = (async () => {
    const vault = await resolveVaultRoot(s.config.vaultPath, { home: s.home })
    if (await isCloudManagedVaultRoot(vault.root, { home: s.home })) {
      throw new MemoryError(
        'vault-cloud-managed',
        `the vault at ${vault.root} is under a cloud-managed directory; obsidian-mem refuses to read or write it until it is moved to a fully-downloaded local directory`,
      )
    }
    return vault.root
  })()
  s.vaultPromise.catch(() => {
    s.vaultPromise = null
  })
  return s.vaultPromise
}

function rememberBinding(s, key, bound) {
  s.bindingByCwd.set(key, Promise.resolve(bound))
  s.refusalByCwd.delete(key)
}

async function resolveProject(s, exec) {
  if (s.binding !== null) return s.binding
  const key = cwdOf(exec) ?? s.cwd
  let p = s.bindingByCwd.get(key)
  if (p === undefined) {
    p = (async () => {
      const res = await resolveBinding({
        cwd: key,
        vaultRoot: s.config.vaultPath,
        mode: 'show',
        home: s.home,
      })
      if (res?.kind === 'bound') {
        s.refusalByCwd.delete(key)
        return res
      }
      if (res !== null && typeof res.reason === 'string') s.refusalByCwd.set(key, res)
      return null
    })()
    s.bindingByCwd.set(key, p)
    p.catch(() => s.bindingByCwd.delete(key))
  }
  return p
}

function indexFor(s, project, contextScan = false) {
  const pid = project === null ? null : project.projectId,
    key = contextScan ? 'context' : (pid ?? '')
  let p = s.indexByProject.get(key)
  if (p === undefined) {
    p = (async () =>
      openIndex({
        contextScan,
        vaultRoot: await vaultRoot(s),
        dataRoot: s.dataRoot,
        backend: s.config.indexBackend,
        projectId: pid,
        home: s.home,
      }))()
    s.indexByProject.set(key, p)
    p.catch((e) => {
      diagErr(s.diagnostics, 'index', 'open-failed', e, pid ?? undefined)
      s.indexByProject.delete(key)
    })
  }
  return p
}

// All areas in a vault share this one handle. The caller supplies the verified
// owner on each query. A warm lookup must also see Markdown added or edited
// outside this process, for which no plugin receipt exists.
async function unifiedIndex(s) {
  const existing = s.indexByProject.has('context')
  const index = await indexFor(s, null, true)
  if (existing) await index.refresh()
  return index
}

async function transacted(s, project, run) {
  try {
    const val = await run(),
      rec = val?.receipt ?? val
    recordDiagnostic(s.diagnostics, 'transaction', {
      outcome: 'committed',
      txId: str(rec?.txId) ?? undefined,
      projectId: project.projectId,
    })
    return val
  } catch (e) {
    diagErr(s.diagnostics, 'transaction', 'refused', e, project.projectId)
    throw e
  }
}

async function refreshOpenIndexes(s) {
  for (const p of [...s.indexByProject.values()]) {
    try {
      await (await p).refresh()
    } catch {
      /* ignore */
    }
  }
}

function cue(s, sid, paths, kind) {
  if (str(sid) && paths.length > 0) {
    try {
      s.onAccess?.(sid, paths, kind)
    } catch {
      /* ignore */
    }
  }
}

function activitySession(s, exec) {
  const id = s.onAccess && sessionIdOf(exec)
  const allowed = storagePermission(exec)
  return async () => (id && (await allowed().catch(() => false)) ? id : null)
}

function publishedPaths(r, fb) {
  const p = Array.isArray(r?.paths) ? r.paths.filter((x) => str(x) !== null) : []
  return p.length > 0 ? p : fb === null ? [] : [fb]
}

function checkSource(live) {
  if (live?.() === false)
    throw new MemoryError('context-changed', 'The host session or directory changed')
}

async function requireProject(s, exec, tool, { bind = false, live } = {}) {
  checkSource(live)
  await vaultRoot(s)
  checkSource(live)
  const key = cwdOf(exec) ?? s.cwd
  let project = await resolveProject(s, exec),
    refusal = project === null ? (s.refusalByCwd.get(key) ?? null) : null
  if (project === null && bind) {
    checkSource(live)
    const probe = await resolveBinding({
      cwd: key,
      vaultRoot: s.config.vaultPath,
      mode: 'show',
      home: s.home,
    })
    if (probe.kind === 'bound') {
      rememberBinding(s, key, probe)
      project = probe
      refusal = null
    } else if (probe.kind !== 'unbound' || probe.reason !== 'no-pointer') refusal = probe
    else {
      checkSource(live)
      const res = await resolveBinding({
        cwd: key,
        vaultRoot: s.config.vaultPath,
        mode: 'local',
        dataRoot: s.dataRoot,
        home: s.home,
      })
      if (res.kind !== 'bound') refusal = res
      else {
        await runBootstrap(res, s.config, s.home, s.dataRoot, live)
        rememberBinding(s, key, res)
        project = res
        refusal = null
      }
    }
  }
  if (project === null) {
    throw new MemoryError(
      'not-bound',
      `${tool} needs a bound project: ${refusal === null ? 'this working directory is not bound to a project' : `this working directory cannot be bound (${refusal.reason}): ${refusal.message}`}`,
    )
  }
  return project
}

async function allowCuration({ config, dataRoot, home }, binding) {
  if (!config.vaultPath) return true
  const policy = await readMemoryPolicy({ vaultRoot: config.vaultPath, dataRoot, home })
  return !policy.enabled && !policy.excludedProjects.includes(binding?.projectId)
}

const curationEnv = (s, buildView) => ({
  dataRoot: s.dataRoot,
  home: s.home,
  config: s.config,
  diagnostics: s.diagnostics,
  curationBounds: s.curationBounds,
  kickQueueWorker: s.kickQueueWorker,
  buildView,
})

/** Build the six services over one vault, one data root and one binding seam. @param {object} [options] @returns {object} */
export function createMemoryServices(options = {}) {
  const {
    config,
    dataRoot,
    cwd = process.cwd(),
    home = homedir(),
    binding = null,
    diagnostics: injectedDiagnostics,
    kickQueueWorker = null,
    onCurationHint = null,
    onAccess = null,
    curationBounds = null,
    clock = () => new Date(),
    queueRoot: customQueueRoot,
  } = options
  const diagnostics = injectedDiagnostics ?? createDiagnostics({})
  req(isObj(config), 'createMemoryServices requires the validated plugin config')
  req(nonBlank(dataRoot), 'createMemoryServices requires a non-blank dataRoot')
  req(nonBlank(cwd), 'createMemoryServices requires a non-blank cwd')
  req(
    binding === null || (typeof binding === 'object' && binding.kind === 'bound'),
    "createMemoryServices accepts only a kind:'bound' binding",
  )
  req(
    kickQueueWorker === null || typeof kickQueueWorker === 'function',
    'createMemoryServices accepts only a function as kickQueueWorker',
  )
  if (curationBounds !== null) {
    req(
      isObj(curationBounds) && !Array.isArray(curationBounds),
      'createMemoryServices accepts only an object as curationBounds',
    )
    for (const [k, b] of Object.entries(curationBounds)) {
      req(
        k === 'maxNotes'
          ? Number.isSafeInteger(b) && b > 0
          : k === 'maxMs' && Number.isSafeInteger(b) && b >= 0,
        `createMemoryServices rejects curationBounds.${k}`,
      )
    }
  }
  req(typeof clock === 'function', 'createMemoryServices accepts only a function as clock')
  const s = {
    config,
    dataRoot,
    queueRoot: customQueueRoot ?? queueRootFor(dataRoot),
    launchCwd: options.cwd ?? null,
    cwd,
    home,
    binding,
    diagnostics,
    kickQueueWorker,
    onCurationHint,
    onAccess,
    curationBounds,
    clock,
    vaultPromise: null,
    bindingByCwd: new Map(),
    refusalByCwd: new Map(),
    indexByProject: new Map(),
    hybrid: null,
    usage: createUsageReceipts({ config, home, dataRoot, prepareUsage, clock }),
    scoped: createScopedRetrieval({ config, dataRoot, home }),
  }
  return {
    search: (args, signal, exec) => runSearch(s, args, signal, exec),
    selectionFor: (cwd = s.launchCwd, getCwd) => memorySelection(s, cwd, { getCwd }),
    async feedbackStatus(exec, expected) {
      const cwd = requestCwd(s, exec)
      const active = () =>
        cwd &&
        cwd === requestCwd(s, exec) &&
        config.enabled &&
        config.autoCapture &&
        config.recallLearning &&
        config.injectBrief
      if (!active()) return null
      const status = await manageLearning({
        cwd,
        vaultRoot: config.vaultPath,
        dataRoot,
        home,
        request: expected && {
          selection: expected.selection,
          binding: expected.binding,
          live: active,
        },
      })
      return active() ? status : null
    },
    async contextGraph(selection) {
      const context = requireSelection(selection)
      const index = await unifiedIndex(s)
      const graph = await contextGraph({ index, context, policy: selection.policy, home: s.home })
      await selection.check()
      return graph
    },
    async read(args, signal, exec) {
      const session = usageSession(exec, signal)
      const activity = activitySession(s, exec)
      const selection = await selectRequest(s, exec)
      const root = await vaultRoot(s)
      assertNotAborted({ signal })
      const check = await readGuard(selection)
      const res = await readNoteProjection({ vaultRoot: root, home, args, signal, check })
      const value = res.kind === 'excerpt' ? res.value : toNoteView(res.note)
      const result = await s.usage.issue(value, session, selection, () => resolveProject(s, exec))
      const viewer = await activity()
      await selection?.check()
      assertNotAborted({ signal })
      cue(s, viewer, [value.path], 'read')
      return result
    },
    write: (args, signal, exec) => runWrite(s, args, signal, exec),
    log: (args, signal, exec) => runLog(s, args, signal, exec),
    brief: (args, signal, exec) => runBrief(s, args, signal, exec),
    index: async (exec) => indexFor(s, await resolveProject(s, exec)),
    indexForBinding: async (b) => indexFor(s, b ?? null),
    async admin(args, signal, exec) {
      const key = Object.hasOwn(ADMIN_HANDLERS, args.action) ? args.action : 'jobs'
      let origin = key === 'feedback' ? usageSession(exec, signal) : null
      if (key === 'curation' && args.operation === 'scan')
        origin = curationSource(() => exec?.agent?.session, s.config)
      const selection = await selectRequest(s, exec)
      const target = adminContext(selection, args, signal)
      const result = await ADMIN_HANDLERS[key](s, args, signal, exec, target, selection, origin)
      await selection?.check()
      return key === 'bind' ? result : { action: key, result }
    },
    curateForBinding: (b, { buildView, ...pass } = {}) =>
      curateForBinding(b, pass, curationEnv(s, buildView)),
    async curateCurrentProject({ buildView, ...pass } = {}) {
      if (await memorySelection(s, s.cwd)) return 'unbound'
      const p = await resolveProject(s)
      return p === null ? 'unbound' : curateForBinding(p, pass, curationEnv(s, buildView))
    },
    reviewQueue: (b) => runReviewQueue(s, b),
    reviewDetail: (b, id) => runReviewDetail(s, b, id),
    reviewDecision: (b, id, decision, reviewer = { kind: 'human' }) =>
      reviewCurationProposal({
        dataRoot,
        proposalId: id,
        decision,
        binding: requireReviewProject(b),
        now: clock(),
        home,
        reviewer,
      }),
    autoReviewQueue: (b, { llm = null, now, route, live } = {}) =>
      autoReviewPendingProposals({
        allowCuration: async () => (await allowCuration(s, b)) && live?.() !== false,
        live,
        binding: b,
        dataRoot,
        home,
        config,
        llm,
        route,
        now: now ?? clock(),
        diagnostics,
      }),
    async close({ waitForLocalWarm = false } = {}) {
      s.usage.close()
      await s.scoped.close()
      await s.hybrid?.close(waitForLocalWarm)
      s.hybrid = null
      const pending = [...s.indexByProject.values()]
      s.indexByProject.clear()
      s.bindingByCwd.clear()
      s.vaultPromise = null
      await Promise.all(
        pending.map(async (entry) => {
          try {
            await (await entry).close()
          } catch {
            /* ignore */
          }
        }),
      )
    },
  }
}

async function adminIndex(s, args, signal, exec) {
  const idx = await indexFor(s, await resolveProject(s, exec)),
    rebuilt = args.rebuild === true
  if (rebuilt) await idx.refresh({ full: true })
  assertNotAborted({ signal })
  return { ...toIndexStatusView(idx.status()), rebuilt }
}

async function adminLint(s, args, signal, exec) {
  const project = await requireProject(s, exec, 'mem_admin(action="lint")'),
    index = await indexFor(s, project)
  if (typeof index.waitReady === 'function')
    try {
      await index.waitReady(signal, DEFAULT_READY_TIMEOUT_MS)
    } catch {
      /* reported by lint */
    }
  assertNotAborted({ signal })
  return toLintView(
    await lintVault({
      binding: project,
      index,
      repoRoot: project.repoRoot ?? null,
      queueRoot: s.queueRoot,
      ignoreGlobs: s.config.ignoreGlobs ?? [],
      dataRoot: s.dataRoot,
      home: s.home,
      report: args.report === true,
      pruneHistory: args.prune === true,
      signal,
    }),
  )
}

async function adminPromote(s, args, signal, exec, target) {
  const project = target ?? (await requireProject(s, exec, 'mem_admin(action="promote")'))
  req(
    nonBlank(args.path),
    'mem_admin(action="promote") needs path: the vault-relative path of the note to promote',
  )
  assertNotAborted({ signal })
  const p = await promoteNote(project, { path: args.path }, { dataRoot: s.dataRoot, home: s.home })
  await refreshOpenIndexes(s)
  return { source: p.source, moved: false, id: p.id, path: p.path, receipt: p.receipt }
}

async function adminCuration(s, args, signal, exec, _target, _selection, source) {
  const project = await requireProject(s, exec, 'mem_admin(action="curation")', source ?? {})
  checkSource(source?.live)
  assertNotAborted({ signal })
  const op = requireEnum(
    args.operation,
    ['status', 'scan'],
    'status',
    (x) =>
      `mem_admin(action="curation") does not accept operation=${JSON.stringify(x)}; it accepts "status" or "scan"`,
  )
  const env = curationEnv(s)
  const { reconciled: _r, ...toolResult } = await curateForBinding(
    project,
    op === 'scan' ? { force: true, ...(env.curationBounds ?? {}), ...source } : { readOnly: true },
    env,
  )
  return toolResult
}

async function adminHot(s, args, signal, exec, target) {
  const project = target ?? (await requireProject(s, exec, 'mem_admin(action="hot")'))
  const op = requireEnum(
    args.operation,
    ['status', 'compact'],
    'status',
    (x) =>
      `mem_admin(action="hot") does not accept operation=${JSON.stringify(x)}; it accepts "status" or "compact"`,
  )
  const budget = {
    capacityChars: s.config.hotCapacityChars,
    archiveRatio: s.config.hotArchiveRatio,
  }
  if (op === 'status') {
    const r = await hotStatus(project, budget)
    assertNotAborted({ signal })
    return { operation: op, projectId: project.projectId, ...r, moved: 0, folded: 0, reclaimed: 0 }
  }
  assertNotAborted({ signal })
  const session = sessionIdOf(exec)
  const { receipt, outcome } = await transacted(s, project, () =>
    compactHot(project, { ...budget, dataRoot: s.dataRoot, home: s.home, session }),
  )
  await refreshOpenIndexes(s)
  cue(s, session, publishedPaths(receipt, null), 'write')
  return {
    operation: op,
    projectId: project.projectId,
    ...(await hotStatus(project, budget)),
    ...pick(outcome, ['moved', 'folded', 'reclaimed']),
  }
}

async function adminDigest(s, args, _sig, exec) {
  const project = await requireProject(s, exec, 'mem_admin(action="digest")'),
    days = args.days ?? 1
  req(
    Number.isInteger(days) && days >= 1 && days <= 30,
    'mem_admin(action="digest") days must be an integer in 1..30',
  )
  const op = requireEnum(
    args.operation,
    ['read', 'refresh'],
    'read',
    () => 'mem_admin(action="digest") accepts operation="read" or "refresh"',
  )
  const index = await indexFor(s, project),
    resolveLink = await index.linkResolver(),
    { jobs } = await readPendingJobs(s.queueRoot)
  const queue = {
    queued: jobs.filter((j) => ['pending', 'distilling', 'applying'].includes(j.state)).length,
    failed: countFailed(jobs),
    deferred: jobs.filter((j) => j.state === 'deferred').length,
  }
  const hot = await hotStatus(project, {
    capacityChars: s.config.hotCapacityChars,
    archiveRatio: s.config.hotArchiveRatio,
  })
  const res = await collectDigest({
    days,
    clock: s.clock,
    now: () => Date.now(),
    listSources: async ({ limit, signal }) => {
      const sources = await index.listSources({ limit, signal })
      return { sources, truncated: sources.length > 200 }
    },
    readSource: (path) => readNote(project.vaultRoot, path, undefined, { home: s.home }),
    readHot: async () => hot,
    readQueue: async () => queue,
    appraise: (recs, opts) =>
      appraiseNotes(recs, { ...opts, resolves: (t, r) => resolveLink(r, t) }),
  })
  return op === 'refresh'
    ? {
        ...res,
        publication: await writeDigestNote(project, res, {
          dataRoot: s.dataRoot,
          home: s.home,
          now: s.clock(),
        }),
      }
    : res
}

async function adminAppraise(s, _args, signal, exec) {
  const project = await requireProject(s, exec, 'mem_admin(action="appraise")'),
    index = await indexFor(s, project)
  const rows = await index.recent({ limit: 50 }),
    resolveLink = await index.linkResolver(),
    deadline = Date.now() + APPRAISE_READ_BUDGET_MS,
    records = []
  let windowTruncated = false
  for (const r of rows) {
    assertNotAborted({ signal })
    if (Date.now() > deadline) {
      windowTruncated = true
      break
    }
    try {
      const n = await readNote(project.vaultRoot, r.path, undefined, { home: s.home })
      records.push({
        path: n.path,
        title: n.title ?? r.title,
        type: n.type ?? r.type,
        status: n.status ?? r.status,
        data: n.frontmatter ?? null,
        body: n.body ?? '',
        updated: n.updated ?? null,
      })
    } catch {
      /* disappeared note pruned on next scan */
    }
  }
  const result = appraiseNotes(records, {
    today: localDate(),
    maxNotes: 50,
    maxMs: 500,
    resolves: (t, r) => resolveLink(r, t),
  })
  if (windowTruncated) result.truncated = true
  return result
}

const ADMIN_HANDLERS = {
  feedback: (s, args, signal, _exec, _target, _selection, session) =>
    s.usage.report(args.used, session, signal),
  diagnostics: async (s) => s.diagnostics.snapshot(),
  index: adminIndex,
  projects: async (s, _args, _signal, _exec, _target, selection) => ({
    projects: projectList((await readRegistry(await vaultRoot(s))).rows, selection).map((r) => ({
      ...pick(r, ['projectId', 'dir', 'displayName']),
      remote: selection ? '' : (r.remote ?? ''),
    })),
  }),
  bind: async (s, args, _sig, exec, context, selection) => {
    if (context) {
      const resolution = toResolutionView(context.binding ?? context)
      resolution.hint = context.source ?? 'unavailable'
      Object.assign(resolution, await describeContext(selection, requestCwd(s, exec)))
      return { action: 'bind', result: { mode: 'show', status: 'shown', resolution } }
    }
    return bindAction(args, {
      config: s.config,
      dataRoot: s.dataRoot,
      home: s.home,
      cwd: s.cwd,
      exec,
      onBound: (k, b) => rememberBinding(s, k, b),
      diagnostics: s.diagnostics,
    })
  },
  lint: adminLint,
  promote: adminPromote,
  curation: adminCuration,
  hot: adminHot,
  digest: adminDigest,
  appraise: adminAppraise,
  jobs: (s, args) =>
    jobsAction(args, {
      queueRoot: s.queueRoot,
      diagnostics: s.diagnostics,
      kickQueueWorker: s.kickQueueWorker,
    }),
}

async function runSearch(s, args, signal, exec) {
  const activity = activitySession(s, exec)
  const deliver = (hits, viewer) => {
    cue(
      s,
      viewer,
      hits.map((h) => h.path),
      'search',
    )
    return projectHits(hits)
  }
  const started = Date.now(),
    { config, diagnostics } = s
  try {
    if (signal?.aborted) throw new IndexError('aborted', 'The search was cancelled')
    const local = args[LOCAL_LOOKUP] === true
    if (local) args = { ...args, scope: 'project', projectId: null }
    const selection = await selectRequest(s, exec, {
      force: args.scope === 'context',
    })
    if (selection) {
      const context = requireSelection(selection)
      const index = await unifiedIndex(s)
      const scope =
        local ||
        args[IMPLICIT_SCOPE] ||
        args.automaticRecall === true ||
        (args.scope === undefined && args.projectId == null)
          ? 'context'
          : (args.scope ?? 'project')
      const hits = await searchContext({
        hybrid:
          local || !['context', 'project'].includes(scope)
            ? null
            : s.scoped.forSelection(index, selection),
        index,
        context,
        policy: selection.policy,
        signal,
        args: {
          ...args,
          scope,
          intent: args[CURRENT_REQUEST],
          type: args.type == null ? null : normalizeType(args.type),
        },
      })
      const viewer = await activity()
      await selection.check()
      if (signal?.aborted) throw new IndexError('aborted', 'The search was cancelled')
      recordDiagnostic(diagnostics, 'search', {
        outcome: 'ok',
        hits: hits.length,
        ms: Math.max(0, Date.now() - started),
        engine: hits.retrievalEngine ?? 'lexical',
      })
      return deliver(hits, viewer)
    }
    const project = await resolveProject(s, exec),
      index = await indexFor(s, project)
    // Bindings share the vault and cache. Use the current index for each validated request.
    const rank = (input) => {
      s.hybrid ??= createHybridRecall({
        config,
        dataRoot: s.dataRoot,
        vaultRoot: index.status().vaultRoot,
        onWarmError: () =>
          recordDiagnostic(diagnostics, 'index', { outcome: 'embedding-warm-failed' }),
      })
      return s.hybrid.rank(input, index)
    }
    const engine =
      local || (config.retrievalEngine === 'hybrid' && config.retrievalProvider?.enabled !== true)
        ? 'lexical'
        : config.retrievalEngine
    const hits = await searchNotes(index, {
      query: args.query,
      scope: args.scope ?? 'project',
      type: args.type == null ? null : normalizeType(args.type),
      projectId: args.projectId ?? null,
      includeHistory: args.includeHistory === true,
      automaticRecall: args.automaticRecall === true,
      [FOCUS_LOOKUP]: args[FOCUS_LOOKUP],
      limit: args.limit ?? DEFAULT_SEARCH_LIMIT,
      engine,
      hybrid: { rank },
      hybridContext: typeof args.context === 'string' ? args.context : null,
      denseQuery: nonBlank(args.denseQuery) ? args.denseQuery : null,
      signal,
    })
    const facts =
      hits.retrievalEngine === 'hybrid'
        ? {
            engine: 'hybrid',
            denseCandidates: hits.denseCandidates,
            embedMs: hits.embedMs,
            fallback: hits.hybridFallback ?? 'none',
            egress: config.retrievalProvider.egress,
          }
        : !local && config.retrievalEngine === 'hybrid'
          ? { engine: 'hybrid', fallback: 'provider-disabled' }
          : { engine }
    recordDiagnostic(diagnostics, 'search', {
      outcome: 'ok',
      hits: hits.length,
      ms: Math.max(0, Date.now() - started),
      ...facts,
    })
    return deliver(hits, await activity())
  } catch (e) {
    recordDiagnostic(diagnostics, 'search', { outcome: 'failed' })
    throw e
  }
}

async function runWrite(s, args, signal, exec) {
  const proactive = agentStatus(args, s.config)
  const allowed = proactive && storagePermission(exec)
  const checkStorage = async () => {
    if (allowed && !(await allowed()))
      throw new MemoryError('agent-memory-skipped', 'Memory declined for this turn. Do not retry.')
  }
  const getCwd = () => requestCwd(s, exec)
  const cwd = getCwd()
  const source = curationSource(
    () => exec?.agent?.session,
    s.config,
    Boolean(s.onCurationHint) && s.config.autoCurate !== false,
  )
  if (proactive) await checkStorage()
  const contextual = await contextWriter(
    s,
    cwd,
    'mem_write',
    args,
    signal,
    getCwd,
    exec?.writeGuard,
  )
  let project =
    contextual ??
    (await requireProject(s, exec, 'mem_write', { bind: !proactive, live: source.live }))
  assertNotAborted({ signal })
  const request = { type: args.type, title: args.title, body: args.body }
  for (const k of WRITE_OPTIONS) if (args[k] !== undefined) request[k] = args[k]
  if (proactive) {
    project = await protectAgentProject(s, project)
    request.proactive = true
    request.status = proactive
    if (contextual) Object.assign(request, { memoryScope: 'here', memoryShare: 'private' })
  }
  checkSource(source.live)
  if (proactive || (!contextual && exec?.agent)) {
    const original = project
    project = {
      ...original,
      async checkTarget(identity) {
        await original.checkTarget?.(identity)
        if (proactive) await checkStorage()
        checkSource(source.live)
      },
    }
  }
  const session = sessionIdOf(exec)
  if (session !== null) request.session = session
  const written = await transacted(s, project, () =>
    writeMemory(project, request, { dataRoot: s.dataRoot, home: s.home }),
  )
  if (contextual && request.memoryShare !== 'private')
    await rememberWorkspace({ cwd, home: s.home, dataRoot: s.dataRoot }, contextual).catch(() => {})
  await refreshOpenIndexes(s)
  if (
    !contextual &&
    s.config.autoCurate !== false &&
    source.live() &&
    (await queueCurationHint(project, written.path, {
      dataRoot: s.dataRoot,
      home: s.home,
      diagnostics: s.diagnostics,
    })) &&
    typeof s.onCurationHint === 'function' &&
    source.live()
  ) {
    try {
      s.onCurationHint(project, [written.path], source)
    } catch (e) {
      diagErr(s.diagnostics, 'curation', 'failed', e, project.projectId)
    }
  }
  cue(s, session, publishedPaths(written.receipt, written.path), 'write')
  return { id: written.id, path: written.path, receipt: written.receipt }
}

async function runLog(s, args, signal, exec) {
  const hotSection = args.section === undefined ? undefined : HOT_SECTIONS.get(args.section)
  const session = args.session ?? sessionIdOf(exec),
    optKey = args.idempotencyKey === undefined ? {} : { idempotencyKey: args.idempotencyKey }
  if (hotSection === undefined && session == null)
    throw new RangeError(
      'mem_log needs a session: this call carries no agent session, so pass session="<id>"',
    )
  const getCwd = () => requestCwd(s, exec)
  const cwd = getCwd()
  const project =
    (await contextWriter(s, cwd, 'mem_log', args, signal, getCwd, exec?.writeGuard)) ??
    (await requireProject(s, exec, 'mem_log', { bind: true }))
  assertNotAborted({ signal })
  const receipt = await transacted(s, project, () =>
    hotSection !== undefined
      ? updateHot(
          project,
          {
            section: hotSection,
            text: args.text,
            ...(session != null ? { session } : {}),
            ...optKey,
          },
          {
            dataRoot: s.dataRoot,
            home: s.home,
            capacityChars: s.config.hotCapacityChars,
            archiveRatio: s.config.hotArchiveRatio,
          },
        )
      : appendLog(
          project,
          {
            text: args.text,
            session,
            ...(args.section !== undefined ? { section: args.section } : {}),
            ...optKey,
          },
          { dataRoot: s.dataRoot, home: s.home },
        ),
  )
  await refreshOpenIndexes(s)
  if (project.areaId && hotSection)
    await rememberWorkspace({ cwd, home: s.home, dataRoot: s.dataRoot }, project).catch(() => {})
  cue(s, session, publishedPaths(receipt, null), 'write')
  return receipt
}

async function runBrief(s, args, signal, exec) {
  const cwd = requestCwd(s, exec)
  const selection = await selectRequest(s, exec)
  if (selection) {
    const { context, policy } = selection
    if (context.kind === 'blocked')
      return {
        status: 'unbound',
        reason: context.reason,
        message: 'This directory cannot be verified for memory.',
      }
    const index = await unifiedIndex(s)
    const brief = await buildContextBrief({
      context,
      policy,
      home: s.home,
      dataRoot: s.dataRoot,
      cwd,
      config: s.config,
      index,
      args,
      signal,
    })
    await selection.check()
    return brief
  }
  const project = await resolveProject(s, exec)
  if (project === null) {
    const refusal = s.refusalByCwd.get(cwdOf(exec) ?? s.cwd) ?? null
    return refusal === null
      ? { ...BRIEF_UNBOUND }
      : {
          status: 'unbound',
          reason: refusal.reason,
          message: `mem_brief needs a bound project: ${refusal.message}`,
          ...(typeof refusal.repoRoot === 'string' ? { repoRoot: refusal.repoRoot } : {}),
        }
  }
  const index = await indexFor(s, project),
    view = await readCurationView({ dataRoot: s.dataRoot, projectId: project.projectId }),
    curationView = view?.complete === true ? view : null
  if (args.section !== undefined) {
    const page = await pageBrief(project, {
      section: args.section,
      offset: args.offset,
      limit: args.limit,
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      index,
      config: s.config,
      home: s.home,
      curationView,
      diagnostics: s.diagnostics,
    })
    assertNotAborted({ signal })
    return page
  }
  req(
    args.offset === undefined && args.limit === undefined,
    'offset and limit are only valid together with section',
  )
  const value = await buildBrief(project, {
    index,
    config: s.config,
    mode: 'full',
    signal,
    home: s.home,
    curationView,
    diagnostics: s.diagnostics,
    ...(args.delivery === undefined
      ? {}
      : { delivery: { dataRoot: s.dataRoot, ...args.delivery } }),
  })
  assertNotAborted({ signal })
  return value
}

async function runReviewQueue(s, b) {
  const project = b == null ? null : requireCurationBinding(b)
  const route = await resolveReviewRoute({
    config: s.config,
    dataRoot: s.dataRoot,
    projectId: project?.projectId ?? null,
  })
  const auto = { enabled: s.config?.autoReview !== false, routeConfigured: route !== null }
  if (project === null)
    return { total: 0, pending: 0, truncated: false, items: [], recent: [], auto }
  const [all, pending] = await Promise.all([
    listCurationProposals({ dataRoot: s.dataRoot, projectId: project.projectId }),
    listCurationProposals({ dataRoot: s.dataRoot, projectId: project.projectId, state: 'pending' }),
  ])
  const decided = all.proposals
    .filter((r) => r.state !== 'pending')
    .sort((l, r) => {
      const la = typeof l.decidedAt === 'string' ? l.decidedAt : l.createdAt,
        ra = typeof r.decidedAt === 'string' ? r.decidedAt : r.createdAt
      return la === ra ? (l.proposalId < r.proposalId ? -1 : 1) : la > ra ? -1 : 1
    })
  return {
    total: all.total,
    pending: pending.total,
    truncated: all.truncated || pending.truncated || all.unreadable.length > 0,
    auto,
    items: pending.proposals.map((r) =>
      pick(r, ['proposalId', 'kind', 'reason', 'reviewOnly', 'paths', 'createdAt']),
    ),
    recent: decided.slice(0, REVIEW_RECENT_LIMIT).map((r) => ({
      ...pick(r, ['proposalId', 'kind', 'state', 'reason']),
      ...pickNulls(r, ['decidedBy', 'decidedAt']),
    })),
  }
}

async function runReviewDetail(s, b, proposalId) {
  const project = requireReviewProject(b)
  let proposal
  try {
    proposal = await readCurationProposal({
      dataRoot: s.dataRoot,
      projectId: project.projectId,
      proposalId,
    })
  } catch (e) {
    if (e instanceof CurationStateError) throw reviewServiceError(e.code, e.message, 503)
    throw e
  }
  if (proposal === null)
    throw reviewServiceError(
      'proposal-missing',
      `no proposal ${proposalId} exists for this project`,
      404,
    )
  const evidence = await readProposalEvidence(project, proposal, {
    maxBodyChars: MAX_DETAIL_TARGET_BODY_CHARS,
  })
  let operation = null
  if (proposal.operation !== null) {
    const pts = [
      ...(typeof proposal.operation.item?.body === 'string' ? proposal.operation.item.body : ''),
    ]
    const truncated = pts.length > MAX_DETAIL_BODY_CHARS,
      notes = Array.isArray(evidence.notes) ? evidence.notes : [],
      wanted = str(proposal.operation.supersedesId)
    const note =
      proposal.operation.kind !== 'supersede'
        ? null
        : wanted === null
          ? notes.length === 1
            ? notes[0]
            : null
          : (notes.find((e) => e.id === wanted) ?? null)
    operation = {
      kind: proposal.operation.kind,
      title:
        typeof proposal.operation.item?.title === 'string' ? proposal.operation.item.title : '',
      body: truncated ? pts.slice(0, MAX_DETAIL_BODY_CHARS).join('') : pts.join(''),
      bodyTruncated: truncated,
      supersedesId:
        typeof proposal.operation.supersedesId === 'string'
          ? proposal.operation.supersedesId
          : null,
      target:
        note === null ? null : pick(note, ['path', 'title', 'status', 'body', 'bodyTruncated']),
    }
  }
  return {
    ...pick(proposal, ['proposalId', 'kind', 'state', 'reason', 'itemKey', 'createdAt']),
    reviewOnly: proposal.operation === null,
    sources: evidence.sources,
    operation,
  }
}

async function runBootstrap(resolution, config, home, dataRoot, live) {
  try {
    checkSource(live)
    return await bootstrapVault(resolution, {
      initGitOnCreate: config.initGitOnCreate === true,
      home,
      dataRoot,
    })
  } catch (error) {
    if (error?.vaultWritten !== true) await releaseCreatedPointer(resolution)
    throw error
  }
}

const reviewServiceError = (code, message, status) =>
  Object.assign(new Error(message), { code, status })
function requireReviewProject(b) {
  if (b == null)
    throw reviewServiceError(
      'proposal-missing',
      'this working directory has no bound project, so it has no review queue',
      404,
    )
  return requireCurationBinding(b)
}

async function queueCurationHint(binding, path, env) {
  if (!str(path)) return false
  try {
    const hint = await enqueueChangedSource({
      binding,
      dataRoot: env.dataRoot,
      path,
      home: env.home,
    })
    if (hint.dropped > 0)
      recordDiagnostic(env.diagnostics, 'curation', {
        outcome: 'changed-path-dropped',
        projectId: binding.projectId,
        hits: hint.dropped,
      })
    return true
  } catch (e) {
    diagErr(
      env.diagnostics,
      'curation',
      'failed',
      e,
      typeof binding.projectId === 'string' ? binding.projectId : undefined,
    )
    return false
  }
}

async function syncPostScan(project, scan, view, local, { route, live }, env) {
  const { dataRoot, home, config, diagnostics } = env
  for (const f of scan.findings) {
    checkSource(live)
    try {
      await recordCurationFindings({ binding: project, dataRoot, findings: [f], home })
    } catch (e) {
      diagErr(diagnostics, 'curation', 'failed', e, project.projectId)
    }
  }
  checkSource(live)
  let retired = 0
  try {
    const rec = await reconcileCurationFindings({ binding: project, dataRoot, home, scan })
    retired = rec.retired.length
    if (typeof rec.reason === 'string')
      recordDiagnostic(diagnostics, 'curation', {
        outcome: 'failed',
        code: rec.reason,
        projectId: project.projectId,
      })
  } catch (e) {
    diagErr(diagnostics, 'curation', 'failed', e, project.projectId)
  }
  const serviced = new Set(scan.examinedPaths),
    ack = local.filter((p) => serviced.has(p)).sort()
  checkSource(live)
  if (view.status === 'written' && ack.length > 0)
    await ackChangedSources({
      binding: project,
      dataRoot,
      paths: ack.slice(0, MAX_ACK_PATHS),
      home,
    })
  if (typeof env.kickQueueWorker === 'function') {
    checkSource(live)
    try {
      const deps = { dataRoot, home, config, route, live }
      const job = await enqueueHabitCuration(project, scan.examinedPaths, deps)
      if (job && live?.() !== false) env.kickQueueWorker()
    } catch {
      recordDiagnostic(diagnostics, 'curation', {
        outcome: 'failed',
        code: 'habit-enqueue',
        projectId: project.projectId,
      })
    }
  }
  return retired
}

async function curateForBinding(binding, options = {}, env) {
  if (!(await allowCuration(env, binding))) return 'unbound'
  checkSource(options.live)
  const { dataRoot, home, config } = env,
    buildView = env.buildView ?? buildCurationView,
    project = requireCurationBinding(binding)
  const {
      dueOnly = false,
      force = false,
      readOnly = false,
      changedPaths = null,
      maxNotes = DEFAULT_MAX_NOTES,
      maxMs = DEFAULT_MAX_MS,
    } = options,
    started = Date.now()
  let cursor = null,
    problem = null,
    queued = []
  try {
    cursor = await readCurationCursor(dataRoot, project.projectId)
  } catch (e) {
    if (!(e instanceof CurationStateError)) throw e
    problem = e.code
  }
  if (changedPaths == null)
    try {
      queued = await readChangedSources({ binding: project, dataRoot })
    } catch (e) {
      if (!(e instanceof CurationStateError)) throw e
      problem = problem ?? e.code
    }
  const local = changedPaths == null ? queued : changedPaths,
    curAt = cursor === null ? NaN : Date.parse(cursor.scannedAt)
  if (
    dueOnly &&
    !(force || local.length > 0 || !Number.isFinite(curAt) || Date.now() - curAt >= CURATION_DUE_MS)
  )
    return curationResult(project, { status: 'skipped', cursor, problem, env })
  if (readOnly) return curationResult(project, { status: 'listed', cursor, problem, env })
  const prev = await readCurationView({ dataRoot, projectId: project.projectId }),
    changed = prev?.complete === true ? local : []
  checkSource(options.live)
  const scan = await scanCuration(project, {
    dataRoot,
    maxNotes,
    maxMs,
    changedPaths: changed.length === 0 ? null : changed,
    ignoreGlobs: config.ignoreGlobs ?? [],
    home,
  })
  if (!(await allowCuration(env, project))) return 'unbound'
  checkSource(options.live)
  const view = await buildView({ binding: project, dataRoot, scan })
  checkSource(options.live)
  const retired = await syncPostScan(project, scan, view, local, options, env)
  checkSource(options.live)
  return curationResult(project, {
    status: 'scanned',
    cursor: scan.cursor,
    examined: scan.examined,
    truncated: scan.truncatedReason,
    reconciled: retired,
    counts: { findings: scan.counts.findings, unexamined: scan.counts.unexamined },
    problem: view.status === 'written' ? (problem ?? scan.truncatedReason) : view.reason,
    env,
    started,
  })
}

async function curationResult(project, input) {
  const { env, status, cursor = null } = input
  const [stored, all, pending] = await Promise.all([
    readCurationView({ dataRoot: env.dataRoot, projectId: project.projectId }),
    listCurationProposals({ dataRoot: env.dataRoot, projectId: project.projectId }),
    listCurationProposals({
      dataRoot: env.dataRoot,
      projectId: project.projectId,
      state: 'pending',
    }),
  ])
  const entries = stored?.entries ?? []
  recordDiagnostic(env.diagnostics, 'curation', {
    outcome: status,
    code: typeof input.problem === 'string' ? input.problem : undefined,
    projectId: project.projectId,
    hits: input.examined ?? 0,
    ms: Math.max(0, Math.round(Date.now() - (input.started ?? Date.now()))),
  })
  return {
    status,
    operation: status === 'listed' ? 'status' : 'scan',
    projectId: project.projectId,
    complete: stored?.complete === true,
    cursor: cursor?.afterPath ?? null,
    scannedAt: cursor?.scannedAt ?? null,
    examined: input.examined ?? 0,
    counts: {
      entries: entries.length,
      exactGroups: entries.filter((e) => (e.paths?.length ?? 0) > 1).length,
      findings: input.counts?.findings ?? 0,
      unexamined: input.counts?.unexamined ?? 0,
    },
    proposals: {
      total: all.total,
      pending: pending.total,
      items: pending.proposals.map((p) => pick(p, ['proposalId', 'kind', 'reason', 'reviewOnly'])),
      truncated: pending.truncated,
      unreadable: all.unreadable,
    },
    reconciled: { retired: Number.isSafeInteger(input.reconciled) ? input.reconciled : 0 },
    truncated: typeof input.truncated === 'string' ? input.truncated : null,
    autoEnabled: env.config.autoCurate === true,
  }
}

function projectHits(hits) {
  const views = hits.map((h) => {
    const view = {
      path: String(h.path),
      ...pickStr(h, ['id', 'projectId']),
      ...Object.fromEntries(
        ['title', 'type', 'status', 'source', 'snippet'].map((k) => [k, h[k] ?? '']),
      ),
      scoreSignals: scoreSignalsOf(h),
    }
    recordHitMeta(view, {
      hash: h.hash,
      sectionId: h.signals?.sectionId,
      semanticLead: h.signals?.semanticLead,
    })
    if (h.signals?.evidence) Object.defineProperty(view, 'evidence', { value: h.signals.evidence })
    return view
  })
  for (const fact of SEARCH_FACTS)
    if (hits[fact] !== undefined)
      Object.defineProperty(views, fact, { value: hits[fact], enumerable: false })
  return views
}

function toNoteView(note) {
  const fm = note.frontmatter,
    visible =
      !isObj(fm) || Array.isArray(fm)
        ? (fm ?? null)
        : Object.hasOwn(fm, 'retrieval')
          ? (({ retrieval: _r, ...rest }) => rest)(fm)
          : fm
  return {
    ...pick(note, ['path', 'hash', 'size', 'body']),
    frontmatter: visible,
    tags: Array.isArray(note.tags) ? note.tags : [],
    parseError: note.parseError ?? null,
    ...pickStr(note, [
      'id',
      'type',
      'title',
      'status',
      'projectId',
      'updated',
      'section',
      'sectionBody',
    ]),
  }
}

const toIndexStatusView = (s) => ({
  requestedBackend: s.requestedBackend,
  notes: s.notes ?? 0,
  ...pickNulls(s, [
    'backend',
    'reason',
    'schemaVersion',
    'lastScan',
    'lastError',
    'boundProjectId',
  ]),
  ...pickBools(s, ['degraded', 'ready', 'scanning', 'stale', 'fts']),
})

function toResolutionView(res) {
  const view = { kind: res.kind, ...pickStr(res, ['reason', 'message', 'hint']) }
  if (res.kind !== 'bound') return view
  Object.assign(
    view,
    pick(res, [
      'projectId',
      'slug',
      'displayName',
      'relativeDir',
      'registered',
      'pointerCreated',
      'pointerInherited',
      'vaultExists',
    ]),
    pickStr(res, ['previousProjectId', 'remote']),
  )
  if (res.pointerReplaced === true) view.pointerReplaced = true
  if (typeof res.retained === 'boolean') view.retained = res.retained
  return view
}

const toLintView = (r) => ({
  ...pick(r, ['projectId', 'relativeDir', 'generatedAt', 'total']),
  readOnly: r.readOnly === true,
  counts: { ...r.counts },
  findings: r.findings.map(({ kind, severity, path, message }) => ({
    kind,
    severity,
    path: path ?? null,
    message,
  })),
  index: {
    ...pick(r.index, ['files']),
    ...pickNulls(r.index, ['backend', 'notes', 'rows', 'reason']),
    ...pickBools(r.index, ['ready', 'compared']),
  },
  history: {
    policy: { ...r.history.policy },
    ...pick(r.history, ['directories', 'bytes', 'prunable']),
    pruned: [...r.history.pruned],
    needsRepair: [...r.history.needsRepair],
    oversized: r.history.oversized === true,
  },
  pending: { ...pick(r.pending, ['jobs', 'failed', 'invalid']), known: r.pending.known === true },
  repository: {
    ...pick(r.repository, ['scanned', 'candidates']),
    ...pickBools(r.repository, ['truncated', 'known']),
  },
  report: { status: r.report.status, ...pickNulls(r.report, ['path', 'message']) },
  safetyExclusions: [...r.safetyExclusions],
  ignoreGlobs: [...r.ignoreGlobs],
  truncated: pickBools(r.truncated, ['vault', 'repo']),
})

const toJobView = (j) => ({
  ...pick(j, ['jobId', 'state', 'sessionId', 'projectId', 'fromSeq', 'toSeq']),
  attempts: Number.isSafeInteger(j.attempts) ? j.attempts : 0,
  createdAt: typeof j.createdAt === 'string' ? j.createdAt : null,
  failedAt: typeof j.failedAt === 'string' ? j.failedAt : null,
  lastError: normalizeJobError(j.lastError),
  outputState: typeof j.output?.state === 'string' ? j.output.state : null,
})

async function bindAction(args, { config, dataRoot, home, cwd, exec, onBound, diagnostics }) {
  const mode = args.mode ?? 'show',
    key = cwdOf(exec) ?? cwd
  const res = await resolveBinding({ cwd: key, vaultRoot: config.vaultPath, mode, dataRoot, home }),
    view = toResolutionView(res)
  if (mode === 'show')
    return { action: 'bind', result: { mode, status: 'shown', resolution: view } }
  if (res.kind !== 'bound') {
    recordDiagnostic(diagnostics, 'bind', { outcome: 'refused', code: res.reason })
    return {
      action: 'bind',
      result: { mode, status: 'refused', resolution: view, message: res.message },
    }
  }
  if (mode === 'retain') {
    onBound?.(key, res)
    return {
      action: 'bind',
      result: {
        mode,
        status: 'retained',
        resolution: view,
        remote: res.remote,
        retained: res.retained === true,
      },
    }
  }
  const boot = await runBootstrap(res, config, home, dataRoot)
  onBound?.(key, res)
  return {
    action: 'bind',
    result: {
      mode,
      status: mode === 'fork' ? 'forked' : 'bound',
      resolution: view,
      ...pickStr(res, ['previousProjectId']),
      bootstrapped: true,
      registryUpdated: boot.registryUpdated === true,
      createdPaths: boot.createdPaths,
    },
  }
}

const countFailed = (jobs) => jobs.filter((j) => j.state === 'failed').length

async function jobsAction(args, { queueRoot, diagnostics, kickQueueWorker = null }) {
  const retry = args.retry === true,
    jobId = str(args.jobId),
    projectId = str(args.projectId)
  req(
    !retry || jobId !== null,
    'mem_admin(action="jobs", retry=true) needs jobId: name the failed job to retry',
  )
  const read = async () => (await readPendingJobs(queueRoot)).jobs
  const reply = async (status, message, filterId = null) => {
    const jobs = await read()
    return {
      status,
      jobs: (filterId === null ? jobs : jobs.filter((j) => j.jobId === filterId)).map(toJobView),
      failed: countFailed(jobs),
      message,
    }
  }
  const refuse = (outcome, message, code) => {
    recordDiagnostic(diagnostics, 'job', { outcome, jobId, ...(code ? { code } : {}) })
    return reply('refused', message)
  }
  if (retry) {
    if (projectId !== null) {
      const owned = (await read()).find((e) => e.jobId === jobId)
      if (owned !== undefined && owned.projectId !== projectId)
        return refuse(
          'retry-refused',
          `the pending job ${jobId} does not belong to project ${projectId}`,
        )
    }
    let revived
    try {
      revived = await retryJob(jobId, { queueRoot })
    } catch (e) {
      if (typeof e?.code === 'string')
        return refuse('retry-refused', `${e.code}: ${e.message}`, e.code)
      throw e
    }
    if (revived === null)
      return refuse('retry-missing', `no pending job named ${jobId} exists in the queue`)
    recordDiagnostic(diagnostics, 'job', {
      outcome: 'retried',
      jobId,
      projectId: revived.projectId,
    })
    kickQueueWorker?.()
    return reply('retried', null)
  }
  const res = await reply('listed', null, jobId)
  if (jobId !== null && res.jobs.length === 0)
    res.message = `no pending job named ${jobId} exists in the queue`
  return res
}
