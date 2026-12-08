// Read-only vault governance for the obsidian-mem plugin (Task 17, design §11).
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'

import { compileIgnoreGlobs, matchesIgnoreGlob } from './config.js'
import { parseNote } from './frontmatter.js'
import { lstatOrNull } from './fs-atomic.js'
import { MAX_NOTE_BYTES, indexFilePath, isIndexableRelativePath, sha256Hex } from './index-db.js'
import {
  createVaultLinkResolver,
  localDate,
  noteLinkAudit,
  noteReviewFinding,
  proseWithoutCode,
} from './note-health.js'
import { styleFindings } from './note-style.js'
import { readPendingJobs } from './pending.js'
import { MemoryError, locateGeneratedBlock } from './routing.js'
import {
  DEFAULT_LOCK_TIMEOUT_MS,
  TransactionError,
  newTransactionId,
  resolveVaultFile,
  resolveVaultRoot,
  runTransaction,
  vaultIdentity,
  withVaultLock,
} from './vault.js'
import { walkVaultTree } from './vault-walk.js'

/** Prefix of the dated report note (`_meta/Lint Report <date>.md`). */
export const LINT_REPORT_PREFIX = 'Lint Report'
const MAX_FINDINGS = 500,
  MAX_REPO_FINDINGS = 200,
  MAX_LINT_FILES = 20_000,
  MAX_LINT_DEPTH = 8,
  LINT_HINT_AGE_DAYS = 7

/** Paths excluded permanently regardless of user `ignoreGlobs`. */
export const SAFETY_EXCLUSIONS = Object.freeze([
  '.git/**',
  '**/.git/**',
  'node_modules/**',
  '**/node_modules/**',
  '.obsidian/**',
  '.trash/**',
  '_meta/.history/**',
  '_meta/log.md',
  '_meta/registry.md',
  `_meta/${LINT_REPORT_PREFIX} *.md`,
  'pending/**',
  '**/pending/**',
])

/** Bounded `.history` retention policy (R30). */
export const HISTORY_POLICY = Object.freeze({
  keepCount: 200,
  maxAgeDays: 90,
  minAgeHours: 24,
  oversizeBytes: 32 * 1024 * 1024,
  oversizedSnapshotBytes: 8 * 1024 * 1024,
})

/** Vault-relative snapshot history directory. */
export const HISTORY_RELATIVE_ROOT = '_meta/.history'
const REPORT_DIRECTORY = '_meta'
const REQUIRED_OWNED_FIELDS = Object.freeze(['type', 'title', 'status', 'created', 'updated'])
const IDLESS_TYPES = Object.freeze(new Set(['hot']))
const errDesc = (e) => e.code ?? e.message
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
const reqRange = (ok, msg) => {
  if (!ok) throw new RangeError(msg)
}
const generatedBlock = (body) =>
  `<!-- obsidian-mem:generated begin sha256:${sha256Hex(body)} -->\n${body}\n<!-- obsidian-mem:generated end -->`

/** Vault-relative path of one date's lint report. @param {Date} now @returns {string} */
export const lintReportRelativePath = (now) =>
  `${REPORT_DIRECTORY}/${LINT_REPORT_PREFIX} ${localDate(now)}.md`

