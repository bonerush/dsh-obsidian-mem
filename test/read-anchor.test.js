import assert from 'node:assert/strict'
import { test } from 'node:test'
import { anchorWindow, validateAnchor } from '../lib/read-anchor.js'

test('validateAnchor measures raw and whitespace-folded limits in code points', () => {
  const min = '🎯'.repeat(8)
  const max = '🎯'.repeat(160)
  assert.equal(validateAnchor(' '.repeat(504) + min), min)
  assert.equal(validateAnchor(max), max)
  assert.equal(validateAnchor('\t abcd \n \r\n\uFEFF\u2003xyz \u00a0'), 'abcd xyz')
  for (const value of [
    undefined,
    null,
    12345678,
    ['abcdefgh'],
    {},
    '',
    ' '.repeat(512),
    '七'.repeat(7),
    '🎯'.repeat(7),
    'abcd    xy',
    ' '.repeat(505) + min,
    max + 'a',
    'private!\ud800',
    '\udfffprivate!',
  ]) {
    assert.throws(() => validateAnchor(value), {
      name: 'RangeError',
      message: /^(?!.*private)around /i,
    })
  }
})

test('only a unique literal occurrence qualifies, counting overlaps and folded whitespace', () => {
  const needle = 'private!'
  for (const body of ['', 'Private!', 'private?', 'priva te!', 'public text']) {
    assert.throws(() => anchorWindow(body, needle, 5, 512), {
      name: 'RangeError',
      message: 'around not found',
    })
  }
  for (const [body, quote] of [
    ['private!\nprivate!', needle],
    ['xyzxyzxyzxyz', 'xyzxyzxyz'],
    ['same \tsame\r\nsame', 'same same'],
    ['🙂'.repeat(9), '🙂'.repeat(8)],
  ]) {
    assert.throws(() => anchorWindow(body, quote, 5, 512), {
      name: 'RangeError',
      message: 'around is ambiguous',
    })
  }
  const literal = 'a[0-9]+.*$(?=b)'
  assert.deepEqual(anchorWindow(literal, literal, 1, 512)(0), {
    text: literal,
    fromLine: 1,
    toLine: 1,
    truncated: false,
  })
})

test('the span keeps raw tabs, CRLF, empty lines, combining marks and every internal space', () => {
  const raw = '🎯cafe\u0301\t组 \r\n\r\n\t  abc\u00a0\u2003xyz'
  const body = '  a\t\tb\r\n  🎯cafe\u0301\t单 \r\n\t' + raw + '!\r\nend'
  const needle = validateAnchor(' 🎯cafe\u0301 组 abc xyz ')
  assert.throws(() => anchorWindow(body, needle, 2, 512), {
    name: 'RangeError',
    message: 'around exceeds maxLines',
  })
  assert.throws(() => anchorWindow(body, needle.normalize(), 5, 512), /not found/)
  const excerpt = anchorWindow(body, needle, 3, 512)
  assert.deepEqual(excerpt(0), { text: raw, fromLine: 3, toLine: 5, truncated: true })
  assert.deepEqual(excerpt(512), {
    text: '\t' + raw + '!',
    fromLine: 3,
    toLine: 5,
    truncated: true,
  })
})

test('radius counts whole Unicode code points on each side, even deep in a long line', () => {
  const quote = 'anchor🎯xy'
  const body = '头'.repeat(100_000) + 'a🙂' + quote + '😄b' + '尾'.repeat(100_000)
  const excerpt = anchorWindow(body, quote, 1, 512)
  assert.deepEqual(excerpt(1), {
    text: '🙂' + quote + '😄',
    fromLine: 1,
    toLine: 1,
    truncated: true,
  })
  assert.equal(excerpt(512).text, '头'.repeat(510) + 'a🙂' + quote + '😄b' + '尾'.repeat(510))
  assert.equal(excerpt(0).text, quote)
})

test('partial lines count only after content appears and no clipped separator splits CRLF', () => {
  const quote = 'a target'
  const body = 'abc🙂\r\n\r\n' + quote + '\r\n\r\n😄xyz'
  const excerpt = anchorWindow(body, quote, 5, 512)
  for (const radius of [0, 1, 2, 3, 4]) {
    assert.deepEqual(excerpt(radius), { text: quote, fromLine: 3, toLine: 3, truncated: true })
  }
  assert.deepEqual(excerpt(5), {
    text: '🙂\r\n\r\n' + quote + '\r\n\r\n😄',
    fromLine: 1,
    toLine: 5,
    truncated: true,
  })
  assert.deepEqual(excerpt(8), { text: body, fromLine: 1, toLine: 5, truncated: false })
})

test('line cap balances context, gives an odd line to the suffix and redistributes at edges', () => {
  const quote = 'a target'
  for (const [head, tail, cap, expected, first, last] of [
    ['a\nb\nc\n', '\nd\ne\nf', 4, 'c\na target\nd\ne', 3, 6],
    ['a\nb\nc\n', '\nd\ne\nf', 2, 'a target\nd', 4, 5],
    ['a\nb\nc\n', '\r\n', 3, 'b\nc\na target', 2, 4],
    ['\n', '\rd\ne\nf', 3, 'a target\rd\ne\nf', 2, 4],
    ['a\nb\nc\n', '\nd', 4, 'b\nc\na target\nd', 2, 5],
    ['a\n', '\nb\nc\nd', 4, 'a\na target\nb\nc', 1, 4],
  ]) {
    const excerpt = anchorWindow(head + quote + tail, quote, cap, 512)
    assert.deepEqual(excerpt(512), {
      text: expected,
      fromLine: first,
      toLine: last,
      truncated: true,
    })
  }
})

test('expanding any radius keeps a nested raw window across irregular context', () => {
  const quote = 'a target'
  const body = 'one\n\n\nlong line\r\n' + quote + '\r\nb\nc\nd\ne'
  const excerpt = anchorWindow(body, quote, 5, 512)
  let previous = quote
  for (let radius = 0; radius <= 30; radius++) {
    const { text, fromLine, toLine } = excerpt(radius)
    assert.ok(body.includes(text) && text.includes(previous))
    assert.equal(toLine - fromLine + 1, text.split('\n').length)
    assert.ok(toLine - fromLine < 5)
    previous = text
  }
})

test('an oversized raw span remains intact for the caller to reject against the JSON budget', () => {
  const raw = 'long' + '\t'.repeat(10000) + 'quote'
  const excerpt = anchorWindow(raw, 'long quote', 1, 512)
  assert.deepEqual(excerpt(0), { text: raw, fromLine: 1, toLine: 1, truncated: false })
})

test('limiting the working context to maxChars never exposes an unpaired surrogate', () => {
  const quote = 'a target'
  const body = '🎯'.repeat(600) + 'a' + quote + 'b' + '🙂'.repeat(600)
  const excerpt = anchorWindow(body, quote, 1, 512)
  assert.equal(excerpt(512).text, '🎯'.repeat(511) + 'a' + quote + 'b' + '🙂'.repeat(511))
})
