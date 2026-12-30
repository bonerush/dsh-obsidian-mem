// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import { blood } from './blood.js'

import {
  FALLBACK_BASENAME,
  MAX_FILENAME_BYTES,
  safeBasename,
  trimEdge,
  truncateToBytes,
} from './naming.js'

export const GENERATED_BEGIN_PATTERN = /<!-- obsidian-mem:generated begin sha256:([0-9a-f]{64}) -->/
export const GENERATED_END_MARKER = '<!-- obsidian-mem:generated end -->'
export const NOTE_EXTENSION = '.md'
export { MAX_FILENAME_BYTES }

export const INBOX_DIRECTORY = 'Inbox'
const catalog = blood('catalog', {})
export const MEMORY_TYPES = Object.freeze(catalog.map((entry) => entry.name))
export const TYPE_ALIASES = Object.freeze({ invariant: 'convention' })
export const TYPE_DIRECTORIES = Object.freeze({
  ...Object.fromEntries(
    catalog
      .filter((entry) => entry.directory && entry.name !== 'method')
      .map((entry) => [entry.name, entry.directory]),
  ),
  inbox: INBOX_DIRECTORY,
})
export const TYPE_PREFIXES = Object.freeze(
  Object.fromEntries(catalog.map((entry) => [entry.name, entry.prefix])),
)
export const METHOD_DIRECTORY = catalog.find((entry) => entry.name === 'method').directory
const NOTE_ID_PATTERN =
  /^(?:doc|dec|got|con|log|hub|glo|met)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const BASENAME_BUDGET = MAX_FILENAME_BYTES - Buffer.byteLength(NOTE_EXTENSION, 'utf8')

