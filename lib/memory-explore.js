// These are aggregates over the already verified sample. They never expose
// note paths or create extra relationships in the vault graph.
const HEIGHT = 180
const percent = (n) => (n / HEIGHT) * 100 + '%'

function groups(notes, key, label) {
  const map = new Map()
  for (const note of notes) {
    const id = note[key]
    if (!map.has(id)) map.set(id, { id, label: label(note), notes: [] })
    map.get(id).notes.push(note)
  }
  return [...map.values()].sort((a, b) => b.notes.length - a.notes.length)
}

/** Link widths share a single scale on both sides. Reserve vertical room
 * outside each stack for the labels, even for a one-note category.
 */
export function flowModel(notes, origin, typeLabel) {
  const sources = groups(notes, 'level', origin)
  const types = groups(notes, 'type', (n) => typeLabel(n.type))
  const paths = []
  const space = HEIGHT - 17 * Math.max(sources.length, types.length)
  const scale = Math.min(
    space / Math.max(1, notes.length),
    90 / Math.max(1, sources[0]?.notes.length ?? 0, types[0]?.notes.length ?? 0),
  )
  for (const side of [sources, types]) {
    const gap = (HEIGHT - notes.length * scale) / Math.max(1, side.length)
    let y = gap / 2
    for (const group of side) {
      group.width = group.notes.length * scale
      group.center = y + group.width / 2
      group.start = group.offset = y
      y += group.width + gap
    }
  }
  for (const source of sources)
    for (const type of types) {
      const members = source.notes.filter((n) => n.type === type.id)
      if (!members.length) continue
      const width = members.length * scale
      const a = source.offset + width / 2,
        b = type.offset + width / 2
      paths.push({
        id: source.id + '/' + type.id,
        label: source.label + ' → ' + type.label,
        source: source.id,
        type: type.id,
        notes: members,
        width,
        d: 'M4 ' + a + ' C96 ' + a + ' 84 ' + b + ' 176 ' + b,
      })
      source.offset += width
      type.offset += width
    }
  return { sources, types, paths }
}

/** Keep a single tab stop in the note field. Dates are sorted from the
 * center out, with undated records last and ties in the supplied list order.
 */
