// @ts-check

import { isAbsolute, join, resolve } from 'node:path'

import { blood, keysForCall } from './blood.js'
import { isIndexableRelativePath, sha256Hex } from './index-db.js'
import { resolveVaultFile } from './paths.js'
import { isUuidV4 } from './pointer.js'
import {
  PrivateStateError,
  readPrivateJson as readRawPrivateJson,
  writePrivateJsonAtomic,
} from './private-state.js'
import { withVaultLock } from './transaction.js'

export const CURATION_DIRECTORY = 'curation'
export const CURSOR_SCHEMA = 1
export const SCAN_RECORD_SCHEMA = 1
export const CHANGED_SET_SCHEMA = 1
export const VIEW_DOCUMENT_SCHEMA = 1
export const CURATION_DIR_MODE = 0o700
export const CURATION_FILE_MODE = 0o600
export const MAX_CURSOR_BYTES = 8 * 1024
export const MAX_SCAN_RECORD_BYTES = 64 * 1024
export const MAX_CHANGED_SET_BYTES = 256 * 1024
export const MAX_VIEW_BYTES = 1024 * 1024
export const MAX_CHANGED_PATHS = 512

/**
 * Intern identity hashes once and preserve the platform's UTF-16 ordering.
 * A view includes singleton groups, a scan reports only duplicates.
 * @param {any[]} entries @param {number|null} limit
 */
export function sourceGroups(entries, limit = null) {
  const { id } = keysForCall()
  const order = new Map(
    entries
      .map((e) => e.path)
      .sort()
      .map((path, i) => [path, i]),
  )
  return blood('groups', {
    limit,
    rows: entries.map((e) => ({
      order: order.get(e.path),
      exact: id(limit === null ? e.exactKey : (e.exactKey ?? e.path)),
      near: typeof e.nearKey === 'string' ? id(e.nearKey) : null,
    })),
  })
}

/** Check for a non-null non-array object. @param {unknown} v @returns {v is Record<string, any>} */
export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
/** Check for a 64-char lowercase SHA-256 hex digest. @param {unknown} v @returns {v is string} */
export const isHex64 = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v)
const nonBlank = (v) => typeof v === 'string' && v.trim() !== ''
const nonEmpty = (v) => typeof v === 'string' && v !== ''

/** Throw `RangeError(msg)` when `ok` is falsy. @param {unknown} ok @param {string} msg */
export function reqRange(ok, msg) {
  if (!ok) throw new RangeError(msg)
}

/** Validate a `Date` instance or throw `RangeError`. @param {unknown} v @param {string} msg @returns {Date} */
export function assertCurationDate(v, msg) {
  reqRange(v instanceof Date && !Number.isNaN(v.getTime()), msg)
  return /** @type {Date} */ (v)
}

/** Validate a bounded safe integer or throw `RangeError`. @param {unknown} v @param {number} min @param {string} msg @returns {number} */
export function assertCurationInt(v, min, msg) {
  reqRange(Number.isSafeInteger(v) && /** @type {number} */ (v) >= min, msg)
  return /** @type {number} */ (v)
}

/** Collapse leading markdown markers and whitespace to one clean preview line. @param {unknown} text @returns {string} */
export function stripLeadMarkdown(text) {
  return String(text ?? '')
    .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)?/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

export class CurationStateError extends Error {
  /** @param {string} code @param {string} message @param {{cause?: Error}} [options] */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'CurationStateError'
    this.code = code
  }
}

/** Validate plugin dataRoot as an absolute, non-blank path. @param {unknown} dataRoot @returns {string} */
export function requireCurationDataRoot(dataRoot) {
  reqRange(
    nonBlank(dataRoot) && isAbsolute(/** @type {string} */ (dataRoot)),
    'the curation state needs an absolute, non-blank dataRoot',
  )
  return resolve(/** @type {string} */ (dataRoot))
}

function requireProjectId(projectId) {
  reqRange(isUuidV4(projectId), 'the curation state needs a UUIDv4 project id')
  return projectId
}

/** Curation root under `dataRoot` (`<dataRoot>/curation`). @param {string} dataRoot @returns {string} */
export const curationRoot = (dataRoot) =>
  join(requireCurationDataRoot(dataRoot), CURATION_DIRECTORY)
