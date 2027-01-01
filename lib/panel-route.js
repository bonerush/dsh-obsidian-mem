import { basename } from 'node:path'

import { resolveLocale } from './locale.js'
import { localDate } from './note-health.js'
import { sha256Hex } from './registry.js'
import { scoreSignalsOf } from './recall-evidence.js'
import { PANEL_MUTATIONS, confirmPanelAction, previewPanelAction } from './panel-actions.js'
import {
  clipCodepoints,
  csrfJsonRefusal,
  fail,
  guardRequest,
  maskHomePath,
  ok,
  payloadOf,
  registerStaticAssets,
} from './route-guard.js'

const DEFAULT_ASSETS = Object.freeze([
  './memory-panel.js',
  './memory-surface.js',
  './memory-charts.js',
  './memory-explore.js',
  './memory-heat.js',
  './memory-style.js',
])
export const PANEL_ACTIONS = Object.freeze(['overview', 'search', 'health'])
export const PANEL_MUTATION_ACTIONS = Object.freeze(['preview', 'confirm'])
const CAPABILITIES = Object.freeze({ mutations: [...PANEL_MUTATIONS], confirm: true })
const UNBOUND_CAPABILITIES = Object.freeze({ mutations: [], confirm: true })
const MAX_FAILED_JOBS = 5
const CEILINGS = Object.freeze({
  overview: 20 * 1024,
  search: 32 * 1024,
  health: 32 * 1024,
  preview: 8 * 1024,
  confirm: 8 * 1024,
})
const MAX_SESSION_ID = 180
const DEFAULT_SEARCH_LIMIT = 25
const MAX_SEARCH_LIMIT = 50
const MAX_FIELD_CHARS = 64
const MAX_SNIPPET_CHARS = 300
const RECENT_LIMIT = 8
const RECENT_SCAN_LIMIT = 500
const RECENT_MAX_DAYS = 4
const RECENT_PER_DAY = 2
const MAX_DIAGNOSTIC_EVENTS = 20
const MAX_REVIEW_ITEMS = 20
const MAX_REVIEW_PATHS = 5
const MAX_REVIEW_RECENT = 6
const MAX_REVIEW_REASON_CHARS = 200
const MAX_REVIEW_PATH_CHARS = 240
const MAX_REVIEW_ID_CHARS = 64
const MAX_REVIEW_KIND_CHARS = 48
const MAX_REVIEW_STATE_CHARS = 16
const MAX_REVIEW_DECIDED_BY_CHARS = 16
const MAX_REVIEW_STAMP_CHARS = 40
const ACTIVITY_DAYS = 84
const ACTIVITY_DAYS_MAX = 371
const TAG_LIMIT = 24
const ACTIVITY_TRIM_DAYS = 28
export const PANEL_REFRESH_INTERVAL_MS = 5000
export const PANEL_HEADER = 'x-obsidian-mem-panel'
export const PANEL_HEADER_VALUE = '1'
const lastPanelRefresh = new WeakMap()

