/* global document, window */
const PANEL_URL = 'obsidian-mem/panel'
const PANEL_HEADER = 'x-obsidian-mem-panel'
const PANEL_HEADER_VALUE = '1'
const REFRESH_MS = 15000
const STARTUP_RETRY_MS = 1000
const STARTUP_RETRY_MAX = 20

function detectLocale() {
  if (typeof window === 'undefined') return 'zh'
  const tags =
    typeof navigator === 'undefined'
      ? []
      : Array.isArray(navigator.languages) && navigator.languages.length > 0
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

let LOCALE = detectLocale()
const text = (zh, en) => (LOCALE === 'en' ? en : zh)
const fz = Object.freeze
const biObj = (zh, en) => fz({ zh: fz(zh), en: fz(en) })
const biRows = (rows) => {
  const [zh, en] = [{}, {}]
  for (const [k, z, e] of rows) [zh[k], en[k]] = [z, e]
  return biObj(zh, en)
}

const TYPE_LABELS = biRows([
  ['decision', '决策', 'Decision'],
  ['convention', '约定', 'Convention'],
  ['gotcha', '踩坑', 'Pitfall'],
  ['doc', '文档', 'Document'],
  ['glossary', '术语表', 'Glossary'],
  ['log', '日志', 'Daily log'],
  ['hub', '目录页', 'Index note'],
  ['hot', '热记忆', 'Hot memory'],
  ['method', '方法', 'Method'],
  ['session-log', '会话日志', 'Session log'],
  ['untyped', '未分类', 'Uncategorized'],
])
const STATUS_LABELS = biRows([
  ['active', '生效', 'Active'],
  ['proposed', '提议中', 'Proposed'],
  ['accepted', '已采纳', 'Accepted'],
  ['provisional', '待确认', 'Provisional'],
  ['contested', '有争议', 'Contested'],
  ['superseded', '已取代', 'Superseded'],
  ['archived', '已归档', 'Archived'],
  ['untyped', '未标注', 'Unmarked'],
])
const INDEX_LABELS = biRows([
  ['ready', '就绪', 'Ready'],
  ['degraded', '降级', 'Degraded'],
  ['starting', '启动中', 'Starting'],
  ['closed', '已关闭', 'Disabled'],
])
const SEVERITY_LABELS = biRows([
  ['info', '提示', 'Info'],
  ['warn', '注意', 'Warning'],
  ['error', '错误', 'Error'],
])
const REVIEW_KIND_LABELS = biRows([
  ['supersede', '取代', 'Replace'],
  ['near-duplicate', '近似重复', 'Near duplicate'],
])
const REVIEW_STATE_LABELS = biRows([
  ['pending', '待审阅', 'Pending'],
  ['applied', '已批准', 'Applied'],
  ['rejected', '已拒绝', 'Rejected'],
  ['retired', '已撤回', 'Retired'],
])
const REVIEW_DECIDER_LABELS = biRows([
  ['human', '人工', 'Human'],
  ['auto', '自动', 'Auto'],
])
const REASON_COPY = biObj(
  {
    'no-pointer':
      '当前项目尚未绑定记忆。运行一次写入，或 mem_admin(action="bind", mode="local")，即可启用。',
    'no-git-root': '当前目录不在 Git 仓库内，记忆默认只读；在仓库根绑定后即可写入。',
    'cwd-missing': '会话记录的工作目录已不存在。换一个目录或重新打开会话。',
    'pointer-corrupt':
      '绑定指针无法读取（pointer-corrupt）。插件不会自动修复指针，请手工检查 .obsidian-mem。',
    'pointer-unsupported-schema':
      '绑定指针的版本不受支持（pointer-unsupported-schema）。请手工检查 .obsidian-mem。',
    'pointer-unreadable': '绑定指针无法读取（pointer-unreadable）。请手工检查 .obsidian-mem。',
    'pointer-not-a-file': '绑定指针不是文件（pointer-not-a-file）。请手工检查 .obsidian-mem。',
    'pointer-oversize': '绑定指针过大（pointer-oversize）。请手工检查 .obsidian-mem。',
  },
  {
    'no-pointer':
      'This project has no memory bound yet. Run a write once, or mem_admin(action="bind", mode="local"), to enable it.',
    'no-git-root':
      'This directory is not inside a Git repository, so memory stays read-only; bind at the repository root to enable writes.',
    'cwd-missing':
      "The session's recorded working directory no longer exists. Switch directories or reopen the session.",
    'pointer-corrupt':
      'The binding pointer could not be read (pointer-corrupt). The plugin will not repair pointers automatically; check .obsidian-mem by hand.',
    'pointer-unsupported-schema':
      "The binding pointer's schema version is unsupported (pointer-unsupported-schema). Check .obsidian-mem by hand.",
    'pointer-unreadable':
      'The binding pointer could not be read (pointer-unreadable). Check .obsidian-mem by hand.',
    'pointer-not-a-file':
      'The binding pointer is not a file (pointer-not-a-file). Check .obsidian-mem by hand.',
    'pointer-oversize':
      'The binding pointer is too large (pointer-oversize). Check .obsidian-mem by hand.',
  },
)
const ZONE_LABELS = fz({
  en: fz({ 强约束: 'Strong constraints', 进行中: 'In progress', 已完成: 'Completed' }),
})
const zoneLabel = (name) => (LOCALE === 'en' ? (ZONE_LABELS.en[name] ?? name) : name)
const COPY_STRINGS = biRows([
  ['loading', '正在读取记忆…', 'Loading memories…'],
  ['refreshing', '正在刷新…', 'Refreshing…'],
  [
    'route',
    '记忆接口未就绪（路由未注册）；重启 dsh 后重试',
    'The memory API is not ready (route not registered); restart dsh and try again',
  ],
  ['routeStarting', '记忆接口正在启动，正在重试…', 'The memory API is starting, retrying…'],
  ['sessionPending', '会话正在恢复，正在重试…', 'The session is being restored, retrying…'],
  ['retry', '重试', 'Retry'],
  ['refresh', '刷新', 'Refresh'],
  [
    'emptyOverview',
    '这个项目还没有记忆。第一次 mem_write 会自动建立绑定并写入第一条。',
    'This project has no memories yet. The first mem_write creates the binding and writes the first entry.',
  ],
  [
    'searchIdle',
    '输入关键词开始检索，结果来自本地记忆索引。',
    'Type a keyword to start searching the local memory index.',
  ],
  ['searchIndex', '本地记忆索引', 'Local memory index'],
  ['searchEmpty', '没有匹配的记忆。', 'No matching memories.'],
  ['searchLimit', '已达上限 50', 'Limit reached (50)'],
  ['searchLoading', '正在检索…', 'Searching…'],
  [
    'searchUnbound',
    '当前项目未绑定；正在搜索全部项目。',
    'This project is not bound; searching all projects.',
  ],
  ['recent', '最近变化', 'Recent changes'],
  ['composition', '构成', 'Composition'],
  ['activity', '活动热度', 'Activity'],
  ['flow', '新建与更新', 'Created & updated'],
  ['frequency', '标签频率', 'Tag frequency'],
  ['health', '健康', 'Health'],
  ['index', '索引', 'Index'],
  ['queue', '待处理作业', 'Pending jobs'],
  ['hot', '热层', 'Hot zone'],
  ['diagnostics', '诊断记录', 'Diagnostics'],
  ['digest', '今日摘要', 'Digest'],
  ['queueEmpty', '队列为空。', 'The queue is empty.'],
  ['unboundTitle', '当前项目未绑定记忆', 'This project has no memory bound yet'],
  ['unboundSearch', '去检索（搜索全部记忆）', 'Search all memories'],
  ['overviewTitle', '概览', 'Overview'],
  ['searchTitle', '检索', 'Search'],
  ['healthTitle', '健康', 'Health'],
  ['coldRead', '只读', 'Read-only'],
])
const COPY = biObj(
  {
    ...COPY_STRINGS.zh,
    stale: (time) => '数据可能已过期，上次更新 ' + time,
    error: (msg) => '读取记忆失败：' + msg,
  },
  {
    ...COPY_STRINGS.en,
    stale: (time) => 'Data may be stale; last updated ' + time,
    error: (msg) => 'Could not read memories: ' + msg,
  },
)

const MUTATION_COPY = (() => {
  const [zh, en] = [{}, {}]
  for (const [k, zl, zt, el, et] of [
    ['retry-job', '重新排队', '重新排队失败任务', 'Retry job', 'Retry failed job'],
    ['compact-hot', '整理热层', '整理热层', 'Compact hot zone', 'Compact hot zone'],
    ['refresh-digest', '发布项目摘要', '发布项目摘要', 'Publish digest', 'Publish project digest'],
    ['apply-proposal', '批准', '批准这条记忆建议', 'Approve', 'Approve this memory proposal'],
    ['reject-proposal', '拒绝', '拒绝这条记忆建议', 'Reject', 'Reject this memory proposal'],
  ]) {
    zh[k] = { label: zl, title: zt }
    en[k] = { label: el, title: et }
  }
  return biObj(zh, en)
})()
const MUTATION_BUSY = biRows([
  ['retry-job', '重试中…', 'Retrying…'],
  ['compact-hot', '整理中…', 'Compacting…'],
  ['refresh-digest', '发布中…', 'Publishing…'],
  ['apply-proposal', '批准中…', 'Approving…'],
  ['reject-proposal', '拒绝中…', 'Rejecting…'],
])
const MUTATION_FAILURES = biObj(
  {
    'preview-stale': '预览已过期，已刷新；请重新操作。',
    'preview-expired': '预览已过期；请重新操作。',
    'preview-unknown': '预览已失效；请重新操作。',
    'preview-mismatch': '预览不属于当前会话或项目，已丢弃；请重新操作。',
    'preview-in-progress': '上一次确认仍在执行，请稍后再试。',
    'job-missing': '作业已不存在，已刷新队列。',
    'job-foreign': '该作业不属于当前项目，已刷新队列。',
    'job-not-retryable': '作业状态已变化，已刷新队列。',
    'hot-missing': '热层文件尚未创建，已刷新。',
    'digest-unavailable': '摘要接口不可用，已刷新。',
    'proposal-missing': '这条建议已不存在，已刷新审阅队列。',
    'proposal-not-current': '这条建议已被处理，已刷新审阅队列。',
    'review-only': '只读发现不能批准，只能忽略。',
    'source-changed': '来源笔记已变化，这条建议无法直接应用；请重新运行一次蒸馏。',
    'review-recovery-required': '审阅记录需要恢复后才能决定（review-recovery-required）。',
    'proposal-unreadable': '这条建议的记录无法读取，已刷新审阅队列。',
    'operation-not-executable': '这条提案的操作类型无法执行，已拒绝预演；没有改动任何笔记。',
  },
  {
    'preview-stale': 'The preview expired and was refreshed; try again.',
    'preview-expired': 'The preview expired; try again.',
    'preview-unknown': 'The preview is no longer valid; try again.',
    'preview-mismatch':
      'The preview does not belong to this session or project and was discarded; try again.',
    'preview-in-progress': 'The previous confirmation is still running; try again later.',
    'job-missing': 'The job no longer exists; the queue was refreshed.',
    'job-foreign': 'The job does not belong to this project; the queue was refreshed.',
    'job-not-retryable': 'The job state changed; the queue was refreshed.',
    'hot-missing': 'The hot zone file has not been created; refreshed.',
    'digest-unavailable': 'The digest API is unavailable; refreshed.',
    'proposal-missing': 'The proposal no longer exists; the review queue was refreshed.',
    'proposal-not-current': 'The proposal was already decided; the review queue was refreshed.',
    'review-only': 'A read-only finding cannot be approved, only ignored.',
    'source-changed':
      'A source note changed, so this proposal cannot be applied as previewed; run distillation again.',
    'review-recovery-required':
      'The review record needs recovery before it can be decided (review-recovery-required).',
    'proposal-unreadable': 'The proposal record cannot be read; the review queue was refreshed.',
    'operation-not-executable':
      "This proposal's operation cannot be executed; the preview was refused and no note was changed.",
  },
)

const PUBLIC_CODES = fz(['route', 'unavailable', 'bad-request', 'response-too-large'])
const CONFIRM_FALLBACK = fz({ zh: '确认执行', en: 'Confirm' })
const CONFIRM_BUSY = fz({ zh: '正在执行…', en: 'Running…' })
const CANCEL = fz({ zh: '取消', en: 'Cancel' })
const PREVIEW_TTL_HINT = fz({ zh: '预览 60 秒内有效', en: 'Preview valid for 60 seconds' })
const pad = (v) => String(v).padStart(2, '0')
const formatCount = (v) =>
  String(Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0).replace(
    /\B(?=(\d{3})+(?!\d))/gu,
    ',',
  )

function formatTime(value) {
  if (value === null || value === undefined || value === '') return text('未知', 'Unknown')
  const stamp = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(stamp)) return text('未知', 'Unknown')
  const delta = Date.now() - stamp
  if (delta < 60_000) return text('刚刚', 'Just now')
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}${text(' 分钟前', ' min ago')}`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}${text(' 小时前', ' hr ago')}`
  if (delta < 7 * 86_400_000) {
    const days = Math.floor(delta / 86_400_000)
    return `${days}${text(' 天前', days === 1 ? ' day ago' : ' days ago')}`
  }
  const d = new Date(stamp)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function formatClock(value) {
  const stamp = Number(value)
  if (!Number.isFinite(stamp) || stamp <= 0) return '—'
  const d = new Date(stamp)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const vocab = (map, k, zh, en) => map[LOCALE][k] ?? (k || text(zh, en))
const typeLabel = (t) => vocab(TYPE_LABELS, t, '未分类', 'Uncategorized')
const statusLabel = (s) => vocab(STATUS_LABELS, s, '未标注', 'Unmarked')
const explainSignal = (signal) => {
  const labels = {
    'title-exact': text('标题完全匹配', 'Exact title'),
    'title-contains': text('标题包含查询词', 'Title contains query'),
    'title-evidence': text('标题相关', 'Title match'),
    'phrase-contains': text('正文包含短语', 'Phrase in text'),
    'substring-match': text('部分匹配', 'Partial match'),
    'source-verified': text('已核验原文', 'Verified source'),
    history: text('历史记录', 'History'),
    'frontmatter-broken': text('笔记属性损坏', 'Invalid properties'),
    'cache-repaired': text('已更新索引', 'Index refreshed'),
    'matched-by:tokens': text('关键词检索', 'Keyword search'),
    'matched-by:substring': text('子串检索', 'Substring search'),
  }
  if (Object.hasOwn(labels, signal)) return labels[signal]
  if (/^token-hits:\d+$/u.test(signal))
    return text('命中词数 ', 'Matching terms ') + signal.slice(11)
  const weights = {
    bm25: 'BM25',
    relevance: text('相关度', 'Relevance'),
    'type-weight': text('类型权重', 'Type weight'),
    freshness: text('时效权重', 'Freshness'),
    'semantic-score': text('语义得分', 'Semantic score'),
    'rerank-score': text('重排得分', 'Reranking score'),
    'ppr-score': text('关联得分', 'Link score'),
    'hybrid-rank': text('混合排序', 'Hybrid rank'),
    score: text('得分', 'Score'),
  }
  const [key, value] = signal.split(':')
  if (Object.hasOwn(weights, key) && value && Number.isFinite(Number(value)))
    return weights[key] + ' ' + Number(Number(value).toPrecision(4))
  return signal
}
const sourceLabel = (s) =>
  ({
    title: text('标题', 'Title'),
    body: text('正文', 'Body'),
    path: text('路径', 'Path'),
    agent: text('助手', 'Assistant'),
    user: text('用户', 'User'),
  })[s] ??
  (s || text('索引', 'Index'))
const indexLabel = (s) => vocab(INDEX_LABELS, s, '未知', 'Unknown')
const reviewKindLabel = (k) => vocab(REVIEW_KIND_LABELS, k, '未知', 'Unknown')
const reviewStateLabel = (s) => vocab(REVIEW_STATE_LABELS, s, '未知', 'Unknown')
const reviewDeciderLabel = (b) => vocab(REVIEW_DECIDER_LABELS, b, '未知', 'Unknown')
const reasonCopy = (r) =>
  REASON_COPY[LOCALE][r] ??
  (r
    ? text(
        `当前项目未绑定记忆（${r}）。在仓库根运行一次写入即可启用。`,
        `This project has no memory bound (${r}). Run a write once at the repository root to enable it.`,
      )
    : text(
        '当前项目尚未绑定记忆。运行一次写入即可启用。',
        'This project has no memory bound yet. Run a write once to enable it.',
      ))

const UNIT_EN = fz({
  条: ['entry', 'entries'],
  个: ['item', 'items'],
  次: ['time', 'times'],
  指针: ['pointer', 'pointers'],
  个失败: ['failure', 'failures'],
})
const MONTHS_EN = fz('Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' '))

function withUnit(value, unit, one, many) {
  const n = Number(value)
  const whole = Number.isFinite(n) ? Math.trunc(n) : 0
  if (LOCALE === 'zh') return `${Number.isFinite(n) ? formatCount(n) : '0'} ${unit}`
  const [s, p] = one === undefined ? (UNIT_EN[unit] ?? [unit, unit]) : [one, many ?? one]
  return `${formatCount(whole)} ${whole === 1 ? s : p}`
}

const TYPE_KEYS = ['decision', 'convention', 'gotcha', 'doc', 'glossary']
const STATUS_KEYS = ['active', 'provisional', 'contested']
const SCOPE_LABELS = biObj(
  { project: '当前项目', all: '全部' },
  { project: 'Current project', all: 'All' },
)
const FILTER_GROUPS = fz({
  zh: [
    ['类型', 'type', [null, ...TYPE_KEYS]],
    ['状态', 'status', [null, ...STATUS_KEYS]],
    ['范围', 'scope', ['project', 'all']],
  ],
  en: [
    ['Type', 'type', [null, ...TYPE_KEYS]],
    ['Status', 'status', [null, ...STATUS_KEYS]],
    ['Scope', 'scope', ['project', 'all']],
  ],
})

const mutationsOf = (value) => {
  const capabilities = value?.capabilities
  const mutations = Array.isArray(capabilities?.mutations) ? capabilities.mutations : []
  return mutations.filter((name) => typeof name === 'string')
}
const previewFactsOf = (p) => (Array.isArray(p?.facts) ? p.facts : [])
const previewEffectsOf = (p) => (Array.isArray(p?.effects) ? p.effects : [])
const previewMarkdownOf = (p) =>
  typeof p?.markdown === 'string' && p.markdown.trim() !== '' ? p.markdown : null

function outcomeOf(mutation, value, data) {
  const r = value?.result ?? {}
  const replay =
    value?.replayed === true
      ? text('（此前已执行，本次未重复写入）', ' (already applied; nothing was written again)')
      : ''
  const fc = formatCount
  if (mutation === 'retry-job')
    return text('已重新排队：状态 ', 'Requeued: state ') + String(r.state ?? 'pending') + replay
  if (mutation === 'compact-hot') {
    const [used, cap, trig] = [
      Number(r.used ?? data?.hot?.used ?? 0),
      Number(r.capacity ?? data?.hot?.capacity ?? 0),
      Number(r.trigger ?? data?.hot?.trigger ?? 0),
    ]
    const [moved, folded, reclaimed] = [
      Number(r.moved ?? 0),
      Number(r.folded ?? 0),
      Number(r.reclaimed ?? 0),
    ]
    const msg =
      moved === 0 && folded === 0 && reclaimed === 0
        ? text(
            `未搬出内容：热层 ${fc(used)}/${fc(cap)} 字符，未到触发线 ${fc(trig)}（超过触发线后才会归档条目）`,
            `Nothing moved: hot zone ${fc(used)}/${fc(cap)} chars, below the trigger ${fc(trig)} (entries are archived only after the trigger is crossed)`,
          )
        : text(
            `已整理：搬出 ${fc(moved)} 条、折叠 ${fc(folded)} 行、回收 ${fc(reclaimed)} 字符（${fc(used)} / ${fc(cap)}）`,
            `Compacted: ${fc(moved)} moved, ${fc(folded)} folded, ${fc(reclaimed)} chars reclaimed (${fc(used)} / ${fc(cap)})`,
          )
    return msg + replay
  }
  if (mutation === 'apply-proposal') {
    const w =
      typeof r.receipt?.path === 'string'
        ? r.receipt.path
        : typeof r.path === 'string'
          ? r.path
          : ''
    return (
      text(
        w === '' ? '已批准并应用' : `已批准并应用：${w}`,
        w === '' ? 'Approved and applied' : `Approved and applied: ${w}`,
      ) + replay
    )
  }
  if (mutation === 'reject-proposal') {
    let ro = r.reviewOnly
    if (typeof ro !== 'boolean') {
      const id = String(r.record?.proposalId ?? r.proposalId ?? '')
      ro =
        (Array.isArray(data?.review?.items) ? data.review.items : []).find(
          (it) => String(it?.proposalId ?? '') === id,
        )?.reviewOnly === true
    }
    return (
      (ro === true
        ? text(
            '已忽略这条只读发现（没有改动笔记）',
            'Dismissed the read-only finding (no note was changed)',
          )
        : text('已拒绝这条建议（没有改动笔记）', 'Rejected the proposal (no note was changed)')) +
      replay
    )
  }
  const st = String(r.status ?? 'done')
  if (st === 'unchanged')
    return (
      text(
        '摘要无变化：内容与上次一致，未写入文件',
        'Digest unchanged; content matches the last run, so no file was written',
      ) + replay
    )
  const path = String(r.path ?? text('完成', 'done'))
  const size = Number.isFinite(Number(r.charCount))
    ? text(`（${fc(r.charCount)} 字符）`, ` (${fc(r.charCount)} chars)`)
    : ''
  return (
    text(
      (st === 'updated' ? '摘要已更新：' : '摘要已生成：') + path + size,
      (st === 'updated' ? 'Digest updated: ' : 'Digest generated: ') + path + size,
    ) + replay
  )
}

export function createMemoryViews({ React, sankeyWidth = 292, locale } = {}) {
  if (React === undefined || React === null) throw new Error('createMemoryViews requires React')
  LOCALE = locale === 'en' || locale === 'zh' ? locale : detectLocale()
  const h = React.createElement
  const useLayoutEffect =
    typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
  const initialSankeyWidth = Math.max(292, Math.round(Number(sankeyWidth) || 292))
  const cls = (tag, className, ...kids) => h(tag, { className }, ...kids)
  const div = (className, ...kids) => cls('div', className, ...kids)
  const divK = (key, className, ...kids) => h('div', { className, key }, ...kids)
  const ul = (className, ...kids) => cls('ul', className, ...kids)
  const pCls = (className, ...kids) => cls('p', className, ...kids)
  const span = (className, ...kids) => cls('span', className, ...kids)
  const spK = (key, className, ...kids) => h('span', { className, key }, ...kids)
  const codeK = (key, className, ...kids) => h('code', { className, key }, ...kids)
  const li = (key, className, ...kids) => h('li', { className, key }, ...kids)
  const meta = (t) => span('mem-meta', t)
  const stamp = (t, kind) => span('mem-stamp' + (kind ? ' is-' + kind : ''), t)
  const stEl = (tag, className, style, ...kids) => h(tag, { className, style }, ...kids)
  const ariaImg = (className, label, ...kids) =>
    h('div', { className, role: 'img', 'aria-label': label }, ...kids)
  const statusEl = (tag, className, ...kids) =>
    h(tag, { className, role: 'status', 'aria-live': 'polite' }, ...kids)
  const svgTx = (key, className, x, y, textAnchor, ...kids) =>
    h('text', { key, className, x, y, textAnchor }, ...kids)
  const btn = (t, onClick, className = 'mem-btn', disabled = false) =>
    h('button', { type: 'button', className, onClick, disabled }, t)
  const actBtn = (t, onClick, disabled) => btn(t, onClick, 'mem-action', disabled)
  const hidSpan = (className, key, ...kids) =>
    h(
      'span',
      key ? { className, key, 'aria-hidden': true } : { className, 'aria-hidden': true },
      ...kids,
    )
  const grp = (className, label, ...kids) =>
    h('div', { className, role: 'group', 'aria-label': label }, ...kids)
  const viewhead = (title, right) =>
    div('mem-viewhead', cls('h2', 'mem-viewhead-title mem-display', title), right ?? null)
  const section = (title, right, ...body) =>
    h(
      'section',
      { className: 'mem-section', 'aria-label': title },
      div('mem-section-head', cls('h2', 'mem-display', title), right ?? null),
      ...body,
    )
  const facts = (pairs) =>
    cls(
      'dl',
      'mem-facts',
      pairs.flatMap(([k, v], i) => [h('dt', { key: 'k' + i }, k), h('dd', { key: 'v' + i }, v)]),
    )
  const wrapBlocks = (list) =>
    list.map((n, i) => (n ? h('div', { key: 'block' + i, className: 'mem-block' }, n) : null))
  const controlReset = {
    background: 'none',
    border: 0,
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  }
  function highlight(sourceText, query) {
    const source = String(sourceText ?? '')
    const wanted = String(query ?? '')
      .split(/\s+/u)
      .filter((t) => t.length >= 2)
      .sort((a, b) => b.length - a.length)
      .map((v) => v.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    if (wanted.length === 0) return source
    return source
      .split(new RegExp('(' + wanted.join('|') + ')', 'giu'))
      .map((part, i) => (i % 2 === 1 ? h('mark', { key: 'mark' + i }, part) : part))
  }
  async function post(payload, signal) {
    const response = await fetch(PANEL_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [PANEL_HEADER]: PANEL_HEADER_VALUE },
      body: JSON.stringify({ ...payload, locale: LOCALE }),
      signal,
    })
    const readJson = async () => {
      try {
        return await response.json()
      } catch {
        return null
      }
    }
    if (response.status === 404) {
      const env = await readJson()
      const okErr =
        env?.ok === false && typeof env.error?.code === 'string' && env.error.code !== ''
      throw Object.assign(
        new Error(okErr ? (env.error.message ?? '读取记忆失败') : COPY[LOCALE].route),
        { code: okErr ? env.error.code : 'route' },
      )
    }
    const envelope = await readJson()
    if (envelope === null)
      throw Object.assign(new Error('记忆接口返回了无法读取的内容'), { code: 'unavailable' })
    if (!response.ok || envelope.ok !== true)
      throw Object.assign(new Error(envelope.error?.message ?? '读取记忆失败'), {
        code: envelope.error?.code ?? 'unavailable',
      })
    return envelope.value
  }
  const areaInvalid = (code) =>
    typeof code === 'string' &&
    /^(?:context-|policy-|cwd-|vault-|identity-|session-missing$)/u.test(code)
  function usePanelPoll({
    sessionId,
    action,
    visible,
    intervalMs = REFRESH_MS,
    params,
    refreshKey,
  }) {
    const [snapshot, setSnapshot] = React.useState(null)
    const [failure, setFailure] = React.useState(null)
    const [loading, setLoading] = React.useState(true)
    const [announcing, setAnnouncing] = React.useState(false)
    const [updatedAt, setUpdatedAt] = React.useState(0)
    const [attempt, setAttempt] = React.useState(0)
    const [seenAttempt, seenRefreshKey] = [React.useRef(attempt), React.useRef(refreshKey)]
    const key = JSON.stringify(params ?? null)
    const identity = JSON.stringify([sessionId, action, key])
    // A denied workspace request must also retire the parent view. A poll
    // started before the denial cannot restore that snapshot afterwards.
    const epoch = React.useRef(0)
    const retire = (error) => {
      epoch.current++
      setSnapshot(null)
      setFailure({ identity, error })
    }
    const value = snapshot?.identity === identity ? snapshot.value : null
    const error = failure?.identity === identity ? failure.error : null
    const transient = failure?.identity === identity ? (failure.transient ?? null) : null
    React.useEffect(() => {
      if (!visible || !sessionId) return undefined
      let [disposed, running, fatal, timer, retryTimer, retries, controller, everLoaded] = [
        false,
        false,
        false,
        null,
        null,
        0,
        null,
        value !== null,
      ]
      const userStarted = attempt !== seenAttempt.current || refreshKey !== seenRefreshKey.current
      seenAttempt.current = attempt
      seenRefreshKey.current = refreshKey
      let run = null
      const scheduleStartupRetry = () => {
        if (disposed || retryTimer !== null || retries >= STARTUP_RETRY_MAX) return false
        retries += 1
        retryTimer = setTimeout(() => {
          retryTimer = null
          void run(false)
        }, STARTUP_RETRY_MS)
        return true
      }
      run = async (announce) => {
        if (running || fatal || (typeof document !== 'undefined' && document.hidden)) return
        running = true
        const started = epoch.current
        controller = new AbortController()
        if (announce) setAnnouncing(true)
        setLoading(true)
        try {
          const next = await post({ sessionId, action, ...(params ?? {}) }, controller.signal)
          if (disposed || epoch.current !== started) return
          everLoaded = true
          retries = 0
          if (retryTimer !== null) {
            clearTimeout(retryTimer)
            retryTimer = null
          }
          setSnapshot({ identity, value: next })
          setFailure(null)
          setUpdatedAt(Date.now())
        } catch (cause) {
          if (disposed || epoch.current !== started || cause?.name === 'AbortError') return
          const code = typeof cause?.code === 'string' ? cause.code : ''
          if (
            !everLoaded &&
            (code === 'route' || code === 'session-missing') &&
            scheduleStartupRetry()
          ) {
            setFailure({ identity, error: cause, transient: code })
            return
          }
          // Network failures may show a stale reading. A rejected selection
          // must retire its snapshot even if the host reused the session ID.
          if (areaInvalid(code)) return retire(cause)
          if (code === 'route') fatal = true
          setFailure({ identity, error: cause })
        } finally {
          running = false
          if (!disposed) {
            setLoading(false)
            if (announce) setAnnouncing(false)
          }
        }
      }
      const wake = () => {
        if (!(typeof document !== 'undefined' && document.hidden)) void run(false)
      }
      void run(userStarted)
      if (intervalMs > 0) {
        timer = setInterval(wake, intervalMs)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function')
        window.addEventListener('focus', wake)
      return () => {
        disposed = true
        if (timer !== null) clearInterval(timer)
        if (retryTimer !== null) clearTimeout(retryTimer)
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function')
          window.removeEventListener('focus', wake)
        controller?.abort()
      }
    }, [sessionId, action, visible, intervalMs, key, attempt, refreshKey])
    return {
      value,
      error,
      loading: value === null && error === null ? true : loading,
      announcing,
      transient,
      retire,
      updatedAt: value === null ? 0 : updatedAt,
      refresh: () => setAttempt((c) => c + 1),
    }
  }
  const useMetaSync = (onMeta, project, poll) =>
    React.useEffect(() => {
      if (onMeta)
        onMeta({
          project,
          updatedAt: poll.updatedAt,
          loading: poll.loading,
          error: poll.error,
          refresh: poll.refresh,
        })
    }, [onMeta, project, poll.updatedAt, poll.loading, poll.error])
  function StatusLine({ loading, error, stale, updatedAt, announcing, transient, onRetry }) {
    if (error) {
      if (transient !== null && transient !== undefined) {
        const msg = transient === 'route' ? COPY[LOCALE].routeStarting : COPY[LOCALE].sessionPending
        return statusEl('div', 'mem-notice is-stale', h('span', null, msg))
      }
      const msg = stale
        ? COPY[LOCALE].stale(formatClock(updatedAt))
        : COPY[LOCALE].error(error.message ?? text('未知错误', 'Unknown error'))
      const p = {
        className: stale ? 'mem-notice is-stale' : 'mem-notice is-error',
        role: stale ? 'status' : 'alert',
        'aria-live': stale ? 'polite' : undefined,
      }
      return h('div', p, h('span', null, msg), btn(COPY[LOCALE].retry, onRetry))
    }
    if (!announcing || !loading || updatedAt <= 0) return null
    return statusEl('p', 'mem-meta', COPY[LOCALE].refreshing)
  }
  const renderStatus = (poll, stale) =>
    h(StatusLine, {
      loading: poll.loading,
      announcing: poll.announcing,
      transient: poll.transient,
      error: poll.error,
      stale,
      updatedAt: poll.updatedAt,
      onRetry: poll.refresh,
    })
  const refreshButton = (poll) => btn(COPY[LOCALE].refresh, poll.refresh, 'mem-btn', poll.loading)
  const Loading = () =>
    statusEl(
      'div',
      'mem-skeleton',
      h('span', null, COPY[LOCALE].loading),
      h('span', null, ''),
      h('span', null, ''),
    )
  function ProjectCard({ project }) {
    if (project?.state === 'context') return null
    const bound = project?.state === 'bound'
    const id = project?.projectId ? String(project.projectId).slice(0, 8) : null
    const pairs = [[text('名称', 'Name'), project?.name ?? text('未命名项目', 'Untitled project')]]
    if (id) pairs.push(['projectId', id])
    if (project?.vault?.basename) pairs.push(['vault', project.vault.basename])
    return section(
      text('项目', 'Project'),
      stamp(bound ? text('已绑定', 'Bound') : text('未绑定', 'Unbound'), bound ? 'ok' : 'warn'),
      facts(pairs),
    )
  }
  function ContextSummary({ sessionId, data, showChildren = false, AreaView, onLookup, retire }) {
    const [page, setPage] = React.useState(null)
    const [pending, setPending] = React.useState(false)
    const [failed, setFailed] = React.useState(false)
    const project = data.project
    const request = React.useRef(null)
    React.useEffect(() => () => request.current?.abort(), [])
    const load = async (offset = 0) => {
      request.current?.abort()
      const controller = new AbortController()
      request.current = controller
      setPending(true)
      setFailed(false)
      try {
        const value = await post(
          { sessionId, action: 'overview', workspace: true, offset, contextKey: project.key },
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (value?.project?.key !== project.key)
          return retire(
            new Error(text('记忆范围已变化，请刷新。', 'The area changed. Refresh the panel.')),
          )
        if (!value.workspace) throw Error()
        setPage(value.workspace)
      } catch (cause) {
        if (controller.signal.aborted) return
        if (areaInvalid(cause?.code) || cause?.code === 'unbound') return retire(cause)
        setPage(null)
        setFailed(true)
      } finally {
        if (!controller.signal.aborted) setPending(false)
      }
    }
    const source = {
      'legacy-pointer': text('已有指针', 'Existing pointer'),
      'local-map': text('本机映射', 'Local mapping'),
      worktree: text('Git 工作树', 'Git worktree'),
      personal: text('个人目录', 'Personal folder'),
      git: text('新仓库', 'New repository'),
    }[project.source]
    const show = text('查看子目录进展', 'Show child progress')
    const action = showChildren
      ? h(
          'button',
          {
            className: 'mem-action',
            type: 'button',
            disabled: pending,
            'aria-expanded': !!page,
            onClick: () => (page ? setPage(null) : load()),
          },
          page ? text('收起子目录进展', 'Hide child progress') : show,
        )
      : null
    const workspace =
      showChildren && (pending || failed || page)
        ? h(
            'section',
            {
              className: 'studio-workspace',
              'aria-label': text('子目录进展', 'Child progress'),
              'aria-busy': pending,
            },
            h(
              'div',
              { className: 'mem-section-head' },
              h('h2', null, text('子目录进展', 'Child progress')),
              page ? stamp(String(page.total)) : null,
            ),
            pending ? statusEl('div', 'mem-meta', COPY[LOCALE].loading) : null,
            failed
              ? statusEl(
                  'div',
                  'mem-meta',
                  text(
                    '范围已变化或暂时无法读取，请刷新。',
                    'The area changed or is unavailable. Refresh to retry.',
                  ),
                )
              : null,
            page?.lines.map((line, i) => h('p', { key: i }, line)),
            page?.total === 0
              ? meta(
                  text('暂无已记录且可查看的子目录进展。', 'No saved child progress is available.'),
                )
              : null,
            div(
              'mem-actions',
              page?.offset
                ? btn(
                    text('上一页', 'Previous'),
                    () => load(Math.max(0, page.offset - page.limit)),
                    'mem-btn',
                    pending,
                  )
                : null,
              page?.hasMore
                ? btn(text('下一页', 'Next'), () => load(page.nextOffset), 'mem-btn', pending)
                : null,
            ),
          )
        : null
    if (AreaView && data.area)
      return h(AreaView, {
        project,
        area: data.area,
        showChildren,
        source,
        typeLabel,
        onLookup: (title) => onLookup?.(title, project.key),
        action,
        workspace,
      })
    // Older adapters can return just the preformatted, already-scoped summary.
    return wrapBlocks([
      section(
        project.name,
        stamp(text('统一记忆', 'Unified memory'), 'ok'),
        facts([
          [text('识别依据', 'Source'), source],
          [
            text('历史联想', 'History references'),
            project.history ? text('已开启', 'On') : text('已关闭', 'Off'),
          ],
        ]),
        showChildren
          ? h(
              'div',
              { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
              data.summary ||
                text(
                  '当前目录还没有记录，可以直接保存，也可以查看子目录进展。',
                  'No notes here yet. Save a note or check child progress.',
                ),
            )
          : meta(
              text(
                '统一模式只显示可核验的当前范围。整项目维护已暂停。',
                'Unified mode shows this verified area. Project-wide maintenance is paused.',
              ),
            ),
        action,
      ),
      workspace,
    ])
  }
  function UnboundSection({ project, onJump }) {
    const hint = text(
      '绑定指针：仓库根的 .obsidian-mem（插件不会自动修复）',
      'Binding pointer: .obsidian-mem at the repository root (the plugin will not repair it automatically)',
    )
    return section(
      COPY[LOCALE].unboundTitle,
      stamp(text('未绑定', 'Unbound'), 'warn'),
      h('p', null, reasonCopy(project?.reason ?? null)),
      meta(hint),
      onJump ? btn(COPY[LOCALE].unboundSearch, () => onJump('search'), 'mem-btn') : null,
    )
  }
  const activityTotals = (a) => {
    const [days, cr, up] = [
      Array.isArray(a?.days) ? a.days : [],
      Array.isArray(a?.created) ? a.created : [],
      Array.isArray(a?.updated) ? a.updated : [],
    ]
    return days.map((day, i) => ({ day, created: Number(cr[i] ?? 0), updated: Number(up[i] ?? 0) }))
  }
  const [HEAT_REQUEST_DAYS, HEAT_CELL, HEAT_GAP] = [371, 10, 2]
  const HEAT_PITCH = HEAT_CELL + HEAT_GAP
  const heatWeekdayGutter = () => (LOCALE === 'en' ? 32 : 14)
  const [HEAT_MONTH_ROW, HEAT_MONTH_TAIL, HEAT_TOP_INSET] = [14, 24, 14]
  const activityDaysForWidth = (width) =>
    Math.max(12, Math.min(26, Math.floor((Number(width) || 0) / 23))) * 7
  function activityWindowForWidth(activity, width) {
    const days = Array.isArray(activity?.days) ? activity.days : []
    const wanted = Math.min(activityDaysForWidth(width), days.length)
    if (days.length === 0 || wanted >= days.length) return activity
    const cut = (list) => (Array.isArray(list) ? list.slice(days.length - wanted) : [])
    return {
      ...activity,
      from: days[days.length - wanted],
      days: days.slice(-wanted),
      created: cut(activity.created),
      updated: cut(activity.updated),
    }
  }
  const clampTipCenter = (anchor, width, box) =>
    !(box > 0)
      ? Math.round(anchor)
      : Math.round(Math.max(width / 2 + 6, Math.min(anchor, box - width / 2 - 6)))
  const heatLevel = (v, max) =>
    v <= 0 || max <= 0 ? 0 : v / max > 0.75 ? 4 : v / max > 0.5 ? 3 : v / max > 0.25 ? 2 : 1
  function heatCalendar(activity) {
    const buckets = activityTotals(activity)
    if (buckets.length === 0) return null
    const first = new Date(buckets[0].day + 'T00:00:00')
    const lead = Number.isNaN(first.getTime()) ? 0 : first.getDay()
    const cells = Array(lead)
      .fill(null)
      .concat(buckets.map((b) => b.created + b.updated))
    while (cells.length % 7 !== 0) cells.push(null)
    const columns = []
    for (let s = 0; s < cells.length; s += 7) columns.push(cells.slice(s, s + 7))
    const gridWidth = columns.length * HEAT_PITCH - HEAT_GAP
    return {
      buckets,
      lead,
      columns,
      gridWidth,
      canvasWidth: heatWeekdayGutter() + gridWidth + HEAT_MONTH_TAIL,
    }
  }
  function heatmap(activity, tip, hover) {
    const calendar = heatCalendar(activity)
    if (calendar === null) return null
    const { buckets, lead, columns, gridWidth, canvasWidth } = calendar
    const drawn = columns.flat().filter((v) => v !== null)
    const [maximum, total, thisWeek, gutter] = [
      Math.max(...drawn, 0),
      drawn.reduce((s, v) => s + v, 0),
      drawn.slice(-7).filter((v) => v > 0).length,
      heatWeekdayGutter(),
    ]
    const months = []
    let [labelledMonth, labelledColumn] = [null, -Infinity]
    columns.forEach((_c, ci) => {
      const day = buckets[Math.max(0, ci * 7 - lead)]?.day
      const m = day === undefined ? NaN : Number(day.slice(5, 7))
      const skip = labelledMonth !== null && (m === labelledMonth || ci - labelledColumn < 3)
      if (!Number.isInteger(m) || skip) return
      const lbl = text(m + '月', MONTHS_EN[m - 1] ?? String(m))
      months.push(
        h(
          'span',
          { className: 'mem-heat-month', key: 'm' + ci, style: { left: `${ci * HEAT_PITCH}px` } },
          lbl,
        ),
      )
      labelledMonth = m
      labelledColumn = ci
    })
    const weekdayNodes = [
      [2, text('一', 'Mon')],
      [4, text('三', 'Wed')],
      [6, text('五', 'Fri')],
    ].map(([r, t]) =>
      h('span', { className: 'mem-heat-weekday', key: 'w' + r, style: { gridRow: r } }, t),
    )
    const gridCells = columns.flatMap((col, ci) =>
      col.map((val, ri) => {
        const key = `c${ci}r${ri}`
        if (val === null) return hidSpan('mem-heat-cell is-void', key)
        const day = buckets[ci * 7 + ri - lead]?.day ?? null
        const reading = text(
          `${day ?? ''} · ${val} 条`,
          `${day ?? ''} · ${val}${val === 1 ? ' entry' : ' entries'}`,
        )
        const p = {
          className: 'mem-heat-cell is-l' + heatLevel(val, maximum),
          key,
          'aria-label': reading,
          // A tap emits compatibility mouse events after pointerup. Only an
          // actual mouse hover should replace a pending keyboard/touch reading.
          onPointerEnter: (e) => {
            if (e.pointerType === 'mouse') hover.show(day, val, ci, ri)
          },
          onPointerLeave: (e) => {
            if (e.pointerType === 'mouse') hover.hide()
          },
          onPointerUp: (event) => {
            if (event.pointerType === 'mouse') return
            hover.scrollRef.current?.focus?.({ preventScroll: true })
            hover.show(day, val, ci, ri, true)
          },
          'data-read': tip?.manual && tip.day === day ? true : undefined,
        }
        return h('span', p, span('mem-sr', reading))
      }),
    )
    const label = text(
      `近 ${columns.length} 周活动，共 ${total} 条，峰值 ${maximum}`,
      `Activity over the last ${columns.length} weeks, ${total}${total === 1 ? ' entry in total, peak ' : ' entries in total, peak '}${maximum}`,
    )
    const summary = text(
      `近 ${columns.length} 周（${buckets.length} 天）· 本周 ${thisWeek} 天有更新 · 合计 ${total} 条`,
      `Last ${columns.length} weeks (${buckets.length} days) · ${thisWeek} active day${thisWeek === 1 ? '' : 's'} this week · ${total}${total === 1 ? ' entry total' : ' entries total'}`,
    )
    const monthBar = stEl(
      'div',
      'mem-heat-months',
      { width: `${gridWidth + HEAT_MONTH_TAIL}px`, marginLeft: `${gutter}px` },
      months,
    )
    const frame = stEl(
      'div',
      'mem-heat-frame',
      { gridTemplateColumns: `${gutter}px auto` },
      h('div', { className: 'mem-heat-weekdays', 'aria-hidden': true }, weekdayNodes),
      ariaImg('mem-heat-grid', label, gridCells),
    )
    const canvas = stEl('div', 'mem-heat-canvas', { width: `${canvasWidth}px` }, monthBar, frame)
    const swatches = ['is-l0', 'is-l1', 'is-l2', 'is-l3', 'is-l4'].map((l) =>
      spK(l, 'mem-heat-swatch ' + l),
    )
    const legend = h(
      'div',
      { className: 'mem-heat-legend', 'aria-hidden': true },
      span('mem-heat-hint', text('悬停、轻触或按方向键', 'Hover, tap or use arrows')),
      span('mem-heat-legend-label', text('少', 'Less')),
      swatches,
      span('mem-heat-legend-label', text('多', 'More')),
    )
    const tipNode =
      tip === null
        ? null
        : h(
            'div',
            {
              className: 'mem-heat-tip',
              ref: hover.tipRef,
              'aria-hidden': true,
              style: { left: `${tip.left}px`, top: `${tip.top}px` },
            },
            tip.reading,
          )
    const readDay = (event) => {
      if (event.key === 'Escape') return hover.hide()
      const step = {
        ArrowLeft: -7,
        ArrowRight: 7,
        ArrowUp: -1,
        ArrowDown: 1,
        Home: -Infinity,
        End: Infinity,
      }[event.key]
      if (step === undefined) return
      event.preventDefault()
      const cursor = buckets.findIndex((b) => b.day === tip?.day)
      const index = Math.max(
        0,
        Math.min(buckets.length - 1, (cursor < 0 ? buckets.length - 1 : cursor) + step),
      )
      const col = Math.floor((index + lead) / 7)
      const box = event.currentTarget
      const x = col * HEAT_PITCH + gutter
      if (x < box.scrollLeft + gutter || x + HEAT_PITCH > box.scrollLeft + box.clientWidth)
        box.scrollLeft = Math.max(0, x - box.clientWidth / 2)
      hover.show(buckets[index].day, drawn[index], col, (index + lead) % 7, true)
    }
    const scroller = h(
      'div',
      {
        className: 'mem-heat-scroll',
        tabIndex: 0,
        role: 'region',
        'aria-label': COPY[LOCALE].activity,
        ref: hover.scrollRef,
        onBlur: hover.hide,
        onKeyDown: readDay,
        onScroll: (e) => {
          if (!tip?.manual || tip.offset !== e?.currentTarget.scrollLeft) hover.hide()
        },
      },
      canvas,
    )
    return section(
      COPY[LOCALE].activity,
      meta(summary),
      div(
        'mem-heat',
        scroller,
        tipNode,
        legend,
        statusEl('span', 'mem-sr', tip?.manual ? tip.reading : ''),
      ),
    )
  }
  function sundayWeekOfYear(sunday) {
    const y = sunday.getFullYear()
    const wy = sunday.getMonth() === 11 && sunday.getDate() >= 26 ? y + 1 : y
    const first = new Date(wy, 0, 1 - new Date(wy, 0, 1).getDay())
    return (
      Math.floor(
        Math.round(
          (Date.UTC(y, sunday.getMonth(), sunday.getDate()) -
            Date.UTC(first.getFullYear(), first.getMonth(), first.getDate())) /
            86_400_000,
        ) / 7,
      ) + 1
    )
  }
  function flowBars(activity) {
    const buckets = activityTotals(activity)
    if (buckets.length === 0) return null
    const first = new Date(buckets[0].day + 'T00:00:00')
    const lead = Number.isNaN(first.getTime()) ? 0 : first.getDay()
    const weeks = []
    buckets.forEach((b, i) => {
      const col = Math.floor((lead + i) / 7)
      while (weeks.length <= col) weeks.push({ created: 0, updated: 0 })
      weeks[col].created += b.created
      weeks[col].updated += b.updated
    })
    const [createdTotal, updatedTotal] = [
      weeks.reduce((s, w) => s + w.created, 0),
      weeks.reduce((s, w) => s + w.updated, 0),
    ]
    if (createdTotal === 0 && updatedTotal === 0) {
      const emptyMsg = text(
        `近 ${weeks.length} 周没有新建或更新记录。`,
        `No notes were created or updated in the last ${weeks.length} weeks.`,
      )
      return section(COPY[LOCALE].flow, null, cls('p', 'mem-chart-empty', emptyMsg))
    }
    const offset = Math.max(
      0,
      weeks.findIndex((w) => w.created + w.updated > 0),
    )
    const drawn = weeks.slice(offset)
    const scale = Math.max(...drawn.map((w) => Math.max(w.created, w.updated)), 1)
    const [MID, HALF, BAR, GAP, SCALE] = [40, 36, 8, 4, 3]
    const width = drawn.length * (BAR + GAP) - GAP
    const bar = (clsName, y, height, x) =>
      height === 0 ? null : h('rect', { className: clsName, x, y, width: BAR, height })
    const barGroups = drawn.map((w, i) => {
      const x = i * (BAR + GAP)
      const [up, down] = [
        Math.round((w.created / scale) * HALF),
        Math.round((w.updated / scale) * HALF),
      ]
      const sunday = new Date(first)
      sunday.setDate(sunday.getDate() - lead + (offset + i) * 7)
      const wk = pad(sundayWeekOfYear(sunday))
      const tip = text(
        `${wk} 周 · 新建 ${w.created} · 更新 ${w.updated}`,
        `Week ${wk} · Created ${w.created} · Updated ${w.updated}`,
      )
      return h(
        'g',
        { key: 'w' + i },
        h('title', null, tip),
        bar('mem-flow-created', MID - up, up, x),
        bar('mem-flow-updated', MID, down, x),
      )
    })
    const aria = text(
      `近 ${drawn.length} 周新建 ${createdTotal} 条，更新 ${updatedTotal} 条`,
      `Last ${drawn.length} week${drawn.length === 1 ? '' : 's'}: ${createdTotal} created, ${updatedTotal} updated`,
    )
    const netTxt = text(
      `近 ${drawn.length} 周净增 ${createdTotal - updatedTotal}`,
      `Net change over the last ${drawn.length} week${drawn.length === 1 ? '' : 's'}: ${createdTotal - updatedTotal}`,
    )
    const legend = h(
      'div',
      { className: 'mem-flow-legend', 'aria-hidden': true },
      span('mem-flow-swatch is-created'),
      span('mem-flow-legend-label', text('新建', 'Created')),
      span('mem-flow-swatch is-updated'),
      span('mem-flow-legend-label', text('更新', 'Updated')),
    )
    const svgProps = {
      className: 'mem-flow-svg',
      viewBox: `0 0 ${width} ${MID * 2}`,
      preserveAspectRatio: 'none',
      style: { maxWidth: `${width * SCALE}px` },
      role: 'img',
      'aria-label': aria,
    }
    const svg = h(
      'svg',
      svgProps,
      barGroups,
      h('line', { className: 'mem-flow-zero', x1: 0, y1: MID, x2: width, y2: MID }),
    )
    return section(COPY[LOCALE].flow, meta(netTxt), div('mem-flow', svg, legend))
  }
  const TREEMAP_MIN_WIDTH_MODEL = { cjk: 11, latin: 6.6, digit: 7, other: 5.6 }
  function treemapWorst(areas, short) {
    const [sum, largest, smallest] = [
      areas.reduce((a, b) => a + b, 0),
      Math.max(...areas),
      Math.min(...areas),
    ]
    if (sum <= 0 || smallest <= 0 || short <= 0) return Number.POSITIVE_INFINITY
    const [s2, sh2] = [sum * sum, short * short]
    return Math.max((sh2 * largest) / s2, s2 / (sh2 * smallest))
  }
  function squarify(values, width, height) {
    const total = values.reduce((s, v) => s + (v > 0 ? v : 0), 0)
    if (total <= 0 || width <= 0 || height <= 0) return []
    const areas = values.map((v) => (v > 0 ? (v * width * height) / total : 0))
    const boxes = []
    let [x, y, w, h2, index] = [0, 0, width, height, 0]
    while (index < areas.length) {
      const short = Math.max(Math.min(w, h2), 1e-6)
      const row = []
      let best = Number.POSITIVE_INFINITY
      while (index + row.length < areas.length) {
        const next = areas[index + row.length]
        const ratio = treemapWorst(row.concat(next), short)
        if (ratio <= best) {
          best = ratio
          row.push(next)
        } else break
      }
      const thick = row.reduce((s, a) => s + a, 0) / short
      let offset = 0
      for (const area of row) {
        const extent = thick > 0 ? area / thick : 0
        boxes.push(
          w >= h2
            ? { x, y: y + offset, w: thick, h: extent }
            : { x: x + offset, y, w: extent, h: thick },
        )
        offset += extent
      }
      if (w >= h2) {
        x += thick
        w -= thick
      } else {
        y += thick
        h2 -= thick
      }
      index += row.length
    }
    return boxes
  }
  const shortTag = (tag) => {
    const raw = String(tag ?? '')
    return raw.slice(raw.lastIndexOf('/') + 1) || raw
  }
  function nameWidthOf(label) {
    let w = 0
    for (const ch of String(label)) {
      const c = ch.codePointAt(0)
      w +=
        c >= 0x2e80 && c <= 0x9fff
          ? TREEMAP_MIN_WIDTH_MODEL.cjk
          : c >= 0x30 && c <= 0x39
            ? TREEMAP_MIN_WIDTH_MODEL.digit
            : (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
              ? TREEMAP_MIN_WIDTH_MODEL.latin
              : TREEMAP_MIN_WIDTH_MODEL.other
    }
    return w + 12
  }
  const px2 = (v) => `${(Math.round(v * 100) / 100).toFixed(2)}px`
  function tagTreemap(tags, measuredWidth, ref) {
    const rows = Array.isArray(tags?.items) ? tags.items : []
    const [total, distinct] = [Number(tags?.total ?? 0), Number(tags?.distinct ?? rows.length)]
    if (rows.length === 0 || total === 0) return null
    const tiles = rows
      .map((r) => ({ tag: String(r?.tag ?? ''), n: Math.max(0, Number(r?.n ?? 0)) }))
      .filter((t) => t.tag !== '' && t.n > 0)
    if (tiles.length === 0) return null
    const width = Math.max(1, Math.floor(Number(measuredWidth) || 292))
    const height = Math.min(300, Math.max(148, Math.round(width * 0.55)))
    const boxes = squarify(
      tiles.map((t) => t.n),
      width,
      height,
    )
    const remaining = distinct - tiles.length
    const tileEls = tiles.map((tile, i) => {
      const box = boxes[i] ?? { x: 0, y: 0, w: 0, h: 0 }
      const name = shortTag(tile.tag)
      const minor = box.h < 41 || (box.w < nameWidthOf(name) && box.w < 44)
      const p = {
        className: 'mem-treemap-tile is-rank' + Math.min(i, 5) + (minor ? ' is-minor' : ''),
        key: 'tile' + i,
        style: { left: px2(box.x), top: px2(box.y), width: px2(box.w), height: px2(box.h) },
        title: text(
          `${tile.tag} · ${formatCount(tile.n)} 次`,
          `${tile.tag} · ${formatCount(tile.n)}${tile.n === 1 ? ' time' : ' times'}`,
        ),
      }
      const val = span('mem-treemap-value', formatCount(tile.n))
      return h('span', p, minor ? val : [span('mem-treemap-name', name), val])
    })
    const more =
      remaining > 0
        ? text(
            ` · 另有 ${remaining} 个标签`,
            ` · ${remaining}${remaining === 1 ? ' more tag' : ' more tags'}`,
          )
        : ''
    const metaTxt = withUnit(total, '次') + more
    const aria = text(
      `标签频率：${distinct} 个标签，共 ${withUnit(total, '次')}`,
      `Tag frequency: ${distinct}${distinct === 1 ? ' tag, ' : ' tags, '}${withUnit(total, '次')} in total`,
    )
    const board = h(
      'div',
      {
        className: 'mem-treemap',
        ref,
        role: 'img',
        'aria-label': aria,
        style: { height: `${height}px` },
      },
      tileEls,
    )
    return section(
      COPY[LOCALE].frequency,
      meta(metaTxt),
      board,
      pCls('mem-sr', tiles.map((t) => `${t.tag} ${formatCount(t.n)}`).join(' · ')),
    )
  }
  function sparkline(activity) {
    const buckets = activityTotals(activity)
    const weekly = []
    for (let end = buckets.length; end > 0; end -= 7)
      weekly.unshift(buckets.slice(Math.max(0, end - 7), end).reduce((s, b) => s + b.created, 0))
    if (weekly.length > 12)
      weekly.unshift(weekly.splice(0, weekly.length - 11).reduce((s, v) => s + v, 0))
    if (weekly.length < 2) return null
    let running = 0
    const series = weekly.map((w) => {
      running += w
      return running
    })
    const last = series[series.length - 1]
    if (last === 0) return null
    const [W, H] = [60, 16]
    const points = series
      .map(
        (v, i) =>
          `${((i / (series.length - 1)) * W).toFixed(1)},${(H - (v / last) * H).toFixed(1)}`,
      )
      .join(' ')
    return h(
      'svg',
      {
        className: 'mem-kpi-spark',
        viewBox: `0 0 ${W} ${H}`,
        preserveAspectRatio: 'none',
        'aria-hidden': true,
        key: 'spark',
      },
      h('polyline', { points, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 }),
    )
  }
  function kpiBand(counts, queue, onJump, activity) {
    const pending = Number(queue?.queued ?? 0) + Number(queue?.failed ?? 0)
    const u = (v, zh, one, many) => text(zh, Number(v) === 1 ? one : many)
    const items = [
      [
        text('记忆条目', 'Memories'),
        counts?.notes,
        u(counts?.notes, '条', 'entry', 'entries'),
        'search',
        sparkline(activity),
      ],
      [
        text('关系', 'Links'),
        counts?.links,
        u(counts?.links, '条', 'link', 'links'),
        'search',
        null,
      ],
      [
        text('孤立', 'Orphans'),
        counts?.orphans,
        u(counts?.orphans, '条', 'orphan', 'orphans'),
        'search',
        null,
      ],
      [text('待处理', 'Pending'), pending, u(pending, '个', 'job', 'jobs'), 'health', null],
    ]
    const kpiCard = ([name, val, unit, target, extra]) => {
      const p = {
        type: 'button',
        className: 'mem-kpi',
        key: name,
        style: controlReset,
        title:
          target === 'health' ? text('查看健康', 'View health') : text('查看检索', 'View search'),
        onClick: () => onJump?.(target),
      }
      return h(
        'button',
        p,
        span('mem-kpi-label', name),
        div('mem-kpi-line', span('mem-kpi-value', formatCount(val)), span('mem-kpi-unit', unit)),
        extra ?? null,
      )
    }
    return grp('mem-kpiline', text('关键数字', 'Key numbers'), items.map(kpiCard))
  }
  const SANKEY_COLUMNS = fz({
    leftLabelWidth: 34,
    leftValueWidth: 38,
    rightValueWidth: 36,
    rightLabelWidth: 40,
  })
  function sankeyGeometry(width, columns = SANKEY_COLUMNS) {
    const { leftLabelWidth, leftValueWidth, rightValueWidth, rightLabelWidth } = columns
    const leftNodeX = leftLabelWidth + leftValueWidth + 4
    const rightBlock = 12 + rightValueWidth + rightLabelWidth
    const safe = Math.max(292, Math.round(Number(width) || 292), leftNodeX + 128 + rightBlock)
    const rightNodeX = safe - rightBlock
    const rightValueX = rightNodeX + 12
    return {
      width: safe,
      height: 200,
      padY: 6,
      nodeGap: 4,
      nodeWidth: 8,
      leftNodeX,
      rightNodeX,
      leftLabelX: leftLabelWidth,
      leftValueX: leftNodeX - 4,
      rightValueX,
      rightLabelX: rightValueX + rightValueWidth,
      leftLabelWidth,
      rightLabelWidth,
      leftLeaderX: leftNodeX - 2,
      rightLeaderX: rightNodeX + 10,
      labelGap: 16,
      labelInset: 8,
    }
  }
  const sankeyName = (v) => (v === undefined || v === null || v === '' ? 'untyped' : String(v))
  function sankeyModel(counts) {
    const flow = Array.isArray(counts?.flow) ? counts.flow : []
    if (flow.length === 0) return null
    const margin = (rows, key) => {
      const map = new Map()
      for (const row of Array.isArray(rows) ? rows : []) {
        const [name, n] = [sankeyName(row?.[key]), Number(row?.n)]
        if (!Number.isInteger(n) || n <= 0 || map.has(name)) return null
        map.set(name, n)
      }
      return map.size === 0 ? null : map
    }
    const [typeSums, statusSums] = [
      margin(counts?.byType, 'type'),
      margin(counts?.byStatus, 'status'),
    ]
    if (typeSums === null || statusSums === null) return null
    const [typeOrder, statusOrder] = [[...typeSums.keys()], [...statusSums.keys()]]
    const [typeRank, statusRank] = [
      new Map(typeOrder.map((n, i) => [n, i])),
      new Map(statusOrder.map((n, i) => [n, i])),
    ]
    const [perType, perStatus, links] = [
      new Map(typeOrder.map((n) => [n, 0])),
      new Map(statusOrder.map((n) => [n, 0])),
      [],
    ]
    for (const row of flow) {
      const [type, status, n] = [sankeyName(row?.type), sankeyName(row?.status), Number(row?.n)]
      if (!Number.isInteger(n) || n <= 0 || !typeRank.has(type) || !statusRank.has(status))
        return null
      perType.set(type, perType.get(type) + n)
      perStatus.set(status, perStatus.get(status) + n)
      links.push({ type, status, n })
    }
    if (
      typeOrder.some((n) => perType.get(n) !== typeSums.get(n)) ||
      statusOrder.some((n) => perStatus.get(n) !== statusSums.get(n))
    )
      return null
    const sumVals = (m) => [...m.values()].reduce((s, n) => s + n, 0)
    const total = sumVals(typeSums)
    if (
      sumVals(statusSums) !== total ||
      (Number.isInteger(counts?.notes) && counts.notes !== total)
    )
      return null
    return { typeSums, statusSums, typeOrder, statusOrder, typeRank, statusRank, links, total }
  }
  function sankeyLayout(model, geometry) {
    const { width, height, padY, nodeGap, nodeWidth, leftNodeX, rightNodeX } = geometry
    const rows = Math.max(model.typeOrder.length, model.statusOrder.length)
    const unit = (height - padY * 2 - (rows - 1) * nodeGap) / model.total
    const thickness = (c) => c * unit
    const column = (order, sums) => {
      let y =
        padY + (height - padY * 2 - (thickness(model.total) + (order.length - 1) * nodeGap)) / 2
      return order.map((name) => {
        const n = { name, n: sums.get(name), y, height: thickness(sums.get(name)), offset: 0 }
        y += n.height + nodeGap
        return n
      })
    }
    const [types, statuses] = [
      column(model.typeOrder, model.typeSums),
      column(model.statusOrder, model.statusSums),
    ]
    const byType = new Map(types.map((n) => [n.name, []]))
    for (const link of model.links) byType.get(link.type).push(link)
    for (const list of byType.values())
      list.sort((a, b) => model.statusRank.get(a.status) - model.statusRank.get(b.status))
    const [x1, x2] = [leftNodeX + nodeWidth, rightNodeX]
    const mx = (x1 + x2) / 2
    const bands = []
    for (const type of types) {
      for (const link of byType.get(type.name)) {
        const target = statuses[model.statusRank.get(link.status)]
        const [sy, ty, bh] = [type.y + type.offset, target.y + target.offset, thickness(link.n)]
        bands.push({
          link,
          rank: model.typeRank.get(link.type),
          d: `M${x1},${sy} C${mx},${sy} ${mx},${ty} ${x2},${ty} L${x2},${ty + bh} C${mx},${ty + bh} ${mx},${sy + bh} ${x1},${sy + bh} Z`,
        })
        type.offset += bh
        target.offset += bh
      }
    }
    return { width, height, unit, types, statuses, bands }
  }
  const charAdvance = (ch) => ((ch.codePointAt(0) ?? 0) > 0xff ? 11 : 6.2)
  const estimateTextWidth = (v) => Math.ceil([...String(v)].reduce((s, c) => s + charAdvance(c), 0))
  function clipLabel(raw, maxWidth) {
    const source = String(raw ?? '')
    if ([...source].reduce((s, c) => s + charAdvance(c), 0) <= maxWidth) return source
    let [kept, used] = ['', 0]
    for (const ch of source) {
      if (used + charAdvance(ch) > maxWidth - 11) break
      kept += ch
      used += charAdvance(ch)
    }
    return kept + '…'
  }
  function englishSankeyColumns(layout) {
    const big = (vals, fb) =>
      Math.max(
        fb,
        Math.min(160, vals.reduce((top, v) => Math.max(top, estimateTextWidth(v)), 0) + 2),
      )
    return {
      leftLabelWidth: big(
        layout.types.map((i) => typeLabel(i.name)),
        SANKEY_COLUMNS.leftLabelWidth,
      ),
      rightLabelWidth: big(
        layout.statuses.map((i) => statusLabel(i.name)),
        SANKEY_COLUMNS.rightLabelWidth,
      ),
      leftValueWidth: big(
        layout.types.map((i) => formatCount(i.n)),
        SANKEY_COLUMNS.leftValueWidth,
      ),
      rightValueWidth: big(
        layout.statuses.map((i) => formatCount(i.n)),
        SANKEY_COLUMNS.rightValueWidth,
      ),
    }
  }
  function sankeyLabelRows(centres, height, g) {
    const [low, high] = [g.labelInset, height - g.labelInset]
    const step =
      centres.length > 1 ? Math.min(g.labelGap, (high - low) / (centres.length - 1)) : g.labelGap
    const rows = centres.map((c) => Math.max(c, low))
    const last = rows.length - 1
    for (let i = 1; i <= last; i += 1) rows[i] = Math.max(rows[i], rows[i - 1] + step)
    if (last >= 0) rows[last] = Math.min(rows[last], high)
    for (let i = last - 1; i >= 0; i -= 1) rows[i] = Math.min(rows[i], rows[i + 1] - step)
    return rows
  }
  function compositionSankey(model, width, ref) {
    const base = sankeyGeometry(width)
    const g =
      LOCALE === 'en'
        ? sankeyGeometry(width, englishSankeyColumns(sankeyLayout(model, base)))
        : base
    const layout = sankeyLayout(model, g)
    const ink = (t) => h('title', null, t)
    const leftRows = sankeyLabelRows(
      layout.types.map((i) => i.y + i.height / 2),
      layout.height,
      g,
    )
    const rightRows = sankeyLabelRows(
      layout.statuses.map((i) => i.y + i.height / 2),
      layout.height,
      g,
    )
    const side = (items, rows, opt) =>
      items.flatMap((it, i) => {
        const name = opt.labelOf(it.name)
        const clsName = opt.isType
          ? 'mem-sankey-node is-type is-seg' + Math.min(i, 7)
          : 'mem-sankey-node is-status'
        const y = rows[i] + 4
        const title = text(
          `${name} · ${withUnit(it.n, '条')}`,
          `${name} · ${withUnit(it.n, '条', 'note', 'notes')}`,
        )
        const rectP = {
          key: opt.k + i,
          className: clsName,
          x: opt.nodeX,
          y: it.y,
          width: g.nodeWidth,
          height: it.height,
          rx: 1,
        }
        return [
          h('rect', rectP, ink(title)),
          svgTx(
            `label-${opt.k}${i}`,
            'mem-sankey-label',
            opt.labelX,
            y,
            opt.anchor,
            ink(name),
            clipLabel(name, opt.labelW),
          ),
          svgTx(
            `value-${opt.k}${i}`,
            'mem-sankey-value',
            opt.valX,
            y,
            opt.anchor,
            formatCount(it.n),
          ),
        ]
      })
    const ldr = (items, rows, k, x) =>
      items.map((it, i) => {
        const [r, c] = [rows[i], it.y + it.height / 2]
        return Math.abs(r - c) < 0.5
          ? null
          : h('path', {
              key: `leader-${k}${i}`,
              className: 'mem-sankey-leader',
              d: `M${x},${r}L${x},${c}`,
            })
      })
    const leaders = [
      ...ldr(layout.types, leftRows, 'type', g.leftLeaderX),
      ...ldr(layout.statuses, rightRows, 'status', g.rightLeaderX),
    ].filter(Boolean)
    const bandEls = layout.bands.map((b, i) =>
      h(
        'path',
        { key: 'link' + i, className: 'mem-sankey-link is-seg' + Math.min(b.rank, 7), d: b.d },
        ink(
          `${typeLabel(b.link.type)} → ${statusLabel(b.link.status)} · ${withUnit(b.link.n, '条', 'note', 'notes')}`,
        ),
      ),
    )
    const aria = text(
      `构成桑基图：共 ${withUnit(model.total, '条')}`,
      `Composition Sankey: ${withUnit(model.total, '条', 'note', 'notes')} in total`,
    )
    const svg = h(
      'svg',
      {
        className: 'mem-sankey-svg',
        viewBox: `0 0 ${layout.width} ${layout.height}`,
        role: 'img',
        'aria-label': aria,
      },
      bandEls,
      ...leaders,
      side(layout.types, leftRows, {
        k: 'type',
        isType: true,
        labelOf: typeLabel,
        nodeX: g.leftNodeX,
        labelX: g.leftLabelX,
        valX: g.leftValueX,
        anchor: 'end',
        labelW: g.leftLabelWidth,
      }),
      side(layout.statuses, rightRows, {
        k: 'status',
        isType: false,
        labelOf: statusLabel,
        nodeX: g.rightNodeX,
        labelX: g.rightLabelX,
        valX: g.rightValueX,
        anchor: 'start',
        labelW: g.rightLabelWidth,
      }),
    )
    const noteCount = text(
      withUnit(model.total, '条'),
      withUnit(model.total, '条', 'note', 'notes'),
    )
    return section(
      COPY[LOCALE].composition,
      meta(noteCount),
      div(
        'mem-sankey',
        h(
          'div',
          {
            className: 'mem-sankey-scroll',
            tabIndex: 0,
            role: 'region',
            'aria-label': COPY[LOCALE].composition,
            ref,
          },
          stEl('div', 'mem-sankey-canvas', { width: `${layout.width}px` }, svg),
        ),
      ),
    )
  }
  function composition(counts, width, ref) {
    const sankey = sankeyModel(counts)
    if (sankey !== null) return compositionSankey(sankey, width, ref)
    const rows = Array.isArray(counts?.byType) ? counts.byType : []
    const total = rows.reduce((s, e) => s + Number(e?.n ?? 0), 0)
    if (rows.length === 0) return null
    const parts = rows.map((e) => {
      const n = Number(e?.n ?? 0)
      return {
        label: typeLabel(e?.type),
        n,
        pct: total === 0 ? 0 : Math.round((n / total) * 1000) / 10,
      }
    })
    const tail = parts.slice(2)
    const segs =
      parts.length <= 3
        ? parts.map((p, i) => ({ ...p, seg: i }))
        : [
            ...parts.slice(0, 2).map((p, i) => ({ ...p, seg: i })),
            {
              label: text('其他', 'Other'),
              n: tail.reduce((s, p) => s + p.n, 0),
              pct: Math.round(tail.reduce((s, p) => s + p.pct, 0) * 10) / 10,
              seg: 2,
            },
          ]
    const statuses = Array.isArray(counts?.byStatus) ? counts.byStatus : []
    const barAria = text(
      `构成：共 ${withUnit(total, '条')}`,
      `Composition: ${withUnit(total, '条', 'note', 'notes')} in total`,
    )
    const bar = ariaImg(
      'mem-bar-track',
      barAria,
      segs.map((p, i) =>
        h('span', {
          key: 'bar' + i,
          className: 'mem-bar-fill is-seg' + p.seg,
          style: { width: `${p.pct}%` },
        }),
      ),
    )
    const legendRows = parts.map((p, i) =>
      divK(
        'row' + i,
        'mem-comp-row',
        hidSpan('mem-comp-dot is-seg' + (i < 2 ? i : segs.length - 1)),
        span('mem-comp-name', p.label),
        span('mem-comp-value', formatCount(p.n)),
        span('mem-comp-pct', `${p.pct}%`),
      ),
    )
    const stTxt = statuses.map((e) => `${statusLabel(e?.status)} ${formatCount(e?.n)}`).join(' · ')
    const statusLine =
      statuses.length === 0
        ? null
        : div(
            'mem-comp-status',
            span('mem-comp-status-label', text('状态', 'Status')),
            span('mem-comp-status-value', stTxt),
          )
    return section(
      COPY[LOCALE].composition,
      meta(text(withUnit(total, '条'), withUnit(total, '条', 'note', 'notes'))),
      div('mem-comp', bar, div('mem-comp-legend', legendRows, statusLine)),
    )
  }
  function healthStrip(data, onJump) {
    const items = []
    if (data?.health)
      items.push([
        text('索引', 'Index'),
        `${indexLabel(data.health.state)} · ${withUnit(data.health.notes, '条', 'note', 'notes')}`,
        data.health.state === 'ready' ? null : 'warn',
      ])
    if (data?.health?.lastScan)
      items.push([text('扫描', 'Scanned'), formatTime(data.health.lastScan), null])
    if (data?.queue?.failed)
      items.push([
        text('失败', 'Failed'),
        withUnit(data.queue.failed, '个', 'failure', 'failures'),
        'err',
      ])
    if (data?.hot?.capacity)
      items.push([
        text('热层', 'Hot zone'),
        `${formatCount(data.hot.used)}/${formatCount(data.hot.capacity)}`,
        null,
      ])
    if (items.length === 0) return null
    return section(
      COPY[LOCALE].health,
      onJump ? actBtn(text('全部 →', 'All →'), () => onJump('health')) : null,
      h(
        'div',
        { className: 'mem-summary', 'aria-label': COPY[LOCALE].health },
        items.map(([n, v, k]) =>
          divK(
            n,
            'mem-summary-item',
            span('mem-label', n),
            span('mem-summary-value' + (k ? ' is-' + k : ''), v),
          ),
        ),
      ),
    )
  }
  const calendarDayOf = (v) => /^(\d{4}-\d{2}-\d{2})/u.exec(String(v ?? ''))?.[1] ?? null
  function dayLabel(day) {
    if (day === null) return text('未知', 'Unknown')
    const now = new Date()
    const delta = Math.round(
      (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
        Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)))) /
        86_400_000,
    )
    return delta === 0 ? text('今天', 'Today') : delta === 1 ? text('昨天', 'Yesterday') : day
  }
  function recentTimeline(rows, onJump, activity) {
    const entries = (Array.isArray(rows) ? rows : []).slice(0, 8)
    const totals = new Map()
    const [days, cr, up] = [activity?.days ?? [], activity?.created ?? [], activity?.updated ?? []]
    ;(Array.isArray(days) ? days : []).forEach((d, i) =>
      totals.set(String(d), Number(cr[i] ?? 0) + Number(up[i] ?? 0)),
    )
    const [groups, byDay] = [[], new Map()]
    for (const entry of entries) {
      const day = calendarDayOf(entry?.updated)
      let g = byDay.get(day)
      if (!g) {
        g = { day, items: [] }
        byDay.set(day, g)
        groups.push(g)
      }
      g.items.push(entry)
    }
    const dated = groups
      .filter((g) => g.day !== null)
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
    const unknown = groups.find((g) => g.day === null)
    const ordered = [...dated]
    if (dated.length === 1) {
      const sampled = new Set(dated.map((g) => g.day))
      ordered.push(
        ...[...totals.keys()]
          .filter((d) => d < dated[0].day && !sampled.has(d) && Number(totals.get(d)) > 0)
          .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
          .slice(0, 2)
          .map((d) => ({ day: d, items: [], total: Number(totals.get(d)) })),
      )
    }
    if (unknown !== undefined) ordered.push(unknown)
    const p = {
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.4,
      'stroke-linejoin': 'round',
    }
    const glyph = h(
      'svg',
      { viewBox: '0 0 16 16', 'aria-hidden': true, focusable: 'false' },
      h('path', { d: 'M4.5 1.5h4.6L12.5 5v9.5h-8Z', ...p }),
      h('path', { d: 'M8.8 1.6V5h3.4', ...p }),
    )
    const subItem = (e, ii) =>
      li(
        'i' + ii,
        'mem-timeline-item',
        hidSpan('mem-timeline-dot'),
        div(
          'mem-timeline-main',
          span('mem-timeline-title', e?.title || e?.path || text('未命名', 'Untitled')),
          span('mem-timeline-meta', `${typeLabel(e?.type)} · ${statusLabel(e?.status)}`),
        ),
      )
    const groupNode = (g, gi) => {
      const [total, nItems] = [Number(totals.get(g.day) ?? 0), g.items.length]
      const shownTotal = Math.max(total, nItems)
      const sampled = nItems > 0 && shownTotal > nItems
      const nShown = nItems === 0 ? total : shownTotal
      const count =
        nItems === 0 || sampled
          ? text(
              `共 ${formatCount(nShown)} 条`,
              `${formatCount(nShown)}${nShown === 1 ? ' entry in total' : ' entries in total'}`,
            )
          : text(`${nItems} 条`, `${nItems}${nItems === 1 ? ' entry' : ' entries'}`)
      const more = sampled
        ? span(
            'mem-timeline-more',
            text(`仅显示最近 ${nItems} 条`, `Showing the latest ${nItems} only`),
          )
        : null
      const head = div(
        'mem-timeline-head',
        span('mem-timeline-date', dayLabel(g.day)),
        span('mem-timeline-count', count),
      )
      return li(
        'g' + gi,
        'mem-timeline-group',
        hidSpan('mem-timeline-node', null, glyph),
        div(
          'mem-timeline-body',
          head,
          more,
          nItems === 0 ? null : cls('ol', 'mem-timeline-items', g.items.map(subItem)),
        ),
      )
    }
    return section(
      COPY[LOCALE].recent,
      onJump ? actBtn(text('全部 →', 'All →'), () => onJump('search')) : null,
      entries.length === 0
        ? meta(text('还没有可显示的记录。', 'Nothing to show yet.'))
        : cls('ol', 'mem-timeline', ordered.map(groupNode)),
    )
  }
  // A chart can take only part of the ledger. Observe its real content box
  // after the data arrives and again when a hidden chart returns.
  function useBlockWidth(ref, initial, mounted = true) {
    const [width, setWidth] = React.useState(initial)
    useLayoutEffect(() => {
      const [node, Observer] = [ref.current, globalThis.ResizeObserver]
      if (
        !node ||
        typeof node.getBoundingClientRect !== 'function' ||
        typeof Observer !== 'function'
      )
        return undefined
      const measure = () => {
        const next = Math.floor(node.getBoundingClientRect().width)
        if (Number.isFinite(next) && next > 0) setWidth((c) => (next === c ? c : next))
      }
      measure()
      const observer = new Observer(measure)
      observer.observe(node)
      return () => observer.disconnect()
    }, [mounted])
    return width
  }
  function OverviewView({ sessionId, visible, onJump, onMeta, refreshKey, AreaView, onLookup }) {
    const [ledger, heatScroll, heatPinned, tipRef, tipWidth] = [
      React.useRef(null),
      React.useRef(null),
      React.useRef(false),
      React.useRef(null),
      React.useRef(0),
    ]
    const ledgerWidth = useBlockWidth(ledger, initialSankeyWidth)
    const [compositionBox, tagBox] = [React.useRef(null), React.useRef(null)]
    const [tip, setHeatTip] = React.useState(null)
    const poll = usePanelPoll({
      sessionId,
      action: 'overview',
      visible,
      refreshKey,
      params: { days: HEAT_REQUEST_DAYS },
    })
    const data = poll.value
    const heatTip = tip?.sessionId === sessionId && tip?.activity === data?.activity ? tip : null
    const activity = activityWindowForWidth(data?.activity, ledgerWidth)
    const sankeyWidth = useBlockWidth(compositionBox, initialSankeyWidth, data?.counts)
    const tagWidth = useBlockWidth(tagBox, initialSankeyWidth, data?.tags)
    const project = data?.project ?? null
    const unbound = project?.state === 'unbound'
    const empty = data !== null && !unbound && Number(data.counts?.notes ?? 0) === 0
    const showHeatTip = (day, value, column, row, manual = false) => {
      const node = heatScroll.current
      const [scrollLeft, box] = [Number(node?.scrollLeft) || 0, Number(node?.clientWidth) || 0]
      const anchor =
        Math.max(0, (box - (heatCalendar(data?.activity)?.canvasWidth ?? 0)) / 2) +
        heatWeekdayGutter() +
        column * HEAT_PITCH +
        HEAT_CELL / 2 -
        scrollLeft
      const reading = text(
        `${day ?? ''}${value === 0 ? ' · 无记录' : ` · ${value} 条`}`,
        `${day ?? ''}${value === 0 ? ' · no changes' : ` · ${value}${value === 1 ? ' entry' : ' entries'}`}`,
      )
      const used = Math.max(tipWidth.current, reading.length * 7 + 18)
      setHeatTip({
        sessionId,
        activity: data?.activity,
        day,
        manual,
        offset: scrollLeft,
        value,
        reading,
        anchor,
        width: used,
        left: clampTipCenter(anchor, used, box),
        top: HEAT_TOP_INSET + HEAT_MONTH_ROW + row * HEAT_PITCH,
      })
    }
    useLayoutEffect(() => {
      const node = tipRef.current
      if (heatTip === null || !node || typeof node.getBoundingClientRect !== 'function') return
      const width = node.getBoundingClientRect().width
      if (!Number.isFinite(width) || Math.abs(width - heatTip.width) < 0.5) return
      tipWidth.current = width
      setHeatTip({
        ...heatTip,
        width,
        left: clampTipCenter(heatTip.anchor, width, Number(heatScroll.current?.clientWidth) || 0),
      })
    }, [heatTip])
    React.useEffect(() => {
      const node = heatScroll.current
      if (heatPinned.current || !node || typeof node.scrollLeft !== 'number') return
      node.scrollLeft = node.scrollWidth
      heatPinned.current = true
    }, [data !== null])
    useMetaSync(onMeta, project, poll)
    const hover = { scrollRef: heatScroll, tipRef, show: showHeatTip, hide: () => setHeatTip(null) }
    const body =
      project?.state === 'context'
        ? h(ContextSummary, {
            sessionId,
            data,
            AreaView,
            onLookup,
            showChildren: true,
            retire: poll.retire,
            key: sessionId + project.key,
          })
        : unbound
          ? h(UnboundSection, { project, onJump })
          : empty
            ? h(
                'div',
                { className: 'mem-notice is-empty', role: 'status' },
                COPY[LOCALE].emptyOverview,
              )
            : data !== null
              ? wrapBlocks([
                  kpiBand(data.counts, data.queue, onJump, activity),
                  heatmap(data?.activity, heatTip, hover),
                  flowBars(activity),
                  composition(data.counts, sankeyWidth, compositionBox),
                  tagTreemap(data.tags, tagWidth, tagBox),
                  recentTimeline(data.recent, onJump, data?.activity),
                  healthStrip(data, onJump),
                ])
              : null
    return h(
      'div',
      {
        className: 'mem-ledger',
        ref: ledger,
        'data-deck': project?.state === 'bound' && !empty ? 'overview' : undefined,
      },
      renderStatus(poll, data !== null && poll.error !== null),
      onMeta ? null : viewhead(COPY[LOCALE].overviewTitle, div('mem-actions', refreshButton(poll))),
      data === null && poll.error === null && poll.loading ? h(Loading, null) : null,
      onMeta
        ? project?.state === 'bound'
          ? div(
              'area-hero',
              div(
                'area-title',
                h('h1', null, project.name || text('当前项目', 'Current project')),
                span('area-flag', text('项目记忆', 'Project memory')),
              ),
              project.vault?.basename ? meta(project.vault.basename) : null,
            )
          : null
        : project
          ? h(ProjectCard, { project })
          : null,
      body,
    )
  }
  function SearchStatus({ kind, text: msg, stale, retry }) {
    if (kind === null || kind === 'results') return null
    if (kind === 'error') {
      const p = {
        className: 'mem-notice ' + (stale ? 'is-stale' : 'is-error'),
        role: stale ? 'status' : 'alert',
        'aria-live': stale ? 'polite' : undefined,
      }
      return h('div', p, h('span', null, msg), retry ? btn(COPY[LOCALE].retry, retry) : null)
    }
    if (kind === 'empty') return statusEl('div', 'mem-notice is-empty', h('span', null, msg))
    return statusEl('p', 'mem-status' + (kind === 'idle' ? ' is-idle' : ''), h('span', null, msg))
  }
  function SearchView({
    sessionId,
    query,
    scope,
    type,
    status,
    limit,
    visible,
    contextual = false,
    contextKey,
    onTitleCheck,
    onFilter,
    onLimit,
    onClose,
  }) {
    const [snapshot, setResults] = React.useState(null)
    // An empty page still came from a specific area. Keep only that fact
    // when hiding results, so a later unbound error cannot widen the search.
    const areaSession = React.useRef(null)
    const scoped = contextual || Boolean(contextKey) || areaSession.current === sessionId
    const value =
      snapshot?.sessionId === sessionId && snapshot?.contextKey === contextKey
        ? (snapshot?.value ?? null)
        : null
    const [loading, setLoading] = React.useState(false)
    const [failure, setFailure] = React.useState(null)
    const error = failure?.sessionId === sessionId ? failure.error : null
    const [notice, setNotice] = React.useState(null)
    const runNotice = notice?.sessionId === sessionId ? notice : null
    const [updatedAt, setUpdatedAt] = React.useState(0)
    const [controller, session, pendingNotice, lastRun] = [
      React.useRef(null),
      React.useRef(sessionId),
      React.useRef(null),
      React.useRef(null),
    ]
    session.current = sessionId
    React.useEffect(() => {
      setNotice(null)
      setLoading(false)
      setUpdatedAt(0)
      return () => controller.current?.abort()
    }, [sessionId])
    const run = async (options = {}, continuation = null) => {
      const q = String(options.query ?? query ?? '').trim()
      if (q === '') return
      const pickOpt = (k, cur) => (Object.hasOwn(options, k) ? options[k] : cur)
      const [nextScope, nextType, nextStatus, nextLimit] = [
        pickOpt('scope', scope),
        pickOpt('type', type),
        pickOpt('status', status),
        options.limit ?? limit ?? 25,
      ]
      controller.current?.abort()
      const current = new AbortController()
      controller.current = current
      const isDropped = () =>
        current.signal.aborted || controller.current !== current || session.current !== sessionId
      setLoading(true)
      setNotice(continuation)
      try {
        const next = await post(
          {
            sessionId,
            action: 'search',
            ...(contextKey !== undefined ? { contextKey } : {}),
            query: q,
            scope: nextScope,
            type: nextType,
            status: nextStatus,
            limit: nextLimit,
          },
          current.signal,
        )
        if (isDropped()) return
        if (
          next?.contextual ||
          next?.hits?.some((h) => h.scoreSignals?.some((s) => Object.hasOwn(contextNames, s)))
        )
          areaSession.current = sessionId
        onTitleCheck?.('valid')
        setResults({ sessionId, contextKey, query: q, value: next })
        setFailure(null)
        setUpdatedAt(Date.now())
      } catch (cause) {
        if (cause?.name === 'AbortError' || isDropped()) return
        if (areaInvalid(cause?.code) || (scoped && cause?.code === 'unbound')) {
          setResults(null)
          onTitleCheck?.('rejected')
          setFailure({
            sessionId,
            error: new Error(
              text('记忆范围已变化，请返回并刷新。', 'The area changed. Go back and refresh.'),
            ),
          })
          return
        }
        if (cause?.code === 'unbound' && nextScope === 'project') {
          const fallback = { sessionId, text: COPY[LOCALE].searchUnbound }
          setLoading(false)
          setNotice(fallback)
          if (onFilter) {
            pendingNotice.current = fallback
            return onFilter('scope', 'all')
          }
          return void run(
            { query: q, scope: 'all', type: nextType, status: nextStatus, limit: nextLimit },
            fallback,
          )
        }
        setFailure({ sessionId, error: cause })
      } finally {
        if (controller.current === current && session.current === sessionId) setLoading(false)
      }
    }
    const runKey = JSON.stringify([sessionId, contextKey, query, scope, type, status, limit])
    React.useEffect(() => {
      if (!visible && scoped) {
        controller.current?.abort()
        lastRun.current = null
        onTitleCheck?.('hidden')
        setResults(null)
        return
      }
      if (!visible || lastRun.current === runKey) return
      lastRun.current = runKey
      const carried = pendingNotice.current
      pendingNotice.current = null
      void run({ query, scope, type, status, limit }, carried)
    }, [runKey, visible, scoped])
    const values = { type, status, scope }
    const allOnly = ['provisional', 'contested']
    const refine = (field, key) => {
      if (scoped && field === 'scope' && key === 'project' && allOnly.includes(status))
        return onFilter
          ? onFilter(field, key, true)
          : void run({ scope: key, status: null, limit: 25 })
      return onFilter ? onFilter(field, key) : void run({ [field]: key, limit: 25 })
    }
    const contextNames = {
      'context:here': text('当前目录', 'This folder'),
      'context:ancestor': text('继承内容', 'Inherited'),
      'context:shared': text('共享方法', 'Shared method'),
      'context:reference': text('跨项目参考', 'Other project'),
      'context:explicit': text('其他可见范围', 'Other visible area'),
    }
    const chipLabel = (field, k) =>
      k === null
        ? text('全部', 'All')
        : field === 'type'
          ? typeLabel(k)
          : field === 'status'
            ? statusLabel(k)
            : scoped
              ? k === 'project'
                ? text('当前范围', 'Current area')
                : text('全部可见', 'All visible')
              : SCOPE_LABELS[LOCALE][k]
    const filterRows = FILTER_GROUPS[LOCALE].map(([title, field, keys]) => {
      // A proposal can be reviewed locally. Disputed and provisional notes
      // are available only in an explicit all-visible search.
      const options =
        scoped && field === 'status'
          ? [null, 'active', 'accepted', 'proposed', ...(scope === 'all' ? allOnly : [])]
          : keys
      const optBtns = options.map((k) =>
        h(
          'button',
          {
            type: 'button',
            key: String(k),
            className: 'mem-filter-option',
            'aria-pressed': values[field] === k,
            onClick: () => refine(field, k),
          },
          chipLabel(field, k),
        ),
      )
      return h(
        'div',
        { className: 'mem-filter', key: field, role: 'group', 'aria-label': title },
        span('mem-filter-label', title),
        div('mem-filter-options', optBtns),
      )
    })
    const results = Array.isArray(value?.hits) ? value.hits : []
    const appliedQuery = value ? String(snapshot.query ?? '') : ''
    const statusKind = error
      ? 'error'
      : loading
        ? 'loading'
        : value === null
          ? runNotice !== null
            ? 'notice'
            : 'idle'
          : results.length === 0
            ? 'empty'
            : 'results'
    const stale = statusKind === 'error' && value !== null && updatedAt > 0
    const statusMap = {
      loading: COPY[LOCALE].searchLoading,
      notice: runNotice?.text,
      idle: COPY[LOCALE].searchIdle,
      empty: COPY[LOCALE].searchEmpty,
    }
    const statusText =
      statusKind === 'error'
        ? stale
          ? COPY[LOCALE].stale(formatClock(updatedAt))
          : COPY[LOCALE].error(error?.message ?? text('未知错误', 'Unknown error'))
        : (statusMap[statusKind] ?? null)
    const rows = results.map((entry, index) => {
      const sigs = Array.isArray(entry?.scoreSignals) ? entry.scoreSignals : []
      const srcChip = entry?.source
        ? [
            spK(
              'source',
              'mem-chip',
              text(`来源 ${sourceLabel(entry.source)}`, `Source: ${sourceLabel(entry.source)}`),
            ),
          ]
        : []
      const chips = sigs
        .filter((sig) => !Object.hasOwn(contextNames, sig))
        .map((sig, si) =>
          h(
            'span',
            { key: 'signal' + si, className: 'mem-chip', title: String(sig) },
            explainSignal(String(sig)),
          ),
        )
      const lane = sigs.find((sig) => Object.hasOwn(contextNames, sig))
      const pStr = String(entry?.path ?? '')
      const head = div(
        'mem-result-head',
        span('mem-result-title', entry?.title || entry?.path || text('未命名', 'Untitled')),
        span(
          'mem-chips',
          lane ? span('mem-chip', contextNames[lane]) : null,
          ...srcChip,
          span('mem-chip', typeLabel(entry?.type)),
          span('mem-chip', statusLabel(entry?.status)),
        ),
      )
      const main = div(
        'mem-result-main',
        head,
        h('span', { className: 'mem-result-path', title: pStr }, pStr),
        entry?.snippet ? pCls('mem-snippet', highlight(entry.snippet, appliedQuery)) : null,
        chips.length === 0
          ? null
          : h(
              'details',
              null,
              h('summary', null, text('匹配依据', 'Match details')),
              span('mem-chips', chips),
            ),
      )
      return li(`${pStr}:${index}`, 'mem-result', main)
    })
    const footStat = (hasMore) => {
      const unit =
        results.length === 1
          ? hasMore
            ? ' entry'
            : ' entry in total'
          : hasMore
            ? ' entries'
            : ' entries in total'
      return meta(
        text(
          `${hasMore ? '已显示 ' : '共 '}${formatCount(results.length)} 条 · 用时 ${formatCount(value.tookMs)} ms`,
          `${formatCount(results.length)}${unit} · ${formatCount(value.tookMs)} ms`,
        ),
      )
    }
    const moreBtn = btn(text('显示更多', 'Show more'), () =>
      onLimit ? onLimit(50) : void run({ limit: 50 }),
    )
    const footer =
      statusKind !== 'results'
        ? null
        : value.hasMore
          ? div(
              'mem-more',
              footStat(true),
              Number(value.limit) < 50 ? moreBtn : meta(COPY[LOCALE].searchLimit),
            )
          : footStat(false)
    const back = onClose ? actBtn(text('返回', 'Back'), () => onClose()) : null
    return div(
      'mem-ledger',
      viewhead(COPY[LOCALE].searchTitle, div('mem-actions', meta(COPY[LOCALE].searchIndex), back)),
      div('studio-filters', ...filterRows),
      h(SearchStatus, {
        kind: statusKind,
        text: statusText,
        stale,
        retry: query ? () => void run({ limit }) : null,
      }),
      rows.length === 0 ? null : cls('ol', 'mem-results', rows),
      footer,
    )
  }
  const figures = (title, cells) =>
    h(
      'div',
      {
        className: 'mem-figures',
        'data-columns': String(cells.length <= 4 ? cells.length : 3),
        role: 'group',
        'aria-label': title,
      },
      cells.map(([k, val, tone]) =>
        divK(
          k,
          'mem-figure',
          span('mem-figure-value' + (tone ? ' is-' + tone : ''), val),
          span('mem-figure-key', k),
        ),
      ),
    )
  function stackBar(title, parts) {
    const total = parts.reduce((s, p) => s + p.n, 0)
    const reading = parts
      .map((p) => `${p.name} ${formatCount(p.n)}${p.note ? `（${p.note}）` : ''}`)
      .join(' · ')
    const segs = parts
      .filter((p) => p.n > 0)
      .map((p) =>
        h('span', {
          key: p.name,
          className: 'mem-stackbar-seg is-seg' + p.seg,
          style: { width: `${Math.round((p.n / total) * 1000) / 10}%` },
        }),
      )
    const legend = parts.map((p) =>
      divK(
        p.name,
        'mem-stackbar-row',
        span('mem-bar-name', p.name),
        p.note ? span('mem-meta', p.note) : null,
        span('mem-bar-value', formatCount(p.n)),
      ),
    )
    return div(
      'mem-stackbar',
      ariaImg('mem-stackbar-track', `${title}：${reading}`, segs),
      div('mem-stackbar-legend', legend),
    )
  }
  function bars(title, rows) {
    const max = Math.max(...rows.map((r) => r.n), 1)
    return grp(
      'mem-bars',
      title,
      rows.map((r) =>
        divK(
          r.name,
          'mem-bar-row',
          span('mem-bar-name', r.name),
          hidSpan(
            'mem-bar-track',
            null,
            h('span', {
              className: 'mem-bar-fill is-seg' + (r.seg ?? 0),
              style: { width: `${Math.round((r.n / max) * 100)}%` },
            }),
          ),
          span('mem-bar-value', formatCount(r.n)),
        ),
      ),
    )
  }
  function feedbackSection(f) {
    const title = text('本地召回反馈', 'Local recall feedback')
    if (!f.authorized) {
      const reason = text('无法核验当前范围的授权。', 'Could not verify permission for this area.')
      return section(title, null, meta(reason))
    }
    return section(
      title,
      stamp(text('当前范围', 'This area')),
      facts([
        [text('故障提醒', 'Failure hints'), formatCount(f.exposures)],
        [text('同一操作重试成功', 'Successful retries'), formatCount(f.associations)],
        [text('来源不明确的恢复', 'Ambiguous recoveries'), formatCount(f.ambiguousRecoveries)],
      ]),
      meta(
        text(
          '提醒后重试成功只反映先后顺序，不能证明因果关系。',
          'A successful retry after a hint shows the order of events. It cannot establish the cause.',
        ),
      ),
      facts([
        [text('助手自报采用', 'Agent-reported uses'), formatCount(f.declarations)],
        [text('决策', 'Decisions'), formatCount(f.decisions)],
        [text('约定', 'Conventions'), formatCount(f.conventions)],
        [text('偏好', 'Preferences'), formatCount(f.preferences)],
      ]),
      meta(text('助手自报不代表用户确认。', 'Agent reports do not imply user confirmation.')),
      facts([[text('保留反馈的版本', 'Versions with feedback'), formatCount(f.versions)]]),
    )
  }
  function healthSummary(data) {
    const [index, queue, hot] = [data?.index ?? {}, data?.queue ?? {}, data?.hot ?? {}]
    const [pending, failed, cap, used, st, dDays] = [
      Number(queue.queued ?? 0) + Number(queue.failed ?? 0) + Number(queue.deferred ?? 0),
      Number(queue.failed ?? 0),
      Number(hot.capacity ?? 0),
      Number(hot.used ?? 0),
      String(index.state ?? ''),
      Number(data?.digest?.window?.days ?? 0),
    ]
    const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
    const gauges = [
      [
        text('索引', 'Index'),
        indexLabel(st),
        st === 'ready' ? 'ok' : 'warn',
        st === 'ready' ? 100 : st === 'degraded' ? 50 : 12,
      ],
      [
        text('队列', 'Queue'),
        pending === 0 ? text('空', 'Empty') : withUnit(pending, '个', 'job', 'jobs'),
        failed > 0 ? 'err' : pending > 0 ? 'warn' : 'ok',
        pending === 0 ? 0 : Math.min(100, Math.max(12, Math.round((failed / pending) * 100))),
      ],
      [
        text('热层', 'Hot zone'),
        cap > 0 ? `${pct}%` : text('不可用', 'Unavailable'),
        pct >= 100 ? 'err' : cap > 0 ? 'ok' : 'warn',
        pct,
      ],
      [
        text('摘要', 'Digest'),
        dDays > 0
          ? text(`最近 ${dDays} 天`, `Last ${dDays}${dDays === 1 ? ' day' : ' days'}`)
          : text('未生成', 'Not generated'),
        dDays > 0 ? 'ok' : 'warn',
        dDays > 0 ? 100 : 0,
      ],
    ]
    return grp(
      'mem-gauges',
      text('健康摘要', 'Health summary'),
      gauges.map(([k, v, tone, fill]) =>
        divK(
          k,
          'mem-gauge',
          span('mem-gauge-label', k),
          span('mem-gauge-value', v),
          hidSpan(
            'mem-gauge-track',
            null,
            h('span', { className: 'mem-gauge-fill is-' + tone, style: { width: `${fill}%` } }),
          ),
        ),
      ),
    )
  }
  function indexSection(index) {
    if (!index) return null
    const st = String(index.state ?? '')
    const [scanning, stale] = [index.scanning === true, index.stale === true]
    const scanText = scanning
      ? text('正在扫描', 'Scanning')
      : stale
        ? text('可能过期', 'Possibly stale')
        : text('最新', 'Up to date')
    const cells = [
      [text('笔记', 'Notes'), withUnit(index.notes, '条', 'note', 'notes')],
      [text('隔离', 'Quarantined'), withUnit(index.quarantined, '个', 'item', 'items')],
      [
        text('全文检索', 'Full-text search'),
        index.fts ? text('FTS5 可用', 'FTS5 available') : text('不可用', 'Unavailable'),
        index.fts ? null : 'warn',
      ],
      [text('扫描', 'Scanned'), scanText, scanning || stale ? 'warn' : null],
      [text('上次扫描', 'Last scan'), formatTime(index.lastScan)],
      [text('后端', 'Backend'), String(index.backend ?? text('未知', 'Unknown'))],
    ]
    const warnMsg = text(
      `降级：${String(index.reason ?? '原因未知')}（检索仍可用，召回质量可能下降）`,
      `Degraded: ${String(index.reason ?? 'cause unknown')} (search stays available; recall quality may drop)`,
    )
    const warn = index.degraded || index.reason ? pCls('mem-meta mem-warn', warnMsg) : null
    return section(
      COPY[LOCALE].index,
      stamp(indexLabel(st), st === 'ready' ? 'ok' : st === 'degraded' ? 'warn' : null),
      figures(text('索引数字', 'Index figures'), cells),
      warn,
    )
  }
  const actionLabel = (m, pending) =>
    pending ? MUTATION_BUSY[LOCALE][m] : MUTATION_COPY[LOCALE][m].label
  const actionResult = (r) =>
    r === null || r === undefined
      ? null
      : statusEl(
          'p',
          'mem-action-result' + (r.tone === 'error' ? ' is-error' : ''),
          `${r.text} · ${formatTime(r.at)}`,
        )
  function hotTriggerState(hot) {
    const trig = Number(hot?.trigger ?? 0)
    if (!(trig > 0)) return null
    const crossed = Number(hot?.used ?? 0) >= trig
    return span(
      'mem-hot-state' + (crossed ? ' is-ok' : ' is-warn'),
      crossed
        ? text('已超过触发线（会归档条目）', 'Past the trigger (entries will be archived)')
        : text(
            '未到触发线（整理不会搬出条目）',
            'Below the trigger (compacting moves nothing out)',
          ),
    )
  }
  function queueSection(queue, actions) {
    const [queued, failed, deferred] = [
      Number(queue?.queued ?? 0),
      Number(queue?.failed ?? 0),
      Number(queue?.deferred ?? 0),
    ]
    const jobs = Array.isArray(queue?.failedJobs) ? queue.failedJobs : []
    const [pending, shown] = [queued + failed + deferred, jobs.slice(0, 3)]
    const rest = jobs.length - shown.length
    const jobRow = (job) => {
      const mTxt = text(
        `失败于 ${formatTime(job?.failedAt ?? null)} · 尝试 ${formatCount(job?.attempts)}`,
        `Failed at ${formatTime(job?.failedAt ?? null)} · Attempts ${formatCount(job?.attempts)}`,
      )
      const retry = actions.retry
        ? actBtn(
            actionLabel('retry-job', actions.pending),
            (e) => actions.retry(job, e),
            actions.busy,
          )
        : null
      return li(
        String(job?.jobId ?? ''),
        'mem-row',
        span(
          'mem-row-title',
          text('作业 ' + String(job?.jobId ?? ''), 'Job ' + String(job?.jobId ?? '')),
        ),
        meta(mTxt),
        retry,
      )
    }
    const bar =
      pending === 0
        ? meta(COPY[LOCALE].queueEmpty)
        : stackBar(text('待处理作业', 'Pending jobs'), [
            { name: text('排队', 'Queued'), n: queued, seg: 0 },
            { name: text('失败', 'Failed'), n: failed, seg: 1 },
            { name: text('延迟', 'Deferred'), n: deferred, seg: 2 },
          ])
    const more =
      rest > 0
        ? meta(
            text(
              `另有 ${rest} 个失败作业等待重试`,
              rest === 1
                ? '1 more failed job is waiting to retry'
                : `${rest} more failed jobs are waiting to retry`,
            ),
          )
        : null
    return section(
      COPY[LOCALE].queue,
      failed > 0 ? stamp(withUnit(failed, '个失败', 'failure', 'failures'), 'err') : null,
      bar,
      shown.length === 0 ? null : ul('mem-rows', shown.map(jobRow)),
      more,
      actionResult(actions.result),
    )
  }
  function reviewSection(review, actions) {
    if (review === null || review === undefined) return null
    const items = Array.isArray(review.items) ? review.items : []
    const recent = Array.isArray(review.recent) ? review.recent.slice(0, 6) : []
    const pending = Math.max(0, Math.trunc(Number(review.pending ?? 0)) || 0)
    const [executable, readOnly, auto] = [
      items.filter((it) => it?.reviewOnly !== true),
      items.filter((it) => it?.reviewOnly === true),
      review.auto ?? {},
    ]
    const noRouteTxt = text(
      '自动审阅还没有可用的模型路由：配置 distill.provider 与 distill.model，或先在本项目里完成一轮对话',
      'Automatic review has no route yet: configure distill.provider and distill.model, or run one conversation turn in this project',
    )
    const autoNote =
      auto.enabled === false
        ? text('自动审阅已关闭（autoReview: false）', 'Automatic review is off (autoReview: false)')
        : auto.routeConfigured === false
          ? noRouteTxt
          : null
    const [applyLbl, rejectLbl, dismissLbl] = [
      actionLabel('apply-proposal', actions.pending === 'apply-proposal'),
      actionLabel('reject-proposal', actions.pending === 'reject-proposal'),
      actions.pending === 'reject-proposal' ? text('忽略中…', 'Ignoring…') : text('忽略', 'Ignore'),
    ]
    const row = (item, ro) => {
      const paths = Array.isArray(item?.paths)
        ? item.paths.filter((v) => typeof v === 'string').slice(0, 5)
        : []
      const decision = ro ? actions.dismiss : actions.apply
      const reading = [
        span('mem-review-kind', reviewKindLabel(item?.kind)),
        span('mem-review-age', formatTime(item?.createdAt ?? null)),
        span('mem-review-reason', String(item?.reason ?? '')),
        paths.length === 0 ? null : span('mem-review-paths', paths.join(' · ')),
      ]
      const openAria = ro
        ? text('查看完整内容，打开忽略确认', 'Read the full finding, open the dismissal preview')
        : text('查看完整内容，打开批准确认', 'Read the full candidate, open the approval preview')
      const opener = decision
        ? h(
            'button',
            {
              type: 'button',
              className: 'mem-review-open',
              'aria-label': openAria,
              disabled: actions.busy,
              onClick: (e) => decision(item, e),
            },
            ...reading,
          )
        : div('mem-review-open is-static', ...reading)
      const btns = (
        ro
          ? [actions.dismiss && [dismissLbl, actions.dismiss]]
          : [
              actions.apply && [applyLbl, actions.apply],
              actions.reject && [rejectLbl, actions.reject],
            ]
      )
        .filter(Boolean)
        .map(([lbl, fn]) => actBtn(lbl, (e) => fn(item, e), actions.busy))
      return li(
        String(item?.proposalId ?? ''),
        'mem-review-row',
        opener,
        btns.length === 0 ? null : div('mem-review-actions', ...btns),
      )
    }
    const recentRow = (it, i) =>
      li(
        String(it?.proposalId ?? i),
        'mem-review-recent-row',
        span('mem-review-kind', reviewKindLabel(it?.kind)),
        span('mem-review-state', reviewStateLabel(it?.state)),
        span('mem-review-by', reviewDeciderLabel(it?.decidedBy)),
        span('mem-review-age', formatTime(it?.decidedAt ?? null)),
      )
    const subHead = (key, title) => h('h3', { className: 'mem-review-subhead', key }, title)
    const countNote =
      pending <= items.length
        ? null
        : meta(
            review.truncated === true
              ? text(
                  `队列已截断：共 ${withUnit(pending, '条', 'item', 'items')}待审阅，这里只列出 ${withUnit(items.length, '条', 'item', 'items')}`,
                  `Queue truncated: ${withUnit(pending, '条', 'item', 'items')} pending, ${withUnit(items.length, '条', 'item', 'items')} listed`,
                )
              : text(
                  `另有 ${withUnit(pending - items.length, '条', 'item', 'items')}待审阅未在此列出`,
                  `${withUnit(pending - items.length, '条', 'item', 'items')} more waiting for review, not listed here`,
                ),
          )
    const hint =
      items.length === 0
        ? null
        : meta(
            text(
              '点任意一行查看完整内容；抽屉里确认前不会写入。',
              'Open any row to read the full candidate; nothing is written until you confirm in the sheet.',
            ),
          )
    return section(
      text('待审阅', 'Review queue'),
      stamp(withUnit(pending, '条', 'item', 'items'), executable.length > 0 ? 'err' : 'warn'),
      hint,
      executable.length === 0
        ? null
        : ul(
            'mem-review',
            executable.map((it) => row(it, false)),
          ),
      readOnly.length === 0
        ? null
        : [
            subHead('read-only-head', text('只读发现', 'Read-only findings')),
            h(
              'ul',
              { className: 'mem-review', key: 'read-only' },
              readOnly.map((it) => row(it, true)),
            ),
          ],
      items.length === 0 && pending === 0
        ? meta(text('没有待审阅的记忆', 'Nothing waiting for review'))
        : null,
      countNote,
      autoNote === null ? null : pCls('mem-review-auto', autoNote),
      recent.length === 0
        ? null
        : [
            subHead('recent-head', text('最近处理', 'Recently decided')),
            h('ul', { className: 'mem-review-recent', key: 'recent' }, recent.map(recentRow)),
          ],
      actionResult(actions.result),
    )
  }
  function hotSection(hot, actions) {
    if (hot === null || hot === undefined)
      return section(
        COPY[LOCALE].hot,
        null,
        meta(text('热层状态不可用。', 'Hot zone status is unavailable.')),
      )
    const [cap, used] = [Number(hot.capacity ?? 0), Number(hot.used ?? 0)]
    const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
    const zones = (Array.isArray(hot.sections) ? hot.sections : []).map((z) => ({
      name: String(zoneLabel(z?.name) ?? text('未命名区', 'Unnamed zone')),
      chars: Math.max(0, Number(z?.chars ?? 0)),
      entries: Math.max(0, Number(z?.entries ?? 0)),
      pointers: Math.max(0, Number(z?.pointers ?? 0)),
    }))
    const zoneBar =
      zones.reduce((s, z) => s + z.chars, 0) === 0
        ? null
        : stackBar(
            text('热层分区字符', 'Hot zone section characters'),
            zones.map((z, i) => ({
              name: zoneLabel(z.name),
              n: z.chars,
              seg: i % 4,
              note: text(
                `${withUnit(z.entries, '条')} / ${withUnit(z.pointers, '指针')}`,
                `${withUnit(z.entries, '条', 'entry', 'entries')} / ${withUnit(z.pointers, '指针', 'pointer', 'pointers')}`,
              ),
            })),
          )
    const meter = div(
      'mem-meter',
      span(
        'mem-meter-head',
        text(
          `${formatCount(used)} / ${formatCount(cap)} 字符`,
          `${formatCount(used)} / ${formatCount(cap)} chars`,
        ),
      ),
      meta(text('触发线 ' + formatCount(hot.trigger), 'Trigger ' + formatCount(hot.trigger))),
      ariaImg(
        'mem-meter-track',
        text(`热层已用 ${pct}%`, `Hot zone ${pct}% used`),
        stEl('div', 'mem-meter-fill' + (pct >= 100 ? ' is-warn' : ''), { width: `${pct}%` }),
      ),
    )
    const figCells = [
      [text('可归档', 'Archivable'), withUnit(hot.archivable, '条', 'entry', 'entries')],
      [text('可压缩', 'Compactable'), withUnit(hot.compactable, '条', 'entry', 'entries')],
    ]
    const compactMore = actions.compact
      ? div(
          'mem-more',
          hotTriggerState(hot),
          actBtn(actionLabel('compact-hot', actions.pending), actions.compact, actions.busy),
        )
      : null
    return section(
      COPY[LOCALE].hot,
      stamp(
        pct >= 100 ? text('热层已满', 'Hot zone full') : text(`已用 ${pct}%`, `${pct}% used`),
        pct >= 100 ? 'err' : 'warn',
      ),
      meter,
      hot.missing ? meta(text('热层文件尚未创建。', 'The hot file has not been created.')) : null,
      figures(text('热层数字', 'Hot zone figures'), figCells),
      zoneBar,
      compactMore,
      actionResult(actions.result),
    )
  }
  function digestSection(digest, actions) {
    const [notes, appraisal] = [digest?.notes ?? {}, digest?.appraisal ?? null]
    const findings = Array.isArray(appraisal?.findings) ? appraisal.findings : []
    const counts = ['error', 'warn', 'info'].map((sev, seg) => ({
      name: SEVERITY_LABELS[LOCALE][sev] ?? sev,
      n: findings.filter((f) => String(f?.severity ?? 'info') === sev).length,
      seg,
    }))
    const named = findings.slice(0, 3)
    const [rest, days] = [findings.length - named.length, digest?.window?.days]
    const figCells = [
      [text('新建', 'Created'), withUnit(notes.created, '条', 'note', 'notes')],
      [text('更新', 'Updated'), withUnit(notes.updated, '条', 'note', 'notes')],
      [text('取代', 'Superseded'), withUnit(notes.superseded, '条', 'note', 'notes')],
      [
        text('待复核', 'Needs review'),
        withUnit(appraisal?.total ?? 0, '条', 'entry', 'entries'),
        appraisal?.total > 0 ? 'warn' : null,
      ],
    ]
    const rowList =
      named.length === 0
        ? null
        : ul(
            'mem-rows',
            named.map((f, i) =>
              li(
                String(f?.path ?? i),
                'mem-row',
                stamp(
                  SEVERITY_LABELS[LOCALE][f?.severity] ??
                    String(f?.severity ?? text('提示', 'Note')),
                ),
                span('mem-row-title', String(f?.title ?? f?.code ?? '')),
              ),
            ),
          )
    const pubHint = digest?.publication?.path
      ? text(
          `已发布 ${String(digest.publication.path)}`,
          `Published ${String(digest.publication.path)}`,
        )
      : text('写入项目 _meta/digest.md', 'Writes to the project _meta/digest.md')
    const refreshMore = actions.refresh
      ? div(
          'mem-more',
          meta(pubHint),
          actBtn(actionLabel('refresh-digest', actions.pending), actions.refresh, actions.busy),
        )
      : null
    return div(
      'mem-digest',
      section(
        COPY[LOCALE].digest,
        days
          ? stamp(text(`最近 ${days} 天`, `Last ${days}${days === 1 ? ' day' : ' days'}`))
          : null,
        figures(text('摘要数字', 'Digest figures'), figCells),
        findings.length === 0
          ? meta(text('没有需要复核的条目。', 'Nothing needs review.'))
          : bars(text('复核严重度', 'Review severity'), counts),
        rowList,
        rest > 0 ? meta(text(`另有 ${rest} 条待复核`, `${rest} more need review`)) : null,
        appraisal?.truncated
          ? meta(
              text('扫描已截断，仅显示部分结果。', 'Scan truncated; only some results are shown.'),
            )
          : null,
        refreshMore,
        actionResult(actions.result),
      ),
    )
  }
  function diagnosticsSection(diagnostics) {
    const events = Array.isArray(diagnostics?.events) ? diagnostics.events : []
    const tally = new Map()
    for (const ev of events) {
      const k = String(ev?.event ?? text('未知', 'Unknown'))
      tally.set(k, (tally.get(k) ?? 0) + 1)
    }
    const rows = [...tally.entries()]
      .map(([name, n]) => ({ name, n }))
      .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
      .map((r, i) => ({ ...r, seg: i % 4 }))
    const recent = events.slice(-3).reverse()
    const body =
      diagnostics === null || diagnostics === undefined
        ? meta(text('诊断不可用。', 'Diagnostics unavailable.'))
        : events.length === 0
          ? meta(text('还没有记录。', 'Nothing recorded yet.'))
          : bars(text('事件类型频率', 'Event type frequency'), rows)
    const list =
      recent.length === 0
        ? null
        : ul(
            'mem-events',
            recent.map((ev, i) =>
              li(
                String(ev?.seq ?? i),
                'mem-event',
                hidSpan('mem-event-dot'),
                h(
                  'div',
                  null,
                  span('mem-row-title', String(ev?.event ?? text('未知', 'Unknown'))),
                  meta(formatTime(ev?.at) + (ev?.outcome ? ' · ' + String(ev.outcome) : '')),
                ),
              ),
            ),
          )
    const totalMeta =
      diagnostics === null || diagnostics === undefined
        ? null
        : meta(withUnit(events.length, '条', 'entry', 'entries'))
    return section(COPY[LOCALE].diagnostics, totalMeta, body, list)
  }
  const MARKDOWN_MAX_CHARS = 24000
  const MARKDOWN_FENCE = '```'
  const MARKDOWN_BLOCK_START =
    /^(?:#{1,6}\s+|>\s?|\s*[-*]\s+|\s*\d+\.\s+|\s*(?:-{3,}|\*{3,}|_{3,})\s*$)/u
  const isMarkdownBlockStart = (l) => l.startsWith(MARKDOWN_FENCE) || MARKDOWN_BLOCK_START.test(l)
  function renderMarkdownInline(source) {
    const out = []
    let [buf, idx] = ['', 0]
    const flush = () => {
      if (buf !== '') {
        out.push(buf)
        buf = ''
      }
    }
    const paired = (open, closeTok, fn) => {
      const end = source.indexOf(closeTok, idx + open.length)
      if (end <= idx + open.length) return false
      flush()
      out.push(fn(source.slice(idx + open.length, end), end))
      idx = end + closeTok.length
      return true
    }
    while (idx < source.length) {
      const rest = source.slice(idx)
      if (
        rest.startsWith('`') &&
        paired('`', '`', (s) => codeK(`inline${out.length}`, 'mem-md-inline-code', s))
      )
        continue
      if (
        rest.startsWith('[[') &&
        paired('[[', ']]', (_s, end) =>
          codeK(`wiki${out.length}`, 'mem-md-inline-code', source.slice(idx, end + 2)),
        )
      )
        continue
      if (source[idx] === '[') {
        const link = /^\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)/u.exec(rest)
        if (link !== null) {
          flush()
          const p = {
            className: 'mem-md-link',
            key: `link${out.length}`,
            href: link[2],
            target: '_blank',
            rel: 'noreferrer noopener',
          }
          out.push(h('a', p, ...renderMarkdownInline(link[1])))
          idx += link[0].length
          continue
        }
      }
      if (
        rest.startsWith('**') &&
        paired('**', '**', (s) => h('strong', { key: `bold${out.length}` }, s))
      )
        continue
      if (source[idx] === '*' && paired('*', '*', (s) => h('em', { key: `em${out.length}` }, s)))
        continue
      buf += source[idx]
      idx += 1
    }
    flush()
    return out
  }
  function renderMarkdown(markdown) {
    const raw = typeof markdown === 'string' ? markdown : ''
    const sliced =
      raw.length > MARKDOWN_MAX_CHARS ? [...raw].slice(0, MARKDOWN_MAX_CHARS).join('') : raw
    const lines = sliced.replace(/\r\n?/gu, '\n').split('\n')
    const blocks = []
    const pushB = (tag, props, ...kids) =>
      blocks.push(h(tag, { ...props, key: `block${blocks.length}` }, ...kids))
    const listOf = (start, pattern, tag) => {
      const roots = []
      let i = start
      for (let m; i < lines.length && (m = pattern.exec(lines[i])) !== null; i += 1) {
        const it = { indent: m[1].length, content: m[2], nested: [] }
        if (it.indent >= 2 && roots.length > 0) roots[roots.length - 1].nested.push(it)
        else roots.push(it)
      }
      const render = (kids) =>
        kids.map((it, ii) =>
          li(
            `item${ii}`,
            'mem-md-item',
            ...renderMarkdownInline(it.content),
            it.nested.length === 0 ? null : cls(tag, 'mem-md-list', ...render(it.nested)),
          ),
        )
      return { next: i, children: render(roots) }
    }
    for (let idx = 0; idx < lines.length;) {
      const line = lines[idx]
      if (line.trim() === '') {
        idx += 1
        continue
      }
      if (line.startsWith(MARKDOWN_FENCE)) {
        const body = []
        for (idx += 1; idx < lines.length && !lines[idx].startsWith(MARKDOWN_FENCE); idx += 1)
          body.push(lines[idx])
        idx += 1
        pushB('pre', { className: 'mem-md-code' }, h('code', null, body.join('\n')))
        continue
      }
      const heading = /^(#{1,6})\s+(.*)$/u.exec(line)
      if (heading !== null) {
        const lvl = heading[1].length
        pushB(
          'h' + lvl,
          { className: 'mem-md-h is-h' + lvl },
          ...renderMarkdownInline(heading[2].trim()),
        )
        idx += 1
        continue
      }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/u.test(line)) {
        pushB('hr', { className: 'mem-md-hr' })
        idx += 1
        continue
      }
      if (/^>\s?/u.test(line)) {
        const body = []
        while (idx < lines.length && /^>\s?/u.test(lines[idx]))
          body.push(lines[idx++].replace(/^>\s?/u, ''))
        pushB(
          'blockquote',
          { className: 'mem-md-quote' },
          pCls('mem-md-p', ...renderMarkdownInline(body.join(' '))),
        )
        continue
      }
      const lm = /^(\s*)[-*]\s+/u.test(line)
        ? ['ul', /^(\s*)[-*]\s+(.*)$/u]
        : /^(\s*)\d+\.\s+/u.test(line)
          ? ['ol', /^(\s*)\d+\.\s+(.*)$/u]
          : null
      if (lm) {
        const list = listOf(idx, lm[1], lm[0])
        idx = list.next
        pushB(lm[0], { className: 'mem-md-list' }, ...list.children)
        continue
      }
      const body = []
      while (idx < lines.length && lines[idx].trim() !== '' && !isMarkdownBlockStart(lines[idx]))
        body.push(lines[idx++].trim())
      if (body.length === 0) body.push(lines[idx++].trim())
      pushB('p', { className: 'mem-md-p' }, ...renderMarkdownInline(body.join(' ')))
    }
    return blocks.length === 0 ? null : div('mem-md', ...blocks)
  }
  function renderSheet({
    sheet,
    busy,
    error,
    panelRef,
    confirmRef,
    cancelRef,
    onCancel,
    onConfirm,
  }) {
    const preview = sheet.preview ?? {}
    const [sheetFacts, effects, md] = [
      previewFactsOf(preview),
      previewEffectsOf(preview),
      previewMarkdownOf(preview),
    ]
    const trap = (event) => {
      if (event.key === 'Tab') {
        const order = (
          busy ? [panelRef?.current] : [cancelRef?.current, confirmRef?.current]
        ).filter(Boolean)
        if (order.length === 0) return
        event.preventDefault()
        const at = order.indexOf(event.target)
        return order[
          at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + order.length) % order.length
        ]?.focus?.()
      }
      if (event.key === 'Escape' && !busy) {
        event.preventDefault()
        onCancel()
      }
    }
    const title = String(
      preview.title ??
        MUTATION_COPY[LOCALE][sheet.mutation]?.title ??
        text('确认操作', 'Confirm action'),
    )
    const head = div(
      'mem-sheet-head',
      h('h2', { className: 'mem-sheet-title mem-display', id: 'obsidian-mem-sheet-title' }, title),
      meta(PREVIEW_TTL_HINT[LOCALE]),
    )
    const body = h(
      'div',
      { className: 'mem-sheet-body', id: 'obsidian-mem-sheet-body' },
      error ? h('p', { className: 'mem-sheet-error', role: 'alert' }, String(error)) : null,
      sheetFacts.map((f, i) =>
        divK(
          'fact' + i,
          'mem-sheet-fact',
          span('mem-label', String(f?.label ?? '')),
          span('mem-fact-value', String(f?.value ?? '')),
        ),
      ),
      md === null ? null : div('mem-sheet-markdown', renderMarkdown(md)),
      effects.length > 0
        ? ul(
            'mem-sheet-effects',
            effects.map((t, i) => h('li', { key: 'effect' + i }, String(t))),
          )
        : null,
      preview.warning ? pCls('mem-sheet-warning mem-meta', String(preview.warning)) : null,
    )
    const sheetBtn = (className, ref, label, onClick) =>
      h('button', { type: 'button', className, ref, disabled: busy, onClick }, label)
    const actions = div(
      'mem-sheet-actions',
      sheetBtn('mem-sheet-cancel', cancelRef, CANCEL[LOCALE], onCancel),
      sheetBtn(
        'mem-sheet-confirm',
        confirmRef,
        busy ? CONFIRM_BUSY[LOCALE] : String(preview.confirmLabel ?? CONFIRM_FALLBACK[LOCALE]),
        onConfirm,
      ),
    )
    const status = statusEl(
      'span',
      'mem-sr',
      busy ? CONFIRM_BUSY[LOCALE] : text('等待确认', 'Waiting for confirmation'),
    )
    const panelP = {
      className: 'mem-sheet-panel',
      ref: panelRef,
      role: 'alertdialog',
      'aria-modal': true,
      'aria-labelledby': 'obsidian-mem-sheet-title',
      'aria-describedby': 'obsidian-mem-sheet-body',
      tabIndex: -1,
      onKeyDown: trap,
    }
    return div('mem-sheet', div('mem-sheet-scrim'), h('div', panelP, head, body, actions, status))
  }
  function HealthView({ sessionId, visible, onJump, onMeta, refreshKey, AreaView, onLookup }) {
    const poll = usePanelPoll({ sessionId, action: 'health', visible, refreshKey })
    const [data, capabilities] = [poll.value, mutationsOf(poll.value)]
    const [sheet, setSheet] = React.useState(null)
    const [busy, setBusy] = React.useState(false)
    const [outcomes, setOutcomes] = React.useState({})
    const [pendingMutation, setPendingMutation] = React.useState(null)
    const [notice, setNotice] = React.useState(null)
    const [sheetError, setSheetError] = React.useState('')
    const [apiDown, setApiDown] = React.useState(false)
    const [confirmRef, cancelRef, panelRef, returnFocusRef, wasOpen, alive] = [
      React.useRef(null),
      React.useRef(null),
      React.useRef(null),
      React.useRef(null),
      React.useRef(false),
      React.useRef(true),
    ]
    React.useEffect(() => () => void (alive.current = false), [])
    useMetaSync(onMeta, data?.project ?? null, poll)
    React.useEffect(() => {
      if (sheet !== null) {
        wasOpen.current = true
        cancelRef.current?.focus?.()
      } else if (wasOpen.current) {
        wasOpen.current = false
        returnFocusRef.current?.focus?.()
      }
    }, [sheet])
    React.useEffect(() => {
      if (sheet === null || typeof document === 'undefined') return undefined
      const listen = (e) => {
        if (e.key === 'Escape' && !busy) {
          e.preventDefault()
          setSheet(null)
        }
      }
      document.addEventListener('keydown', listen)
      return () => document.removeEventListener('keydown', listen)
    }, [sheet, busy])
    const can = (name) => !apiDown && capabilities.includes(name)
    const fail = (cause) => {
      const code = typeof cause?.code === 'string' ? cause.code : ''
      const message = MUTATION_FAILURES[LOCALE][code]
      if (code === 'preview-in-progress') return setSheetError(message)
      if (message) {
        setSheet(null)
        setSheetError('')
        setNotice({ tone: 'error', text: message })
        return poll.refresh()
      }
      if (PUBLIC_CODES.includes(code) || code === '') {
        if (sheet !== null)
          return setSheetError(
            text(
              '确认接口暂不可用；可稍后重试或取消。',
              'Confirmation is temporarily unavailable; retry later or cancel.',
            ),
          )
        setApiDown(true)
        return setNotice({
          tone: 'error',
          text: text(
            '确认接口不可用；记忆面板保持只读。',
            'Confirmation is unavailable; the memory panel stays read-only.',
          ),
        })
      }
      const msg = text(
        `操作失败（${code}）：${String(cause?.message ?? '未知错误')}`,
        `Action failed (${code}): ${String(cause?.message ?? 'Unknown error')}`,
      )
      if (sheet !== null) setSheetError(msg)
      else setNotice({ tone: 'error', text: msg })
    }
    const runAction = async (pendingName, fn) => {
      if (busy) return
      setBusy(true)
      if (pendingName) setPendingMutation(pendingName)
      setSheetError('')
      try {
        await fn()
      } catch (cause) {
        if (alive.current) fail(cause)
      } finally {
        if (alive.current) {
          setBusy(false)
          if (pendingName) setPendingMutation(null)
        }
      }
    }
    const preview = (mutation, args, invoker) => {
      if (busy) return
      if (invoker?.currentTarget) returnFocusRef.current = invoker.currentTarget
      setNotice(null)
      return runAction(mutation, async () => {
        const v = await post({ sessionId, action: 'preview', mutation, args })
        if (!alive.current) return
        if (
          !v ||
          typeof v !== 'object' ||
          typeof v.token !== 'string' ||
          !v.preview ||
          typeof v.preview !== 'object'
        ) {
          setApiDown(true)
          return setNotice({
            tone: 'error',
            text: text(
              '预览格式无法识别；记忆面板保持只读。',
              'Unrecognized preview format; the memory panel stays read-only.',
            ),
          })
        }
        setSheet({ mutation, token: v.token, preview: v.preview })
      })
    }
    const confirm = () =>
      sheet === null
        ? undefined
        : runAction(null, async () => {
            const value = await post({ sessionId, action: 'confirm', token: sheet.token })
            if (!alive.current) return
            const mutation = sheet.mutation
            setSheet(null)
            if (!value || typeof value !== 'object' || value.result === undefined)
              setNotice({
                tone: 'error',
                text: text(
                  '确认返回无法识别；已刷新。',
                  'Unrecognized confirmation response; refreshed.',
                ),
              })
            else {
              setOutcomes((cur) => ({
                ...cur,
                [mutation]: { tone: 'ok', text: outcomeOf(mutation, value, data), at: Date.now() },
              }))
              setNotice(null)
            }
            poll.refresh()
          })
    const actionFor = (name, key, getArgs) => ({
      busy,
      pending: pendingMutation === name,
      result: outcomes[name] ?? null,
      [key]: can(name)
        ? (...xs) =>
            void preview(
              name,
              getArgs ? getArgs(xs[0]) : name === 'refresh-digest' ? { days: 1 } : {},
              getArgs ? xs[1] : xs[0],
            )
        : null,
    })
    const reviewResult = [outcomes['apply-proposal'], outcomes['reject-proposal']]
      .filter(Boolean)
      .sort((a, b) => b.at - a.at)[0]
    const reviewDecision = (m) => (it, inv) =>
      void preview(m, { proposalId: String(it?.proposalId ?? '') }, inv)
    const reviewActs = {
      busy,
      pending: pendingMutation,
      result: reviewResult,
      apply: can('apply-proposal') ? reviewDecision('apply-proposal') : null,
      reject: can('reject-proposal') ? reviewDecision('reject-proposal') : null,
      dismiss: can('reject-proposal') ? reviewDecision('reject-proposal') : null,
    }
    const body =
      data?.project?.state === 'context'
        ? h(ContextSummary, {
            sessionId,
            data,
            AreaView,
            onLookup,
            key: sessionId + data.project.key,
          })
        : data?.project?.state === 'unbound'
          ? h(UnboundSection, { project: data.project, onJump })
          : data !== null
            ? wrapBlocks([
                healthSummary(data),
                indexSection(data.index),
                queueSection(
                  data.queue,
                  actionFor('retry-job', 'retry', (job) => ({ jobId: String(job?.jobId ?? '') })),
                ),
                reviewSection(data.review, reviewActs),
                hotSection(data.hot, actionFor('compact-hot', 'compact')),
                data.digest
                  ? digestSection(data.digest, actionFor('refresh-digest', 'refresh'))
                  : null,
                diagnosticsSection(data.diagnostics),
              ])
            : null
    const statusBox = notice
      ? statusEl(
          'div',
          'mem-action-status' + (notice.tone === 'error' ? ' is-error' : ''),
          notice.text,
        )
      : null
    const onCancel = () => {
      if (!busy) {
        setSheet(null)
        setSheetError('')
      }
    }
    const sheetEl = sheet
      ? renderSheet({
          sheet,
          busy,
          error: sheetError,
          panelRef,
          confirmRef,
          cancelRef,
          onCancel,
          onConfirm: () => void confirm(),
        })
      : null
    return h(
      'div',
      {
        className: 'mem-ledger',
        'data-deck': data?.project?.state === 'bound' ? 'health' : undefined,
      },
      renderStatus(poll, data !== null && poll.error !== null),
      onMeta ? null : viewhead(COPY[LOCALE].healthTitle, div('mem-actions', refreshButton(poll))),
      statusBox,
      data === null && poll.error === null && poll.loading ? h(Loading, null) : null,
      body,
      data?.feedback ? div('mem-block', feedbackSection(data.feedback)) : null,
      sheetEl,
    )
  }
  return { OverviewView, SearchView, HealthView }
}
