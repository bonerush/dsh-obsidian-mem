// Pure digest collection & projection; all I/O and appraisal come from caller seams.
const MAX_SOURCES = 200,
  EMPTY_WINDOW_SOURCES = 50,
  MAX_MS = 500,
  MAX_FINDINGS = 20
const compareText = (l, r) => (l < r ? -1 : l > r ? 1 : 0)
const generatedDigest = (p) => /(?:^|\/)_meta\/digest\.md$/iu.test(p)
const pad2 = (n) => String(n).padStart(2, '0')
const calendarDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const req = (ok, msg) => {
  if (!ok) throw new RangeError(msg)
}

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T|$)/u.test(value)) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) &&
    new Date(parsed).toISOString().slice(0, 10) === value.slice(0, 10)
    ? parsed
    : null
}

function localCalendarDay(value) {
  if (typeof value !== 'string') return null
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return timestamp(value) === null ? null : value
  const parsed = timestamp(value)
  return parsed === null ? null : calendarDate(new Date(parsed))
}

function inWindow(value, window) {
  const from = Date.parse(window.from),
    to = Date.parse(window.to)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return false
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value))
    return (
      timestamp(value) !== null &&
      value >= calendarDate(new Date(from)) &&
      value <= calendarDate(new Date(to))
    )
  const parsed = timestamp(value)
  return parsed !== null && parsed >= from && parsed <= to
}

const newestFirst = (l, r) =>
  (timestamp(r.updated) ?? -Infinity) - (timestamp(l.updated) ?? -Infinity) ||
  compareText(l.path, r.path)

