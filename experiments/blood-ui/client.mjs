/* global document, window, location, requestAnimationFrame, matchMedia, ResizeObserver */
import { start } from './host.js'
import { makeMap } from './graph.mjs'
import { makeGraph, groups, neighbours, visibleGraph } from './notes.mjs'
import { sample } from './demo.mjs'
import symbols from './icons.json'

const $ = (id) => document.getElementById(id)
const body = document.body
const demo = body.hasAttribute('data-demo')
const phone = matchMedia('(max-width:820px)')
const narrow = matchMedia('(max-width:1130px)')
const en = location.hash === '#en'
document.documentElement.lang = en ? 'en' : 'zh-CN'
const text = (zh, eg) => (en ? eg : zh)
const copy = {
  openMenu: ['浏览笔记和筛选', 'Browse and filter notes'],
  classic: ['原版面板', 'Classic panel'],
  refresh: ['刷新当前项目', 'Refresh project'],
  language: ['Switch to English', '切换到中文'],
  note: ['笔记详情', 'Note details'],
  catalog: ['记忆库', 'Library'],
  close: ['关闭', 'Close'],
  clear: ['清空搜索', 'Clear search'],
  notes: ['笔记', 'Notes'],
  view: ['图谱显示', 'Graph controls'],
  map: ['记忆图谱', 'Memory graph'],
  wide: ['展开图谱', 'Expand graph'],
  out: ['缩小', 'Zoom out'],
  in: ['放大', 'Zoom in'],
  fit: ['图谱居中', 'Fit to view'],
  scale: ['恢复原始比例', 'Reset zoom'],
  gesture: [
    '滚轮缩放　·　拖动平移　·　方向键选中',
    'Scroll to zoom  ·  Drag to pan  ·  Arrow keys to select',
  ],
}
const tr = (k) => copy[k][Number(en)]
const elem = (tag, cls, caption) => {
  const el = document.createElement(tag)
  if (cls) el.className = cls
  if (caption != null) el.textContent = caption
  return el
}
const icon = (name) => {
  const fragment = document.createElement('template')
  // Only trusted, local Lucide shapes enter HTML. Project content uses text nodes.
  fragment.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24">' + symbols[name] + '</svg>'
  return fragment.content.firstElementChild
}
const label = (el, t) => {
  el.title = t
  el.setAttribute('aria-label', t)
}
const button = (cls, fn) => {
  const el = elem('button', cls)
  el.addEventListener('click', fn)
  return el
}
const tag = (n) => groups[n.kind][Number(en)]
const tone = (el, kind) => el.style.setProperty('--tone', groups[kind][2])
const fmt = (n) => n.toLocaleString(en ? 'en-US' : 'zh-CN')
const caps = (t) => Array.from(t).slice(0, 160).join('')
for (const el of document.querySelectorAll('[data-icon]')) el.append(icon(el.dataset.icon))
for (const el of document.querySelectorAll('[data-copy]')) el.textContent = tr(el.dataset.copy)
for (const el of document.querySelectorAll('[data-tip]')) label(el, tr(el.dataset.tip))
const search = $('search')
search.placeholder = text('搜索笔记或标签', 'Search notes')
search.setAttribute('aria-label', search.placeholder)
$('filters').setAttribute('aria-label', text('按类型筛选', 'Filter by type'))
$('map').setAttribute(
  'aria-label',
  text(
    '记忆关系图，使用方向键选择，回车查看笔记',
    'Graph. Use arrows to select notes, Enter for details.',
  ),
)
$('surface').setAttribute('aria-label', tr('view'))
$('surface').setAttribute('role', 'group')
$('classic').hidden = demo
$('refresh').hidden = demo
$('lang').textContent = en ? '中文' : 'EN'
document.title = tr('map') + ' · Obsidian Memory'
let toastTimer
function message(t) {
  $('toast').hidden = false
  $('toast').textContent = t
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    $('toast').hidden = true
  }, 2600)
}
let graph = makeGraph({}),
  part = visibleGraph(graph),
  current = '',
  kind = '',
  query = '',
  matches = new Map()
let flags = 3,
  ready = false,
  busy = false,
  failed = false,
  key = null,
  phase = 0,
  searchToken = 0,
  readToken = 0,
  searchDelay
let lastFocus = null,
  shown = 60,
  viewHash = ''
