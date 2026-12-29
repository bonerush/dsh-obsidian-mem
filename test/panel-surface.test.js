import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAreaView } from '../lib/memory-surface.js'
import { installMemoryStyles } from '../lib/memory-style.js'

// The visual controls perform local filtering. Only an explicit title click may
// ask the existing search UI to issue a new request.
function renderer(locale = 'en') {
  const state = []
  let i = 0
  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter((c) => c != null && c !== false),
    }),
    useState: (init) => {
      const slot = i++
      if (!(slot in state)) state[slot] = init
      return [
        state[slot],
        (v) => {
          state[slot] = typeof v === 'function' ? v(state[slot]) : v
        },
      ]
    },
  }
  const View = createAreaView({ React, locale })
  const calls = []
  const notes = [
    { title: 'Outline', type: 'doc', level: 'here', updated: '2026-11-29' },
    { title: 'Keyboard', type: 'convention', level: 'ancestor', updated: null },
    { title: 'Colors', type: 'doc', level: 'here', updated: null },
  ]
  const props = {
    project: { name: 'Atlas', history: false },
    source: 'Git',
    area: {
      ready: true,
      notes,
      tasks: ['Verify palette'],
      constraints: ['Plain text'],
      preferences: ['Tables'],
    },
    showChildren: true,
    onLookup: (title) => calls.push(title),
    typeLabel: (t) => (t === 'doc' ? 'Document' : 'Convention'),
  }
  const run = (changes = {}) => {
    i = 0
    const tree = View({ ...props, ...changes })
    const nodes = []
    function walk(n) {
      if (n && typeof n === 'object') {
        nodes.push(n)
        for (const c of n.children) walk(c)
      }
    }
    walk(tree)
    return nodes
  }
  return { run, calls, props }
}
const content = (node) =>
  typeof node === 'object' ? node.children.map(content).join(' ') : String(node)
const button = (nodes, label) =>
  nodes.find((n) => n.type === 'button' && (n.props['aria-label'] ?? content(n)).includes(label))

test('the sample groups by type or origin, filters locally, and opens a scoped title query only on request', () => {
  const { run, calls } = renderer()
  let nodes = run()
  for (const phrase of ['Atlas', 'Keyboard', 'Verify palette', 'Plain text', 'Tables'])
    assert.match(content(nodes[0]), new RegExp(phrase))
  assert.equal(button(nodes, 'Document').props['aria-pressed'], false)
  button(nodes, 'Document').props.onClick()
  nodes = run()
  assert.equal(button(nodes, 'Document').props['aria-pressed'], true)
  assert.doesNotMatch(content(nodes[0]), /Keyboard/u)
  button(nodes, 'Source').props.onClick()
  nodes = run()
  button(nodes, 'Inherited').props.onClick()
  nodes = run()
  assert.doesNotMatch(content(nodes[0]), /Outline/u)
  assert.deepEqual(calls, [])
  button(nodes, 'Keyboard').props.onClick()
  assert.deepEqual(calls, ['Keyboard'])
  button(nodes, 'Inherited').props.onClick()
  assert.match(content(run()[0]), /Outline/u)
})
test('health and empty states never invent index totals or missing capacity numbers', () => {
  const { run, props } = renderer('zh')
  const display = (patch, showChildren = true) =>
    content(run({ area: { ...props.area, ...patch }, showChildren })[0])
  assert.match(display({ ready: false, notes: [] }), /索引.*准备/u)
  assert.match(display({ notes: [] }), /暂无|还没有/u)
  assert.match(display({ bounded: true }), /部分/u)
  const health = display({}, false)
  assert.match(health, /已就绪/u)
  assert.match(health, /整项目|整个项目/u)
  assert.doesNotMatch(health, /undefined|null|NaN|容量|100%|Verify palette/u)
})
test('recent lists expand within the verified sample and handle a disappearing filter', () => {
  const { run, props } = renderer()
  const notes = Array.from({ length: 15 }, (_, i) => ({
    ...props.area.notes[0],
    title: 'Note ' + i,
  }))
  const area = { ...props.area, notes }
  const head = run({ area })
  assert.doesNotMatch(content(head[0]), /Note 14/u)
  button(head, 'Show more').props.onClick()
  assert.match(content(run({ area })[0]), /Note 14/u)
  button(run(), 'Convention').props.onClick()
  assert.match(content(run({ area })[0]), /Note 0/u)
})

test('enhanced styles install once and never target a graph selector', () => {
  const added = []
  const doc = {
    createElement: () => ({ setAttribute() {} }),
    querySelector: () => added[0] ?? null,
    head: { appendChild: (n) => added.push(n) },
  }
  installMemoryStyles(doc)
  installMemoryStyles(doc)
  assert.equal(added.length, 1)
  assert.match(added[0].textContent, /@container options/u)
  const css = added[0].textContent
  assert.match(css, /\.mem-panel\[data-stage\]/u)
  assert.match(css, /prefers-reduced-motion/u)
  assert.match(css, /@container/u)
  assert.doesNotMatch(css, /\.memgraph|\.graph-|\.mem-panel\s+[.{]/u)
})

test('health shows dated and undated sample counts and isolates missing dates without a write', () => {
  const { run, calls } = renderer()
  const view = () => run({ showChildren: false })
  let nodes = view()
  assert.match(content(nodes[0]), /Update dates/u)
  assert.match(content(nodes[0]), /1 of 3/u)
  button(nodes, 'Missing date').props.onClick()
  nodes = view()
  assert.doesNotMatch(content(nodes[0]), /Outline/u)
  assert.match(content(nodes[0]), /Keyboard/u)
  assert.match(content(nodes[0]), /Colors/u)
  assert.deepEqual(calls, [])
})
test('the chart reports shares of the verified list even if a sample is cut short', () => {
  const { run, props } = renderer()
  const nodes = run({ area: { ...props.area, bounded: true } })
  assert.match(content(nodes[0]), /67%/u)
  assert.match(content(nodes[0]), /subset/u)
  button(nodes, 'Document').props.onClick()
  assert.match(content(run()[0]), /2 of 3/u)
})

test('the Chinese source filter covers both ancestor and project-wide inheritance', () => {
  const { run } = renderer('zh')
  button(run(), '来源').props.onClick()
  const all = content(run()[0])
  assert.match(all, /继承/u)
  assert.doesNotMatch(all, /上级目录/u)
})