async function runWithDeadline(read, failure, ctx) {
  const remaining = ctx.deadline - ctx.now()
  if (remaining <= 0 || ctx.controller.signal.aborted) {
    ctx.incomplete('deadline')
    ctx.controller.abort()
    return null
  }
  let timer
  const expired = Symbol('deadline')
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => read({ signal: ctx.controller.signal })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(expired), remaining)
      }),
    ])
    if (value !== expired) return value
    ctx.incomplete('deadline')
    ctx.controller.abort()
    return null
  } catch {
    ctx.incomplete(failure)
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function readSnapshot(reader, name, ctx) {
  const val =
    typeof reader === 'function' ? await runWithDeadline(reader, `${name}-read`, ctx) : null
  if (val && typeof val === 'object' && !Array.isArray(val)) return val
  ctx.incomplete(`${name}-unavailable`)
  return null
}

/** Collect a deterministic, bounded digest using caller-supplied readers and shared appraisal. @param {object} [options] @returns {Promise<object>} */
export async function collectDigest(options = {}) {
  const days = options.days === undefined ? 1 : options.days
  req(
    Number.isSafeInteger(days) && days >= 1 && days <= 30,
    'digest.days must be an integer in 1..30',
  )
  const clock = options.clock ?? (() => new Date()),
    now = options.now ?? Date.now
  for (const [name, fn] of Object.entries({
    clock,
    now,
    listSources: options.listSources,
    readSource: options.readSource,
    appraise: options.appraise,
  }))
    req(typeof fn === 'function', `digest.${name} must be a function`)
  const instant = clock()
  req(
    instant instanceof Date && Number.isFinite(instant.getTime()),
    'digest.clock must return a valid Date',
  )
  const window = {
    days,
    from: new Date(instant.getTime() - days * 86_400_000).toISOString(),
    to: instant.toISOString(),
  }
  const reasons = new Set(),
    collection = {
      basis: 'inspected-source-notes',
      inspected: 0,
      limit: MAX_SOURCES,
      truncated: false,
      incomplete: false,
      reasons: [],
    }
  const ctx = {
    deadline: now() + MAX_MS,
    now,
    controller: new AbortController(),
    incomplete: (reason) => {
      collection.incomplete = true
      reasons.add(reason)
    },
  }
  const [listing, hot, queue] = await Promise.all([
    runWithDeadline(
      (i) => options.listSources({ ...i, window, limit: MAX_SOURCES + 1 }),
      'source-list',
      ctx,
    ),
    readSnapshot(options.readHot, 'hot', ctx),
    readSnapshot(options.readQueue, 'queue', ctx),
  ])
  const listed = Array.isArray(listing?.sources) ? listing.sources : []
  if (!Array.isArray(listing?.sources)) ctx.incomplete('source-list')
  if (listing?.truncated === true || listed.length > MAX_SOURCES + 1) {
    collection.truncated = true
    reasons.add('source-limit')
  }
  const unique = new Map()
  for (const s of listed.slice(0, MAX_SOURCES + 1)) {
    if (typeof s?.path === 'string' && !generatedDigest(s.path) && !unique.has(s.path))
      unique.set(s.path, s)
  }
  const sources = [...unique.values()].sort(newestFirst)
  const changed = sources.filter((s) => inWindow(s.updated, window))
  const candidates = changed.length === 0 ? sources : changed,
    limit = changed.length === 0 ? EMPTY_WINDOW_SOURCES : MAX_SOURCES
  if (candidates.length > limit) {
    collection.truncated = true
    reasons.add('source-limit')
  }

  const records = []
  for (const s of candidates.slice(0, limit)) {
    if (now() >= ctx.deadline || ctx.controller.signal.aborted) {
      ctx.incomplete('deadline')
      ctx.controller.abort()
      break
    }
    collection.inspected += 1
    const note = await runWithDeadline((i) => options.readSource(s.path, i), 'source-read', ctx)
    if (!note || typeof note !== 'object') {
      if (!ctx.controller.signal.aborted) ctx.incomplete('source-read')
      continue
    }
    if (!generatedDigest(note.path ?? s.path)) {
      records.push({
        path: s.path,
        title: note.title ?? '',
        type: note.type ?? 'untyped',
        status: note.status ?? '',
        updated: note.updated ?? null,
        projectId: note.projectId ?? null,
        data: note.frontmatter ?? null,
        body: note.body ?? '',
      })
    }
  }
  const changedRecords = records.filter((r) => inWindow(r.updated, window))
  const appraisal = await runWithDeadline(
    (i) =>
      options.appraise(changedRecords.length === 0 ? records.slice(0, 50) : changedRecords, {
        ...i,
        today: window.to.slice(0, 10),
        now,
        maxNotes: MAX_SOURCES,
        maxMs: Math.max(0, Math.floor(ctx.deadline - now())),
        maxFindings: MAX_FINDINGS,
      }),
    'appraisal-read',
    ctx,
  )
  collection.reasons = [...reasons].sort(compareText)
  return renderDigest(records, { window, appraisal, hot, queue, collection })
}

/** Project already-read source records into the v3 digest shape without I/O. @param {object[]} records @param {object} input @returns {object} */
export function renderDigest(records, input) {
  const { window, hot = null, queue = null, collection } = input
  const notes = { created: 0, updated: 0, superseded: 0, byType: [] },
    byType = new Map()
  for (const r of records) {
    const created = inWindow(r.data?.created, window)
    const updated =
      inWindow(r.updated, window) &&
      localCalendarDay(r.updated) !== localCalendarDay(r.data?.created)
    notes.created += Number(created)
    notes.updated += Number(updated)
    notes.superseded += Number(r.status === 'superseded')
    if (!created && !updated) continue
    const type = r.type || 'untyped',
      c = byType.get(type) ?? { type, created: 0, updated: 0 }
    c.created += Number(created)
    c.updated += Number(updated)
    byType.set(type, c)
  }
  notes.byType = [...byType.values()].sort(
    (l, r) => r.created - l.created || compareText(l.type, r.type),
  )
  const appraisal = input.appraisal
    ? {
        findings: input.appraisal.findings.slice(0, MAX_FINDINGS),
        total: input.appraisal.total,
        truncated:
          input.appraisal.truncated ||
          input.appraisal.findings.length > MAX_FINDINGS ||
          collection.truncated ||
          collection.incomplete,
        scanned: input.appraisal.scanned,
      }
    : null
  return {
    window: { ...window },
    notes,
    hot,
    queue,
    appraisal,
    recent: [...records]
      .sort(newestFirst)
      .slice(0, 8)
      .map(({ path, title, type, status, updated }) => ({ path, title, type, status, updated })),
    snapshot: {
      at: window.to,
      basis: 'current-status-among-inspected-sources',
      fields: ['notes.superseded', 'hot', 'queue'],
    },
    collection: { ...collection, reasons: [...collection.reasons] },
  }
}
