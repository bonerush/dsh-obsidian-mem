// @ts-check

import { createHash } from 'node:crypto'
import { consistentExcerpt, queryFor } from './recall-cues.js'
import { prepareFocus } from './recall-focus.js'
import { RECAP, BOTH } from './recall-intent.js'
import { indexText } from './index-text.js'
import { queryKeyFor } from './recall-state.js'
import { unsafeSource } from './user-source.js'

const digest = (value) => createHash('sha256').update(value).digest('hex')

// Hold an exact body in this project, including identical copies and renames.
// A frontmatter-only edit must not automatically clear an objection.
export function evidenceStamp(hit) {
  const body = (hit.evidence ?? hit.signals?.evidence)?.digest
  return body ? digest(JSON.stringify([hit.projectId, body])) : undefined
}

export function titleKey(title) {
  const name = title?.trim().toLowerCase()
  if (!name || name.length > 240) return undefined
  return name.length + ':' + digest(name)
}

// Match one last-turn delivery by its existing query fingerprint. Neither a hint,
// an ambiguous pair nor a stale transcript is enough to authorize a fresh excerpt.
export function priorSource(tracker, prior) {
  const q = queryFor(prior)
  if (!q) return null
  const key = queryKeyFor(indexText(q))
  const paths = new Set()
  for (const [id, e] of tracker.entries) {
    if (e.lastTurn !== tracker.turn - 1 || e.lastQueryKey !== key) continue
    if (e.hint || !e.hash) return null
    paths.add(id.split('\0')[0])
  }
  return paths.size === 1 ? [...paths][0] : null
}

// For a named objection the previous subject might be an innocent bystander.
function objection(tracker, topics, text) {
  const prefix = /^(?:correction:|更正一下|更正[：:])[，,：: “「"]*/iu
  const label = text.replace(prefix, '').toLowerCase()
  const records = topics
    .filter((t) => t.path && tracker.turn - t.turn <= 8)
    .map((t) => tracker.entries.get(t.path + '\0*'))
  if (
    label === text.toLowerCase() ||
    /^(?:这条|刚才|那条|它|之前说的|that\b|it\b|this\b)/iu.test(label)
  )
    return topics[0]?.turn === tracker.turn - 1 && records[0]?.stamp
  const matches = records.filter((e) => {
    if (!e?.titleKey || !e.stamp) return false
    const n = Number(e.titleKey.split(':')[0])
    return (
      titleKey(label.slice(0, n)) === e.titleKey &&
      /^(?:$|[”」".,，！!。:：的有不已错]| (?:is|was|are|were|has|have|should|的|有误|不对|错了))/u.test(
        label.slice(n),
      )
    )
  })
  return matches.length === 1 && matches[0].stamp
}

export function challengeLast(tracker, cues, context) {
  const topics = prepareFocus(tracker, cues, context)?.topics ?? []
  if (/^[^，,。.!！?？]*[?？]/u.test(cues.plain)) return
  const stamp = objection(tracker, topics, cues.plain)
  let stamps = stamp ? [stamp] : []
  if (BOTH.test(cues.plain)) {
    if (typeof context !== 'string' || !RECAP.test(context)) return
    const key = queryKeyFor(indexText(context))
    stamps = [
      ...new Set(
        [...tracker.entries.values()]
          .filter(
            (e) => e.stamp && !e.hint && e.lastTurn === tracker.turn - 1 && e.lastQueryKey === key,
          )
          .map((e) => e.stamp),
      ),
    ]
    if (stamps.length !== 2) return
  }
  if (stamps.length)
    tracker.held = [...(tracker.held ?? []).filter((s) => !stamps.includes(s)), ...stamps].slice(-8)
}

export function reviewedHits(tracker, hits, focus) {
  if (!Array.isArray(hits)) return hits
  const subject = (h) => JSON.stringify([h.projectId ?? '', h.type ?? '', h.title])
  const blocked = new Set()
  for (const hit of hits) {
    // A forged subject can also free an intact rival from conflict handling.
    if (!consistentExcerpt(hit)) return []
    const stamp = evidenceStamp(hit)
    if (
      tracker.held?.includes(stamp) ||
      (focus?.revision && stamp && tracker.entries.get(hit.path + '\0*')?.stamp === stamp) ||
      unsafeSource([hit.title, hit.path, hit.snippet].join('\n'))
    )
      blocked.add(subject(hit))
  }
  return hits.filter((h) => !blocked.has(subject(h)))
}