/** Inspect one bound project's vault and return a structured report (read-only unless `report` or `pruneHistory` is true). @param {object} [options] @returns {Promise<object>} */
export async function lintVault(options = {}) {
  const {
    binding,
    index = null,
    repoRoot = null,
    queueRoot = null,
    ignoreGlobs = [],
    dataRoot = null,
    report: writeReport = false,
    pruneHistory = false,
    historyPolicy = {},
    pruneLockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    home = homedir(),
    now = new Date(),
    signal = null,
  } = options
  const project = requireBoundBinding(binding)
  reqRange(
    index === null || (typeof index === 'object' && typeof index.status === 'function'),
    'lintVault accepts the object openIndex() returns, or null',
  )
  reqRange(
    !(writeReport === true || pruneHistory === true) ||
      (typeof dataRoot === 'string' && dataRoot !== ''),
    'lintVault needs the plugin data root to write a report or prune history',
  )
  const policy = normalizeHistoryPolicy(historyPolicy),
    userGlobs = [...ignoreGlobs]
  const matchers = compileIgnoreGlobs([...SAFETY_EXCLUSIONS, ...userGlobs])
  const vaultRoot = (await resolveVaultRoot(binding.vaultRoot, { home })).root,
    today = localDate(now)
  if (signal?.aborted === true) throw new Error('lintVault was cancelled')

  const findings = []
  const add = (kind, severity, path, message, extra = {}) => {
    if (findings.length < MAX_FINDINGS)
      findings.push({ kind, severity, path: path ?? null, message, ...extra })
  }
  const swept = await sweepVault(vaultRoot, { matchers }),
    noteRecords = await readNotes(swept)
  const filePaths = new Set(swept.entries.filter((e) => e.kind === 'file').map((e) => e.path)),
    linkNames = new Set()

  checkNotes(noteRecords, add, today, createVaultLinkResolver(filePaths), linkNames)
  checkCaseFoldDuplicates(noteRecords, add)
  const indexReport = await checkIndex({
    index,
    vaultRoot,
    dataRoot,
    home,
    swept,
    files: noteRecords
      .filter((r) => r.reason !== 'oversize')
      .map((r) => r.path)
      .sort(),
    add,
  })
  const history = await checkHistory({
    binding,
    vaultRoot,
    dataRoot,
    home,
    policy,
    prune: pruneHistory,
    lockTimeoutMs: pruneLockTimeoutMs,
    add,
  })
  if (signal?.aborted === true) throw new Error('lintVault was cancelled')
  const pending =
    queueRoot == null
      ? { jobs: 0, failed: 0, invalid: 0, known: false }
      : await checkQueue(queueRoot, add)
  const repository =
    repoRoot == null
      ? { scanned: 0, candidates: 0, truncated: false, known: false }
      : await auditRepository(repoRoot, { matchers, linkNames, add })

  const counts = {}
  for (const f of findings) counts[f.kind] = (counts[f.kind] ?? 0) + 1
  const report = {
    projectId: project.projectId,
    relativeDir: project.relativeDir,
    generatedAt: now.toISOString(),
    today,
    readOnly: !(writeReport === true || pruneHistory === true),
    total: findings.length,
    counts,
    findings,
    index: indexReport,
    history,
    pending,
    repository,
    report: { status: 'none', path: null, message: null },
    safetyExclusions: [...SAFETY_EXCLUSIONS],
    ignoreGlobs: userGlobs,
    truncated: { vault: swept.truncated, repo: repository.truncated },
  }
  if (writeReport === true)
    report.report = await writeLintReportNote(binding, report, { now, dataRoot, home })
  return report
}

function requireBoundBinding(b) {
  reqRange(
    b && typeof b === 'object' && !Array.isArray(b),
    'lintVault requires a bound project binding',
  )
  reqRange(b.kind === 'bound', `lintVault requires a bound binding, not ${JSON.stringify(b.kind)}`)
  reqRange(nonBlank(b.relativeDir), 'binding.relativeDir must be a non-blank vault-relative path')
  reqRange(nonBlank(b.vaultRoot), 'binding.vaultRoot must be a non-blank path')
  return {
    projectId: b.projectId,
    relativeDir: b.relativeDir.replace(/\/+$/, ''),
    vaultRoot: b.vaultRoot,
  }
}

function normalizeHistoryPolicy(overrides) {
  const policy = { ...HISTORY_POLICY }
  for (const [k, v] of Object.entries(overrides ?? {})) {
    reqRange(Number.isFinite(v) && v >= 0, `historyPolicy.${k} must be a non-negative number`)
    reqRange(Object.hasOwn(HISTORY_POLICY, k), `unknown historyPolicy field: ${k}`)
    policy[k] = v
  }
  return policy
}

