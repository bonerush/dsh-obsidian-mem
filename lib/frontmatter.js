import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isMap, parseDocument } from 'yaml'

import { resolveVaultRoot } from './paths.js'
import { walkVaultTree } from './vault-walk.js'

/** Maximum bytes scanned from byte 0 looking for the closing `---` frontmatter marker. */
export const FRONTMATTER_SCAN_LIMIT = 65_536
/** Maximum note files read by {@link validateKnownPropertyTypes} before stopping. */
export const PROPERTY_PREFLIGHT_MAX_FILES = 5_000

/** Closed §6.4 frontmatter property vocabulary and expected Obsidian property types. */
export const OWNED_FIELD_TYPES = Object.freeze({
  id: 'text',
  type: 'text',
  title: 'text',
  status: 'text',
  created: 'date',
  updated: 'date',
  tags: 'tags',
  project: 'text-or-null',
  source: 'text',
  session: 'text-or-null',
  harness: 'text',
  trust: 'text',
  confidence: 'number-or-null',
  assertion: 'text-or-null',
  supersedes: 'text-or-null',
  superseded_by: 'text-or-null',
  review_after: 'date-or-null',
})
/** Ordered list of owned property names from {@link OWNED_FIELD_TYPES}. */
export const OWNED_FIELDS = Object.freeze(Object.keys(OWNED_FIELD_TYPES))

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const OPENING_MARKER = /^---[ \t]*(\r?\n)/
const BOM = Object.freeze([0xef, 0xbb, 0xbf])
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** Refusal thrown when frontmatter cannot be parsed or patched without rewriting user bytes. */
export class FrontmatterError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'FrontmatterError'
    this.code = code
    if (options.details !== undefined) this.details = options.details
  }
}

const fail = (code, message, options) => {
  throw new FrontmatterError(code, message, options)
}

/** Parse a note buffer (or bounded prefix) into `{ hasFrontmatter, data, body, bodyBytes, bodyOffset, frontmatter }`. */
export function parseNote(bytes, { truncated = false } = {}) {
  const p = parseFrontmatterBytes(bytes, { truncated })
  return p.hasFrontmatter
    ? {
        hasFrontmatter: true,
        data: plainDoc(p.document),
        body: p.text.slice(p.bodyStartChar),
        bodyBytes: p.bytes.subarray(p.bodyStartByte),
        bodyOffset: p.bodyStartByte,
        frontmatter: p.frontmatterText,
      }
    : {
        hasFrontmatter: false,
        data: null,
        body: p.text,
        bodyBytes: p.bytes.subarray(0),
        bodyOffset: 0,
        frontmatter: '',
      }
}

/** Render an owned §6.4 property value as a YAML token verified to round-trip cleanly. */
export function serializeOwnedValue(key, value) {
  const kind = OWNED_FIELD_TYPES[key]
  if (kind === undefined) {
    throw new RangeError(`${JSON.stringify(key)} is not one of the §6.4 owned properties`)
  }
  const token = renderToken(key, kind, value)
  const check = parseDocument(`${key}: ${token}`, { uniqueKeys: true })
  const roundTripped = check.errors.length > 0 ? undefined : plainDoc(check)[key]
  if (check.errors.length > 0 || !sameValue(roundTripped, value)) {
    throw new RangeError(`the rendered ${key} value does not round-trip through YAML: ${token}`)
  }
  return token
}