/** Backfill cursor path for `projectId`. @param {string} dataRoot @param {string} projectId @returns {string} */
export const curationCursorPath = (dataRoot, projectId) =>
  join(curationRoot(dataRoot), 'cursor', `${requireProjectId(projectId)}.json`)
/** Per-path scan records directory for `projectId`. @param {string} dataRoot @param {string} projectId @returns {string} */
export const curationRecordDir = (dataRoot, projectId) =>
  join(curationRoot(dataRoot), 'records', requireProjectId(projectId))
/** Scan record path for one vault-relative path. @param {string} dataRoot @param {string} projectId @param {string} path @returns {string} */
export function curationRecordPath(dataRoot, projectId, path) {
  reqRange(nonEmpty(path), 'a scan record needs the vault-relative path it describes')
  return join(curationRecordDir(dataRoot, projectId), `${sha256Hex(path)}.json`)
}
/** Changed-path set path for `projectId`. @param {string} dataRoot @param {string} projectId @returns {string} */
export const curationChangedPath = (dataRoot, projectId) =>
  join(curationRoot(dataRoot), 'changed', `${requireProjectId(projectId)}.json`)
/** Stored view document path for `projectId`. @param {string} dataRoot @param {string} projectId @returns {string} */
export const curationViewPath = (dataRoot, projectId) =>
  join(curationRoot(dataRoot), 'view', `${requireProjectId(projectId)}.json`)

/** Validate a bound binding and project it onto curation fields. @param {unknown} binding @returns {{kind: 'bound', projectId: string, relativeDir: string, vaultRoot: string}} */
export function requireCurationBinding(binding) {
  reqRange(isPlainObject(binding), 'curation requires a bound project binding')
  const b = /** @type {Record<string, any>} */ (binding)
  reqRange(b.kind === 'bound', `curation requires a bound binding, not ${JSON.stringify(b.kind)}`)
  reqRange(isUuidV4(b.projectId), 'binding.projectId must be a UUIDv4')
  reqRange(nonBlank(b.relativeDir), 'binding.relativeDir must be a non-blank vault-relative path')
  reqRange(nonBlank(b.vaultRoot), 'binding.vaultRoot must be a non-blank path')
  return {
    kind: 'bound',
    projectId: b.projectId,
    relativeDir: b.relativeDir.replace(/\/+$/, ''),
    vaultRoot: b.vaultRoot,
  }
}

/** Check that `path` belongs under `binding.relativeDir` and is an indexable note path. @param {unknown} binding @param {unknown} path @returns {string} */
export function requireProjectPathShape(binding, path) {
  const project = requireCurationBinding(binding)
  const prefix = `${project.relativeDir}/`
  reqRange(
    typeof path === 'string' && path.startsWith(prefix) && path.length > prefix.length,
    `${JSON.stringify(path)} is not inside ${project.relativeDir}`,
  )
  reqRange(
    isIndexableRelativePath(/** @type {string} */ (path)),
    `${path} is not an indexable note of this project`,
  )
  return /** @type {string} */ (path)
}

/** Resolve `path` through the vault jail first, then validate project ownership and shape. @param {unknown} binding @param {unknown} path @param {{home?: string}} [options] @returns {Promise<string>} */
export async function requireProjectNotePath(binding, path, options = {}) {
  const project = requireCurationBinding(binding)
  await resolveVaultFile(project.vaultRoot, /** @type {string} */ (path), { home: options.home })
  return requireProjectPathShape(project, path)
}

/** Translate `PrivateStateError` into `CurationStateError` preserving the closed code vocabulary. @param {unknown} error @returns {never} */
export function toCurationStateError(error) {
  if (!(error instanceof PrivateStateError)) throw error
  const code =
    error.code === 'state-not-a-file' || error.code === 'state-symlink'
      ? 'state-not-a-file'
      : error.code === 'state-oversize'
        ? 'state-oversize'
        : error.code === 'state-corrupt'
          ? 'state-corrupt'
          : 'state-unreadable'
  throw new CurationStateError(code, error.message, {
    cause: error.cause instanceof Error ? error.cause : error,
  })
}

/** Read a curation JSON file with `CurationStateError` mapping. @param {string} path @param {number} maxBytes @returns {Promise<any>} */
export async function readCurationJson(path, maxBytes) {
  try {
    return await readRawPrivateJson(path, { maxBytes })
  } catch (error) {
    return toCurationStateError(error)
  }
}