async function walkTree(
  root,
  { matchers, maxFiles = MAX_LINT_FILES, maxDepth = MAX_LINT_DEPTH, entry = null },
) {
  const entries = []
  let truncated = false
  await walkVaultTree(root, {
    maxDepth,
    shouldExclude: (r) => matchesIgnoreGlob(r, matchers),
    onDirectory: ({ relative }) => {
      entries.push({ kind: 'directory', path: relative })
    },
    onFile: ({ name, relative, absolute }) => {
      if (entry !== null && !entry(name, relative)) return
      if (entries.length >= maxFiles) {
        truncated = true
        return 'stop'
      }
      entries.push({ kind: 'file', path: relative, absolute })
    },
  })
  return { entries, truncated }
}

async function sweepVault(vaultRoot, { matchers }) {
  const swept = await walkTree(vaultRoot, { matchers })
  return {
    ...swept,
    notes: swept.entries.filter((i) => i.kind === 'file' && isIndexableRelativePath(i.path)),
  }
}

async function readNotes(swept) {
  const records = []
  for (const n of swept.notes) {
    const rec = {
      path: n.path,
      absolute: n.absolute,
      bytes: null,
      note: null,
      error: null,
      reason: null,
    }
    try {
      const stats = await fs.lstat(n.absolute)
      if (!stats.isFile() || stats.isSymbolicLink()) continue
      if (stats.size > MAX_NOTE_BYTES) {
        rec.reason = 'oversize'
        rec.error = new Error(`${n.path} is larger than the ${MAX_NOTE_BYTES}-byte note bound`)
        records.push(rec)
        continue
      }
      rec.bytes = await fs.readFile(n.absolute)
    } catch (error) {
      rec.reason = 'unreadable'
      rec.error = error
      records.push(rec)
      continue
    }
    try {
      rec.note = parseNote(rec.bytes)
    } catch (error) {
      rec.reason = 'frontmatter'
      rec.error = error
    }
    records.push(rec)
  }
  return records
}

function checkNotes(records, add, today, resolves, linkNames) {
  for (const r of records) {
    if (r.error !== null) {
      if (r.reason === 'oversize') add('note-oversize', 'info', r.path, r.error.message)
      else if (r.reason === 'unreadable')
        add('note-unreadable', 'warn', r.path, `cannot read ${r.path}: ${errDesc(r.error)}`)
      else add('broken-frontmatter', 'error', r.path, `cannot parse ${r.path}: ${errDesc(r.error)}`)
      continue
    }
    if (r.note === null) continue
    const data = r.note.data ?? {}
    if (r.note.hasFrontmatter === true && data.trust === 'agent') {
      const req = IDLESS_TYPES.has(data.type)
        ? REQUIRED_OWNED_FIELDS
        : ['id', ...REQUIRED_OWNED_FIELDS]
      const missing = req.filter((f) => data[f] == null)
      if (missing.length > 0)
        add(
          'frontmatter-gap',
          'warn',
          r.path,
          `${r.path} declares trust:agent but is missing ${missing.join(', ')}`,
        )
    }
    const due = noteReviewFinding(data, today)
    if (due !== null)
      add(due.kind, due.severity, r.path, `${r.path} was due for review on ${due.reviewAfter}`)
    for (const f of styleFindings({
      title: typeof data.title === 'string' ? data.title : '',
      body: proseWithoutCode(r.note.body ?? ''),
    })) {
      add(`style-${f.rule}`, f.severity === 'downgrade' ? 'error' : 'warn', r.path, f.message)
    }
    const audit = noteLinkAudit(r.note.body ?? '', r.path, resolves)
    for (const t of audit.targets) {
      const cleaned = String(t).replace(/\.md$/i, '')
      linkNames.add(cleaned.slice(cleaned.lastIndexOf('/') + 1).toLowerCase())
    }
    for (const f of audit.findings)
      add(
        f.kind,
        'warn',
        r.path,
        `${r.path} links to [[${f.target}]], which does not exist in this vault`,
      )
  }
}

