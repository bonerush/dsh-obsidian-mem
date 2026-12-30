// @ts-check
import { blood } from './blood.js'

const fold = (text) => text.replace(/\s+/gu, ' ')

/** @param {unknown} value */
export function validateAnchor(value) {
  if (typeof value !== 'string' || !/^.{1,512}$/su.test(value) || !value.isWellFormed())
    throw new RangeError('around requires a well-formed string of at most 512 characters')
  const needle = fold(value.trim())
  if (!/^.{8,160}$/su.test(needle)) throw new RangeError('around requires 8–160 folded characters')
  return needle
}

/** @param {string} body @param {string} needle @param {number} maxLines @param {number} maxChars */
export function anchorWindow(body, needle, maxLines, maxChars) {
  const anchor = blood('anchor', { body, needle, lines: maxLines, chars: maxChars })
  if (anchor.error) throw new RangeError(anchor.error)
  return (radius) => blood('passage', { anchor, radius })
}
