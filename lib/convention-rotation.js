import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  privateIdentity,
  readPrivateJson,
  withPrivateLock,
  writePrivateJson,
} from './delivery-state.js'
import { sha256Hex } from './routing.js'

export const CONVENTION_ROTATION_SCHEMA = 1
export const CONVENTION_PREVIEW_LIMIT = 5
export const CONVENTION_STATE_MAX_BYTES = 8 * 1024

/** @param {string} line @returns {string} */
export const conventionUnitHash = (line) => sha256Hex(String(line))

/** @param {string[]} units @returns {string} */
export const inventoryFingerprint = (units) =>
  sha256Hex((Array.isArray(units) ? units.map(String) : []).join('\n'))

/**
 * @param {object} input
 * @param {string[]} input.units
 * @param {string|null} [input.anchorHash]
 * @param {number} [input.limit]
 * @returns {{selected: {line: string, hash: string, index: number}[], anchorHash: string|null, wrapped: boolean, start: number}}
 */
export function rotateConventions({ units, anchorHash = null, limit = CONVENTION_PREVIEW_LIMIT }) {
  const lines = Array.isArray(units) ? units.map((line) => String(line)) : []
  const hashes = lines.map((line) => conventionUnitHash(line))
  if (lines.length === 0) return { selected: [], anchorHash: null, wrapped: false, start: 0 }
  if (lines.length <= limit) {
    const selected = lines.map((line, index) => ({ line, hash: hashes[index], index }))
    return { selected, anchorHash: hashes[hashes.length - 1], wrapped: false, start: 0 }
  }
  const anchorIndex = anchorHash === null ? -1 : hashes.indexOf(anchorHash)
  const start = anchorIndex === -1 ? 0 : anchorIndex + 1
  const selected = []
  for (let step = 0; step < limit; step += 1) {
    const index = (start + step) % lines.length
    selected.push({ line: lines[index], hash: hashes[index], index })
  }
  return {
    selected,
    anchorHash: selected[selected.length - 1].hash,
    wrapped: start + limit > lines.length,
    start,
  }
}

/** @param {{dataRoot: string, vaultHash: string, projectId: string}} input @returns {string} */
export function conventionCursorPath({ dataRoot, vaultHash, projectId }) {
  return join(dataRoot, 'cursors', vaultHash, projectId, 'conventions.json')
}

function emptyCursor() {
  return { schema: CONVENTION_ROTATION_SCHEMA, revision: 0, fingerprint: null, anchorHash: null }
}

async function cursorTarget({ binding, dataRoot, home }) {
  const identity = await privateIdentity(binding, { home: home ?? homedir() })
  return {
    identity,
    path: conventionCursorPath({
      dataRoot,
      vaultHash: identity.vaultHash,
      projectId: identity.projectId,
    }),
  }
}

/** @param {{binding: object, dataRoot: string, home?: string}} input @returns {Promise<object>} */
export async function readConventionCursor({ binding, dataRoot, home }) {
  const { identity, path } = await cursorTarget({ binding, dataRoot, home })
  const read = await readPrivateJson({
    path,
    root: join(dataRoot, 'cursors'),
    maxBytes: CONVENTION_STATE_MAX_BYTES,
  })
  const base = {
    vaultHash: identity.vaultHash,
    projectId: identity.projectId,
    path,
    corrupt: read.corrupt,
    symlink: read.symlink,
    degraded: read.degraded,
  }
  if (read.symlink || read.corrupt || read.missing) return { ...base, state: emptyCursor() }
  const value = read.value
  if (
    value.schema !== CONVENTION_ROTATION_SCHEMA ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !(value.fingerprint === null || typeof value.fingerprint === 'string') ||
    !(value.anchorHash === null || typeof value.anchorHash === 'string')
  ) {
    return { ...base, corrupt: true, degraded: true, state: emptyCursor() }
  }
  return {
    ...base,
    state: {
      schema: CONVENTION_ROTATION_SCHEMA,
      revision: value.revision,
      fingerprint: value.fingerprint,
      anchorHash: value.anchorHash,
    },
  }
}

/** @param {{binding: object, dataRoot: string, units: string[], limit?: number, home?: string}} input @returns {Promise<object>} */
export async function prepareConventionPreview({
  binding,
  dataRoot,
  units,
  limit = CONVENTION_PREVIEW_LIMIT,
  home,
}) {
  const read = await readConventionCursor({ binding, dataRoot, home })
  const lines = Array.isArray(units) ? units.map((line) => String(line)) : []
  const selection = rotateConventions({ units: lines, anchorHash: read.state.anchorHash, limit })
  return {
    lines: selection.selected.map((entry) => entry.line),
    rotation: {
      revision: read.state.revision,
      fingerprint: inventoryFingerprint(lines),
      anchorHash: selection.anchorHash,
      selectedHashes: selection.selected.map((entry) => entry.hash),
      wrapped: selection.wrapped,
      vaultHash: read.vaultHash,
    },
    state: read.state,
    degraded: read.degraded,
    corrupt: read.corrupt,
    symlink: read.symlink,
    vaultHash: read.vaultHash,
    path: read.path,
  }
}

/** @param {{binding: object, dataRoot: string, expectedRevision: number, fingerprint: string, anchorHash: string|null, home?: string}} input @returns {Promise<{advanced: boolean, stale?: boolean, revision?: number}>} */
export async function advanceConventionCursor({
  binding,
  dataRoot,
  expectedRevision,
  fingerprint,
  anchorHash,
  home,
}) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new RangeError('the expected convention revision must be a non-negative integer')
  }
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/u.test(fingerprint)) {
    throw new RangeError('the convention inventory fingerprint must be a sha256 hex digest')
  }
  if (
    anchorHash !== null &&
    (typeof anchorHash !== 'string' || !/^[0-9a-f]{64}$/u.test(anchorHash))
  ) {
    throw new RangeError('the convention anchor must be a sha256 hex digest or null')
  }
  const { path } = await cursorTarget({ binding, dataRoot, home })
  const root = join(dataRoot, 'cursors')
  return withPrivateLock({ path, root }, async () => {
    const read = await readPrivateJson({ path, root, maxBytes: CONVENTION_STATE_MAX_BYTES })
    const current =
      read.value !== null &&
      read.value.schema === CONVENTION_ROTATION_SCHEMA &&
      Number.isSafeInteger(read.value.revision)
        ? read.value.revision
        : 0
    if (current !== expectedRevision) return { advanced: false, stale: true, revision: current }
    const next = {
      schema: CONVENTION_ROTATION_SCHEMA,
      revision: expectedRevision + 1,
      fingerprint,
      anchorHash,
    }
    await writePrivateJson({ path, root, value: next })
    return { advanced: true, revision: next.revision }
  })
}
