import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { blood } from './blood.js'
import { planContextQuery, refineCjkExcerpt } from './cjk-evidence.js'
import { contextFilters, contextMetadata, recentAreaRows } from './context-index.js'
import { contextRefresh } from './context-refresh.js'
import { lstatOrNull, renameWithRetry } from './fs-atomic.js'
import { FrontmatterError, parseNote } from './frontmatter.js'
import { projectGraph, readGraphAdminNotes } from './graph-data.js'
import { createLinkResolver, extractNoteLinks } from './graph-links.js'
import { AUTOMATIC_EXCLUDED_STATUSES, HISTORY_STATUSES } from './note-health.js'
import {
  activityRequest,
  activityWindow,
  bucketActivity,
  eligibleForProject,
  MAX_TAG_FREQUENCIES,
  normalizeActivityRow,
  rankTags,
} from './index-stats.js'
import {
  isInside,
  resolveDataRoot,
  resolveVaultFile,
  resolveVaultRoot,
  splitRelativeVaultPath,
} from './paths.js'
import * as lexical from './index-text.js'
import { finishQuote } from './quote-continuation.js'
import { focusGroup } from './recall-focus.js'
import { flatSource } from './user-source.js'
import * as recall from './recall-cues.js'
import { walkVaultTree } from './vault-walk.js'

export const { MAX_QUERY_TOKENS, MAX_TOKEN_CHARS, indexText, isCjkChar, tokenizeText } = lexical

export const INDEX_SCHEMA_VERSION = '2'
// Rebuild derived edges and tags that may predate ID-change cleanup.
const LINK_PARSER_VERSION = '6'
export const INDEX_DIRECTORY = 'index'
export const MAX_NOTE_BYTES = 1_048_576
export const SCAN_BRANCH_MAX_ROWS = 2_000
export const SCAN_BRANCH_PAGE_SIZE = 256
export const DEFAULT_LIMIT = 8
export const MAX_LIMIT = 50
export const DEFAULT_READY_TIMEOUT_MS = 5_000
export const DEFAULT_BATCH_SIZE = 64
export const MAX_STATUS_PATHS = 512
export const MAX_GRAPH_NODES = 20_000
export const SUPERSEDED_STATUSES = HISTORY_STATUSES
export const DEFAULT_FULL_VERIFY_INTERVAL_MS = 900_000
/** Maximum vault traversal depth and note cap. */
export const MAX_SCAN_DEPTH = 8
export const MAX_SCAN_FILES = 50_000
export const GLOBAL_USER_PATH = '_meta/user.md'
export const METHOD_PREFIX = 'Methods/'
const CANDIDATE_FACTOR = 4
const MIN_CANDIDATES = 24
const MAX_CANDIDATES = 200
const VERIFY_CONCURRENCY = 16
// Below this size the two extra index pages outweighed the savings in small caches.
const OWNER_INDEX_THRESHOLD = 256
const BM25_WEIGHTS = Object.freeze([10, 1, 4])
const SNIPPET_RADIUS = 60
const RETRIEVAL_TEXT_MAX_CHARS = 600
const NOTE_COLUMNS =
  'n.path, n.hash, n.id, n.type, n.title, n.status, n.project, n.project_dir, n.project_id8, n.updated, n.source, n.broken, n.retrieval'

export class IndexError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'IndexError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

const fail = (code, message, options) => {
  throw new IndexError(code, message, options)
}

export function planQuery(query) {
  const view = tokenizeText(query)
  const branch =
    view.bigrams.length === 0 && (view.loneCjk.length > 0 || view.tokens.length === 0)
      ? 'substring'
      : 'tokens'
  return {
    tokens: view.tokens.slice(0, MAX_QUERY_TOKENS),
    branch,
    needle: String(query).trim(),
    loneCjk: view.loneCjk,
  }
}

export function buildMatchQuery(tokens) {
  const usable = tokens
    .filter((t) => typeof t === 'string' && t.length > 0 && t.length <= MAX_TOKEN_CHARS)
    .map((t) => `"${t.replaceAll('"', '""')}"`)
  return usable.length > 0 ? usable.join(' OR ') : null
}

export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')

export function isIndexableRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || !relativePath.trim() || relativePath.includes('\0'))
    return false
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) return false
  const segments = relativePath.split('/').filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '.' || s === '..' || s.startsWith('.')))
    return false
  if (segments[0] === '_meta') return segments.length === 2 && segments[1] === 'user.md'
  return !segments.includes('pending') && segments[segments.length - 1].endsWith('.md')
}

function projectDirectoryOf(relativePath) {
  const segments = String(relativePath).split('/')
  if (segments.length < 3 || segments[0] !== 'Projects') return null
  return {
    dir: `${segments[0]}/${segments[1]}`,
    id8: /--([0-9a-f]{8})$/.exec(segments[1])?.[1] ?? null,
  }
}

const mtimeMicros = (stats) =>
  typeof stats.mtimeNs === 'bigint'
    ? Number(stats.mtimeNs / 1000n)
    : Math.round(stats.mtimeMs * 1000)

export async function readNote(
  vaultRoot,
  relativePath,
  section,
  { home = homedir(), maxBytes = MAX_NOTE_BYTES, check = undefined } = {},
) {
  const absolutePath = await resolveVaultFile(vaultRoot, relativePath, { mustExist: true, home })
  if (!isIndexableRelativePath(relativePath)) {
    const first = String(relativePath ?? '').split('/')[0]
    const internal =
      first.startsWith('.') ||
      first === '_meta' ||
      String(relativePath ?? '')
        .split('/')
        .includes('pending')
    fail(
      internal ? 'internal-path' : 'not-markdown',
      internal
        ? `${relativePath} is internal vault plumbing, not a retrievable note`
        : `${relativePath} is not a retrievable Markdown note`,
    )
  }
  const stats = await fs.stat(absolutePath, { bigint: true })
  if (!stats.isFile()) fail('not-a-file', `${relativePath} is not a regular file`)
  if (stats.size > BigInt(maxBytes)) {
    fail(
      'note-too-large',
      `${relativePath} is ${stats.size} bytes, over the ${maxBytes}-byte note bound`,
    )
  }
  const bytes = await fs.readFile(absolutePath)
  const parsed = parseNoteBytes(bytes)
  const data = parsed.data ?? {}
  const note = {
    path: relativePath,
    absolutePath,
    hash: sha256Hex(bytes),
    size: Number(stats.size),
    mtimeUs: mtimeMicros(stats),
    id: typeof data.id === 'string' ? data.id : null,
    type: typeof data.type === 'string' ? data.type : null,
    title: typeof data.title === 'string' ? data.title : null,
    status: typeof data.status === 'string' ? data.status : null,
    projectId: typeof data.project === 'string' ? data.project : null,
    updated: normalizeScalar(data.updated),
    tags: Array.isArray(data.tags) ? data.tags.filter((t) => typeof t === 'string') : [],
    frontmatter: parsed.data,
    body: parsed.body,
    text: parsed.text,
    parseError: parsed.parseError,
  }
  await check?.(note)
  if (section != null) {
    const found = extractSection(parsed.body, section)
    note.section = found.section
    note.sectionBody = found.body
  }
  return note
}

function parseNoteBytes(bytes) {
  const text = bytes.toString('utf8')
  try {
    const parsed = parseNote(bytes)
    return { data: parsed.data, body: parsed.body, text, parseError: null }
  } catch (error) {
    return {
      data: null,
      body: text,
      text,
      parseError: {
        code: error instanceof FrontmatterError ? error.code : 'unreadable',
        message: error.message,
      },
    }
  }
}

function extractSection(body, section) {
  const wanted = String(section)
    .trim()
    .replace(/^#+\s*/, '')
    .trim()
  const lines = String(body).split(/\r?\n/)
  let start = -1
  let level = 0
  for (const [i, line] of lines.entries()) {
    const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line)
    if (m && m[2] === wanted) {
      start = i
      level = m[1].length
      break
    }
  }
  if (start < 0) fail('section-not-found', `no heading ${JSON.stringify(wanted)} in the note`)
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+/.exec(lines[i])
    if (m && m[1].length <= level) {
      end = i
      break
    }
  }
  return { section: wanted, level, body: lines.slice(start, end).join('\n').trim() }
}

function indexDirectory(dataRoot) {
  if (typeof dataRoot !== 'string' || !dataRoot.trim())
    throw new RangeError('dataRoot must be a non-blank path')
  return join(dataRoot, INDEX_DIRECTORY)
}

