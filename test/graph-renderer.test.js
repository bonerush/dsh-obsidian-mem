import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createGraphRenderer } from '../lib/graph-renderer.js'

// The values Obsidian's app.css gives each `.graph-view.color-*` slot on the
// default light and dark themes. The renderer must read them exactly as the
// browser computes them, colour and opacity both.
const LIGHT_SLOTS = {
  'color-fill': { color: 'rgb(92, 92, 92)', opacity: '1' },
  'color-fill-focused': { color: 'rgb(138, 92, 245)', opacity: '1' },
  'color-fill-tag': { color: 'rgb(8, 185, 78)', opacity: '1' },
  'color-fill-attachment': { color: 'rgb(224, 172, 0)', opacity: '1' },
  'color-fill-unresolved': { color: 'rgb(171, 171, 171)', opacity: '0.5' },
  'color-arrow': { color: 'rgb(34, 34, 34)', opacity: '0.5' },
  'color-circle': { color: 'rgb(138, 92, 245)', opacity: '1' },
  'color-line': { color: 'rgb(218, 218, 218)', opacity: '1' },
  'color-text': { color: 'rgb(34, 34, 34)', opacity: '1' },
  'color-fill-highlight': { color: 'rgb(152, 115, 247)', opacity: '1' },
  'color-line-highlight': { color: 'rgb(152, 115, 247)', opacity: '1' },
}
const DARK_SLOTS = {
  ...LIGHT_SLOTS,
  'color-fill-focused': { color: 'rgb(166, 138, 249)', opacity: '1' },
  'color-fill-tag': { color: 'rgb(68, 207, 110)', opacity: '1' },
  'color-fill-attachment': { color: 'rgb(224, 222, 113)', opacity: '1' },
  'color-circle': { color: 'rgb(166, 138, 249)', opacity: '1' },
  'color-fill-highlight': { color: 'rgb(138, 92, 245)', opacity: '1' },
  'color-line-highlight': { color: 'rgb(138, 92, 245)', opacity: '1' },
  'color-fill': { color: 'rgb(179, 179, 179)', opacity: '1' },
  'color-fill-unresolved': { color: 'rgb(102, 102, 102)', opacity: '0.5' },
  'color-arrow': { color: 'rgb(218, 218, 218)', opacity: '0.5' },
  'color-line': { color: 'rgb(63, 63, 63)', opacity: '1' },
  'color-text': { color: 'rgb(218, 218, 218)', opacity: '1' },
}