function checkCaseFoldDuplicates(records, add) {
  const groups = new Map()
  for (const r of records) {
    if (r.error !== null || r.note === null) continue
    const name = basename(r.path),
      folded = name.toLowerCase()
    let g = groups.get(folded)
    if (!g) groups.set(folded, (g = new Map()))
    g.set(name, r.path)
  }
  for (const names of groups.values()) {
    if (names.size < 2) continue
    const paths = [...names.values()].sort()
    add(
      'duplicate-name',
      'warn',
      paths[0],
      `names differing only by case make [[${[...names.keys()][0]}]] ambiguous: ${paths.join(', ')}`,
      { paths },
    )
  }
}

async function checkIndex({ index, vaultRoot, dataRoot, home, swept, files, add }) {
  const status = index === null ? null : index.status()
  const sec = {
    backend: status?.backend ?? null,
    ready: status?.ready === true,
    notes: typeof status?.notes === 'number' ? status.notes : null,
    files: files.length,
    rows: null,
    compared: false,
    reason: null,
  }
  if (index === null) return { ...sec, reason: 'no-index' }
  if (!sec.ready || status?.scanning === true) {
    add(
      'index-not-ready',
      'info',
      null,
      'the memory index has not completed a scan, so its rows were not compared with the vault',
    )
    return { ...sec, reason: 'index-not-ready' }
  }
  if (swept.truncated) {
    add(
      'index-inconsistent',
      'info',
      null,
      'the vault walk hit its bound, so the index comparison was skipped rather than guessed',
    )
    return { ...sec, reason: 'walk-truncated' }
  }
  const rows = await readIndexRowPaths({ vaultRoot, dataRoot, home, status })
  sec.reason = rows.reason
  if (rows.paths === null) {
    if (sec.notes !== null && sec.notes !== files.length) {
      add(
        'index-inconsistent',
        'warn',
        null,
        `the index holds ${sec.notes} notes while the vault holds ${files.length} indexable files (${rows.reason}); rows could not be enumerated`,
      )
    }
    return sec
  }
  sec.rows = rows.paths.length
  sec.compared = true
  const rowSet = new Set(rows.paths),
    fileSet = new Set(files)
  for (const p of rows.paths)
    if (!fileSet.has(p))
      add(
        'orphan-index-row',
        'warn',
        p,
        `the index still holds a row for ${p}, which no longer exists in the vault`,
      )
  for (const p of files)
    if (!rowSet.has(p))
      add('orphan-file', 'warn', p, `${p} exists in the vault but has no row in the index`)
  return sec
}

async function readIndexRowPaths({ vaultRoot, dataRoot, home, status }) {
  if (typeof dataRoot !== 'string' || dataRoot === '')
    return { paths: null, reason: 'no-data-root' }
  if (status?.backend !== 'sqlite')
    return { paths: null, reason: `backend-${status?.backend ?? 'unknown'}` }
  let dbPath
  try {
    dbPath = await indexFilePath(vaultRoot, dataRoot, { home })
  } catch (e) {
    return { paths: null, reason: e.code ?? 'index-path-unavailable' }
  }
  if ((await lstatOrNull(dbPath)) === null) return { paths: null, reason: 'index-database-missing' }
  let db = null
  try {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })
    return {
      paths: db
        .prepare('SELECT path FROM notes ORDER BY path')
        .all()
        .map((r) => String(r.path)),
      reason: null,
    }
  } catch (e) {
    return { paths: null, reason: errDesc(e) ?? 'index-unreadable' }
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore */
    }
  }
}