/** Byte-preservingly patch owned §6.4 frontmatter fields in `bytes` after checking `expectedHash`. */
export function patchOwnedFields(bytes, changes, expectedHash) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new RangeError('changes must be a plain object of owned fields')
  }
  if (typeof expectedHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedHash)) {
    throw new RangeError('expectedHash must be the lowercase hex sha256 of the bytes being patched')
  }
  const parsed = parseFrontmatterBytes(bytes)
  if (!parsed.hasFrontmatter) {
    fail(
      'no-frontmatter',
      'the note has no frontmatter block at byte 0, so no field can be replaced in place',
    )
  }
  const actualHash = createHash('sha256').update(parsed.bytes).digest('hex')
  if (actualHash !== expectedHash) {
    fail(
      'hash-mismatch',
      'the note changed after it was read; refusing to overwrite a newer revision',
      {
        details: { expectedHash, actualHash },
      },
    )
  }

  const current = plainDoc(parsed.document)
  const edits = []
  Object.entries(changes).forEach(([key, value], order) => {
    if (!Object.hasOwn(OWNED_FIELD_TYPES, key)) {
      throw new RangeError(`${JSON.stringify(key)} is not one of the §6.4 owned properties`)
    }
    const token = serializeOwnedValue(key, value)
    const item = mapItem(parsed.map, key)
    if (!item) {
      edits.push({ kind: 'insert', key, token, order, charStart: parsed.contentEndChar })
      return
    }
    const node = item.value
    if (!node || !Array.isArray(node.range) || node.range[0] === node.range[1]) {
      fail(
        'unlocatable-value',
        `${key} has no replaceable value range (an empty value would need the file rewritten)`,
      )
    }
    assertVisibleType(key, node, current[key])
    if (sameValue(current[key], value)) return
    assertNoCommentInside(key, node)
    let charEnd = parsed.contentStartChar + node.range[1]
    if (parsed.text[charEnd - 1] === '\n') charEnd -= 1
    if (parsed.text[charEnd - 1] === '\r') charEnd -= 1
    edits.push({
      kind: 'replace',
      key,
      token,
      order,
      charStart: parsed.contentStartChar + node.range[0],
      charEnd,
    })
  })
  if (edits.length === 0) return Buffer.from(parsed.bytes)

  edits.sort((a, b) => b.charStart - a.charStart || b.order - a.order)
  let output = Buffer.from(parsed.bytes)
  for (const edit of edits) {
    const start = byteOffsetOf(parsed.text, edit.charStart)
    if (edit.kind === 'insert') {
      const line = Buffer.from(`${edit.key}: ${edit.token}${parsed.lineEnding}`, 'utf8')
      output = Buffer.concat([output.subarray(0, start), line, output.subarray(start)])
    } else {
      const end = byteOffsetOf(parsed.text, edit.charEnd)
      output = Buffer.concat([
        output.subarray(0, start),
        Buffer.from(edit.token, 'utf8'),
        output.subarray(end),
      ])
    }
  }
  assertPatchIsFaithful(parsed, output, changes)
  return output
}

/** Validate that a freshly rendered note parses cleanly with only round-tripping §6.4 properties. */
export function assertOwnedFrontmatter(text, { path = 'note' } = {}) {
  let note
  try {
    note = parseNote(Buffer.from(String(text), 'utf8'))
  } catch (error) {
    fail('template-invalid', `${path} was not rendered as a valid note: ${error.message}`, {
      cause: error,
    })
  }
  if (!note.hasFrontmatter) {
    fail('no-frontmatter', `${path} was rendered without a frontmatter block`)
  }
  for (const [key, value] of Object.entries(note.data ?? {})) {
    if (!Object.hasOwn(OWNED_FIELD_TYPES, key)) {
      fail(
        'unknown-property',
        `${path} writes ${JSON.stringify(key)}, which is outside the §6.4 vocabulary`,
      )
    }
    try {
      serializeOwnedValue(key, value)
    } catch (error) {
      fail(
        'property-type-conflict',
        `${path} writes ${key} as a value the §6.4 ${OWNED_FIELD_TYPES[key]} type cannot round-trip: ${error.message}`,
        { cause: error },
      )
    }
  }
  return note
}

