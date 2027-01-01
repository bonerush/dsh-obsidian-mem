// @ts-check
import { blood, keysForCall } from './blood.js'
import { topicOnly } from './context-rank.js'
import { readHitMeta } from './recall-state.js'
import { focusedMatch } from './recall-focus.js'
import { indexText } from './index-text.js'
import { isAutomaticallyEligible, localDate, noteReviewFinding } from './note-health.js'

export const GATE_TOKEN_HITS = 6
export const SEMANTIC_GATE_SCORE = 0.92
export const SEMANTIC_GATE_RANK = 2
export const WEAK_DENSE_SCORE = 0.55
export const WEAK_DENSE_MARGIN = 0.02
export const WEAK_TOP_SCORE = 0.65
// A synthetic-data cutoff for the topic check, not an answer probability.
const SCOPED_TOPIC_CUTOFF = 0.7

const SIGNAL_RULES = [
  ['titleEvidence', 'b', 'title-evidence'],
  ['phraseContains', 'b', 'phrase-contains'],
  ['substringMatch', 'b', 'substring-match'],
  ['tokenHits', 'n', 'token-hits'],
  ['bm25', 'n', 'bm25'],
  ['relevance', 'n', 'relevance'],
  ['typeWeight', 'n', 'type-weight'],
  ['freshness', 'n', 'freshness'],
  ['history', 'b', 'history'],
  ['frontmatterBroken', 'b', 'frontmatter-broken'],
  ['repaired', 'b', 'cache-repaired'],
  ['verifiedSource', 'b', 'source-verified'],
  ['semanticScore', 'n', 'semantic-score'],
  ['rerankScore', 'n', 'rerank-score'],
  ['pprScore', 'n', 'ppr-score'],
  ['hybridRank', 'n', 'hybrid-rank'],
]
export function scoreSignalsOf(hit) {
  if (Array.isArray(hit?.scoreSignals)) return hit.scoreSignals
  const s = hit.signals ?? {},
    out = []
  if (s.context) out.push(`context:${s.context}`)
  if (typeof s.matchedBy === 'string') out.push(`matched-by:${s.matchedBy}`)
  if (s.titleExact === true) out.push('title-exact')
  else if (s.titleContains === true) out.push('title-contains')
  for (const [k, kind, label] of SIGNAL_RULES) {
    if (kind === 'b' && s[k] === true) out.push(label)
    else if (kind === 'n' && typeof s[k] === 'number') out.push(`${label}:${s[k]}`)
  }
  if (typeof hit.score === 'number') out.push(`score:${hit.score}`)
  return out.length > 0 ? out : ['score:0']
}

/** @param {object} hit @param {number} floor @returns {boolean} */
export function useful(hit, floor) {
  return blood('useful', evidenceSignals(hit, floor))
}

const signalNumber = (signals, prefix) => {
  const s = signals.find((e) => e.startsWith(prefix))
  return s === undefined ? Number.NaN : Number(s.slice(prefix.length))
}

function evidenceSignals(hit, floor) {
  const labels = scoreSignalsOf(hit)
  const rank = signalNumber(labels, 'hybrid-rank:')
  return {
    path: typeof hit.path === 'string' ? hit.path : '',
    active: isAutomaticallyEligible(hit.status),
    labels,
    semantic: signalNumber(labels, 'semantic-score:'),
    rank: Number.isInteger(rank) ? rank : null,
    tokens: signalNumber(labels, 'token-hits:'),
    floor: Number(floor),
  }
}

/** @param {object[]} hits @param {string} request @returns {object|null} */
export function weakLeadOf(hits, request) {
  const rows = hits.map((hit) => evidenceSignals(hit, null))
  const assessed = blood('assess_hits', rows)
  const options = rows.filter((_, i) => assessed[i].eligible)
  const chosen = blood(
    'weak_lead',
    options.map((row) => ({
      score: row.semantic,
      rerank: signalNumber(row.labels, 'rerank-score:'),
      tokens: row.tokens,
    })),
  )
  if (chosen === null) return null
  const winner = options[chosen]
  const hit = hits[rows.indexOf(winner)]
  // A smaller display set cannot certify a new scoped winner.
  if (readHitMeta(hit).semanticLead === false) return null
  if (
    winner.semantic < SCOPED_TOPIC_CUTOFF &&
    (winner.labels.includes('context:here') || winner.labels.includes('context:ancestor')) &&
    topicOnly(hit, request)
  )
    return null
  return hit
}

// The normal lexical phrase test only checks whether a note contains the
// *whole question*. Also recognize a specific, complete title in the question.
export function mentionsTitle(hit, prompt) {
  const title = typeof hit.title === 'string' && hit.title.trim().toLowerCase()
  if (!title || title.length < 4 || !scoreSignalsOf(hit).includes('source-verified')) return false
  if (new Set(indexText(title)).size < 2) return false
  const i = prompt.indexOf(title)
  if (i < 0) return false
  const word = /[\p{Script=Latin}\p{N}_]/u
  const end = i + title.length
  return (
    !(word.test(title[0]) && word.test(prompt[i - 1] ?? '')) &&
    !(word.test(title.at(-1)) && word.test(prompt[end] ?? ''))
  )
}

