/* global document */
// Lightweight browser React-compatible runtime supporting the exact hook and
// DOM/SVG surface required by lib/client.js and lib/memory-panel.js.

export const Fragment = Symbol('obsidian-mem.Fragment')

const SVG_NS = 'http://www.w3.org/2000/svg'
const SVG_ATTR_ALIASES = new Map([
  ['strokeWidth', 'stroke-width'],
  ['strokeLinecap', 'stroke-linecap'],
  ['strokeLinejoin', 'stroke-linejoin'],
  ['strokeMiterlimit', 'stroke-miterlimit'],
  ['strokeDasharray', 'stroke-dasharray'],
  ['strokeDashoffset', 'stroke-dashoffset'],
  ['strokeOpacity', 'stroke-opacity'],
  ['fillOpacity', 'fill-opacity'],
  ['fillRule', 'fill-rule'],
  ['clipRule', 'clip-rule'],
  ['clipPath', 'clip-path'],
  ['textAnchor', 'text-anchor'],
])
const UNITLESS_STYLES = new Set([
  'animationIterationCount',
  'aspectRatio',
  'boxFlex',
  'columnCount',
  'columns',
  'flex',
  'flexGrow',
  'flexShrink',
  'fontWeight',
  'gridArea',
  'gridColumn',
  'gridColumnEnd',
  'gridColumnStart',
  'gridRow',
  'gridRowEnd',
  'gridRowStart',
  'lineClamp',
  'lineHeight',
  'opacity',
  'order',
  'orphans',
  'scale',
  'tabSize',
  'widows',
  'zIndex',
  'zoom',
])

let activeComponent = null
let activeHookIndex = 0
let pendingComponents = new Set()
let renderScheduled = false
let pendingEffects = []

function normalizeChildren(children, out = []) {
  for (const child of children) {
    if (child === null || child === undefined || typeof child === 'boolean') continue
    if (Array.isArray(child)) {
      normalizeChildren(child, out)
    } else if (typeof child === 'string' || typeof child === 'number') {
      out.push({ type: '#text', props: { nodeValue: String(child) }, key: null, ref: null })
    } else if (typeof child === 'object' && child.type !== undefined) {
      out.push(child)
    }
  }
  return out
}

export function createElement(type, rawProps, ...rawChildren) {
  const props = rawProps === null || rawProps === undefined ? {} : { ...rawProps }
  const key = Object.hasOwn(props, 'key') ? props.key : null
  const ref = Object.hasOwn(props, 'ref') ? props.ref : null
  delete props.key
  delete props.ref

  const childInput =
    rawChildren.length > 0
      ? rawChildren
      : props.children !== undefined
        ? Array.isArray(props.children)
          ? props.children
          : [props.children]
        : []
  delete props.children
  props.children = normalizeChildren(childInput)

  return { type, props, key, ref }
}

function scheduleFlush() {
  if (renderScheduled) return
  renderScheduled = true
  queueMicrotask(() => {
    renderScheduled = false
    const batch = [...pendingComponents]
    pendingComponents.clear()
    for (const fiber of batch) {
      if (!fiber.unmounted) rerenderComponent(fiber)
    }
    flushEffects()
  })
}

function flushEffects() {
  if (pendingEffects.length === 0) return
  const queue = pendingEffects
  pendingEffects = []
  for (const task of queue) {
    if (task.fiber.unmounted) continue
    runEffectHook(task.hook)
  }
}

function runEffectHook(hook) {
  if (typeof hook.cleanup === 'function') {
    const prevCleanup = hook.cleanup
    hook.cleanup = null
    try {
      prevCleanup()
    } catch {
      // Isolate cleanup errors cleanly.
    }
  }
  const result = hook.create()
  hook.cleanup = typeof result === 'function' ? result : null
}

function depsChanged(prev, next) {
  if (prev === undefined || next === undefined || next === null || prev === null) return true
  if (prev.length !== next.length) return true
  for (let idx = 0; idx < next.length; idx += 1) {
    if (!Object.is(prev[idx], next[idx])) return true
  }
  return false
}