function surface(options = {}) {
  const contexts = []
  const frames = new Map()
  const events = new Map()
  const workers = []
  const resizeObservers = []
  let sequence = 0
  let clock = 1000
  const theme = { dark: false, observers: [] }
  const motion = {
    matches: false,
    listeners: new Set(),
    addEventListener: (_name, callback) => motion.listeners.add(callback),
    removeEventListener: (_name, callback) => motion.listeners.delete(callback),
  }
  const scheme = {
    listeners: new Set(),
    addEventListener: (_name, callback) => scheme.listeners.add(callback),
    removeEventListener: (_name, callback) => scheme.listeners.delete(callback),
  }
  const view = {
    matchMedia: (query) => (query.includes('reduced-motion') ? motion : scheme),
    devicePixelRatio: options.ratio ?? 1,
    requestAnimationFrame(callback) {
      frames.set(++sequence, callback)
      return sequence
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    getComputedStyle: (element) => {
      const classes = String(element?.className ?? '').split(' ')
      const slots = theme.dark ? DARK_SLOTS : LIGHT_SLOTS
      for (const [name, value] of Object.entries(slots))
        if (classes.includes(name)) return { color: value.color, opacity: value.opacity }
      return { color: 'transparent', opacity: '1' }
    },
    Worker: class {
      constructor() {
        workers.push(this)
      }
      postMessage(value) {
        this.lastMessage = value
      }
      terminate() {
        this.terminated = true
      }
      emit(id, values) {
        this.onmessage({ data: { id, buffer: new Float32Array(values).buffer } })
      }
    },
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback
        resizeObservers.push(this)
      }
      observe() {
        this.callback()
      }
      disconnect() {}
    },
    MutationObserver: class {
      constructor(callback) {
        this.callback = callback
        theme.observers.push(this)
      }
      observe() {}
      disconnect() {}
    },
    performance: { now: () => clock },
  }
  const host = {
    className: '',
    style: {},
    children: [],
    appendChild(child) {
      this.children.push(child)
      return child
    },
    removeChild(child) {
      this.children = this.children.filter((entry) => entry !== child)
      return child
    },
    setAttribute() {},
  }
  const makeProbe = () => ({
    className: '',
    style: {},
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value)
    },
  })
  const documentEvents = new Map()
  const document = {
    addEventListener: (key, f) => documentEvents.set(key, f),
    removeEventListener: (key, f) => {
      if (f === documentEvents.get(key)) documentEvents.delete(key)
    },
    defaultView: view,
    documentElement: host,
    body: host,
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : makeProbe()),
  }
  function makeCanvas() {
    const calls = []
    let width = 300
    let height = 150
    const context = new Proxy(
      {
        calls,
        font: '',
        createLinearGradient(...args) {
          const gradient = {
            kind: 'linear',
            stops: [],
            addColorStop(...stop) {
              this.stops.push(stop)
            },
          }
          calls.push({ name: 'createLinearGradient', args })
          return gradient
        },
        createRadialGradient(...args) {
          const gradient = {
            kind: 'radial',
            stops: [],
            addColorStop(...stop) {
              this.stops.push(stop)
            },
          }
          calls.push({ name: 'createRadialGradient', args })
          return gradient
        },
        measureText(text) {
          const size = Number(this.font.match(/([\d.]+)px/)?.[1] ?? 16)
          return {
            width: Array.from(text).length * size * 0.53,
            actualBoundingBoxAscent: size * 0.8,
            actualBoundingBoxDescent: size * 0.2,
          }
        },
      },
      {
        get(target, key) {
          if (key in target) return target[key]
          return (...args) =>
            calls.push({
              name: key,
              args,
              alpha: target.globalAlpha,
              fillStyle: target.fillStyle,
              strokeStyle: target.strokeStyle,
            })
        },
        set(target, key, value) {
          calls.push({ name: 'set:' + String(key), args: [value] })
          target[key] = value
          return true
        },
      },
    )
    contexts.push(context)
    return {
      ownerDocument: document,
      parentElement: host,
      clientWidth: 800,
      clientHeight: 700,
      get width() {
        return width
      },
      set width(value) {
        width = value
        calls.push({ name: 'resize:width', args: [value] })
      },
      get height() {
        return height
      },
      set height(value) {
        height = value
        calls.push({ name: 'resize:height', args: [value] })
      },
      getContext: () => context,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      addEventListener: (name, callback) => events.set(name, callback),
      removeEventListener: (name) => events.delete(name),
      setPointerCapture() {},
      style: {},
      attributes: {},
      setAttribute(name, value) {
        this.attributes[name] = String(value)
      },
    }
  }
  const canvas = makeCanvas()
  const renderer = createGraphRenderer(
    canvas,
    options.onError ?? ((message) => assert.fail(message)),
    options,
  )
  const node = (id, path = id + '.md') => ({
    id,
    path,
    title: 'Frontmatter title differs',
    type: 'decision',
  })
  const model = (nodes) => ({
    graph: { nodes, edges: [] },
    display: { size: 1, width: 1, text: 0, arrows: false },
    colors: new Map(),
    degree: new Map(),
    active: [],
  })
  const emit = (ids, coordinates) => workers[0].emit(ids, coordinates)
  const wheel = (deltaY) =>
    events.get('wheel')({ deltaY, deltaMode: 0, clientX: 400, clientY: 350, preventDefault() {} })
  const step = () => {
    clock += 1000 / 60
    const ready = [...frames.values()]
    frames.clear()
    ready.forEach((callback) => callback(clock))
  }
  const textCalls = () =>
    contexts.slice(1).flatMap((context) => context.calls.filter((call) => call.name === 'fillText'))
  return {
    renderer,
    canvas,
    theme,
    setDark(dark) {
      theme.dark = dark
      for (const observer of theme.observers) observer.callback()
    },
    contexts,
    documentEvents,
    visibility: () => documentEvents.get('visibilitychange')?.(),
    frames,
    events,
    workers,
    node,
    model,
    emit,
    wheel,
    step,
    now: () => clock,
    advance(milliseconds) {
      clock += milliseconds
      step()
    },
    motion,
    scheme,
    setReduced(matches) {
      motion.matches = matches
      for (const callback of motion.listeners) callback()
    },
    textCalls,
    resize: () => resizeObservers[0].callback(),
  }
}

test('sidebar resize keeps the last graph until the replacement frame is drawn', () => {
  const s = surface({ ratio: 2 })
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  for (let i = 0; i < 100; i += 1) s.step()
  assert.equal(s.frames.size, 0, 'the graph has stopped drawing before the resize')
  const calls = s.contexts[0].calls
  const mark = calls.length
  s.canvas.clientWidth = 640
  s.canvas.clientHeight = 480
  s.resize()
  s.resize()
  assert.equal(
    calls.slice(mark).some((call) => call.name.startsWith('resize:')),
    false,
    'ResizeObserver must not erase the bitmap before the next draw callback',
  )
  assert.equal(s.frames.size, 1, 'resize notifications share one replacement frame')
  s.step()
  assert.equal(s.canvas.width, 1280)
  assert.equal(s.canvas.height, 960)
  assert.ok(
    calls.slice(mark).some((call) => call.name === 'arc'),
    'the resized graph is redrawn',
  )
  s.renderer.destroy()
})

test('unchanged sidebar dimensions do not clear the graph bitmap again', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  const calls = s.contexts[0].calls
  const mark = calls.length
  s.resize()
  s.step()
  assert.equal(
    calls.slice(mark).some((call) => call.name.startsWith('resize:')),
    false,
    'assigning even the same canvas width or height clears its bitmap',
  )
  s.renderer.destroy()
})

