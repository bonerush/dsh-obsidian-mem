// @ts-check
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
  const folded = fold(body)
  let start = folded.indexOf(needle)
  if (start < 0) throw new RangeError('around not found')
  if (folded.indexOf(needle, start + 1) >= 0) throw new RangeError('around is ambiguous')
  let end = start + needle.length
  // Restore the UTF-16 offsets by accounting only for runs shortened by folding.
  for (const { 0: run, index } of body.matchAll(/\s{2,}/gu)) {
    if (index >= end) break
    if (index < start) start += run.length - 1
    end += run.length - 1
  }
  const raw = body.slice(start, end)
  const first = 1 + breaks(body.slice(0, start))
  const last = first + breaks(raw)
  const spare = maxLines - (last - first + 1)
  if (spare < 0) throw new RangeError('around exceeds maxLines')

  // At most two UTF-16 units per code point. Fix line limits before bisecting.
  const left = [...body.slice(Math.max(0, start - 2 * maxChars), start)].slice(-maxChars)
  const right = [...body.slice(end, end + 2 * maxChars)].slice(0, maxChars)
  const before = trimHead(left.join('')).split('\n')
  const after = trimTail(right.join('')).split('\n')
  const shortfall = spare - (after.length - 1)
  const back = Math.min(before.length - 1, Math.max(Math.floor(spare / 2), shortfall))
  const head = [...before.slice(-back - 1).join('\n')]
  const tail = [...after.slice(0, spare - back + 1).join('\n')]
  return (radius) => {
    const prefix = trimHead(head.slice(Math.max(0, head.length - radius)).join(''))
    const suffix = trimTail(tail.slice(0, radius).join(''))
    const text = prefix + raw + suffix
    return {
      text,
      fromLine: first - breaks(prefix),
      toLine: last + breaks(suffix),
      truncated: text.length < body.length,
    }
  }
}

const breaks = (text) => text.matchAll(/\n/gu).reduce((n) => n + 1, 0)
const trimHead = (text) => text.replace(/^[\r\n]+/u, '')
const trimTail = (text) => text.replace(/(?<![\r\n])[\r\n]+$/u, '')