export async function indexFilePath(vaultRoot, dataRoot, { home = homedir() } = {}) {
  const vault = await resolveVaultRoot(vaultRoot, { home })
  const directory = indexDirectory(dataRoot)
  const directoryReal = (await resolveVaultRoot(directory, { home })).root
  if (isInside(directoryReal, vault.root) || isInside(vault.root, directoryReal)) {
    fail(
      'index-inside-vault',
      `the index directory ${directory} must not live inside the vault ${vault.root}`,
    )
  }
  return join(directory, `index-${sha256Hex(vault.root)}.db`)
}

export async function openIndex(options = {}) {
  const {
    vaultRoot,
    backend = 'auto',
    projectId = null,
    home = homedir(),
    batchSize = DEFAULT_BATCH_SIZE,
    maxFileBytes = MAX_NOTE_BYTES,
    fullVerifyIntervalMs = DEFAULT_FULL_VERIFY_INTERVAL_MS,
    scanBranchMaxRows = SCAN_BRANCH_MAX_ROWS,
    scanBranchPageSize = SCAN_BRANCH_PAGE_SIZE,
    yieldToEventLoop,
    openDatabase,
    io,
  } = options
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim())
    throw new RangeError('vaultRoot must be a non-blank path')
  if (!['auto', 'sqlite', 'scan'].includes(backend))
    throw new RangeError("backend must be one of 'auto', 'sqlite', 'scan'")
  if (projectId !== null && (typeof projectId !== 'string' || !projectId.trim())) {
    throw new RangeError('projectId must be null or a non-blank string')
  }
  for (const [k, v] of [
    ['batchSize', batchSize],
    ['maxFileBytes', maxFileBytes],
    ['scanBranchMaxRows', scanBranchMaxRows],
    ['scanBranchPageSize', scanBranchPageSize],
  ]) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${k} must be a positive integer`)
  }
  const dataRoot = options.dataRoot ?? resolveDataRoot()
  const vault = await resolveVaultRoot(vaultRoot, { home })
  const dbPath = await indexFilePath(vault.root, dataRoot, { home })
  const state = {
    vaultRoot: vault.root,
    contextScan: options.contextScan === true,
    dataRoot,
    dbPath,
    indexDir: indexDirectory(dataRoot),
    requestedBackend: backend,
    backend: 'sqlite',
    boundProjectId: projectId,
    maxFileBytes,
    batchSize,
    fullVerifyIntervalMs,
    scanBranchMaxRows,
    scanBranchPageSize,
    yieldToEventLoop:
      typeof yieldToEventLoop === 'function'
        ? yieldToEventLoop
        : () => new Promise((r) => setImmediate(r)),
    openDatabase,
    io: {
      readdir: io?.readdir ?? fs.readdir,
      stat: io?.stat ?? fs.stat,
      readFile: io?.readFile ?? fs.readFile,
    },
    db: null,
    ready: false,
    scanning: false,
    stale: false,
    closed: false,
    degraded: false,
    reason: null,
    lastError: null,
    lastScan: null,
    lastFullVerify: 0,
    lastSearch: null,
    noteCount: 0,
    quarantined: [],
    skipped: { large: 0, symlink: 0, internal: 0, depth: 0, other: 0 },
    initial: null,
    initialError: null,
    refreshChain: Promise.resolve(),
  }
  try {
    // Concurrent first opens can race on the WAL mode change. SQLite may
    // return BUSY immediately there, without invoking its busy handler.
    const deadline = Date.now() + 1000
    for (let i = 0; ; i++) {
      try {
        await openSqlite(state)
        break
      } catch (error) {
        if (!busy(error) || i >= 3 || Date.now() >= deadline) throw error
        closeDb(state.db)
        state.db = null
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** i))
      }
    }
  } catch (error) {
    if (busy(error) || !state.discardOnFailure) closeDb(state.db)
    else await discardDatabaseHandle(state)
    if (error instanceof IndexError) throw error
    fail('sqlite-unavailable', `the sqlite index backend is unavailable: ${error.message}`, {
      cause: error,
    })
  }
  state.initial = refresh(state).catch((error) => {
    state.initialError = error
  })
  return {
    boundProjectId: state.boundProjectId,
    waitReady: (signal, timeoutMs) => waitReady(state, signal, timeoutMs),
    refresh: (opts) => refresh(state, opts),
    search: (opts) => search(state, opts),
    focusCandidates: async (ref, filters, limit, signal, hits) => {
      assertSyncReady(state, 'the index is not ready')
      const verify = (r, t) => verifyCandidate(state, toCandidate(r), planQuery(t), filters)
      return focusGroup(state.db, ref, filters, limit, signal, applySqlFilters, verify, hits)
    },
    candidateNotes: (filters, keysOnly, paths, signal) =>
      candidateNotes(state, filters, keysOnly, paths, signal),
    embeddingInventory() {
      assertSyncReady(state)
      if (state.scanning || state.stale || !state.completeScan) return null
      const rows = state.db.prepare('SELECT path, hash FROM notes').all()
      return new Map(rows.map(({ path, hash }) => [path, hash]))
    },
    graphSnapshot: (filters) => graphSnapshot(state, filters),
    graph: (opts) => graph(state, opts),
    stats: (opts) => stats(state, opts),
    activity: (opts) => activity(state, opts),
    tagFrequencies: (opts) => tagFrequencies(state, opts),
    recent: (opts) => recent(state, opts),
    listSources: (opts) => listSources(state, opts),
    linkResolver: () => linkResolver(state),
    statusesForPaths: (paths, opts) => statusesForPaths(state, paths, opts),
    close: () => close(state),
    status: () => status(state),
  }
}

function assertOpen(state) {
  if (state.closed) fail('closed', 'the index is closed')
}

async function requireReadyWait(state, signal) {
  if (!(await waitReady(state, signal, DEFAULT_READY_TIMEOUT_MS)).ready) {
    fail('index-not-ready', 'the graph index is not ready')
  }
}

function assertSyncReady(state, message = 'the index has not completed its first scan') {
  assertOpen(state)
  if (!state.ready) fail('index-not-ready', message)
}

function scopeForStats(state, scope, kind = 'stats') {
  if (scope !== 'project' && scope !== 'all')
    throw new RangeError(`${kind} scope must be project or all`)
  if (scope === 'project' && state.boundProjectId === null) {
    fail('project-unbound', `a project ${kind} read needs a bound project`)
  }
  return scope === 'all'
    ? null
    : { projectId: state.boundProjectId, projectId8: String(state.boundProjectId).slice(0, 8) }
}

const scopeWhere = (pair, prefix = '') =>
  pair
    ? `WHERE (${prefix}project = ? OR (${prefix}project IS NULL AND ${prefix}project_id8 = ?))`
    : ''
const scopeParams = (pair) => (pair ? [pair.projectId, pair.projectId8] : [])

async function graph(state, options = {}) {
  assertOpen(state)
  const scope = options.scope ?? 'project'
  scopeForStats(state, scope, 'graph')
  const limit = options.limit ?? null
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > MAX_GRAPH_NODES)) {
    throw new RangeError(`graph limit must be an integer between 1 and ${MAX_GRAPH_NODES}`)
  }
  await requireReadyWait(state, options.signal)
  const all = state.db
    .prepare('SELECT path, id, type, title, status, project, project_id8 FROM notes ORDER BY path')
    .all()
  const rawLinks = state.db.prepare('SELECT src_id, target FROM links').all()
  const tags = new Map()
  for (const row of state.db.prepare('SELECT note_id, tag FROM tags').all()) {
    const values = tags.get(row.note_id) ?? []
    values.push(row.tag)
    tags.set(row.note_id, values)
  }
  for (const row of all) row.tags = tags.get(row.id ?? row.path) ?? []
  if (scope === 'all') {
    const administrative = await readGraphAdminNotes(state, parseNoteRecord)
    all.push(...administrative)
    for (const row of administrative) {
      for (const target of row.links) rawLinks.push({ src_id: row.id ?? row.path, target })
    }
  }
  return projectGraph(all, rawLinks, { scope, projectId: state.boundProjectId, limit })
}

async function statusesForPaths(state, paths, options = {}) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > MAX_STATUS_PATHS) {
    throw new RangeError(`paths must be an array of 1..${MAX_STATUS_PATHS} vault-relative paths`)
  }
  for (const path of paths) {
    if (typeof path !== 'string' || !path)
      throw new RangeError('every path must be a non-blank string')
  }
  assertSyncReady(state, 'the index is not ready')
  const found = new Map()
  const unique = [...new Set(paths)]
  const placeholders = unique.map(() => '?').join(', ')
  if (options.fresh === true) {
    const cached = new Map(
      state.db
        .prepare(`SELECT path, status, mtime, size FROM notes WHERE path IN (${placeholders})`)
        .all(...unique)
        .map((r) => [String(r.path), r]),
    )
    const parents = new Map()
    for (let from = 0; from < unique.length; from += 32) {
      await Promise.all(
        unique.slice(from, from + 32).map(async (path) => {
          let noteStatus = null
          try {
            const parts = splitRelativeVaultPath(path)
            const name = parts.pop()
            const parent = parts.join('/')
            if (!parents.has(parent)) {
              parents.set(
                parent,
                parent === ''
                  ? Promise.resolve(state.vaultRoot)
                  : resolveVaultFile(state.vaultRoot, parent),
              )
            }
            const absolute = join(await parents.get(parent), name)
            const stats = await fs.lstat(absolute)
            if (stats.isFile() && !stats.isSymbolicLink() && stats.size <= state.maxFileBytes) {
              const known = cached.get(path)
              if (
                known !== undefined &&
                Math.abs(Number(known.mtime) - mtimeMicros(stats)) <= 1 &&
                Number(known.size) === stats.size
              ) {
                noteStatus = known.status ?? null
              } else {
                const bytes = await state.io.readFile(absolute)
                if (bytes.length <= state.maxFileBytes)
                  noteStatus = parseNote(bytes).data?.status ?? null
              }
            }
          } catch {
            // unreadable or unparsable sources stay null
          }
          found.set(path, typeof noteStatus === 'string' ? noteStatus : null)
        }),
      )
    }
    return found
  }
  for (const row of state.db
    .prepare(`SELECT path, status FROM notes WHERE path IN (${placeholders})`)
    .all(...unique)) {
    found.set(String(row.path), row.status ?? null)
  }
  for (const path of paths) if (!found.has(path)) found.set(path, null)
  return found
}

async function stats(state, options = {}) {
  assertOpen(state)
  const pair = scopeForStats(state, options.scope ?? 'project')
  await requireReadyWait(state, options.signal)
  const params = scopeParams(pair)
  const where = scopeWhere(pair)
  const aliased = scopeWhere(pair, 'n.') || 'WHERE 1 = 1'
  const db = state.db
  const total = db.prepare(`SELECT COUNT(*) AS n FROM notes ${where}`).get(...params)
  const byType = db
    .prepare(
      `SELECT CASE WHEN type IS NULL OR type = '' THEN 'untyped' ELSE type END AS type, COUNT(*) AS n FROM notes ${where} GROUP BY 1 ORDER BY n DESC, type ASC`,
    )
    .all(...params)
  const byStatus = db
    .prepare(
      `SELECT CASE WHEN status IS NULL OR status = '' THEN 'untyped' ELSE status END AS status, COUNT(*) AS n FROM notes ${where} GROUP BY 1 ORDER BY n DESC, status ASC`,
    )
    .all(...params)
  const flow = db
    .prepare(
      `SELECT CASE WHEN type IS NULL OR type = '' THEN 'untyped' ELSE type END AS type, CASE WHEN status IS NULL OR status = '' THEN 'untyped' ELSE status END AS status, COUNT(*) AS n FROM notes ${where} GROUP BY 1, 2 ORDER BY n DESC, type ASC, status ASC`,
    )
    .all(...params)
  const links = db
    .prepare(
      `SELECT COUNT(*) AS n FROM links WHERE src_id IN (SELECT COALESCE(id, path) FROM notes ${where})`,
    )
    .get(...params)
  const orphans = db
    .prepare(
      `SELECT COUNT(*) AS n FROM notes n ${aliased} AND NOT EXISTS (SELECT 1 FROM links l WHERE l.src_id = COALESCE(n.id, n.path)) AND NOT EXISTS (SELECT 1 FROM links l WHERE l.resolved_id = COALESCE(n.id, n.path))`,
    )
    .get(...params)
  const newest = db.prepare(`SELECT MAX(mtime) AS m FROM notes ${where}`).get(...params)
  return {
    notes: numberOrZero(total?.n),
    links: numberOrZero(links?.n),
    orphans: numberOrZero(orphans?.n),
    byType: byType.map((r) => ({ type: String(r.type), n: numberOrZero(r.n) })),
    byStatus: byStatus.map((r) => ({ status: String(r.status), n: numberOrZero(r.n) })),
    flow: flow.map((r) => ({
      type: String(r.type),
      status: String(r.status),
      n: numberOrZero(r.n),
    })),
    updatedAt:
      newest?.m == null ? null : new Date(Math.round(Number(newest.m) / 1000)).toISOString(),
  }
}

function intLimit(raw, max, name, fallback = max) {
  const limit = raw ?? fallback
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new RangeError(`${name} limit must be an integer between 1 and ${max}`)
  }
  return limit
}

async function withReadyScoped(state, options, scope, fn) {
  assertOpen(state)
  const pair = scopeForStats(state, scope)
  await requireReadyWait(state, options.signal)
  return fn(pair)
}

async function activity(state, options = {}) {
  assertOpen(state)
  const days = activityRequest(options)
  return withReadyScoped(state, options, options.scope ?? 'project', (pair) => {
    const rows = state.db
      .prepare(
        `SELECT COALESCE(NULLIF(n.updated, ''), NULL) AS updated, (SELECT value FROM fm_kv WHERE note_id = COALESCE(n.id, n.path) AND key = 'created') AS created, n.mtime AS mtime FROM notes n ${scopeWhere(pair, 'n.') || 'WHERE 1 = 1'}`,
      )
      .all(...scopeParams(pair))
    return bucketActivity(activityWindow(days), rows.map(normalizeActivityRow))
  })
}

async function tagFrequencies(state, options = {}) {
  const limit = intLimit(options.limit, MAX_TAG_FREQUENCIES, 'tagFrequencies')
  return withReadyScoped(state, options, options.scope ?? 'project', (pair) => {
    const counts = new Map()
    if (!state.db.prepare('SELECT 1 FROM tags LIMIT 1').get()) return rankTags(counts, limit)
    for (const row of state.db
      .prepare(
        `SELECT t.tag AS tag, COUNT(*) AS n FROM tags t JOIN notes n ON COALESCE(n.id, n.path) = t.note_id ${scopeWhere(pair, 'n.')} GROUP BY t.tag`,
      )
      .all(...scopeParams(pair))) {
      counts.set(String(row.tag), numberOrZero(row.n))
    }
    return rankTags(counts, limit)
  })
}

function queryRecentNotes(state, pair, limit) {
  return state.db
    .prepare(
      `SELECT path, title, type, status, updated, mtime FROM notes ${scopeWhere(pair)} ORDER BY mtime DESC, path ASC LIMIT ?`,
    )
    .all(...scopeParams(pair), limit)
    .map((r) => ({
      path: String(r.path),
      title: r.title ?? '',
      type: !r.type ? 'untyped' : r.type,
      status: r.status ?? '',
      updated: r.updated ?? null,
    }))
}

async function recent(state, options = {}) {
  const limit = intLimit(options.limit, 500, 'recent', 8)
  return withReadyScoped(state, options, options.scope ?? 'project', (pair) =>
    options.context
      ? recentAreaRows(state.db, options.context, limit)
      : queryRecentNotes(state, pair, limit),
  )
}

async function listSources(state, options = {}) {
  const limit = intLimit(options.limit, 201, 'listSources', 200)
  return withReadyScoped(state, options, 'project', (pair) => queryRecentNotes(state, pair, limit))
}

async function linkResolver(state) {
  assertOpen(state)
  await requireReadyWait(state, undefined)
  return createLinkResolver(state.db.prepare('SELECT path, id FROM notes ORDER BY path').all())
}

const numberOrZero = (v) => (typeof v === 'number' ? v : Number(v ?? 0) || 0)
const closeDb = (db) => {
  try {
    db?.close()
  } catch {
    /* nothing to release */
  }
}

async function openSqlite(state) {
  state.discardOnFailure = false
  await fs.mkdir(state.indexDir, { recursive: true })
  const existing = await lstatOrNull(state.dbPath)
  const verdict = existing?.size > 0 ? await probeDatabase(state) : null
  if (verdict && !verdict.ok) state.quarantined.push(await quarantine(state, verdict.reason))
  // A second probe during an I/O failure could misclassify a verified cache as corrupt.
  state.discardOnFailure = !verdict?.ok
  state.db = await openDatabaseHandle(state)
  state.db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS notes (
      path TEXT PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL, id TEXT, type TEXT,
      title TEXT, status TEXT, project TEXT, project_dir TEXT, project_id8 TEXT, updated TEXT,
      source TEXT, hash TEXT NOT NULL, retrieval TEXT, broken INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(title, body, tokens);
    CREATE TABLE IF NOT EXISTS note_areas (
      path TEXT PRIMARY KEY, hash TEXT NOT NULL, area TEXT, scope TEXT, share TEXT
    );
    CREATE TABLE IF NOT EXISTS fm_kv (note_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT);
    CREATE TABLE IF NOT EXISTS tags (note_id TEXT NOT NULL, tag TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS links (src_id TEXT NOT NULL, target TEXT NOT NULL, resolved_id TEXT);
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS notes_project ON notes(project);
    CREATE INDEX IF NOT EXISTS notes_subject ON notes(title,type,path);
    CREATE INDEX IF NOT EXISTS notes_status ON notes(status);
    CREATE INDEX IF NOT EXISTS tags_tag ON tags(tag);
    CREATE INDEX IF NOT EXISTS links_src ON links(src_id);
    CREATE INDEX IF NOT EXISTS links_target ON links(target);
  `)
  if (state.db.prepare('SELECT 1 FROM notes LIMIT 1 OFFSET ?').get(OWNER_INDEX_THRESHOLD - 1))
    ensureOwnerIndexes(state)
  state.db.exec(`
    INSERT OR IGNORE INTO kv(key, value) VALUES ('schema_version', '${INDEX_SCHEMA_VERSION}');
    INSERT OR REPLACE INTO kv(key, value) VALUES ('backend', 'sqlite');
    COMMIT;
  `)
}