test('large hubs and small nodes follow the same Obsidian zoom curve', () => {
  const s = surface()
  const model = s.model([s.node('hub'), s.node('leaf')])
  model.degree.set('hub', 120)
  s.renderer.update(model)
  s.emit(['hub', 'leaf'], [0, 0, 100, 0])
  s.wheel(0)
  for (let i = 0; i < 70; i += 1) s.step()
  const radii = () => s.contexts[0].calls.filter((call) => call.name === 'arc').slice(-2)
  assert.deepEqual(
    radii().map((call) => call.args[2]),
    [30, 8],
  )
  s.wheel(240)
  for (let i = 0; i < 70; i += 1) s.step()
  const smaller = radii().map((call) => call.args[2])
  assert.ok(Math.abs(smaller[0] - 20) < 0.1, 'the large hub shrinks from 30 to about 20px')
  assert.ok(Math.abs(smaller[1] - 16 / 3) < 0.03, 'the small node shrinks by the same ratio')
  s.wheel(-480)
  for (let i = 0; i < 70; i += 1) s.step()
  const larger = radii().map((call) => call.args[2])
  assert.ok(Math.abs(larger[0] - 45) < 0.25, 'the large hub grows beyond its 30px base cap')
  assert.ok(Math.abs(larger[1] - 12) < 0.07, 'the small node grows by the same ratio')
  s.renderer.destroy()
})

test('graph labels keep Obsidian filename text, font stack and natural glyph width', () => {
  const s = surface()
  const filename = '长中文文件名保持字形比例'.repeat(8)
  s.renderer.update(s.model([s.node('one', 'Docs/' + filename + '.md')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  const calls = s.textCalls()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].args[0], filename)
  assert.equal(calls[0].args[1], 0, 'single-line ink starts at zero even with fractional metrics')
  assert.equal(calls[0].args.length, 3, 'text must never be squeezed with fillText(maxWidth)')
  assert.ok(s.contexts.some((context) => context.font.includes('"Microsoft YaHei Light"')))
  assert.ok(s.contexts.some((context) => context.font.includes('"Inter"')))
  assert.ok(
    s.contexts.some((context) => / 16px /u.test(context.font)),
    'a degree-0 node rasterizes at the native 14 + 8 / 4',
  )
  s.renderer.destroy()
})

test('word wrapping preserves whole words at the original 300px base width', () => {
  const s = surface()
  const filename = 'alpha beta gamma delta epsilon zeta eta theta'
  // Pin the original font size so this case measures the wrap width itself and not
  // whatever the title-size slider defaults to.
  const model = s.model([s.node('one', filename + '.md')])
  model.display = { ...model.display, label: 1 }
  s.renderer.update(model)
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  const lines = s.textCalls().map((call) => call.args[0])
  assert.ok(lines.length > 1)
  assert.equal(lines.join(' '), filename)
  s.renderer.destroy()
})

test('zoom retains enough label pixels and reuses them within a resolution tier', () => {
  const s = surface({ ratio: 2 })
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  const mark = s.contexts[0].calls.length
  s.wheel(-1000)
  for (let i = 0; i < 70; i += 1) s.step()
  const draws = s.contexts[0].calls.slice(mark).filter((call) => call.name === 'drawImage')
  assert.ok(draws.length > 10)
  for (const { args } of draws) {
    assert.ok(args[0].width >= args[3], 'label width covers the displayed device pixels')
    assert.ok(args[0].height >= args[4], 'label height covers the displayed device pixels')
  }
  const count = s.textCalls().length
  assert.ok(count <= 3, 'zoom raises resolution in bounded tiers, not every animation frame')
  s.wheel(40)
  for (let i = 0; i < 70; i += 1) s.step()
  assert.equal(s.textCalls().length, count, 'a small zoom within the tier reuses the same bitmap')
  assert.ok(s.contexts[0].calls.filter((call) => call.name === 'drawImage').length > 10)
  s.renderer.destroy()
})

test('a Retina graph uses native device pixels for geometry, focus, panning and zoom anchors', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [180, 80])
  s.wheel(0)
  s.step()
  const calls = s.contexts[0].calls
  const last = (name) => calls.filter((c) => c.name === name).at(-1)
  assert.deepEqual(last('arc').args.slice(0, 3), [580, 430, 8])
  const titleWidth = last('drawImage').args[3]
  s.canvas.ownerDocument.defaultView.devicePixelRatio = 2
  s.resize()
  s.step()
  assert.deepEqual(last('setTransform').args, [1, 0, 0, 1, 0, 0])
  assert.deepEqual([s.canvas.width, s.canvas.height], [1600, 1400])
  assert.deepEqual(last('arc').args.slice(0, 3), [980, 780, 8])
  assert.equal(last('drawImage').args[3], titleWidth)
  s.events.get('pointermove')({ clientX: 490, clientY: 390 })
  assert.equal(s.canvas.title, 'one')
  s.events.get('wheel')({
    deltaY: -120,
    deltaMode: 0,
    clientX: 490,
    clientY: 390,
    preventDefault() {},
  })
  for (let i = 0; i < 40; i++) s.step()
  const [x, y] = last('arc').args
  assert.ok(Math.abs(x - 980) < 0.01 && Math.abs(y - 780) < 0.01)
  s.events.get('pointerdown')({ button: 0, clientX: 490, clientY: 390, pointerId: 1 })
  s.events.get('pointermove')({ clientX: 505, clientY: 390 })
  const { forceNode } = s.workers[0].lastMessage
  assert.equal(forceNode.id, 'one')
  assert.ok(Math.abs(forceNode.x - 200) < 0.25)
  s.renderer.destroy()
})

