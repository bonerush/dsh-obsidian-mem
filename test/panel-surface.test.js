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
    useRef: () => ({ current: null }),
    useMemo: (create, deps) => {
      const slot = i++
      const prev = state[slot]
      if (
        !prev ||
        deps.length !== prev.deps.length ||
        deps.some((v, k) => !Object.is(v, prev.deps[k]))
      )
        state[slot] = { deps, value: create() }
      return state[slot].value
    },
    useEffect: () => {},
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
  for (const phrase of ['Atlas', 'Keyboard', 'Update calendar'])
    assert.match(content(nodes[0]), new RegExp(phrase))
  assert.doesNotMatch(content(nodes[0]), /Work summary|Verify palette|Plain text|Tables/u)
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
  assert.match(css, /\[data-flow\]:focus-visible \.area-flow-trace/u)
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

test('the update calendar groups verified calendar dates and filters the same list locally', () => {
  const { run, props, calls } = renderer()
  const d = new Date()
  const day = [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-')
  const area = {
    ...props.area,
    notes: props.area.notes.map((n, i) => ({ ...n, updated: i === 1 ? null : day })),
  }
  const view = () => run({ area })
  const today = (nodes) => nodes.find((n) => n.type === 'button' && n.props['data-day'] === day)
  let nodes = view()
  assert.ok(today(nodes))
  assert.match(today(nodes).props['aria-label'], /2 notes/u)
  assert.equal(nodes.filter((n) => n.props['data-day'] && n.props.tabIndex === 0).length, 1)
  today(nodes).props.onClick()
  nodes = view()
  assert.doesNotMatch(content(nodes[0]), /Keyboard/u)
  assert.equal(today(nodes).props['aria-pressed'], true)
  assert.match(content(run()[0]), /Keyboard/u)
  today(nodes).props.onClick()
  button(view(), 'Convention').props.onClick()
  assert.doesNotMatch(content(view()[0]), /Outline/u)
  assert.deepEqual(calls, [])
})

test('calendar columns agree with the note totals over year, leap-day and week boundaries', async () => {
  const { calendarModel } = await import('../lib/memory-charts.js')
  const at = (day) => new Date(day + 'T00:01:00')
  const notes = [
    '2024-03-03',
    '2024-02-29',
    '2024-02-29',
    '2024-02-26',
    '2024-02-25',
    '2023-12-31',
    '2023-06-01',
    '2024-03-04',
    '2024-02-31',
    null,
  ].map((updated) => ({ updated }))
  const model = calendarModel(notes, at('2024-03-03'))
  assert.equal(model.days.length, 16 * 7)
  assert.equal(model.days.at(-1).day, '2024-03-03')
  assert.equal(model.recent, 4)
  assert.equal(model.peak, 2)
  assert.equal(model.weeks.at(-1), 4)
  assert.equal(model.total, 6)
  const monday = calendarModel(notes, at('2024-03-04'))
  assert.equal(monday.days.length, 15 * 7 + 1)
  assert.equal(monday.recent, 4)
  assert.equal(monday.total, 7)
  assert.equal(monday.weeks.at(-1), 1)
  assert.equal(calendarModel([], at('2024-03-04')).peak, 0)
})

test('the chart selection narrows the calendar, its day filter, and the note list together', () => {
  const { run, props } = renderer('zh')
  const now = new Date()
  const day = new Date(+now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const area = {
    ...props.area,
    notes: props.area.notes.map((n, i) => ({ ...n, updated: i === 2 ? null : day })),
  }
  const view = () => run({ area })
  const today = () => view().find((n) => n.props['data-day'] === day)
  assert.match(today().props['aria-label'], /2 条/u)
  button(view(), 'Document').props.onClick()
  assert.match(today().props['aria-label'], /1 条/u)
  today().props.onClick()
  assert.doesNotMatch(content(view()[0]), /Keyboard|Colors/u)
  button(view(), '来源').props.onClick()
  assert.match(content(view()[0]), /Keyboard/u)
  assert.match(content(view()[0]), /Colors/u)
  assert.doesNotMatch(content(view()[0]), /工作摘要|undefined|NaN/u)
})

test('the type and source control supports arrow navigation and a horizontal swipe', () => {
  const { run } = renderer()
  const segments = () => run().find((n) => n.props.className === 'area-segments')
  let focus
  const press = (key) =>
    segments().props.onKeyDown({
      key,
      preventDefault() {},
      currentTarget: {
        children: [0, 1].map((i) => ({
          focus() {
            focus = i
          },
        })),
      },
    })
  press('ArrowRight')
  assert.equal(focus, 1)
  assert.equal(button(run(), 'Source').props['aria-pressed'], true)
  const currentTarget = { dataset: {} }
  segments().props.onTouchStart({ currentTarget, touches: [{ clientX: 120, clientY: 50 }] })
  segments().props.onTouchEnd({ currentTarget, changedTouches: [{ clientX: 40, clientY: 54 }] })
  assert.equal(button(run(), 'Type').props['aria-pressed'], true)
  segments().props.onTouchStart({ currentTarget, touches: [{ clientX: 40, clientY: 10 }] })
  segments().props.onTouchEnd({ currentTarget, changedTouches: [{ clientX: 72, clientY: 160 }] })
  assert.equal(button(run(), 'Type').props['aria-pressed'], true)
})

test('one plain panel contains three independent heat numerals with accessible text', () => {
  const { run } = renderer()
  const strip = run().find((n) => n.props.className === 'area-metrics')
  assert.equal(strip.children.length, 3)
  for (const item of strip.children) {
    assert.equal(item.type, 'button')
    const [label, digits] = item.children
    assert.ok(content(label))
    assert.equal(digits.type, 'strong')
    const [text, canvas] = digits.children
    assert.match(String(text), /^\d+$/u)
    assert.equal(canvas.type, 'canvas')
    assert.equal(canvas.props['aria-hidden'], true)
  }
})

test('thermal ink stays inside the numeral mask, with a static frame under reduced motion', async () => {
  const { mountHeatNumbers } = await import('../lib/memory-heat.js')
  let frames = 0
  const noop = () => {}
  const events = { addEventListener: noop, removeEventListener: noop }
  const win = {
    requestAnimationFrame: () => assert.fail('reduced motion must not schedule animation'),
    cancelAnimationFrame: noop,
    getComputedStyle: () => ({
      fontSize: '22px',
      color: 'rgb(128, 145, 114)',
      getPropertyValue: () => '#809172',
    }),
    matchMedia: () => ({ ...events, matches: true }),
  }
  const context = {
    measureText: () => ({ width: 16, actualBoundingBoxAscent: 16, actualBoundingBoxDescent: 0 }),
    fillText: noop,
    getImageData(_, __, w, h) {
      const data = new Uint8ClampedArray(w * h * 4)
      data[4 * 306 + 3] = 255
      return { data }
    },
    putImageData({ data }) {
      frames++
      assert.deepEqual([...data.slice(4 * 306, 4 * 307)], [128, 145, 114, 255])
      assert.equal(data.filter((v, i) => i % 4 === 3 && v > 0).length, 1)
    },
    clearRect: noop,
  }
  const canvas = {
    getContext: () => context,
    getBoundingClientRect: () => ({ width: 32, height: 18 }),
  }
  const glyph = { textContent: '96', style: {} }
  const node = { ...events, querySelector: (key) => (key === 'strong' ? glyph : canvas) }
  const strip = {
    ownerDocument: { defaultView: win, ...events },
    querySelectorAll: () => [node],
  }
  const dispose = mountHeatNumbers(strip)
  assert.equal(frames, 1)
  assert.equal(glyph.style.color, 'transparent')
  dispose()
  assert.equal(glyph.style.color, '')
  canvas.getContext = () => null
  mountHeatNumbers(strip)()
  assert.equal(glyph.style.color, '')
})

test('calendar uses a common density scale and weekly volume across category filters', () => {
  const { run, props } = renderer()
  const today = new Date()
  const day = new Date(+today - today.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const area = {
    ...props.area,
    notes: Array.from({ length: 10 }, (_, i) => ({
      ...props.area.notes[i === 0 ? 1 : 0],
      updated: day,
    })),
  }
  const draw = () => run({ area })
  const density = () => draw().find((n) => n.props['data-day'] === day).props.style['--density']
  const tone = () =>
    draw().find((n) => n.props.className === 'area-card area-calendar').props['data-tone']
  assert.equal(tone(), 'calendar')
  assert.equal(density(), 4)
  button(draw(), 'Convention').props.onClick()
  assert.equal(tone(), 'convention')
  assert.equal(density(), 2)
  const path = draw().find((n) => n.props['data-flow'] === 'here/doc')
  path.props.onClick()
  assert.equal(tone(), 'doc')
  path.props.onClick()
  button(draw(), 'Convention').props.onClick()
  const bars = draw().find((n) => n.props.className === 'area-weeks')
  assert.equal(bars.children.at(-1).children[0].props.style.height, '10%')
})

test('summary numbers are keyboard filters, and the source-to-type ribbons select actual intersections', () => {
  const { run, props, calls } = renderer()
  const now = new Date()
  const day = new Date(+now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  const area = {
    ...props.area,
    notes: props.area.notes.map((n, i) => ({ ...n, updated: i === 0 ? day : null })),
  }
  const draw = () => run({ area })
  const find = (key) => draw().find((n) => n.props['data-metric'] === key)
  const rows = () =>
    draw()
      .filter((n) => n.props.className === 'area-record-name')
      .map(content)
  assert.equal(find('all')?.type, 'button')
  find('recent').props.onClick()
  assert.deepEqual(rows(), ['Outline'])
  assert.ok(
    draw()
      .filter((n) => n.props['data-flow'])
      .every((n) => !n.props['data-faint']),
  )
  find('ancestor').props.onClick()
  assert.deepEqual(rows(), ['Keyboard'])
  find('all').props.onClick()
  assert.equal(rows().length, 3)
  const flow = () => draw().filter((n) => n.props['data-flow'])
  const link = () => flow().find((n) => n.props['data-flow'] === 'here/doc')
  assert.equal(flow().length, 2)
  assert.match(link().props['aria-label'], /2 notes/)
  link().props.onClick()
  assert.deepEqual(rows(), ['Outline', 'Colors'])
  const selection = draw().find((n) => n.props.className === 'area-filter-caption')
  assert.match(content(selection), /This folder → Document · 2 of 3/u)
  assert.equal(link().props['aria-pressed'], true)
  link().props.onClick()
  assert.equal(rows().length, 3)
  assert.deepEqual(calls, [])
})

test('every dot represents one visible note and opens the scoped title search only on activation', () => {
  const { run, calls } = renderer()
  const dots = () => run().filter((n) => n.props['data-point'] !== undefined)
  assert.equal(dots().length, 3)
  assert.equal(dots().filter((n) => n.props.tabIndex === 0).length, 1)
  dots()[1].props.onFocus()
  assert.deepEqual(calls, [])
  const item = dots()[1]
  item.props.onClick()
  assert.equal(calls.length, 1)
  assert.ok(item.props['aria-label'].includes(calls[0]))
  button(run(), 'Convention').props.onClick()
  assert.equal(dots().length, 1)
  assert.equal(dots()[0].props.style.transform, 'translate(100px,100px)')
  assert.match(dots()[0].props['aria-label'], /Keyboard/)
  assert.doesNotMatch(content(run()[0]), /Outline|Colors/u)
})

test('the calendar labels the current month even if it starts on the last day shown', async () => {
  const { calendarModel, createMemoryCharts } = await import('../lib/memory-charts.js')
  const item = (tag, props, ...children) => ({ tag, props, children })
  const charts = createMemoryCharts({
    React: { createElement: item },
    t: (zh, en) => en,
    box: (tag, ...children) => item(tag, {}, ...children),
    txt: item,
    heading: item,
  })
  for (const month of [0, 1, 2, 7, 11]) {
    const today = new Date(2027, month, 1, 12)
    const model = calendarModel([], today)
    const view = charts.calendar(model, model)
    const months = view.children.find((v) => v.tag === 'area-timeplot').children.at(-1)
    const labels = months.children.flat().filter(Boolean)
    assert.equal(labels.at(-1).children[0], today.toLocaleString('en-US', { month: 'short' }))
    const columns = labels.map((l) => Number.parseInt(l.props.style.gridColumn, 10))
    assert.ok(columns.every((c, i) => c > 0 && c <= 15 && (!i || c - columns[i - 1] >= 2)))
  }
})

test('the flow model partitions the checked sample without inventing links, even with a rare type', async () => {
  const { flowModel } = await import('../lib/memory-explore.js')
  const notes = Array.from({ length: 100 }, (_, i) => ({
    type: i === 3 ? 'decision' : i === 1 ? 'gotcha' : 'doc',
    level: i < 90 ? 'here' : 'ancestor',
  }))
  const flow = flowModel(
    notes,
    (n) => n.level,
    (t) => t,
  )
  assert.equal(flow.paths.length, 4)
  assert.equal(
    flow.paths.reduce((n, p) => n + p.notes.length, 0),
    100,
  )
  assert.deepEqual(flow.paths.find((p) => p.id === 'here/decision').notes, [notes[3]])
  assert.ok(flow.paths.every((p) => p.width > 0 && p.d && !/NaN|Infinity/u.test(p.d)))
  assert.equal(
    flowModel(
      [],
      (n) => n.level,
      (t) => t,
    ).paths.length,
    0,
  )
})

test('moving among dates, ribbons and notes only rebuilds the active chart and respects a new area', () => {
  const { run, props, calls } = renderer()
  const get = (nodes, clazz) => nodes.find((n) => n.props.className?.split(' ').includes(clazz))
  const start = run()
  start.find((n) => n.props['data-day']).props.onPointerEnter()
  const afterDay = run()
  for (const key of ['area-flow', 'area-explore', 'area-index', 'area-distribution'])
    assert.ok(get(start, key) === get(afterDay, key), key + ' reused on calendar hover')
  assert.ok(get(start, 'area-calendar') !== get(afterDay, 'area-calendar'))
  afterDay.find((n) => n.props['data-flow']).props.onPointerEnter()
  const afterFlow = run()
  assert.ok(get(afterDay, 'area-calendar') === get(afterFlow, 'area-calendar'))
  assert.ok(get(afterDay, 'area-explore') === get(afterFlow, 'area-explore'))
  assert.ok(get(afterDay, 'area-flow') !== get(afterFlow, 'area-flow'))
  afterFlow.find((n) => n.props['data-point'] === 1).props.onFocus()
  const afterPoint = run()
  assert.ok(get(afterFlow, 'area-calendar') === get(afterPoint, 'area-calendar'))
  assert.ok(get(afterFlow, 'area-flow') === get(afterPoint, 'area-flow'))
  assert.ok(get(afterFlow, 'area-explore') !== get(afterPoint, 'area-explore'))
  const selected = []
  const next = run({
    area: { ...props.area, notes: [{ ...props.area.notes[0], title: 'New folder' }] },
    onLookup: (title) => selected.push(title),
  })
  assert.doesNotMatch(content(next[0]), /Keyboard|Colors|Outline/u)
  get(next, 'area-preview-title').props.onClick()
  get(next, 'area-record-open').props.onClick()
  assert.deepEqual(selected, ['New folder', 'New folder'])
  assert.deepEqual(calls, [])
})