/** Write a curation JSON file atomically with `CurationStateError` mapping. @param {string} path @param {unknown} value @param {{durable?: boolean, maxBytes?: number}} [options] @returns {Promise<any>} */
export async function writeCurationJson(path, value, { durable = false, maxBytes } = {}) {
  try {
    return await writePrivateJsonAtomic(path, value, {
      durable,
      maxBytes,
      chmodDir: true,
      dirMode: CURATION_DIR_MODE,
      fileMode: CURATION_FILE_MODE,
    })
  } catch (error) {
    return toCurationStateError(error)
  }
}

/** Assert common `{ version, projectId }` curation header on `raw`. @param {unknown} raw @param {string} prefix @param {string} label @param {number} schema @param {string} projectId @param {boolean} [checkProject] */
export function assertCurationHeader(raw, prefix, label, schema, projectId, checkProject = true) {
  if (!isPlainObject(raw))
    throw new CurationStateError(`${prefix}-invalid`, `a ${label} must be a plain object`)
  const doc = /** @type {Record<string, any>} */ (raw)
  if (doc.version !== schema) {
    throw new CurationStateError(
      `${prefix}-version`,
      `a ${label} must be version ${schema}, not ${JSON.stringify(doc.version)}`,
    )
  }
  if (checkProject && doc.projectId !== projectId) {
    throw new CurationStateError(
      `${prefix}-project`,
      `the ${label} at this project's path names ${JSON.stringify(doc.projectId)}, not ${projectId}`,
    )
  }
}

function normalizeCursor(raw, projectId) {
  if (!isPlainObject(raw))
    throw new CurationStateError('cursor-invalid', 'a curation cursor must be a plain object')
  const doc = /** @type {Record<string, any>} */ (raw)
  if (doc.version !== CURSOR_SCHEMA) {
    throw new CurationStateError(
      'cursor-version',
      `a curation cursor must be version ${CURSOR_SCHEMA}, not ${JSON.stringify(doc.version)}`,
    )
  }
  if (doc.projectId !== projectId) {
    throw new CurationStateError(
      'cursor-project',
      `the curation cursor at this project's path names ${JSON.stringify(doc.projectId)}, not ${projectId}`,
    )
  }
  const afterPath = doc.afterPath === undefined ? null : doc.afterPath
  if (afterPath !== null && !nonEmpty(afterPath)) {
    throw new CurationStateError(
      'cursor-invalid',
      'a curation cursor needs a null or non-blank afterPath',
    )
  }
  if (!isHex64(doc.manifestFingerprint)) {
    throw new CurationStateError(
      'cursor-invalid',
      'a curation cursor needs the sha256 of the manifest it was walking',
    )
  }
  if (!nonEmpty(doc.scannedAt)) {
    throw new CurationStateError('cursor-invalid', 'a curation cursor needs a scannedAt timestamp')
  }
  return {
    version: CURSOR_SCHEMA,
    projectId,
    afterPath,
    ...(nonEmpty(doc.resumeCheck) ? { resumeCheck: doc.resumeCheck } : {}),
    scannedAt: doc.scannedAt,
    manifestFingerprint: doc.manifestFingerprint,
  }
}

/** Read one project's backfill cursor, or `null` when absent. @param {string} dataRoot @param {string} projectId @returns {Promise<object|null>} */
export async function readCurationCursor(dataRoot, projectId) {
  const raw = await readCurationJson(curationCursorPath(dataRoot, projectId), MAX_CURSOR_BYTES)
  return raw === null ? null : normalizeCursor(raw, requireProjectId(projectId))
}

/** Validate and persist one project's backfill cursor. @param {string} dataRoot @param {string} projectId @param {unknown} cursor @returns {Promise<object>} */
export async function writeCurationCursor(dataRoot, projectId, cursor) {
  const normalized = normalizeCursor(cursor, requireProjectId(projectId))
  await writeCurationJson(curationCursorPath(dataRoot, projectId), normalized, {
    maxBytes: MAX_CURSOR_BYTES,
  })
  return normalized
}

