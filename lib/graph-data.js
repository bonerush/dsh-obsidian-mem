// @ts-check
import { blood, keysForCall } from './blood.js'
import { resolveVaultFile } from './paths.js'
import { createLinkResolver } from './graph-links.js'

export async function readGraphAdminNotes(state, parseRecord) {
  let entries
  try {
    const directory = await resolveVaultFile(state.vaultRoot, '_meta')
    entries = await state.io.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const records = []
  for (const entry of entries) {
    if (
      !entry.isFile() ||
      entry.name.startsWith('.') ||
      !entry.name.endsWith('.md') ||
      entry.name === 'user.md'
    )
      continue
    const path = '_meta/' + entry.name
    try {
      const absolute = await resolveVaultFile(state.vaultRoot, path)
      const stat = await state.io.stat(absolute)
      if (stat.size > state.maxFileBytes) continue
      const bytes = await state.io.readFile(absolute)
      if (bytes.length > state.maxFileBytes) continue
      records.push(parseRecord(path, bytes, { hash: '', mtime: 0, size: bytes.length }))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
  }
  return records
}

/**
 * @param {object[]} rows
 * @param {object[]} rawLinks
 * @param {{scope: 'project'|'all', projectId: string|null, limit: number|null}} options
 * @returns {{nodes: object[], edges: object[], truncated: boolean, total: number}}
 */
export function projectGraph(rows, rawLinks, { scope, projectId, limit }) {
  const eligible = rows.filter(
    (row) =>
      scope === 'all' ||
      row.project === projectId ||
      (row.project == null && row.project_id8 === projectId.slice(0, 8)),
  )
  const byId = new Map(eligible.map((row) => [row.id ?? row.path, row]))
  const resolve = createLinkResolver(rows)
  const ghosts = new Map()
  const allEdges = []
  for (const link of rawLinks) {
    const source = byId.get(link.src_id)
    if (!source) continue
    let target = resolve(source, link.target)
    if (target && !byId.has(target.id ?? target.path)) continue
    if (!target) {
      const path = link.target.replace(/\.md$/i, '')
      target = ghosts.get(path)
      if (!target) {
        target = { id: 'unresolved:' + path, path, title: path, type: 'unresolved', tags: [] }
        ghosts.set(path, target)
      }
    }
    allEdges.push({ source: source.id ?? source.path, target: target.id ?? target.path })
  }
  const candidates = [...eligible, ...ghosts.values()].sort((a, b) => a.path.localeCompare(b.path))
  const { id } = keysForCall()
  const selected = blood('topology', {
    keys: candidates.map((row) => id(row.id ?? row.path)),
    limit: limit ?? candidates.length,
    edges: allEdges.map(({ source, target }) => [id(source), id(target)]),
  })
  const nodes = selected.nodes
    .map((i) => candidates[i])
    .map((row) => ({
      id: row.id ?? row.path,
      path: row.path,
      title: row.title ?? row.path.split('/').pop().replace(/\.md$/i, ''),
      type: row.type ?? 'untyped',
      tags: row.tags ?? [],
    }))
  const edges = selected.edges.map((i) => allEdges[i])
  return {
    nodes,
    edges,
    truncated: limit !== null && limit !== undefined && candidates.length > limit,
    total: candidates.length,
  }
}
