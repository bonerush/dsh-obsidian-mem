// Research only. No labels, conversation IDs or source paths reach any arm.
import { indexText, alignExcerpt } from '../lib/index-text.js'
import { flatSource, unsafeSource } from '../lib/user-source.js'

export const models = ['multilingual-e5-small', 'bge-small-zh-v1.5']

const size = (s) => [...s].length
const unwrap = (q) => q.replace(/^…|…$/gu, '').trim()
const same = (source, part) =>
  !!part && source.includes(part) && source.indexOf(part) === source.lastIndexOf(part)
const words = (s) => new Set(indexText(s))
const filler =
  /^(?:the|his|her|and|for|that|did|was|from|what|how|have|which|when|in|to|of|is|about|does|where|谁的|什么|时候|怎么|哪个|哪些|如何|是否|的是|是在|为什)$/iu

function controls({ input, eligible, windows, dense }) {
  const { quote, body, capacity, question } = input
  const base = { keyword: quote, e5: quote, bge: quote, hybrid: quote, cautious: quote }
  if (!eligible || capacity < 42 || unsafeSource(body, true)) return base
  const source = flatSource(body).trim()
  const terms = indexText(question).filter((t) => t.length >= 2 && !filler.test(t))
  const score = (q) => {
    const set = words(q)
    return new Set(terms.filter((t) => set.has(t)))
  }
  const prev = score(quote)
  const cap = Math.min(120, capacity) - 2
  const make = (text) => {
    const chars = [...text]
    const offset = Math.floor(Math.max(0, chars.length - cap) / 2)
    const span = chars
      .slice(offset, offset + cap)
      .join('')
      .trim()
    const begin = source.indexOf(span)
    if (begin < 0) return ''
    const q = (begin ? '…' : '') + span + (begin + span.length < source.length ? '…' : '')
    return alignExcerpt(source, q)
  }
  const candidates = windows
    .map((w, i) => {
      const next = i ? make(w) : quote
      if (!next || !same(source, unwrap(next))) return null
      const matched = i ? score(next) : prev
      const e = dense[models[0]][i],
        b = dense[models[1]][i]
      return {
        i,
        quote: next,
        matched,
        keyword: matched.size,
        e5: e,
        bge: b,
        hybrid: e + 0.014 * matched.size,
      }
    })
    .filter(Boolean)
  for (const metric of ['keyword', 'e5', 'bge', 'hybrid']) {
    const selected = candidates.reduce((a, c) => (!a || a[metric] < c[metric] ? c : a), null)
    if (!selected) continue
    const floor =
      metric === 'keyword'
        ? prev.size
        : metric === 'hybrid'
          ? dense[models[0]][0] + 0.014 * prev.size
          : dense[models[metric === 'e5' ? 0 : 1]][0]
    if (selected[metric] <= floor) continue
    base[metric] = selected.quote
    if (
      metric === 'hybrid' &&
      selected.e5 - dense[models[0]][0] >= 0.035 &&
      selected.keyword >= Math.max(3, prev.size + 2) &&
      [...prev].every((t) => selected.matched.has(t))
    )
      base.cautious = selected.quote
  }
  return base
}

const arms = (slots, keys, fn) => {
  const results = slots.map(fn)
  return Object.fromEntries(keys.map((k) => [k, results.map((r) => r[k])]))
}

/** True embedding controls see only the original plus fixed body windows. */
export function semantic(slots) {
  return arms(slots, ['keyword', 'e5', 'bge', 'hybrid', 'cautious'], controls)
}

const punctuation = /[。！？!?；;\n]|\.(?=\s|$)/u
function complete({ input, eligible }, room, mode) {
  const { body, title, quote, capacity, question } = input
  if (
    !eligible ||
    !room ||
    size(quote) >= 120 ||
    body.length > 16384 ||
    unsafeSource([title, body, quote].join('\n'), true)
  )
    return quote
  const source = flatSource([title, body].join('\n')).trim()
  const old = unwrap(quote)
  if (!same(source, old)) return quote
  const start = source.indexOf(old),
    end = start + old.length
  const max = Math.min(mode === 'strict' ? capacity : 120, size(quote) + room) - size(quote)
  if (max <= 0) return quote
  let left = [...source.slice(0, start)].slice(-max).join('')
  let right = [...source.slice(end)].slice(0, max).join('')
  if (mode === 'right') left = ''
  if (mode === 'both') {
    left = [...left].slice(-Math.ceil(max / 2)).join('')
    right = [...right].slice(0, max - size(left)).join('')
  } else if (mode !== 'right') {
    left = left.split(punctuation).at(-1)
    right = right.slice(0, right.search(punctuation) + 1 || right.length)
    if (punctuation.test(old.at(0))) left = ''
    if (punctuation.test(old.at(-1))) right = ''
    const cues = [...new Set(indexText(question))].filter((t) => t.length >= 2 && !filler.test(t))
    const oldTerms = words(old)
    const side = (tail, addition) => {
      const fragment = words(tail + addition)
      const newTerms = cues.filter((t) => fragment.has(t) && !oldTerms.has(t))
      return 4 * newTerms.length + cues.filter((t) => fragment.has(t)).length
    }
    const l = side(old.slice(0, 40), left)
    const r = side(old.slice(-40), right)
    if (mode !== 'sentence') {
      if (l === 0) left = ''
      if (r === 0) right = ''
    }
    if (l > r) right = [...right].slice(0, max - size(left)).join('')
    else left = max === size(right) ? '' : [...left].slice(-(max - size(right))).join('')
  }
  const raw =
    (left.length < start ? '…' : '') +
    left +
    old +
    right +
    (end + right.length < source.length ? '…' : '')
  const candidate = alignExcerpt(source, raw)
  if (
    !candidate ||
    size(candidate) > size(quote) + max ||
    !unwrap(candidate).includes(old) ||
    size(unwrap(candidate)) <= size(old)
  )
    return quote
  return candidate
}

/** Compare same-line accounting to post-admission completion within a 120 point cap. */
export function local(slots, remaining) {
  const results = {}
  for (const mode of ['strict', 'right', 'both', 'sentence', 'cue']) {
    let room = remaining
    results[mode] = slots.map((slot) => {
      const next = complete(slot, room, mode)
      room -= Math.max(0, size(next) - size(slot.input.quote))
      return next
    })
  }
  return results
}
