// Dialog copy leaf for the panel's confirmation sheets (zh source + en translation).
const quantity = (n, one, many) => n + ' ' + (n === 1 ? one : many)

const ZH_KINDS = Object.freeze({
  supersede: '取代',
  'create-separate': '另建新笔记',
  'near-duplicate': '近似重复',
  'missing-provenance': '缺少来源',
  'dead-wikilink': '死链接',
  'expired-review': '复审过期',
})
const EN_KINDS = Object.freeze({
  supersede: 'Replace',
  'create-separate': 'New note',
  'near-duplicate': 'Near duplicate',
  'missing-provenance': 'Missing provenance',
  'dead-wikilink': 'Dead link',
  'expired-review': 'Expired review',
})
const EN_SECTION_LABELS = Object.freeze({
  强约束: 'Strong constraints',
  进行中: 'In progress',
  已完成: 'Completed',
})

const ZH = {
  retry: {
    title: '重新排队失败任务',
    confirmLabel: '重新排队',
    labels: {
      job: '任务',
      project: '项目',
      state: '状态',
      attempts: '尝试',
      failedAt: '失败于',
      error: '错误',
    },
    unknown: '—',
    effects: ['该任务重新进入队列', '尝试次数清零', '是否立刻运行取决于宿主'],
    warning:
      'DSH 会尝试立即唤醒队列 worker 执行该任务；Codex 只重新排队，需要等下一次启动才能运行。',
  },
  hot: {
    title: '整理热层',
    confirmLabel: '整理热层',
    labels: { used: '使用', trigger: '触发线', movable: '可搬出', archivable: '可归档' },
    sectionLabel: (name) => name,
    usedValue: (used, capacity) => `${used} / ${capacity} 码点`,
    triggerValue: (trigger) => `${trigger} 码点`,
    sectionValue: (entries, pointers, movable) =>
      `${entries} 完整条目，${pointers} 指针，可搬出 ${movable}`,
    effectsBelow: ['只折叠 已完成 的旧式逐条指针行', '不会搬出条目，归档与各分区保持不变'],
    effectsAbove: (movable) => [
      '把已终止的 已完成/进行中 条目移入归档',
      '折叠 已完成 的指针行',
      `本次最多搬出 ${movable} 条`,
    ],
    warningBelow: (used, trigger) =>
      `热层暂未超过触发线（${used} / ${trigger} 码点）：本次整理不会搬出任何条目。`,
  },
  digest: {
    title: '发布项目摘要',
    confirmLabel: '写入摘要',
    labels: {
      target: '目标',
      project: '项目',
      window: '窗口',
      created: '新建',
      updated: '更新',
      checked: '检查来源',
    },
    windowValue: (days) => `最近 ${days} 天`,
    effects: (relativeDir) => [
      '按窗口重新采集来源并渲染摘要',
      `写入 ${relativeDir}_meta/digest.md`,
      '内容不变时不写文件',
    ],
    warning: (reasons) =>
      `采集不完整：${reasons.length === 0 ? '部分来源未读取' : reasons.join('、')}；摘要只覆盖已检查的来源。`,
  },
  proposal: {
    labels: { kind: '类型', state: '状态', reason: '理由', sources: '来源', target: '目标' },
    states: { pending: '待审阅', applied: '已批准', rejected: '已拒绝', retired: '已退役' },
    kindLabel: (kind) => ZH_KINDS[kind] ?? kind,
    unknown: '—',
    fallbackTitle: '待审阅记忆',
    meta: (kind, state, createdAt) => `类型：${kind} · 状态：${state} · 创建于：${createdAt}`,
    reasonPrefix: '理由：',
    bodyHeading: '候选正文',
    sourcesHeading: '来源',
    effectHeading: '影响',
    noSources: '（没有记录来源）',
    matchMark: '✔',
    missMark: '✘',
    sourceMatch: '匹配',
    sourceMissing: '已变或缺失',
    sourceSummary: (matched, total) => `${total} 个来源，其中 ${matched} 个匹配`,
    moreSources: (extra) => `还有 ${extra} 个来源`,
    supersedeEffects: (target) =>
      target === null
        ? ['目标笔记的状态会改为 superseded', '候选作为新笔记写入 vault']
        : [
            `目标笔记 ${target.path} 的状态从 ${target.status} 改为 superseded`,
            '候选作为新笔记写入 vault，旧笔记正文保留',
          ],
    createEffects: ['候选作为一篇独立的新笔记写入 vault', '不改动任何已有笔记'],
    rejectEffects: ['只把候补记录标记为已拒绝', '不写入、不修改任何笔记'],
    reviewOnlyEffect: '只读发现只是证据：确认只更新候补记录，不写入任何笔记。',
    targetExcerptHeading: '目标笔记当前正文摘录',
    truncatedMarker: '…（已截断）',
    supersedeWarning: (target) =>
      target === null
        ? '批准会把目标笔记的状态改为 superseded。'
        : `批准会把目标笔记 ${target.path} 的状态从 ${target.status} 改为 superseded，并写入一篇新笔记。`,
    footer: {
      apply:
        '确认是唯一写入点：批准会写入候选并更新候补记录；拒绝只会更新候补记录。预览不写入任何内容。',
      reject: '确认是唯一写入点：拒绝只会更新候补记录；批准才会写入候选。预览不写入任何内容。',
      reviewOnly:
        '只读发现只能拒绝：确认只把候补记录标记为已拒绝，不写入任何笔记。预览不写入任何内容。',
    },
  },
  applyProposal: {
    title: '批准候补记忆',
    confirmLabel: '批准',
    reviewOnlyNote: '只读发现没有可执行的写入，只能拒绝。',
  },
  rejectProposal: { title: '拒绝候补记忆', confirmLabel: '拒绝' },
}