async function collectHistoryStats(absolute, { binding, dataRoot, identity, policy, add }) {
  let names
  try {
    names = (await fs.readdir(absolute, { withFileTypes: true })).filter(
      (e) => e.isDirectory() && !e.isSymbolicLink(),
    )
  } catch (e) {
    add(
      'history-unreadable',
      'warn',
      HISTORY_RELATIVE_ROOT,
      `cannot read ${HISTORY_RELATIVE_ROOT}: ${errDesc(e)}`,
    )
    return null
  }
  const inspected = []
  for (const entry of names) {
    try {
      inspected.push({
        txId: entry.name,
        ...(await inspectHistoryDirectory(join(absolute, entry.name), policy)),
      })
    } catch (e) {
      add(
        'history-unreadable',
        'warn',
        `${HISTORY_RELATIVE_ROOT}/${entry.name}`,
        `cannot read ${HISTORY_RELATIVE_ROOT}/${entry.name}: ${errDesc(e)}`,
      )
    }
  }
  inspected.sort((l, r) => r.newestMs - l.newestMs)
  const now = Date.now(),
    candidates = [],
    oversizedSnapshots = [],
    needsRepair = []
  let directories = 0,
    bytes = 0
  for (const [index, facts] of inspected.entries()) {
    directories += 1
    bytes += facts.bytes
    if (facts.oversized !== null) oversizedSnapshots.push(facts.oversized)
    if (facts.manifest?.state === 'needs-manual-repair') needsRepair.push(facts.txId)
    const protectedRef = await isTransactionReferenced(facts.txId, {
      facts,
      dataRoot,
      identity,
      binding,
    })
    const ageMs = now - facts.newestMs
    if (
      !protectedRef &&
      (index >= policy.keepCount || ageMs > policy.maxAgeDays * 86_400_000) &&
      ageMs > policy.minAgeHours * 3_600_000
    ) {
      candidates.push({
        txId: facts.txId,
        path: `${HISTORY_RELATIVE_ROOT}/${facts.txId}`,
        bytes: facts.bytes,
      })
    }
  }
  return { directories, bytes, oversizedSnapshots, needsRepair, candidates }
}

async function checkHistory({
  binding,
  vaultRoot,
  dataRoot,
  home,
  policy,
  prune,
  lockTimeoutMs,
  add,
}) {
  const sec = {
    policy: { ...policy },
    directories: 0,
    bytes: 0,
    prunable: 0,
    pruned: [],
    needsRepair: [],
    oversized: false,
    oversizedSnapshots: [],
  }
  const absolute = await resolveVaultFile(vaultRoot, HISTORY_RELATIVE_ROOT, { home }).catch(
    () => null,
  )
  if (absolute === null || (await lstatOrNull(absolute)) === null) return sec
  const identity =
    dataRoot == null ? null : await vaultIdentity(binding, { home }).catch(() => null)
  const stats = await collectHistoryStats(absolute, { binding, dataRoot, identity, policy, add })
  if (stats === null) return sec
  Object.assign(sec, {
    directories: stats.directories,
    bytes: stats.bytes,
    prunable: stats.candidates.length,
    needsRepair: stats.needsRepair,
    oversizedSnapshots: stats.oversizedSnapshots,
  })
  if (sec.bytes > policy.oversizeBytes) {
    sec.oversized = true
    add(
      'history-oversized',
      'warn',
      HISTORY_RELATIVE_ROOT,
      `.history holds ${sec.bytes} bytes across ${sec.directories} transactions, above the ${policy.oversizeBytes}-byte bound`,
    )
  }
  for (const o of sec.oversizedSnapshots)
    add(
      'history-oversized',
      'warn',
      o.path,
      `${o.path} is ${o.bytes} bytes, above the ${policy.oversizedSnapshotBytes}-byte per-file bound`,
    )
  for (const txId of sec.needsRepair)
    add(
      'history-needs-repair',
      'error',
      `${HISTORY_RELATIVE_ROOT}/${txId}`,
      `transaction ${txId} needs manual repair; automatic writes refuse until it is resolved and its snapshots are never pruned`,
    )
  if (!prune) return sec
  sec.pruned = await sweepHistoryUnderLock({
    binding,
    vaultRoot,
    dataRoot,
    home,
    policy,
    candidates: stats.candidates,
    lockTimeoutMs,
    add,
  })
  if (sec.pruned.length > 0)
    add(
      'history-pruned',
      'info',
      HISTORY_RELATIVE_ROOT,
      `pruned ${sec.pruned.length} snapshot transaction(s) older than the retention policy: ${sec.pruned.join(', ')}`,
    )
  return sec
}

