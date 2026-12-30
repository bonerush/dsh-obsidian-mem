// @ts-check
import { createHash } from 'node:crypto'
import { blood } from './blood.js'

const EXTENSION = '.md'
export const MAX_FILENAME_BYTES = 200
export const MAX_BASENAME_BYTES = MAX_FILENAME_BYTES - Buffer.byteLength(EXTENSION, 'utf8')
export const FALLBACK_BASENAME = 'untitled'
const FORBIDDEN_CHARACTERS = /[/\\:*?"<>|#^[\]]/g
const EMOJI =
  // eslint-disable-next-line no-misleading-character-class -- matched code point by code point, on purpose
  /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\p{Emoji_Modifier}\u{FE0E}\u{FE0F}\u{200D}\u{20E3}]/gu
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

/** @param {string} title @param {string[]} [existingNames] @returns {string} */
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
  const alternatives = blood('alternates', {
    stem,
    digest,
    budget: MAX_BASENAME_BYTES,
    lengths: SUFFIX_LENGTHS,
  })
  for (const candidate of alternatives) {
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
  return blood('stem', { title: stripped, budget: MAX_BASENAME_BYTES })
}

/** Strip leading and trailing whitespace and dots so names stay visible and Windows-safe. @param {string} text @returns {string} */
export function trimEdge(text) {
  return text.replace(/^[\s.]+/u, '').replace(/[\s.]+$/u, '')
}

/** @param {string} text @param {number} limit @returns {string} */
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
