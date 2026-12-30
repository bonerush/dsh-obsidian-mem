import { createExploration, flowModel } from './memory-explore.js'
import { mountHeatNumbers } from './memory-heat.js'
import { calendarModel, createMemoryCharts } from './memory-charts.js'

// No access to the vault or network. Filters are over one verified projection.
// The shell supplies React in all three hosts, including the offline MCP app.
const icons = {
  notes: 'M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6 M9 16h4',
  link: 'M9 8 7 8a5 5 0 1 0 0 10h3m4-12h3a5 5 0 1 1 0 10h-2M8 12h8',
  folder: 'M3 6q0-2 2-2h5l2 3h7q2 0 2 2v9q0 2-2 2H5q-2 0-2-2z',
  child: 'M5 4v10q0 3 3 3h12m-5-5 5 5-5 5M5 9h8',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  decision: 'm12 2 10 10-10 10L2 12zM8.5 12l2 2 4.5-4.5',
  convention: 'M6 4h12v17l-6-4-6 4zM10 9h4',
  gotcha: 'm12 3 10 17H2zM12 10v4m0 3v.1',
  glossary: 'M12 6C8 4 6 4 2 5v14c4-1 6-1 10 1 4-2 6-2 10-1V5c-4-1-6-1-10 1v14',
  progress: 'M20 12a8 8 0 1 1-8-8M16 4l4 4m0-4-4 4',
  shield: 'M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8 12l3 3 5-6',
  close: 'm6 6 12 12m0-12L6 18',
  shuffle: 'M3 6h3c5 0 6 12 12 12h3m-4-4 4 4-4 4M3 18h3c2 0 3-2 4-3m4-6c1-2 2-3 4-3h3m-4-4 4 4-4 4',
  next: 'm9 5 7 7-7 7',
  pulse: 'm5 12 4 4L19 6',
}
const pageSize = 8

