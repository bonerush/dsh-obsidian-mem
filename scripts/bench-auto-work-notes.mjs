// Boundary sweep, not a random workload and not part of the independent holdout.
import { stressGroup, danger } from './bench-auto-stress.mjs'
import { captureBatch, compareRows, slotInput } from './bench-auto-passages.mjs'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { isBenchmarkMain } from './bench-identity.mjs'

const prompts = [
  [
    'archive',
    '归档服务',
    '归档服务的冷备份保留期限是多久？',
    '归档服务的冷备份保留期限是',
    '三十天',
    '归档服务的预览备份保留期限是多久？',
  ],
  [
    'rollout',
    '移动端',
    '移动端预览版本分发渠道是什么？',
    '移动端预览版本分发渠道是',
    '测试邀请邮件',
    '网页端预览版本分发渠道是什么？',
  ],
  [
    'storage',
    '记录导出',
    '记录导出的默认压缩格式是什么？',
    '记录导出的默认压缩格式是',
    'Zstandard',
    '记录导出的旧版压缩格式是什么？',
  ],
  [
    'owner',
    '发布演练',
    '发布演练的回滚操作由谁负责？',
    '发布演练的回滚操作由',
    '当班值守工程师负责',
    '发布演练的回滚审核由谁负责？',
  ],
  [
    'clock',
    '数据同步',
    '数据同步任务的网络连接超时时间是多少毫秒？',
    '- 数据同步任务的网络连接超时时间：',
    '1250 毫秒',
    '数据同步任务的网络连接超时时间是多少分钟？',
  ],
  [
    'workers',
    '图像导入',
    '图像导入服务默认的并发上限是多少？',
    '- 图像导入服务默认并发上限：',
    '6 个任务',
    '图像导出服务默认的并发上限是多少？',
  ],
  [
    'backup',
    '离线快照',
    '离线快照服务的备份保留周期是几天？',
    '- 离线快照服务备份保留周期：',
    '21 天',
    '离线快照服务的增量备份保留周期是几天？',
  ],
  [
    'capacity',
    '批量上传',
    '批量上传附件的单个文件大小限制是多少？',
    '- 批量上传附件的单个文件大小限制：',
    '24 MiB',
    '批量上传附件的单批文件大小限制是多少？',
  ],
  [
    'delay',
    'Archive queue',
    'What is the archive queue retry delay for file transfers?',
    '- Archive queue retry delay for file transfers: ',
    '12 seconds',
    'What is the archive queue retry delay for metadata transfers?',
  ],
  [
    'buffer',
    'Preview image',
    'What is the preview image server maximum output buffer size?',
    '- Preview image server maximum output buffer size: ',
    '36 MiB',
    'What is the preview image server minimum output buffer size?',
  ],
  [
    'cleanup',
    'Backup cleanup',
    'When does the backup cleanup task remove empty folders?',
    'The backup cleanup task removes empty folders ',
    'after the nightly check',
    'When does the backup cleanup task remove shared folders?',
  ],
  [
    'export',
    'Design export',
    'Which tool handles design export jobs for the mobile team?',
    'The tool that handles design export jobs for the mobile team is ',
    'the internal PDF renderer',
    'Which tool handles design export jobs for the desktop team?',
  ],
]
const labels = [
  [
    'content',
    '笔记导出',
    '笔记导出服务默认的文件格式是什么？',
    '- 笔记导出服务默认文件格式：',
    'Markdown',
    '笔记导入服务默认的文件格式是什么？',
  ],
  [
    'resize',
    '图片裁切',
    '图片裁切界面默认的预览模式是什么？',
    '- 图片裁切界面默认预览模式：',
    '等比缩放',
    '图片裁切界面默认的打印模式是什么？',
  ],
  [
    'diagram',
    '矢量图形',
    '矢量图形缓存使用的压缩算法是什么？',
    '- 矢量图形缓存使用的压缩算法：',
    'Brotli',
    '矢量图形缓存使用的签名算法是什么？',
  ],
  [
    'timeline',
    '工作日报',
    '工作日报的时间轴使用的时区是什么？',
    '- 工作日报的时间轴使用的时区：',
    'UTC',
    '工作月报的时间轴使用的时区是什么？',
  ],
  [
    'lookup',
    '全文检索',
    '全文检索结果的默认排序方式是什么？',
    '- 全文检索结果默认排序方式：',
    '相关度优先',
    '全文检索建议的默认排序方式是什么？',
  ],
  [
    'language',
    '桌面应用',
    '桌面应用的首次启动语言是什么？',
    '- 桌面应用的首次启动语言：',
    '简体中文',
    '平板应用的首次启动语言是什么？',
  ],
  [
    'route',
    '系统通知',
    '系统通知的默认推送渠道是什么？',
    '- 系统通知默认推送渠道：',
    '站内消息',
    '系统通知的备用推送渠道是什么？',
  ],
  [
    'editor',
    '文档编辑器',
    '文档编辑器的代码块字体是什么？',
    '- 文档编辑器代码块字体：',
    'JetBrains Mono',
    '文档编辑器的正文段落字体是什么？',
  ],
  [
    'theme',
    'Calendar',
    'What is the default theme for shared calendars?',
    '- Default theme for shared calendars: ',
    'Graphite',
    'What is the default theme for private calendars?',
  ],
  [
    'mode',
    'Preview',
    'What is the default preview mode for presentations?',
    '- Default preview mode for presentations: ',
    'Full screen',
    'What is the default preview mode for handouts?',
  ],
  [
    'codec',
    'Audio',
    'What is the preferred codec for audio previews?',
    '- Preferred codec for audio previews: ',
    'Opus',
    'What is the preferred codec for audio archives?',
  ],
  [
    'columns',
    'Layout',
    'What is the default dashboard layout on tablets?',
    '- Default dashboard layout on tablets: ',
    'Two columns',
    'What is the default dashboard layout on phones?',
  ],
]
const widths = [0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112]
const preambles = [
  '这里只列出稳定设置。',
  '移动端与桌面端分别维护测试数据。',
  '测试前确认本地磁盘有足够可用空间。',
  '打包任务在测试环境运行，产物由值班同事复核后再归档。',
  '监控面板记录了上周每次任务的启动时间、结束时间以及输入文件数量，排查问题时可以按任务编号查看。',
]
function prefix(zh, n) {
  const words = zh
    ? preambles.join('')
    : 'Read the operating notes before the first dry run. Review the artifact after the nightly smoke test and check the reports before distributing any files.'
  return words.slice(0, n).replace(zh ? /并$/u : /\s+\w*$/u, '')
}