test('labels stay visible when sharper replacements exceed one frame of work', () => {
  const s = surface({ ratio: 2 })
  const ids = Array.from({ length: 60 }, (_, i) => 'node-' + i)
  s.renderer.update(s.model(ids.map((id) => s.node(id))))
  s.emit(
    ids,
    ids.flatMap(() => [0, 0]),
  )
  s.wheel(0)
  s.step()
  s.step()
  const calls = s.contexts[0].calls
  const mark = calls.length
  s.wheel(-1600)
  for (let i = 0; i < 4; i++) s.step()
  assert.equal(
    calls.slice(mark).filter((call) => call.name === 'drawImage').length,
    ids.length * 4,
    'existing labels stay visible while the 50-label raster budget is exhausted',
  )
  s.step()
  assert.equal(
    s.textCalls().length,
    120,
    'all labels have their sharper replacement by the next frame',
  )
  s.renderer.destroy()
})

test('a dense cloud draws only a readable budget of labels', () => {
  const s = surface()
  const ids = Array.from({ length: 260 }, (_, i) => 'node-' + i)
  s.renderer.update(s.model(ids.map((id) => s.node(id))))
  s.emit(
    ids,
    ids.flatMap((_id, i) => [((i % 16) - 8) * 45, (Math.floor(i / 16) - 8) * 45]),
  )
  s.wheel(0)
  const mark = s.contexts[0].calls.length
  s.step()
  const draws = s.contexts[0].calls
    .slice(mark)
    .filter((call) => call.name === 'drawImage' && call.args.length === 5)
  assert.ok(draws.length <= 60, 'a dense graph never paints more than 60 labels in one frame')
  assert.ok(draws.length > 5, 'the visible labels are still painted')
  s.renderer.destroy()
})

test('overlapping labels in a dense graph collapse to one readable title', () => {
  const s = surface()
  const ids = Array.from({ length: 260 }, (_, i) => 'node-' + i)
  s.renderer.update(s.model(ids.map((id) => s.node(id))))
  s.emit(
    ids,
    ids.flatMap(() => [0, 0]),
  )
  s.wheel(0)
  const mark = s.contexts[0].calls.length
  s.step()
  const draws = s.contexts[0].calls
    .slice(mark)
    .filter((call) => call.name === 'drawImage' && call.args.length === 5)
  assert.equal(draws.length, 1, 'a pile of overlapping labels is thinned to one')
  s.renderer.destroy()
})

test('a clicked label resumes Obsidian zoom scaling after the pointer leaves', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  const original = s.contexts[0].calls.find((call) => call.name === 'drawImage').args[3]
  s.events.get('pointerdown')({ button: 0, clientX: 400, clientY: 350, pointerId: 1 })
  s.events.get('pointerup')()
  s.events.get('pointerleave')()
  s.wheel(120)
  for (let i = 0; i < 70; i += 1) s.step()
  const drawn = s.contexts[0].calls.filter((call) => call.name === 'drawImage').at(-1)
  assert.ok(drawn.args[3] < original * 0.83, 'ordinary text shrinks with the node after unhover')
  const radius = s.contexts[0].calls.filter((call) => call.name === 'arc').at(-1).args[2]
  assert.ok(Math.abs(drawn.args[3] / original - radius / 8) < 0.0001)
  s.wheel(-360)
  for (let i = 0; i < 70; i += 1) s.step()
  const enlarged = s.contexts[0].calls.filter((call) => call.name === 'drawImage').at(-1)
  assert.ok(enlarged.args[3] > original * 1.49, 'zooming in enlarges ordinary text')
  assert.ok(s.textCalls().length <= 2, 'zoom only refreshes glyphs when resolution increases')
  s.renderer.destroy()
})

test('graph colours come from the host theme colour slots, opacity included', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('filed'), { ...s.node('missing'), type: 'unresolved' }]))
  s.emit(['filed', 'missing'], [0, 0, 40, 0])
  s.wheel(0)
  for (let i = 0; i < 40; i += 1) s.step()
  const paints = () =>
    s.contexts[0].calls.filter((call) => call.name === 'set:fillStyle').map((call) => call.args[0])
  assert.ok(paints().includes('rgb(92, 92, 92)'), 'a file node paints the color-fill slot')
  const alphas = s.contexts[0].calls
    .filter((call) => call.name === 'set:globalAlpha')
    .map((call) => call.args[0])
  assert.ok(
    alphas.some((value) => Math.abs(value - 0.5) < 0.01),
    'an unresolved node keeps color-fill-unresolved at 50% opacity',
  )
  assert.ok(
    s.contexts[1].calls.some(
      (call) => call.name === 'set:fillStyle' && call.args[0] === 'rgb(34, 34, 34)',
    ),
    'labels rasterize with the color-text slot',
  )
  s.setDark(true)
  for (let i = 0; i < 3; i += 1) s.step()
  assert.ok(paints().includes('rgb(179, 179, 179)'), 'a theme switch re-resolves every slot')
  assert.ok(
    !paints().includes('rgb(92, 92, 92)') || paints().lastIndexOf('rgb(179, 179, 179)') > 0,
    'the dark slot wins after the switch',
  )
  s.renderer.destroy()
})