function currentHook() {
  if (activeComponent === null) {
    throw new Error('Hooks can only be called inside a component render')
  }
  const idx = activeHookIndex
  activeHookIndex += 1
  return { fiber: activeComponent, idx }
}

export function useState(initial) {
  const { fiber, idx } = currentHook()
  if (idx >= fiber.hooks.length) {
    const value = typeof initial === 'function' ? initial() : initial
    const setState = (updater) => {
      const slot = fiber.hooks[idx]
      const next = typeof updater === 'function' ? updater(slot.value) : updater
      if (Object.is(slot.value, next)) return
      slot.value = next
      pendingComponents.add(fiber)
      scheduleFlush()
    }
    fiber.hooks[idx] = { kind: 'state', value, setState }
  }
  const slot = fiber.hooks[idx]
  return [slot.value, slot.setState]
}

export function useRef(initial) {
  const { fiber, idx } = currentHook()
  if (idx >= fiber.hooks.length) {
    fiber.hooks[idx] = { kind: 'ref', current: initial }
  }
  return fiber.hooks[idx]
}

export function useMemo(factory, deps) {
  const { fiber, idx } = currentHook()
  if (idx >= fiber.hooks.length) {
    fiber.hooks[idx] = { kind: 'memo', value: factory(), deps }
    return fiber.hooks[idx].value
  }
  const slot = fiber.hooks[idx]
  if (depsChanged(slot.deps, deps)) {
    slot.value = factory()
    slot.deps = deps
  }
  return slot.value
}

function registerEffect(kind, create, deps) {
  const { fiber, idx } = currentHook()
  if (idx >= fiber.hooks.length) {
    const hook = { kind, create, deps, hasPrev: true, cleanup: null }
    fiber.hooks[idx] = hook
    if (kind === 'layout') {
      fiber.layoutQueue.push(hook)
    } else {
      pendingEffects.push({ fiber, hook })
    }
    return
  }
  const hook = fiber.hooks[idx]
  if (depsChanged(hook.deps, deps)) {
    hook.create = create
    hook.deps = deps
    if (kind === 'layout') {
      fiber.layoutQueue.push(hook)
    } else {
      pendingEffects.push({ fiber, hook })
    }
  }
}

export function useEffect(create, deps) {
  registerEffect('effect', create, deps)
}

export function useLayoutEffect(create, deps) {
  registerEffect('layout', create, deps)
}

function setRef(ref, value) {
  if (typeof ref === 'function') {
    ref(value)
  } else if (ref !== null && typeof ref === 'object') {
    ref.current = value
  }
}

function applyStyle(dom, prevStyle, nextStyle) {
  const prev = prevStyle && typeof prevStyle === 'object' ? prevStyle : {}
  const next = nextStyle && typeof nextStyle === 'object' ? nextStyle : {}
  for (const key of Object.keys(prev)) {
    if (!Object.hasOwn(next, key)) {
      if (key.startsWith('--')) dom.style.removeProperty?.(key)
      else dom.style[key] = ''
    }
  }
  for (const [key, raw] of Object.entries(next)) {
    if (Object.is(prev[key], raw)) continue
    if (key.startsWith('--')) {
      dom.style.setProperty?.(key, raw == null ? '' : String(raw))
      continue
    }
    if (raw === null || raw === undefined || raw === false) {
      dom.style[key] = ''
    } else if (typeof raw === 'number' && raw !== 0 && !UNITLESS_STYLES.has(key)) {
      dom.style[key] = `${raw}px`
    } else {
      dom.style[key] = String(raw)
    }
  }
}

function isTextChangeControl(dom) {
  const tag = String(dom.tagName ?? '').toLowerCase()
  if (tag === 'textarea') return true
  if (tag !== 'input') return false
  const inputType = String(dom.attributes?.get?.('type') ?? dom.type ?? 'text').toLowerCase()
  return inputType !== 'checkbox' && inputType !== 'radio'
}