// An implicit follow-up must find the former source without adding its title
// to the query. A shared detail must also distinguish it from rival excerpts.
function supportedDetail(hit, hits, prompt) {
  const words = new Set(indexText(hit.snippet))
  const cues = [...new Set(indexText(prompt.slice(0, 800)))].filter(
    (t) =>
      !/^(?:the|are|has|how|was|were|what|many|get|gets|before|after|one|day|time|first|last|need|will|would|should|got|when|who|and|can|our|you|for|that|with|does|where|why|which|your|from|this|have|多少|什么|怎么|谁的|那个|之前|需要|什么时候|我们|可以|是否|一个|如何|时间)$/iu.test(
        t,
      ) && /^(?:[a-z]{3,}|[\p{Script=Han}]{2})$/iu.test(t),
  )
  const terms = cues.filter((t) => words.has(t))
  // A named day or person is meaningful only if it occurs in this source.
  const named = prompt.slice(1).match(/\b[A-Z][a-z]+\b/gu) ?? []
  const shortQuestion =
    (/^[\p{Script=Han}？?，,]{3,11}$/u.test(prompt) ||
      (/^[a-z ]+[?]$/iu.test(prompt) && prompt.split(' ').length <= 6)) &&
    /^(?:and )?(?:who|when|where|which|what|how many)\b|(?:哪|谁|几|多久|多少|什么)/iu.test(
      prompt,
    ) &&
    !/[A-Z]{2,}/u.test(prompt.slice(1)) &&
    (!named.length || cues.length === terms.length) &&
    named.every((name) => terms.includes(name.toLowerCase()))
  const pointed =
    shortQuestion || /\b(?:our|we|my|us|that|those)\b|到时候|咱们|我们|当时|之前/iu.test(prompt)
  if (pointed ? terms.length === 0 : terms.length < 2 || terms.length < cues.length * 0.4)
    return false
  return !hits.some((h) => {
    if (h.path === hit.path) return false
    return indexText((h.title ?? '') + ' ' + h.snippet).some((t) => terms.includes(t))
  })
}

// Group only byte-identical bodies with matching titles and types inside the
// current project. Excerpts can have identical prefixes and opposite conclusions.
export function selectEvidence(hits, floor, cues, source, target) {
  const { plain: prompt, anchor, prior, excluded, detail } = cues
  const assessments = blood(
    'assess_hits',
    hits.map((hit) => evidenceSignals(hit, floor)),
  )
  const eligible = hits.filter((_, i) => assessments[i].eligible)
  const ids = keysForCall()
  const rows = []
  const today = localDate()
  const text = prompt.toLowerCase()
  if (source && eligible.some((h) => h.path !== source && mentionsTitle(h, text))) source = null
  for (const [index, hit] of hits.entries()) {
    if (!assessments[index].eligible) continue
    if (
      target?.valid === false &&
      (hit.path === source || target.options?.some((t) => t.path === hit.path))
    )
      continue
    // Mixed query scores may be entirely due to history. Re-establish identity
    // on a verified hit, or require a title independently supplied this turn.
    const selectedTarget = target?.members?.find((t) => t.path === hit.path) ?? target
    const revisit =
      (target?.members ? target.valid && selectedTarget !== target : hit.path === source) &&
      (target
        ? focusedMatch(hit, selectedTarget) && scoreSignalsOf(hit).includes('source-verified')
        : mentionsTitle(hit, anchor.toLowerCase())) &&
      (detail || (!prior && supportedDetail(hit, eligible, prompt)))
    const info = hit.evidence ?? hit.signals?.evidence
    const due = noteReviewFinding({ review_after: info?.reviewAfter, status: hit.status }, today)
    const warning =
      due && /^\d{4}-\d{2}-\d{2}$/u.test(due.reviewAfter)
        ? '[待复查 ' + due.reviewAfter + '，请核实] '
        : ''
    const subject =
      info?.digest && hit.title
        ? ids.id(JSON.stringify([hit.projectId ?? '', hit.type ?? '', hit.title]))
        : ids.id(index)
    rows.push({
      subject,
      digest: ids.id(info?.digest),
      warning,
      index,
      named: mentionsTitle(hit, text),
      revisit: !!revisit,
      useful: !prior && !excluded && assessments[index].useful,
    })
  }
  return blood(
    'evidence',
    rows.map(({ index, ...fields }) => fields),
  ).map((choice) => ({
    hit: hits[rows[choice.index].index],
    warning: choice.warning,
    navigationOnly: choice.navigation,
    admitted: choice.admitted,
    revisit: choice.revisit,
    deferred: choice.deferred,
  }))
}