async function sweepHistoryUnderLock({
  binding,
  vaultRoot,
  dataRoot,
  home,
  policy,
  candidates,
  lockTimeoutMs,
  add,
}) {
  if (candidates.length === 0) return []
  try {
    return await withVaultLock(
      binding,
      async ({ identity }) => {
        const pruned = []
        for (const c of candidates) {
          const target = await resolveVaultFile(vaultRoot, c.path, { home }).catch(() => null)
          const stats = target === null ? null : await lstatOrNull(target)
          if (stats === null || !stats.isDirectory() || stats.isSymbolicLink()) continue
          let facts
          try {
            facts = await inspectHistoryDirectory(target, policy)
          } catch {
            continue
          }
          if (
            facts.manifest !== null ||
            (await isTransactionReferenced(c.txId, { facts, dataRoot, identity, binding })) ||
            Date.now() - facts.newestMs <= policy.minAgeHours * 3_600_000
          )
            continue
          try {
            await fs.rm(target, { recursive: true, force: true })
            pruned.push(c.txId)
          } catch (e) {
            add('history-prune-failed', 'warn', c.path, `could not prune ${c.path}: ${errDesc(e)}`)
          }
        }
        return pruned
      },
      { dataRoot, home, recover: true, lockTimeoutMs },
    )
  } catch (error) {
    if (error instanceof TransactionError) {
      add(
        'history-prune-blocked',
        'warn',
        HISTORY_RELATIVE_ROOT,
        `the .history sweep could not take the vault write lock (${error.code}): ${error.message}; nothing was deleted`,
      )
    } else {
      add(
        'history-prune-failed',
        'warn',
        HISTORY_RELATIVE_ROOT,
        `the .history sweep failed before deleting anything: ${errDesc(error)}`,
      )
    }
    return []
  }
}

async function inspectHistoryDirectory(directory, policy) {
  let bytes = 0,
    newestMs = 0,
    manifest = null,
    oversized = null
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(directory, entry.name)
    const stats = await fs.lstat(file)
    bytes += stats.size
    newestMs = Math.max(newestMs, stats.mtimeMs)
    if (entry.name === 'manifest.json') {
      try {
        manifest = JSON.parse(await fs.readFile(file, 'utf8'))
      } catch {
        manifest = { state: 'unreadable' }
      }
    }
    if (stats.size > policy.oversizedSnapshotBytes)
      oversized = {
        path: `${HISTORY_RELATIVE_ROOT}/${basename(directory)}/${entry.name}`,
        bytes: stats.size,
      }
  }
  return {
    bytes,
    newestMs: Math.max(newestMs, (await fs.lstat(directory)).mtimeMs),
    manifest,
    oversized,
  }
}

async function isTransactionReferenced(txId, { facts, dataRoot, identity, binding }) {
  if (facts.manifest !== null) return true
  if (dataRoot == null || identity === null) return false
  return (
    (await lstatOrNull(join(dataRoot, 'transactions', identity.vaultHash, `${txId}.json`))) !==
      null ||
    (await lstatOrNull(
      join(dataRoot, 'receipts', identity.vaultHash, binding.projectId, 'failures', `${txId}.json`),
    )) !== null
  )
}

async function checkQueue(queueRoot, add) {
  let jobs, invalid
  try {
    ;({ jobs, invalid } = await readPendingJobs(queueRoot))
  } catch (e) {
    add('pending-unreadable', 'warn', 'pending', `cannot read the pending queue: ${errDesc(e)}`)
    return { jobs: 0, failed: 0, invalid: 0, known: false }
  }
  const failed = jobs
    .filter((j) => j.state === 'failed')
    .map((j) => `${j.jobId}(attempts=${j.attempts ?? 0})`)
  if (jobs.length > 0) {
    add(
      'pending-backlog',
      failed.length > 0 ? 'warn' : 'info',
      null,
      `${jobs.length} pending job(s) are queued${failed.length > 0 ? `, ${failed.length} terminally failed: ${failed.join(', ')}` : ''}`,
    )
  }
  for (const e of invalid)
    add(
      'pending-invalid',
      'warn',
      `pending/${e.file}`,
      `${e.file} is not a readable pending job: ${e.reason}`,
    )
  return { jobs: jobs.length, failed: failed.length, invalid: invalid.length, known: true }
}

