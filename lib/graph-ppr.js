// @ts-check
import { blood } from './blood.js'
import { AUTOMATIC_EXCLUDED_STATUSES } from './note-health.js'

export const PPR_ALPHA = 0.5
export const PPR_MAX_ITER = 12
export const PPR_EPSILON = 1e-5
export const PPR_MIN_PROPAGATED = 1e-4
export const PPR_LIMIT = 20
export const MAX_PPR_TAG_DEGREE = 12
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
  // Keep path and taxonomy interning on the host. Only eligible nodes
  // and local integer edges reach the propagation algorithm.
  const edges = []
  for (const link of snapshot?.links ?? []) {
    const u = byId.get(link.srcId)
    const v = byId.get(link.targetId)
    if (u !== undefined && v !== undefined && u !== v) edges.push([u, v])
  }
  const groups = new Map()
  for (const row of snapshot?.tags ?? []) {
    if (typeof row?.tag !== 'string' || /^(?:dsh-mem|project)\//u.test(row.tag)) continue
    const i = byId.get(row.noteId)
    if (i === undefined) continue
    if (!groups.has(row.tag)) groups.set(row.tag, new Set())
    groups.get(row.tag).add(i)
  }
  const paths = nodes.map((node) => node.path)
  const scores = blood('graph', {
    paths,
    edges,
    groups: [...groups.values()].map((group) => [...group]),
    lexical: (lexicalTop ?? []).slice(0, 10).map((hit) => {
      const s = hit?.signals ?? {}
      return {
        key: byPath.get(hit?.path) ?? n,
        exact: !!s.titleExact,
        contains: !!(s.titleContains || s.phraseContains),
        hits: Number(s.tokenHits) >= 3 ? 3 : 0,
      }
    }),
    dense: (denseTop ?? [])
      .slice(0, 5)
      .map((hit) => ({ key: byPath.get(hit?.path) ?? n, score: Number(hit?.score) || 0 })),
  })
  return scores
    .slice(0, limit)
    .map(({ key, score, via }) => ({ path: paths[key], score, via: paths[via] ?? null }))
}
