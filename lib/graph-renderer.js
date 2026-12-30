import { colorOf, resolvePalette } from './graph-palette.js'
import { createGraphRecall, paintRecallNode, paintRecallEdge } from './graph-recall.js'

const FONT =
  'ui-sans-serif, -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", Roboto, "Inter", "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Microsoft YaHei Light", sans-serif'
const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const DIM = 0.2
const LABEL_SCALE = 0.85
const LABEL_DRAW_LIMIT = 60
const LABEL_DENSE_GRAPH = 200
const LABEL_CACHE_LIMIT = 240
const labelOf = (node) => node.directory ?? node.path.split('/').pop().replace(/\.md$/, '')
const breaks = '[\\t \\u2000-\\u2006\\u2008-\\u200a\\u205f\\u3000]'
const trailingSpaces = new RegExp(breaks + '+$')
const breakingSpace = new RegExp('^' + breaks + '$')

function detectLocale() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return 'zh'
  const tags =
    Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : typeof navigator.language === 'string'
        ? [navigator.language]
        : []
  for (const tag of tags) {
    const base = String(tag).trim().toLowerCase().split(/[-_]/u)[0]
    if (base === 'zh' || base === 'en') return base
  }
  return tags.length > 0 ? 'en' : 'zh'
}

function wrap(text, context) {
  const lines = []
  let line = ''
  let width = 0
  let allowLeading = true
  const push = () => {
    lines.push(line.replace(trailingSpaces, ''))
    line = ''
    width = 0
  }
  const widths = new Map()
  for (const token of text.split(new RegExp('([\\r\\n]|' + breaks + ')')).filter(Boolean)) {
    if (token === '\r' || token === '\n') {
      push()
      allowLeading = true
      continue
    }
    if (!widths.has(token)) widths.set(token, context.measureText(token).width)
    const tokenWidth = widths.get(token)
    if (tokenWidth > 300) {
      if (line) push()
      lines.push(token)
      allowLeading = false
      continue
    }
    if (width + tokenWidth > 300) {
      push()
      allowLeading = false
    }
    if (line || !breakingSpace.test(token) || allowLeading) {
      line += token
      width += tokenWidth
    }
  }
  if (line || lines.length === 0) push()
  return lines
}

function rasterLabel(document, node, color, scale, resolution) {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const font = 'normal normal normal ' + (14 + node.baseRadius / 4) * scale + 'px ' + FONT
  context.font = font
  const lines = wrap(node.label, context)
  const metrics = context.measureText('|ÉqÅM')
  const ascent = Math.ceil(metrics.actualBoundingBoxAscent)
  const height = ascent + Math.ceil(metrics.actualBoundingBoxDescent)
  const widths = lines.map((line) => context.measureText(line).width)
  const inkWidth = Math.max(0, ...widths)
  const width = Math.ceil(Math.max(1, inkWidth))
  canvas.width = width * resolution
  canvas.height = Math.max(1, height * lines.length) * resolution
  context.setTransform(resolution, 0, 0, resolution, 0, 0)
  context.font = font
  context.fillStyle = color
  context.textBaseline = 'alphabetic'
  lines.forEach((line, index) =>
    context.fillText(line, (inkWidth - widths[index]) / 2, ascent + index * height),
  )
  return {
    canvas,
    width,
    height: canvas.height / resolution,
    font,
    color,
    label: node.label,
    radius: node.baseRadius,
    scale,
    resolution,
  }
}

/**
 * @param {HTMLCanvasElement} canvas
 * @param {(message: string) => void} onError
 * @param {{locale?: string}} [options]
 * @returns {{update: Function, setForces: Function, destroy: Function}}
 */