function bindEvent(fiber, dom, propName, handler) {
  const rawEvent = propName.slice(2).toLowerCase()
  if (!fiber.listeners) fiber.listeners = new Map()
  const existing = fiber.listeners.get(propName)
  if (existing) {
    for (const [evtName, fn] of existing) {
      dom.removeEventListener(evtName, fn)
    }
    fiber.listeners.delete(propName)
  }
  if (typeof handler !== 'function') return

  if (rawEvent === 'change' && isTextChangeControl(dom)) {
    let lastValue
    const onInput = (event) => {
      lastValue = dom.value
      handler(event)
    }
    const onChange = (event) => {
      if (lastValue !== undefined && Object.is(lastValue, dom.value)) {
        lastValue = undefined
        return
      }
      handler(event)
    }
    dom.addEventListener('input', onInput)
    dom.addEventListener('change', onChange)
    fiber.listeners.set(propName, [
      ['input', onInput],
      ['change', onChange],
    ])
    return
  }

  dom.addEventListener(rawEvent, handler)
  fiber.listeners.set(propName, [[rawEvent, handler]])
}

function normalizeAttributeName(key, isSvg) {
  if (isSvg && SVG_ATTR_ALIASES.has(key)) return SVG_ATTR_ALIASES.get(key)
  return key
}

function updateDomProps(fiber, dom, prevProps, nextProps, isSvg) {
  for (const key of Object.keys(prevProps)) {
    if (key === 'children') continue
    if (!Object.hasOwn(nextProps, key)) {
      if (key === 'style') {
        applyStyle(dom, prevProps.style, {})
      } else if (key.startsWith('on') && key.length > 2) {
        bindEvent(fiber, dom, key, null)
      } else if (key === 'className') {
        dom.removeAttribute('class')
      } else if (key === 'htmlFor') {
        dom.removeAttribute('for')
      } else if (key === 'tabIndex') {
        dom.removeAttribute('tabindex')
      } else {
        dom.removeAttribute(normalizeAttributeName(key, isSvg))
      }
    }
  }

  for (const [key, value] of Object.entries(nextProps)) {
    if (key === 'children') continue
    const prev = prevProps[key]
    if (Object.is(prev, value) && key !== 'value' && key !== 'checked') continue

    if (key === 'style') {
      applyStyle(dom, prev, value)
    } else if (key.startsWith('on') && key.length > 2) {
      bindEvent(fiber, dom, key, value)
    } else if (key === 'className') {
      if (value == null || value === false) dom.removeAttribute('class')
      else dom.setAttribute('class', String(value))
    } else if (key === 'htmlFor') {
      if (value == null || value === false) dom.removeAttribute('for')
      else dom.setAttribute('for', String(value))
    } else if (key === 'tabIndex') {
      if (value === null || value === undefined || value === false) {
        dom.removeAttribute('tabindex')
      } else {
        dom.tabIndex = Number(value)
        dom.setAttribute('tabindex', String(value))
      }
    } else if (key === 'value') {
      const nextVal = value == null ? '' : String(value)
      if (dom.value !== nextVal) dom.value = nextVal
    } else if (key === 'checked') {
      const checked = Boolean(value)
      if (dom.checked !== checked) dom.checked = checked
    } else if (typeof value === 'boolean') {
      const attrName = normalizeAttributeName(key, isSvg)
      if (key.startsWith('aria-')) {
        dom.setAttribute(attrName, value ? 'true' : 'false')
        continue
      }
      if (
        !isSvg &&
        (key === 'disabled' || key === 'readOnly' || key === 'selected' || key === 'multiple')
      ) {
        dom[key] = value
      }
      if (value) dom.setAttribute(attrName, '')
      else dom.removeAttribute(attrName)
    } else if (value === null || value === undefined) {
      dom.removeAttribute(normalizeAttributeName(key, isSvg))
    } else {
      dom.setAttribute(normalizeAttributeName(key, isSvg), String(value))
    }
  }
}

function collectDomNodes(fiber, out = []) {
  if (fiber === null || fiber === undefined) return out
  if (fiber.dom) {
    out.push(fiber.dom)
  } else if (Array.isArray(fiber.children)) {
    for (const child of fiber.children) collectDomNodes(child, out)
  }
  return out
}

