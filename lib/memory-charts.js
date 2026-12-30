// The server sends the author's calendar day, not an event log. Walking UTC
// dates from local midnight keeps the weekday columns stable through DST.
const DAY = 86400000
const WEEKS = 16
const key = (time) => new Date(time).toISOString().slice(0, 10)

/** Bucket each verified note once, excluding missing, future and out-of-window dates. */
export function calendarModel(notes, today = new Date()) {
  const last = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())
  const length = (WEEKS - 1) * 7 + ((today.getDay() + 6) % 7) + 1
  const first = last - (length - 1) * DAY
  const counts = new Map()
  for (const { updated } of notes) if (updated) counts.set(updated, (counts.get(updated) ?? 0) + 1)
  const weeks = Array(WEEKS).fill(0)
  let total = 0,
    recent = 0,
    peak = 0
  const days = Array.from({ length }, (_, i) => {
    const day = key(first + i * DAY)
    const n = counts.get(day) ?? 0
    weeks[Math.floor(i / 7)] += n
    total += n
    peak = Math.max(peak, n)
    if (i >= length - 7) recent += n
    return { day, n }
  })
  return { today, days, weeks, total, recent, peak }
}

/** Same React instance, verified note array and drawing primitives in every host. */
export function createMemoryCharts({ React, t, box, txt, heading }) {
  const h = React.createElement
  const quantity = (n) => t(n + ' 条笔记', n + (n === 1 ? ' note' : ' notes'))
  function readings(notes, sample, totals, ref, selected, choose) {
    const metric = (id, label, n) =>
      h(
        'button',
        {
          type: 'button',
          className: 'area-reading',
          'data-metric': id,
          'aria-pressed': (selected ?? 'all') === id,
          disabled: !n,
          onClick: () => choose(id),
        },
        txt('area-metric-label', label),
        h(
          'strong',
          { className: 'area-digits' },
          n,
          h('canvas', { className: 'area-thermal', 'aria-hidden': true }),
        ),
      )
    return h(
      'div',
      { className: 'area-metrics', ref },
      metric('all', sample, notes.length),
      metric('recent', t('近 7 天更新', 'Last 7 days'), totals.recent),
      metric(
        'ancestor',
        t('继承笔记', 'Inherited'),
        notes.filter((n) => n.level === 'ancestor').length,
      ),
    )
  }

  function ring(series, total, active, dimension, filter) {
    let position = 0
    const label =
      dimension === 'type'
        ? t('种类型', series.length === 1 ? 'Type' : 'Types')
        : t('种来源', series.length === 1 ? 'Source' : 'Sources')
    return box(
      'area-wheel',
      h(
        'svg',
        { viewBox: '0 0 120 120', 'aria-hidden': true },
        series.map(({ id, n, label }) => {
          const fraction = (n / total) * 100
          const gap = series.length > 1 ? Math.min(0.85, fraction * 0.25) : 0
          const offset = position + gap / 2
          position += fraction
          return h(
            'circle',
            {
              key: id,
              cx: 60,
              cy: 60,
              r: 51,
              pathLength: 100,
              'data-tone': id,
              'data-dim': Boolean(active && active.id !== id),
              strokeDasharray: fraction - gap + ' ' + (100 - fraction + gap),
              strokeDashoffset: -offset,
              onClick: () => filter(active?.id === id ? null : id),
            },
            h('title', null, label + ' · ' + quantity(n)),
          )
        }),
      ),
      box(
        'area-wheel-center',
        h('strong', null, active ? active.n : series.length),
        txt('', active ? active.label : label),
      ),
    )
  }

  function trend(notes, totals) {
    const weeks = Array(WEEKS).fill(0)
    const first = Date.parse(totals.days[0].day)
    for (const { updated } of notes) {
      if (!updated || updated > totals.days.at(-1).day) continue
      const i = Math.floor((Date.parse(updated) - first) / (DAY * 7))
      if (i >= 0 && i < WEEKS) weeks[i]++
    }
    const max = Math.max(1, ...totals.weeks)
    return h(
      'span',
      {
        className: 'area-trend',
        'aria-hidden': true,
        title: t('近 16 周，每周最后更新的笔记数', 'Notes by week of last update'),
      },
      weeks.map((n, i) => h('i', { key: i, style: { height: (100 * n) / max + '%' } })),
    )
  }
  function calendar(model, totals, selected, select, cursor, hover, tone = 'calendar') {
    const { days, weeks } = model
    const { peak } = totals
    const active = days.find((n) => n.day === selected && n.n)
    const pointed = days.find((n) => n.day === cursor)
    const reading = pointed ?? active
    const focus = reading?.day ?? days.at(-1).day
    const label = ({ day, n }) => day + ' · ' + quantity(n)
    const max = Math.max(1, ...totals.weeks)
    const navigate = (e, i) => {
      const index = {
        ArrowUp: i - 1,
        ArrowDown: i + 1,
        ArrowLeft: i - 7,
        ArrowRight: i + 7,
        Home: 0,
        End: days.length - 1,
      }[e.key]
      if (index === undefined) return
      e.preventDefault()
      const pos = Math.min(days.length - 1, Math.max(0, index))
      e.currentTarget.parentElement.children[pos]?.focus()
    }
    const grid = box(
      'area-days',
      days.map(({ day, n }, i) =>
        h('button', {
          type: 'button',
          key: day,
          'data-day': day,
          'aria-label': label({ day, n }),
          'aria-pressed': active?.day === day,
          'aria-disabled': !n,
          tabIndex: focus === day ? 0 : -1,
          style: { '--density': n ? Math.ceil(4 * Math.sqrt(n / peak)) : 0 },
          onClick: () => n && select(active?.day === day ? null : day),
          onPointerEnter: () => hover(day),
          onPointerLeave: () => hover(null),
          onFocus: () => hover(day),
          onBlur: () => hover(null),
          onKeyDown: (e) => navigate(e, i),
        }),
      ),
    )
    const bars = box(
      'area-weeks',
      weeks.map((n, i) =>
        h(
          'div',
          {
            key: i,
            title:
              days[i * 7].day +
              ' – ' +
              label({ day: days[Math.min(i * 7 + 6, days.length - 1)].day, n }),
            'data-pointed':
              reading &&
              days[i * 7].day <= reading.day &&
              reading.day <= (days[i * 7 + 6] ?? days.at(-1)).day,
          },
          h('span', { style: { height: (100 * n) / max + '%' } }),
        ),
      ),
    )
    const month = ({ day }) => {
      const m = Number(day.slice(5, 7))
      return t(m + '月', 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')[m - 1])
    }
    // Anchor each label to the week containing the first day of the month.
    // A partial final week still needs two columns for the full label.
    const labels = []
    days.forEach((date, i) => {
      if (i && !date.day.endsWith('-01')) return
      const column = Math.min(WEEKS - 1, 1 + Math.floor(i / 7))
      if (column - labels.at(-1)?.column < 2) labels.pop()
      labels.push({ column, date })
    })
    const months = box(
      'area-months',
      labels.map(({ column, date }) =>
        h('span', { key: date.day, style: { gridColumn: column + ' / span 2' } }, month(date)),
      ),
    )
    return h(
      'section',
      { className: 'area-card area-calendar', 'data-tone': tone },
      box(
        'area-card-head',
        heading(t('更新日历', 'Update calendar')),
        txt('area-muted', t('近 16 周', 'Last 16 weeks')),
      ),
      box(
        'area-timeplot',
        bars,
        box(
          'area-weekdays',
          ...t(['一', '三', '五', '日'], ['M', 'W', 'F', 'S']).map((l) => txt('', l)),
        ),
        grid,
        months,
      ),
      box(
        'area-calendar-foot',
        txt(
          'area-readout',
          reading
            ? label(reading)
            : t(model.total + ' 条笔记有更新', quantity(model.total) + ' updated'),
        ),
        h(
          'span',
          { className: 'area-scale', 'aria-hidden': true },
          t('少', 'Less'),
          ...[0, 1, 2, 3, 4].map((v) => h('i', { key: v, style: { '--density': v } })),
          t('多', 'More'),
        ),
      ),
    )
  }
  return { readings, ring, calendar, trend }
}