function ensureOwnerIndexes(state) {
  const { db } = state
  try {
    const indexes = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name IN ('fm_kv_note', 'tags_note')",
    )
    if (indexes.all().length === 2) return
    withRows(db, () => {
      // Recheck under lock. Either index marks the projection, even after older writers add keys.
      const found = indexes.all().length
      if (found === 2) return
      if (!found)
        db.exec(
          "DELETE FROM fm_kv WHERE key NOT IN ('created', 'status','mem_area','mem_scope','mem_share')",
        )
      db.exec(`CREATE INDEX IF NOT EXISTS fm_kv_note ON fm_kv(note_id);
               CREATE INDEX IF NOT EXISTS tags_note ON tags(note_id);`)
    })
  } catch (error) {
    state.ready = false
    throw error
  }
}

async function probeDatabase(state) {
  let db = null
  try {
    db = await openDatabaseHandle(state)
    // Another process may have opened a fresh DB without committing its schema yet.
    if (!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) return { ok: true }
    const check = db.prepare('PRAGMA integrity_check').get()
    const verdict = check ? Object.values(check)[0] : undefined
    if (verdict !== 'ok') return { ok: false, reason: `integrity:${String(verdict)}` }
    const version = db.prepare("SELECT value FROM kv WHERE key = 'schema_version'").get()
    if (!version || version.value !== INDEX_SCHEMA_VERSION) {
      return { ok: false, reason: `schema-version:${version?.value ?? 'missing'}` }
    }
    db.prepare('SELECT count(*) FROM notes_fts').get()
    return { ok: true }
  } catch (error) {
    // Contention is not corruption. Never move a live database or its WAL.
    if (busy(error)) throw error
    return { ok: false, reason: error.code ?? error.message ?? 'unreadable' }
  } finally {
    closeDb(db)
  }
}

