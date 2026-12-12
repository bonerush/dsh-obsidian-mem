// @ts-check

import { queryKeyFor } from './recall-state.js'
import { indexText } from './index-text.js'
import { createHash } from 'node:crypto'
import {
  PREVIOUS,
  FIRST,
  RETURN_CUE,
  REVISION,
  REPRINT,
  RECAP,
  DEICTIC,
  EXTRA,
  genericQuote,
  elliptical,
} from './recall-intent.js'
import { resolveSubject } from './recall-resolve.js'

// This capability travels only between automatic recall and the local index.
// It is never a user-supplied tool parameter or part of the text sent to a model.
export const FOCUS_LOOKUP = Symbol('local recall focus')
const MAX_SUBJECTS = 3
const MAX_GAP = 8
const digest = (value) => createHash('sha256').update(value).digest('hex')
const promptKey = (text) => digest(text.normalize('NFC').trim().replace(/\s+/gu, ' '))
const identity = (hit) =>
  digest(JSON.stringify([hit.path, hit.projectId ?? '', hit.id ?? '', hit.type ?? '', hit.title]))
// The existing tracker already has paths. Resolve a turn only if it delivered
// exactly one non-hint source. A section alias can repeat the same path.
function pathAt(tracker, turn) {
  const paths = new Set()
  for (const [id, entry] of tracker.entries) {
    if (entry.lastTurn !== turn) continue
    if (!entry.hash || entry.hint) return null
    paths.add(id.split('\0')[0])
  }
  return paths.size === 1 ? [...paths][0] : null
}

// Bind the continuation to the last actual input and its deliveries. This
// detects accidental mixing of snapshots, not hostile local modification.
function checksum(tracker, text, turn, first, refs) {
  const evidence = refs.map((ref) => {
    const n = Number(ref.split(':')[0])
    const path = pathAt(tracker, n)
    const e = tracker.entries.get(path + '\0*')
    return [ref, path, e?.hash, e?.lastQueryKey, ...(e?.stamp ? [e.stamp, e.titleKey] : [])]
  })
  return digest(JSON.stringify([promptKey(text), turn, first, evidence]))
}
function store(tracker, text, first, topics) {
  const refs = topics.map((t) => t.turn + ':' + t.key)
  const seal = checksum(tracker, text, tracker.turn, first, refs)
  tracker.focus = [seal + ':' + first, ...refs].join('/')
}

export function prepareFocus(tracker, cues, context) {
  const saved = tracker.focus
  tracker.focus = undefined
  if (!saved || typeof context !== 'string' || cues.excluded) return null
  const [header, ...refs] = saved.split('/')
  const [previous, first] = header.split(':')
  if (previous !== checksum(tracker, context, tracker.turn - 1, first, refs)) return null
  const topics = refs.map((ref) => {
    const [date, key] = ref.split(':')
    const turn = Number(date)
    return { turn, key, path: pathAt(tracker, turn) }
  })
  if (!topics[0]?.path || topics[0].turn >= tracker.turn || tracker.turn - topics[0].turn > MAX_GAP)
    return null
  if (cues.challenge) return { topics, first }
  // A suppressed resubmission of the original request is not a topic change.
  const resubmitted =
    topics[0].turn === tracker.turn - 2 &&
    tracker.entries.get(topics[0].path + '\0*')?.lastQueryKey === queryKeyFor(indexText(context))
  const parked = !resubmitted && topics[0].turn !== tracker.turn - 1
  if (promptKey(context) === promptKey(cues.raw)) return { topics, first, repeat: true }
  if (RECAP.test(cues.plain)) {
    const members = topics.filter((t) => t.path && tracker.turn - t.turn <= MAX_GAP).slice(0, 2)
    if (members.length !== 2) return { topics, first }
    const target = { members }
    cues.detail = true
    cues.prior = context
    cues.args[FOCUS_LOOKUP] = target
    return { topics, first, target, recap: true }
  }
  if (cues.namedEdit) return { topics, first, revision: true }
  const intent = RETURN_CUE.exec(cues.plain)?.[0]
  const ordinal = intent && PREVIOUS.exec(cues.plain)?.[0]
  const returning = ordinal || intent
  const reprint = REPRINT.test(cues.plain)
  const namedQuote = reprint && !genericQuote(cues.plain)
  const target =
    (returning && !ordinal) || namedQuote
      ? {
          question: cues.plain,
          quoting: namedQuote,
          label: namedQuote
            ? cues.plain
            : cues.plain
                .slice(returning.length)
                .split(/[,，。?？!！.]/u)[0]
                .trim(),
          options: topics.filter((t) => t.path && tracker.turn - t.turn <= MAX_GAP),
        }
      : returning
        ? FIRST.test(returning)
          ? topics.find((t) => t.key === first)
          : topics[parked ? 0 : 1]
        : topics[0]
  if (
    !target?.options &&
    (!target?.path || tracker.turn - target.turn > MAX_GAP || target.turn >= tracker.turn)
  )
    return { topics, first }
  if (!returning && parked && !namedQuote) return { topics, first }
  const extra = EXTRA.test(cues.plain) || (!cues.excluded && elliptical(cues.plain))
  if (!returning && !extra && !namedQuote && !cues.anchor) return { topics, first }
  const revision =
    cues.anchor &&
    REVISION.test(cues.plain) &&
    (!reprint ||
      /改了|修改了|更新了|刚更新|已更新|刚改过|\b(?:i|we) (?:just )?(?:changed|updated|revised)\b/iu.test(
        cues.plain,
      ))
  if (revision) target.changedFrom = tracker.entries.get(target.path + '\0*')?.hash
  const explicit =
    returning ||
    cues.detail ||
    extra ||
    revision ||
    reprint ||
    (cues.anchor && DEICTIC.test(cues.plain))
  if (explicit) {
    cues.detail = true
    // A nonempty prior also prevents mixed scores and weak leads from being
    // accepted as standalone evidence. Never add a stored title to provider input.
    cues.prior ||= context
    cues.args[FOCUS_LOOKUP] = target
  }
  return { topics, target, returning, first, revision }
}