/** @param {object} ctx @param {object} options @returns {Function} */
export function registerPanelRoute(
  ctx,
  { services, resolveBinding, scopeOf, assets, previewTokens, now = Date.now } = {},
) {
  const disposeAssets = registerStaticAssets(
    ctx,
    assets ?? DEFAULT_ASSETS,
    import.meta.url,
    'panel asset unavailable',
  )
  const disposePanel = ctx.webServer.register({
    kind: 'exact',
    path: '/obsidian-mem/panel',
    handler: async (request, response) => {
      if (!guardRequest(request, response, ['POST'])) return
      let payload
      try {
        payload = await payloadOf(request)
      } catch (error) {
        const bad = error instanceof SyntaxError || error instanceof RangeError
        return fail(
          response,
          bad ? 400 : 503,
          bad ? 'bad-request' : 'unavailable',
          bad ? error.message : 'memory panel unavailable',
        )
      }
      try {
        const action = payload.action ?? 'overview'
        if (PANEL_MUTATION_ACTIONS.includes(action)) {
          const refusal = csrfJsonRefusal(request, {
            header: PANEL_HEADER,
            value: PANEL_HEADER_VALUE,
            allowOrigin: true,
          })
          if (refusal !== null) return fail(response, refusal.status, refusal.code, refusal.message)
          const value = await answerMutation(payload, action, {
            request,
            sessions: ctx.sessions,
            resolveBinding,
            services,
            tokens: previewTokens,
            today: localDate(),
          })
          return ok(response, fit(action, value))
        }
        const options = { sessions: ctx.sessions, resolveBinding, services, scopeOf, now }
        ok(response, fit(action, await answer(payload, action, options)))
      } catch (error) {
        const bad = error instanceof SyntaxError || error instanceof RangeError
        const code = typeof error?.code === 'string' ? error.code : null
        const unbound = code === 'unbound' || code === 'project-unbound'
        const coded = typeof error?.status === 'number'
        fail(
          response,
          bad ? 400 : coded ? error.status : unbound ? 409 : 503,
          bad ? 'bad-request' : unbound ? 'unbound' : (code ?? 'unavailable'),
          bad || coded || unbound ? error.message : 'memory panel unavailable',
        )
      }
    },
  })
  return () => {
    disposePanel()
    for (const dispose of disposeAssets) dispose()
  }
}

const codedErr = (code, msg) => Object.assign(new Error(msg), { code })

async function requestContext(payload, { sessions, resolveBinding, services }) {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_SESSION_ID)
    throw new RangeError('sessionId required')
  const session = sessions.get(sessionId)
  if (session == null) throw codedErr('session-missing', 'session unavailable')
  const cwd = session.header?.cwd
  if (typeof cwd !== 'string' || cwd === '')
    throw codedErr('cwd-missing', 'session has no working directory')
  const selection = await services.selectionFor?.(cwd, () => sessions.get(sessionId)?.header?.cwd)
  // A title can be private. A foreground tab may still hold the result of an
  // older selection, even when the host reuses its session ID. Compare the
  // expected view before resolving a legacy binding or executing a query.
  const contextKey = selection
    ? sha256Hex(
        JSON.stringify([
          sessionId,
          cwd,
          selection.key,
          selection.context.areaId,
          selection.context.binding?.projectId,
          selection.policy.generation,
        ]),
      )
    : null
  if (Object.hasOwn(payload, 'contextKey') && (!contextKey || payload.contextKey !== contextKey))
    throw Object.assign(
      codedErr('context-changed', 'The memory area changed. Refresh the panel.'),
      { status: 409 },
    )
  return {
    sessionId,
    selection,
    contextKey,
    binding: selection ? selection.context.binding : await resolveBinding(cwd),
    exec: { agent: { session: { header: { id: sessionId, cwd } } } },
  }
}

async function answer(payload, action, options) {
  if (!PANEL_ACTIONS.includes(action)) throw new RangeError('unknown panel action')
  const { sessions, services, scopeOf, now } = options
  const { binding, exec, selection, contextKey } = await requestContext(payload, options)
  const bound = binding?.kind === 'bound'
  if (selection) {
    const { context, policy } = selection
    if (context.kind === 'blocked')
      throw codedErr('context-unavailable', 'The workspace could not be verified')
    if (action === 'search') {
      const args = { services, binding, bound, scopeOf, exec, selection }
      const result = await searchValue(payload, args)
      await selection.check()
      return result
    }
    const page = payload.workspace === true && action === 'overview'
    const panel = resolveLocale({ value: payload.locale })
    const brief = await services.brief(
      page ? { section: 'workspace', offset: payload.offset ?? 0, limit: 8, panel } : { panel },
      undefined,
      exec,
    )
    const feedback =
      action === 'health' ? await readFeedback(services, exec, binding, selection) : undefined
    await selection.check()
    const project = {
      state: 'context',
      name: basename(exec.agent.session.header.cwd),
      source: context.source,
      key: contextKey,
      history: policy.history && !policy.excludedProjects.includes(binding?.projectId),
    }
    return {
      ...unboundValue(null),
      project,
      feedback,
      ...(page
        ? { workspace: brief }
        : { summary: clipCodepoints(brief.summary ?? '', 3200), area: brief.area }),
    }
  }
  if (action === 'search') return searchValue(payload, { services, binding, bound, scopeOf })
  if (!bound) return unboundValue(binding?.reason ?? null)
  if (action === 'overview')
    return overviewValue({ binding, services, exec, days: activityDaysOf(payload), now })
  const result = await healthValue({ binding, services, exec, now })
  result.feedback = await readFeedback(services, exec, binding, selection)
  if (sessions.get(payload.sessionId)?.header?.cwd !== exec.agent.session.header.cwd)
    throw codedErr('context-changed', 'The memory area changed. Refresh the panel.')
  return result
}