async function discardDatabaseHandle(state) {
  closeDb(state.db)
  state.db = null
  if (
    (await lstatOrNull(state.dbPath)) === null ||
    (await probeDatabase(state).catch(() => ({ ok: true }))).ok
  )
    return
  await fs.rm(state.dbPath, { force: true }).catch(() => {})
  for (const suffix of ['-wal', '-shm'])
    await fs.rm(`${state.dbPath}${suffix}`, { force: true }).catch(() => {})
}

function busy(error) {
  return [5, 6].includes(error?.errcode & 255) || /^SQLITE_(?:BUSY|LOCKED)/u.test(error?.code ?? '')
}

async function openDatabaseHandle(state) {
  if (typeof state.openDatabase === 'function') return state.openDatabase(state.dbPath)
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(state.dbPath)
  db.exec('PRAGMA busy_timeout = 1000')
  return db
}

async function quarantine(state, reason) {
  const stamp = new Date()
    .toISOString()
    .replaceAll(':', '')
    .replace(/\.\d+Z$/, 'Z')
  const moved = `${state.dbPath}.corrupt-${stamp}`
  await renameWithRetry(state.dbPath, moved)
  for (const suffix of ['-wal', '-shm']) {
    if ((await lstatOrNull(`${state.dbPath}${suffix}`)) !== null) {
      await renameWithRetry(`${state.dbPath}${suffix}`, `${moved}${suffix}`).catch(() => {})
    }
  }
  await fs.writeFile(`${moved}.reason`, `${reason}\n`, 'utf8').catch(() => {})
  return moved
}

function refresh(state, options = {}) {
  const next = state.refreshChain.then(() => runRefresh(state, options))
  state.refreshChain = next.catch(() => {})
  return next
}

async function runRefresh(state, options = {}) {
  assertOpen(state)
  const full =
    options.full === true ||
    state.lastFullVerify === 0 ||
    Date.now() - state.lastFullVerify >= state.fullVerifyIntervalMs
  state.scanning = true
  try {
    const summary = await scanInto(state, {
      full,
      force: options.full === true || options.rebuild === true,
    })
    state.lastFullVerify = Date.now()
    state.ready = true
    state.stale = false
    state.completeScan =
      !summary.truncated &&
      !state.skipped.depth &&
      !state.skipped.large &&
      !state.skipped.symlink &&
      !state.skipped.other
    state.lastError = null
    state.reason = state.degraded ? state.reason : null
    state.lastScan = new Date().toISOString()
    state.db
      .prepare("INSERT OR REPLACE INTO kv(key, value) VALUES ('last_scan', ?)")
      .run(state.lastScan)
    return { ok: true, ...summary }
  } catch (error) {
    state.stale = true
    const code = error instanceof IndexError ? error.code : 'refresh-failed'
    state.lastError = `${code}: ${error.message}`
    state.reason = state.lastError
    if (error instanceof IndexError) throw error
    fail(code, `the index refresh failed: ${error.message}`, { cause: error })
  } finally {
    state.scanning = false
  }
}

