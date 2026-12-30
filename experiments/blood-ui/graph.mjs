/* global document, window, ResizeObserver, matchMedia, requestAnimationFrame */
import { groups } from './notes.mjs'

const TAU = 2 * Math.PI
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const anchors = {
  decision: [0, 0],
  doc: [-0.49, -0.49],
  gotcha: [0.47, -0.51],
  convention: [0.52, 0.48],
  method: [-0.48, 0.53],
  other: [0, 0.66],
}

// Start with a deterministic neighbourhood per category. A bounded spring pass
// then pulls linked notes closer. Screen positions are stable while filtering.
function layout(nodes, edges, links, centre = '') {
  if (nodes.length < 9 || (centre && nodes.length <= 50)) {
    const dots = new Map()
    const ordered = nodes
      .slice()
      .sort(
        (a, b) =>
          Number(b.id === centre) - Number(a.id === centre) ||
          links.get(b.id).size - links.get(a.id).size,
      )
    for (const [i, n] of ordered.entries()) {
      const only = ordered.length === 1
      const pair = ordered.length === 2
      const ring = i > 12 ? 2 : 1
      const level = ring === 1 ? Math.min(12, ordered.length - 1) : ordered.length - 13
      const theta =
        (TAU * (ring === 2 ? i - 13 : i - 1)) / Math.max(1, level) -
        Math.PI / 2 +
        (level % 2 ? 0.35 : 0.14)
      const distance =
        i === 0
          ? 0
          : ordered.length <= 12
            ? 0.59 + ordered.length * 0.012
            : ring === 1
              ? 0.48
              : 0.86
      const x = pair ? i * 0.96 - 0.48 : only ? 0 : Math.cos(theta) * distance
      const y = pair ? i * 0.24 - 0.12 : only ? 0 : Math.sin(theta) * distance
      dots.set(n.id, { node: n, x, y, degree: links.get(n.id).size, color: groups[n.kind][2] })
    }
    return dots
  }
  const piles = new Map()
  for (const n of nodes) {
    if (!piles.has(n.kind)) piles.set(n.kind, [])
    piles.get(n.kind).push(n)
  }
  const dots = new Map()
  for (const [type, list] of piles) {
    const sorted = list.slice().sort((a, b) => links.get(b.id).size - links.get(a.id).size)
    const [u, v] = piles.size === 1 ? [0, 0] : anchors[type]
    const phase = Object.keys(groups).indexOf(type) * 0.83
    for (const [i, node] of sorted.entries()) {
      const theta = i * 2.399963 + phase
      const r =
        i === 0 ? 0 : (0.12 + 0.32 * Math.sqrt(i / list.length)) * (piles.size === 1 ? 1.9 : 1)
      const x = u + Math.cos(theta) * r,
        y = v + Math.sin(theta) * r
      dots.set(node.id, {
        node,
        x,
        y,
        px: x,
        py: y,
        degree: links.get(node.id).size,
        color: groups[type][2],
      })
    }
  }
  const list = Array.from(dots.values())
  const pairs = edges.map((e) => [dots.get(e.source), dots.get(e.target)])
  const step = nodes.length > 320 ? 0 : nodes.length > 160 ? 23 : 62
  const sep = clamp(1.29 / Math.sqrt(nodes.length), 0.044, 0.25)
  for (let k = 0; k < step; k++) {
    for (const p of list) {
      p.x += (p.px - p.x) * 0.062
      p.y += (p.py - p.y) * 0.062
    }
    for (const [a, b] of pairs) {
      const x = a.x - b.x,
        y = a.y - b.y,
        dist = Math.hypot(x, y) || 0.001
      const f = ((a.node.kind === b.node.kind ? 0.024 : 0.006) * Math.max(0, dist - sep)) / dist
      a.x -= x * f
      a.y -= y * f
      b.x += x * f
      b.y += y * f
    }
    for (let i = 0; i < list.length; i++) {
      const a = list[i]
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j],
          x = a.x - b.x,
          y = a.y - b.y
        if (Math.abs(x) > 0.55 || Math.abs(y) > 0.55) continue
        const dist = Math.max(Math.hypot(x, y), 0.00001)
        const f = (Math.max(0, sep - dist) * 0.29 + 0.00029 / (dist + 0.035)) / dist
        a.x += x * f
        a.y += y * f
        b.x -= x * f
        b.y -= y * f
      }
    }
  }
  if (list.length === 1) {
    list[0].x = 0
    list[0].y = 0
  }
  for (const dim of ['x', 'y']) {
    let min = Infinity,
      max = -Infinity
    for (const p of list) {
      min = Math.min(min, p[dim])
      max = Math.max(max, p[dim])
    }
    for (const p of list) p[dim] = ((p[dim] - (min + max) / 2) * 1.8) / Math.max(0.98, max - min)
  }
  return dots
}