async function readFeedback(services, exec, binding, selection) {
  const status = await services.feedbackStatus?.(exec, { binding, selection })
  if (status == null) return null
  if (status.authorized !== true) return { authorized: false }
  const result = { authorized: true }
  for (const name of [
    'exposures',
    'associations',
    'ambiguousRecoveries',
    'versions',
    'declarations',
    'decisions',
    'conventions',
    'preferences',
  ]) {
    if (!Number.isSafeInteger(status[name]) || status[name] < 0) return null
    result[name] = status[name]
  }
  return result
}

async function answerMutation(
  payload,
  action,
  { request, sessions, resolveBinding, services, tokens, today },
) {
  const { sessionId, binding, exec, selection } = await requestContext(payload, {
    sessions,
    resolveBinding,
    services,
  })
  if (selection)
    throw Object.assign(
      codedErr('context-admin', 'Project-wide maintenance is unavailable in unified mode'),
      { status: 409 },
    )
  if (binding?.kind !== 'bound')
    throw codedErr('unbound', 'a confirmed panel operation needs a bound project')
  if (action === 'preview') {
    if (!PANEL_MUTATIONS.includes(payload.mutation))
      throw new RangeError('mutation must be one of ' + PANEL_MUTATIONS.join(', '))
    const locale = resolveLocale({
      value: payload.locale,
      acceptLanguage: request.headers['accept-language'],
    })
    const p = await previewPanelAction({
      operation: payload.mutation,
      args: payload.args,
      sessionId,
      binding,
      locale,
      services,
      exec,
      tokens,
      today,
    })
    return { mutation: p.operation, token: p.token, expiresAt: p.expiresAt, preview: p.preview }
  }
  if (typeof payload.token !== 'string' || payload.token === '')
    throw new RangeError('token required')
  const c = await confirmPanelAction({
    token: payload.token,
    sessionId,
    binding,
    services,
    exec,
    tokens,
    today,
  })
  return { mutation: c.operation, result: c.result, replayed: c.replayed }
}

function unboundValue(reason) {
  return {
    project: { state: 'unbound', reason },
    counts: null,
    health: null,
    queue: { queued: 0, failed: 0, deferred: 0, failedJobs: [] },
    hot: null,
    capabilities: UNBOUND_CAPABILITIES,
    recent: [],
    digest: null,
    review: emptyReview(),
  }
}

function activityDaysOf(payload) {
  const requested = payload?.days
  if (!Number.isInteger(requested)) return ACTIVITY_DAYS
  return Math.min(ACTIVITY_DAYS_MAX, Math.max(ACTIVITY_DAYS, requested))
}

async function refreshForRead(index, now) {
  try {
    if (typeof index?.refresh !== 'function' || index.status?.()?.scanning === true) return
    const at = now()
    const last = lastPanelRefresh.get(index)
    if (last !== undefined && at - last < PANEL_REFRESH_INTERVAL_MS) return
    lastPanelRefresh.set(index, at)
    await index.refresh()
  } catch {
    // A refresh failure never fails the read.
  }
}

