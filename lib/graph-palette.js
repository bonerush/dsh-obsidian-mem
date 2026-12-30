// @ts-check

export const COLOR_SLOTS = {
  fill: 'color-fill',
  fillFocused: 'color-fill-focused',
  fillTag: 'color-fill-tag',
  fillUnresolved: 'color-fill-unresolved',
  fillAttachment: 'color-fill-attachment',
  arrow: 'color-arrow',
  circle: 'color-circle',
  line: 'color-line',
  text: 'color-text',
  fillHighlight: 'color-fill-highlight',
  lineHighlight: 'color-line-highlight',
}

export const FALLBACK_RGB = 0x888888
const channels = (slot) => [(slot.rgb >> 16) & 255, (slot.rgb >> 8) & 255, slot.rgb & 255]

/** @param {unknown} value @returns {{a: number, rgb: number}|null} */
export function parseColor(value) {
  const text = String(value ?? '').trim()
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/iu)
  if (hex !== null) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((char) => char + char).join('') : hex[1]
    return { a: 1, rgb: Number.parseInt(digits, 16) }
  }
  const match = text.match(/rgba?\(([^)]+)\)/u)
  if (match === null) return null
  const parts = match[1].split(',').map((part) => Number.parseFloat(part))
  if (parts.length < 3 || parts.slice(0, 3).some((part) => !Number.isFinite(part))) return null
  const alpha = parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1
  return {
    a: alpha,
    rgb: ((parts[0] & 255) << 16) | ((parts[1] & 255) << 8) | (parts[2] & 255),
  }
}

/** @param {{a: number, rgb: number}} slot @returns {{a: number, rgb: number, css: string, opaque: string}} */
export function withCss(slot) {
  const [r, g, b] = channels(slot)
  return { ...slot, css: `rgba(${r}, ${g}, ${b}, ${slot.a})`, opaque: `rgb(${r}, ${g}, ${b})` }
}

/**
 * @param {unknown} value
 * @param {{a: number, rgb: number, css: string, opaque: string}} fallback
 * @returns {{a: number, rgb: number, css: string, opaque: string}}
 */
export function colorOf(value, fallback) {
  const parsed = parseColor(value)
  return parsed === null ? fallback : withCss(parsed)
}

/**
 * @param {object} options
 * @param {Document} options.document
 * @param {Window} options.win
 * @param {Element} options.host
 * @returns {object}
 */
export function resolvePalette({ document, win, host }) {
  const palette = {}
  // Insert all probes before the first style read to avoid a layout per slot.
  const probes = new Map()
  try {
    for (const [key, className] of Object.entries(COLOR_SLOTS)) {
      const probe = document.createElement('div')
      probe.className = 'graph-view ' + className
      probe.setAttribute('aria-hidden', 'true')
      probe.style.position = 'absolute'
      probe.style.visibility = 'hidden'
      probe.style.pointerEvents = 'none'
      host.appendChild(probe)
      probes.set(key, probe)
    }
    for (const [key, probe] of probes) {
      const style = win.getComputedStyle(probe)
      const parsed = parseColor(style.color)
      const opacity = Number.parseFloat(style.opacity)
      palette[key] = withCss(
        parsed === null
          ? { a: 1, rgb: FALLBACK_RGB }
          : { a: (Number.isFinite(opacity) ? opacity : 1) * parsed.a, rgb: parsed.rgb },
      )
    }
  } finally {
    for (const probe of probes.values()) host.removeChild(probe)
  }
  return palette
}