// An unrelated turn may interrupt a named task. Park it for deliberate
// return only. Its last delivery turn can no longer match implicit follow-ups.
export function parkFocus(tracker, cues, focus) {
  if (!focus?.topics || focus.target?.valid === false || cues.excluded) return
  const refs = focus.topics.filter((t) => t.path && tracker.turn - t.turn < MAX_GAP)
  if (refs.length) store(tracker, cues.raw, focus.first, refs)
}

export function focusedMatch(hit, target) {
  return Boolean(
    target &&
    target.valid !== false &&
    (!target.changedFrom || target.changedFrom !== hit.hash) &&
    hit.path === target.path &&
    identity(hit) === target.key,
  )
}

export function maintainFocus(tracker, cues, focus, hit, verified) {
  if (!verified || cues.excluded) return
  const others = (focus?.topics ?? []).filter(
    (t) => t.path && t.path !== hit.path && tracker.turn - t.turn < MAX_GAP,
  )
  const subjects = [{ turn: tracker.turn, key: identity(hit) }, ...others].slice(0, MAX_SUBJECTS)
  store(tracker, cues.raw, focus?.first ?? subjects[0].key, subjects)
}

// Re-read the scoped, exact title group. The path is never opened directly
// from session data. Eligibility, hash repair and content verification run
// through the same candidate verifier as regular lexical search.
export async function focusGroup(
  db,
  ref,
  filters,
  limit,
  signal,
  whereFor,
  verify,
  hitsBefore = [],
) {
  if (!ref || filters.kind !== 'project' || !filters.automaticRecall || signal?.aborted) return []
  const where = [],
    args = []
  whereFor(filters, where, args)
  const clause = where.join(' AND ')
  const meta = db.prepare('SELECT n.title,n.type FROM notes n WHERE ' + clause + ' AND n.path=?')
  if (ref.members) {
    const groups = []
    for (const t of ref.members) {
      const peers = await focusGroup(db, t, filters, limit, signal, whereFor, verify)
      if (!peers.length || peers.length + groups.length > limit) return []
      groups.push(...peers)
    }
    return groups
  }
  if (ref.options) {
    const get = db.prepare(
      'SELECT n.*, f.body AS body FROM notes n JOIN notes_fts f ON f.rowid=n.rowid WHERE ' +
        clause +
        ' AND n.path=?',
    )
    const records = []
    for (const topic of ref.options) {
      if (signal?.aborted) return []
      const item = get.get(...args, topic.path)
      if (!item?.title) continue
      const hit = await verify(item, item.title)
      if (hit && focusedMatch(hit, topic)) records.push({ hit, topic })
    }
    const selected = resolveSubject(ref, records, hitsBefore)
    if (!selected) return []
    Object.assign(ref, selected)
  }
  const row = meta.get(...args, ref.path)
  if (!row?.title || !row.type) return []
  const sql =
    'SELECT n.*, f.body AS body FROM notes n JOIN notes_fts f ON f.rowid=n.rowid WHERE ' +
    clause +
    ' AND n.type=? AND n.title=? ORDER BY n.path LIMIT ?'
  const group = db.prepare(sql).all(...args, row.type, row.title, limit + 1)
  if (group.length > limit) return []
  const hits = []
  for (const item of group) {
    if (signal?.aborted) return []
    const hit = await verify(item, row.title)
    if (hit && hit.title === row.title && hit.type === row.type) hits.push(hit)
  }
  return hits.some((h) => focusedMatch(h, ref)) ? hits : []
}
