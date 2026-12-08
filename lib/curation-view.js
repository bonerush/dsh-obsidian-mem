// Compact, source-verified navigation view (curation plan Task 4).
import { promises as fs } from 'node:fs'

import {
  VIEW_DOCUMENT_SCHEMA,
  isHex64,
  isPlainObject,
  readCurationViewJson,
  reqRange,
  requireCurationBinding,
  requireCurationDataRoot,
  stripLeadMarkdown,
  writeCurationViewJson,
} from './curation-state.js'
import { MAX_NOTE_BYTES, sha256Hex } from './index-db.js'
import { isAutomaticallyEligible } from './note-health.js'
import { resolveVaultFile } from './paths.js'

/** Schema version of the stored view document. */
export const VIEW_SCHEMA = VIEW_DOCUMENT_SCHEMA
/** Maximum grouped entries held by one stored view. */
export const VIEW_ENTRY_LIMIT = 2000
/** Maximum code points kept per view description. */
export const MAX_VIEW_DESCRIPTION_CHARS = 120
/** Maximum code points kept for title/status/type fields. */
export const MAX_VIEW_FIELD_CHARS = 256
/** Serialized byte limit checked before calling the store so oversize falls back cleanly. */
export const MAX_VIEW_DOCUMENT_BYTES = 768 * 1024

const VIEW_ENTRY_FIELDS = Object.freeze(['id', 'type', 'title', 'status', 'description'])
const nonEmpty = (v) => (typeof v === 'string' && v !== '' ? v : null)
const boundedText = (v, limit) => {
  if (typeof v !== 'string') return null
  const pts = [...v]
  return pts.length <= limit ? v : pts.slice(0, limit).join('')
}

function pickViewEntry(entry) {
  const path = nonEmpty(entry?.path)
  reqRange(path !== null, 'a curation view entry needs its vault-relative path')
  const hash = nonEmpty(entry.hash)
  reqRange(
    hash !== null,
    `a curation view entry for ${path} needs the source hash it was built from`,
  )
  const out = {
    path,
    hash,
    paths: [path],
    sourceHashes: [hash],
    exactKey: nonEmpty(entry.exactKey),
  }
  for (const f of VIEW_ENTRY_FIELDS) {
    out[f] =
      f === 'description'
        ? (boundedText(stripLeadMarkdown(entry[f]), MAX_VIEW_DESCRIPTION_CHARS) ?? '')
        : boundedText(entry[f], MAX_VIEW_FIELD_CHARS)
  }
  return out
}

/** Group eligible view entries by exact identity, collapsing duplicates to one displayed entry. @param {object[]} entries @returns {object[]} */
export function groupExactEntries(entries) {
  const pools = new Map()
  for (const e of entries) {
    if (!isAutomaticallyEligible(e.status) || e.type == null || e.title == null) continue
    const key = nonEmpty(e.exactKey) ?? e.path
    let list = pools.get(key)
    if (!list) pools.set(key, (list = []))
    list.push(pickViewEntry(e))
  }
  const groups = []
  for (const members of pools.values()) {
    const ordered = members.sort((l, r) => (l.path < r.path ? -1 : 1))
    groups.push({
      ...ordered[0],
      paths: ordered.map((m) => m.path),
      sourceHashes: ordered.map((m) => m.hash),
    })
  }
  return groups
    .sort((l, r) => (l.path < r.path ? -1 : l.path > r.path ? 1 : 0))
    .slice(0, VIEW_ENTRY_LIMIT)
}

function mergeStoredEntries(previousEntries, scanEntries, changedPaths, examinedPaths) {
  const merged = new Map()
  for (const e of previousEntries) {
    for (let i = 0; i < e.paths.length; i += 1) {
      merged.set(e.paths[i], {
        ...e,
        path: e.paths[i],
        hash: e.sourceHashes[i],
        paths: undefined,
        sourceHashes: undefined,
      })
    }
  }
  const examined = Array.isArray(examinedPaths)
    ? new Set(examinedPaths)
    : new Set(scanEntries.map((e) => e.path))
  for (const p of changedPaths) if (examined.has(p)) merged.delete(p)
  for (const e of scanEntries) merged.set(e.path, e)
  return [...merged.values()]
}

async function hashSource(project, path, options) {
  try {
    const abs = await resolveVaultFile(project.vaultRoot, path, { home: options?.home })
    const stats = await fs.stat(abs, { bigint: true })
    if (
      !stats.isFile() ||
      stats.size > BigInt(MAX_NOTE_BYTES) ||
      !Number.isSafeInteger(Number(stats.size))
    )
      return null
    return sha256Hex(await fs.readFile(abs))
  } catch {
    return null
  }
}