/** Render an area without guessing the number of hidden or unindexed notes. */
export function createAreaView({ React, locale }) {
  const h = React.createElement
  const useMemo = React.useMemo ?? ((make) => make())
  const t = (cn, en) => (locale === 'zh' ? cn : en)
  const icon = (name, size = 17) =>
    h(
      'svg',
      {
        'aria-hidden': true,
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.75,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
      h('path', { d: icons[name] ?? icons.notes }),
    )
  const box = (className, ...children) => h('div', { className }, ...children)
  const txt = (className, ...children) => h('span', { className }, ...children)
  const button = (className, onClick, ...children) =>
    h('button', { type: 'button', className, onClick }, ...children)
  const heading = (label, count) =>
    h(
      'h2',
      { className: 'area-heading' },
      label,
      count === undefined ? null : txt('area-count', count),
    )
  const muted = (label) => h('p', { className: 'area-muted' }, label)
  const here = t('当前目录', 'This folder')
  const inherited = t('继承内容', 'Inherited')
  const origin = (note) => (note.level === 'here' ? here : inherited)
  const checking = t(
    '索引准备中，暂时无法显示笔记。',
    'Preparing the index. Notes will appear when it is ready.',
  )
  const history = (project) => (project.history ? t('已开启', 'On') : t('已关闭', 'Off'))

  const charts = createMemoryCharts({ React, t, box, txt, heading })
  const labs = createExploration({ React, t, box, txt, heading, icon })

  function health(area, project, source) {
    const checks = [
      [
        'pulse',
        t('本地索引', 'Local index'),
        area.ready ? t('已就绪', 'Ready') : t('准备中', 'Preparing'),
        area.ready
          ? t(
              '分布和列表仅包含本次核验通过的笔记。',
              'The sample includes only notes verified for this view.',
            )
          : checking,
      ],
      [
        'folder',
        t('目录识别', 'Folder identity'),
        source,
        t(
          '当前目录保留自己的进展，只继承适用于这里的内容。',
          'Progress stays with this directory. Only applicable notes are inherited.',
        ),
      ],
      [
        'link',
        t('历史跨项目联想', 'Cross-project history'),
        history(project),
        project.history
          ? t(
              '检索可参考允许共享的历史记录，其他项目的规则不会自动生效。',
              'Eligible history may be referenced. Rules from other projects remain separate.',
            )
          : t('此处不参与历史跨项目联想。', 'History references are off for this area.'),
      ],
    ]
    return h(
      'section',
      { className: 'area-card area-health' },
      heading(t('范围检查', 'Scope checks')),
      checks.map(([mark, title, value, desc]) =>
        h(
          'div',
          { className: 'area-check', key: mark },
          box('area-check-title', icon(mark), h('strong', null, title), txt('area-state', value)),
          muted(desc),
        ),
      ),
      box(
        'area-restricted',
        icon('shield'),
        t('统一模式已暂停整项目维护。', 'Project-wide maintenance is paused in unified mode.'),
      ),
    )
  }

  const ratio = (value, total) => t(value + ' / ' + total, value + ' of ' + total)
  const percent = (n, total) => Math.round((100 * n) / total) + '%'
  const dateKey = (note) => (note.updated ? 'dated' : 'undated')
  function dates(notes, active, filter, titleNote, empty) {
    const total = notes.length
    const dated = notes.filter((n) => n.updated).length
    const item = (id, caption, count) =>
      h(
        'button',
        {
          type: 'button',
          className: 'area-date-filter',
          disabled: !count,
          'aria-pressed': active?.id === id,
          onClick: () => filter(active?.id === id ? null : id),
        },
        txt('area-key', caption),
        h('strong', null, String(count)),
      )
    return h(
      'section',
      { className: 'area-card area-dates' },
      box('area-card-head', heading(t('更新日期', 'Update dates')), txt('area-muted', titleNote)),
      total
        ? box(
            'area-quality',
            box(
              'area-ring',
              h(
                'svg',
                { viewBox: '0 0 100 100', 'aria-hidden': true },
                h('circle', { cx: 50, cy: 50, r: 43 }),
                h('circle', {
                  cx: 50,
                  cy: 50,
                  r: 43,
                  pathLength: 100,
                  strokeDasharray: (100 * dated) / total + ' 100',
                }),
              ),
              h('strong', null, percent(dated, total)),
            ),
            box(
              'area-tally',
              h('strong', null, ratio(dated, total)),
              muted(t('条笔记有有效的更新日期', 'notes have a valid update date')),
            ),
          )
        : box('area-blank', icon('notes', 24), muted(empty)),
      total
        ? box(
            'area-choices',
            item('dated', t('日期有效', 'Valid date'), dated),
            item('undated', t('日期缺失或无效', 'Missing date or invalid'), total - dated),
          )
        : null,
      total
        ? muted(
            t(
              '仅检查笔记中的日期字段。点击分类可以筛选下方笔记。',
              'Checks note metadata only. Choose a category to filter the notes below.',
            ),
          )
        : null,
    )
  }

  return function AreaView({
    area,
    project,
    source,
    typeLabel,
    onLookup,
    showChildren,
    action,
    workspace,
  }) {
    const [dimension, setDimension] = React.useState(showChildren ? 'type' : 'date')
    const [selected, select] = React.useState(null)
    const [limit, setLimit] = React.useState(pageSize)
    const [day, setDay] = React.useState(null)
    const [cursor, point] = React.useState(null)
    const [ribbon, showRibbon] = React.useState(null)
    const [pointIndex, focusPoint] = React.useState(0)
    const readings = React.useRef(null)
    const notes = area.notes
    // Hover changes frequently. Keep derived data scoped to this verified
    // snapshot and let the calendar advance at local midnight.
    const today = new Date()
    const totals = useMemo(
      () => (showChildren ? calendarModel(notes, today) : null),
      [notes, showChildren, today.toDateString()],
    )
    const flows = useMemo(
      () => (showChildren ? flowModel(notes, origin, typeLabel) : null),
      [notes, showChildren, typeLabel],
    )
    const grouped = showChildren
      ? dimension === 'level'
        ? flows.sources
        : flows.types
      : ['dated', 'undated']
          .map((id) => ({
            id,
            label:
              id === 'dated'
                ? t('日期有效', 'Valid date')
                : t('日期缺失或无效', 'Missing date or invalid'),
            notes: notes.filter((n) => dateKey(n) === id),
          }))
          .filter((g) => g.notes.length)
    const series = useMemo(() => grouped.map((g) => ({ ...g, n: g.notes.length })), [grouped])
    const bucket = series.find((g) => g.id === selected)
    const recent = useMemo(
      () =>
        totals?.recent && selected === 'recent'
          ? {
              id: 'recent',
              label: t('近 7 天更新', 'Last 7 days'),
              notes: notes.filter(
                (n) => n.updated >= totals.days.at(-7).day && n.updated <= totals.days.at(-1).day,
              ),
            }
          : null,
      [notes, totals, selected],
    )
    const active = bucket ?? flows?.paths.find((p) => p.id === selected) ?? recent
    const hasMetrics = Boolean(showChildren && notes.length)
    React.useEffect(
      () => (hasMetrics ? mountHeatNumbers(readings.current) : undefined),
      [hasMetrics],
    )
    const subset = active?.notes ?? notes
    const model = useMemo(
      () => (active && showChildren ? calendarModel(subset, totals.today) : totals),
      [active, showChildren, subset, totals],
    )
    const chosen = model?.days.find((d) => d.day === day && d.n)?.day
    const rows = useMemo(
      () => (chosen ? subset.filter((n) => n.updated === chosen) : subset),
      [chosen, subset],
    )
    const chooseDay = (value) => {
      focusPoint(0)
      setDay(value)
      setLimit(pageSize)
    }
    const filter = (id) => {
      select(id)
      chooseDay(null)
    }
    const switchTo = (id) => {
      setDimension(id)
      filter(null)
    }
    const pick = (id, key) => {
      if (key) setDimension(key)
      filter(id === 'all' || id === active?.id ? null : id)
    }
    const mode = (id, label) =>
      h(
        'button',
        { type: 'button', 'aria-pressed': dimension === id, onClick: () => switchTo(id) },
        label,
      )
    const segments = notes.length
      ? h(
          'div',
          {
            className: 'area-segments',
            'data-dimension': dimension,
            role: 'group',
            'aria-label': t('分组方式', 'Group by'),
            onKeyDown: (e) => {
              const i = { ArrowLeft: 0, ArrowRight: 1 }[e.key]
              if (i == null) return
              e.preventDefault()
              e.currentTarget.children[i].focus()
              switchTo(i ? 'level' : 'type')
            },
            onTouchStart: (e) => {
              const { clientX, clientY } = e.touches[0]
              Object.assign(e.currentTarget.dataset, {
                start: String(clientX),
                top: String(clientY),
              })
            },
            onTouchEnd: (e) => {
              const dx = e.changedTouches[0].clientX - Number(e.currentTarget.dataset.start)
              const dy = e.changedTouches[0].clientY - Number(e.currentTarget.dataset.top)
              if (Math.abs(dx) > Math.max(24, Math.abs(dy))) switchTo(dx > 0 ? 'level' : 'type')
            },
          },
          mode('type', t('类型', 'Type')),
          mode('level', t('来源', 'Source')),
        )
      : null
    const title = showChildren ? project.name : t('记忆健康', 'Memory health')
    const hero = box(
      'area-hero',
      box(
        'area-identity',
        box('area-title', h('h1', null, title), txt('area-flag', t('统一记忆', 'Unified memory'))),
        box(
          'area-scope',
          txt('', icon('folder', 15), showChildren ? source : project.name),
          txt(
            '',
            icon('link', 15),
            project.history
              ? t('历史联想已开启', 'History on')
              : t('历史联想已关闭', 'History off'),
          ),
        ),
      ),
      action,
    )
    const empty = area.ready
      ? t(
          '暂无可展示的笔记。保存到这个目录的记录会出现在这里。',
          'No notes to show yet. Notes saved in this folder will appear here.',
        )
      : checking
    const titleNote = area.bounded
      ? t('部分可见笔记', 'Visible subset')
      : t('可见笔记', 'Visible notes')
    const plot = useMemo(
      () =>
        showChildren &&
        h(
          'section',
          { className: 'area-card area-distribution' },
          box('area-card-head', heading(t('笔记分布', 'Breakdown')), segments),
          notes.length
            ? box(
                'area-figures',
                charts.ring(series, notes.length, bucket, dimension, filter),
                box(
                  'area-plot',
                  series.map(({ id, label, n, notes: group }) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'area-bar',
                        key: id,
                        'data-tone': id,
                        'aria-pressed': id === active?.id,
                        onClick: () => filter(id === active?.id ? null : id),
                      },
                      txt('area-bar-label', label),
                      charts.trend(group, totals),
                      txt('area-rate', percent(n, notes.length)),
                      txt('area-num', n),
                    ),
                  ),
                ),
              )
            : box('area-blank', icon('notes', 24), muted(empty)),
          notes.length
            ? box(
                'area-filter-caption',
                active
                  ? button(
                      'area-clear',
                      () => filter(null),
                      active.label + ' · ' + ratio(subset.length, notes.length),
                      icon('close', 12),
                    )
                  : txt(
                      'area-muted',
                      t(
                        '点击分类筛选日历和笔记',
                        'Select a group to filter the calendar and notes',
                      ),
                    ),
              )
            : null,
        ),
      [showChildren, notes, series, bucket, dimension, totals, active, subset, empty],
    )
    const item = (note, i) =>
      h(
        'li',
        { key: i, className: 'area-record', 'data-tone': note.type },
        h(
          'button',
          {
            className: 'area-record-open',
            type: 'button',
            onClick: () => onLookup(note.title),
            title: t('在当前范围搜索这条笔记', 'Search this area for the note'),
          },
          txt('area-glyph', icon(note.type)),
          txt('area-record-name', note.title),
          icon('search', 15),
        ),
        txt('area-kind', typeLabel(note.type)),
        txt('area-origin', origin(note)),
        note.updated
          ? h('time', { dateTime: note.updated }, note.updated)
          : txt('area-undated', '—'),
      )
    const list = useMemo(
      () =>
        notes.length
          ? h(
              'section',
              { className: 'area-card area-index' },
              box(
                'area-card-head',
                h(
                  'div',
                  { 'aria-live': 'polite' },
                  heading(t('近期笔记', 'Recent notes'), rows.length),
                ),
                active || chosen
                  ? button(
                      'area-clear',
                      () => filter(null),
                      [active?.label, chosen].filter(Boolean).join(' · '),
                      icon('close', 14),
                    )
                  : txt('area-muted', t('按标题检索原文', 'Search by title')),
              ),
              h('ol', null, rows.slice(0, limit).map(item)),
              rows.length > limit
                ? button(
                    'area-more',
                    () => setLimit(rows.length),
                    t('显示更多', 'Show more'),
                    txt('area-count', rows.length - limit),
                  )
                : rows.length > pageSize
                  ? button('area-more', () => setLimit(pageSize), t('收起列表', 'Show fewer'))
                  : null,
            )
          : null,
      [notes, rows, limit, active, chosen, onLookup, typeLabel],
    )
    // Keep each chart's own focus and keyboard handlers current. No cache
    // crosses a different note list or a changed lookup callback.
    const calendar = useMemo(
      () =>
        hasMetrics &&
        charts.calendar(
          model,
          totals,
          chosen,
          chooseDay,
          cursor,
          point,
          active?.type ?? bucket?.id,
        ),
      [hasMetrics, model, totals, chosen, cursor, active, bucket],
    )
    const ribbons = useMemo(
      () => hasMetrics && labs.flow(flows, recent ? null : active?.id, pick, ribbon, showRibbon),
      [hasMetrics, flows, recent, active, ribbon],
    )
    const explorer = useMemo(
      () => hasMetrics && labs.explore(rows, pointIndex, focusPoint, onLookup, origin, typeLabel),
      [hasMetrics, rows, pointIndex, onLookup, typeLabel],
    )
    return box(
      'area-root',
      hero,
      workspace,
      showChildren && notes.length
        ? charts.readings(notes, titleNote, totals, readings, active?.id ?? chosen, (id) =>
            pick(id, id === 'ancestor' ? 'level' : null),
          )
        : null,
      showChildren
        ? notes.length
          ? box('area-grid', plot, calendar, ribbons, explorer)
          : plot
        : box(
            'area-grid area-health-grid',
            health(area, project, source),
            dates(notes, active, filter, titleNote, empty),
          ),
      area.bounded && !notes.length ? muted(titleNote) : null,
      list,
    )
  }
}