async function auditRepository(repoRoot, { matchers, linkNames, add }) {
  let walked
  try {
    walked = await walkTree(repoRoot, {
      matchers,
      maxFiles: 5_000,
      entry: (n) => n.toLowerCase().endsWith('.md'),
    })
  } catch (e) {
    add(
      'repository-unreadable',
      'warn',
      null,
      `the repository Markdown audit could not walk ${repoRoot}: ${errDesc(e)}`,
    )
    return { scanned: 0, candidates: 0, truncated: false, known: false }
  }
  const sec = { scanned: 0, candidates: 0, truncated: walked.truncated, known: true }
  for (const file of walked.entries.filter((e) => e.kind === 'file')) {
    sec.scanned += 1
    if (sec.candidates >= MAX_REPO_FINDINGS) {
      sec.truncated = true
      break
    }
    const name = basename(file.path).toLowerCase(),
      stem = name.replace(/\.md$/, '')
    if (linkNames.has(name) || linkNames.has(stem)) continue
    sec.candidates += 1
    add(
      'unlinked-repo-markdown',
      'info',
      file.path,
      `${file.path} is repository Markdown that no vault note references; it is reported only and never moved`,
    )
  }
  return sec
}

/** Render the generated area of one lint report as Markdown lines. @param {object} report @returns {string} */
export function renderLintReportBody(report) {
  return [
    `项目 ${report.relativeDir}`,
    '',
    `只读体检：${report.readOnly ? '是' : '否'} · 发现 ${report.total} 条`,
    '',
    ...(report.total === 0
      ? ['没有发现问题。', '']
      : [
          '## 发现',
          '',
          ...report.findings.map(
            (f) => `- [${f.severity}] ${f.kind} · ${f.path ?? '（全局）'} — ${f.message}`,
          ),
          '',
        ]),
    '## 索引',
    '',
    `- 后端 ${report.index.backend ?? '未知'}，就绪 ${report.index.ready ? '是' : '否'}`,
    `- vault 可索引文件 ${report.index.files}，索引行 ${report.index.rows ?? '未枚举'}`,
    '',
    '## .history 保留策略',
    '',
    `- 保留最新 ${report.history.policy.keepCount} 个事务快照，且任何年轻于 ${report.history.policy.minAgeHours} 小时的快照都不动`,
    `- 超过 ${report.history.policy.maxAgeDays} 天则视为可清理；目录 ${report.history.directories} 个，共 ${report.history.bytes} 字节`,
    `- 本次可清理（读阶段估算，加锁后逐个复核）${report.history.prunable} 个，已加锁清理 ${report.history.pruned.length} 个`,
    `- 需人工修复（永不清理）：${report.history.needsRepair.length === 0 ? '无' : report.history.needsRepair.join(', ')}`,
    '',
    '## 待处理队列',
    '',
    `- 任务 ${report.pending.jobs} 个，失败 ${report.pending.failed} 个，不可读 ${report.pending.invalid} 个`,
    '',
    '## 永久安全排除（用户 ignoreGlobs 只能追加）',
    '',
    ...report.safetyExclusions.map((g) => `- \`${g}\``),
    ...(report.ignoreGlobs.length > 0
      ? ['', '## 用户追加排除', '', ...report.ignoreGlobs.map((g) => `- \`${g}\``)]
      : []),
    '',
    '仓库 Markdown 审计只报告候选，从不搬移、镜像或改写仓库文件。',
  ].join('\n')
}