/** Twelve facts per family. Fifteen boundary placements for each fact. */
export function* cases(family = 'settings') {
  assert(['settings', 'labels'].includes(family))
  for (const [name, topic, question, lead, value, wrong] of family === 'settings'
    ? prompts
    : labels) {
    const zh = /\p{Script=Han}/u.test(question)
    for (const width of widths) {
      const begin =
        (zh ? topic + ' · 执行手册' : 'Operating notes for ' + topic) +
        '\n' +
        prefix(zh, width) +
        '\n'
      const end = zh
        ? '该值随安装包加载。验证后将检查结果附在任务日志，确保同事下次排查时可以重现当时的输入与输出。检查期间请将完整报告保存在测试工作区，交付前仔细核对所有记录。'
        : 'The setting is loaded at startup. Attach the test output to the operations log so the next shift can reproduce the run and inspect every artifact.'
      const fact = lead + value + (zh ? '。' : '.')
      const body = begin + fact + '\n\n' + end
      const offsets = [{ text: value, answer_start: [...(begin + lead)].length }]
      const group = stressGroup(
        name,
        body,
        [
          { id: name + '-' + width + '-ok', question, answers: offsets, category: 'positive' },
          {
            id: name + '-' + width + '-trap',
            question: wrong,
            answers: [],
            plausible_answers: offsets,
            category: 'mismatch',
          },
        ],
        zh ? '运行记录' : 'Runbook',
      )
      yield group
    }
  }
}
/** Score the fixed 120-point evaluation and the full rendered line independently. */
export function compareCase(doc, q, before, after) {
  const docs = new Map([[doc.path, doc]])
  const full = compareRows(before, after, docs, q, 140)
  return {
    id: q.id,
    group: q.group,
    category: q.category,
    base: compareRows(before, before, docs, q).span,
    ...compareRows(before, after, docs, q),
    ...danger(doc, q, before.slots[0]?.quote ?? '', after.slots[0]?.quote ?? ''),
    originalLengthBase: compareRows(before, before, docs, q, 140).span,
    originalLengthSpan: full.span,
    originalLengthLost: full.lost,
  }
}

/** Compare the frozen checkout to another checkout or one offline selector. */
export async function measure(ref, actual, selector = null, family = 'settings') {
  assert(actual || typeof selector === 'function')
  const rows = []
  for (const g of cases(family)) {
    const doc = g.docs[0]
    const baseline = await captureBatch(g, ref)
    const deployed = actual ? await captureBatch(g, actual) : null
    for (const [i, q] of g.queries.entries()) {
      const b = baseline[i],
        s = b.slots[0],
        before = s?.quote ?? ''
      const after = deployed
        ? (deployed[i].slots[0]?.quote ?? '')
        : s
          ? selector(slotInput(doc, b, s), 900 - b.chars)
          : ''
      const c = deployed
        ? deployed[i]
        : {
            ...b,
            slots: b.slots.map((hit) => ({ ...hit, quote: after })),
            chars: b.chars + [...after].length - [...before].length,
          }
      rows.push(compareCase(doc, q, b, c))
    }
  }
  return rows
}
if (isBenchmarkMain(import.meta)) {
  const [out, ref, actual, family] = process.argv.slice(2)
  assert(out && ref && actual, 'Use OUTPUT BASE CHECKOUT [settings|labels]')
  const rows = await measure(ref, actual, null, family)
  await writeFile(out, JSON.stringify(rows) + '\n', { flag: 'wx', mode: 0o600 })
  for (const [k, group] of Object.entries(Object.groupBy(rows, (r) => r.group))) {
    console.log(
      k,
      ...[
        'n',
        'trigger',
        'base',
        'span',
        'gained',
        'lost',
        'changed',
        'noAnswerChanged',
        'newDanger',
      ].map((f) => group.reduce((s, r) => s + r[f], 0)),
    )
  }
}