/** An offline, idle-on-rest graph. Outside the dense region the same nodes can be browsed by title. */
export function makeMap(canvas, { pick, scale, hover }) {
  const ctx = canvas.getContext('2d')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const camera = { x: 0, y: 0, z: 1 }
  let width = 0,
    height = 0,
    dpr = 1,
    background
  let model = null,
    projection = { nodes: [], edges: [] },
    current = '',
    hot = '',
    points = [],
    anchorsById = new Map()
  let options = { labels: true, edges: true },
    drag = null,
    queued = false,
    started = -10000
  const active = new Map()
  const ring = (x, y, r) => {
    ctx.beginPath()
    ctx.arc(x, y, r, 0, TAU)
  }
  const pulse = (x, y, r, tone, a) => {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r)
    g.addColorStop(0, tone + a)
    g.addColorStop(1, tone + '00')
    ctx.fillStyle = g
    ctx.fillRect(x - r, y - r, 2 * r, 2 * r)
  }
  function buildSky() {
    background = document.createElement('canvas')
    background.width = canvas.width
    background.height = canvas.height
    const c = background.getContext('2d')
    c.scale(dpr, dpr)
    c.fillStyle = '#0b0d16'
    c.fillRect(0, 0, width, height)
    const r = Math.max(width, height)
    const g = c.createRadialGradient(
      width * 0.51,
      height * 0.46,
      0,
      width * 0.51,
      height * 0.46,
      r * 0.76,
    )
    g.addColorStop(0, '#191b33')
    g.addColorStop(0.65, '#0e111e')
    g.addColorStop(1, '#090b12')
    c.fillStyle = g
    c.fillRect(0, 0, width, height)
    let seed = 72111
    function rand() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 4294967296
    }
    for (let j = 0; j < (width * height) / 640; j++) {
      c.fillStyle = 'rgba(189,203,252,' + (0.08 + rand() * 0.4) + ')'
      c.beginPath()
      c.arc(rand() * width, rand() * height, rand() * 0.72 + 0.18, 0, TAU)
      c.fill()
    }
    for (let i = 0; i < 3; i++) {
      c.beginPath()
      c.ellipse(
        width * 0.5,
        height * 0.5,
        Math.min(width, height) * (0.25 + 0.126 * i),
        Math.min(width, height) * (0.168 + 0.105 * i),
        -0.44,
        0,
        TAU,
      )
      c.lineWidth = 0.7
      c.strokeStyle = '#aebcf514'
      c.setLineDash([2, 6])
      c.stroke()
    }
  }
  function resize() {
    const w = canvas.clientWidth,
      h = canvas.clientHeight
    const next = clamp(window.devicePixelRatio || 1, 1, 2)
    if (!w || !h || (w === width && h === height && dpr === next)) return
    width = w
    height = h
    dpr = next
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    buildSky()
    paint()
  }
  function invalidate() {
    if (queued) return
    queued = true
    requestAnimationFrame(() => {
      queued = false
      paint()
    })
  }
  function paint() {
    if (!background) return
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(background, 0, 0, width, height)
    if (!model || !projection.nodes.length) {
      points = []
      return
    }
    const t = reduced.matches ? 1 : clamp((performance.now() - started) / 700, 0, 1)
    const focus = hot || current
    const near = model.links.get(focus) ?? new Set()
    const visible = projection.nodes
    const dense = visible.length > 140
    const mobile = width < 530
    const maxW = Math.max(90, (width - (mobile ? 37 : 54)) / 2)
    const maxH = Math.max(60, (height - (height < 500 ? 124 : mobile ? 200 : 175)) / 2)
    const cx = width / 2 + camera.x,
      cy = height / 2 + camera.y + (height < 500 ? -3 : mobile ? -17 : -4)
    const z = camera.z
    const sqrt = clamp(Math.sqrt(z), 0.8, 1.55)
    points = visible.map((n) => {
      const entry = anchorsById.get(n.id)
      const selected = n.id === current,
        hub = entry.degree >= 6,
        active = n.id === focus
      const rad =
        (active ? 12 : hub ? 9 : 3 + Math.min(entry.degree, 6) * 0.89) *
        (dense ? 0.69 : mobile ? 0.83 : 1) *
        sqrt
      return {
        ...entry,
        cx: cx + entry.x * maxW * z,
        cy: cy + entry.y * maxH * z,
        rad,
        selected,
        hub,
        active,
        related: near.has(n.id),
      }
    })
    const byId = new Map(points.map((p) => [p.node.id, p]))
    for (const p of points)
      if (p.hub || p.active)
        pulse(p.cx, p.cy, Math.min(maxH, maxW) * 0.53, p.color, p.active ? '1e' : '10')
    if (options.edges) {
      const links = projection.edges.map((e) => [byId.get(e.source), byId.get(e.target)])
      const limit = links.length > 1600
      for (const selected of [false, true]) {
        for (const [a, b] of links) {
          if ((a.active || b.active) !== selected) continue
          const dx = b.cx - a.cx,
            dy = b.cy - a.cy
          const factor = dx * dy < 0 ? 0.055 : -0.055
          const x = (a.cx + b.cx) / 2 - factor * dy,
            y = (a.cy + b.cy) / 2 + factor * dx
          if (!selected && limit) ctx.strokeStyle = '#8c9ec51b'
          else {
            const gradient = ctx.createLinearGradient(a.cx, a.cy, b.cx, b.cy)
            const alpha = selected ? 'd8' : hot ? '30' : a.node.kind === b.node.kind ? '72' : '43'
            gradient.addColorStop(0, a.color + alpha)
            gradient.addColorStop(1, b.color + alpha)
            ctx.strokeStyle = gradient
          }
          ctx.lineWidth = selected ? 1.45 : dense ? 0.7 : 0.98
          ctx.beginPath()
          ctx.moveTo(a.cx, a.cy)
          ctx.quadraticCurveTo(x, y, b.cx, b.cy)
          ctx.stroke()
          if (selected && t < 1) {
            const f = a.active ? t : 1 - t,
              m = 1 - f
            ctx.fillStyle = '#ffffffd5'
            ring(
              m * m * a.cx + 2 * f * m * x + f * f * b.cx,
              m * m * a.cy + 2 * f * m * y + f * f * b.cy,
              1.6,
            )
            ctx.fill()
          }
        }
      }
    }
    points.sort(
      (a, b) =>
        Number(a.active) - Number(b.active) ||
        Number(a.selected) - Number(b.selected) ||
        a.degree - b.degree,
    )
    for (const p of points) {
      const { cx: x, cy: y, rad: r, color, active, selected, related, hub } = p
      if (x < -60 || x > width + 60 || y < -60 || y > height + 60) continue
      ctx.globalAlpha = hot && !active && !related && !selected ? 0.5 : 1
      if (!dense || selected || related || active || hub)
        pulse(
          x,
          y,
          r * (active ? 4.6 : 3),
          color,
          active ? 'ac' : hub ? '81' : related ? '5f' : '31',
        )
      if (active || selected) {
        ring(x, y, r + 6)
        ctx.strokeStyle = color + 'ce'
        ctx.lineWidth = 1.2
        ctx.stroke()
        ring(x, y, r + 12 + 3 * (1 - t))
        ctx.strokeStyle = color + '63'
        ctx.lineWidth = 0.86
        ctx.stroke()
      } else if (hub || related) {
        ring(x, y, r + 3.2)
        ctx.lineWidth = 0.9
        ctx.strokeStyle = color + '5a'
        ctx.stroke()
      }
      const g = ctx.createRadialGradient(x - r * 0.28, y - r * 0.35, 0, x, y, r)
      g.addColorStop(0, hub || selected ? '#f6f7ff' : color)
      g.addColorStop(0.64, color)
      g.addColorStop(1, color + 'bb')
      ctx.fillStyle = g
      ring(x, y, r)
      ctx.fill()
      ctx.globalAlpha = 1
    }
    if (options.labels) drawNames(points, mobile, focus, z)
    if (t < 1) invalidate()
  }
  function drawNames(all, mobile, focus, z) {
    const boxes = [
      [0, 0, Math.min(width * 0.7, 250), 82],
      [width - 65, 0, width, 75],
      [width * 0.5 - 107, height - (width < 630 ? 121 : 81), width * 0.5 + 107, height],
    ]
    const overlap = (a, b) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]
    const font = mobile ? 11 : 12
    const allow = Math.round(
      (mobile ? 10 : Math.min(31, (width * height) / 24800)) * clamp(z, 0.65, 1.95),
    )
    let count = 0
    for (const p of all.slice().reverse()) {
      const active = p.active || p.selected
      if (count >= allow && !active) break
      if (p.cx < 0 || p.cx > width || p.cy < 0 || p.cy > height) continue
      if (focus && hot && !p.related && !active) continue
      const size = font + (active ? 2 : p.hub ? 1 : 0)
      ctx.font =
        (active || p.hub ? '600 ' : '500 ') + size + 'px "Avenir Next","PingFang SC",sans-serif'
      const chars = Array.from(p.node.title.slice(0, 96))
      let name = chars.join('')
      while (
        chars.length > 2 &&
        ctx.measureText(name).width > (mobile ? 103 : active ? 180 : 132)
      ) {
        chars.pop()
        name = chars.join('') + '…'
      }
      const w = ctx.measureText(name).width + 14,
        h = size + (active ? 14 : 9)
      const offset = p.rad + (active ? 12 : 4)
      const positions = [
        [p.cx - w / 2, p.cy + offset],
        [p.cx - w / 2, p.cy - offset - h],
        [p.cx + offset, p.cy - h / 2],
        [p.cx - offset - w, p.cy - h / 2],
      ]
      for (const [x, y] of positions) {
        const box = [x - 3, y - 2, x + w + 3, y + h + 2]
        if (
          x < 3 ||
          x + w > width - 3 ||
          y < 3 ||
          y + h > height - 5 ||
          boxes.some((b) => overlap(box, b))
        )
          continue
        if (
          !active &&
          all.some(
            (o) =>
              o !== p && overlap(box, [o.cx - o.rad, o.cy - o.rad, o.cx + o.rad, o.cy + o.rad]),
          )
        )
          continue
        ctx.textBaseline = 'middle'
        ctx.textAlign = 'center'
        if (active) {
          ctx.beginPath()
          ctx.roundRect(x, y, w, h, 7)
          ctx.fillStyle = '#211f35f7'
          ctx.fill()
          ctx.strokeStyle = p.color + 'ab'
          ctx.lineWidth = 1
          ctx.stroke()
        } else {
          ctx.lineJoin = 'round'
          ctx.lineWidth = 4
          ctx.strokeStyle = '#101321d4'
          ctx.strokeText(name, x + w / 2, y + h / 2 + 0.6)
        }
        ctx.fillStyle = active ? '#fcfbff' : p.hub ? '#e9e9f9' : p.related ? '#d4dbf3' : '#bfc5dc'
        ctx.fillText(name, x + w / 2, y + h / 2 + 0.6)
        boxes.push(box)
        count++
        break
      }
    }
  }
  function locate(ev) {
    const rect = canvas.getBoundingClientRect()
    return [ev.clientX - rect.left, ev.clientY - rect.top]
  }
  function target(x, y) {
    let best = null,
      dist = Infinity
    for (const p of points) {
      const d = Math.hypot(p.cx - x, p.cy - y)
      if (d < Math.max(p.rad + 7, 13) && d < dist) {
        best = p
        dist = d
      }
    }
    return best?.node
  }
  function over(node, x, y) {
    hot = node?.id || ''
    hover(node, x, y)
    canvas.style.cursor = hot ? 'pointer' : ''
    invalidate()
  }
  function zoom(value, x = width / 2, y = height / 2) {
    const z = clamp(value, 0.5, 4)
    const ratio = z / camera.z
    camera.x = (camera.x - (x - width / 2)) * ratio + x - width / 2
    camera.y = (camera.y - (y - height / 2)) * ratio + y - height / 2
    camera.z = z
    bound()
    scale(z)
    invalidate()
  }
  function bound() {
    camera.x = clamp(camera.x, -width * camera.z * 0.65, width * camera.z * 0.65)
    camera.y = clamp(camera.y, -height * camera.z * 0.65, height * camera.z * 0.65)
  }
  function fit() {
    camera.x = 0
    camera.y = 0
    camera.z = 1
    scale(1)
    invalidate()
  }
  function distance() {
    const [a, b] = active.values()
    return Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1]))
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    const [x, y] = locate(e)
    active.set(e.pointerId, [x, y])
    over(null)
    drag = {
      x,
      y,
      px: camera.x,
      py: camera.y,
      z: camera.z,
      dist: active.size >= 2 ? distance() : 0,
      moved: active.size > 1,
    }
  })
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = locate(e)
    if (!drag) {
      if (e.pointerType !== 'touch') over(target(x, y), x, y)
      return
    }
    if (!active.has(e.pointerId)) return
    active.set(e.pointerId, [x, y])
    if (active.size >= 2 && drag.dist) {
      const [a, b] = active.values()
      zoom((drag.z * distance()) / drag.dist, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
      return
    }
    if (!drag.moved && Math.hypot(x - drag.x, y - drag.y) < 4) return
    drag.moved = true
    canvas.classList.add('grabbing')
    camera.x = drag.px + x - drag.x
    camera.y = drag.py + y - drag.y
    bound()
    invalidate()
  })
  function finish(e) {
    if (!active.has(e.pointerId)) return
    active.delete(e.pointerId)
    if (active.size === 1) {
      const [x, y] = active.values().next().value
      drag = { x, y, px: camera.x, py: camera.y, moved: true, dist: 0 }
      return
    }
    if (active.size > 0) return
    if (drag && !drag.moved && e.type === 'pointerup') {
      const node = target(...locate(e))
      if (node) pick(node.id, 'canvas')
    }
    drag = null
    canvas.classList.remove('grabbing')
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'])
    canvas.addEventListener(type, finish)
  canvas.addEventListener('pointerleave', () => over(null))
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      over(null)
      zoom(camera.z * Math.exp(-clamp(e.deltaY, -135, 135) * 0.002), ...locate(e))
    },
    { passive: false },
  )
  canvas.addEventListener('dblclick', (e) => {
    if (!target(...locate(e))) zoom(camera.z * 1.3, ...locate(e))
  })
  canvas.addEventListener('keydown', (e) => {
    const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[
      e.key
    ]
    if (dir) {
      const from = points.find((p) => p.node.id === current) ?? points[0]
      if (!from) return
      let best,
        nearest = Infinity
      for (const p of points) {
        const x = p.cx - from.cx,
          y = p.cy - from.cy
        const delta = x * dir[0] + y * dir[1]
        if (delta <= 0) continue
        const value = Math.hypot(x, y) + Math.abs(y * dir[0] - x * dir[1]) * 1.28
        if (value < nearest) {
          nearest = value
          best = p
        }
      }
      if (best) pick(best.node.id, 'keyboard')
    } else if (e.key === '=' || e.key === '+') zoom(camera.z * 1.2)
    else if (e.key === '-') zoom(camera.z / 1.2)
    else if (e.key === '0') fit()
    else if (e.key === 'Enter' && current) pick(current, 'open')
    else return
    e.preventDefault()
  })
  new ResizeObserver(resize).observe(canvas)
  window.addEventListener('resize', resize)
  resize()
  return {
    set(graph, part, id, settings) {
      if (model !== graph) {
        model = graph
        anchorsById = layout(graph.nodes, graph.edges, graph.links)
        fit()
      }
      const wasFocused = options.focus
      projection = part
      options = settings
      if (current !== id) {
        started = performance.now()
        hot = ''
        hover(null)
        current = id
      }
      if ((part.nodes.length < graph.nodes.length || settings.focus) && part.nodes.length > 0) {
        anchorsById = layout(part.nodes, part.edges, model.links, settings.focus ? id : '')
      } else if (wasFocused || anchorsById.size !== graph.nodes.length)
        anchorsById = layout(graph.nodes, graph.edges, graph.links)
      invalidate()
    },
    adjust: (factor) => zoom(camera.z * factor),
    fit,
    resize,
    reveal(id) {
      const p = points.find((p) => p.node.id === id)
      if (p && (p.cx < 32 || p.cx > width - 32 || p.cy < 69 || p.cy > height - 68)) fit()
    },
  }
}