const scene = makeMap($('map'), {
  pick,
  scale(z) {
    $('zoom').textContent = Math.round(z * 100) + '%'
    $('minus').disabled = z <= 0.5
    $('plus').disabled = z >= 4
  },
  hover(node, x, y) {
    const el = $('hover')
    el.hidden = !node
    if (!node) return
    el.textContent = node.title
    el.style.left =
      Math.max(4, Math.min($('stage').clientWidth - el.offsetWidth - 7, x + 15)) + 'px'
    el.style.top = Math.max(5, y - el.offsetHeight - 10) + 'px'
  },
})
function overlay(name) {
  const old = body.classList.contains('showSide') || body.classList.contains('showNote')
  if (!old && name) lastFocus = document.activeElement
  body.classList.toggle('showSide', name === 'side')
  body.classList.toggle('showNote', name === 'inspector')
  $('menu').setAttribute('aria-expanded', String(name === 'side'))
  $('showNote').setAttribute('aria-expanded', String(name === 'inspector'))
  $('veil').hidden = !name
  for (const n of ['side', 'inspector', 'stage']) $(n).inert = !!name && name !== n
  document.querySelector('.bar').inert = !!name
  if (name) {
    $(name).querySelector('.close').focus({ preventScroll: true })
    if (name === 'side') setupControls()
  } else if (old && lastFocus?.isConnected) lastFocus.focus({ preventScroll: true })
}
function visibleNote() {
  const id = graph.byId.get(current)
  return id && part.ids.has(current) ? id : null
}
function pick(id, source) {
  if (!graph.byId.has(id)) return
  const explicit = source === 'neighbour'
  if (explicit && !part.ids.has(id)) {
    kind = ''
    setQuery('', false)
  }
  current = id
  if (flags & 4) scene.fit()
  render(source)
  scene.reveal(id)
  if (narrow.matches && source !== 'keyboard' && !body.classList.contains('full'))
    overlay('inspector')
}
function listTypes() {
  const box = $('filters')
  const counts = new Map([['', graph.nodes.length]])
  for (const n of graph.nodes) counts.set(n.kind, (counts.get(n.kind) || 0) + 1)
  const signature = JSON.stringify([...counts])
  if (viewHash !== signature) {
    viewHash = signature
    box.replaceChildren()
    for (const type of ['', ...Object.keys(groups)]) {
      if (!counts.has(type)) continue
      const b = button('filter', () => {
        kind = type
        if (flags & 4) current = ''
        shown = 60
        scene.fit()
        render('filter')
      })
      b.dataset.kind = type
      if (type) tone(b, type)
      b.append(
        type ? elem('i', 'dot') : icon('layers'),
        elem('span', '', type ? groups[type][Number(en)] : text('全部记忆', 'All notes')),
        elem('span', 'num', fmt(counts.get(type))),
      )
      box.append(b)
    }
  }
  for (const b of box.children) b.setAttribute('aria-pressed', String(b.dataset.kind === kind))
}
function listNotes(source) {
  const box = $('notes'),
    previous = box.scrollTop
  const focus = box.contains(document.activeElement) ? document.activeElement.dataset.id : null
  $('resultCount').textContent = fmt(part.nodes.length)
  $('resultsTitle').textContent = query ? text('搜索结果', 'Results') : tr('notes')
  box.replaceChildren()
  let selected
  if (!part.nodes.length)
    box.append(
      elem('p', 'emptyList', busy ? text('正在读取…', 'Loading…') : text('暂无笔记', 'No notes')),
    )
  const rank = part.nodes.map((node, i) => ({ node, i, score: graph.links.get(node.id).size }))
  rank.sort((a, b) => b.score - a.score || a.i - b.i)
  for (const { node } of rank.slice(0, shown)) {
    const b = button('item', () => pick(node.id, 'list'))
    b.dataset.id = node.id
    tone(b, node.kind)
    b.append(icon(groups[node.kind][3]), elem('span', '', node.title))
    b.title = node.title
    if (current === node.id) {
      b.setAttribute('aria-current', 'true')
      selected = b
    }
    box.append(b)
    if (focus === node.id) b.focus({ preventScroll: true })
  }
  if (rank.length > shown) {
    const b = button('item', () => {
      const index = shown
      shown += 60
      listNotes('more')
      box.children[index]?.focus()
    })
    b.textContent = text('显示更多', 'Show more')
    box.append(b)
  }
  if (source === 'filter' || source === 'query') box.scrollTop = 0
  else box.scrollTop = previous
  if (['keyboard', 'canvas', 'neighbour'].includes(source))
    selected?.scrollIntoView({ block: 'nearest' })
}
function showEmpty() {
  const block = $('empty')
  block.hidden = !!part.nodes.length
  const filtered = !!(kind || query)
  $('recover').hidden = busy || (!filtered && !failed)
  $('recover').textContent = failed
    ? text('重新加载', 'Try again')
    : text('清除筛选', 'Clear filters')
  if (block.hidden) return
  $('emptyTitle').textContent = busy
    ? text('读取笔记…', 'Loading…')
    : failed
      ? text('暂时无法读取项目', 'Project unavailable')
      : filtered
        ? text('没有匹配的笔记', 'No matches')
        : text('当前项目还没有可见笔记', 'No visible notes yet')
  $('emptyText').textContent = busy
    ? ''
    : failed
      ? text(
          '请检查当前面板会话和工作区，再重新加载。',
          'Check the current panel session and workspace, then reload.',
        )
      : filtered
        ? text('换个关键词或清除类型筛选。', 'Change the query or clear the filters.')
        : text(
            '在原版面板检查项目绑定，或保存第一条记忆后刷新。',
            'Check the binding in the classic panel, or refresh after saving your first note.',
          )
}
function render(source = '') {
  listTypes()
  let filtered = visibleGraph(graph, { kind, query, matches })
  if (!filtered.ids.has(current)) {
    current =
      filtered.nodes.reduce(
        (a, b) => (!a || graph.links.get(b.id).size > graph.links.get(a.id).size ? b : a),
        null,
      )?.id ?? ''
  }
  if (flags & 4)
    filtered = visibleGraph(graph, { kind, query, matches, selected: current, focus: true })
  part = filtered
  listNotes(source)
  showEmpty()
  const n = fmt(part.nodes.length),
    e = fmt(part.edges.length)
  const info = text(n + ' 篇笔记  ·  ' + e + ' 条关联', n + ' notes  ·  ' + e + ' links')
  $('tallies').textContent =
    info +
    (demo && phone.matches ? text('  ·  示例', '  ·  Demo') : '') +
    (graph.truncated ? text('  ·  部分显示', '  ·  Partial') : '')
  scene.set(graph, part, current, {
    labels: !!(flags & 1),
    edges: !!(flags & 2),
    focus: !!(flags & 4),
  })
  detail()
}
async function call(route, args) {
  const response = await fetch('/obsidian-mem/' + route, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-obsidian-mem-panel': '1' },
    body: JSON.stringify({
      sessionId: 'codex-panel',
      locale: en ? 'en' : 'zh',
      scope: 'project',
      ...args,
    }),
    signal: AbortSignal.timeout(13000),
  })
  const result = await response.json()
  if (!response.ok || result.ok !== true) throw new Error(result.error?.code ?? 'unavailable')
  return result.value
}
async function find(q) {
  const res = await call('panel', {
    action: 'search',
    query: q,
    limit: 50,
    ...(key ? { contextKey: key } : {}),
  })
  return new Map(res.hits.map((h) => [h.path, h]))
}
async function copyPath(n) {
  try {
    await navigator.clipboard.writeText(n.path)
    message(text('已复制笔记路径', 'Note path copied'))
  } catch {
    message(n.path)
  }
}
let rendered = null
function detail() {
  const n = visibleNote()
  const box = $('detail')
  if (n && rendered === n && !matches.has(n.path)) return
  const token = ++readToken
  rendered = n
  box.replaceChildren()
  const summary = $('summary')
  summary.hidden = !n
  if (!n) {
    box.append(
      elem(
        'p',
        'muted',
        text('选中图谱节点后，在这里查看关联。', 'Select a note to see its connections.'),
      ),
    )
    return
  }
  summary.replaceChildren(elem('i', 'dot'), elem('span', 'cut', n.title), icon('chevron-right'))
  tone(summary, n.kind)
  const headline = elem('div', 'lineTop')
  const badge = elem('span', 'kind', tag(n))
  badge.prepend(icon(groups[n.kind][3]))
  tone(badge, n.kind)
  headline.append(badge)
  const description = elem('p', 'excerpt')
  const excerpt = matches.get(n.path)?.snippet || n.snippet
  const noText = text('当前范围内没有可用摘录。', 'No excerpt available in this view.')
  description.textContent = excerpt || (demo ? noText : text('正在查找原文…', 'Finding excerpt…'))
  box.append(headline, elem('h3', '', n.title), description)
  const tags = elem('div', 'tags')
  for (const t of n.tags.slice(0, 5)) {
    const chip = button('tag', () => {
      kind = ''
      setQuery(caps(t))
      if (narrow.matches) overlay(phone.matches ? 'side' : null)
    })
    chip.append(icon('hash'), elem('span', 'cut', t))
    chip.title = t
    tags.append(chip)
  }
  if (tags.children.length) box.append(tags)
  const path = button('copy', () => copyPath(n))
  path.append(icon('folder'), elem('span', 'cut', n.path), icon('copy'))
  label(path, text('复制路径 ', 'Copy path ') + n.path)
  box.append(path)
  const next = neighbours(graph, n.id).sort(
    (a, b) => graph.links.get(b.id).size - graph.links.get(a.id).size,
  )
  const h = elem('div', 'linked', text('关联笔记', 'Linked notes'))
  h.append(elem('span', 'num', fmt(next.length)))
  box.append(h)
  if (!next.length) box.append(elem('p', 'muted', text('暂时没有可见关联。', 'No visible links.')))
  for (const node of next) {
    const b = button('rel', () => pick(node.id, 'neighbour'))
    tone(b, node.kind)
    b.title = node.title
    b.append(elem('i', 'dot'), elem('span', '', node.title), icon('chevron-right'))
    box.append(b)
  }
  box.scrollTop = 0
  if (!demo && !excerpt) {
    const epoch = phase
    find(caps(n.title))
      .then((values) => {
        if (readToken === token && phase === epoch)
          description.textContent = values.get(n.path)?.snippet || noText
      })
      .catch((error) => {
        if (readToken !== token || phase !== epoch) return
        if (error.message === 'context-changed' || error.message === 'context-unavailable') expire()
        else description.textContent = noText
      })
  }
}
function clearLoaded() {
  graph = makeGraph({})
  matches.clear()
  current = ''
  key = null
  rendered = null
  searchToken++
  readToken++
  clearTimeout(searchDelay)
  $('project').textContent = ''
  $('hover').hidden = true
}
function markSource(t, problem = false) {
  $('source').textContent = t
  $('source').parentElement.dataset.state = problem ? 'alert' : 'ok'
}
function expire() {
  phase++
  clearLoaded()
  failed = true
  busy = false
  markSource(text('请刷新', 'Refresh'), true)
  $('refresh').disabled = false
  render()
}
function identity(x) {
  return x.project?.key ?? x.project?.projectId ?? null
}
async function refresh() {
  if (busy) return
  const epoch = ++phase
  clearLoaded()
  busy = true
  failed = false
  kind = ''
  query = ''
  search.value = ''
  $('clear').hidden = true
  $('refresh').disabled = true
  if (!demo) render()
  try {
    let payload
    if (demo) {
      payload = sample(en)
      $('project').textContent = 'dsh-obsidian-mem'
      markSource(text('离线示例', 'Offline demo'))
    } else {
      markSource(text('核验中', 'Checking'))
      const before = await call('panel', { action: 'overview' })
      const beforeKey = identity(before)
      payload = await call('graph', { action: 'snapshot' })
      const after = await call('panel', {
        action: 'overview',
        ...(before.project?.key ? { contextKey: beforeKey } : {}),
      })
      if (epoch !== phase) return
      if (beforeKey !== identity(after) || (!beforeKey && payload.nodes?.length))
        throw new Error('context-changed')
      key = after.project?.key ?? null
      $('project').textContent = after.project?.name || text('当前工作区', 'Current workspace')
      markSource(text('只读浏览', 'Read only'))
    }
    if (epoch !== phase) return
    graph = makeGraph(payload)
    if (demo) current = '0-0'
    busy = false
    $('refresh').disabled = false
    render()
  } catch {
    if (phase === epoch) expire()
  }
}
function setQuery(q, repaint = true) {
  query = q.trim()
  search.value = q
  $('clear').hidden = !q
  clearTimeout(searchDelay)
  const token = ++searchToken
  matches = new Map()
  shown = 60
  if (repaint) {
    scene.fit()
    render('query')
  }
  if (demo || !query || failed || busy) return
  searchDelay = setTimeout(async () => {
    try {
      const results = await find(query)
      if (token !== searchToken) return
      matches = results
      render('query')
    } catch (err) {
      if (token !== searchToken) return
      if (err.message === 'context-changed' || err.message === 'context-unavailable') expire()
      else
        message(text('暂时只匹配标题、标签和路径。', 'Searching titles, tags and paths for now.'))
    }
  }, 240)
}
function reset() {
  kind = ''
  current = demo ? '0-0' : ''
  setQuery('', false)
  scene.fit()
  render('filter')
}
function applyView(next, renderer) {
  if (!ready) {
    $('engine').textContent = 'Blood UI'
    $('engine').title = renderer
    $('surface').dataset.renderer = renderer
    ready = true
  }
  const changed = flags ^ next
  flags = next
  if (changed & 8) reset()
  else if (changed & 4) {
    scene.fit()
    render('filter')
  } else if (changed)
    scene.set(graph, part, current, {
      labels: !!(flags & 1),
      edges: !!(flags & 2),
      focus: !!(flags & 4),
    })
}
let booting = false
async function setupControls() {
  if (booting || !$('surface').clientWidth) return
  booting = true
  try {
    await start({ onView: applyView })
  } catch {
    $('surface').hidden = true
    $('engine').textContent = text('简洁模式', 'Basic mode')
    const box = $('fallback')
    box.hidden = false
    function simple() {
      box.replaceChildren()
      for (const [bit, name] of [
        [4, text('仅看直接关联', 'Related only')],
        [1, text('显示标题', 'Note labels')],
        [2, text('显示连线', 'Connections')],
        [8, text('重置视图', 'Reset view')],
      ]) {
        const b = button('', () => {
          if (bit === 8) {
            flags = 3
            reset()
          } else {
            flags ^= bit
            render()
          }
          simple()
        })
        b.textContent = name
        if (bit !== 8) b.setAttribute('aria-pressed', String(!!(flags & bit)))
        box.append(b)
      }
    }
    simple()
  }
}
search.addEventListener('input', (e) => {
  if (!e.isComposing) setQuery(search.value)
})
search.addEventListener('compositionend', () => setQuery(search.value))
search.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing && part.nodes.length) pick(current, 'list')
})
$('clear').onclick = () => {
  setQuery('')
  search.focus()
}
$('recover').onclick = () => (failed ? refresh() : reset())
$('summary').onclick = () => overlay('inspector')
$('showNote').onclick = () => overlay('inspector')
$('menu').onclick = () => overlay('side')
$('veil').onclick = () => overlay(null)
for (const b of document.querySelectorAll('.close')) b.onclick = () => overlay(null)
$('lang').onclick = () => {
  location.hash = en ? 'zh' : 'en'
  location.reload()
}
$('refresh').onclick = refresh
$('minus').onclick = () => scene.adjust(1 / 1.22)
$('plus').onclick = () => scene.adjust(1.22)
$('zoom').onclick = $('fit').onclick = scene.fit
$('wide').onclick = () => {
  const wide = body.classList.toggle('full')
  $('wide').setAttribute('aria-pressed', String(wide))
  $('wide').replaceChildren(icon(wide ? 'minimize-2' : 'maximize-2'))
  label($('wide'), wide ? text('退出展开', 'Exit expanded view') : tr('wide'))
  scene.fit()
}
window.addEventListener('keydown', (e) => {
  if (e.isComposing) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (body.classList.contains('full')) $('wide').click()
    overlay(phone.matches ? 'side' : null)
    search.focus()
    search.select()
  }
  if (e.key === 'Escape') {
    if (search === document.activeElement && search.value) {
      e.preventDefault()
      setQuery('')
    } else if (!$('veil').hidden) overlay(null)
    else if (body.classList.contains('full')) $('wide').click()
    else if (kind || query) reset()
  }
  if (e.key === 'Tab' && !$('veil').hidden) {
    const panel = $(body.classList.contains('showSide') ? 'side' : 'inspector')
    const list = [...panel.querySelectorAll('button:enabled,input')].filter(
      (x) => x.offsetWidth && x.tabIndex >= 0,
    )
    const first = list[0],
      last = list.at(-1)
    if (
      (e.shiftKey && first === document.activeElement) ||
      (!e.shiftKey && last === document.activeElement)
    ) {
      e.preventDefault()
      ;(e.shiftKey ? last : first)?.focus()
    }
  }
})
for (const media of [phone, narrow])
  media.addEventListener('change', () => {
    overlay(null)
    requestAnimationFrame(setupControls)
  })
new ResizeObserver(() => {
  if ($('surface').clientWidth) setupControls()
}).observe($('surface'))
if (!demo) {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      phase++
      clearLoaded()
      busy = false
      render()
    } else refresh()
  })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) refresh()
  })
}
refresh()
setupControls()
