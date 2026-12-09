// @ts-check
import { AUTOMATIC_EXCLUDED_STATUSES } from './note-health.js'

export const PPR_ALPHA = 0.5
export const PPR_MAX_ITER = 12
export const PPR_EPSILON = 1e-5
export const PPR_MIN_PROPAGATED = 1e-4
export const PPR_LIMIT = 20
export const MAX_PPR_TAG_DEGREE = 12
const [W_FWD, W_REV, W_TAG] = [1.0, 0.7, 0.25]
const [MIN_DENSE_SEED, DENSE_FLOOR, W_PASSAGE_WITH_LEX] = [0.25, 0.15, 0.15]
const TAXONOMY_TAG_RE = /^(?:dsh-mem|project)\//u

function buildAdjacency(snapshot, byId) {
  const n = byId.size
  /** @type {Array<Map<number, number>>} */
  const adj = Array.from({ length: n }, () => new Map())
  const addEdge = (u, v, w) => {
    if (u === v || w <= 0) return
    adj[u].set(v, (adj[u].get(v) ?? 0) + w)
  }
  for (const link of snapshot?.links ?? []) {
    const u = byId.get(link.srcId)
    const v = byId.get(link.targetId)
    if (u === undefined || v === undefined || u === v) continue
    addEdge(u, v, W_FWD)
    addEdge(v, u, W_REV)
  }
  const byTag = new Map()
  for (const row of snapshot?.tags ?? []) {
    if (typeof row?.tag !== 'string' || TAXONOMY_TAG_RE.test(row.tag)) continue
    const idx = byId.get(row.noteId)
    if (idx === undefined) continue
    const set = byTag.get(row.tag) ?? byTag.set(row.tag, new Set()).get(row.tag)
    set.add(idx)
  }
  for (const members of byTag.values()) {
    if (members.size < 2 || members.size > MAX_PPR_TAG_DEGREE) continue
    const list = [...members]
    const wTag = W_TAG / Math.sqrt(list.length - 1)
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        addEdge(list[i], list[j], wTag)
        addEdge(list[j], list[i], wTag)
      }
    }
  }
  return adj
}

function buildResetVector(n, byPath, lexicalTop, denseTop) {
  const raw = new Float64Array(n)
  let lexCount = 0
  for (const [rank, hit] of (lexicalTop ?? []).slice(0, 10).entries()) {
    const u = byPath.get(hit?.path)
    if (u === undefined) continue
    const s = hit?.signals ?? {}
    const strong = s.titleExact || s.titleContains || s.phraseContains || Number(s.tokenHits) >= 3
    if (!strong) continue
    const anchor = s.titleExact || s.titleContains || s.phraseContains ? 2.0 : 1.0
    raw[u] += anchor / (rank + 1)
    lexCount += 1
  }
  const wPassage = lexCount > 0 ? W_PASSAGE_WITH_LEX : 1.0
  const denseLim = lexCount > 0 ? 5 : 1
  for (const [rank, c] of (denseTop ?? []).slice(0, denseLim).entries()) {
    if (!(c?.score >= MIN_DENSE_SEED)) continue
    const u = byPath.get(c.path)
    if (u !== undefined) raw[u] += (wPassage * Math.max(0, c.score - DENSE_FLOOR)) / (rank + 1)
  }
  let sum = 0
  for (let i = 0; i < n; i += 1) sum += raw[i]
  if (!(sum > 0)) return null
  const p0 = new Float64Array(n)
  for (let i = 0; i < n; i += 1) p0[i] = raw[i] / sum
  return p0
}

/** @param {{snapshot: {nodes?: Array<{nodeId: string, path: string, status?: string|null}>, links?: Array<{srcId: string, targetId: string}>, tags?: Array<{noteId: string, tag: string}>}, lexicalTop?: object[], denseTop?: Array<{path: string, score: number}>, includeHistory?: boolean, limit?: number}} input @returns {Array<{path: string, score: number, via: string|null}>} */
export function personalizedPageRank(input) {
  const {
    snapshot,
    lexicalTop = [],
    denseTop = [],
    includeHistory = false,
    limit = PPR_LIMIT,
  } = input
  const excluded = includeHistory ? null : new Set(AUTOMATIC_EXCLUDED_STATUSES)
  const nodes = (snapshot?.nodes ?? []).filter(
    (n) => !excluded || !n.status || !excluded.has(n.status),
  )
  const n = nodes.length
  if (n === 0) return []
  const [byPath, byId] = [new Map(), new Map()]
  nodes.forEach((node, idx) => {
    byPath.set(node.path, idx)
    byId.set(node.nodeId, idx)
  })
  const adj = buildAdjacency(snapshot, byId)
  const p0 = buildResetVector(n, byPath, lexicalTop, denseTop)
  if (!p0) return []
  const outSum = new Float64Array(n)
  /** @type {Array<Array<[number, number]>>} */
  const edges = new Array(n)
  for (let u = 0; u < n; u += 1) {
    let total = 0
    for (const w of adj[u].values()) total += w
    outSum[u] = total
    edges[u] = total > 0 ? [...adj[u].entries()].map(([v, w]) => [v, w / total]) : []
  }
  let [p, lastScale] = [new Float64Array(p0), 1 - PPR_ALPHA]
  for (let iter = 0; iter < PPR_MAX_ITER; iter += 1) {
    const next = new Float64Array(n)
    let [dangle, diff] = [0, 0]
    for (let u = 0; u < n; u += 1) {
      if (p[u] === 0) continue
      const out = edges[u]
      if (out.length === 0) dangle += p[u]
      else for (const [v, prob] of out) next[v] += p[u] * prob
    }
    lastScale = 1 - PPR_ALPHA + PPR_ALPHA * dangle
    for (let u = 0; u < n; u += 1) {
      const val = PPR_ALPHA * next[u] + lastScale * p0[u]
      diff += Math.abs(val - p[u])
      next[u] = val
    }
    p = next
    if (diff < PPR_EPSILON) break
  }
  const scored = []
  for (let u = 0; u < n; u += 1) {
    const score = adj[u].size > 0 ? p[u] - lastScale * p0[u] : 0
    if (score < PPR_MIN_PROPAGATED) continue
    let [bestVia, bestFlow] = [null, 0]
    for (const v of adj[u].keys()) {
      const wVu = adj[v].get(u) ?? 0
      const flow = wVu > 0 && outSum[v] > 0 ? p[v] * (wVu / outSum[v]) : 0
      if (
        flow > bestFlow ||
        (flow > 0 && flow === bestFlow && bestVia !== null && nodes[v].path < bestVia)
      ) {
        bestFlow = flow
        bestVia = nodes[v].path
      }
    }
    scored.push({ path: nodes[u].path, score, via: bestVia })
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return scored.slice(0, limit)
}
