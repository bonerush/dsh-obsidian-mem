// @ts-check
import { blood, keysForCall } from './blood.js'

// Ground explicit returns only in recent, verified sources. Scores from
// general search never make an unseen path eligible here.
const generic =
  /^(?:the|was|how|what|for|now|making|doing|give|repeat|send|verbatim|entire|paste|wording|once|more|updated|exactly|written|reproduce|display|version|shifts?|jobs?|duties|duty|work|our|previous|earlier|above|show|give|that|which|about|check|again|please|this|whole|entry|updated|exact|quote|would|read|full|last|complete|revision|revised|original|instructions|source|notes?|task|topic|text|title|first|return|back|plan|other|current|原文|内容|那份|那条|那件|这份|这个|新版|笔记|之前|刚才|最新|修订|记录|话题|任务|版本|再看|问题|上次|更新|重新|具体|要求|多少|什么|怎么|哪里|那边|先前|回到|说回|文档)$/iu

function terms(text) {
  const out = new Set()
  for (const [run] of text.toLowerCase().matchAll(/[a-z0-9_-]{3,}|[\p{Script=Han}]+/gu)) {
    if (/^\p{Script=Han}/u.test(run)) {
      const a = [...run]
      for (let i = 1; i < a.length; i++) out.add(a[i - 1] + a[i])
    } else if (!generic.test(run)) {
      out.add(
        run
          .replace(/([a-z])\1ing$/u, '$1')
          .replace(/([a-z]{4,})(?:ing|ed)$/u, '$1')
          .replace(/(ss|sh|ch|x)es$/u, '$1')
          .replace(/(?<!s)s$/u, ''),
      )
    }
  }
  return [...out].filter((t) => !generic.test(t))
}

/** Resolve an explicit return to an earlier topic without expanding the candidate set. */
export function resolveSubject(ref, records, hits) {
  const label = ref.label
    .toLowerCase()
    .split(/\s+and (?:tell|give|show|explain|check|find|let|remind)\b/u)[0]
    .replace(/^(?:the |our |那个|那条)/u, '')
    .replace(/(?:那条|那件|那个|那份|那边.*| (?:job|plan|topic))$/u, '')
  if (label.length < 2) return null
  const ids = keysForCall()
  const { id } = ids
  const detail = terms(ref.question)
  const han = /\p{Script=Han}/u.test(label)
  const short = /^[\p{Script=Han}]{2,3}$/u.test(label) && new Set(label).size >= 2
  const long = /[\p{Script=Han}]{4,}/u.test(label)
  const names = ref.label.slice(1).match(/\b[A-Z][\w-]*/gu) ?? []
  const choice = blood('subject', {
    keys: terms(label).map(id),
    detail: detail.map(id),
    long: detail.filter((word) => word.length >= 4).map(id),
    quoting: !!ref.quoting,
    latin: /^[a-z0-9 ,.!?-]+$/iu.test(label),
    candidates: hits
      .filter((h) => Number.isFinite(h.signals?.semanticScore))
      .map((h) => ({
        path: id(h.path),
        hash: id(h.hash),
        score: h.signals.semanticScore,
        verified: !!h.signals.verifiedSource,
        rerank: Number.isFinite(h.signals.rerankScore) ? h.signals.rerankScore : null,
      })),
    records: records.map(({ hit }) => {
      const title = hit.title.toLowerCase()
      return {
        path: id(hit.path),
        hash: id(hit.hash),
        title: terms(title).map(id),
        body: terms(hit.snippet ?? '').map(id),
        exact: han ? title.includes(label) : (' ' + title + ' ').includes(' ' + label + ' '),
        compressed: short && [...label].every((c) => title.includes(c)),
        suffix: long && !title.includes(label.slice(0, 2)) && title.endsWith(label.slice(-3)),
        missing: names.some((w) => !title.includes(w.toLowerCase())),
      }
    }),
  })
  return choice === null ? null : records[choice].topic
}