async function writeLintReportNote(binding, report, { now, dataRoot, home }) {
  const relativePath = lintReportRelativePath(now),
    body = renderLintReportBody(report)
  const absolute = await resolveVaultFile(binding.vaultRoot, relativePath, { home })
  const conflict = (message) => ({ status: 'conflict', path: relativePath, message })
  if ((await lstatOrNull(absolute)) === null) {
    try {
      await runTransaction(
        binding,
        {
          txId: newTransactionId(),
          creates: [
            {
              path: relativePath,
              contents: `# ${LINT_REPORT_PREFIX} ${localDate(now)}\n\n${generatedBlock(body)}\n`,
            },
          ],
          updates: [],
          receipt: null,
        },
        { dataRoot, home },
      )
      return { status: 'written', path: relativePath, message: null }
    } catch (error) {
      if (error instanceof TransactionError)
        return conflict(`the vault refused the report write (${error.code}): ${error.message}`)
      throw error
    }
  }
  let current
  try {
    current = await fs.readFile(absolute, 'utf8')
  } catch (e) {
    return conflict(`cannot read the existing ${relativePath}: ${errDesc(e)}`)
  }
  const block = locateGeneratedBlock(current)
  if (block === null)
    return conflict(
      `${relativePath} has no obsidian-mem:generated region; refusing to overwrite it`,
    )
  if (!block.matches)
    return conflict(
      `${relativePath} was edited by hand (its declared sha256 no longer matches its body); refusing to overwrite the human revision`,
    )
  if (block.body === body) return { status: 'unchanged', path: relativePath, message: null }
  try {
    await runTransaction(
      binding,
      {
        txId: newTransactionId(),
        receipt: null,
        updates: [
          {
            path: relativePath,
            hash: '*',
            transform: (bytes) => {
              const text = bytes.toString('utf8'),
                found = locateGeneratedBlock(text)
              if (found === null || !found.matches) {
                throw new MemoryError(
                  'generated-block-conflict',
                  `${relativePath} changed while the report was being written; refusing to overwrite it`,
                )
              }
              return found.body === body
                ? null
                : Buffer.from(
                    `${text.slice(0, found.beginStart)}${generatedBlock(body)}${text.slice(found.endStart)}`,
                    'utf8',
                  )
            },
          },
        ],
      },
      { dataRoot, home },
    )
  } catch (error) {
    if (error instanceof TransactionError || error instanceof MemoryError)
      return conflict(`${error.code}: ${error.message}`)
    throw error
  }
  return { status: 'written', path: relativePath, message: null }
}

const hintText = (lastLintAt) =>
  `记忆体检提醒（${lastLintAt === null ? '从未运行' : `上次报告 ${lastLintAt.slice(0, 10)}`}，超过 7 天）：建议运行 mem_admin(action="lint", report=true) 检查孤儿、死链、重名、frontmatter、过期条目、pending 积压与仓库文档漏检。`

/** Determine whether the weekly lint reminder is due and return the one-line prompt hint. @param {{vaultPath?: string, home?: string, now?: Date, maxAgeDays?: number}} [options] @returns {Promise<{due: boolean, text: string, lastLintAt: string|null, reports: number, newestReport?: string|null}>} */
export async function weeklyLintHint({
  vaultPath,
  home = homedir(),
  now = new Date(),
  maxAgeDays = LINT_HINT_AGE_DAYS,
} = {}) {
  const quiet = { due: false, text: '', lastLintAt: null, reports: 0 }
  if (!nonBlank(vaultPath)) return quiet
  let directory
  try {
    const vault = await resolveVaultRoot(vaultPath, { home })
    if (!vault.exists) return quiet
    directory = join(vault.root, REPORT_DIRECTORY)
  } catch {
    return quiet
  }
  let names
  try {
    names = await fs.readdir(directory)
  } catch {
    return { ...quiet, due: true, text: hintText(null) }
  }
  const reports = names.filter((n) => n.startsWith(`${LINT_REPORT_PREFIX} `) && n.endsWith('.md'))
  let newest = 0,
    newestName = null
  for (const name of reports) {
    try {
      const mtime = (await fs.lstat(join(directory, name))).mtimeMs
      if (mtime > newest) {
        newest = mtime
        newestName = name
      }
    } catch {
      /* vanished between readdir and lstat */
    }
  }
  if (newest === 0) return { ...quiet, due: true, text: hintText(null) }
  const lastLintAt = new Date(newest).toISOString(),
    due = now.getTime() - newest > maxAgeDays * 86_400_000
  return {
    due,
    text: due ? hintText(lastLintAt) : '',
    lastLintAt,
    reports: reports.length,
    newestReport: newestName,
  }
}
