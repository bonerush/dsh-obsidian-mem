// @ts-check
import { indexText } from './index-text.js'

// A progress cue identifies the kind of question, not the task. Acronyms
// are helpful only when some candidates contain one of the requested names.
const PROGRESS = /下一步|待办|进度|上次|接下来|\b(?:next steps?|progress|todo|continue)\b/giu
const IDENTIFIER = /(?<![\p{Script=Latin}\p{N}_])[A-Z][A-Z0-9_]{1,31}(?![\p{Script=Latin}\p{N}_])/gu
const tokens = (text) => new Set(indexText(text))

/** The same bounded set must be checked in both the excerpt and the source. */
export function identifiers(request) {
  return [...new Set((request.match(IDENTIFIER) ?? []).map((x) => x.toLowerCase()))].slice(0, 16)
}

// A short name may be the only useful pair in a whole Chinese question.
// Admit at most the first local source. A partial prefix of a longer name
// is weak evidence unless the same topic repeats in the visible excerpt.
const QUESTION =
  /^(?:什么|如何|怎么|谁是|这个|我们|那个|之前|项目|当前|这里|上次|下一|一步|待办|进度|要求|需要|可以|是否|哪个|有没|记录|问题|今天|用户)$/u
/** A visible short topic can justify one manual result in the current area. */
export function localTopic(hit, query) {
  if (hit?.signals.context !== 'here' || hit.signals.tokenHits !== 1) return false
  const raw = query.trim()
  if (!/\p{Script=Han}/u.test(raw)) return false
  const words = indexText(hit.snippet)
  const matches = [...tokens(raw)].filter((t) => t.length >= 2 && words.includes(t))
  if (matches.length !== 1 || QUESTION.test(matches[0])) return false
  const term = matches[0]
  if (words.indexOf(term) !== words.lastIndexOf(term)) return true
  return raw.startsWith(term) && /^[的有在是和由指位？?\s]/u.test(raw.slice(term.length))
}

const COMMON =
  /^(?:the|are|for|with|was|how|what|can|one|when|did|and|before|after|does|who|you|would|that|without|know|now|should|your|have|why|[a-z]{1,2}|的.|.的|当初|同时|到底|哪里|原因|时候|还是)$/iu
const content = (t) => !QUESTION.test(t) && !COMMON.test(t)
const NAME = /(?<![\p{Script=Latin}\p{N}_])[a-zA-Z][a-zA-Z0-9_]{1,31}(?![\p{Script=Latin}\p{N}_])/gu

// Ordinary questions often supply fewer than six words in common with the
// note. Seek independent support outside its title, two technical names,
// or an English title whose words the user has put in a different order.
function titleEvidence(hit, terms, names) {
  if (hit.signals.tokenHits < 2 || !hit.title || !hit.snippet) return false
  const title = new Set(indexText(hit.title).filter(content)),
    body = tokens(hit.snippet)
  const matched = terms.filter((t) => title.has(t))
  if (!matched.length) return false
  const detail = terms.filter((t) => !title.has(t) && body.has(t))
  const coverage = matched.length / title.size
  const named = names.filter((t) => title.has(t) || body.has(t)).length
  return (
    named >= 2 ||
    (named >= 1 && matched.length + detail.length >= 3) ||
    (coverage >= 0.5 && detail.length > 0 && (matched.length >= 2 || named >= 1)) ||
    (coverage >= 0.7 && matched.length >= 3 && matched.every((t) => /^[a-z]{3,}$/iu.test(t)))
  )
}

/** Keep competitors that match a requested identifier when one exists.
 * A query may compare several identifiers, so matching any one is enough.
 */
export function specificMatches(hits, request, automatic) {
  const topics = [...tokens(request)].filter(content)
  const names = [
    ...new Set(
      (request.match(NAME) ?? [])
        .filter((t) => /[A-Z0-9]/u.test(t.slice(1)))
        .map((t) => t.toLowerCase()),
    ),
  ]
  for (const hit of hits) if (titleEvidence(hit, topics, names)) hit.signals.titleEvidence = true
  const anchors = identifiers(request)
  const subject = request.replace(PROGRESS, ' ')
  const progress = subject !== request
  if (!anchors.length && !progress) return hits
  const terms = progress ? tokens(subject) : new Set()
  const visible = hits.map((h) => tokens((h.title ?? '') + ' ' + (h.snippet ?? '')))
  const present = (t) => visible.some((w) => w.has(t))
  const required = anchors.some(present)
  const missing = !automatic && anchors.some((t) => !present(t))
  const topical = terms.size >= 2 && [...terms].some(present)
  return hits.filter(
    (h, i) =>
      (!missing ||
        h.signals.tokenHits >= 3 ||
        (!required && h.signals.sourceIdentifier) ||
        h.signals.titleExact ||
        h.signals.phraseContains) &&
      (!required || h.signals.sourceIdentifier || anchors.some((a) => visible[i].has(a))) &&
      (!topical || h.signals.titleExact || [...terms].some((t) => visible[i].has(t))),
  )
}

/** Manual results use the evidence actually displayed. A reciprocal rank
 * prior keeps the lexical winner competitive when the quote is incomplete.
 * An exact title and a source tied at the same score retain their precedence.
 */
export function rankExcerpts(hits, query) {
  if (hits.length <= 1) return hits
  const terms = tokens(query)
  if (terms.size < 2) return hits
  return hits
    .map((hit, i) => {
      const words = tokens(hit.snippet ?? '')
      let matches = 0
      for (const t of terms) if (words.has(t)) matches++
      const score = 0.35 / (i + 1) + (0.65 * matches) / terms.size
      return { hit, score }
    })
    .sort(
      (a, b) =>
        Number(b.hit.signals.titleExact) - Number(a.hit.signals.titleExact) || b.score - a.score,
    )
    .map((x) => x.hit)
}
