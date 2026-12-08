// @ts-check
import { createHash } from 'node:crypto'

const EXTENSION = '.md'
/** Whole emitted file-name UTF-8 byte ceiling (ext4 255-byte safety margin). */
export const MAX_FILENAME_BYTES = 200
/** Basename UTF-8 byte budget excluding `.md`. */
export const MAX_BASENAME_BYTES = MAX_FILENAME_BYTES - Buffer.byteLength(EXTENSION, 'utf8')
/** Fallback basename when sanitization strips every character. */
export const FALLBACK_BASENAME = 'untitled'

const FORBIDDEN_CHARACTERS = /[/\\:*?"<>|#^[\]]/g
const EMOJI =
  // eslint-disable-next-line no-misleading-character-class -- matched code point by code point, on purpose
  /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\p{Emoji_Modifier}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu
const TRAILING_EXTENSION = /\.md$/iu
// eslint-disable-next-line no-control-regex -- stripping invisible and control characters is the whole job
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g
const DEVICE_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
])
const SUFFIX_LENGTHS = Object.freeze([8, 12, 16, 24, 32, 64])

/**
 * Turn a note title into a filesystem-safe basename without `.md` extension.
 * @param {string} title
 * @param {string[]} [existingNames]
 * @returns {string}
 */
export function safeBasename(title, existingNames = []) {
  if (typeof title !== 'string') throw new RangeError('title must be a string')
  if (!Array.isArray(existingNames)) {
    throw new RangeError('existingNames must be an array of strings')
  }
  const taken = new Set(
    existingNames.map((name) => {
      if (typeof name !== 'string')
        throw new RangeError('existingNames must be an array of strings')
      return foldName(name)
    }),
  )
  const stem = sanitizeStem(title)
  const free = (candidate) => !taken.has(foldName(candidate)) && !isDeviceName(candidate)
  if (free(stem)) return stem
  const digest = createHash('sha256').update(title, 'utf8').digest('hex')
  for (const length of SUFFIX_LENGTHS) {
    const candidate = withSuffix(stem, digest.slice(0, length))
    if (free(candidate)) return candidate
  }
  throw new Error(`cannot derive a unique basename for ${JSON.stringify(title)}`)
}

function sanitizeStem(title) {
  const stripped = title
    .normalize('NFC')
    .replace(EMOJI, '')
    .replace(INVISIBLE, '')
    .replace(FORBIDDEN_CHARACTERS, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/\.{2,}/g, '.')
  const trimmed = truncateToBytes(trimEdge(stripped), MAX_BASENAME_BYTES)
  const settled = trimEdge(trimEdge(trimmed).replace(TRAILING_EXTENSION, ''))
  return settled === '' ? FALLBACK_BASENAME : settled
}

function withSuffix(stem, suffix) {
  const suffixText = `-${suffix}`
  const budget = MAX_BASENAME_BYTES - Buffer.byteLength(suffixText, 'utf8')
  const dot = stem.indexOf('.')
  const head = dot === -1 ? stem : stem.slice(0, dot)
  let tail = dot === -1 ? '' : stem.slice(dot)
  if (Buffer.byteLength(tail, 'utf8') > budget) tail = trimEdge(truncateToBytes(tail, budget))
  const kept = trimEdge(
    truncateToBytes(head, Math.max(0, budget - Buffer.byteLength(tail, 'utf8'))),
  )
  return `${kept}${suffixText}${tail}`
}

/**
 * Strip leading and trailing whitespace and dots so names stay visible and Windows-safe.
 * @param {string} text
 * @returns {string}
 */
export function trimEdge(text) {
  return text.replace(/^[\s.]+/u, '').replace(/[\s.]+$/u, '')
}

/**
 * Truncate text to a UTF-8 byte ceiling without splitting a code point.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
export function truncateToBytes(text, limit) {
  if (limit <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  let bytes = 0
  let out = ''
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > limit) break
    bytes += size
    out += ch
  }
  return out
}

const isDeviceName = (name) => DEVICE_NAMES.has(name.split('.')[0].trim().toUpperCase())
const foldName = (name) => name.replace(/\.md$/iu, '').normalize('NFC').toLowerCase()