const EN = {
  retry: {
    title: 'Retry failed job',
    confirmLabel: 'Retry',
    labels: {
      job: 'Job',
      project: 'Project',
      state: 'Status',
      attempts: 'Attempts',
      failedAt: 'Failed at',
      error: 'Error',
    },
    unknown: '—',
    effects: [
      'The job re-enters the queue',
      'Attempts reset to zero',
      'Whether it runs immediately depends on the host',
    ],
    warning:
      'DSH tries to wake its queue worker immediately; Codex only requeues the job, so it runs at the next start.',
  },
  hot: {
    title: 'Compact hot zone',
    confirmLabel: 'Compact',
    labels: { used: 'Used', trigger: 'Trigger', movable: 'Movable', archivable: 'Archivable' },
    sectionLabel: (name) => EN_SECTION_LABELS[name] ?? name,
    usedValue: (used, capacity) => `${used} / ${capacity} code points`,
    triggerValue: (trigger) => `${trigger} code points`,
    sectionValue: (entries, pointers, movable) =>
      `${quantity(entries, 'complete entry', 'complete entries')}, ${quantity(pointers, 'pointer', 'pointers')}, ${movable} movable`,
    effectsBelow: [
      'Only folds legacy per-entry pointer lines in Completed',
      'No entries are archived; the archive and sections stay as they are',
    ],
    effectsAbove: (movable) => [
      'Moves terminated Completed/In progress entries into the archive',
      'Folds pointer lines in Completed',
      `Moves at most ${quantity(movable, 'entry', 'entries')} this time`,
    ],
    warningBelow: (used, trigger) =>
      `The hot zone is below its trigger (${used} / ${trigger} code points): this compact moves no entries.`,
  },
  digest: {
    title: 'Publish project digest',
    confirmLabel: 'Write digest',
    labels: {
      target: 'Target',
      project: 'Project',
      window: 'Window',
      created: 'Created',
      updated: 'Updated',
      checked: 'Sources checked',
    },
    windowValue: (days) => (days === 1 ? 'Last day' : `Last ${days} days`),
    effects: (relativeDir) => [
      'Re-collect and render the digest for the window',
      `Writes ${relativeDir}_meta/digest.md`,
      'No file is written when the content is unchanged',
    ],
    warning: (reasons) =>
      `Collection was incomplete: ${reasons.length === 0 ? 'some sources could not be read' : reasons.join(', ')}; the digest covers only the sources that were checked.`,
  },
  proposal: {
    labels: {
      kind: 'Kind',
      state: 'State',
      reason: 'Reason',
      sources: 'Sources',
      target: 'Target',
    },
    states: { pending: 'pending', applied: 'applied', rejected: 'rejected', retired: 'retired' },
    kindLabel: (kind) => EN_KINDS[kind] ?? kind,
    unknown: '—',
    fallbackTitle: 'Memory waiting for review',
    meta: (kind, state, createdAt) => `Kind: ${kind} · State: ${state} · Created: ${createdAt}`,
    reasonPrefix: 'Reason: ',
    bodyHeading: 'Candidate body',
    sourcesHeading: 'Sources',
    effectHeading: 'Effect',
    noSources: '(no recorded sources)',
    matchMark: '✔',
    missMark: '✘',
    sourceMatch: 'matches',
    sourceMissing: 'changed or missing',
    sourceSummary: (matched, total) =>
      `${quantity(total, 'source', 'sources')}, ${matched} matching`,
    moreSources: (extra) => quantity(extra, 'more source', 'more sources'),
    supersedeEffects: (target) =>
      target === null
        ? ['The target note changes state to superseded', 'The candidate is written as a new note']
        : [
            `The target note ${target.path} changes state from ${target.status} to superseded`,
            'The candidate is written as a new note; the old body is kept',
          ],
    createEffects: [
      'The candidate is written as a separate new note',
      'No existing note is changed',
    ],
    rejectEffects: [
      'Only the candidate record is marked rejected',
      'No note is written or changed',
    ],
    reviewOnlyEffect:
      'A read-only finding is evidence: confirming only updates the candidate record and writes no note.',
    targetExcerptHeading: 'Current target body excerpt',
    truncatedMarker: '… (truncated)',
    supersedeWarning: (target) =>
      target === null
        ? 'Approving changes the target note state to superseded.'
        : `Approving changes the target note ${target.path} from ${target.status} to superseded and writes one new note.`,
    footer: {
      apply:
        'Confirm is the only write: approving writes the candidate and updates its record; rejecting only updates the record. The preview writes nothing.',
      reject:
        'Confirm is the only write: rejecting only updates the candidate record; approving is what writes the candidate. The preview writes nothing.',
      reviewOnly:
        'A read-only finding can only be rejected: confirming only marks its record rejected and writes no note. The preview writes nothing.',
    },
  },
  applyProposal: {
    title: 'Approve candidate memory',
    confirmLabel: 'Approve',
    reviewOnlyNote: 'A read-only finding has no operation to apply, so it can only be rejected.',
  },
  rejectProposal: { title: 'Reject candidate memory', confirmLabel: 'Reject' },
}

/**
 * The catalog for one resolved locale.
 *
 * @param {string} [locale] - `zh` or `en`.
 * @returns {object} that locale's dialog catalog.
 */
export function dialogCopy(locale) {
  return locale === 'en' ? EN : ZH
}
