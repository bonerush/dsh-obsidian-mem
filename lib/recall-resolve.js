// @ts-check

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

function denseWinner(hits) {
  const candidates = hits
    .filter((h) => Number.isFinite(h.signals?.semanticScore))
    .sort((a, b) => b.signals.semanticScore - a.signals.semanticScore)
  const [top, runner] = candidates
  if (!top?.signals.verifiedSource) return null
  const score = top.signals.semanticScore
  const margin = score - runner?.signals.semanticScore
  if (score < (runner ? 0.5 : 0.58) || margin < 0.055) return null
  for (const { signals } of candidates.slice(1)) {
    if (Number.isFinite(signals.rerankScore) && !(top.signals.rerankScore >= signals.rerankScore))
      return null
  }
  // With no rival we cannot establish separation for a paraphrase alone.
  return { ...top, distinct: score >= 0.53 && margin >= (score >= 0.6 ? 0.09 : 0.12) }
}

export function resolveSubject(ref, records, hits) {
  const label = ref.label
    .toLowerCase()
    .split(/\s+and (?:tell|give|show|explain|check|find|let|remind)\b/u)[0]
    .replace(/^(?:the |our |那个|那条)/u, '')
    .replace(/(?:那条|那件|那个|那份|那边.*| (?:job|plan|topic))$/u, '')
  if (label.length < 2) return null
  const dense = denseWinner(hits)
  const keys = terms(label)
  const detail = terms(ref.question)
  const ranked = records
    .map(({ hit, topic }) => {
      const title = hit.title.toLowerCase()
      const exact = /[\p{Script=Han}]/u.test(label)
        ? title.includes(label)
        : (' ' + title + ' ').includes(' ' + label + ' ')
      const head = new Set(terms(title)),
        body = new Set(terms(hit.snippet ?? ''))
      const overlap = keys.filter((k) => head.has(k) || body.has(k))
      const specific = detail.filter((k) => !keys.includes(k) && (body.has(k) || head.has(k)))
      const semantic = dense?.path === hit.path && dense?.hash === hit.hash
      const compressed =
        /^[\p{Script=Han}]{2,3}$/u.test(label) &&
        new Set(label).size >= 2 &&
        [...label].every((c) => title.includes(c))
      const weight = exact
        ? 4
        : overlap.length ||
            compressed ||
            (specific.length >= 2 &&
              (specific.some((k) => head.has(k)) || specific.some((k) => k.length >= 4)))
          ? 2
          : semantic
            ? 1
            : 0
      return { topic, weight, semantic, specific, overlap, title }
    })
    .sort((a, b) => b.weight - a.weight)
  const [best, runner] = ranked
  if (!best?.weight || best.weight === runner?.weight) return null
  if (
    best.weight === 1 &&
    !best.specific.length &&
    !Number.isFinite(dense?.signals.rerankScore) &&
    !(dense?.distinct && keys.length >= 2)
  )
    return null
  if (
    best.weight === 2 &&
    !ref.quoting &&
    /[\p{Script=Han}]{4,}/u.test(label) &&
    !best.title.includes(label.slice(0, 2)) &&
    best.title.endsWith(label.slice(-3))
  )
    return null
  if (best.weight < 4 && dense && !best.semantic) return null
  if (
    best.weight < 4 &&
    (ref.quoting || best.weight === 1) &&
    (ref.label.slice(1).match(/\b[A-Z][\w-]*/gu) ?? []).some(
      (w) => !best.title.includes(w.toLowerCase()),
    )
  )
    return null
  if (
    best.weight === 2 &&
    keys.length > 4 &&
    !ref.quoting &&
    !best.specific.length &&
    best.overlap.length === 1 &&
    !best.semantic
  )
    return null
  if (
    best.weight === 2 &&
    !best.semantic &&
    /^[a-z0-9 ,.!?-]+$/iu.test(label) &&
    keys.some((k) => !best.overlap.includes(k)) &&
    !(ref.quoting && best.overlap.length >= 2) &&
    !(best.specific.length && best.overlap.length) &&
    best.specific.length < 2
  )
    return null
  return best.topic
}
