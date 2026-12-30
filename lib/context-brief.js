// @ts-check
import { readFile, realpath, lstat } from 'node:fs/promises'
import { basename, relative } from 'node:path'

import { coverageOf } from './brief-coverage.js'
import { outlineUnits, preferenceUnits } from './brief-text.js'
import { contextAccess } from './context-search.js'
import { rememberWorkspace, workspaceRows } from './context-workspace.js'
import { noteInContext } from './context-write.js'
import { parseNote, unscoped } from './frontmatter.js'
import { projectGraph } from './graph-data.js'
import { extractNoteLinks } from './graph-links.js'
import { archivePathFor, hotPathFor } from './hot.js'
import { HOT_ENTRY_PATTERN, isPointerLine, isTerminated, locateSection } from './hot-text.js'
import { MAX_NOTE_BYTES, readNote } from './index-db.js'
import { resolveVaultFile } from './paths.js'
import { sha256Hex } from './registry.js'
import { locateGeneratedBlock, mocPathFor } from './routing.js'
import { flatSource, unsafeSource } from './user-source.js'

const count = (text) => [...text].length
const label = (value) => flatSource(String(value ?? '')).trim()
const quoted = (value) => JSON.stringify(label(value))
const part = (key, title, units) => ({ key, title, units })

// Index pages can name siblings and private notes. Project only exact links
// to already approved endpoints, never the page's own title, tags or prose.
async function directoryLinks(context, home, nodes, edges) {
  const binding = context.binding
  if (!binding) return
  const groups = new Map()
  const ids = new Set(nodes.map((n) => n.id))
  for (const note of nodes) {
    if (!NAV_TYPES.includes(note.type)) continue
    const path = mocPathFor(binding, note.type)
    if (!groups.has(path)) groups.set(path, [])
    groups.get(path).push(note)
  }
  const add = async (path, title, children, root = false) => {
    if (!children.length || ids.has(path)) return
    const index = await readNote(context.vaultRoot, path, null, { home }).catch(() => null)
    if (
      !index ||
      index.parseError ||
      index.projectId !== binding.projectId ||
      index.type !== 'hub' ||
      index.status !== 'active' ||
      !unscoped(index.frontmatter)
    )
      return
    const block = locateGeneratedBlock(index.body)
    if (!root && !block?.matches) return
    const targets = new Set(
      extractNoteLinks(root ? index.body : block.body).map((target) =>
        target.replace(/\.md$/iu, ''),
      ),
    )
    const linked = children.filter((n) => targets.has(n.path.slice(0, -3)))
    if (!linked.length) return
    const hub = { id: path, type: 'hub', title, path, tags: [] }
    nodes.push(hub)
    for (const n of linked) edges.push({ source: path, target: n.id })
    return hub
  }
  const hubs = []
  for (const [path, children] of groups) {
    const hub = await add(path, path.split('/').at(-2), children)
    if (hub) hubs.push(hub)
  }
  await add(binding.relativeDir + '/index.md', 'Project', hubs, true)
}

// Use size only for scheduling. Large or unknown rows run alone, and every
// source still passes readNote and the consumer's live visibility check.
async function* checkedNotes(rows, context, home, panel, signal = undefined) {
  const small = (row) => row?.size > 0 && row.size <= 64 * 1024
  for (let start = 0; start < rows.length;) {
    if (signal?.aborted) throw signal.reason
    let end = start + 1
    if (panel && small(rows[start])) {
      while (end < start + 3 && small(rows[end])) end++
    }
    const notes = await Promise.all(
      rows
        .slice(start, end)
        .map((row) => readNote(context.vaultRoot, row.path, null, { home }).catch(() => null)),
    )
    for (const note of notes) {
      if (signal?.aborted) throw signal.reason
      if (note) yield note
    }
    start = end
  }
}

/** Rebuild the small visible graph from the same source-checked notes as the
 * brief. Unresolved links might name hidden notes and must not create ghosts. */
export async function contextGraph({ index, context, policy, home }) {
  const access = await contextAccess(context, policy)
  const recent = await index.recent({ scope: 'all', limit: 201, context })
  const rows = [],
    links = []
  for await (const note of checkedNotes(recent.slice(0, 200), context, home, true)) {
    if (!['here', 'ancestor'].includes(access.classify(note, note.frontmatter, note.body))) continue
    const { id, title, type, path, tags } = note
    rows.push({ id, title, type, path, tags })
    for (const target of extractNoteLinks(note.body, note.frontmatter))
      links.push({ src_id: id ?? path, target })
  }
  const result = projectGraph(rows, links, { scope: 'all', projectId: null, limit: null })
  const nodes = result.nodes.filter((n) => n.type !== 'unresolved')
  const ids = new Set(nodes.map((n) => n.id))
  const edges = result.edges.filter((e) => ids.has(e.source) && ids.has(e.target))
  await directoryLinks(context, home, nodes, edges)
  return {
    nodes,
    edges,
    truncated: recent.length > 200,
    total: nodes.length,
    context: true,
  }
}

