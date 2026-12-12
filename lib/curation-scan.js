import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { compileIgnoreGlobs, matchesIgnoreGlob } from './config.js'
import {
  CurationStateError,
  SCAN_RECORD_SCHEMA,
  assertCurationInt,
  curationRecordDir,
  isPlainObject,
  readCurationCursor,
  readScanRecord,
  reqRange,
  requireCurationBinding,
  requireCurationDataRoot,
  requireProjectNotePath,
  requireProjectPathShape,
  stripLeadMarkdown,
  writeCurationCursor,
  writeScanRecord,
} from './curation-state.js'
import { parseNote } from './frontmatter.js'
import { fsyncDirectory } from './fs-atomic.js'
import { MAX_NOTE_BYTES, MAX_SCAN_DEPTH, isIndexableRelativePath, sha256Hex } from './index-db.js'
import { SAFETY_EXCLUSIONS } from './lint.js'
import {
  HISTORY_STATUSES,
  createVaultLinkResolver,
  localDate,
  noteLinkFindings,
  noteProvenance,
  noteProvenanceFinding,
  noteReviewFinding,
} from './note-health.js'
import { resolveVaultFile, resolveVaultRoot, splitRelativeVaultPath } from './paths.js'
import { canonicalJson } from './private-state.js'
import { withVaultLock } from './transaction.js'
import { walkVaultTree } from './vault-walk.js'

export const DEFAULT_MAX_NOTES = 256
export const DEFAULT_MAX_MS = 500
export const MAX_MANIFEST_FILES = 50_000
/** Maximum directory traversal depth shared with indexer. */
export const MAX_MANIFEST_DEPTH = MAX_SCAN_DEPTH
export const MAX_RESOLVER_FILES = 50_000
export const MAX_DESCRIPTION_CHARS = 160
export const MAX_ENTRY_TEXT_CHARS = 256
export const MAX_NOTE_FINDINGS = 128
export const MAX_NOTE_FINDING_BYTES = 48 * 1024
const CACHE_CHECK_BATCH = 8
const RECORD_WRITE_ERRS = new Set([
  'EACCES',
  'EPERM',
  'EROFS',
  'ENOSPC',
  'EDQUOT',
  'EIO',
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'EEXIST',
  'EMFILE',
  'ENFILE',
  'ENAMETOOLONG',
  'EBUSY',
])
const boundedText = (v) => (typeof v === 'string' ? v.slice(0, MAX_ENTRY_TEXT_CHARS) : null)
const rawStr = (v) => (typeof v === 'string' ? v : null)
const finding = (kind, severity, path, message, extra) => ({
  kind,
  severity,
  path,
  ...extra,
  message,
})
const isRecordWriteErr = (e) =>
  e instanceof CurationStateError || (e instanceof Error && RECORD_WRITE_ERRS.has(e.code))

function describeBody(body) {
  for (const line of String(body ?? '').split('\n')) {
    const text = stripLeadMarkdown(line)
    if (text !== '') return text.slice(0, MAX_DESCRIPTION_CHARS)
  }
  return ''
}

function reviewFinding(path, data, today) {
  const due = noteReviewFinding(data, today)
  return due && { ...due, path, message: `${path} was due for review on ${due.reviewAfter}` }
}

