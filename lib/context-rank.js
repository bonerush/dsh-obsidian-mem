// @ts-check
import { blood, keysForCall } from './blood.js'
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

/** Overlapping bigrams from one topic cannot corroborate missing details. */
export function topicOnly(hit, request) {
  const visible = (hit.title ?? '') + ' ' + (hit.snippet ?? '')
  const words = tokens(visible)
  const matched = new Set()
  const missing = new Set()
  let last = -1
  // Keep original positions so stop words still separate independent matches.
  for (const [i, term] of indexText(request).entries()) {
    if (!content(term)) continue
    if (!words.has(term)) missing.add(term)
    else {
      if (last >= 0 && i !== last + 1) return false
      matched.add(term)
      last = i
    }
  }
  if (!matched.size || missing.size < 2) return false
  return matched.size > 1 || (!!visible.match(PROGRESS) && !request.match(PROGRESS))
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
  const anchors = identifiers(request)
  const subject = request.replace(PROGRESS, ' ')
  const progress = subject !== request
  const ids = keysForCall()
  const terms = (s) => [...tokens(s)].map(ids.id)
  const filter = !!anchors.length || progress
  const matches = blood('match', {
    topics: topics.map(ids.id),
    names: names.map(ids.id),
    latin: topics.filter((t) => /^[a-z]{3,}$/iu.test(t)).map(ids.id),
    anchors: anchors.map(ids.id),
    terms: progress ? terms(subject) : [],
    automatic: !!automatic,
    hits: hits.map(({ title, snippet, signals: s }) => {
      const evidence = !!title && !!snippet && !(s.tokenHits < 2)
      const heading = evidence ? [...tokens(title)].filter(content).map(ids.id) : []
      return {
        hits: s.tokenHits >= 3 ? 3 : s.tokenHits < 2 ? 1 : 2,
        title: heading,
        body: evidence ? terms(snippet) : [],
        evidence,
        visible: filter ? terms((title ?? '') + ' ' + (snippet ?? '')) : [],
        exact: !!s.titleExact,
        phrase: !!s.phraseContains,
        source: !!s.sourceIdentifier,
      }
    }),
  })
  hits.forEach((hit, i) => {
    if (matches[i].title) hit.signals.titleEvidence = true
  })
  return filter ? hits.filter((_, i) => matches[i].keep) : hits
}

/** Manual results use the evidence actually displayed. A reciprocal rank
 * prior keeps the lexical winner competitive when the quote is incomplete.
 * An exact title and a source tied at the same score retain their precedence.
 */
export function rankExcerpts(hits, query) {
  if (hits.length <= 1) return hits
  const terms = tokens(query)
  if (terms.size < 2) return hits
  const ids = keysForCall()
  const order = blood('quote_order', {
    terms: [...terms].map(ids.id),
    hits: hits.map((hit) => ({
      exact: hit.signals.titleExact ?? null,
      terms: [...tokens(hit.snippet ?? '')].map(ids.id),
    })),
  })
  return order.map((i) => hits[i])
}