test('a hovered label keeps the original glyph size while the graph is zoomed out', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  for (let i = 0; i < 40; i += 1) s.step()
  const drawn = () =>
    s.contexts[0].calls.filter((call) => call.name === 'drawImage' && call.args.length === 5).at(-1)
  const base = drawn().args[3]
  s.events.get('pointermove')({ clientX: 400, clientY: 350 })
  s.wheel(120)
  for (let i = 0; i < 70; i += 1) s.step()
  const hovered = drawn().args[3]
  assert.ok(
    Math.abs(hovered - base) < 0.5,
    'app.js forces 1 / scale while one node is highlighted, so the hovered label keeps its base size',
  )
  assert.ok(
    s.contexts[0].calls.filter((call) => call.name === 'drawImage' && call.args.length === 5)
      .length > 3,
    'the hovered label is redrawn while the pointer stays on the node',
  )
  s.renderer.destroy()
})

test('a called memory keeps its name on screen while the graph is zoomed out', () => {
  // The pulse alone says "something was read"; the point of the cue is *which*
  // file, so a node with fresh activity is drawn like a highlighted one.
  const s = surface()
  const view = (active = []) => {
    const model = s.model([s.node('one', 'Docs/one.md')])
    model.active = active
    return model
  }
  s.renderer.update(view())
  s.emit(['one'], [0, 0])
  s.wheel(0)
  for (let i = 0; i < 40; i += 1) s.step()
  s.wheel(120)
  s.wheel(120)
  for (let i = 0; i < 90; i += 1) s.step()
  const drawnSince = (from) =>
    s.contexts[0].calls
      .slice(from)
      .filter((call) => call.name === 'drawImage' && call.args.length === 5)
      .at(-1)
  const mark = s.contexts[0].calls.length
  s.wheel(0)
  s.step()
  assert.equal(drawnSince(mark), undefined, 'ambient labels are hidden at this zoom')
  s.renderer.update(view([{ path: 'Docs/one.md', at: Date.now() }]))
  for (let i = 0; i < 5; i += 1) s.step()
  const called = drawnSince(mark)
  assert.ok(called, 'the called memory draws its label while zoomed out')
  assert.equal(called.args.length, 5)
  assert.ok(
    s.contexts[0].calls.some(
      (call) =>
        call.name === 'set:strokeStyle' && String(call.args[0]).startsWith('rgba(138, 92, 245'),
    ),
    'the called node keeps its accent ring',
  )
  assert.match(
    String(s.canvas.attributes['aria-label']),
    /正在调用 1 条记忆：one/u,
    'the canvas caption names the file',
  )
  s.renderer.destroy()
})

test('the English renderer localizes its canvas caption and layout error', () => {
  // The explicit option is the contract lib/client.js uses; detectLocale() is only
  // the fallback, and outside a browser it stays zh (the Chinese tests above).
  const errors = []
  const s = surface({ locale: 'en', onError: (message) => errors.push(message) })
  const view = (active = []) => {
    const model = s.model([s.node('one', 'Docs/one.md'), s.node('two', 'Docs/two.md')])
    model.active = active
    return model
  }
  s.renderer.update(view())
  s.emit(['one', 'two'], [0, 0, 120, 0])
  s.wheel(0)
  for (let i = 0; i < 5; i += 1) s.step()
  assert.equal(
    s.canvas.attributes['aria-label'],
    'Zoomable memory graph, 2 nodes',
    'the idle caption counts the nodes in English',
  )
  s.renderer.update(
    view([
      { path: 'Docs/one.md', at: Date.now() },
      { path: 'Docs/two.md', at: Date.now() },
    ]),
  )
  for (let i = 0; i < 5; i += 1) s.step()
  assert.match(
    String(s.canvas.attributes['aria-label']),
    /Memory graph showing 2 memories: one, two/u,
    'the active caption pluralizes and joins the file names in English',
  )
  s.workers[0].onerror()
  assert.deepEqual(errors, ['Graph layout unavailable'])
  s.renderer.destroy()
})

test('every lit label keeps one size, whatever weighted the cue', () => {
  // Two notes lit in the same second disagreeing in size is the defect: a read cue
  // reaches full weight while a search hit keeps 0.6 of it, so scaling the label by
  // that weight drew the searched note smaller than the read one — and moved the
  // size under the reader while the cue faded in and out.
  const s = surface()
  const view = (active = []) => {
    const model = s.model([s.node('one', 'Docs/one.md'), s.node('two', 'Docs/two.md')])
    model.active = active
    return model
  }
  s.renderer.update(view())
  s.emit(['one', 'two'], [0, 0, 120, 0])
  s.wheel(0)
  for (let i = 0; i < 40; i += 1) s.step()
  s.wheel(120)
  s.wheel(120)
  for (let i = 0; i < 90; i += 1) s.step()
  const drawn = () =>
    s.contexts[0].calls.filter((call) => call.name === 'drawImage' && call.args.length === 5)
  const mark = drawn().length
  const at = Date.now()
  s.renderer.update(
    view([
      { path: 'Docs/one.md', at, cursor: 1, kind: 'read' },
      { path: 'Docs/two.md', at, cursor: 2, kind: 'search' },
    ]),
  )
  for (let i = 0; i < 5; i += 1) s.step()
  const sizes = drawn()
    .slice(mark)
    .slice(-2)
    .map((call) => call.args[3])
  assert.equal(sizes.length, 2, 'both lit notes keep their name on screen while zoomed out')
  assert.ok(
    Math.abs(sizes[0] - sizes[1]) < 0.001,
    'a search hit keeps the read cue weight for its colour and alpha, not for its glyph size',
  )
  s.renderer.destroy()
})