function normalizeScanRecord(raw, projectId, path) {
  if (!isPlainObject(raw))
    throw new CurationStateError('record-invalid', 'a scan record must be a plain object')
  const doc = /** @type {Record<string, any>} */ (raw)
  if (doc.version !== SCAN_RECORD_SCHEMA) {
    throw new CurationStateError(
      'record-version',
      `a scan record must be version ${SCAN_RECORD_SCHEMA}, not ${JSON.stringify(doc.version)}`,
    )
  }
  if (doc.projectId !== projectId || doc.path !== path) {
    throw new CurationStateError(
      'record-mismatch',
      `the scan record at ${path} describes ${JSON.stringify(doc.path)} of ${JSON.stringify(doc.projectId)}`,
    )
  }
  if (doc.status !== 'ok' && doc.status !== 'unexamined') {
    throw new CurationStateError('record-invalid', 'a scan record status must be ok or unexamined')
  }
  if (doc.hash !== null && typeof doc.hash !== 'string') {
    throw new CurationStateError('record-invalid', 'a scan record hash must be a string or null')
  }
  if (!Array.isArray(doc.findings)) {
    throw new CurationStateError('record-invalid', 'a scan record carries its finding list')
  }
  if (doc.status === 'ok' && (doc.entry === null || typeof doc.entry !== 'object')) {
    throw new CurationStateError('record-invalid', 'a covered scan record carries its entry')
  }
  return {
    version: SCAN_RECORD_SCHEMA,
    projectId,
    path,
    hash: doc.hash,
    size: Number.isSafeInteger(doc.size) ? doc.size : null,
    mtimeMs: Number.isFinite(doc.mtimeMs) ? doc.mtimeMs : null,
    ctimeMs: Number.isFinite(doc.ctimeMs) ? doc.ctimeMs : null,
    status: doc.status,
    reason: typeof doc.reason === 'string' ? doc.reason : null,
    inspectedAt: typeof doc.inspectedAt === 'string' ? doc.inspectedAt : null,
    findings: doc.findings,
    findingsTotal: Number.isSafeInteger(doc.findingsTotal)
      ? doc.findingsTotal
      : doc.findings.length,
    entry: doc.status === 'ok' ? doc.entry : null,
  }
}

/** Read one vault-relative path's scan record, or `null` when never inspected. @param {string} dataRoot @param {string} projectId @param {string} path @returns {Promise<object|null>} */
export async function readScanRecord(dataRoot, projectId, path) {
  const raw = await readCurationJson(
    curationRecordPath(dataRoot, projectId, path),
    MAX_SCAN_RECORD_BYTES,
  )
  return raw === null ? null : normalizeScanRecord(raw, requireProjectId(projectId), path)
}

/** Validate and persist one vault-relative path's scan record. @param {string} dataRoot @param {string} projectId @param {unknown} record @returns {Promise<object>} */
export async function writeScanRecord(dataRoot, projectId, record) {
  const path = isPlainObject(record) ? record.path : undefined
  const normalized = normalizeScanRecord(record, requireProjectId(projectId), path)
  await writeCurationJson(curationRecordPath(dataRoot, projectId, path), normalized, {
    maxBytes: MAX_SCAN_RECORD_BYTES,
  })
  return normalized
}

function normalizeChangedSet(raw, projectId) {
  if (!isPlainObject(raw))
    throw new CurationStateError('changed-invalid', 'a changed-path set must be a plain object')
  const doc = /** @type {Record<string, any>} */ (raw)
  if (doc.version !== CHANGED_SET_SCHEMA) {
    throw new CurationStateError(
      'changed-version',
      `a changed-path set must be version ${CHANGED_SET_SCHEMA}, not ${JSON.stringify(doc.version)}`,
    )
  }
  if (doc.projectId !== projectId) {
    throw new CurationStateError(
      'changed-project',
      `the changed-path set at this project's path names ${JSON.stringify(doc.projectId)}, not ${projectId}`,
    )
  }
  if (!Array.isArray(doc.paths)) {
    throw new CurationStateError('changed-invalid', 'a changed-path set carries its path list')
  }
  const paths = []
  for (const p of doc.paths) {
    if (!nonEmpty(p)) {
      throw new CurationStateError(
        'changed-invalid',
        `a changed-path set holds only non-blank paths, not ${JSON.stringify(p)}`,
      )
    }
    if (!paths.includes(p)) paths.push(p)
  }
  return {
    version: CHANGED_SET_SCHEMA,
    projectId,
    paths,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
  }
}

const writeChangedSet = (target, projectId, paths) =>
  writeCurationJson(
    target,
    { version: CHANGED_SET_SCHEMA, projectId, paths, updatedAt: new Date().toISOString() },
    { durable: true, maxBytes: MAX_CHANGED_SET_BYTES },
  )