/** Preflight vault notes (bounded scan) for §6.4 property type conflicts or unreadable files. */
export async function validateKnownPropertyTypes(
  vaultRoot,
  { home = homedir(), maxFiles = PROPERTY_PREFLIGHT_MAX_FILES } = {},
) {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) {
    throw new RangeError('vaultRoot must be a non-blank path')
  }
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new RangeError('maxFiles must be a positive integer')
  }
  const vault = await resolveVaultRoot(vaultRoot, { home })
  if (!vault.exists) return { conflicts: [], scanned: 0 }

  const inventory = await listNotePaths(vault.root, maxFiles)
  const conflicts = [...inventory.conflicts]
  let scanned = 0
  for (const relativePath of inventory.paths) {
    scanned += 1
    let head
    try {
      head = await readNoteHead(join(vault.root, ...relativePath.split('/')))
    } catch (error) {
      conflicts.push({
        path: relativePath,
        reason: 'unreadable',
        message: `cannot read ${relativePath}: ${error.code ?? error.message}`,
      })
      continue
    }
    let parsed
    try {
      parsed = parseFrontmatterBytes(head.bytes, { truncated: head.truncated })
    } catch (error) {
      if (!(error instanceof FrontmatterError)) throw error
      const beyondWindow = error.code === 'unclosed-frontmatter' && head.truncated
      conflicts.push({
        path: relativePath,
        reason: beyondWindow ? 'frontmatter-beyond-scan-limit' : 'invalid-frontmatter',
        code: error.code,
        message: beyondWindow
          ? `${relativePath} does not close its frontmatter within the first ${FRONTMATTER_SCAN_LIMIT} bytes`
          : `${relativePath}: ${error.message}`,
      })
      continue
    }
    if (!parsed.hasFrontmatter) continue
    const data = plainDoc(parsed.document)
    for (const key of OWNED_FIELDS) {
      const item = mapItem(parsed.map, key)
      if (!item) continue
      try {
        assertVisibleType(key, item.value, data[key])
      } catch (error) {
        if (!(error instanceof FrontmatterError)) throw error
        const actual = visibleTypeName(item.value, data[key])
        conflicts.push({
          path: relativePath,
          reason: 'type-conflict',
          key,
          expected: OWNED_FIELD_TYPES[key],
          actual,
          message: `${relativePath} declares ${key} as ${actual}, but the §6.4 vocabulary needs ${OWNED_FIELD_TYPES[key]}`,
        })
      }
    }
  }
  if (inventory.truncated) {
    conflicts.push({
      path: '',
      reason: 'scan-truncated',
      message: `the vault holds more than ${maxFiles} notes; refusing to assume the property registry is clean without reading them all`,
    })
  }
  return { conflicts, scanned }
}

function parseFrontmatterBytes(input, { truncated = false } = {}) {
  if (typeof truncated !== 'boolean') throw new RangeError('truncated must be a boolean')
  if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new RangeError('note bytes must be a Buffer or Uint8Array')
  }
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (bytes.length >= BOM.length && BOM.every((b, i) => bytes[i] === b)) {
    fail('bom', 'the note starts with a BOM; frontmatter must begin at byte 0 (spec §6.4/R16)')
  }
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    fail(
      'invalid-utf8',
      'the note is not valid UTF-8, so character offsets cannot be mapped to bytes',
    )
  }
  const opening = OPENING_MARKER.exec(text)
  if (!opening) {
    return {
      bytes,
      text,
      hasFrontmatter: false,
      contentStartChar: 0,
      contentEndChar: 0,
      bodyStartChar: 0,
      contentEndByte: 0,
      bodyStartByte: 0,
      frontmatterText: '',
      document: null,
      map: null,
      lineEnding: '\n',
    }
  }

  const contentStartChar = opening[0].length
  const openEnded = bytes.length > FRONTMATTER_SCAN_LIMIT || truncated
  const closing = findClosingLine(
    text,
    contentStartChar,
    charIndexForByteLimit(text, FRONTMATTER_SCAN_LIMIT),
    openEnded,
  )
  if (!closing) {
    fail(
      'unclosed-frontmatter',
      openEnded
        ? `the frontmatter does not close within the first ${FRONTMATTER_SCAN_LIMIT} bytes`
        : 'the frontmatter opens at byte 0 but never closes',
    )
  }

  const frontmatterText = text.slice(contentStartChar, closing.start)
  const document = parseDocument(frontmatterText, { uniqueKeys: true, keepSourceTokens: true })
  const duplicate = document.errors.find((e) => e.code === 'DUPLICATE_KEY')
  if (duplicate)
    fail('duplicate-key', `the frontmatter repeats a key: ${firstLine(duplicate.message)}`)
  if (document.errors.length > 0) {
    fail(
      'invalid-yaml',
      `the frontmatter is not valid YAML: ${firstLine(document.errors[0].message)}`,
    )
  }
  if (document.contents !== null && !isMap(document.contents)) {
    fail('frontmatter-not-mapping', 'the frontmatter is not a mapping of property names to values')
  }
  return {
    bytes,
    text,
    hasFrontmatter: true,
    contentStartChar,
    contentEndChar: closing.start,
    bodyStartChar: closing.end,
    contentEndByte: byteOffsetOf(text, closing.start),
    bodyStartByte: byteOffsetOf(text, closing.end),
    frontmatterText,
    document,
    map: document.contents,
    lineEnding: frontmatterText.includes('\r\n') ? '\r\n' : '\n',
  }
}

