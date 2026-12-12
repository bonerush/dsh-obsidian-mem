// @ts-check

import { indexText } from './index-text.js'
import { isAutomaticallyEligible, localDate, noteReviewFinding } from './note-health.js'

export const GATE_TOKEN_HITS = 6
export const SEMANTIC_GATE_SCORE = 0.92
export const SEMANTIC_GATE_RANK = 2
export const WEAK_DENSE_SCORE = 0.55
export const WEAK_DENSE_MARGIN = 0.02
export const WEAK_TOP_SCORE = 0.65

const SIGNAL_RULES = [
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
    signals.some((signal) => ['title-exact', 'title-contains', 'phrase-contains'].includes(signal))
  )
    return true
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
  if (
    typeof hit?.path !== 'string' ||
    !hit.path.startsWith('Projects/') ||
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
function mentionsTitle(hit, prompt) {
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

// Group only byte-identical bodies with matching titles and types inside the
// current project. Excerpts can have identical prefixes and opposite conclusions.
export function selectEvidence(hits, floor, prompt) {
  const groups = new Map(),
    selected = []
  const today = localDate(),
    text = prompt.toLowerCase()
  for (const hit of hits) {
    if (!eligibleNote(hit)) continue
    const admitted = useful(hit, floor) || mentionsTitle(hit, text)
    const info = hit.evidence ?? hit.signals?.evidence
    const due = noteReviewFinding({ review_after: info?.reviewAfter, status: hit.status }, today)
    const warning =
      due && /^\d{4}-\d{2}-\d{2}$/u.test(due.reviewAfter)
        ? '[待复查 ' + due.reviewAfter + '，请核实] '
        : ''
    const item = { hit, warning, navigationOnly: false, admitted }
    if (info?.digest && hit.title) {
      const key = JSON.stringify([hit.path.split('/')[1], hit.type, hit.title])
      let group = groups.get(key)
      if (!group) groups.set(key, (group = new Map()))
      const prior = group.get(info.digest)
      if (prior) {
        if (!prior.warning) prior.warning = warning
        if (!prior.admitted && admitted) Object.assign(prior, { hit, admitted })
        continue
      }
      group.set(info.digest, item)
    }
    selected.push(item)
  }
  for (const group of groups.values()) {
    if (group.size < 2 || ![...group.values()].some((e) => e.admitted)) continue
    for (const entry of group.values()) {
      entry.warning = '[同名异文，请对照原文] ' + entry.warning
      entry.navigationOnly = true
      entry.admitted = true
    }
  }
  return selected.filter((e) => e.admitted)
}
