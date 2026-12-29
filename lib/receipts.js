// @ts-check
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveDataRoot, resolveVaultRoot } from './paths.js'
import { isUuidV4 } from './pointer.js'
import { readPrivateJson, writePrivateJsonAtomic } from './private-state.js'
import { sha256Hex } from './registry.js'

export const RECEIPT_SCHEMA = 1
export const LOG_RELATIVE_PATH = '_meta/log.md'

export class ReceiptError extends Error {
  /** @param {string} code @param {string} message @param {{ cause?: Error }} [options] */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ReceiptError'
    this.code = code
  }
}

const fail = (code, message, cause) => {
  throw new ReceiptError(code, message, cause === undefined ? undefined : { cause })
}

/**
 * @param {object} binding
 * @param {{ home?: string }} [options]
 * @returns {Promise<{vaultRoot: string, vaultExists: boolean, vaultHash: string, projectId: string|null, areaId?: string}>}
 */
export async function vaultIdentity(binding, { home = homedir() } = {}) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    fail('binding-invalid', 'a bound project binding is required')
  }
  const library = binding.kind === 'library'
  if (!library && binding.kind !== undefined && binding.kind !== 'bound') {
    fail('binding-invalid', `unexpected binding kind ${JSON.stringify(binding.kind)}`)
  }
  if (
    library ? binding.projectId !== null || binding.atRoot === true : !isUuidV4(binding.projectId)
  ) {
    fail('binding-invalid', 'expected a project UUIDv4 or a personal library with no project')
  }
  if ((library || binding.areaId !== undefined) && !isUuidV4(binding.areaId)) {
    fail('binding-invalid', 'binding.areaId must be a UUIDv4')
  }
  if (typeof binding.vaultRoot !== 'string' || !binding.vaultRoot.trim()) {
    fail('binding-invalid', 'binding.vaultRoot must be a non-blank path')
  }
  const vault = await resolveVaultRoot(binding.vaultRoot, { home })
  if (binding.areaId && binding.vaultRoot !== vault.root) {
    fail('context-changed', 'The scoped vault path now resolves to another location')
  }
  return {
    vaultRoot: vault.root,
    vaultExists: vault.exists,
    vaultHash: sha256Hex(vault.root),
    projectId: binding.projectId,
    // A root write must still replay a receipt from before area support.
    ...(binding.areaId && !binding.atRoot ? { areaId: binding.areaId } : {}),
  }
}

/** @param {string} key @returns {string} */
export function receiptKeyHash(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new RangeError('the idempotency key must be a non-blank string')
  }
  return sha256Hex(key)
}

/** @typedef {string|{projectId: string|null, areaId?: string}} ReceiptTarget */

/** @param {ReceiptTarget} target */
function receiptDirectory(target) {
  if (typeof target === 'string') return target
  const { projectId, areaId } = target
  if (areaId === undefined) return projectId
  return projectId === null ? join('library', areaId) : join(projectId, 'areas', areaId)
}

/** @param {string} dataRoot @param {string} vaultHash @param {ReceiptTarget} target @param {string} key */
export const receiptStorePath = (dataRoot, vaultHash, target, key) =>
  join(dataRoot, 'receipts', vaultHash, receiptDirectory(target), `${receiptKeyHash(key)}.json`)

/** @param {string} dataRoot @param {string} vaultHash @param {ReceiptTarget} target @param {string} txId */
export const failureRecordPath = (dataRoot, vaultHash, target, txId) =>
  join(dataRoot, 'receipts', vaultHash, receiptDirectory(target), 'failures', `${txId}.json`)

/**
 * @param {object} input
 * @param {string} input.txId
 * @param {string|null} [input.idempotencyKey]
 * @param {string|null} [input.sessionId]
 * @param {number|null} [input.fromSeq]
 * @param {number|null} [input.toSeq]
 * @param {string} input.action
 * @param {string[]} input.paths
 * @param {Record<string, string|null>} input.beforeHashes
 * @param {Record<string, string>} input.afterHashes
 * @param {object} input.result
 * @param {string} [input.at]
 * @returns {object}
 */
export function makeReceipt({
  txId,
  idempotencyKey = null,
  sessionId = null,
  fromSeq = null,
  toSeq = null,
  action,
  paths,
  beforeHashes,
  afterHashes,
  result,
  at = new Date().toISOString(),
}) {
  return {
    schema: RECEIPT_SCHEMA,
    txId,
    idempotencyKey,
    sessionId,
    fromSeq,
    toSeq,
    action,
    paths: [...paths],
    beforeHashes: { ...beforeHashes },
    afterHashes: { ...afterHashes },
    result: { ...result },
    at,
  }
}

/** @param {object} receipt @returns {string} */
export function renderLogEntry(receipt) {
  const lines = [`## ${receipt.at} — ${receipt.action}`, '', `- txId: \`${receipt.txId}\``]
  if (receipt.idempotencyKey != null) lines.push(`- idempotencyKey: \`${receipt.idempotencyKey}\``)
  if (receipt.sessionId != null) {
    lines.push(
      `- session: \`${receipt.sessionId}\` seq ${receipt.fromSeq ?? '?'}–${receipt.toSeq ?? '?'}`,
    )
  }
  const { status, created = 0, updated = 0, skipped = 0, index = 'none' } = receipt.result ?? {}
  lines.push(
    `- result: ${status}（新建 ${created}，更新 ${updated}，跳过 ${skipped}；索引 ${index}）`,
  )
  lines.push('- paths:')
  for (const path of receipt.paths ?? []) {
    lines.push(
      `  - \`${path}\` ${shortHash(receipt.beforeHashes?.[path] ?? null)} → ${shortHash(receipt.afterHashes?.[path] ?? null)}`,
    )
  }
  lines.push('')
  return `${lines.join('\n')}\n`
}

/** @param {string} existingText @param {string} entry @returns {string} */
export function appendLogEntry(existingText, entry) {
  const base = existingText ?? ''
  if (base.endsWith(entry)) return base
  if (base.length === 0) return entry
  const sep = base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n'
  return `${base}${sep}${entry}`
}

/** @param {string} path @param {string} [root] @returns {Promise<object|null>} */
export async function readReceiptRecord(path, root = undefined) {
  try {
    return await readPrivateJson(path, { root })
  } catch (error) {
    if (error.code === 'state-corrupt') {
      fail('receipt-corrupt', `the receipt at ${path} is not valid JSON`, error)
    }
    fail(
      'receipt-unreadable',
      `cannot read the receipt at ${path}: ${error.code ?? error.message}`,
      error,
    )
  }
}

/** @param {string} path @param {unknown} value @param {string} [root] @returns {Promise<void>} */
export async function writeJsonAtomic(path, value, root = undefined) {
  await writePrivateJsonAtomic(path, value, { root })
}

/** @type {(path: string, receipt: object, root?: string) => Promise<void>} */
export const writeReceiptRecord = writeJsonAtomic

/**
 * @param {object} binding
 * @param {string} key
 * @param {{ dataRoot?: string, home?: string }} [options]
 * @returns {Promise<object|null>}
 */
export async function findReceipt(
  binding,
  key,
  { dataRoot = resolveDataRoot(), home = homedir() } = {},
) {
  const identity = await vaultIdentity(binding, { home })
  const receipt = await readReceiptRecord(
    receiptStorePath(dataRoot, identity.vaultHash, identity, key),
    dataRoot,
  )
  if (receipt !== null) await binding.checkTarget?.(identity)
  return receipt
}

const shortHash = (hash) => (hash == null ? '∅' : `sha256:${hash.slice(0, 12)}`)