async function safeCall(fn, fallback = null) {
  try {
    return await fn()
  } catch {
    return fallback
  }
}

async function overviewValue({ binding, services, exec, days = ACTIVITY_DAYS, now = Date.now }) {
  const index = await services.indexForBinding(binding)
  await refreshForRead(index, now)
  const [counts, activity, tags, recent, queue, hot, digest] = await Promise.all([
    index.stats({ scope: 'project' }),
    typeof index.activity === 'function'
      ? safeCall(() => index.activity({ scope: 'project', days }))
      : null,
    typeof index.tagFrequencies === 'function'
      ? safeCall(() => index.tagFrequencies({ scope: 'project', limit: TAG_LIMIT }))
      : null,
    readRecent(index),
    readQueue(services, exec, binding),
    readHot(services, exec),
    readDigest(services, exec),
  ])
  return {
    project: projectOf(binding),
    counts,
    activity,
    tags,
    health: indexCard(index.status()),
    queue,
    hot,
    capabilities: CAPABILITIES,
    recent,
    digest,
  }
}

async function readRecent(index) {
  return dayDiverseRecent(await index.recent({ limit: RECENT_SCAN_LIMIT }))
}

function dayDiverseRecent(rows) {
  if (!Array.isArray(rows)) return []
  const dayOf = (row) => {
    const updated = row?.updated
    return typeof updated === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(updated)
      ? updated.slice(0, 10)
      : null
  }
  const days = new Set()
  for (const row of rows) {
    const day = dayOf(row)
    if (day !== null && !days.has(day)) {
      days.add(day)
      if (days.size >= RECENT_MAX_DAYS) break
    }
  }
  const perDay = new Map()
  let dated = 0
  for (const row of rows) {
    const day = dayOf(row)
    if (day === null || !days.has(day)) continue
    const count = perDay.get(day) ?? 0
    if (count >= RECENT_PER_DAY) continue
    perDay.set(day, count + 1)
    dated += 1
    if (dated >= RECENT_LIMIT) break
  }
  const unknownBudget = Math.min(RECENT_PER_DAY, RECENT_LIMIT - dated)
  const taken = new Map()
  const picked = []
  let unknowns = 0
  for (const row of rows) {
    const day = dayOf(row)
    if (day === null) {
      if (unknowns++ < unknownBudget) picked.push(row)
      continue
    }
    const target = perDay.get(day)
    const count = taken.get(day) ?? 0
    if (target !== undefined && count < target) {
      taken.set(day, count + 1)
      picked.push(row)
    }
  }
  return picked
}

async function healthValue({ binding, services, exec, now = Date.now }) {
  const index = await services.indexForBinding(binding)
  await refreshForRead(index, now)
  const [queue, hot, digest, diagnostics, review] = await Promise.all([
    readQueue(services, exec, binding),
    readHot(services, exec),
    readDigest(services, exec),
    readDiagnostics(services, exec),
    readReview(services, binding),
  ])
  return {
    project: projectOf(binding),
    index: indexCard(index.status()),
    queue,
    hot,
    capabilities: CAPABILITIES,
    diagnostics,
    digest,
    review,
  }
}