/** Pure inspection of one already-read note, returning its navigation entry and per-note findings. @param {{binding: object, path: string, note: {hasFrontmatter: boolean, data: object|null, body: string}, hash: string, now?: Date, resolves?: Function|null}} input @returns {{entry: object, findings: object[]}} */
export function inspectCurationNote(input) {
  const { binding, path, note, hash, now = new Date(), resolves = null } = input
  const project = requireCurationBinding(binding)
  requireProjectPathShape(project, path)
  reqRange(isPlainObject(note), 'inspectCurationNote needs the object parseNote() returned')
  reqRange(
    typeof hash === 'string' && hash !== '',
    'inspectCurationNote needs the sha256 of the bytes it was handed',
  )
  const data = note.data ?? {},
    body = typeof note.body === 'string' ? note.body : ''
  const findings = []
  const due = reviewFinding(path, data, localDate(now))
  if (due !== null) findings.push(due)
  const prov = noteProvenanceFinding(data, project.projectId)
  if (prov !== null)
    findings.push({
      ...prov,
      path,
      message: `${path} declares trust:agent but has no ${prov.missing.join(', ')} provenance`,
    })
  for (const link of noteLinkFindings(body, path, resolves)) {
    findings.push({
      ...link,
      severity: 'warn',
      path,
      message: `${path} links to [[${link.target}]], which does not exist in this vault`,
    })
  }
  const titleFold =
    typeof data.title === 'string' ? data.title.trim().replace(/\s+/gu, ' ').toLowerCase() : null
  const entry = {
    path,
    hash,
    id: boundedText(data.id),
    type: boundedText(data.type),
    title: boundedText(data.title),
    status: boundedText(data.status),
    project: boundedText(data.project),
    reviewAfter: boundedText(data.review_after),
    supersedes: boundedText(data.supersedes),
    supersededBy: boundedText(data.superseded_by),
    description: describeBody(body),
    nearKey: sha256Hex(
      canonicalJson({ project: rawStr(data.project), type: rawStr(data.type), title: titleFold }),
    ),
    exactKey: sha256Hex(
      canonicalJson({
        project: rawStr(data.project),
        type: rawStr(data.type),
        title: rawStr(data.title),
        body,
        provenance: noteProvenance(data),
      }),
    ),
  }
  return { entry, findings }
}