/** Read the changed paths one project still owes an inspection. @param {{binding: object, dataRoot: string}} input @returns {Promise<string[]>} */
export async function readChangedSources({ binding, dataRoot }) {
  const project = requireCurationBinding(binding)
  const raw = await readCurationJson(
    curationChangedPath(dataRoot, project.projectId),
    MAX_CHANGED_SET_BYTES,
  )
  return raw === null ? [] : normalizeChangedSet(raw, project.projectId).paths
}

/** Durably enqueue one changed note path under the vault lock. @param {{binding: object, dataRoot: string, path: string, home?: string}} input @returns {Promise<{path: string, count: number, added: boolean, dropped: number, repaired: string|null}>} */
export async function enqueueChangedSource({ binding, dataRoot, path, home }) {
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  const relative = await requireProjectNotePath(project, path, { home })
  const target = curationChangedPath(dataRoot, project.projectId)
  return withVaultLock(
    binding,
    async () => {
      let existing = [],
        repaired = null
      try {
        const raw = await readCurationJson(target, MAX_CHANGED_SET_BYTES)
        if (raw !== null) existing = normalizeChangedSet(raw, project.projectId).paths
      } catch (error) {
        if (!(error instanceof CurationStateError)) throw error
        repaired = error.code
      }
      const added = !existing.includes(relative)
      const merged = added ? [...existing, relative] : [...existing]
      const dropped = Math.max(0, merged.length - MAX_CHANGED_PATHS)
      const paths = dropped > 0 ? merged.slice(dropped) : merged
      await writeChangedSet(target, project.projectId, paths)
      return { path: relative, count: paths.length, added, dropped, repaired }
    },
    { dataRoot, home },
  )
}

/** Drop changed paths that a durable view build has already inspected. @param {{binding: object, dataRoot: string, paths: string[], home?: string}} input @returns {Promise<{acknowledged: number, remaining: number}>} */
export async function ackChangedSources({ binding, dataRoot, paths, home }) {
  const project = requireCurationBinding(binding)
  requireCurationDataRoot(dataRoot)
  reqRange(Array.isArray(paths), 'ackChangedSources needs an array of paths')
  const target = curationChangedPath(dataRoot, project.projectId),
    wanted = new Set(paths)
  return withVaultLock(
    binding,
    async () => {
      const raw = await readCurationJson(target, MAX_CHANGED_SET_BYTES)
      const existing = raw === null ? [] : normalizeChangedSet(raw, project.projectId).paths
      const remaining = existing.filter((p) => !wanted.has(p))
      if (remaining.length !== existing.length)
        await writeChangedSet(target, project.projectId, remaining)
      return { acknowledged: existing.length - remaining.length, remaining: remaining.length }
    },
    { dataRoot, home },
  )
}

/** Read one project's stored view JSON, returning `null` on missing/corrupt/mismatched cache. @param {string} dataRoot @param {string} projectId @returns {Promise<object|null>} */
export async function readCurationViewJson(dataRoot, projectId) {
  const id = requireProjectId(projectId)
  try {
    const raw = await readCurationJson(curationViewPath(dataRoot, id), MAX_VIEW_BYTES)
    return isPlainObject(raw) && raw.version === VIEW_DOCUMENT_SCHEMA && raw.projectId === id
      ? raw
      : null
  } catch (error) {
    if (!(error instanceof CurationStateError)) throw error
    return null
  }
}

/** Validate version, project and size, then replace one project's view JSON atomically. @param {string} dataRoot @param {string} projectId @param {*} view @returns {Promise<object>} */
export async function writeCurationViewJson(dataRoot, projectId, view) {
  const id = requireProjectId(projectId)
  if (!isPlainObject(view))
    throw new CurationStateError('view-invalid', 'a curation view must be a plain object')
  if (view.version !== VIEW_DOCUMENT_SCHEMA) {
    throw new CurationStateError(
      'view-version',
      `a curation view must be version ${VIEW_DOCUMENT_SCHEMA}, not ${JSON.stringify(view.version)}`,
    )
  }
  if (view.projectId !== id) {
    throw new CurationStateError(
      'view-project',
      `the curation view at this project's path names ${JSON.stringify(view.projectId)}, not ${id}`,
    )
  }
  await writeCurationJson(curationViewPath(dataRoot, id), view, { maxBytes: MAX_VIEW_BYTES })
  return view
}