function unmountFiber(fiber) {
  if (!fiber || fiber.unmounted) return
  fiber.unmounted = true
  if (Array.isArray(fiber.children)) {
    for (const child of fiber.children) unmountFiber(child)
  }
  if (Array.isArray(fiber.hooks)) {
    for (const hook of fiber.hooks) {
      if (typeof hook?.cleanup === 'function') {
        try {
          hook.cleanup()
        } catch {
          // Ignore unmount cleanup error.
        }
        hook.cleanup = null
      }
    }
  }
  if (fiber.listeners && fiber.dom) {
    for (const pairs of fiber.listeners.values()) {
      for (const [evtName, fn] of pairs) {
        fiber.dom.removeEventListener(evtName, fn)
      }
    }
    fiber.listeners.clear()
  }
  if (fiber.ref) setRef(fiber.ref, null)
  if (fiber.dom && fiber.dom.parentNode) {
    fiber.dom.parentNode.removeChild(fiber.dom)
  }
}

function insertNodesBefore(parentDom, nodes, anchorDom) {
  for (const node of nodes) {
    parentDom.insertBefore(node, anchorDom ?? null)
  }
}

function canReuse(prevFiber, nextVNode) {
  return (
    prevFiber !== null &&
    prevFiber !== undefined &&
    !prevFiber.unmounted &&
    prevFiber.vnode.type === nextVNode.type &&
    prevFiber.vnode.key === nextVNode.key
  )
}

function reconcileChildList(parentDom, prevFibers, nextVNodes, isSvg) {
  const remainingByKey = new Map()
  const remainingUnkeyed = []
  for (let idx = 0; idx < prevFibers.length; idx += 1) {
    const pf = prevFibers[idx]
    if (pf.vnode.key !== null && pf.vnode.key !== undefined) {
      remainingByKey.set(pf.vnode.key, { fiber: pf, idx })
    } else {
      remainingUnkeyed.push({ fiber: pf, idx })
    }
  }

  let unkeyedCursor = 0
  const nextFibers = []
  const reused = new Set()

  for (const vnode of nextVNodes) {
    let matched = null
    if (vnode.key !== null && vnode.key !== undefined) {
      const candidate = remainingByKey.get(vnode.key)
      if (candidate && canReuse(candidate.fiber, vnode)) {
        matched = candidate.fiber
        reused.add(candidate.fiber)
        remainingByKey.delete(vnode.key)
      }
    } else {
      while (unkeyedCursor < remainingUnkeyed.length) {
        const candidate = remainingUnkeyed[unkeyedCursor]
        unkeyedCursor += 1
        if (reused.has(candidate.fiber)) continue
        if (canReuse(candidate.fiber, vnode)) {
          matched = candidate.fiber
          reused.add(matched)
        }
        break
      }
    }
    nextFibers.push(mountOrUpdate(parentDom, matched, vnode, isSvg))
  }

  for (const pf of prevFibers) {
    if (!reused.has(pf)) unmountFiber(pf)
  }

  // Place nodes in exact order using reverse pass against right-sibling anchor.
  let anchor = null
  for (let idx = nextFibers.length - 1; idx >= 0; idx -= 1) {
    const nodes = collectDomNodes(nextFibers[idx])
    for (let n = nodes.length - 1; n >= 0; n -= 1) {
      const node = nodes[n]
      if (node.parentNode !== parentDom || node.nextSibling !== anchor) {
        parentDom.insertBefore(node, anchor)
      }
      anchor = node
    }
  }

  return nextFibers
}

function rerenderComponent(fiber) {
  const prevComponent = activeComponent
  const prevIndex = activeHookIndex
  activeComponent = fiber
  activeHookIndex = 0
  fiber.layoutQueue = []
  let rendered
  try {
    rendered = fiber.vnode.type(fiber.vnode.props)
  } finally {
    activeComponent = prevComponent
    activeHookIndex = prevIndex
  }
  const childVNodes = normalizeChildren([rendered])
  fiber.children = reconcileChildList(fiber.parentDom, fiber.children, childVNodes, fiber.isSvg)
  for (const layoutHook of fiber.layoutQueue) {
    runEffectHook(layoutHook)
  }
  fiber.layoutQueue = []
}