test('the title-size setting scales the label raster', () => {
  const s = surface()
  const model = s.model([s.node('one')])
  model.display = { ...model.display, label: 1.2 }
  s.renderer.update(model)
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.step()
  // A degree-0 node has getSize() 8, so the original raster is 16px and this is 19.2px.
  assert.ok(
    s.contexts.some((context) => / 19[.]2px /u.test(context.font)),
    'the slider factor overrides the native size and reaches the raster',
  )
  s.renderer.destroy()
})

test('recall cues end after 2.6 seconds and model refreshes cannot replay an old event', (t) => {
  const s = surface()
  t.after(() => s.renderer.destroy())
  t.mock.method(Date, 'now', () => s.now())
  const model = s.model([s.node('one')])
  model.active = [{ path: 'one.md', at: s.now(), cursor: 1 }]
  s.renderer.update(model)
  s.emit(['one'], [0, 0])
  s.wheel(0)
  s.advance(250)
  assert.equal(s.canvas.attributes['data-active-count'], '1')
  s.advance(2500)
  assert.equal(s.canvas.attributes['data-active-count'], '0', 'the finite cue has completed')
  s.renderer.update({ ...model })
  s.step()
  assert.equal(s.canvas.attributes['data-active-count'], '0', 'a repeated event remains finished')
  model.active = [{ path: 'one.md', at: s.now(), cursor: 2 }]
  s.renderer.update(model)
  s.advance(250)
  assert.equal(
    s.canvas.attributes['data-active-count'],
    '1',
    'a new read of the same note plays again',
  )
  s.advance(2800)
  for (let i = 0; i < 65; i += 1) s.step()
  assert.equal(s.frames.size, 0, 'rendering becomes idle after the cue releases')
})

test('a delayed activity poll starts one sweep at receipt and lights only the note that was read', (t) => {
  const s = surface()
  t.after(() => s.renderer.destroy())
  t.mock.method(Date, 'now', () => s.now())
  const model = s.model([s.node('neighbor'), s.node('called')])
  model.graph.edges = [{ source: 'neighbor', target: 'called' }]
  model.active = [{ path: 'called.md', at: s.now() - 650, cursor: 1 }]
  s.renderer.update(model)
  s.emit(['neighbor', 'called'], [-180, 0, 180, 0])
  s.wheel(0)
  const calls = s.contexts[0].calls
  s.advance(250)
  const sweep = calls.find((call) => call.name === 'createLinearGradient')
  assert.ok(sweep, 'a polling delay does not skip the opening sweep')
  assert.ok(
    sweep.args[0] > sweep.args[2],
    'the sweep starts at the called target and runs toward its neighbor',
  )
  let circle
  const accented = []
  for (const call of calls) {
    if (call.name === 'arc') circle = call.args
    if (
      call.name === 'fill' &&
      call.fillStyle === LIGHT_SLOTS['color-fill-highlight'].color &&
      call.alpha > 0.5
    )
      accented.push(circle.slice(0, 2))
  }
  assert.deepEqual(
    accented,
    [[580, 350]],
    'a relationship cue does not imply the neighbor was read',
  )
  calls.length = 0
  s.advance(1200)
  assert.equal(
    calls.filter((call) => call.name === 'createLinearGradient').length,
    0,
    'the edge sweep does not loop',
  )
})

test('a write cue paints the note in the tag colour, not the read accent', (t) => {
  const s = surface()
  t.after(() => s.renderer.destroy())
  t.mock.method(Date, 'now', () => s.now())
  const model = s.model([s.node('written')])
  s.renderer.update(model)
  s.emit(['written'], [0, 0])
  const calls = s.contexts[0].calls
  calls.length = 0
  // The feed carries the kind; the renderer is what has to make it visible.
  model.active = [{ path: 'written.md', at: s.now(), cursor: 1, kind: 'write' }]
  s.renderer.update(model)
  s.advance(250)
  const painted = calls
    .filter((call) => call.name === 'fill' && call.alpha > 0.5)
    .map((call) => call.fillStyle)
  assert.ok(
    painted.includes(LIGHT_SLOTS['color-fill-tag'].color),
    'a write takes the tag colour: ' + JSON.stringify(painted),
  )
  assert.equal(
    painted.includes(LIGHT_SLOTS['color-fill-highlight'].color),
    false,
    'a write is never painted as a read',
  )
})

test('recall label opacity and pinned size release gently while ambient labels are hidden', (t) => {
  const s = surface()
  t.after(() => s.renderer.destroy())
  t.mock.method(Date, 'now', () => s.now())
  const model = s.model([s.node('one')])
  model.display.text = 1
  s.renderer.update(model)
  s.emit(['one'], [0, 0])
  s.wheel(120)
  for (let i = 0; i < 70; i += 1) s.step()
  model.active = [{ path: 'one.md', at: s.now(), cursor: 1 }]
  s.renderer.update(model)
  const calls = s.contexts[0].calls
  s.advance(400)
  const held = calls.filter((call) => call.name === 'drawImage').at(-1)
  assert.equal(held.alpha, 1)
  calls.length = 0
  s.advance(1900)
  const releasing = calls.find((call) => call.name === 'drawImage')
  assert.ok(
    releasing && releasing.alpha > 0 && releasing.alpha < 0.8,
    'the title fades instead of disappearing at expiry',
  )
  assert.ok(releasing.args[3] < held.args[3], 'pinned text returns toward the ordinary zoom size')
})