/** Re-hash every path of every selected entry through the vault jail to detect source drift. @param {{binding: object, entries: object[], home?: string}} input @returns {Promise<{status: 'ready'|'fallback', reason: string|null}>} */
export async function verifyCurationEntries({ binding, entries, home }) {
  const project = requireCurationBinding(binding)
  reqRange(Array.isArray(entries), 'verifyCurationEntries needs the entries it should verify')
  for (const entry of entries) {
    const paths =
      Array.isArray(entry?.paths) && entry.paths.length > 0
        ? entry.paths
        : nonEmpty(entry?.path)
          ? [entry.path]
          : null
    reqRange(paths !== null, 'a curation entry must carry the path (or paths) it was built from')
    const hashes = paths.map((_, i) =>
      Array.isArray(entry.sourceHashes) ? entry.sourceHashes[i] : entry.hash,
    )
    if (hashes.some((h) => !nonEmpty(h))) return { status: 'fallback', reason: 'source-changed' }
    for (let i = 0; i < paths.length; i += 1) {
      if ((await hashSource(project, paths[i], { home })) !== hashes[i])
        return { status: 'fallback', reason: 'source-changed' }
    }
  }
  return { status: 'ready', reason: null }
}

/** Read one project's stored view, or `null` when absent/unusable. @param {{dataRoot: string, projectId: string}} input @returns {Promise<{version: number, projectId: string, complete: boolean, entries: object[], generatedAt: string|null}|null>} */
export async function readCurationView({ dataRoot, projectId }) {
  const raw = await readCurationViewJson(dataRoot, projectId)
  if (raw === null) return null
  try {
    return {
      version: VIEW_SCHEMA,
      projectId,
      complete: raw.complete === true,
      entries: normalizeStoredEntries(raw.entries),
      generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : null,
    }
  } catch {
    return null
  }
}

function normalizeStoredEntries(raw) {
  reqRange(Array.isArray(raw), 'a stored curation view carries an entry list')
  return raw.map((e) => {
    reqRange(isPlainObject(e), 'a stored curation view entry must be a plain object')
    const { paths, sourceHashes: hashes } = e
    reqRange(
      Array.isArray(paths) && paths.length > 0,
      'a stored curation view entry carries the paths it stands for',
    )
    reqRange(
      Array.isArray(hashes) && hashes.length === paths.length,
      'a stored curation view entry carries one source hash per path',
    )
    for (const p of paths)
      reqRange(nonEmpty(p), 'a stored curation view path must be a non-blank string')
    for (const h of hashes)
      reqRange(isHex64(h), 'a stored curation view hash must be a sha256 hex digest')
    const out = {
      paths: [...paths],
      sourceHashes: [...hashes],
      path: paths[0],
      hash: hashes[0],
      exactKey: nonEmpty(e.exactKey),
    }
    for (const f of VIEW_ENTRY_FIELDS) out[f] = typeof e[f] === 'string' ? e[f] : null
    return out
  })
}

/** Build or merge the compact view for one completed scan and store it. @param {{binding: object, dataRoot: string, scan: object, now?: Date}} input @returns {Promise<{status: 'written'|'fallback', view?: object[], reason?: string}>} */
export async function buildCurationView({ binding, dataRoot, scan, now = new Date() }) {
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  reqRange(
    isPlainObject(scan) && Array.isArray(scan.entries),
    'buildCurationView needs the result scanCuration() returned',
  )
  const changedPaths = Array.isArray(scan.changedPaths) ? scan.changedPaths : []
  const previous = await readCurationView({ dataRoot, projectId: project.projectId })
  if (changedPaths.length > 0 && previous?.complete !== true)
    return { status: 'fallback', reason: 'backfill-incomplete' }
  const entries =
    changedPaths.length === 0
      ? scan.entries
      : mergeStoredEntries(previous.entries, scan.entries, changedPaths, scan.examinedPaths)
  let grouped
  try {
    grouped = groupExactEntries(entries)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { status: 'fallback', reason: 'entry-unusable' }
  }
  const doc = {
    version: VIEW_SCHEMA,
    projectId: project.projectId,
    complete: changedPaths.length === 0 ? scan.complete === true : true,
    entries: grouped,
    generatedAt: now.toISOString(),
  }
  if (Buffer.byteLength(JSON.stringify(doc), 'utf8') > MAX_VIEW_DOCUMENT_BYTES)
    return { status: 'fallback', reason: 'view-oversize' }
  try {
    await writeCurationViewJson(dataRoot, project.projectId, doc)
  } catch (error) {
    return {
      status: 'fallback',
      reason: `view-unwritable:${typeof error?.code === 'string' ? error.code : 'unknown'}`,
    }
  }
  return { status: 'written', view: grouped }
}