function createManifestLinkResolver({ files }, relativeDir) {
  if (files === null) return () => true
  const resolveVaultLink = createVaultLinkResolver(files),
    prefix = `${relativeDir}/`
  const names = new Set(
    files.map((p) =>
      p
        .slice(p.lastIndexOf('/') + 1)
        .replace(/\.md$/iu, '')
        .toLowerCase(),
    ),
  )
  return (target, notePath) => {
    if (resolveVaultLink(target, notePath)) return true
    const bare = target.replace(/\.md$/iu, '').replace(/^\.\//, '')
    if (bare.includes('/') && !bare.startsWith(prefix)) return true
    const name = bare.slice(bare.lastIndexOf('/') + 1)
    return name.includes('.') || (name !== '' && names.has(name.toLowerCase()))
  }
}

async function walkManifest(
  vaultRoot,
  relativeDir,
  { matchers, home, maxFiles, maxManifestFiles, deadline },
) {
  if (deadline())
    return {
      paths: [],
      files: null,
      truncated: false,
      denied: false,
      filesFull: false,
      deadline: true,
    }
  await resolveVaultFile(vaultRoot, relativeDir, { home })
  const paths = [],
    files = []
  let denied = false,
    manifestFull = false,
    filesFull = false
  const { stopped } = await walkVaultTree(vaultRoot, {
    startDir: relativeDir,
    maxDepth: MAX_MANIFEST_DEPTH,
    shouldStop: deadline,
    shouldExclude: (r) => matchesIgnoreGlob(r, matchers),
    onReadError: (_r, e) => {
      if (e.code !== 'ENOENT') denied = true
      return 'continue'
    },
    onFile: ({ relative: r }) => {
      if (!filesFull && files.length >= maxFiles) filesFull = true
      if (!filesFull) files.push(r)
      if (!isIndexableRelativePath(r)) return
      if (paths.length >= maxManifestFiles) {
        manifestFull = true
        return 'stop'
      }
      paths.push(r)
    },
  })
  paths.sort()
  if (stopped)
    return { paths, files: null, truncated: manifestFull, denied, filesFull, deadline: true }
  files.sort()
  let rootNames = null,
    rootDenied = false
  try {
    rootNames = (await fs.readdir(vaultRoot, { withFileTypes: true }))
      .filter(
        (c) =>
          !c.name.startsWith('.') &&
          !matchesIgnoreGlob(c.name, matchers) &&
          !c.isSymbolicLink() &&
          c.isFile(),
      )
      .map((c) => c.name)
      .sort()
  } catch (e) {
    rootDenied = e.code !== 'ENOENT'
  }
  return {
    paths,
    files: denied || filesFull || rootNames === null ? null : [...files, ...rootNames].sort(),
    truncated: manifestFull,
    denied: denied || rootDenied,
    filesFull,
    deadline: false,
  }
}

async function inspectPath({ absolute, path, binding, now, resolves }) {
  let stats
  const fail = (reason, message, extra = {}) => ({
    status: 'unexamined',
    hash: extra.hash ?? null,
    size: extra.size ?? null,
    mtimeMs: stats?.mtimeMs,
    ctimeMs: stats?.ctimeMs,
    reason,
    entry: null,
    findings: [
      finding(
        'unexamined',
        reason === 'oversize' || reason === 'missing' ? 'info' : 'warn',
        path,
        message,
        { reason },
      ),
    ],
  })
  try {
    stats = await fs.lstat(absolute)
  } catch (e) {
    return e.code === 'ENOENT'
      ? fail('missing', `${path} is no longer in the vault`)
      : fail('unreadable', `cannot read ${path}: ${e.code ?? e.message}`)
  }
  if (!stats.isFile() || stats.isSymbolicLink())
    return fail('unreadable', `${path} is not a regular file`)
  if (stats.size > MAX_NOTE_BYTES)
    return fail('oversize', `${path} is larger than the ${MAX_NOTE_BYTES}-byte note bound`, {
      size: stats.size,
    })
  let bytes
  try {
    bytes = await fs.readFile(absolute)
  } catch (e) {
    return fail('unreadable', `cannot read ${path}: ${e.code ?? e.message}`, { size: stats.size })
  }
  const hash = sha256Hex(bytes)
  try {
    return {
      status: 'ok',
      hash,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      reason: null,
      ...inspectCurationNote({ binding, path, note: parseNote(bytes), hash, now, resolves }),
    }
  } catch (e) {
    return fail('frontmatter', `cannot parse ${path}: ${e.code ?? e.message}`, {
      hash,
      size: stats.size,
    })
  }
}

function groupEntries(entries) {
  const byExact = new Map(),
    byTitle = new Map()
  for (const e of entries) {
    if (HISTORY_STATUSES.includes(e.status) || e.type === null || e.title === null) continue
    let ex = byExact.get(e.exactKey)
    if (!ex) byExact.set(e.exactKey, (ex = []))
    ex.push(e)
    if (typeof e.nearKey !== 'string') continue
    let ti = byTitle.get(e.nearKey)
    if (!ti) byTitle.set(e.nearKey, (ti = []))
    ti.push(e)
  }
  const exactGroups = [...byExact.entries()]
    .filter(([, m]) => m.length >= 2)
    .map(([key, m]) => {
      const paths = m.map((e) => e.path).sort()
      return { key, paths, count: paths.length, type: m[0].type, title: m[0].title, id: m[0].id }
    })
    .sort((l, r) => (l.paths[0] < r.paths[0] ? -1 : 1))
  const findings = []
  for (const members of byTitle.values()) {
    const witnesses = new Map()
    for (const e of members) if (!witnesses.has(e.exactKey)) witnesses.set(e.exactKey, e.path)
    if (witnesses.size < 2) continue
    const paths = [...witnesses.values()].sort()
    findings.push(
      finding(
        'near-duplicate',
        'warn',
        paths[0],
        `${paths.length} notes share the title "${members[0].title}" without being exact duplicates: ${paths.join(', ')}`,
        { paths, title: members[0].title },
      ),
    )
  }
  return { exactGroups, findings: findings.sort((l, r) => (l.path < r.path ? -1 : 1)) }
}

function boundedFindings(p, src, total = src.length) {
  const kept = []
  let bytes = 0
  for (const f of src) {
    const sz = Buffer.byteLength(JSON.stringify(f), 'utf8')
    if (kept.length >= MAX_NOTE_FINDINGS || bytes + sz > MAX_NOTE_FINDING_BYTES) break
    bytes += sz
    kept.push(f)
  }
  if (kept.length < total)
    kept.push(
      finding(
        'findings-truncated',
        'info',
        p,
        `${p} has ${total} findings; only the first ${kept.length} are recorded`,
      ),
    )
  return kept
}

// A review date can pass while every source byte and timestamp stays unchanged.
function currentFindings(record, today) {
  const { entry, findings, path } = record
  if (!entry?.reviewAfter) return findings
  const due = reviewFinding(path, { review_after: entry.reviewAfter, status: entry.status }, today)
  const wasDue = findings.some((f) => f.kind === 'expired-review')
  if (wasDue === (due !== null)) return findings
  const other = findings.filter(
    (f) => f.kind !== 'expired-review' && f.kind !== 'findings-truncated',
  )
  if (due) other.unshift(due)
  return boundedFindings(path, other, record.findingsTotal + (due ? 1 : -1))
}

// The manifest supplies the path. Resolve each parent once per pass and lstat the
// leaf without following links. Only inspectAndSave may open a source for reading.
async function sourceUnchanged(ctx, path, record) {
  if (record.mtimeMs === null || record.ctimeMs === null) return false
  const parts = splitRelativeVaultPath(path)
  const name = parts.pop()
  const parent = parts.join('/')
  if (!ctx.parents.has(parent)) {
    ctx.parents.set(parent, resolveVaultFile(ctx.vaultRoot, parent, { home: ctx.home }))
  }
  const stats = await fs.lstat(join(await ctx.parents.get(parent), name)).catch(() => null)
  return (
    stats?.isFile() &&
    stats.size === record.size &&
    stats.mtimeMs === record.mtimeMs &&
    stats.ctimeMs === record.ctimeMs
  )
}

// Only bounded cache and metadata reads run in parallel. The main loop spends
// the source-read budget and records results in deterministic manifest order.
async function checkCachedSources(ctx, paths) {
  await Promise.all(
    paths.map(async (path) => {
      const { record } = await loadCachedRecord(ctx.records, ctx.dataRoot, ctx.projectId, path)
      if (record && !(await sourceUnchanged(ctx, path, record)))
        ctx.records.set(path, { record: null, problem: null })
    }),
  )
}

async function loadCachedRecord(cache, dataRoot, projectId, p) {
  if (cache.has(p)) return cache.get(p)
  let val
  try {
    const rec = await readScanRecord(dataRoot, projectId, p)
    val =
      rec?.status === 'ok' && typeof rec.entry?.nearKey !== 'string'
        ? { record: null, problem: 'record-invalid' }
        : { record: rec, problem: null }
  } catch (error) {
    if (!(error instanceof CurationStateError)) throw error
    val = { record: null, problem: error.code }
  }
  cache.set(p, val)
  return val
}

const noteProblem = (out, p, problem) =>
  out.push(
    finding(
      'record-unreadable',
      'info',
      p,
      `the scan record of ${p} could not be used (${problem}) and the note is inspected again`,
    ),
  )

async function writeDegradedRecord(dataRoot, projectId, payload, error, cache) {
  const p = payload.path,
    reason = `record-${error.code}`
  const degraded = {
    ...payload,
    status: 'unexamined',
    reason,
    findingsTotal: 1,
    entry: null,
    findings: [
      finding(
        'unexamined',
        'warn',
        p,
        `${p} could not be recorded (${error.code}); it is unexamined rather than counted as current`,
        { reason },
      ),
    ],
  }
  try {
    const record = await writeScanRecord(dataRoot, projectId, degraded)
    cache.set(p, { record, problem: null })
    return record
  } catch (second) {
    if (!isRecordWriteErr(second)) throw second
    const marker = `record-${typeof second?.code === 'string' && second.code !== '' ? second.code : 'unwritable'}`
    degraded.reason = degraded.findings[0].reason = marker
    degraded.findings[0].message = `${p} could not be recorded (${marker}) and is not counted as covered; it is unexamined`
    cache.set(p, { record: degraded, problem: marker })
    return degraded
  }
}

async function inspectAndSave(ctx, p) {
  const checked = await inspectPath({
    absolute: await resolveVaultFile(ctx.vaultRoot, p, { home: ctx.home }),
    path: p,
    binding: ctx.binding,
    now: ctx.now,
    resolves: ctx.resolves,
  })
  const payload = {
    version: SCAN_RECORD_SCHEMA,
    projectId: ctx.projectId,
    path: p,
    hash: checked.hash,
    size: checked.size,
    mtimeMs: checked.mtimeMs,
    ctimeMs: checked.ctimeMs,
    status: checked.status,
    reason: checked.reason,
    inspectedAt: ctx.now.toISOString(),
    findings: boundedFindings(p, checked.findings),
    findingsTotal: checked.findings.length,
    entry: checked.entry,
  }
  try {
    const record = await writeScanRecord(ctx.dataRoot, ctx.projectId, payload)
    ctx.records.set(p, { record, problem: null })
    return record
  } catch (error) {
    if (!isRecordWriteErr(error)) throw error
    return writeDegradedRecord(ctx.dataRoot, ctx.projectId, payload, error, ctx.records)
  }
}

async function updateCursorLocked(ctx, afterPath, covered, fingerprint, cursor) {
  const { manifest, projectId, now, binding, dataRoot, home } = ctx
  const nextAfter =
    covered && manifest.paths.length > 0 ? manifest.paths[manifest.paths.length - 1] : afterPath
  const next = {
    version: 1,
    projectId,
    afterPath: nextAfter,
    ...(!covered && ctx.resumeCheck ? { resumeCheck: ctx.resumeCheck } : {}),
    scannedAt: now.toISOString(),
    manifestFingerprint: fingerprint,
  }
  return withVaultLock(
    binding,
    async () => {
      let current = null
      try {
        current = await readCurationCursor(dataRoot, projectId)
      } catch (error) {
        if (!(error instanceof CurationStateError)) throw error
      }
      if (
        current !== null &&
        current.manifestFingerprint !== fingerprint &&
        JSON.stringify(current) !== JSON.stringify(cursor)
      )
        return current
      const pos = (a) => (a === null ? -1 : manifest.paths.indexOf(a))
      const pickCurrent =
        current !== null &&
        current.manifestFingerprint === next.manifestFingerprint &&
        (pos(current.afterPath) > pos(next.afterPath) ||
          (pos(current.afterPath) === pos(next.afterPath) && current.scannedAt > next.scannedAt))
      return writeCurationCursor(dataRoot, projectId, pickCurrent ? current : next)
    },
    { dataRoot, home },
  )
}

/** Inspect one bound project within note-count and wall-clock bounds. @param {object} binding @param {object} [options] @returns {Promise<object>} */
export async function scanCuration(binding, options = {}) {
  const {
    dataRoot,
    maxNotes = DEFAULT_MAX_NOTES,
    maxMs = DEFAULT_MAX_MS,
    maxFiles = MAX_RESOLVER_FILES,
    maxManifestFiles = MAX_MANIFEST_FILES,
    changedPaths = null,
    ignoreGlobs = [],
    home,
    now = new Date(),
    clock = Date.now,
  } = options
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  assertCurationInt(maxNotes, 1, 'maxNotes must be a positive integer')
  assertCurationInt(maxMs, 0, 'maxMs must be a non-negative integer')
  assertCurationInt(maxFiles, 1, 'maxFiles must be a positive integer')
  assertCurationInt(maxManifestFiles, 1, 'maxManifestFiles must be a positive integer')
  const started = clock(),
    expired = () => clock() - started >= maxMs
  const matchers = compileIgnoreGlobs([...SAFETY_EXCLUSIONS, ...ignoreGlobs])
  const vaultRoot = (await resolveVaultRoot(project.vaultRoot, { home })).root
  const requested = changedPaths == null ? [] : [...new Set(changedPaths)]
  for (const p of requested) await requireProjectNotePath(project, p, { home })
  requested.sort()
  const fullPass = requested.length === 0
  const stateFindings = []
  let cursor = null
  try {
    cursor = await readCurationCursor(dataRoot, project.projectId)
  } catch (error) {
    if (!(error instanceof CurationStateError)) throw error
    stateFindings.push(
      finding(
        'cursor-invalid',
        'warn',
        null,
        `the stored curation cursor could not be trusted (${error.code}): ${error.message}; the backfill restarts from the first path`,
      ),
    )
  }
  const manifest = await walkManifest(vaultRoot, project.relativeDir, {
    matchers,
    home,
    maxFiles,
    maxManifestFiles,
    deadline: expired,
  })
  const fingerprint = sha256Hex(manifest.paths.map((p) => `${p}\n`).join(''))
  const resolves = createManifestLinkResolver(manifest, project.relativeDir)
  let truncated = manifest.truncated ? 'manifest-budget' : manifest.deadline ? 'time-budget' : null
  if (manifest.truncated)
    stateFindings.push(
      finding(
        'manifest-truncated',
        'warn',
        null,
        `the manifest walk stopped at its ${maxManifestFiles}-path budget, so no coverage was claimed for this pass`,
      ),
    )
  if (manifest.filesFull)
    stateFindings.push(
      finding(
        'resolver-truncated',
        'warn',
        null,
        `the link universe hit its ${maxFiles}-file bound, so no link was judged dead in this pass`,
      ),
    )
  if (manifest.denied)
    stateFindings.push(
      finding(
        'enumeration-failed',
        'warn',
        null,
        'a directory of this project could not be read, so this pass covered only part of it and claims no complete result',
      ),
    )
  const rawAfter = cursor?.afterPath ?? null
  const manifestMoved =
    !manifest.deadline &&
    fullPass &&
    rawAfter !== null &&
    cursor.manifestFingerprint !== fingerprint
  const afterPath = manifestMoved ? null : rawAfter
  const suffix = fullPass
    ? manifest.paths.filter((p) => afterPath === null || p > afterPath)
    : requested
  const prefix = fullPass && afterPath !== null ? manifest.paths.filter((p) => p <= afterPath) : []
  const start = prefix.indexOf(cursor?.resumeCheck)
  if (start > 0) prefix.push(...prefix.splice(0, start))
  const records = new Map(),
    ctx = {
      vaultRoot,
      binding,
      projectId: project.projectId,
      dataRoot,
      home,
      now,
      resolves,
      records,
      parents: new Map(),
      manifest,
    }
  const inspected = []
  let resumeAfter = afterPath
  // Finish the backfill first. Refresh stale prefix records in the same budget,
  // without moving the backfill cursor backwards to a repaired path.
  for (const [index, p] of [...suffix, ...prefix].entries()) {
    if (truncated !== null) break
    const offset = index - suffix.length
    if (offset >= 0) {
      ctx.resumeCheck = p
      if (offset % CACHE_CHECK_BATCH === 0 && !expired()) {
        await checkCachedSources(ctx, prefix.slice(offset, offset + CACHE_CHECK_BATCH))
      }
      if (expired()) {
        truncated = 'time-budget'
        break
      }
      const { record, problem } = records.get(p)
      if (problem !== null) noteProblem(stateFindings, p, problem)
      if (record !== null) continue
    }
    if (inspected.length >= maxNotes) {
      truncated = 'file-budget'
      break
    }
    if (expired()) {
      truncated = 'time-budget'
      break
    }
    inspected.push(await inspectAndSave(ctx, p))
    if (offset < 0) resumeAfter = p
  }
  if (inspected.length > 0) await fsyncDirectory(curationRecordDir(dataRoot, project.projectId))
  const scope = fullPass ? manifest.paths : requested,
    finishedScope = truncated === null,
    today = localDate(now)
  const scopeEntries = [],
    scopeFindings = []
  let coverageHole = false
  if (finishedScope) {
    for (const p of scope) {
      const { record, problem } = await loadCachedRecord(records, dataRoot, project.projectId, p)
      if (problem !== null) {
        noteProblem(stateFindings, p, problem)
        coverageHole = true
        if (record !== null) scopeFindings.push(...record.findings)
      } else if (record === null) coverageHole = true
      else {
        if (record.entry !== null) scopeEntries.push(record.entry)
        scopeFindings.push(...currentFindings(record, today))
      }
    }
  } else {
    for (const r of inspected) {
      if (r.entry !== null) scopeEntries.push(r.entry)
      scopeFindings.push(...r.findings)
    }
  }
  const covered = finishedScope && !coverageHole
  if (finishedScope && !covered) truncated = 'records-missing'
  const grouped = groupEntries(scopeEntries)
  const findings = [...stateFindings, ...scopeFindings, ...grouped.findings]
  const backfillDone =
    cursor !== null &&
    cursor.manifestFingerprint === fingerprint &&
    cursor.afterPath === (manifest.paths[manifest.paths.length - 1] ?? null)
  const resultCursor =
    fullPass && truncated !== 'manifest-budget' && !manifest.denied && !manifest.deadline
      ? await updateCursorLocked(ctx, resumeAfter, covered, fingerprint, cursor)
      : cursor
  const byKind = {}
  for (const f of findings) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1
  return {
    projectId: project.projectId,
    relativeDir: project.relativeDir,
    generatedAt: now.toISOString(),
    durationMs: Math.max(0, Math.round(clock() - started)),
    complete: truncated === null && !manifest.denied && (fullPass ? covered : backfillDone),
    truncated: truncated !== null,
    truncatedReason:
      manifestMoved && afterPath === null && !finishedScope ? 'manifest-changed' : truncated,
    cursor: resultCursor,
    manifest: {
      count: manifest.paths.length,
      fingerprint,
      truncated: manifest.truncated || manifest.deadline,
      denied: manifest.denied,
    },
    changedPaths: requested,
    examined: inspected.length,
    examinedPaths: inspected.map((r) => r.path),
    entries: scopeEntries,
    exactGroups: grouped.exactGroups,
    findings,
    counts: {
      entries: scopeEntries.length,
      exactGroups: grouped.exactGroups.length,
      findings: findings.length,
      unexamined: byKind.unexamined ?? 0,
      byKind,
    },
  }
}