function findClosingLine(text, from, scanEnd, openEnded) {
  const lines = text.slice(0, scanEnd).split('\n')
  let offset = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const start = offset
    offset += raw.length + 1
    if (start < from || (openEnded && i === lines.length - 1)) continue
    if (raw.trimEnd() === '---') {
      return { start, end: Math.min(start + raw.length + 1, text.length) }
    }
  }
  return null
}

async function readNoteHead(absolutePath, limit = FRONTMATTER_SCAN_LIMIT) {
  const handle = await fs.open(absolutePath, 'r')
  try {
    const buffer = Buffer.allocUnsafe(limit + 1)
    const { bytesRead } = await handle.read(buffer, 0, limit + 1, 0)
    return {
      bytes: trimToUtf8Boundary(buffer.subarray(0, Math.min(bytesRead, limit))),
      truncated: bytesRead > limit,
    }
  } finally {
    await handle.close()
  }
}

function trimToUtf8Boundary(bytes) {
  if (bytes.length === 0) return bytes
  let back = 0
  while (
    back < 3 &&
    bytes[bytes.length - back - 1] !== undefined &&
    (bytes[bytes.length - back - 1] & 0xc0) === 0x80
  ) {
    back += 1
  }
  if (back === 0) {
    return (bytes[bytes.length - 1] & 0xc0) === 0xc0 ? bytes.subarray(0, bytes.length - 1) : bytes
  }
  const lead = bytes[bytes.length - back - 1]
  const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2
  return needed === back + 1 ? bytes : bytes.subarray(0, bytes.length - back - 1)
}

async function listNotePaths(root, maxFiles) {
  const paths = []
  const conflicts = []
  let truncated = false
  await walkVaultTree(root, {
    onReadError: (relative, error) => {
      conflicts.push({
        path: relative,
        reason: 'unreadable',
        message: `cannot list ${relative === '' ? 'the vault root' : relative}: ${error.code ?? error.message}`,
      })
      return 'continue'
    },
    onFile: ({ name, relative }) => {
      if (!name.toLowerCase().endsWith('.md')) return
      if (paths.length >= maxFiles) {
        truncated = true
        return 'stop'
      }
      paths.push(relative)
    },
  })
  return { paths, truncated, conflicts }
}

function renderToken(key, kind, value) {
  if (kind.endsWith('-or-null') && value === null) return 'null'
  const base = kind.replace(/-or-null$/, '')
  if (base === 'text') {
    if (typeof value !== 'string') throw new RangeError(`${key} must be a string`)
    return JSON.stringify(value)
  }
  if (base === 'date') return renderDate(key, value)
  if (kind === 'number-or-null') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new RangeError(`${key} must be a finite number or null`)
    }
    if (key === 'confidence' && (value < 0 || value > 1)) {
      throw new RangeError('confidence must be between 0 and 1')
    }
    return String(value)
  }
  if (kind === 'tags') {
    if (!Array.isArray(value)) {
      throw new RangeError(`${key} must be a list; Obsidian does not read "tags: foo" as a list`)
    }
    if (value.some((t) => typeof t !== 'string'))
      throw new RangeError(`${key} must be a list of strings`)
    return `[${value.map((t) => JSON.stringify(t)).join(', ')}]`
  }
  throw new RangeError(`${JSON.stringify(key)} has no renderer for ${kind}`)
}

function renderDate(key, value) {
  if (typeof value !== 'string') throw new RangeError(`${key} must be a YYYY-MM-DD string`)
  const dt = DATETIME_PATTERN.exec(value)
  const d = dt ? null : DATE_PATTERN.exec(value)
  if (!dt && !d) {
    throw new RangeError(
      `${key} must be YYYY-MM-DD (or YYYY-MM-DD HH:mm:ss), never an ISO timestamp`,
    )
  }
  const [, y, m, day] = dt ?? d
  const year = Number(y)
  const month = Number(m)
  const maxDay =
    month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)
      ? 29
      : MONTH_DAYS[month - 1]
  if (month < 1 || month > 12 || Number(day) < 1 || Number(day) > maxDay) {
    throw new RangeError(`${key} is not a real calendar date: ${value}`)
  }
  if (dt && (Number(dt[4]) > 23 || Number(dt[5]) > 59 || Number(dt[6]) > 59)) {
    throw new RangeError(`${key} is not a real time of day: ${value}`)
  }
  return value
}

