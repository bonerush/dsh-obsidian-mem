// @ts-check
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { resolveDataRoot, resolveVaultRoot } from './paths.js'
import { isUuidV4 } from './pointer.js'
import { writePrivateJsonAtomic } from './private-state.js'
import { sha256Hex } from './registry.js'

/** Schema version of a persisted receipt. */
export const RECEIPT_SCHEMA = 1
/** Vault-relative, append-only receipt log. */
export const LOG_RELATIVE_PATH = '_meta/log.md'

/** A receipt or binding that cannot be trusted. */
export class ReceiptError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: Error }} [options]
   */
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
 * Resolve the bound vault root hash and project identity for transactions/receipts.
 * @param {object} binding
 * @param {{ home?: string }} [options]
 * @returns {Promise<{vaultRoot: string, vaultExists: boolean, vaultHash: string, projectId: string}>}
 */
export async function vaultIdentity(binding, { home = homedir() } = {}) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    fail('binding-invalid', 'a bound project binding is required')
  }
  if (binding.kind !== undefined && binding.kind !== 'bound') {
    fail('binding-invalid', `expected a bound binding, not ${JSON.stringify(binding.kind)}`)
  }
  if (!isUuidV4(binding.projectId)) fail('binding-invalid', 'binding.projectId must be a UUIDv4')
  if (typeof binding.vaultRoot !== 'string' || !binding.vaultRoot.trim()) {
    fail('binding-invalid', 'binding.vaultRoot must be a non-blank path')
  }
  const vault = await resolveVaultRoot(binding.vaultRoot, { home })
  return {
    vaultRoot: vault.root,
    vaultExists: vault.exists,
    vaultHash: sha256Hex(vault.root),
    projectId: binding.projectId,
  }
}

/**
 * Sha256 hex filename hash for an idempotency key.
 * @param {string} key
 * @returns {string}
 */
export function receiptKeyHash(key) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new RangeError('the idempotency key must be a non-blank string')
  }
  return sha256Hex(key)
}

/** @param {string} dataRoot @param {string} vaultHash @param {string} projectId @param {string} key @returns {string} */
export const receiptStorePath = (dataRoot, vaultHash, projectId, key) =>
  join(dataRoot, 'receipts', vaultHash, projectId, `${receiptKeyHash(key)}.json`)

/** @param {string} dataRoot @param {string} vaultHash @param {string} projectId @param {string} txId @returns {string} */
export const failureRecordPath = (dataRoot, vaultHash, projectId, txId) =>
  join(dataRoot, 'receipts', vaultHash, projectId, 'failures', `${txId}.json`)

/**
 * Build the structured receipt object for a transaction.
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

/**
 * Render the Markdown block appended to `_meta/log.md` for a receipt.
 * @param {object} receipt
 * @returns {string}
 */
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

/**
 * Idempotently append a rendered log block to existing `_meta/log.md` content.
 * @param {string} existingText
 * @param {string} entry
 * @returns {string}
 */
export function appendLogEntry(existingText, entry) {
  const base = existingText ?? ''
  if (base.endsWith(entry)) return base
  if (base.length === 0) return entry
  const sep = base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n'
  return `${base}${sep}${entry}`
}

/**
 * Read and parse a stored receipt JSON file (`null` when absent).
 * @param {string} path
 * @returns {Promise<object|null>}
 */
export async function readReceiptRecord(path) {
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail(
      'receipt-unreadable',
      `cannot read the receipt at ${path}: ${error.code ?? error.message}`,
      error,
    )
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    fail('receipt-corrupt', `the receipt at ${path} is not valid JSON`, error)
  }
}

/** @param {string} path @param {object} receipt @returns {Promise<void>} */
export async function writeReceiptRecord(path, receipt) {
  await writeJsonAtomic(path, receipt)
}

/**
 * Look up a stored receipt by idempotency key for `binding`.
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
  return readReceiptRecord(receiptStorePath(dataRoot, identity.vaultHash, identity.projectId, key))
}

/** @param {string} path @param {unknown} value @returns {Promise<void>} */
export async function writeJsonAtomic(path, value) {
  await writePrivateJsonAtomic(path, value)
}

const shortHash = (hash) => (hash == null ? '∅' : `sha256:${hash.slice(0, 12)}`)