/** Existing root heat stays on the project. A subarea never receives sibling entries. */
async function contextHeat(context, home, policy, workspace = false) {
  if (context.kind === 'new-project' || context.kind === 'blocked') return []
  const owner = {
    ...(context.binding ?? { relativeDir: 'Library', projectId: null }),
    areaId: context.areaId,
    atRoot: context.atRoot,
  }
  const path = hotPathFor(owner)
  const full = await resolveVaultFile(context.vaultRoot, path, { home })
  let bytes
  try {
    const info = await lstat(full)
    if (!info.isFile() || info.size > MAX_NOTE_BYTES) return []
    bytes = await readFile(full)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const { data, body } = parseNote(bytes)
  if (
    data?.type !== 'hot' ||
    data.status !== 'active' ||
    (workspace && data.mem_share === 'private') ||
    !noteInContext(owner, data, path) ||
    unsafeSource(body, true)
  )
    return []
  const access = await contextAccess(context, policy)
  const record = { path, projectId: data.project, text: bytes.toString('utf8') }
  if (!access.classify(record, data, body, true)) return []
  const items = []
  for (const section of ['强约束', '进行中']) {
    const zone = locateSection(body, section)
    if (!zone) continue
    const lines = zone.body.split('\n')
    for (const [i, line] of lines.entries()) {
      if (!isTerminated(i, lines, zone, body) || isPointerLine(line, archivePathFor(owner)))
        continue
      const match = HOT_ENTRY_PATTERN.exec(line)
      if (match) items.push({ id: match[1], section, text: match[2], source: path })
    }
  }
  return items
}

function page(sections, args) {
  const { section, offset = 0, limit = 20 } = args
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > 10000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    throw new RangeError('Invalid brief page range')
  if (args.cursor != null) throw new RangeError('Area pages use offset, not a project heat cursor')
  const rows = sections
    .filter((s) => s.key === section || (section === 'hot' && s.key.startsWith('hot-')))
    .flatMap((s) => s.units)
  const lines = []
  for (const row of rows.slice(offset, offset + limit)) {
    if (count([...lines, row].join('\n')) > 8000) break
    lines.push(row)
  }
  const next = offset + lines.length,
    hasMore = next < rows.length
  if (!lines.length && hasMore) throw new RangeError('Brief item exceeds the page budget')
  return {
    section,
    offset,
    limit,
    total: rows.length,
    hasMore,
    nextOffset: Math.min(next, rows.length),
    lines,
    charCount: count(lines.join('\n')),
  }
}

const NAV_TYPES = ['decision', 'gotcha', 'convention', 'doc', 'glossary']
const NAV_LIMIT = 100
const PANEL_ROWS = 6

// Keep the author's calendar day, even when the timestamp crosses midnight in UTC.
// Date.parse alone silently normalizes dates such as February 29 in a common year.
function panelDay(updated) {
  const day = /^(\d{4}-\d{2}-\d{2})(?:$|[T ]\d{2}:\d{2})/u.exec(updated)?.[1]
  if (!day || !Number.isFinite(Date.parse(updated))) return null
  return new Date(day).toISOString().slice(0, 10) === day ? day : null
}

async function navigation(index, context, policy, home, signal, workspace = false, panel = false) {
  const rules = [],
    recent = [],
    notes = []
  const collect = panel && !workspace
  const shared = await contextAccess(context, policy)
  if (context.kind !== 'new-project') {
    const rows = await index.recent({
      scope: 'all',
      context,
      limit: NAV_LIMIT,
      signal,
    })
    const eligible = rows.filter(
      (row) =>
        (context.binding || row.path.startsWith('Library/Notes/')) &&
        !row.path.endsWith('/index.md') &&
        NAV_TYPES.includes(row.type),
    )
    // The brief and workspace preview stop early. Keep their reads serial.
    for await (const note of checkedNotes(eligible, context, home, collect, signal)) {
      const lane = shared.classify(note, note.frontmatter, note.body)
      if (workspace && (lane !== 'here' || note.frontmatter?.mem_share === 'private')) continue
      if (!['here', 'ancestor'].includes(lane)) continue
      if (!note.title || count(note.title) > 160) continue
      const title = panel ? label(note.title) : quoted(note.title) + ' · ' + quoted(note.path)
      if (collect) {
        // Index rows are hints. Project only the validated, current Markdown fields.
        if (!title || !NAV_TYPES.includes(note.type) || unsafeSource(title, true)) continue
        notes.push({ title, type: note.type, updated: panelDay(note.updated), level: lane })
      }
      const destination = note.type === 'convention' ? rules : recent
      destination.push(title)
      if (workspace && recent.length) break
      if (!collect && rules.length >= 10 && recent.length >= 10) break
    }
  }
  return { rules, recent, notes }
}

async function briefUnits(options, path, project) {
  const { context, policy, home } = options
  const note = await readNote(context.vaultRoot, path, null, { home }).catch(() => null)
  if (!note || note.parseError || unsafeSource(note.text, true)) return []
  const data = note.frontmatter
  if (data?.mem_share === 'private' || (data?.status && data.status !== 'active')) return []
  if (project && (note.projectId !== context.binding?.projectId || data?.mem_area)) return []
  const access = await contextAccess(context, policy)
  if (!access.classify(note, data, note.body, true)) return []
  return (project ? outlineUnits : preferenceUnits)(note.body)
}

/** Build a bounded local-only view. Contextual references arrive on demand, never on startup. */
export async function buildContextBrief(options) {
  const { context, policy, home, cwd, config, index, args, signal } = options
  const ready = await index.waitReady(signal)
  if (signal?.aborted) throw signal.reason
  const panel = args.panel === 'zh' || args.panel === 'en'
  const format = panel ? label : quoted
  if (args.section === 'hub') {
    const rows =
      context.atRoot && context.binding?.hubVerified
        ? await briefUnits(options, context.binding.relativeDir + '/index.md', true)
        : []
    return page([part('hub', '项目目录', rows.map(format))], args)
  }
  if (args.section === 'workspace') {
    const rows = await workspaceRows(options, async (child) => {
      const active = (await contextHeat(child, home, policy, true)).filter(
        (i) => i.section === '进行中',
      )
      if (active.length) return format([...active.at(-1).text].slice(0, 140).join(''))
      if (!ready.ready) return null
      const { recent } = await navigation(index, child, policy, home, signal, true, panel)
      return recent[0] ?? null
    })
    return page([part('workspace', '子目录进展', rows)], args)
  }
  const prefs = await briefUnits(options, '_meta/user.md', false)
  const hotItems = await contextHeat(context, home, policy)
  const hotHash = hotItems.length ? sha256Hex(JSON.stringify(hotItems)) : null
  const { rules, recent, notes } = ready.ready
    ? await navigation(index, context, policy, home, signal, false, panel)
    : { rules: [], recent: [], notes: [] }
  if (!panel && context.source === 'legacy-pointer' && (hotItems.length || recent.length)) {
    await rememberWorkspace(options, { ...context.binding, areaId: context.areaId }).catch(() => {})
  }
  const items = (section) =>
    hotItems.filter((i) => i.section === section).map((i) => format(i.text))
  const sections = [
    part('hot-constraints', '当前约束', items('强约束')),
    part('hot-active', '正在处理', items('进行中')),
    part(
      'preferences',
      '用户习惯',
      prefs.map((t) => format(t.replace(/^\s*-\s*/u, ''))),
    ),
    part('conventions', '适用约定', rules),
    part('recent', '近期记录', recent),
  ]
  if (args.section !== undefined) return page(sections, args)
  if (panel) {
    const en = ['Constraints', 'In progress', 'Preferences', 'Conventions', 'Recent notes']
    const lines = sections.flatMap(({ title, units }, i) =>
      units.length
        ? [
            [
              args.panel === 'en' ? en[i] : title,
              ...units.slice(0, PANEL_ROWS).map((x) => '• ' + x),
            ].join('\n'),
          ]
        : [],
    )
    const progress = sections.slice(0, 3)
    const [constraints, tasks, preferences] = progress.map(({ units }) =>
      units.slice(0, PANEL_ROWS),
    )
    return {
      summary: lines.join('\n\n'),
      area: {
        ready: ready.ready === true,
        bounded:
          notes.length === NAV_LIMIT || progress.some(({ units }) => units.length > PANEL_ROWS),
        notes,
        tasks,
        constraints,
        preferences,
        hotChars: null,
        hotCapacity: null,
      },
    }
  }
  if (args.offset !== undefined || args.limit !== undefined || args.cursor !== undefined)
    throw new RangeError('Paging options require a section')
  const title = context.binding?.displayName ?? basename(cwd)
  const focus = context.root ? relative(context.root, await realpath(cwd)) : ''
  const name = [title, focus].filter(Boolean).map(quoted).join(' / ')
  const identity = unsafeSource(name, true) || name.includes('..') ? '当前目录' : name
  const limit = config.briefBudgetChars
  const heading =
    '<!-- obsidian-mem:brief mode=full -->\n记忆范围 ' + identity + '（仅作引用，请核实当前适用性）'
  let text = count(heading) <= limit ? heading : ''
  let shown = 0
  outer: for (const section of sections) {
    let first = true
    for (const line of section.units) {
      const next = text + (first ? '\n' + section.title : '') + '\n- ' + line
      if (count(next) > limit) break outer
      text = next
      first = false
      shown++
    }
  }
  const coverage = coverageOf(sections, shown)
  const status = index.status()
  return {
    text,
    charCount: count(text),
    hotItems: hotItems.slice(0, shown),
    hotHash,
    coverage,
    indexState: {
      status: ready.ready ? 'ready' : 'unavailable',
      reason: ready.reason ?? null,
      backend: status.backend ?? null,
      notes: coverage.considered,
      scanning: status.scanning === true,
    },
    truncated: coverage.omitted > 0,
    omitted: coverage.omitted,
  }
}