async function scanInto(state, { full, force }) {
  const { files, skipped, truncated } = await listCandidateFiles(state)
  const summary = {
    full,
    scanned: files.length,
    added: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
    skippedLarge: 0,
    truncated,
  }
  state.skipped = skipped
  const existing = new Map(
    state.db
      .prepare(
        `SELECT n.path, n.mtime, n.size, n.hash, a.hash AS areaHash FROM notes n
        LEFT JOIN note_areas a ON a.path=n.path`,
      )
      .all()
      .map((r) => [
        r.path,
        {
          mtime: Number(r.mtime),
          size: Number(r.size),
          hash: r.hash,
          needsArea: r.hash !== r.areaHash,
        },
      ]),
  )
  if (Math.max(files.length, existing.size) >= OWNER_INDEX_THRESHOLD) ensureOwnerIndexes(state)
  const reparseLinks =
    state.db.prepare("SELECT value FROM kv WHERE key = 'link_parser_version'").get()?.value !==
    LINK_PARSER_VERSION
  const context = state.contextScan
    ? await contextRefresh(state, files, existing, force || reparseLinks)
    : null
  const seen = new Set()
  let sinceYield = 0
  for (const relative of files) {
    sinceYield = await tick(state, sinceYield)
    if (context?.unchanged.has(relative) && !existing.get(relative)?.needsArea) {
      seen.add(relative)
      summary.unchanged++
      continue
    }
    let absolute
    try {
      absolute = await resolveVaultFile(state.vaultRoot, relative)
    } catch {
      skipped.symlink += 1
      continue
    }
    let stats
    try {
      stats = await state.io.stat(absolute, { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT') continue
      fail('scan-failed', `cannot stat ${relative}: ${error.code ?? error.message}`, {
        cause: error,
      })
    }
    if (!stats.isFile()) continue
    if (stats.size > BigInt(state.maxFileBytes)) {
      summary.skippedLarge += 1
      skipped.large += 1
      continue
    }
    seen.add(relative)
    const prior = existing.get(relative) ?? null
    const mtime = mtimeMicros(stats)
    const size = Number(stats.size)
    if (
      !context &&
      prior &&
      !full &&
      !reparseLinks &&
      prior.size === size &&
      prior.mtime === mtime
    ) {
      summary.unchanged += 1
      continue
    }
    let bytes
    try {
      bytes = await state.io.readFile(absolute)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      fail('scan-failed', `cannot read ${relative}: ${error.code ?? error.message}`, {
        cause: error,
      })
    }
    const hash = sha256Hex(bytes)
    context?.remember(stats, hash)
    if (prior && prior.hash === hash && !reparseLinks) {
      // Backfill older indexes from verified bytes, never ID-owned fm_kv.
      if (prior.needsArea) storeArea(state.db, relative, hash, parseNoteBytes(bytes).data)
      summary.unchanged += 1
      state.db
        .prepare('UPDATE notes SET mtime = ?, size = ? WHERE path = ?')
        .run(mtime, size, relative)
      continue
    }
    storeRecord(state, parseNoteRecord(relative, bytes, { mtime, size, hash }))
    summary[prior === null ? 'added' : 'updated'] += 1
  }
  if (existing.size > 0 && !truncated) {
    for (const relative of existing.keys()) {
      if (seen.has(relative)) continue
      dropRecord(state, relative)
      summary.removed += 1
    }
  }
  state.noteCount = state.db.prepare('SELECT count(*) AS c FROM notes').get().c
  if (!context || reparseLinks || summary.added || summary.updated || summary.removed || force)
    resolveLinks(state)
  if (!truncated) {
    context?.save()
    state.db
      .prepare("INSERT OR REPLACE INTO kv(key,value) VALUES ('link_parser_version',?)")
      .run(LINK_PARSER_VERSION)
  }
  return summary
}

async function tick(state, sinceYield) {
  if (sinceYield + 1 < state.batchSize) return sinceYield + 1
  await state.yieldToEventLoop()
  return 0
}

async function listCandidateFiles(state) {
  const files = []
  const skipped = { large: 0, symlink: 0, internal: 0, depth: 0, other: 0 }
  let truncated = false
  let sinceYield = 0
  await walkVaultTree(state.vaultRoot, {
    readdir: state.io.readdir,
    sortEntries: (a, b) => String(a.name).localeCompare(String(b.name)),
    skipDotEntries: false,
    maxDepth: MAX_SCAN_DEPTH,
    onReadError: (directory, error) => {
      if (error.code === 'ENOENT') return 'continue'
      fail(
        'scan-failed',
        `cannot read vault directory ${directory || '.'}: ${error.code ?? error.message}`,
        {
          cause: error,
        },
      )
    },
    onEntry: async () => {
      sinceYield = await tick(state, sinceYield)
    },
    onSymlink: () => {
      skipped.symlink += 1
    },
    onNonFile: () => {
      skipped.other += 1
    },
    onDepthLimit: () => {
      skipped.depth += 1
    },
    onDirectory: ({ name }) => {
      if (name.startsWith('.') || name === 'pending' || name === 'node_modules') {
        skipped.internal += 1
        return 'skip'
      }
    },
    onFile: ({ relative }) => {
      if (!isIndexableRelativePath(relative)) {
        skipped.internal += 1
        return
      }
      files.push(relative)
      if (files.length >= MAX_SCAN_FILES) {
        truncated = true
        return 'stop'
      }
    },
  })
  return { files, skipped, truncated }
}

/** Project only the supported retrieval fields of an already verified note. */
export function retrievalTextOf(data) {
  let value = data.retrieval
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return ''
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const parts = []
  for (const field of ['questions', 'aliases', 'keys_zh', 'keys_en', 'triggers']) {
    const entry = value[field]
    for (const text of Array.isArray(entry) ? entry : [entry]) {
      if (typeof text === 'string' && text.trim()) parts.push(text.trim())
    }
  }
  const chars = [...parts.join('\n')]
  return chars.length > RETRIEVAL_TEXT_MAX_CHARS
    ? chars.slice(0, RETRIEVAL_TEXT_MAX_CHARS).join('')
    : chars.join('')
}

function parseNoteRecord(relative, bytes, stamp) {
  const parsed = parseNoteBytes(bytes)
  const data = parsed.data ?? {}
  const directory = projectDirectoryOf(relative)
  const title = typeof data.title === 'string' ? data.title : null
  const body = parsed.body
  const retrieval = retrievalTextOf(data)
  return {
    path: relative,
    ...stamp,
    id: typeof data.id === 'string' ? data.id : null,
    type: typeof data.type === 'string' ? data.type : null,
    title,
    status: typeof data.status === 'string' ? data.status : null,
    project: typeof data.project === 'string' ? data.project : null,
    projectDir: directory?.dir ?? null,
    projectDirId8: directory?.id8 ?? null,
    updated: normalizeScalar(data.updated),
    source: typeof data.source === 'string' ? data.source : null,
    broken: parsed.parseError !== null,
    parseError: parsed.parseError,
    body,
    searchText: title === null ? body : `${title}\n${body}`,
    retrieval,
    tokens: [...indexText(title), ...indexText(body), ...indexText(retrieval)],
    tags: Array.isArray(data.tags) ? data.tags.filter((t) => typeof t === 'string') : [],
    fm: data,
    links: extractNoteLinks(body, data),
  }
}

function normalizeScalar(value) {
  if (value == null) return null
  if (value instanceof Date) {
    const pad = (n) => String(n).padStart(2, '0')
    return `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())}`
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return typeof value === 'string' ? value : null
}

function storeArea(db, path, hash, data) {
  db.prepare(
    'INSERT OR REPLACE INTO note_areas (path,hash,area,scope,share) VALUES (?,?,?,?,?)',
  ).run(
    path,
    hash,
    ...['mem_area', 'mem_scope', 'mem_share'].map((k) => normalizeScalar(data?.[k])),
  )
}

function clearDerivedRows(db, noteId) {
  db.prepare('DELETE FROM fm_kv WHERE note_id = ?').run(noteId)
  db.prepare('DELETE FROM tags WHERE note_id = ?').run(noteId)
  db.prepare('DELETE FROM links WHERE src_id = ?').run(noteId)
}

// One note, its FTS row and derived rows must appear together, including on
// cold start when independent hook processes scan the same files.
function withRows(db, change, begin = 'BEGIN IMMEDIATE') {
  if (db.isTransaction) return change()
  db.exec(begin)
  try {
    const result = change()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
function storeRecord(state, record) {
  withRows(state.db, () => upsertRecord(state, record))
}
function upsertRecord(state, record) {
  const db = state.db
  const prior = db
    .prepare('SELECT COALESCE(id,path) AS owner FROM notes WHERE path=?')
    .get(record.path)
  if (prior && prior.owner !== (record.id ?? record.path)) clearDerivedRows(db, prior.owner)
  db.prepare(
    `INSERT INTO notes (path, mtime, size, id, type, title, status, project, project_dir, project_id8, updated, source, hash, retrieval, broken)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET
       mtime = excluded.mtime, size = excluded.size, id = excluded.id, type = excluded.type,
       title = excluded.title, status = excluded.status, project = excluded.project,
       project_dir = excluded.project_dir, project_id8 = excluded.project_id8,
       updated = excluded.updated, source = excluded.source, hash = excluded.hash,
       retrieval = excluded.retrieval, broken = excluded.broken`,
  ).run(
    record.path,
    record.mtime,
    record.size,
    record.id,
    record.type,
    record.title,
    record.status,
    record.project,
    record.projectDir,
    record.projectDirId8,
    record.updated,
    record.source,
    record.hash,
    record.retrieval,
    record.broken ? 1 : 0,
  )
  const { rowid } = db.prepare('SELECT rowid FROM notes WHERE path = ?').get(record.path)
  db.prepare('DELETE FROM notes_fts WHERE rowid = ?').run(rowid)
  db.prepare('INSERT INTO notes_fts(rowid, title, body, tokens) VALUES (?, ?, ?, ?)').run(
    rowid,
    record.title ?? '',
    record.body,
    record.tokens.join(' '),
  )
  const noteId = record.id ?? record.path
  storeArea(db, record.path, record.hash, record.fm)
  clearDerivedRows(db, noteId)
  const insertFm = db.prepare('INSERT INTO fm_kv(note_id, key, value) VALUES (?, ?, ?)')
  for (const key of ['created', 'status', 'mem_area', 'mem_scope', 'mem_share']) {
    if (!Object.hasOwn(record.fm, key)) continue
    const value = normalizeScalar(record.fm[key])
    if (value !== null) insertFm.run(noteId, key, value)
  }
  const insertTag = db.prepare('INSERT INTO tags(note_id, tag) VALUES (?, ?)')
  for (const tag of record.tags) insertTag.run(noteId, tag)
  const insertLink = db.prepare(
    'INSERT INTO links(src_id, target, resolved_id) VALUES (?, ?, NULL)',
  )
  for (const target of record.links) insertLink.run(noteId, target)
}

function dropRecord(state, relative) {
  withRows(state.db, () => deleteRecord(state, relative))
}
function deleteRecord(state, relative) {
  const db = state.db
  const row = db.prepare('SELECT rowid, id FROM notes WHERE path = ?').get(relative)
  if (!row) return
  db.prepare('DELETE FROM notes_fts WHERE rowid = ?').run(row.rowid)
  db.prepare('DELETE FROM notes WHERE path = ?').run(relative)
  db.prepare('DELETE FROM note_areas WHERE path = ?').run(relative)
  clearDerivedRows(db, row.id ?? relative)
  state.noteCount -= 1
}

function resolveLinks({ db }) {
  if (!db.prepare('SELECT 1 FROM links LIMIT 1').get()) return
  withRows(db, () => {
    db.prepare('UPDATE links SET resolved_id = NULL').run()
    const rows = db.prepare('SELECT src_id, target FROM links').all()
    const notes = db.prepare('SELECT path, id, title, project, project_id8 FROM notes').all()
    const bySrcId = new Map(notes.map((note) => [note.id ?? note.path, note]))
    const resolve = createLinkResolver(notes)
    const update = db.prepare('UPDATE links SET resolved_id = ? WHERE src_id = ? AND target = ?')
    for (const row of rows) {
      const source = bySrcId.get(row.src_id)
      if (!source) continue
      const resolved = resolve(source, String(row.target))
      if (resolved) update.run(resolved.id ?? resolved.path, row.src_id, String(row.target))
    }
  })
}

/** Apply identical scalar checks before index lookup or direct hybrid ranking. */
export function validateSearch(query, limit, optional = {}) {
  if (typeof query !== 'string' || !query.trim())
    throw new RangeError('query must be a non-blank string')
  for (const [k, v] of Object.entries(optional)) {
    if (v != null && (typeof v !== 'string' || !v.trim())) {
      throw new RangeError(`${k} must be null or a non-blank string`)
    }
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new RangeError(`limit must be an integer between 1 and ${MAX_LIMIT}`)
  }
}

async function search(state, options = {}) {
  assertSyncReady(state)
  const { query } = options
  const limit = options.limit ?? DEFAULT_LIMIT
  validateSearch(query, limit)
  const filters = options.filters ?? { kind: 'all', excludeStatuses: [], type: null }
  const signal = options.signal ?? null
  if (signal?.aborted) fail('aborted', 'the search was cancelled before it started')
  const base = planQuery(query)
  const plan =
    filters.contextEvidence && !filters.automaticRecall ? planContextQuery(base, query) : base
  const focusBody = options.focusBody && plan.tokens.length > 1
  plan.display = new Map()
  const windowSize = Math.min(MAX_CANDIDATES, Math.max(MIN_CANDIDATES, limit * CANDIDATE_FACTOR))
  if (signal?.aborted) fail('aborted', 'the search was cancelled')
  const load = plan.branch === 'tokens' ? sqliteTokenSource : sqliteSubstringSource
  const source = load(state, { plan, filters, windowSize })
  const accepted = []
  const verify = async (rows) => {
    for (let offset = 0; offset < rows.length; offset += VERIFY_CONCURRENCY) {
      const batch = rows.slice(offset, offset + VERIFY_CONCURRENCY)
      const verified = await Promise.all(batch.map((c) => verifyCandidate(state, c, plan, filters)))
      if (signal?.aborted) fail('aborted', 'the search was cancelled')
      accepted.push(...verified.filter(Boolean))
    }
  }
  await verify(source.rows)
  // A highly repetitive sibling can consume every slot before verification.
  // Preserve the first pass for fresh edits, then fill from a bounded narrower
  // page. Every new candidate still goes through exactly the same source gate.
  if (source.reason && filters.contextGate && filters.area && accepted.length < limit) {
    const prior = new Set(source.rows.map((row) => row.path))
    const extra = load(state, { plan, filters: { ...filters, narrow: true }, windowSize })
    source.examined += extra.examined
    await verify(extra.rows.filter((row) => !prior.has(row.path)))
  }
  accepted.sort(
    (a, b) =>
      b.score - a.score ||
      b.signals.relevance - a.signals.relevance ||
      Number(b.signals.context === 'here') - Number(a.signals.context === 'here') ||
      comparePath(a.path, b.path),
  )
  let candidates = accepted
  let sourceStatus = false
  if (filters.status != null && accepted.length > 0) {
    const statuses = await statusesForPaths(
      state,
      accepted.map((h) => h.path),
      { fresh: true },
    )
    candidates = accepted.filter((h) => statuses.get(h.path) === filters.status)
    sourceStatus = candidates.length !== accepted.length
  }
  const hits = candidates.slice(0, limit)
  for (const hit of hits) completeHit(hit, plan.display.get(hit), plan, filters, focusBody)
  const truncationReason = source.reason ?? (sourceStatus ? 'source-status' : null)
  const meta = {
    truncated: truncationReason !== null,
    truncationReason,
    candidateWindow: windowSize,
    rowsExamined: source.examined,
    candidatesScored: candidates.length,
  }
  state.lastSearch = { query, limit, backend: state.backend, ...meta }
  return Object.defineProperties(
    hits,
    Object.fromEntries(Object.entries(meta).map(([k, value]) => [k, { value, enumerable: false }])),
  )
}

function comparePath(left, right) {
  if (left === right) return 0
  let i = 0
  let j = 0
  while (i < left.length && j < right.length) {
    const a = left.codePointAt(i)
    const b = right.codePointAt(j)
    if (a !== b) return a < b ? -1 : 1
    i += a > 0xffff ? 2 : 1
    j += b > 0xffff ? 2 : 1
  }
  return left.length - i - (right.length - j)
}

async function candidateNotes(state, filters = {}, keysOnly = false, paths, signal) {
  assertSyncReady(state)
  const where = []
  const params = []
  applySqlFilters(filters, where, params)
  if (paths) {
    if (!paths.length) return []
    // Use one bound parameter even when a cold sync needs many documents.
    where.push('n.path IN (SELECT value FROM json_each(?))')
    params.push(JSON.stringify(paths))
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : ''
  if (keysOnly)
    return state.db.prepare(`SELECT n.path, n.hash FROM notes n ${clause}`).all(...params)
  // Derived tag rows are keyed by optional IDs that can collide across
  // projects. Load every provider field from the same verified file instead.
  const keys = state.db
    .prepare(`SELECT n.path, n.hash FROM notes n ${clause}ORDER BY n.path ASC`)
    .all(...params)
  const load = async ({ path, hash }) => {
    const note = await readNote(state.vaultRoot, path, null).catch(() => null)
    if (!note || note.hash !== hash) return null
    const { id, title, type, status, updated, projectId, body, tags, frontmatter } = note
    return {
      id,
      path,
      hash,
      title,
      type,
      status,
      updated,
      project: projectId,
      projectId,
      body,
      tags,
      retrieval: retrievalTextOf(frontmatter ?? {}),
    }
  }
  const rows = []
  for (let offset = 0; offset < keys.length; offset += VERIFY_CONCURRENCY) {
    signal?.throwIfAborted()
    const batch = keys.slice(offset, offset + VERIFY_CONCURRENCY)
    rows.push(...(await Promise.all(batch.map(load))).filter(Boolean))
  }
  return rows
}

async function graphSnapshot(state, filters = {}) {
  assertSyncReady(state)
  return withRows(state.db, () => graphRows(state, filters), 'BEGIN')
}

function graphRows(state, filters) {
  const { excludeStatuses: excluded, status } = filters
  const effective =
    !status && Array.isArray(excluded) && excluded.length
      ? { ...filters, excludeStatuses: [...new Set([...excluded, ...AUTOMATIC_EXCLUDED_STATUSES])] }
      : filters
  const where = []
  const params = []
  applySqlFilters(effective, where, params, { graph: true })
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')} ` : ''
  const nodes = state.db
    .prepare(
      `SELECT n.path, n.id, n.title, n.type, n.status, n.project, n.project_id8, n.updated, n.hash FROM notes n ${clause}ORDER BY n.path ASC`,
    )
    .all(...params)
    .map((r) => ({
      nodeId: r.id ?? r.path,
      path: r.path,
      hash: r.hash ?? null,
      title: r.title ?? null,
      type: r.type ?? null,
      status: r.status ?? null,
      projectDirId8: r.project_id8 ?? null,
      updated: r.updated ?? null,
    }))
  const allowed = new Set(nodes.map((n) => n.nodeId))
  // A tag or edge has no path. Either endpoint can collide outside the scope.
  const duplicates = state.db.prepare(
    'SELECT COALESCE(id,path) AS owner FROM notes GROUP BY 1 HAVING COUNT(*)>1',
  )
  for (const row of duplicates.iterate()) allowed.delete(row.owner)
  const links = state.db
    .prepare('SELECT src_id, resolved_id FROM links WHERE resolved_id IS NOT NULL')
    .all()
    .filter((l) => allowed.has(l.src_id) && allowed.has(l.resolved_id))
    .map((l) => ({ srcId: l.src_id, targetId: l.resolved_id }))
  const tags = state.db
    .prepare('SELECT note_id, tag FROM tags')
    .all()
    .filter((t) => allowed.has(t.note_id))
    .map((t) => ({ noteId: t.note_id, tag: t.tag }))
  return { nodes, links, tags }
}

export function tokenSourceStatement(filters = {}, cjk = false) {
  const where = []
  const params = []
  applySqlFilters(filters, where, params, { unindexed: true })
  return {
    sql: `
      SELECT ${NOTE_COLUMNS}, notes_fts.body AS body,
             bm25(notes_fts, ${(cjk ? [2, 0, 1] : BM25_WEIGHTS).join(', ')}) AS rank
      FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
      WHERE notes_fts MATCH ?${where.length > 0 ? ` AND ${where.join(' AND ')}` : ''}
      ORDER BY rank ASC, n.path ASC
      LIMIT ?
    `,
    params,
  }
}

function sqliteTokenSource(state, { plan, filters, windowSize }) {
  const statement = tokenSourceStatement(filters, plan.cjk)
  const match = buildMatchQuery(plan.tokens)
  const rows =
    match === null
      ? []
      : state.db.prepare(statement.sql).all(match, ...statement.params, windowSize + 1)
  return {
    rows: rows.slice(0, windowSize).map(toCandidate),
    examined: rows.length,
    reason: rows.length > windowSize ? `candidate-window:${windowSize}` : null,
  }
}

function sqliteSubstringSource(state, { plan, filters, windowSize }) {
  const needle = plan.needle.toLowerCase()
  const where = []
  const params = []
  applySqlFilters(filters, where, params)
  const filtersAnd = where.length > 0 ? `${where.join(' AND ')} AND ` : ''
  const pageSql = `SELECT ${NOTE_COLUMNS}, f.body AS body FROM notes n JOIN notes_fts f ON f.rowid = n.rowid WHERE ${filtersAnd}n.path > ? ORDER BY n.path ASC LIMIT ?`
  const probeSql = `SELECT n.path FROM notes n WHERE ${filtersAnd}n.path > ? ORDER BY n.path ASC LIMIT 1`
  const bound = state.scanBranchMaxRows
  const pageSize = state.scanBranchPageSize
  let lastPath = ''
  let examined = 0
  const rows = []
  while (examined < bound) {
    const room = Math.min(pageSize, bound - examined)
    const batch = state.db.prepare(pageSql).all(...params, lastPath, room)
    examined += batch.length
    for (const row of batch) {
      if (!`${row.title ?? ''}\n${row.body}`.toLowerCase().includes(needle)) continue
      if (rows.length === windowSize)
        return { rows, examined, reason: `candidate-window:${windowSize}` }
      rows.push(toCandidate(row))
    }
    if (batch.length < room) return { rows, examined, reason: null }
    lastPath = batch[batch.length - 1].path
  }
  const more = state.db.prepare(probeSql).get(...params, lastPath) !== undefined
  return { rows, examined, reason: more ? `substring-scan-bound:${bound}` : null }
}

function applySqlFilters(filters, where, params, { unindexed = false, graph = false } = {}) {
  const col = (name) => (unindexed ? `+n.${name}` : `n.${name}`)
  if (filters.automaticRecall) {
    where.push(
      "n.broken = 0 AND n.path NOT GLOB 'Projects/*/Daily/*' AND n.path NOT GLOB 'Projects/*/Inbox/*'",
    )
    // Keep navigation nodes for graph traversal without spending recall slots on them.
    if (!graph) where.push("n.path NOT GLOB '*/index.md' AND n.path NOT GLOB '*/_meta/hot.md'")
  }
  const project = col('project')
  const status = col('status')
  if (filters.contextGate) contextFilters(filters, where, params)
  if (filters.kind === 'global') {
    where.push(`(${col('path')} = ? OR ${col('path')} GLOB ?)`)
    params.push(GLOBAL_USER_PATH, `${METHOD_PREFIX}*`)
  }
  if (filters.kind === 'project') {
    where.push(`(${project} = ? OR (${project} IS NULL AND ${col('project_id8')} = ?))`)
    params.push(filters.projectId, filters.projectId8)
  }
  if (filters.filterProjectId != null) {
    where.push(`${project} = ?`)
    params.push(filters.filterProjectId)
  }
  if (Array.isArray(filters.excludeStatuses) && filters.excludeStatuses.length > 0) {
    where.push(
      `(${status} IS NULL OR ${status} NOT IN (${filters.excludeStatuses.map(() => '?').join(', ')}))`,
    )
    params.push(...filters.excludeStatuses)
  }
  if (filters.status != null) {
    where.push(`${status} = ?`)
    params.push(filters.status)
  }
  if (filters.type != null) {
    where.push(`${col('type')} = ?`)
    params.push(filters.type)
  }
}

function matchesCandidateFilters(record, filters) {
  if (
    filters.kind === 'global' &&
    !(record.path === GLOBAL_USER_PATH || record.path.startsWith(METHOD_PREFIX))
  ) {
    return false
  }
  if (filters.kind === 'project' && !eligibleForProject(record, filters)) return false
  if (filters.filterProjectId != null && record.project !== filters.filterProjectId) return false
  if (
    Array.isArray(filters.excludeStatuses) &&
    record.status !== null &&
    filters.excludeStatuses.includes(record.status)
  ) {
    return false
  }
  if (filters.status != null && record.status !== filters.status) return false
  if (filters.type != null && record.type !== filters.type) return false
  return true
}

const toCandidate = (row) => ({
  path: row.path,
  hash: row.hash,
  id: row.id,
  type: row.type,
  title: row.title,
  status: row.status,
  project: row.project,
  projectDir: row.project_dir,
  projectDirId8: row.project_id8,
  updated: row.updated,
  source: row.source,
  broken: row.broken === 1,
  body: row.body ?? '',
  retrieval: row.retrieval ?? '',
  rank: row.rank ?? null,
  matchedRatio: null,
})

async function verifyCandidate(state, candidate, plan, filters) {
  let absolute
  try {
    absolute = await resolveVaultFile(state.vaultRoot, candidate.path)
  } catch {
    dropRecord(state, candidate.path)
    return null
  }
  let stats
  try {
    stats = await state.io.stat(absolute, { bigint: true })
  } catch (error) {
    if (error.code === 'ENOENT') {
      dropRecord(state, candidate.path)
      return null
    }
    fail('read-failed', `cannot stat ${candidate.path}: ${error.code ?? error.message}`, {
      cause: error,
    })
  }
  if (!stats.isFile() || stats.size > BigInt(state.maxFileBytes)) {
    dropRecord(state, candidate.path)
    return null
  }
  let record = candidate
  let repaired = false
  const bytes = await state.io.readFile(absolute)
  const hash = sha256Hex(bytes)
  if (hash !== candidate.hash) {
    const fresh = parseNoteRecord(candidate.path, bytes, {
      hash,
      size: Number(stats.size),
      mtime: mtimeMicros(stats),
    })
    storeRecord(state, fresh)
    repaired = true
    const queryOk =
      plan.branch === 'tokens'
        ? plan.tokens.some((t) => fresh.tokens.includes(t))
        : fresh.searchText.toLowerCase().includes(plan.needle.toLowerCase())
    if (!queryOk || !matchesCandidateFilters(fresh, filters)) return null
    record = fresh
  }
  const hit = scoreCandidate(record, plan, repaired, plan.display ? state.backend : null)
  const { body, broken, retrieval } = record
  if (filters.contextGate) {
    const metadata = contextMetadata(state, hash, () => parseNoteBytes(bytes).data)
    if (metadata === undefined) return null
    const origin = await filters.contextGate(hit, metadata, body, bytes)
    if (!origin) return null
    hit.signals.context = origin
  }
  if (filters.automaticRecall) {
    if (broken) return null
    hit.signals.evidence = {
      digest: sha256Hex(body),
      reviewAfter: bytes.includes('review_after') ? parseNoteBytes(bytes).data?.review_after : null,
    }
  }
  // Only the ranked subset needs display text and exact hits. A direct focus lookup has no queue.
  if (plan.display) plan.display.set(hit, { body, retrieval })
  else completeHit(hit, record, plan, filters)
  return hit
}

function completeHit(hit, { body, retrieval }, { needle, tokens }, filters, focusBody = false) {
  const { title, signals } = hit
  const { recallFocus, focused } = filters
  // A scoped lookup already verified the full title. Its query has no body terms.
  const exact = focused && title === needle
  const localPrompt = filters.automaticRecall && ['here', 'ancestor'].includes(signals.context)
  // A clipped passage can omit the requested protocol or product name.
  // Keep just a boolean from the verified source. External references
  // still need evidence in the actual quote.
  if (filters.contextNames?.length && ['here', 'ancestor'].includes(signals.context))
    signals.sourceIdentifier = lexical.queryHits(filters.contextNames, title, body) > 0
  const evidenceTerms = filters.contextGate && !localPrompt ? [...new Set(tokens)] : tokens
  signals.tokenHits = exact
    ? evidenceTerms.length
    : lexical.queryHits(evidenceTerms, title, body, retrieval)
  const snippet = buildSnippet(title, body, [needle, ...tokens])
  hit.snippet = body.length > recall.EXCERPT_SCAN_UNITS ? detach(snippet) : snippet
  if (filters.automaticRecall) {
    if (!body?.trim()) hit.snippet = ''
    else if (body.length <= recall.MAX_SNIPPET_CHARS) hit.snippet = body
    else if (recallFocus)
      hit.snippet = recall.focusSnippet(body, recallFocus, hit.snippet, focused === true)
  }
  const { titleExact, titleContains, phraseContains, frontmatterBroken } = signals
  if (focusBody && !frontmatterBroken && !titleExact && !titleContains && !phraseContains) {
    // Only the verified area that produced the original evidence may opt in.
    // The hook sees a projection without the directory or the full source.
    const complete =
      localPrompt &&
      signals.context === 'here' &&
      !recallFocus &&
      signals.verifiedSource &&
      ['active', 'accepted'].includes(hit.status) &&
      ['doc', 'decision', 'convention', 'gotcha', 'glossary'].includes(hit.type)
    recall.prepareExcerpt(hit, body, tokens, complete ? finishQuote : null)
    if (filters.contextEvidence && !filters.automaticRecall)
      hit.snippet = refineCjkExcerpt(hit, body, tokens, hit.snippet)
  }
}

function scoreCandidate(record, { needle: raw, branch }, repaired, backend) {
  const title = record.title ?? ''
  const body = record.body ?? ''
  const needle = raw.toLowerCase()
  const titleLower = title.toLowerCase()
  const titleExact = title.length > 0 && titleLower === needle
  const titleContains = !titleExact && title.length > 0 && titleLower.includes(needle)
  const phraseContains = needle.length > 0 && body.toLowerCase().includes(needle)
  const stamp = typeof record.updated === 'string' ? Date.parse(`${record.updated}T00:00:00Z`) : NaN
  const {
    weight: typeWeight,
    freshness,
    relevance,
    score,
  } = blood('score', {
    kind: record.type ?? '',
    age: Number.isFinite(stamp) ? (Date.now() - stamp) / 86400000 : null,
    exact: titleExact,
    contains: titleContains,
    phrase: phraseContains,
    rank: record.rank ?? null,
    ratio: record.matchedRatio ?? 0,
  })
  return {
    path: record.path,
    title: record.title,
    type: record.type,
    status: record.status,
    id: record.id,
    projectId: record.project,
    projectDirId8: record.projectDirId8,
    updated: record.updated,
    source: record.source,
    hash: record.hash,
    snippet: null,
    score,
    backend,
    signals: {
      relevance,
      bm25: record.rank ?? null,
      matchedBy: branch,
      tokenHits: 0,
      titleExact,
      titleContains,
      phraseContains,
      substringMatch: branch === 'substring',
      typeWeight,
      freshness,
      history: record.status !== null && SUPERSEDED_STATUSES.includes(record.status),
      frontmatterBroken: record.broken === true,
      repaired,
      verifiedSource: true,
    },
  }
}

// Copy by UTF-16 code units even when a boundary split a surrogate pair.
const detach = (text) => Buffer.from(text, 'utf16le').toString('utf16le')

function buildSnippet(title, body, needles) {
  const text = flatSource([title, body].join('\n')).trim()
  const folded = text.toLowerCase()
  for (const needle of needles) {
    if (typeof needle !== 'string' || !needle) continue
    const index = folded.indexOf(needle.toLowerCase())
    if (index < 0) continue
    const start = Math.max(0, index - SNIPPET_RADIUS)
    const end = Math.min(text.length, index + needle.length + SNIPPET_RADIUS)
    return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
  }
  return text.slice(0, SNIPPET_RADIUS * 2)
}

async function waitReady(state, signal, timeoutMs = DEFAULT_READY_TIMEOUT_MS) {
  if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('timeoutMs must be a non-negative number')
  }
  const unavailable = (reason) => ({ ready: false, reason, backend: state.backend })
  const waiting = () => ({ ...unavailable('index-not-ready'), scanning: state.scanning })
  const settle = () => {
    if (state.ready) return { ready: true, backend: state.backend, notes: state.noteCount }
    if (state.closed) return unavailable('closed')
    const error = state.initialError
    return error ? unavailable(`${error.code}: ${error.message}`) : waiting()
  }
  if (state.ready || state.closed || state.initialError !== null) return settle()
  if (signal?.aborted) return unavailable('aborted')
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
    timer.unref?.()
  })
  let onAbort
  const aborted = new Promise((resolve) => {
    if (typeof signal?.addEventListener !== 'function') return
    onAbort = () => resolve('aborted')
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const outcome = await Promise.race([
    (state.initial ?? Promise.resolve()).then(() => 'settled'),
    timeout,
    aborted,
  ])
  clearTimeout(timer)
  if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  if (outcome === 'timeout') return waiting()
  if (outcome === 'aborted') return unavailable('aborted')
  return settle()
}

const status = (state) => ({
  backend: state.backend,
  requestedBackend: state.requestedBackend,
  degraded: state.degraded,
  reason: state.reason,
  ready: state.ready,
  scanning: state.scanning,
  stale: state.stale,
  closed: state.closed,
  lastError: state.lastError,
  lastScan: state.lastScan,
  lastFullVerify: state.lastFullVerify === 0 ? null : new Date(state.lastFullVerify).toISOString(),
  lastSearch: state.lastSearch === null ? null : { ...state.lastSearch },
  schemaVersion: INDEX_SCHEMA_VERSION,
  notes: state.noteCount,
  dbPath: state.dbPath,
  indexDir: state.indexDir,
  vaultRoot: state.vaultRoot,
  boundProjectId: state.boundProjectId,
  quarantined: [...state.quarantined],
  skipped: { ...state.skipped },
  fts: true,
})

async function close(state) {
  if (state.closed) return
  state.closed = true
  state.ready = false
  await state.refreshChain.catch(() => {})
  const db = state.db
  state.db = null
  closeDb(db)
}
