// @ts-check
import { posix } from 'node:path'

const wiki = /\[\[([^\]|]*?)(?:\\?\|[^]*?)?\]\]/g
const markdown =
  /!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:\\.|[^\s()\\]|\([^()]*\))+))(?:\s+["'][^\n]*?["'])?\s*\)/g

function proseOnly(body) {
  let fence = null
  const lines = []
  for (const line of body.split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (mark?.[0] === fence[0] && mark.length >= fence.length) fence = null
    } else if (mark) fence = mark
    else lines.push(line)
  }
  return lines.join('\n').replace(/<!--[^]*?-->|%%[^]*?%%/g, '')
}

export function extractNoteLinks(body, frontmatter = {}) {
  const targets = new Set()
  const add = (raw, decode = false) => {
    let target = raw.trim().replace(/\\([\s()[\]#])/g, '$1')
    if (decode) {
      try {
        target = decodeURIComponent(target)
      } catch {
        /* A literal percent can be a filename. */
      }
    }
    target = target.split('#')[0]
    if (target && !/^[a-z][a-z\d+.-]*:/i.test(target)) targets.add(target)
  }
  const text = proseOnly(String(body))
  const wikiText = text.replace(/(\[\[[^]*?\]\])|(`+)[^]*?\2/g, (_, link) => link ?? '')
  for (const match of wikiText.matchAll(wiki)) add(match[1])
  for (const match of text.matchAll(markdown)) add(match[1] ?? match[2], true)
  const definitions = new Map()
  const reference = /^ {0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]+)>|(\S+))/gm
  for (const match of text.matchAll(reference))
    definitions.set(match[1].toLowerCase(), match[2] ?? match[3])
  const withoutDefinitions = text.replace(reference, '')
  for (const match of withoutDefinitions.matchAll(/!?\[([^\]\n]+)\](?:\[([^\]\n]*)\])?/g)) {
    const target = definitions.get((match[2] || match[1]).toLowerCase())
    if (target) add(target, true)
  }
  const visit = (value) => {
    if (typeof value === 'string') for (const match of value.matchAll(wiki)) add(match[1])
    else if (value && typeof value === 'object')
      for (const child of Object.values(value)) visit(child)
  }
  visit(frontmatter)
  return [...targets]
}

export function createLinkResolver(rows) {
  const byPath = new Map(rows.map((row) => [row.path.toLowerCase(), row]))
  const byId = new Map(rows.filter((row) => row.id).map((row) => [row.id, row]))
  const [byName, byTitle] = [new Map(), new Map()]
  for (const row of rows) {
    const push = (map, k) => (map.get(k) ?? map.set(k, []).get(k)).push(row)
    push(byName, posix.basename(row.path).toLowerCase())
    if (typeof row.title === 'string' && row.title !== '') push(byTitle, row.title.toLowerCase())
  }
  const sameProj = (s, r) =>
    (s.project != null && r.project === s.project) ||
    (s.project_id8 != null && r.project_id8 === s.project_id8)
  const rank = (s, dir, list) =>
    [...list].sort((a, b) => {
      const pd = Number(sameProj(s, b)) - Number(sameProj(s, a))
      if (pd !== 0) return pd
      const [la, lb] = [a, b].map((r) => dir !== '.' && r.path.toLowerCase().startsWith(dir))
      return Number(lb) - Number(la) || a.path.length - b.path.length
    })
  return (source, raw) => {
    let path = raw.toLowerCase()
    if (!byName.has(posix.basename(path))) path += '.md'
    const dir = posix.dirname(source.path).toLowerCase()
    if (path.startsWith('./') || path.startsWith('../')) {
      const rel = byPath.get(posix.normalize(posix.join(dir, path)))
      if (rel) return rel
    }
    const direct = byPath.get(path.replace(/^\//, ''))
    if (direct || path.startsWith('/')) return direct
    const filtered = (byName.get(posix.basename(path)) ?? []).filter((r) => {
      const lower = r.path.toLowerCase()
      return lower === path || lower.endsWith(`/${path}`)
    })
    return (
      rank(source, dir, filtered)[0] ??
      byId.get(raw) ??
      rank(source, dir, byTitle.get(String(raw).toLowerCase()) ?? [])[0]
    )
  }
}