function assertNoCommentInside(key, node) {
  const [start, end] = node.range
  for (const offset of collectCommentOffsets(node.srcToken)) {
    if (offset >= start && offset < end) {
      fail(
        'unpreservable-comment',
        `the value of ${key} contains a comment at character ${offset}, which cannot survive a single-token replacement`,
      )
    }
  }
}

function collectCommentOffsets(node, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return []
  seen.add(node)
  if (Array.isArray(node)) return node.flatMap((c) => collectCommentOffsets(c, seen))
  const found = node.type === 'comment' && typeof node.offset === 'number' ? [node.offset] : []
  for (const k of ['start', 'end', 'items', 'props', 'key', 'sep', 'value']) {
    if (node[k] !== undefined) found.push(...collectCommentOffsets(node[k], seen))
  }
  return found
}

const VISIBLE_CHECKS = {
  text: (_n, v) => typeof v === 'string',
  date: (n, v) => typeof v === 'string' && isBareDate(n, v),
  tags: (_n, v) => Array.isArray(v) && v.every((t) => typeof t === 'string'),
  'number-or-null': (_n, v) => v === null || (typeof v === 'number' && Number.isFinite(v)),
  'text-or-null': (_n, v) => v === null || typeof v === 'string',
  'date-or-null': (n, v) => v === null || (typeof v === 'string' && isBareDate(n, v)),
}

function assertVisibleType(key, node, value) {
  const kind = OWNED_FIELD_TYPES[key]
  if (kind === undefined) return
  if (!(VISIBLE_CHECKS[kind]?.(node, value) ?? false)) {
    const actual = visibleTypeName(node, value)
    fail(
      'property-type-conflict',
      `${key} is ${actual} in this file, which conflicts with the §6.4 ${kind} type`,
      { details: { key, expected: kind, actual } },
    )
  }
}

const isBareDate = (node, value) =>
  Boolean(
    node && node.type === 'PLAIN' && (DATE_PATTERN.test(value) || DATETIME_PATTERN.test(value)),
  )

function visibleTypeName(node, value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'list'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'string') return isBareDate(node, value) ? 'date' : 'text'
  return 'mapping'
}

function assertPatchIsFaithful(parsed, output, changes) {
  let verified
  try {
    verified = parseFrontmatterBytes(output)
  } catch (error) {
    fail('self-check-failed', `the patched note no longer parses: ${error.message}`, {
      cause: error,
    })
  }
  if (!verified.hasFrontmatter) {
    fail('self-check-failed', 'the patched note lost its frontmatter')
  }
  const patched = plainDoc(verified.document)
  for (const [key, value] of Object.entries(changes)) {
    if (!sameValue(patched[key], value)) {
      fail('self-check-failed', `${key} did not round-trip to the requested value after patching`)
    }
  }
  if (
    !output.subarray(verified.bodyStartByte).equals(parsed.bytes.subarray(parsed.bodyStartByte))
  ) {
    fail('self-check-failed', 'the patch changed the note body instead of only the target field')
  }
}

const plainDoc = (doc) => doc?.toJS() ?? {}

function mapItem(map, key) {
  return map?.items?.find((item) => item?.key?.value === key) ?? null
}

function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => sameValue(x, b[i]))
    )
  }
  return a === b
}

const byteOffsetOf = (text, charOffset) => Buffer.byteLength(text.slice(0, charOffset), 'utf8')

function charIndexForByteLimit(text, byteLimit) {
  if (Buffer.byteLength(text, 'utf8') <= byteLimit) return text.length
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i)
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    if (bytes + size > byteLimit) return i
    bytes += size
    if (code > 0xffff) i += 1
  }
  return text.length
}

const firstLine = (msg) => String(msg).split('\n')[0]
