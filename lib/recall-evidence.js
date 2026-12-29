// @ts-check

import { focusedMatch } from './recall-focus.js'
import { indexText } from './index-text.js'
import { isAutomaticallyEligible, localDate, noteReviewFinding } from './note-health.js'

export const GATE_TOKEN_HITS = 6
export const SEMANTIC_GATE_SCORE = 0.92
export const SEMANTIC_GATE_RANK = 2
export const WEAK_DENSE_SCORE = 0.55
export const WEAK_DENSE_MARGIN = 0.02
export const WEAK_TOP_SCORE = 0.65

const DIRECT_MATCH = new Set(['title-exact', 'title-contains', 'phrase-contains'])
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
  if (!eligibleNote(hit)) return false
  const signals = scoreSignalsOf(hit)
  if (
    signals.includes('title-evidence') &&
    signals.includes('source-verified') &&
    signals.some((s) => s.startsWith('context:'))
  )
    return true
  if (signals.some((signal) => DIRECT_MATCH.has(signal))) return true
  const semantic = signalNumber(signals, 'semantic-score:')
  const hybridRank = signalNumber(signals, 'hybrid-rank:')
  if (
    Number.isFinite(semantic) &&
    semantic >= SEMANTIC_GATE_SCORE &&
    Number.isInteger(hybridRank) &&
    hybridRank <= SEMANTIC_GATE_RANK
  )
    return true
  const count = signalNumber(signals, 'token-hits:')
  return Number.isFinite(count) && count >= Math.max(GATE_TOKEN_HITS, floor)
}

const signalNumber = (signals, prefix) => {
  const s = signals.find((e) => e.startsWith(prefix))
  return s === undefined ? Number.NaN : Number(s.slice(prefix.length))
}

function eligibleNote(hit) {
  const contextual =
    typeof hit?.path === 'string' &&
    /^(?:Library\/Notes|Methods)\//u.test(hit.path) &&
    scoreSignalsOf(hit).some((s) => /^context:(?:here|ancestor|shared|reference)$/u.test(s))
  if (
    typeof hit?.path !== 'string' ||
    (!hit.path.startsWith('Projects/') && !contextual) ||
    !hit.path.endsWith('.md') ||
    /^Projects\/[^/]+\/(?:Daily|Inbox)\//u.test(hit.path) ||
    hit.path.endsWith('/index.md') ||
    hit.path.endsWith('/_meta/hot.md')
  )
    return false
  return isAutomaticallyEligible(hit.status) && !scoreSignalsOf(hit).includes('frontmatter-broken')
}

/** @param {object[]} hits @returns {object|null} */
export function weakLeadOf(hits) {
  const scored = []
  let bestRerank = -Infinity
  for (const hit of hits) {
    if (!eligibleNote(hit)) continue
    const signals = scoreSignalsOf(hit)
    const score = signalNumber(signals, 'semantic-score:')
    const rerank = signalNumber(signals, 'rerank-score:')
    if (Number.isFinite(rerank)) bestRerank = Math.max(bestRerank, rerank)
    if (Number.isFinite(score))
      scored.push({ hit, score, rerank, tokens: signalNumber(signals, 'token-hits:') })
  }
  if (scored.length === 0) return null
  scored.sort((a, b) => b.score - a.score)
  if (scored[0].score < WEAK_DENSE_SCORE) return null
  const margin = scored[1] === undefined ? Infinity : scored[0].score - scored[1].score
  const first = scored[0]
  // Rank agreement only. Rerank scores need not share the cosine scale.
  if (Number.isFinite(bestRerank) && !(first.rerank >= bestRerank)) return null
  return margin < WEAK_DENSE_MARGIN && (first.score < WEAK_TOP_SCORE || first.tokens === 0)
    ? null
    : first.hit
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
    if (h.path === hit.path || !eligibleNote(h)) return false
    return indexText((h.title ?? '') + ' ' + h.snippet).some((t) => terms.includes(t))
  })
}

// Group only byte-identical bodies with matching titles and types inside the
// current project. Excerpts can have identical prefixes and opposite conclusions.
export function selectEvidence(hits, floor, cues, source, target) {
  const { plain: prompt, anchor, prior, excluded, detail } = cues
  const groups = new Map(),
    selected = []
  const today = localDate()
  const text = prompt.toLowerCase()
  if (source && hits.some((h) => eligibleNote(h) && h.path !== source && mentionsTitle(h, text)))
    source = null
  for (const hit of hits) {
    if (!eligibleNote(hit)) continue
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
      (detail || (!prior && supportedDetail(hit, hits, prompt)))
    const admitted =
      revisit || (!prior && !excluded && useful(hit, floor)) || mentionsTitle(hit, text)
    const info = hit.evidence ?? hit.signals?.evidence
    const due = noteReviewFinding({ review_after: info?.reviewAfter, status: hit.status }, today)
    const warning =
      due && /^\d{4}-\d{2}-\d{2}$/u.test(due.reviewAfter)
        ? '[待复查 ' + due.reviewAfter + '，请核实] '
        : ''
    const item = { hit, warning, navigationOnly: false, admitted, revisit, deferred: false }
    if (info?.digest && hit.title) {
      const key = JSON.stringify([hit.projectId ?? '', hit.type ?? '', hit.title])
      let group = groups.get(key)
      if (!group) groups.set(key, (group = new Map()))
      const copy = group.get(info.digest)
      if (copy) {
        if (!copy.warning) copy.warning = warning
        if (!copy.admitted && admitted) Object.assign(copy, { hit, admitted, revisit })
        continue
      }
      group.set(info.digest, item)
    }
    selected.push(item)
  }
  for (const group of groups.values()) {
    if (group.size < 2 || ![...group.values()].some((e) => e.admitted)) continue
    for (const [i, entry] of [...group.values()].entries()) {
      entry.deferred = i > 0
      entry.revisit = false
      entry.warning = '[同名异文，请对照原文] ' + entry.warning
      entry.navigationOnly = true
      entry.admitted = true
    }
  }
  // Give each subject one slot before filling spare slots with variants.
  return selected.filter((e) => e.admitted).sort((a, b) => Number(a.deferred) - Number(b.deferred))
}