async function searchValue(payload, { services, binding, bound, scopeOf, exec, selection }) {
  const query = typeof payload.query === 'string' ? payload.query.trim() : ''
  if (query === '') throw new RangeError('query must be a non-blank string')
  const scope = payload.scope ?? 'project'
  if (!['project', 'global', 'all'].includes(scope)) throw new RangeError('invalid search scope')
  if (!selection && !bound && scope !== 'all')
    throw codedErr('unbound', 'the project is not bound; scope "all" still works')
  const field = (v) =>
    typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, MAX_FIELD_CHARS) : null
  const [type, status, limit] = [
    field(payload.type),
    field(payload.status),
    payload.limit === undefined ? DEFAULT_SEARCH_LIMIT : payload.limit,
  ]
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT)
    throw new RangeError(`limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`)
  if (selection) {
    const started = Date.now()
    const local = scope === 'project'
    const rows = await services.search(
      {
        query,
        scope: local ? 'context' : scope,
        localOnly: local,
        type,
        status,
        limit: Math.min(50, limit + 1),
      },
      undefined,
      exec,
    )
    const matches = rows.filter((h) => !status || h.status === status)
    return {
      contextual: true,
      query,
      scope,
      type,
      status,
      limit,
      hits: matches.slice(0, limit).map(hitView),
      hasMore: matches.length > limit,
      tookMs: Date.now() - started,
    }
  }
  const index = await services.indexForBinding(bound ? binding : null)
  const filters = scopeOf({
    scope,
    projectId: null,
    boundProjectId: index.boundProjectId ?? null,
    type,
    status,
    includeHistory: false,
  })
  const started = Date.now()
  const hits = await index.search({ query, filters, limit })
  const tookMs = Date.now() - started
  const scored = Number.isFinite(hits.candidatesScored) ? hits.candidatesScored : hits.length
  const views = hits.map(hitView)
  const filtered = status === null ? views : views.filter((hit) => hit.status === status)
  const visible = filtered.slice(0, limit)
  const hasMore =
    status === null
      ? scored > hits.length || filtered.length > visible.length
      : filtered.length > visible.length
  return { query, scope, type, status, limit, hits: visible, hasMore, tookMs }
}

const hitView = (hit) => ({
  path: String(hit.path ?? ''),
  title: String(hit.title ?? ''),
  type: String(hit.type ?? ''),
  status: String(hit.status ?? ''),
  source: String(hit.source ?? ''),
  snippet: String(hit.snippet ?? '').slice(0, MAX_SNIPPET_CHARS),
  scoreSignals:
    hit.signals || Array.isArray(hit.scoreSignals) ? scoreSignalsOf(hit).slice(0, 8) : [],
})

function projectOf(binding) {
  const root = typeof binding.vaultRoot === 'string' ? binding.vaultRoot : ''
  return {
    state: 'bound',
    name: binding.displayName ?? binding.slug ?? null,
    projectId: binding.projectId,
    vault: { display: maskHomePath(root), basename: root === '' ? '' : basename(root) },
    reason: null,
  }
}

function indexCard(status) {
  const state =
    status.closed === true
      ? 'closed'
      : status.ready !== true
        ? 'starting'
        : status.degraded === true
          ? 'degraded'
          : 'ready'
  return {
    state,
    backend: status.backend ?? null,
    fts: status.fts === true,
    stale: status.stale === true,
    scanning: status.scanning === true,
    notes: Number.isFinite(status.notes) ? status.notes : 0,
    lastScan: status.lastScan ?? null,
    quarantined: Array.isArray(status.quarantined) ? status.quarantined.length : 0,
    skipped: status.skipped ?? {},
    reason: status.reason ?? null,
  }
}

async function readQueue(services, exec, binding) {
  const result = (await services.admin({ action: 'jobs' }, undefined, exec))?.result ?? {}
  const jobs = Array.isArray(result.jobs) ? result.jobs : []
  const deferred = jobs.filter((job) => job.state === 'deferred').length
  const failed = Number.isFinite(result.failed)
    ? result.failed
    : jobs.filter((job) => job.state === 'failed').length
  const failedJobs = jobs
    .filter((job) => job.state === 'failed' && job.projectId === binding.projectId)
    .sort(
      (left, right) =>
        String(right.failedAt ?? '').localeCompare(String(left.failedAt ?? '')) ||
        String(left.jobId ?? '').localeCompare(String(right.jobId ?? '')),
    )
    .slice(0, MAX_FAILED_JOBS)
    .map((job) => ({
      jobId: job.jobId,
      state: job.state,
      attempts: Number.isFinite(job.attempts) ? job.attempts : 0,
    }))
  return { queued: jobs.length - deferred - failed, failed, deferred, failedJobs }
}

