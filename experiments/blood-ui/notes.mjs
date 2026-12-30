// Treat the server's projection as the entire universe. A missing link never
// becomes an invitation to read another file, project, or area of the vault.
const string = (value) => (typeof value === 'string' ? value : '')
export const groups = {
  decision: ['决策', 'Decisions', '#b49aff', 'git-branch'],
  doc: ['文档', 'Documents', '#71ceff', 'file-text'],
  gotcha: ['踩坑', 'Pitfalls', '#ff8c7c', 'triangle-alert'],
  convention: ['约定', 'Conventions', '#5be3c1', 'circle-check'],
  method: ['方法', 'Methods', '#f5c06f', 'lightbulb'],
  other: ['其他', 'Other', '#b5bed5', 'layers'],
}

/** Keep identities and connectivity independent of duplicated or localized titles. */
export function makeGraph(payload) {
  const byId = new Map(),
    links = new Map(),
    edges = []
  for (const item of payload?.nodes ?? []) {
    const id = string(item?.id) || string(item?.path)
    const path = string(item?.path)
    if (!id || !path || byId.has(id)) continue
    const kind = Object.hasOwn(groups, item.type) ? item.type : 'other'
    const tags = Array.isArray(item.tags) ? item.tags.filter((t) => string(t)) : []
    const title = string(item.title) || path.split('/').at(-1).replace(/\.md$/iu, '')
    const snippet = string(item.snippet)
    const match = [title, path, ...tags, snippet].join('\n').normalize('NFKC').toLowerCase()
    byId.set(id, { id, title, path, kind, tags, snippet, match })
    links.set(id, new Set())
  }
  for (const edge of payload?.edges ?? []) {
    const a = edge?.source,
      b = edge?.target
    if (a === b || !byId.has(a) || !byId.has(b) || links.get(a).has(b)) continue
    links.get(a).add(b)
    links.get(b).add(a)
    edges.push({ source: a, target: b })
  }
  return { nodes: [...byId.values()], byId, links, edges, truncated: payload?.truncated === true }
}

/** Render each visual connection only once even if both notes refer to each other. */
export function neighbours(graph, id) {
  return Array.from(graph.links.get(id) ?? [], (item) => graph.byId.get(item))
}

/** The selected node is not an exception to the user's active filters. */
export function visibleGraph(
  graph,
  { query = '', selected = '', focus = false, kind = '', matches } = {},
) {
  const words = query.normalize('NFKC').trim().toLowerCase().split(/\s+/u).filter(Boolean)
  const nodes = graph.nodes.filter(
    (n) =>
      (!kind || kind === n.kind) &&
      (!focus || !selected || selected === n.id || graph.links.get(selected)?.has(n.id)) &&
      (words.every((word) => n.match.includes(word)) || matches?.has(n.path)),
  )
  const ids = new Set(nodes.map((n) => n.id))
  const edges = graph.edges.filter((e) => ids.has(e.source) && ids.has(e.target))
  return { nodes, edges, ids }
}
