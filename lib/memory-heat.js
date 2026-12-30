// Sample the dashboard's existing cool and warm swatches across the thermal
// range. The ink mask is measured once per value, size or theme change.
function thermalPalette(style) {
  const colors = ['glossary', 'gotcha', 'doc', 'convention', 'decision', 'glossary'].map((type) => {
    const value = style.getPropertyValue('--mem-' + type).trim()
    if (!/^#[a-f0-9]{6}$/iu.test(value)) return null
    return [1, 3, 5].map((k) => Number.parseInt(value.slice(k, k + 2), 16))
  })
  if (colors.includes(null)) return null
  const palette = new Float64Array(256 * 3)
  for (let i = 0; i < 256; i++) {
    const at = Math.max(0, (i - 34) / 221) * (colors.length - 1)
    const a = Math.min(Math.floor(at), colors.length - 2)
    for (let k = 0; k < 3; k++)
      palette[3 * i + k] = colors[a][k] + (colors[a + 1][k] - colors[a][k]) * (at - a)
  }
  return palette
}

function numerals(node, win) {
  const canvas = node.querySelector('canvas')
  const glyph = node.querySelector('strong')
  const context = canvas.getContext?.('2d', { willReadFrequently: true })
  const style = win.getComputedStyle(glyph)
  // Supersample only the small digit boxes, including on 1× displays.
  const ratio = 2
  const size = parseFloat(style.fontSize) * ratio
  const rect = canvas.getBoundingClientRect()
  if (!context || !rect.width || !rect.height) return null
  const palette = thermalPalette(style)
  if (!palette) return null
  const w = (canvas.width = Math.ceil(rect.width * ratio))
  const h = (canvas.height = Math.ceil(rect.height * ratio))
  context.font = style.fontWeight + ' ' + size + 'px ' + style.fontFamily
  context.textBaseline = 'alphabetic'
  const text = glyph.textContent
  const metrics = context.measureText(text)
  const x = (w - metrics.width) / 2
  const y = (h + metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2
  context.fillStyle = context.shadowColor = '#fff'
  for (const blur of [0.073, 0.04, 0]) {
    context.shadowBlur = size * blur
    context.fillText(text, x, y)
  }
  let pixels
  try {
    pixels = context.getImageData(0, 0, w, h)
  } catch {
    context.clearRect(0, 0, w, h)
    return null
  }
  // Retain only the covered pixels. Thousands of tiny per-pixel arrays kept
  // a much larger object graph alive across every animation frame.
  let count = 0
  for (let i = 3; i < pixels.data.length; i += 4) if (pixels.data[i] >= 34) count++
  if (!count) return null
  const ink = new Uint32Array(count * 3)
  let pos = 0
  const rgb = style.color
    .match(/[\d.]+/g)
    ?.slice(0, 3)
    .map(Number) ?? [20, 22, 28]
  for (let i = 0; i < w * h; i++) {
    const value = pixels.data[4 * i + 3]
    if (value >= 34) {
      ink[pos++] = i % w
      ink[pos++] = Math.floor(i / w)
      ink[pos++] = value
    } else pixels.data[i * 4 + 3] = 0
  }
  let pointer,
    px = w * 0.4,
    py = h * 0.5
  function draw(time, smooth) {
    const dx = pointer?.x ?? w / 2 + Math.sin(time) * metrics.width * 0.44
    const dy = pointer?.y ?? h / 2 + Math.sin(2 * time) * size * 0.17
    px += (dx - px) * smooth
    py += (dy - py) * smooth
    const power = pointer ? 1 : 0.9 + 0.1 * Math.sin(time * 1.565)
    const { data } = pixels
    for (let i = 0; i < ink.length; i += 3) {
      const cx = ink[i],
        cy = ink[i + 1],
        inkLevel = ink[i + 2],
        offset = (cy * w + cx) * 4
      const d = Math.sqrt((px - cx) ** 2 + (py - cy) ** 2) / size
      const f = Math.max(0, 1 - d / 3.25)
      const blend = (0.68 + 0.25 * power) * f * f * (3 - 2 * f)
      const heat = inkLevel * (1 - 0.75 * power * Math.max(0, 1 - d / 1.16))
      const color = Math.round(heat) * 3
      for (let k = 0; k < 3; k++) data[offset + k] = rgb[k] + (palette[color + k] - rgb[k]) * blend
      const base = Math.min(1, Math.max(0, (inkLevel - 120) / 68))
      const glow = Math.min(1, Math.max(0, (heat - 34) / 34))
      data[offset + 3] = 255 * (base + (glow - base) * blend)
    }
    context.putImageData(pixels, 0, 0)
    if (glyph.style.color !== 'transparent') glyph.style.color = 'transparent'
  }
  const move = (e) => {
    const box = canvas.getBoundingClientRect()
    if (!box.width || !box.height) return
    pointer = {
      x: Math.max(x, Math.min(w - x, ((e.clientX - box.left) * w) / box.width)),
      y: Math.max(h * 0.2, Math.min(h * 0.8, ((e.clientY - box.top) * h) / box.height)),
    }
  }
  const leave = () => {
    pointer = null
  }
  node.addEventListener('pointermove', move)
  node.addEventListener('pointerleave', leave)
  return {
    draw,
    dispose() {
      glyph.style.color = ''
      context.clearRect(0, 0, w, h)
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerleave', leave)
    },
  }
}

/** One clock for all three readings. The text remains the accessible value
 * and the visual fallback in hosts where canvas drawing is unavailable. */
export function mountHeatNumbers(host) {
  if (!host) return
  const doc = host.ownerDocument
  const win = doc.defaultView
  if (!win?.requestAnimationFrame || !win.matchMedia) return
  const reduced = win.matchMedia('(prefers-reduced-motion: reduce)')
  const dark = win.matchMedia('(prefers-color-scheme: dark)')
  let raf,
    last = 0,
    fields = [],
    visible = true
  const render = (now) => {
    if (doc.hidden || !visible) return
    const elapsed = now - last
    if (elapsed > 32 || !last) {
      fields.forEach((field, i) =>
        field.draw(now * 0.00115 + i * 2.1, last ? 1 - Math.exp(-elapsed * 0.009) : 1),
      )
      last = now
    }
    if (!reduced.matches && fields.length) raf = win.requestAnimationFrame(render)
  }
  const restart = () => {
    win.cancelAnimationFrame(raf)
    last = 0
    render(0)
  }
  const resize = () => {
    fields.forEach((f) => f.dispose())
    fields = []
    if (visible && !doc.hidden)
      for (const node of host.querySelectorAll('[data-metric]')) {
        const field = numerals(node, win)
        if (field) fields.push(field)
      }
    restart()
  }
  const size = win.ResizeObserver && new win.ResizeObserver(resize)
  const visibility =
    win.IntersectionObserver &&
    new win.IntersectionObserver(([entry]) => {
      if (visible !== entry.isIntersecting) {
        visible = entry.isIntersecting
        resize()
      }
    })
  const theme = win.MutationObserver && new win.MutationObserver(resize)
  // React can change a two-digit count without changing its box size.
  theme?.observe(host, { subtree: true, characterData: true, childList: true })
  for (const el of [doc.documentElement, doc.body])
    theme?.observe(el, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-ds-dark-theme'],
    })
  size?.observe(host)
  visibility?.observe(host)
  doc.addEventListener('visibilitychange', resize)
  dark.addEventListener?.('change', resize)
  reduced.addEventListener?.('change', restart)
  resize()
  return () => {
    size?.disconnect()
    theme?.disconnect()
    visibility?.disconnect()
    doc.removeEventListener('visibilitychange', resize)
    dark.removeEventListener?.('change', resize)
    reduced.removeEventListener?.('change', restart)
    win.cancelAnimationFrame(raf)
    fields.forEach((f) => f.dispose())
  }
}