test('reduced motion has static recall geometry and removes its preference listener on destroy', (t) => {
  const s = surface()
  t.after(() => s.renderer.destroy())
  t.mock.method(Date, 'now', () => s.now())
  s.setReduced(true)
  const model = s.model([s.node('one')])
  model.active = [{ path: 'one.md', at: s.now(), cursor: 1 }]
  s.renderer.update(model)
  s.emit(['one'], [0, 0])
  s.wheel(0)
  const calls = s.contexts[0].calls
  calls.length = 0
  s.advance(300)
  const first = calls.filter((call) => call.name === 'arc').map((call) => call.args)
  calls.length = 0
  s.advance(600)
  assert.deepEqual(
    calls.filter((call) => call.name === 'arc').map((call) => call.args),
    first,
  )
  assert.equal(calls.filter((call) => call.name === 'createLinearGradient').length, 0)
  assert.equal(s.motion.listeners.size, 1)
  assert.equal(s.scheme.listeners.size, 1)
  s.renderer.destroy()
  assert.equal(s.motion.listeners.size, 0)
  assert.equal(s.scheme.listeners.size, 0)
})

test('the viewport skips offscreen labels and geometry during zoom', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('inside'), s.node('outside')]))
  s.emit(['inside', 'outside'], [0, 0, 10000, 10000])
  s.wheel(0)
  s.step()
  assert.deepEqual(
    s.textCalls().map((call) => call.args[0]),
    ['inside'],
  )
  assert.equal(s.contexts[0].calls.filter((call) => call.name === 'arc').length, 1)
  s.renderer.destroy()
})

test('idle rendering stops and interaction wakes it; destroy cancels work', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.wheel(0)
  for (let i = 0; i < 100; i += 1) s.step()
  assert.equal(s.frames.size, 0)
  s.wheel(-100)
  assert.equal(s.frames.size, 1)
  s.step()
  s.renderer.destroy()
  assert.equal(s.frames.size, 0)
  assert.equal(s.events.size, 0)
  assert.equal(s.workers[0].terminated, true)
})
test('a cold graph is seeded exactly as Obsidian app.js setData seeds it, never on a spiral', () => {
  const s = surface()
  const nodes = Array.from({ length: 40 }, (_, index) => s.node('n' + index))
  s.renderer.update(s.model(nodes))
  const message = s.workers[0].lastMessage
  const entries = Object.entries(message.nodes)
  assert.equal(entries.length, 40, 'every node of the first sync is new and carries a seed')
  const limit = Math.sqrt((3600 * 40) / Math.PI)
  const radii = entries.map(([, [x, y]]) => Math.hypot(x, y))
  for (const radius of radii)
    assert.ok(radius <= limit + 1e-6, 'a cold seed stays inside the ring app.js grows')
  // app.js: a node with no placed neighbour gets a random angle and a radius of
  // oldRadius + sqrt(random) * ring. The radii are therefore unordered. The deleted
  // cold-start spiral made radius grow strictly with the projection index, which is
  // the shape that read as arcs while the layout was still moving.
  let decreasing = 0
  for (let index = 1; index < radii.length; index += 1)
    if (radii[index] < radii[index - 1]) decreasing += 1
  assert.ok(decreasing > 0, 'cold seeds are a random ring, not a radius-ordered spiral')
  s.renderer.destroy()
})

test('a late node lands beside its placed neighbour inside app.js jitter, and placed nodes keep their point', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('a')]))
  const first = s.workers[0].lastMessage.nodes
  const placed = first.a
  assert.ok(Array.isArray(placed), 'the first node is seeded')
  s.renderer.update({
    ...s.model([s.node('a'), s.node('b')]),
    graph: {
      nodes: [s.node('a'), s.node('b')],
      edges: [{ source: 'a', target: 'b' }],
    },
  })
  const second = s.workers[0].lastMessage.nodes
  assert.equal(second.a, false, 'a placed node is sent as false and keeps its position')
  const jitter = Math.sqrt(3600 * 1)
  assert.ok(Math.abs(second.b[0] - placed[0]) <= jitter / 2 + 1e-6, 'x lands inside the jitter box')
  assert.ok(Math.abs(second.b[1] - placed[1]) <= jitter / 2 + 1e-6, 'y lands inside the jitter box')
  s.renderer.destroy()
})
test('a node drag speaks the app.js force protocol: alpha .3 with alphaTarget .3, release clears the pin', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  s.emit(['one'], [0, 0])
  s.step()
  s.events.get('pointerdown')({ button: 0, clientX: 400, clientY: 350, pointerId: 1 })
  s.events.get('pointermove')({ clientX: 430, clientY: 370 })
  const dragMessage = s.workers[0].lastMessage
  assert.deepEqual(Object.keys(dragMessage).sort(), ['alpha', 'alphaTarget', 'forceNode', 'run'])
  assert.equal(dragMessage.alpha, 0.3)
  assert.equal(dragMessage.alphaTarget, 0.3)
  assert.equal(dragMessage.run, true)
  assert.equal(dragMessage.forceNode.id, 'one')
  assert.equal(typeof dragMessage.forceNode.x, 'number')
  assert.equal(typeof dragMessage.forceNode.y, 'number')
  s.events.get('pointerup')()
  const releaseMessage = s.workers[0].lastMessage
  assert.deepEqual(releaseMessage.forceNode, { id: 'one', x: null, y: null })
  assert.equal(releaseMessage.alphaTarget, 0)
  s.renderer.destroy()
})

