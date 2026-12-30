// A bilingual, finite sample graph. Never populated from a developer's vault.
const topics = [
  [
    'decision',
    'Decisions',
    'Agent 主动记忆|保存范围|决策依据|保留原始笔记|工作区归属|幂等写入|关闭自动采集|合并相同事实|确认后归档|默认私密|恢复上下文',
    'Agent memory|Save scope|Decision evidence|Preserve originals|Workspace identity|Idempotent writes|Pause capture|Merge matching facts|Review before archive|Private by default|Restore context',
    '保留可复用的项目决策、已经验证的踩坑和明确表达的长期偏好。保存前先查重，写入后凭回执核对记录。',
    'Keep reusable decisions, verified pitfalls and stated preferences. Search first, then check the receipt after saving.',
    '记录决策前，先核对依据、适用的工作区和影响范围。保留原始记录，便于以后追溯。',
    'Check the evidence and scope of a decision. Keep the original record so it remains possible to retrace the choice.',
  ],
  [
    'doc',
    'Docs',
    '混合检索|向量排序|词法索引|搜索结果重排|Markdown 分块|SQLite 查询|标题匹配|索引更新|原文定位|关联得分|图谱传播|召回评估',
    'Hybrid retrieval|Vector ranking|Lexical index|Reranking|Markdown chunks|SQLite queries|Title matching|Index updates|Source anchors|Link scores|Graph propagation|Recall evaluation',
    '先用关键词和语义向量各自找出候选，再合并结果。保留笔记的来源和标题，以便回到原文。',
    'Combine lexical and semantic candidates, preserving the source and heading for each result.',
    '固定同一批笔记和问题，核对命中顺序、来源与引用片段。记录首次查询和再次检索时的差别。',
    'Replay the same questions and notes, checking order, provenance and excerpts on first and later searches.',
  ],
  [
    'gotcha',
    'Pitfalls',
    '会话恢复|工作区未核验|长工具输出|工程目录移动|旧进程残留|缓存失效|重复回执|跨项目同名|分段记录|首次建索引',
    'Session recovery|Unverified folder|Long tool output|Moved repository|Stale process|Invalid cache|Receipt replay|Matching titles|Rollout segments|First indexing',
    '恢复会话后先核对最新活动分段和当前项目。工作目录证据不足时，暂停写入，避免将事实存到错误位置。',
    'Check the active session segment and current project before writing. Pause if the working directory cannot be verified.',
    '在隔离环境里复现，保存错误前后的工作区证据。确认修复后，再核对原笔记是否保持不变。',
    'Reproduce in an isolated environment and compare workspace evidence before and after. Confirm the original note is intact.',
  ],
  [
    'convention',
    'Conventions',
    '项目约定|中英文同步|图标规范|字体层级|链接名称|分支管理|发布前检查|评审清单|标题格式|键盘导航|隐私边界',
    'Project conventions|Paired translations|Icon style|Type scale|Link names|Branches|Release checks|Review list|Title format|Key navigation|Privacy scope',
    '界面改动应同时核对中英文显示、键盘操作和窄窗口布局。既有入口维持原来的工作方式。',
    'Review both languages, keyboard interaction and narrow widths. Preserve the behavior of the original entry point.',
    '将可重复的团队约定写清楚，标注适用范围，并在下一次修改时核对它是否仍然有效。',
    'Document recurring team practices with their scope, then recheck that they still apply before the next edit.',
  ],
  [
    'method',
    'Methods',
    '性能验证|基准快照|独立进程|样本配对|内存峰值|磁盘分配|压缩体积|输入校验|编译速度|耗时分解|回放脚本',
    'Performance tests|Baseline snapshot|Fresh processes|Paired samples|Peak memory|Disk allocation|Compressed size|Input validation|Build speed|Phase timing|Replay scripts',
    '用相同内容和设备轮换运行两个构建。分别记录工具延迟、物理内存、安装空间以及新增笔记的占用。',
    'Alternate the two builds on identical inputs and hardware. Compare latency, physical memory, installation and new note storage separately.',
    '先确认两个版本返回相同结果，再记录耗时。预热、索引重建和正常查询分别统计。',
    'Check equivalent outputs before measuring. Report warmup, indexing and regular requests separately.',
  ],
]

/** Fixed, illustrative links for the standalone offline view only. */
export function sample(english) {
  const nodes = [],
    edges = []
  function edge(source, target) {
    edges.push({ source, target })
  }
  for (const [k, topic] of topics.entries()) {
    const [type, folder] = topic
    const items = topic[english ? 3 : 2].split('|')
    for (const [i, title] of items.entries()) {
      const id = k + '-' + i,
        summary = topic[(i ? 6 : 4) + (english ? 1 : 0)]
      nodes.push({
        id,
        title,
        type,
        path: folder + '/' + title + '.md',
        status: type === 'decision' ? 'accepted' : 'active',
        tags: [items[0], english ? 'Example' : '示例'],
        snippet: i ? title + (english ? '. ' : '。') + summary : summary,
      })
      if (i) edge(id, k + '-' + (i < 7 ? 0 : i - 6))
      if (i > 1 && i % 3 !== 0) edge(id, k + '-' + (i - 1))
    }
    if (k) edge('0-0', k + '-0')
  }
  for (const [a, b] of [
    ['0-1', '3-10'],
    ['0-4', '2-1'],
    ['0-5', '2-6'],
    ['0-3', '1-8'],
    ['0-6', '3-7'],
    ['0-7', '1-2'],
    ['0-2', '4-7'],
    ['0-8', '4-1'],
    ['1-1', '4-2'],
    ['1-7', '2-9'],
    ['1-5', '2-0'],
    ['1-11', '4-3'],
    ['2-8', '3-6'],
    ['2-4', '3-0'],
    ['3-2', '4-5'],
    ['3-3', '4-0'],
  ])
    edge(a, b)
  return { nodes, edges }
}