export class MemoryError extends Error {
  /** @param {string} code @param {string} message @param {{ cause?: Error, details?: object }} [options] */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'MemoryError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

/** @param {Buffer|Uint8Array|string} value */
export const sha256Hex = (value) => createHash('sha256').update(value).digest('hex')

/** @param {string} type @returns {string} */
export function normalizeType(type) {
  const resolved = TYPE_ALIASES[type] ?? type
  if (!MEMORY_TYPES.includes(resolved)) {
    throw new RangeError(
      `type must be one of ${MEMORY_TYPES.join(', ')} (or the alias invariant): ${JSON.stringify(type)}`,
    )
  }
  return resolved
}

/** @param {string} type */
export const typePrefix = (type) => TYPE_PREFIXES[normalizeType(type)]

/** @param {string} type */
export const noteIdFor = (type) => `${typePrefix(type)}-${randomUUID()}`

/** @param {unknown} id */
export const isValidNoteId = (id) => typeof id === 'string' && NOTE_ID_PATTERN.test(id)

function destination(binding, type, inbox) {
  return blood('route', {
    kind: normalizeType(type),
    base: projectDirectory(binding),
    library: binding.kind === 'library',
    area: binding.areaId && !binding.atRoot ? String(binding.areaId) : '',
    inbox: inbox === true,
  })
}

/** @param {object} binding @param {string} type @param {{ inbox?: boolean }} [options] @returns {string} */
export function directoryFor(binding, type, { inbox = false } = {}) {
  return destination(binding, type, inbox).directory
}

/** @param {object} binding @param {string} type @param {{ inbox?: boolean }} [options] @returns {string|null} */
export function mocPathFor(binding, type, { inbox = false } = {}) {
  return destination(binding, type, inbox).moc || null
}

/**
 * @param {object} binding
 * @param {string} type
 * @param {string} title
 * @param {{ today?: string, adrNumber?: number, existingNames?: string[], inbox?: boolean, id?: string }} [options]
 * @returns {string}
 */
export function routeNote(binding, type, title, options = {}) {
  const { today, adrNumber = 1, existingNames = [], inbox = false } = options
  const { directory, naming } = destination(binding, type, inbox)
  if (naming === 'id') {
    if (!isValidNoteId(options.id)) throw new RangeError('a library note needs its stable id')
    return `${directory}/${options.id}${NOTE_EXTENSION}`
  }
  if (naming === 'day') return `${directory}/${requireDay(today)}${NOTE_EXTENSION}`
  if (naming === 'index' || naming === 'glossary') return `${directory}/${naming}${NOTE_EXTENSION}`
  if (naming !== 'title' && (!Number.isSafeInteger(adrNumber) || adrNumber < 1)) {
    throw new RangeError(`adrNumber must be a positive integer: ${JSON.stringify(adrNumber)}`)
  }
  const t = requireText(title, 'title')
  const raw = naming === 'adr' ? `ADR-${adrNumber}-${t}` : t
  return `${directory}/${fitFilename(safeBasename(raw, existingNames))}${NOTE_EXTENSION}`
}

/**
 * @param {string} text
 * @returns {{beginStart: number, beginMarker: string, bodyStart: number, bodyEnd: number, body: string, endStart: number, declaredHash: string, matches: boolean}|null}
 */
export function locateGeneratedBlock(text) {
  if (typeof text !== 'string') throw new RangeError('text must be a string')
  const opening = GENERATED_BEGIN_PATTERN.exec(text)
  if (opening === null) return null
  const beginStart = opening.index
  const after = beginStart + opening[0].length
  const bodyStart = text.startsWith('\r\n', after)
    ? after + 2
    : text[after] === '\n'
      ? after + 1
      : after
  const endStart = text.indexOf(GENERATED_END_MARKER, bodyStart)
  if (endStart === -1) return null
  let bodyEnd = endStart
  if (text[bodyEnd - 1] === '\n') bodyEnd -= 1
  if (text[bodyEnd - 1] === '\r') bodyEnd -= 1
  bodyEnd = Math.max(bodyStart, bodyEnd)
  const body = text.slice(bodyStart, bodyEnd)
  return {
    beginStart,
    beginMarker: opening[0],
    bodyStart,
    bodyEnd,
    body,
    endStart,
    declaredHash: opening[1],
    matches: sha256Hex(body) === opening[1],
  }
}

/** @param {string} text @param {string} line @returns {string|null} */
export function appendGeneratedLine(text, line) {
  return changeGeneratedLines(text, (lines) => (lines.includes(line) ? lines : [...lines, line]))
}

/** A renamed title can differ from the link alias. The target stays stable.
 * @param {string} text @param {string} path
 */
export function removeGeneratedLink(text, path) {
  const link = `- [[${path.replace(/\.md$/, '')}|`
  const row = /^- \[\[(?:[^|[\]\r\n/]+\/)+[^|[\]\r\n/]+\|[^\r\n]+\]\]\r?$/u
  return changeGeneratedLines(text, (lines) => {
    if (lines.some((line) => !row.test(line)))
      throw new MemoryError('generated-block-conflict', 'The navigation contains incomplete links')
    return lines.filter((line) => !line.startsWith(link))
  })
}

function changeGeneratedLines(text, edit) {
  const block = locateGeneratedBlock(text)
  if (block === null) {
    throw new MemoryError(
      'generated-block-missing',
      'the MOC has no `obsidian-mem:generated` region to write into',
    )
  }
  if (!block.matches) {
    throw new MemoryError(
      'generated-block-conflict',
      'the generated region was edited by hand (its declared sha256 no longer matches its body); refusing to overwrite the human revision',
      { details: { declaredHash: block.declaredHash, actualHash: sha256Hex(block.body) } },
    )
  }
  const lines = block.body === '' ? [] : block.body.split('\n')
  const nextBody = edit(lines).join('\n')
  if (nextBody === block.body) return null
  const nextMarker = `<!-- obsidian-mem:generated begin sha256:${sha256Hex(nextBody)} -->`
  return `${text.slice(0, block.beginStart)}${nextMarker}${text.slice(block.beginStart + block.beginMarker.length, block.bodyStart)}${nextBody}${text.slice(block.bodyEnd)}`
}

/** @param {string} vaultRelativePath */
export const wikilinkLine = (vaultRelativePath, title) =>
  `- [[${String(vaultRelativePath).replace(/\.md$/, '')}|${String(title).replace(/[\r\n\u2028\u2029]+/gu, ' ')}]]`

function fitFilename(name) {
  if (Buffer.byteLength(name, 'utf8') <= BASENAME_BUDGET) return name
  const kept = trimEdge(truncateToBytes(name, BASENAME_BUDGET))
  return kept === '' ? FALLBACK_BASENAME : kept
}

/** @param {object} binding */
export function projectDirectory(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    throw new RangeError('a bound project binding is required')
  }
  if (typeof binding.relativeDir !== 'string' || !binding.relativeDir.trim()) {
    throw new RangeError('binding.relativeDir must be a non-blank vault-relative path')
  }
  return binding.relativeDir.replace(/\/+$/, '')
}

/** @param {unknown} value */
export function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RangeError(`${field} must be a non-blank string`)
  }
  return value
}

function requireDay(today) {
  if (typeof today !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    throw new RangeError(`a day log needs today as YYYY-MM-DD: ${JSON.stringify(today)}`)
  }
  return today
}