test('a settled graph presents a new pan or layout frame once and then waits', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('file')]))
  s.emit(['file'], [0, 0])
  s.wheel(0)
  for (let i = 0; i < 100; i++) s.step()
  s.emit(['file'], [10, 20])
  assert.equal(s.frames.size, 1)
  s.step()
  assert.equal(s.frames.size, 0)
  s.events.get('pointerdown')({ button: 0, clientX: 15, clientY: 25, pointerId: 1 })
  s.events.get('pointermove')({ clientX: 30, clientY: 50 })
  s.events.get('pointerup')()
  s.step()
  assert.equal(s.frames.size, 0, 'panning must not leave a repeating frame')
  const arc = s.contexts[0].calls.filter((c) => c.name === 'arc').at(-1)
  assert.deepEqual(arc.args.slice(0, 2), [425, 395])
  s.renderer.destroy()
})

test('dense, coincident labels never create hundreds of hidden bitmaps or keep the renderer alive', () => {
  const s = surface()
  const ids = Array.from({ length: 320 }, (_, i) => 'note-' + i)
  s.renderer.update(s.model(ids.map((id) => s.node(id))))
  s.emit(
    ids,
    ids.flatMap(() => [0, 0]),
  )
  s.wheel(0)
  for (let i = 0; i < 80; i++) {
    s.step()
    s.contexts[0].calls.length = 0
  }
  assert.deepEqual(
    s.textCalls().map((c) => c.args[0]),
    ['note-0'],
  )
  assert.equal(s.frames.size, 0)
  const moved = ids.flatMap((_, i) => (i === 1 ? [200, 0] : [0, 0]))
  s.emit(ids, moved)
  s.step()
  assert.deepEqual(
    s.textCalls().map((c) => c.args[0]),
    ['note-0', 'note-1'],
  )
  assert.equal(s.contexts[0].calls.filter((c) => c.name === 'drawImage').length, 2)
  s.renderer.destroy()
})

test('compact layout frames use the worker key order and cannot leak across a graph change', () => {
  const s = surface()
  const worker = s.workers[0]
  const send = (generation, xy) =>
    worker.onmessage({ data: { generation, buffer: new Float32Array(xy).buffer } })
  s.renderer.update(s.model([s.node('9'), s.node('2'), s.node('__proto__')]))
  const notice = worker.lastMessage
  assert.ok(Number.isSafeInteger(notice.generation))
  assert.deepEqual(Object.keys(notice.nodes), ['2', '9', '__proto__'])
  send(notice.generation, [50, 0, 80, 10, 25, 75])
  s.wheel(0)
  s.step()
  const arcs = () =>
    s.contexts[0].calls.filter((c) => c.name === 'arc').map((c) => c.args.slice(0, 2))
  assert.deepEqual(arcs(), [
    [480, 360],
    [450, 350],
    [425, 425],
  ])
  s.contexts[0].calls.length = 0
  s.renderer.update(s.model([s.node('2')]))
  send(worker.lastMessage.generation, [18, 2])
  send(notice.generation, [101, 0, 60, 20, 52, 15])
  send(worker.lastMessage.generation, [80])
  s.step()
  assert.deepEqual(arcs(), [[418, 352]])
  s.renderer.destroy()
})

test('a hidden page pauses layout and drawing until visible and disposes its observer', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('one')]))
  const doc = s.canvas.ownerDocument
  doc.hidden = true
  s.visibility()
  assert.equal(s.workers[0].lastMessage.paused, true)
  assert.equal(s.frames.size, 0)
  s.emit(['one'], [18, 2])
  s.resize()
  assert.equal(s.frames.size, 0)
  doc.hidden = false
  s.visibility()
  assert.equal(s.workers[0].lastMessage.paused, false)
  assert.equal(s.frames.size, 1)
  s.step()
  assert.equal(s.contexts[0].calls.filter((c) => c.name === 'arc').length, 1)
  s.renderer.destroy()
  assert.equal(s.documentEvents.size, 0)
})

test('the default camera is 1:1 and keyboard pan and fit are explicit actions', () => {
  const s = surface()
  s.renderer.update(s.model([s.node('a'), s.node('b'), s.node('center')]))
  s.emit(['a', 'b', 'center'], [-1050, 100, 1050, 100, 0, 0])
  for (let i = 0; i < 80; i++) s.step()
  const arc = () => s.contexts[0].calls.filter((c) => c.name === 'arc').at(-1).args
  assert.deepEqual(arc().slice(0, 3), [400, 350, 8])
  let prevented = 0
  const key = (key, shiftKey = false) => {
    s.events.get('keydown')({ key, shiftKey, preventDefault: () => prevented++ })
    s.step()
  }
  key('ArrowRight')
  const moved = arc()[0] - 400
  assert.ok(Math.abs(moved) > 1)
  key('ArrowLeft', true)
  assert.ok((arc()[0] - 400) * moved < 0)
  assert.equal(prevented, 2)
  key('0')
  for (let i = 0; i < 80; i++) s.step()
  assert.ok(arc()[2] < 6)
  s.renderer.destroy()
})