const finiteCount = (value) => (Number.isFinite(value) ? value : 0)

async function readHot(services, exec) {
  const result = (await services.admin({ action: 'hot', operation: 'status' }, undefined, exec))
    ?.result
  if (result == null) return null
  return {
    missing: result.missing === true,
    used: finiteCount(result.used),
    capacity: finiteCount(result.capacity),
    trigger: finiteCount(result.trigger),
    ratio: finiteCount(result.ratio),
    archivable: finiteCount(result.archivable),
    compactable: finiteCount(result.compactable),
    sections: Array.isArray(result.sections) ? result.sections : [],
  }
}

async function readDiagnostics(services, exec) {
  const result = (await services.admin({ action: 'diagnostics' }, undefined, exec))?.result
  if (result == null) return null
  const events = Array.isArray(result.events) ? result.events.slice(-MAX_DIAGNOSTIC_EVENTS) : []
  return { window: result.window ?? null, events }
}

async function readDigest(services, exec) {
  return safeCall(async () => {
    const value = await services.admin({ action: 'digest', days: 1 }, undefined, exec)
    return value?.action === 'digest' ? (value.result ?? null) : null
  })
}

function emptyReview() {
  return {
    pending: 0,
    total: 0,
    truncated: false,
    items: [],
    recent: [],
    auto: { enabled: false, routeConfigured: false },
  }
}

async function readReview(services, binding) {
  if (typeof services?.reviewQueue !== 'function') return emptyReview()
  const value = await safeCall(() => services.reviewQueue(binding))
  if (value === null || typeof value !== 'object') return emptyReview()
  const auto = value.auto !== null && typeof value.auto === 'object' ? value.auto : {}
  return {
    pending: finiteCount(value.pending),
    total: finiteCount(value.total),
    truncated: value.truncated === true,
    items: (Array.isArray(value.items) ? value.items : [])
      .slice(0, MAX_REVIEW_ITEMS)
      .map(reviewItemOf),
    recent: (Array.isArray(value.recent) ? value.recent : [])
      .slice(0, MAX_REVIEW_RECENT)
      .map(reviewRecentOf),
    auto: { enabled: auto.enabled === true, routeConfigured: auto.routeConfigured === true },
  }
}

function reviewPathText(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === '' ? '' : maskHomePath(text)
}

function reviewItemOf(value) {
  const row = value !== null && typeof value === 'object' ? value : {}
  const paths = Array.isArray(row.paths) ? row.paths.slice(0, MAX_REVIEW_PATHS) : []
  return {
    proposalId: clipCodepoints(row.proposalId, MAX_REVIEW_ID_CHARS),
    kind: clipCodepoints(row.kind, MAX_REVIEW_KIND_CHARS),
    reason: clipCodepoints(row.reason, MAX_REVIEW_REASON_CHARS),
    reviewOnly: row.reviewOnly === true,
    paths: paths.map((path) => clipCodepoints(reviewPathText(path), MAX_REVIEW_PATH_CHARS)),
    createdAt: clipCodepoints(row.createdAt, MAX_REVIEW_STAMP_CHARS),
  }
}

function reviewRecentOf(value) {
  const row = value !== null && typeof value === 'object' ? value : {}
  return {
    proposalId: clipCodepoints(row.proposalId, MAX_REVIEW_ID_CHARS),
    kind: clipCodepoints(row.kind, MAX_REVIEW_KIND_CHARS),
    state: clipCodepoints(row.state, MAX_REVIEW_STATE_CHARS),
    decidedBy: clipCodepoints(row.decidedBy, MAX_REVIEW_DECIDED_BY_CHARS),
    decidedAt: clipCodepoints(row.decidedAt, MAX_REVIEW_STAMP_CHARS),
    reason: clipCodepoints(row.reason, MAX_REVIEW_REASON_CHARS),
  }
}