export function createGraphRenderer(canvas, onError, options = {}) {
  const locale = options.locale === 'en' ? 'en' : options.locale === 'zh' ? 'zh' : detectLocale()
  const document = canvas.ownerDocument
  const win = document.defaultView
  const context = canvas.getContext('2d')
  const worker = new win.Worker('/obsidian-mem/graph-worker.js')
  const recall = createGraphRecall()
  const s = {
    points: new Map(),
    workerIds: new Set(),
    lookup: new Map(),
    nodes: [],
    edges: [],
    labels: new Map(),
    view: { x: 0, y: 0, scale: 1, target: 1 },
    model: null,
    focus: null,
    fit: true,
    frames: 0,
    drag: null,
    width: 1,
    height: 1,
    ratio: 1,
    timer: null,
    idle: 0,
    destroyed: false,
  }
  let palette = {}
  const changed = () => {
    if (s.destroyed) return
    s.idle = 0
    if (s.timer === null) s.timer = win.requestAnimationFrame(draw)
  }
  const readPalette = () => {
    palette = resolvePalette({ document, win, host: canvas.parentElement ?? document.body })
    changed()
  }
  const reducedMotion = win.matchMedia?.('(prefers-reduced-motion: reduce)')
  reducedMotion?.addEventListener?.('change', changed)
  const resize = () => {
    s.width = canvas.clientWidth
    s.height = canvas.clientHeight
    s.ratio = win.devicePixelRatio || 1
    const [w, h] = [Math.round(s.width * s.ratio), Math.round(s.height * s.ratio)]
    if (canvas.width !== w) canvas.width = w
    if (canvas.height !== h) canvas.height = h
  }
  const observer = new win.ResizeObserver(changed)
  observer.observe(canvas)
  win.addEventListener?.('resize', changed)
  const themeObserver = win.MutationObserver && new win.MutationObserver(readPalette)
  if (themeObserver) {
    const observed = new Set([document.documentElement, document.body])
    for (let parent = canvas.parentElement; parent; parent = parent.parentElement)
      observed.add(parent)
    for (const target of observed) {
      if (target != null) {
        themeObserver.observe(target, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-ds-dark-theme'],
        })
      }
    }
  }
  readPalette()
  const fontsChanged = () => {
    s.labels.clear()
    changed()
  }
  document.fonts?.addEventListener('loadingdone', fontsChanged)
  worker.onerror = () => onError(locale === 'en' ? 'Graph layout unavailable' : '图谱布局暂不可用')
  worker.onmessage = ({ data }) => {
    const coordinates = new Float32Array(data.buffer)
    data.id.forEach((id, index) => {
      if (!s.workerIds.has(id)) return
      const point = s.points.get(id)
      point.x = coordinates[index * 2]
      point.y = coordinates[index * 2 + 1]
    })
    s.frames += 1
    changed()
  }
  const at = (event) => {
    const rect = canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }
  const screen = (pt) => ({
    x: (pt.x - s.view.x) * s.view.scale + s.width / 2,
    y: (pt.y - s.view.y) * s.view.scale + s.height / 2,
  })
  const world = (pt) => ({
    x: s.view.x + (pt.x - s.width / 2) / s.view.scale,
    y: s.view.y + (pt.y - s.height / 2) / s.view.scale,
  })
  const hit = (pt) =>
    s.nodes.find((n) => {
      const p = screen(n.point)
      return Math.hypot(pt.x - p.x, pt.y - p.y) <= n.baseRadius * Math.sqrt(s.view.scale) + 4
    })
  const fit = () => {
    s.fit = true
    s.frames = 0
    s.zoomAt = null
    changed()
  }
  const listeners = {
    wheel: (event) => {
      event.preventDefault()
      s.fit = false
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1
      const target = clamp(s.view.target * Math.pow(1.5, (-event.deltaY * scale) / 120), 1 / 128, 8)
      s.zoomPoint = target < s.view.scale ? { x: s.width / 2, y: s.height / 2 } : at(event)
      s.zoomAt = world(s.zoomPoint)
      s.view.target = target
      changed()
    },
    pointerdown: (event) => {
      if (event.button !== 0) return
      s.fit = false
      const p = at(event)
      const node = hit(p)
      s.drag = { id: node?.id, start: p, x: s.view.x, y: s.view.y, moved: false }
      s.focus = node?.id ?? null
      canvas.setPointerCapture(event.pointerId)
      changed()
    },
    pointermove: (event) => {
      const p = at(event)
      if (s.drag) {
        const drag = s.drag
        drag.moved ||= Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 3
        if (drag.id) {
          const position = world(p)
          Object.assign(s.points.get(drag.id), position)
          worker.postMessage({
            forceNode: { id: drag.id, ...position },
            alpha: 0.3,
            alphaTarget: 0.3,
            run: true,
          })
        } else {
          s.view.x = drag.x - (p.x - drag.start.x) / s.view.scale
          s.view.y = drag.y - (p.y - drag.start.y) / s.view.scale
        }
        return changed()
      }
      const node = hit(p)
      const focus = node?.id ?? null
      if (s.focus !== focus) {
        s.focus = focus
        changed()
      }
      canvas.style.cursor = node ? 'pointer' : 'grab'
      canvas.title = node?.label ?? ''
    },
    pointerup: () => {
      if (s.drag?.id)
        worker.postMessage({
          forceNode: { id: s.drag.id, x: null, y: null },
          alphaTarget: 0,
          run: true,
        })
      s.drag = null
      changed()
    },
    pointerleave: () => {
      if (!s.drag && s.focus) {
        s.focus = null
        changed()
      }
    },
    dblclick: fit,
    keydown: (event) => {
      if (event.key === 'Escape') {
        s.focus = null
        changed()
      } else if (event.key === '0') fit()
      else if (event.key === '+' || event.key === '-') {
        s.fit = false
        s.zoomAt = null
        s.view.target = clamp(s.view.target * (event.key === '+' ? 1.25 : 0.8), 1 / 128, 8)
        changed()
      }
    },
  }
  listeners.pointercancel = listeners.pointerup
  for (const [name, handler] of Object.entries(listeners))
    canvas.addEventListener(name, handler, { passive: false })
  function sync() {
    const wanted = new Set(s.model.graph.nodes.map((node) => node.id))
    for (const id of s.points.keys()) {
      if (!wanted.has(id)) {
        s.points.delete(id)
        s.labels.delete(id)
      }
    }
    const adjacency = new Map(s.model.graph.nodes.map((node) => [node.id, []]))
    for (const edge of s.model.graph.edges) {
      adjacency.get(edge.source)?.push(edge.target)
      adjacency.get(edge.target)?.push(edge.source)
    }
    const added = s.model.graph.nodes.filter((node) => !s.workerIds.has(node.id))
    let oldRadius = 0
    for (const point of s.points.values())
      oldRadius = Math.max(oldRadius, Math.hypot(point.x, point.y))
    const area = 3600 * added.length
    const ring = Math.sqrt(area / Math.PI + oldRadius * oldRadius) - oldRadius
    const jitter = Math.sqrt(area)
    const nodes = {}
    for (const node of s.model.graph.nodes) {
      if (s.workerIds.has(node.id)) {
        nodes[node.id] = false
        continue
      }
      let point = s.points.get(node.id)
      if (!point) {
        const neighbors = adjacency
          .get(node.id)
          .map((id) => s.points.get(id))
          .filter(Boolean)
        if (neighbors.length) {
          const avg = (k) =>
            neighbors.reduce((sum, n) => sum + n[k], 0) / neighbors.length +
            (Math.random() - 0.5) * jitter
          point = { x: avg('x'), y: avg('y') }
        } else {
          const angle = Math.random() * Math.PI * 2
          const radius = oldRadius + Math.sqrt(Math.random()) * ring
          point = { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius }
        }
        s.points.set(node.id, point)
      }
      nodes[node.id] = [point.x, point.y]
    }
    s.workerIds = wanted
    worker.postMessage({
      nodes,
      links: s.model.graph.edges.map((edge) => [edge.source, edge.target]),
      alpha: 0.3,
      run: true,
    })
  }
  function update(model) {
    if (s.destroyed) return
    const prev = s.model
    s.model = model
    if (!prev || prev.graph !== model.graph) sync()
    if (
      !prev ||
      prev.graph !== model.graph ||
      prev.degree !== model.degree ||
      prev.colors !== model.colors ||
      prev.display.size !== model.display.size
    ) {
      const old = s.lookup
      s.nodes = model.graph.nodes.map((node) => ({
        ...node,
        label: labelOf(node),
        point: s.points.get(node.id),
        baseRadius:
          model.display.size * clamp(3 * Math.sqrt((model.degree.get(node.id) ?? 0) + 1), 8, 30),
        color: model.colors.get(node.id),
        related: new Set(),
        fade: old.get(node.id)?.fade ?? 0,
        moveText: old.get(node.id)?.moveText ?? 0,
      }))
      s.lookup = new Map(s.nodes.map((node) => [node.id, node]))
      const seen = new Set()
      s.edges = []
      for (const edge of model.graph.edges) {
        const source = s.lookup.get(edge.source)
        const target = s.lookup.get(edge.target)
        if (!source || !target) continue
        source.related.add(target.id)
        target.related.add(source.id)
        const key = [edge.source, edge.target].sort().join('\0')
        if (!seen.has(key)) {
          seen.add(key)
          s.edges.push({ source, target })
        }
      }
    }
    recall.update(model.active, model.graph.nodes, win.performance.now(), Date.now())
    changed()
  }
  const outside = (left, top, right, bottom) =>
    right < 0 || left > s.width || bottom < 0 || top > s.height
  function edgeGeometry(edge) {
    const { source: a, target: b } = edge
    if (outside(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)))
      return false
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy) || 1
    if (length <= a.r + b.r) return false
    edge.sx = a.x + (dx * a.r) / length
    edge.sy = a.y + (dy * a.r) / length
    edge.tx = b.x - (dx * b.r) / length
    edge.ty = b.y - (dy * b.r) / length
    return true
  }
  const arcPath = (x, y, r) => {
    context.beginPath()
    context.arc(x, y, r, 0, Math.PI * 2)
  }
  function updateCameraAndNodes(activity, focus) {
    if (s.fit && s.nodes.length) {
      let [minX, maxX, minY, maxY] = [Infinity, -Infinity, Infinity, -Infinity]
      for (const node of s.nodes) {
        minX = Math.min(minX, node.point.x)
        maxX = Math.max(maxX, node.point.x)
        minY = Math.min(minY, node.point.y)
        maxY = Math.max(maxY, node.point.y)
      }
      s.view.x = (minX + maxX) / 2
      s.view.y = (minY + maxY) / 2
      s.view.target = clamp(
        Math.min(
          (s.width - 80) / Math.max(120, maxX - minX),
          (s.height - 80) / Math.max(120, maxY - minY),
        ),
        1 / 128,
        1,
      )
      if (s.frames > 90) s.fit = false
    }
    if (Math.max(s.view.scale / s.view.target, s.view.target / s.view.scale) - 1 >= 0.01) {
      s.view.scale = s.view.scale * 0.85 + s.view.target * 0.15
      if (s.zoomAt) {
        s.view.x = s.zoomAt.x - (s.zoomPoint.x - s.width / 2) / s.view.scale
        s.view.y = s.zoomAt.y - (s.zoomPoint.y - s.height / 2) / s.view.scale
      }
      s.idle = 0
    }
    const scale = s.view.scale
    const rootScale = Math.sqrt(scale)
    const related = s.lookup.get(focus)?.related
    for (const node of s.nodes) {
      node.x = (node.point.x - s.view.x) * scale + s.width / 2
      node.y = (node.point.y - s.view.y) * scale + s.height / 2
      node.r = node.baseRadius * rootScale
      node.fade =
        0.9 * node.fade +
        0.1 *
          (!focus || node.id === focus || related?.has(node.id) ? 1 : 0.2) *
          (activity.related.has(node.id) ? 1 : 1 - activity.weight * 0.22)
      const offset = node.id === focus ? 15 : 0
      node.moveText = node.textVisible === true ? 0.9 * node.moveText + 0.1 * offset : offset
    }
    return { scale, rootScale }
  }
  function drawEdgesAndNodes(appearance, activity, focus, scale, rootScale) {
    context.lineWidth = appearance.width
    for (const highlighted of [false, true]) {
      const slot = highlighted ? palette.lineHighlight : palette.line
      context.strokeStyle = slot.css
      context.globalAlpha =
        (highlighted || !focus ? 1 : DIM) * slot.a * (1 - activity.weight * 0.18)
      context.beginPath()
      let count = 0
      for (const edge of s.edges) {
        if (
          (edge.source.id === focus || edge.target.id === focus) !== highlighted ||
          !edgeGeometry(edge)
        )
          continue
        context.moveTo(edge.sx, edge.sy)
        context.lineTo(edge.tx, edge.ty)
        count += 1
      }
      if (count) context.stroke()
    }
    for (const edge of s.edges) {
      if (!edgeGeometry(edge)) continue
      if (appearance.arrows && scale > 0.3) {
        context.globalAlpha =
          (!focus || edge.source.id === focus || edge.target.id === focus ? 1 : DIM) *
          clamp(2 * (scale - 0.3), 0, 1) *
          palette.arrow.a
        const angle = Math.atan2(edge.ty - edge.sy, edge.tx - edge.sx)
        context.beginPath()
        context.moveTo(edge.tx, edge.ty)
        context.lineTo(edge.tx - 7 * Math.cos(angle - 0.4), edge.ty - 7 * Math.sin(angle - 0.4))
        context.lineTo(edge.tx - 7 * Math.cos(angle + 0.4), edge.ty - 7 * Math.sin(angle + 0.4))
        context.closePath()
        context.fillStyle = palette.text.opaque
        context.fill()
      }
      paintRecallEdge(context, edge, activity, palette, appearance.width)
    }
    const typeSlots = {
      unresolved: palette.fillUnresolved,
      tag: palette.fillTag,
      attachment: palette.fillAttachment,
    }
    for (const node of s.nodes) {
      if (
        outside(
          node.x - node.r - 17,
          node.y - node.r - 17,
          node.x + node.r + 17,
          node.y + node.r + 17,
        )
      )
        continue
      const focused = node.id === focus
      const fill = focused
        ? palette.fillHighlight
        : colorOf(node.color, typeSlots[node.type] ?? palette.fill)
      context.globalAlpha = node.fade * fill.a
      context.fillStyle = fill.opaque
      arcPath(node.x, node.y, node.r)
      context.fill()
      paintRecallNode(context, node, activity.cues.get(node.id), palette)
      if (focused) {
        const width = Math.max(1, rootScale)
        context.globalAlpha = palette.circle.a
        context.strokeStyle = palette.circle.css
        context.lineWidth = width
        arcPath(node.x, node.y, node.r + width / 2)
        context.stroke()
      }
    }
  }
  function drawLabels(appearance, activity, focus, scale, rootScale) {
    let budget = 50
    const labelScale = Number.isFinite(appearance.label) ? appearance.label : LABEL_SCALE
    const textAlpha = clamp(Math.log2(scale) + 1 - appearance.text, 0, 1)
    const dense = s.nodes.length > LABEL_DENSE_GRAPH || s.nodes.some((n) => n.directory)
    const occupied = []
    let drawn = 0
    const isFocused = (node) => node.id === focus || (activity.cues.get(node.id)?.weight ?? 0) > 0
    const paintLabel = (node) => {
      const weight = activity.cues.get(node.id)?.weight ?? 0
      const hovered = node.id === focus
      const focused = hovered || weight > 0
      const ordinaryAlpha = (node.directory ? 1 : textAlpha) * node.fade
      const alpha = hovered ? 1 : ordinaryAlpha + (1 - ordinaryAlpha) * weight
      if (
        alpha <= 0.001 ||
        (!focused &&
          outside(node.x - 300 * scale, node.y, node.x + 300 * scale, node.y + 200 * scale))
      )
        return (node.textVisible = false)
      const textScale = node.directory
        ? Math.max(0.85, rootScale)
        : focused && scale < 1
          ? hovered
            ? 1
            : rootScale + (1 - rootScale) * activity.weight
          : rootScale
      const resolution = 2 ** Math.ceil(Math.log2(Math.max(2, s.ratio * textScale)))
      let label = s.labels.get(node.id)
      const stale =
        !label ||
        label.label !== node.label ||
        label.radius !== node.baseRadius ||
        label.scale !== labelScale ||
        label.color !== palette.text.opaque
      if (stale || label.resolution < resolution) {
        s.idle = 0
        if (!focused && budget <= 0) {
          if (stale) return (node.textVisible = false)
        } else {
          label = rasterLabel(document, node, palette.text.opaque, labelScale, resolution)
          s.labels.set(node.id, label)
          if (s.labels.size > LABEL_CACHE_LIMIT) {
            const oldest = s.labels.keys().next().value
            if (oldest !== undefined) s.labels.delete(oldest)
          }
          budget -= 1
        }
      }
      const width = label.width * textScale
      const height = label.height * textScale
      const top = node.y + node.r + 5 * rootScale + node.moveText
      if (!focused && outside(node.x - width / 2, top, node.x + width / 2, top + height))
        return (node.textVisible = false)
      if (!focused) {
        if (drawn >= LABEL_DRAW_LIMIT) return (node.textVisible = false)
        if (dense) {
          const [left, right, bottom] = [node.x - width / 2, node.x + width / 2, top + height]
          if (
            occupied.some(([ol, ot, or, ob]) => left < or && right > ol && top < ob && bottom > ot)
          )
            return (node.textVisible = false)
          occupied.push([left, top, right, bottom])
        }
      }
      context.globalAlpha = alpha * palette.text.a
      context.drawImage(label.canvas, node.x - width / 2, top, width, height)
      node.textVisible = true
      drawn += 1
    }
    for (const node of s.nodes) if (isFocused(node)) paintLabel(node)
    for (const node of s.nodes) if (node.directory && !isFocused(node)) paintLabel(node)
    for (const node of s.nodes) {
      if (isFocused(node) || node.directory) continue
      if (drawn >= LABEL_DRAW_LIMIT) node.textVisible = false
      else paintLabel(node)
    }
  }
  function draw() {
    s.timer = null
    if (s.destroyed || !s.model) return
    resize()
    const appearance = s.model.display
    const activity = recall.frame(win.performance.now(), s.lookup, reducedMotion?.matches ?? false)
    const focus = s.drag?.id ?? s.focus
    const { scale, rootScale } = updateCameraAndNodes(activity, focus)
    context.setTransform(s.ratio, 0, 0, s.ratio, 0, 0)
    context.clearRect(0, 0, s.width, s.height)
    drawEdgesAndNodes(appearance, activity, focus, scale, rootScale)
    drawLabels(appearance, activity, focus, scale, rootScale)
    context.globalAlpha = 1
    const called = s.nodes.filter((node) => activity.cues.has(node.id)).map((node) => node.label)
    const en = locale === 'en'
    const label = called.length
      ? en
        ? `Memory graph showing ${called.length} ${called.length === 1 ? 'memory' : 'memories'}: ${called.slice(0, 3).join(', ')}${called.length > 3 ? ' and more' : ''}`
        : `记忆关系图谱，正在调用 ${called.length} 条记忆：${called.slice(0, 3).join('、')}${called.length > 3 ? ' 等' : ''}`
      : en
        ? `Zoomable memory graph, ${s.nodes.length} ${s.nodes.length === 1 ? 'node' : 'nodes'}`
        : `可缩放的记忆关系图谱，${s.nodes.length} 个节点`
    if (canvas.getAttribute?.('aria-label') !== label) {
      canvas.setAttribute('data-active-count', activity.cues.size)
      canvas.setAttribute('aria-label', label)
    }
    if (activity.cues.size) s.idle = 0
    if (++s.idle <= 60) s.timer = win.requestAnimationFrame(draw)
  }
  return {
    update,
    setForces(forces) {
      worker.postMessage({ forces, alpha: 0.3, run: true })
      changed()
    },
    destroy() {
      s.destroyed = true
      observer.disconnect()
      themeObserver?.disconnect()
      reducedMotion?.removeEventListener?.('change', changed)
      win.removeEventListener?.('resize', changed)
      document.fonts?.removeEventListener('loadingdone', fontsChanged)
      if (s.timer !== null) win.cancelAnimationFrame(s.timer)
      for (const [name, handler] of Object.entries(listeners))
        canvas.removeEventListener(name, handler)
      worker.terminate()
      s.labels.clear()
      s.points.clear()
      recall.clear()
    },
  }
}