function mountOrUpdate(parentDom, prevFiber, vnode, parentIsSvg) {
  if (typeof vnode.type === 'function') {
    const fiber =
      prevFiber && canReuse(prevFiber, vnode)
        ? prevFiber
        : {
            vnode,
            parentDom,
            isSvg: parentIsSvg,
            hooks: [],
            layoutQueue: [],
            children: [],
            unmounted: false,
          }
    fiber.parentDom = parentDom
    fiber.isSvg = parentIsSvg
    fiber.vnode = vnode
    rerenderComponent(fiber)
    return fiber
  }

  if (vnode.type === Fragment) {
    const fiber =
      prevFiber && canReuse(prevFiber, vnode)
        ? prevFiber
        : { vnode, parentDom, isSvg: parentIsSvg, children: [], unmounted: false }
    fiber.parentDom = parentDom
    fiber.isSvg = parentIsSvg
    fiber.vnode = vnode
    fiber.children = reconcileChildList(
      parentDom,
      fiber.children,
      vnode.props.children ?? [],
      parentIsSvg,
    )
    return fiber
  }

  if (vnode.type === '#text') {
    const reuse = prevFiber && canReuse(prevFiber, vnode)
    const dom = reuse ? prevFiber.dom : document.createTextNode(vnode.props.nodeValue)
    if (reuse && prevFiber.vnode.props.nodeValue !== vnode.props.nodeValue) {
      dom.textContent = vnode.props.nodeValue
    }
    return { vnode, parentDom, dom, children: [], unmounted: false }
  }

  const tag = String(vnode.type)
  const isSvgNode = parentIsSvg || tag === 'svg'
  const childSvg = isSvgNode && tag !== 'foreignObject'
  const reuse = prevFiber && canReuse(prevFiber, vnode)
  const fiber = reuse
    ? prevFiber
    : {
        vnode,
        parentDom,
        isSvg: isSvgNode,
        dom: isSvgNode ? document.createElementNS(SVG_NS, tag) : document.createElement(tag),
        children: [],
        listeners: new Map(),
        ref: null,
        unmounted: false,
      }

  const prevProps = reuse ? prevFiber.vnode.props : {}
  const prevRef = reuse ? prevFiber.ref : null
  fiber.vnode = vnode
  fiber.parentDom = parentDom
  fiber.ref = vnode.ref

  updateDomProps(fiber, fiber.dom, prevProps, vnode.props, isSvgNode)
  fiber.children = reconcileChildList(
    fiber.dom,
    fiber.children,
    vnode.props.children ?? [],
    childSvg,
  )
  // Re-apply <select value> after <option> children exist so initial mount picks the right option.
  if (tag === 'select' && Object.hasOwn(vnode.props, 'value')) {
    const nextVal = vnode.props.value == null ? '' : String(vnode.props.value)
    if (fiber.dom.value !== nextVal) fiber.dom.value = nextVal
  }

  if (prevRef !== vnode.ref) {
    if (prevRef) setRef(prevRef, null)
    if (vnode.ref) setRef(vnode.ref, fiber.dom)
  } else if (!reuse && vnode.ref) {
    setRef(vnode.ref, fiber.dom)
  }

  if (!reuse && !fiber.dom.parentNode) {
    insertNodesBefore(parentDom, [fiber.dom], null)
  }

  return fiber
}

const rootContainers = new WeakMap()

export function render(vnode, container) {
  const prevFibers = rootContainers.get(container) ?? []
  const nextVNodes = normalizeChildren([vnode])
  const nextFibers = reconcileChildList(container, prevFibers, nextVNodes, false)
  rootContainers.set(container, nextFibers)
  flushEffects()
}

export default {
  Fragment,
  createElement,
  useState,
  useRef,
  useMemo,
  useEffect,
  useLayoutEffect,
  render,
}