const byteLength = (value) => Buffer.byteLength(JSON.stringify({ ok: true, value }), 'utf8')

function fit(action, value) {
  const ceiling = CEILINGS[action] ?? CEILINGS.search
  let current = value
  for (let guard = 64; guard > 0 && byteLength(current) > ceiling; guard -= 1) {
    const next = shrink(action, current)
    if (next === null) break
    current = next
  }
  if (byteLength(current) > ceiling) {
    if (action === 'overview')
      current = {
        ...current,
        counts:
          current.counts === null
            ? null
            : { ...current.counts, byType: [], byStatus: [], flow: [] },
        activity: null,
        tags: null,
        hot: current.hot === null ? null : { ...current.hot, sections: [] },
        recent: [],
        digest: null,
      }
    if (action === 'health')
      current = {
        ...current,
        index: current.index === null ? null : { ...current.index, skipped: {} },
        hot: current.hot === null ? null : { ...current.hot, sections: [] },
        diagnostics: current.diagnostics === null ? null : { ...current.diagnostics, events: [] },
        review:
          current.review == null ? emptyReview() : { ...current.review, items: [], recent: [] },
      }
  }
  if (byteLength(current) > ceiling)
    throw codedErr('response-too-large', 'panel response exceeds its byte ceiling after trimming')
  return current
}

function shrink(action, value) {
  const half = (list) => list.slice(0, Math.floor(list.length / 2))
  const halveAt = (parent, key) =>
    Array.isArray(parent?.[key]) && parent[key].length > 0
      ? { ...parent, [key]: half(parent[key]) }
      : null
  if (value.area) {
    // Keep the newest entries and the legacy summary. A long preference may
    // cost more bytes than every title in the sample combined.
    const keys = ['notes', 'tasks', 'constraints', 'preferences']
    const largest = keys.sort((a, b) => byteLength(value.area[b]) - byteLength(value.area[a]))[0]
    const area = halveAt(value.area, largest)
    return area && { ...value, area: { ...area, bounded: true } }
  }
  if (action === 'overview') {
    const designed = activityWindowTo(value.activity, ACTIVITY_DAYS)
    if (designed !== null) return { ...value, activity: designed }
    const tags = halveAt(value.tags, 'items')
    if (tags !== null) return { ...value, tags }
    if (value.counts?.flow?.length > 0) return { ...value, counts: { ...value.counts, flow: [] } }
    for (const key of ['byType', 'byStatus']) {
      const counts = halveAt(value.counts, key)
      if (counts !== null) return { ...value, counts }
    }
    const shorter = activityWindowTo(value.activity, ACTIVITY_TRIM_DAYS)
    if (shorter !== null) return { ...value, activity: shorter }
    const hot = halveAt(value.hot, 'sections')
    if (hot !== null) return { ...value, hot }
    if (value.recent.length > 0) return { ...value, recent: half(value.recent) }
    if (value.digest != null) return { ...value, digest: null }
  }
  if (action === 'search' && value.hits.length > 0)
    return { ...value, hits: half(value.hits), hasMore: true }
  if (action === 'health') {
    for (const [k, sub] of [
      ['diagnostics', 'events'],
      ['hot', 'sections'],
    ]) {
      const next = halveAt(value[k], sub)
      if (next !== null) return { ...value, [k]: next }
    }
    if (value.review?.recent?.length > 0)
      return { ...value, review: { ...value.review, recent: [] } }
    const review = halveAt(value.review, 'items')
    if (review !== null) return { ...value, review }
  }
  return null
}

function activityWindowTo(activity, days) {
  if (activity == null) return null
  const list = Array.isArray(activity.days) ? activity.days : []
  if (list.length <= days) return null
  const drop = list.length - days
  return {
    ...activity,
    from: list[drop],
    days: list.slice(drop),
    created: Array.isArray(activity.created) ? activity.created.slice(drop) : [],
    updated: Array.isArray(activity.updated) ? activity.updated.slice(drop) : [],
  }
}
