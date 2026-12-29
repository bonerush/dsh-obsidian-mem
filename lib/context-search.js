// @ts-check
import { indexText, IndexError, readNote, validateSearch, DEFAULT_LIMIT } from './index-db.js'
import { identifiers, localTopic, rankExcerpts, specificMatches } from './context-rank.js'
import { AUTOMATIC_EXCLUDED_STATUSES, localDate, noteReviewFinding } from './note-health.js'
import { isUuidV4 } from './pointer.js'
import { mentionsTitle } from './recall-evidence.js'
import { readRegistry } from './registry.js'
import { resolveScope } from './search.js'
import { unsafeSource } from './user-source.js'

const LOCAL_QUESTION =
  /本项目|当前项目|本仓库|本目录|这个项目|这里的|上次|进度|做到哪|下一步|待办|规[则定]|约定|要求|怎么发布|继续|(?:^|\s)(?:this (?:repo|project|workspace)|next steps?|current (?:status|project)|progress|continue|conventions?|rules?|policy|policies|requirements?|todo|where did we)\b/iu
const RATIONALE =
  /原因|为什么|取舍|决策|当初|选型|对比|比较|\b(?:why|tradeoffs?|decision|rationale|compare)\b/iu
const NOTES = /^Projects\/[^/]+\/(?:Pitfalls|Docs|Conventions|Decisions)\/.+\.md$/u
const LIBRARY = /^Library\/Notes\/[^/]+\.md$/u
const LEVELS = ['here', 'ancestor', 'shared', 'reference']
const denied = () =>
  new IndexError('context-restricted', 'The requested source is outside this context')

function usableHistory(record, fm, today) {
  if (!record.id?.trim() || fm.superseded_by != null || noteReviewFinding(fm, today)) return false
  if (fm.assertion != null && !['stated', 'observed'].includes(fm.assertion)) return false
  if (
    fm.confidence != null &&
    (!Number.isFinite(fm.confidence) || fm.confidence < 0.75 || fm.confidence > 1)
  )
    return false
  const date = fm.review_after
  if (date == null) return true
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return false
  const instant = new Date(date)
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(date)
}