export function createExploration({ React, t, box, txt, heading, icon }) {
  const h = React.createElement
  const quantity = (n) => t(n + ' 条笔记', n + (n === 1 ? ' note' : ' notes'))
  const activate = (fn) => (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      fn()
    }
  }
  function flow(data, active, select, hovered, hover) {
    const { sources, types, paths } = data
    const hot = paths.find((p) => p.id === hovered) ?? paths.find((p) => p.id === active)
    const dim = (p) => (hot ? p !== hot : active && ![p.source, p.type].includes(active))
    const labels = (side, key) =>
      box(
        'area-flow-labels',
        side.map((g) =>
          h(
            'button',
            {
              key: g.id,
              type: 'button',
              'aria-pressed': g.id === active,
              onClick: () => select(g.id, key),
              style: { top: percent(g.center) },
            },
            txt('', g.label),
            h('b', null, g.notes.length),
          ),
        ),
      )
    const bars = (side, x) =>
      side.map((g) =>
        h('rect', {
          key: g.id,
          x,
          y: g.start,
          width: 4,
          height: g.width,
          rx: 1.4,
          'data-tone': g.id,
        }),
      )
    return h(
      'section',
      { className: 'area-card area-flow' },
      box(
        'area-card-head',
        heading(t('记忆流向', 'Memory flow')),
        txt('area-muted', t('来源 → 类型', 'Source → type')),
      ),
      box(
        'area-flow-body',
        labels(sources, 'level'),
        h(
          'svg',
          { viewBox: '0 0 180 ' + HEIGHT, preserveAspectRatio: 'none' },
          paths.map((p) => {
            const pick = () => select(p.id, 'type')
            return h(
              'g',
              {
                key: p.id,
                'data-tone': p.type,
                'data-lit': hot === p,
                'data-faint': Boolean(dim(p)),
                role: 'button',
                tabIndex: 0,
                'aria-pressed': active === p.id,
                'data-flow': p.id,
                'aria-label': p.label + ' · ' + quantity(p.notes.length),
                onPointerEnter: () => hover(p.id),
                onPointerLeave: () => hover(null),
                onFocus: () => hover(p.id),
                onBlur: () => hover(null),
                onKeyDown: activate(pick),
                onClick: pick,
              },
              h('path', { d: p.d, strokeWidth: p.width }),
              h('path', { d: p.d, className: 'area-flow-trace' }),
              h('path', { d: p.d, stroke: 'transparent', strokeWidth: Math.max(p.width, 6) }),
            )
          }),
          ...bars(sources, 0),
          ...bars(types, 176),
        ),
        labels(types, 'type'),
      ),
      h(
        'div',
        { className: 'area-flow-caption', 'aria-live': 'polite' },
        hot
          ? hot.label + ' · ' + quantity(hot.notes.length)
          : t('点选色带，查看这组笔记', 'Select a band to see the notes'),
      ),
    )
  }

  function explore(notes, index, focus, open, origin, typeLabel) {
    const sorted = [...notes].sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''))
    const length = sorted.length
    const pos = index < length ? index : 0
    const current = sorted[pos]
    const position = (i) => {
      const radius = length === 1 ? 0 : 91 * Math.sqrt((i + 0.35) / length)
      const angle = i * Math.PI * (3 - Math.sqrt(5)) - 0.72
      return [100 + radius * Math.cos(angle), 100 + radius * Math.sin(angle)]
    }
    const [x, y] = position(pos)
    const step = (e, i) => {
      const next = {
        ArrowUp: i - 1,
        ArrowLeft: i - 1,
        ArrowRight: i + 1,
        ArrowDown: i + 1,
        Home: 0,
        End: length - 1,
      }[e.key]
      if (next == null) return
      e.preventDefault()
      e.currentTarget.parentElement.children[(next + length) % length]?.focus()
    }
    return h(
      'section',
      { className: 'area-card area-explore' },
      box(
        'area-card-head',
        heading(t('逐条探索', 'Explore notes')),
        length > 1
          ? h(
              'button',
              {
                className: 'area-shuffle',
                type: 'button',
                onClick: () => focus((pos + 1 + Math.floor(Math.random() * (length - 1))) % length),
              },
              icon('shuffle', 15),
              t('换一条', 'Shuffle'),
            )
          : null,
      ),
      box(
        'area-explore-body',
        h(
          'svg',
          {
            viewBox: '0 0 200 200',
            className: 'area-spiral',
            role: 'group',
            'aria-label': t('从新到旧，每点一条笔记', 'One dot per note, newest first'),
          },
          ...[31, 61, 93].map((r) =>
            h('circle', { key: r, className: 'area-guide', cx: 100, cy: 100, r }),
          ),
          h('circle', { className: 'area-orbit', cx: x, cy: y, r: 11, 'data-tone': current.type }),
          h(
            'g',
            null,
            sorted.map((n, i) => {
              const [cx, cy] = position(i)
              return h(
                'g',
                {
                  key: i,
                  role: 'button',
                  'aria-label': n.title,
                  tabIndex: i === pos ? 0 : -1,
                  'data-point': i,
                  'data-tone': n.type,
                  'data-current': i === pos,
                  style: { transform: 'translate(' + cx + 'px,' + cy + 'px)' },
                  onFocus: () => focus(i),
                  onPointerEnter: () => focus(i),
                  onKeyDown: (e) => {
                    step(e, i)
                    activate(() => open(n.title))(e)
                  },
                  onClick: () => open(n.title),
                },
                h('circle', { r: 8.5, fill: 'transparent' }),
                h('circle', { r: Math.min(6, 42 / Math.sqrt(length)), className: 'area-bead' }),
              )
            }),
          ),
        ),
        h(
          'div',
          { className: 'area-preview', 'data-tone': current.type },
          txt('area-preview-kind', icon(current.type, 15), typeLabel(current.type)),
          h(
            'button',
            {
              className: 'area-preview-title',
              type: 'button',
              onClick: () => open(current.title),
              title: current.title,
            },
            current.title,
          ),
          txt('area-muted', origin(current)),
          txt('area-muted', current.updated || '—'),
          h(
            'button',
            { className: 'area-open-note', type: 'button', onClick: () => open(current.title) },
            t('检索原文', 'Find note'),
            icon('next', 13),
          ),
        ),
      ),
      box(
        'area-flow-caption',
        t('每点一条 · 由内向外从新到旧', 'One dot per note · newest at center'),
      ),
    )
  }
  return { flow, explore }
}