/** Evaluate permissions from the actual Markdown bytes, including explicit reads and all. */
export async function contextAccess(context, policy) {
  if (context.kind === 'blocked') throw denied()
  const current = context.binding?.projectId ?? null
  const hidden = new Set(policy.excludedProjects)
  const isolated = current !== null && hidden.has(current)
  const registry = await readRegistry(context.vaultRoot)
  const today = localDate()
  const forbidden = registry.rows.filter((r) => hidden.has(r.projectId) && r.projectId !== current)
  const origins = new Map()
  const sameProject = (path, id) =>
    current !== null && id === current && path.startsWith(context.binding.relativeDir + '/')
  const classify = (record, fm, body, explicit = false, manual = false) => {
    const { path, projectId, type, status, title } = record
    const shared = path.startsWith('Methods/') || path === '_meta/user.md'
    const library = path.startsWith('Library/')
    const own = sameProject(path, projectId)
    const area = fm?.mem_area
    if (!shared && !library && !own) {
      const row = registry.byId.get(projectId)
      if (!row || !path.startsWith(row.dir + '/') || isolated || hidden.has(projectId)) return null
    }
    if ((shared || library) && projectId != null) return null
    // A broken scoped note cannot gain project-wide visibility by losing its area.
    if (!area && (fm?.mem_share != null || fm?.mem_scope != null)) return null
    if (library && !isUuidV4(area)) return null
    if (area != null && !isUuidV4(area)) return null
    if (fm?.mem_scope != null && !['here', 'subtree', 'project'].includes(fm.mem_scope)) return null
    if (fm?.mem_share != null && !['auto', 'private'].includes(fm.mem_share)) return null
    if (fm?.mem_scope === 'project' && !own && library) return null
    if (
      forbidden.some((r) => [path, title, body, record.text].some((s) => s?.includes(r.dir + '/')))
    )
      return null
    const here = (own && !area) || ((own || library) && area === context.areaId)
    if (!here && fm?.mem_share === 'private') return null
    if (isolated && !own) return null
    if (explicit) return here ? 'here' : shared ? 'shared' : 'explicit'
    if (!fm || typeof fm !== 'object' || record.signals?.frontmatterBroken || record.parseError)
      return null
    const localProposal = manual && here && type === 'decision' && status === 'proposed'
    if ((!localProposal && !['active', 'accepted'].includes(status)) || path.endsWith('/index.md'))
      return null
    if (unsafeSource([path, title, body].join('\n'), true)) return null
    if (shared) return path.startsWith('Methods/') && type === 'method' ? 'shared' : null
    if (!NOTES.test(path) && !LIBRARY.test(path)) return null
    if (['session-log', 'hot', 'hub'].includes(type)) return null
    if (here) return 'here'
    if (own && fm.mem_scope === 'project') return 'ancestor'
    if ((own || library) && fm.mem_scope === 'subtree' && context.ancestors.includes(area))
      return 'ancestor'
    if (!policy.history || isolated || !usableHistory(record, fm, today)) return null
    if (
      (type === 'gotcha' &&
        status === 'active' &&
        (library || /^Projects\/[^/]+\/Pitfalls\/[^/]+\.md$/u.test(path))) ||
      (type === 'decision' &&
        status === 'accepted' &&
        (library || /^Projects\/[^/]+\/Decisions\/[^/]+\.md$/u.test(path)))
    )
      return 'reference'
    return null
  }
  // Promotion copies the source body. Later privacy or lifecycle edits to
  // that source must also withdraw the generated copy, even on a direct read.
  const visible = async (record, fm, body, explicit = false, manual = false) => {
    const level = classify(record, fm, body, explicit, manual)
    if (!level || !record.path.startsWith('Methods/')) return level
    const marker = body?.match(/^- 来源：\[\[([^|\r\n]+)\|/mu)
    if (!marker) return fm?.mem_area || body?.includes('- 来源：[[') ? null : level
    const path = marker[1] + '.md'
    if (!/^(?:Projects\/[^/]+|Library)\//u.test(path)) return null
    const original = await readNote(context.vaultRoot, path, null).catch(() => null)
    if (
      !original ||
      original.parseError ||
      original.frontmatter?.mem_share === 'private' ||
      !classify(original, original.frontmatter, original.body, true)
    )
      return null
    if (
      !explicit &&
      (!['active', 'accepted'].includes(original.status) ||
        !usableHistory(original, original.frontmatter, today))
    )
      return null
    origins.set(record.path, path)
    return level
  }
  return {
    classify,
    visible,
    origins,
    isolated,
    excluded: [...hidden].filter((id) => id !== current),
    async check(note) {
      if (!(await visible(note, note.frontmatter, note.body, true))) throw denied()
    },
  }
}

// Distinct matching evidence is comparable across lanes. SQLite BM25 magnitudes
// from different pools cannot confer authority on an out-of-project source.
function combine(hits, query, limit, automatic, origins, intent) {
  const minimum = Math.min(4, Math.max(2, Math.ceil(new Set(indexText(query)).size * 0.45)))
  const order = ({ signals: s }) => LEVELS.indexOf(s.context)
  const strong = ({ signals: s }) =>
    s.titleExact || s.titleContains || s.phraseContains || s.titleEvidence || s.tokenHits >= minimum
  // A long question may have just two discriminative terms. Only manual
  // requests use excerpt coverage. Automatic delivery retains its own gate.
  hits = specificMatches(hits, intent, automatic)
  const lead = automatic ? null : hits.find((h) => order(h) <= 1)
  const candidates = hits
    .filter(
      (h) =>
        order(h) <= 1 &&
        (automatic ||
          strong(h) ||
          h.signals.tokenHits >= 2 ||
          (h === lead && localTopic(h, query))),
    )
    .sort((a, b) => b.score - a.score || order(a) - order(b))
  const local = automatic ? candidates : rankExcerpts(candidates, query)
  const plain = intent.toLowerCase()
  const extra = hits.filter((h) => order(h) > 1 && (strong(h) || mentionsTitle(h, plain)))
  const qualified = extra.length
    ? [...local.filter(strong), ...extra, ...local.filter((h) => !strong(h))]
    : local
  const seen = new Set()
  const sources = new Set()
  let refs = 0
  return qualified
    .filter((h) => {
      const identity = h.hash ?? h.path
      const source = origins.get(h.path) ?? h.path
      if (seen.has(identity) || sources.has(source)) return false
      if (automatic && h.signals.context === 'reference' && refs++ >= 1) return false
      seen.add(identity)
      sources.add(source)
      return true
    })
    .slice(0, limit)
}

/** Run a bounded, local, policy-filtered query. No cross-project provider warm or reranking. */
export async function searchContext({ index, context, policy, args, signal = undefined }) {
  const {
    query,
    scope = 'context',
    type = null,
    status = null,
    limit = DEFAULT_LIMIT,
    includeHistory = false,
    projectId = null,
  } = args
  const explicit = scope !== 'context'
  const intent = args.automaticRecall ? (args.intent ?? args.denseQuery ?? query) : query
  if (!explicit && projectId != null)
    throw new RangeError('scope "context" does not accept projectId')
  validateSearch(query, limit, { type, status, denseQuery: null })
  const current = context.binding?.projectId ?? null
  const scoped = (kind, id = null) =>
    resolveScope({
      scope: kind,
      projectId: id,
      boundProjectId: current,
      type,
      status,
      includeHistory,
    })
  const filters = explicit ? scoped(scope, projectId) : null
  const access = await contextAccess(context, policy)
  const names = explicit ? [] : identifiers(intent)
  const ready = await index.waitReady(signal)
  if (!ready.ready)
    throw new IndexError(
      ready.reason === 'aborted' ? 'aborted' : 'index-not-ready',
      'Memory index is unavailable',
    )
  const run = (base, lane) => {
    const contextGate = async (hit, fm, body, bytes) => {
      // Inspect the frontmatter as well as display text for excluded links.
      // Keep the source bytes off the hit that will be sent to the caller.
      const record = access.excluded.length ? { ...hit, text: bytes } : hit
      const level = await access.visible(record, fm, body, explicit, args.automaticRecall !== true)
      if (!level || explicit) return level
      if (lane === 'reference')
        return level === 'reference' && (hit.type !== 'decision' || RATIONALE.test(intent))
          ? level
          : null
      return level === 'reference' ? null : level
    }
    return index.search({
      query,
      signal,
      limit: explicit
        ? limit
        : Math.min(
            50,
            Math.max(
              limit,
              lane === 'local' || lane === 'personal' ? (args.automaticRecall ? 8 : 12) : 4,
            ),
          ),
      focusBody: !explicit || scope === 'project',
      filters: {
        ...base,
        contextGate,
        contextLane: lane,
        contextNames: names,
        area: context,
        excludedProjects: access.excluded,
        contextEvidence: !explicit || scope === 'project',
        automaticRecall: args.automaticRecall === true,
        ...(!explicit ? { excludeStatuses: [...AUTOMATIC_EXCLUDED_STATUSES] } : {}),
      },
    })
  }
  if (explicit) return run(filters, 'explicit')
  const pools = []
  if (current) pools.push(run(scoped('project'), 'local'))
  if (!access.isolated) {
    if (context.kind === 'personal') pools.push(run(scoped('all'), 'personal'))
    if (!args.localOnly) {
      pools.push(run(scoped('global'), 'shared'))
      if (policy.history && !LOCAL_QUESTION.test(intent))
        pools.push(run(scoped('all'), 'reference'))
    }
  }
  const lists = await Promise.all(pools)
  if (signal?.aborted) throw new IndexError('aborted', 'Context query cancelled')
  const hits = combine(
    lists.flat(),
    query,
    limit,
    args.automaticRecall === true,
    access.origins,
    intent,
  )
  const truncated = lists.some((l) => l.truncated)
  Object.defineProperties(hits, {
    truncated: { value: truncated },
    truncationReason: { value: truncated ? 'context-window' : null },
    candidateWindow: { value: lists.reduce((n, l) => n + (l.candidateWindow ?? 0), 0) },
    retrievalEngine: { value: 'lexical' },
  })
  return hits
}
