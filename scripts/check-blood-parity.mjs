#!/usr/bin/env node
// Optional differential test for a checkout with the original V4 in its
// history. The reference is immutable. Never import a moving branch, a user
// supplied checkout or an installed plugin. Ordinary CI also works shallow.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const base = '803c4018aa4c8a38d736da5f44132ecbd7b8eec9'
const panelBase = 'b9242db78f84c2196fdfb474dc4bc58f1b7c2519'
const root = resolve(import.meta.dirname, '..')
const git = (...args) =>
  execFileSync('git', ['--no-replace-objects', ...args], { cwd: root, maxBuffer: 16 * 1024 * 1024 })
const ui = [
  'lib/memory-*.js',
  ':(exclude)lib/memory-style.js',
  ':(exclude)lib/memory-panel.js',
  'lib/graph-renderer.js',
  'lib/graph-worker.js',
  'lib/graph-palette.js',
  'lib/graph-settings.js',
  'lib/graph-recall.js',
  'lib/graph-links.js',
  'lib/locale.js',
  'lib/panel-copy.js',
  'client/graph-worker.js',
  'adapters/panel-shell.mjs',
  'codex/panel.mjs',
  'antigravity/mcp-app.mjs',
  'assets/memory-graph-en.png',
  'assets/memory-graph-zh.png',
]
// Pin each reviewed blob AND verify every byte outside the settings
// sections and the two Health insertions against the immutable panel.
const reviewedUi = [
  [
    'lib/memory-panel.js',
    'b69a89f13ecb603b0e4282f1f657b2bf4ee8d015',
    [
      [
        "          span('mem-bar-value', formatCount(r.n)),\n        ),\n      ),\n    )\n  }\n",
        '  function healthSummary(data) {',
      ],
      [
        '      data === null && poll.error === null && poll.loading ? h(Loading, null) : null,\n      body,\n',
        '      sheetEl,',
      ],
    ],
  ],
  [
    'lib/client.js',
    '1f56c3f01d41855c6be91f58ba74d2618a795543',
    [['    const SETTINGS_GROUPS =', "      inject: ['betterSidebar']"]],
  ],
  [
    'lib/memory-style.js',
    '05fb51afcd7a4cb8d024ceb87a9cae67ffdd7fdf',
    [
      [
        '.mem-options .option-field :is(input,select,textarea,button)',
        '@container options (max-width:560px)',
      ],
    ],
  ],
  [
    'adapters/panel.css',
    '4365b01bcdd25a88ccae4dd212ebc16412bfa54a',
    [
      ['.settings-page > .mem-options,', '.settings-page :focus-visible'],
      ['@media (max-width: 850px) {', '  .settings-page {'],
    ],
  ],
  [
    'codex/panel-browser.mjs',
    '161f97315d81be5828ec96a3ffcbd0086d9c0c1b',
    [
      ['      const h = React.createElement', '      function App()'],
      ['          showSettings\n', '      window.ReactDOM.createRoot'],
    ],
  ],
]

function checkReviewedUi() {
  for (const [file, hash, regions] of reviewedUi) {
    assert.equal(git('diff', '--summary', panelBase, '--', file).length, 0)
    assert.equal(
      git('hash-object', '--no-filters', file).toString().trim(),
      hash,
      'Unreviewed change to ' + file,
    )
    const outside = (text, reference = false) => {
      let from = 0
      const blocks = []
      for (const [start, end] of regions) {
        const left = text.indexOf(start, from)
        const right = text.indexOf(end, left + start.length)
        assert.ok(left >= from && right > left, 'Missing reviewed boundary in ' + file)
        if (file === 'lib/memory-panel.js' && reference)
          assert.equal(right, left + start.length, 'Health must be a pure insertion')
        blocks.push(text.slice(from, left + start.length))
        from = right
      }
      return blocks.concat(text.slice(from))
    }
    const current = outside(readFileSync(join(root, file), 'utf8'))
    assert.deepEqual(
      current,
      outside(git('show', panelBase + ':' + file).toString('utf8'), true),
      file,
    )
    if (file !== 'lib/client.js')
      assert.deepEqual(
        current,
        outside(git('show', base + ':' + file).toString('utf8'), true),
        file,
      )
  }
}
const originalPanel = [
  'lib/memory-charts.js',
  'lib/memory-explore.js',
  'lib/panel-copy.js',
  'lib/graph-recall.js',
  'adapters/panel-shell.mjs',
  'codex/panel.mjs',
  'antigravity/mcp-app.mjs',
]

function dashboardCss(source) {
  const start = '/* panel-css:start */'
  const end = '/* panel-css:end */'
  const from = source.indexOf(start)
  const to = source.indexOf(end)
  assert(from >= 0 && to > from + start.length, 'Missing dashboard styles')
  return source.slice(from + start.length, to)
}

const modules = [
  'graph-ppr',
  'hybrid-search',
  'retrieval-rank',
  'routing',
  'recall-policy',
  'recall-resolve',
  'recall-evidence',
  'context-rank',
  'search',
  'brief-text',
  'markdown-sections',
  'hot-delivery',
  'convention-rotation',
  'session-planner',
  'hot-archive',
  'recall-state',
  'appraisal',
  'distill',
  'curation-view',
  'digest',
  'graph-data',
  'naming',
  'note-health',
]
async function load(directory) {
  const result = {}
  for (const file of modules)
    Object.assign(result, await import(pathToFileURL(join(directory, 'lib', file + '.js'))))
  return result
}

// Use V4's independent section parser to establish which bullets in the
// generated fixture are visible. A synthetic heading preserves each line
// number while letting that parser decide comment and fence membership.
// V4's original list formatter still supplies the required labels and text.
function visibleProfile(original, body) {
  const lines = body.split(/\r?\n/u)
  const marked = lines.map((line) => (/^[-+*]\s/u.test(line) ? '# Candidate' : line))
  return original
    .extractMarkdownSections(marked.join('\n'))
    .filter((part) => part.heading !== null)
    .map(({ fromLine, level, heading }) => {
      const line = lines[fromLine - 1]
      return /^[-+*]\s/u.test(line) ? line : '#'.repeat(level) + ' ' + heading
    })
    .join('\n')
}

let count = 0,
  visibilityChanges = 0
function suite(original, trial) {
  let seed = 617919
  const sample = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const integer = (n) => Math.floor(n * sample())
  const pick = (values) => values[integer(values.length)]
  const list = (n, fn) => Array.from({ length: n }, (_, i) => fn(i))
  function compare(name, ...args) {
    const copies = structuredClone(args)
    const before = original[name](...args)
    const after = trial[name](...copies)
    assert.deepEqual(after, before, name + ' result at case ' + count)
    // Scoring can mark a full-text hit as title evidence, a caller-visible
    // side effect that a comparison of the returned subset alone can miss.
    assert.deepEqual(copies, args, name + ' input at case ' + count)
    count++
    return before
  }
  const flags = ['tools', 'guide', 'skill', 'startup', 'prompt', 'disabled', 'refused']
  for (const host of ['codex', 'antigravity', 'dsh'])
    for (const model of ['gpt-6.3-astra', 'other'])
      for (const capable of [undefined, false, true])
        for (const override of [undefined, 'automatic', 'assisted', 'autonomous'])
          for (let mask = 0; mask < 2 ** flags.length; mask++) {
            const facts = { host, model, capable, override }
            flags.forEach((name, i) => {
              facts[name] = !!(mask & (1 << i))
            })
            compare('chooseRecall', facts)
          }

  const words = [
    '发布',
    '天气',
    '明天',
    '首选',
    '条目',
    '目录',
    '检查',
    'Atlas',
    'RFC',
    'API',
    'guide',
    'workspace',
    'code',
    'VPN',
    'next step',
    '进度',
    'todo',
    '𠮷',
    '🧭',
    '﨑',
  ]
  const phrase = () => list(integer(6) + 1, () => pick(words)).join(pick([' ', ' ', '', '-', '\t']))
  const markdown = [
    '# Header',
    '## 目录',
    '## 条目',
    '### 日程',
    '[[]]',
    '- [[folder/index|Home]]',
    '- incomplete [[',
    '- title',
    '<!-- hidden -->',
    '<!--',
    '--> ## Head',
    '~~~',
    '```log',
    '```',
    '%%',
    '\uFEFF',
    '𠮷'.repeat(550),
  ]
  const vector = () => list(8, () => sample() - 0.5)
  const archivePath = 'Projects/test/Docs/archive.md'
  for (let n = 0; n < 250; n++) {
    const query = phrase()
    const paths = list(2 + integer(20), (i) => 'Projects/test/Docs/' + phrase() + i + '.md')
    const hits = paths.map((path, i) => ({
      path,
      title: pick([query, phrase(), 'Atlas API']),
      snippet: phrase() + ' ' + phrase(),
      hash: String(i),
      status: pick(['active', 'accepted', 'active', 'superseded']),
      type: pick(['decision', 'gotcha', 'doc']),
      projectId: 'test',
      signals: {
        semanticScore: pick([sample(), 0.55, 0.65, 0.92, undefined]),
        rerankScore: sample(),
        hybridRank: i + 1,
        tokenHits: integer(9),
        verifiedSource: !!integer(2),
        context: 'here',
        titleExact: sample() < 0.1,
        titleContains: sample() < 0.05,
        phraseContains: sample() < 0.14,
        evidence: { digest: pick(['one', 'two']) },
      },
    }))
    const lexicalTop = compare('specificMatches', hits, query, !!integer(2))
    const graphRows = hits.map((hit, i) => ({
      ...hit,
      id: 'n' + i,
      project: i % 3 === 0 ? 'other' : 'test',
    }))
    const graphLinks = graphRows.flatMap((row, i) => [
      { src_id: row.id, target: graphRows[(i + 1) % graphRows.length].path },
      { src_id: row.id, target: row.path },
      { src_id: row.id, target: 'missing-' + (i % 3) },
      { src_id: row.id, target: 'missing-' + (i % 3) },
    ])
    compare('projectGraph', graphRows, graphLinks, {
      scope: n % 2 ? 'project' : 'all',
      projectId: 'test',
      limit: n % 3 ? 6 : null,
    })
    compare('weakLeadOf', hits)
    compare(
      'selectEvidence',
      hits,
      6,
      { plain: query, anchor: query, detail: true, prior: !!integer(2) },
      pick(paths),
    )
    compare(
      'resolveSubject',
      { label: pick(hits).title, question: query, quoting: !!integer(2) },
      hits.map((hit, i) => ({ hit, topic: i })),
      hits,
    )
    compare('rankExcerpts', hits, query)
    const nodes = hits.map(({ path, status }, i) => ({ path, status, nodeId: String(i) }))
    const links = paths.map(() => ({ srcId: pick(nodes).nodeId, targetId: pick(nodes).nodeId }))
    const tags = nodes.map(({ nodeId }) => ({ noteId: nodeId, tag: 't' + integer(4) }))
    const denseTop = paths
      .map((path) => ({ path, score: sample() }))
      .sort((a, b) => b.score - a.score)
    const pprTop = compare('personalizedPageRank', {
      snapshot: { nodes, links, tags },
      lexicalTop,
      denseTop,
      includeHistory: !!integer(2),
    })
    compare('fuseHybridChannels', {
      lexicalTop,
      denseTop,
      pprTop,
      rerankTop: paths.map((id) => ({ id, score: sample() })),
    })
    compare('hybridSearch', { lexicalTop, denseTop, limit: 6 })
    compare(
      'cosineMaxChunkTopK',
      vector(),
      new Map(paths.map((p) => [p, vector()])),
      new Map(paths.map((p) => [p, [{ sectionId: p, vector: vector() }]])),
    )
    compare('reciprocalRankFusion', [paths, [...paths].reverse(), lexicalTop.map((h) => h.path)])
    compare('rankSparse', { query, records: paths.map((key) => ({ key, text: phrase() })) })
    const body = list(12, () => pick([...markdown, phrase()])).join(n % 2 ? '\r\n' : '\n')
    compare('chunkNoteText', body, 1 + integer(65))
    compare('extractMarkdownSections', body)
    compare('chunkNoteSections', { title: query, body, tags: ['test', 'test', 'project/a'] })
    const profile = compare('preferenceUnits', visibleProfile(original, body))
    assert.deepEqual(trial.preferenceUnits(body), profile, 'profile visibility at ' + n)
    if (JSON.stringify(original.preferenceUnits(body)) !== JSON.stringify(profile))
      visibilityChanges++
    compare('outlineUnits', body)
    compare('proseLines', body)
    const title = n % 3 === 0 ? 'NUL' : query.repeat(8) + '.v2.md'
    compare('safeBasename', title, [original.safeBasename(title) + '.md'])
    const binding = {
      kind: 'bound',
      relativeDir: 'Projects/test',
      atRoot: !!integer(2),
      areaId: 'a',
    }
    compare('routeNote', binding, pick(original.MEMORY_TYPES), query, {
      today: '2026-12-30',
      adrNumber: n + 1,
      id: 'doc-00000000-0000-4000-8000-000000000000',
    })
    const units = compare(
      'prepareHotUnits',
      paths.map((path, i) => ({ id: 'hot-' + i, section: pick(['强约束', '进行中']), text: path })),
    )
    const turn = integer(8),
      offset = integer(units.length + 2)
    compare('rotateConventions', {
      units: paths,
      anchorHash: original.conventionUnitHash(pick(paths)),
      limit: integer(6) + 1,
    })
    compare('packContinuation', { units, offset, budget: integer(500), overheadChars: integer(75) })
    compare('continuationFor', {
      candidates: units.length,
      offset,
      attempts: integer(4),
      turn,
      lastTurn: integer(8),
    })
    const text =
      '## 已完成\n' +
      paths
        .map(
          (p, i) =>
            '- [hot-00000000-0000-4000-8000-' + String(i).padStart(12, '0') + '] ' + p + '\n',
        )
        .join('')
    compare('planArchive', text, {
      archivePath,
      trigger: integer(text.length),
      sections: ['已完成'],
    })
    const state = {
      sentFull: true,
      sentHotHashes: paths,
      heldTruncatedHashes: [],
      lastHotHash: pick(paths),
    }
    compare('applyBriefSnapshot', state, {
      kind: pick(['full', 'delta']),
      complete: !!integer(2),
      hotHash: pick(paths),
      hotItems: units,
      text,
    })
    compare('appendUniqueHash', [...paths, ...paths], pick([...paths, 'added', null]))
    const tracker = {
      turn: integer(16),
      entries: new Map([
        [
          paths[0] + '\0*',
          {
            lastTurn: integer(3),
            stability: 0.1 + 8 * sample(),
            exposures: 1,
            hash: 'revision',
            sectionId: null,
            lastQueryKey: 'repeated',
            hint: !!integer(2),
          },
        ],
      ]),
    }
    compare(
      'shouldSuppressRecall',
      tracker,
      { path: paths[0], hash: pick([null, 'revision', 'edit']), hint: !!integer(2) },
      pick(['repeated', 'another']),
    )
    compare(
      'appraiseNotes',
      hits.map((h) => ({
        ...h,
        status: pick([h.status, 'contested']),
        data: {
          review_after: pick(['2000-12-30', '2200-12-30', null]),
          confidence: pick([sample(), 0.5, '0.01', undefined]),
          assertion: pick(['observed', undefined]),
        },
      })),
      { today: '2026-12-30', maxMs: 60000, maxFindings: integer(12) + 1 },
    )
    const allowedEvents = [
      { kind: 'user', seq: 0 },
      ...list(8, (i) => ({
        kind: 'tool',
        name: 'bash',
        seq: i + 1,
        turn: 1,
        ok: i >= 4 && !!integer(2),
        verified: !!integer(2),
        failureKind: 'not-found',
      })),
      { kind: 'assistant-final', seq: 9 },
    ]
    const items = list(4, () => ({
      type: pick(['decision', 'convention', 'gotcha']),
      title: pick([query, '习惯：' + query]),
      body: 'The result is reproducible. 已在本机复现。',
      tags: [],
      confidence: sample(),
      assertion: pick(['inferred', 'stated', 'observed']),
      status: pick(['active', 'accepted', 'provisional']),
      evidenceSeqs: pick([[0], [1, 4], [3, 5, 9], [0, 1, 7], [6, 8]]),
      supersedesId: pick([null, 'doc-00000000-0000-4000-8000-000000000000']),
    }))
    compare(
      'distillCandidates',
      JSON.stringify({ items }),
      { projectId: 'test', allowedEvents },
      { learnHabits: !!integer(2) },
    )
    compare(
      'groupExactEntries',
      hits.map((h) => ({
        ...h,
        exactKey: pick(['a', 'a', 'b', null]),
        description: '## ' + h.title,
      })),
    )
    compare(
      'renderDigest',
      hits.map((h) => ({
        ...h,
        data: { created: pick(['2026-02-01', '2026-07-03', null]) },
        updated: pick(['2026-02-02', '2026-07-03', '2026-07-05', 'invalid', null]),
      })),
      {
        window: { from: '2026-07-01T00:00:00Z', to: '2026-07-09T00:00:00Z' },
        collection: { truncated: false, incomplete: false, reasons: [] },
      },
    )
  }
}

const dir = mkdtempSync(join(tmpdir(), 'obsidian-v4-'))
try {
  // New graph controls are shared with V4. The dashboard keeps the original
  // 4.1.0 styles even when the renderer and charts change on both branches.
  git('diff', '--exit-code', '--name-only', panelBase, '--', ...ui)
  git('diff', '--exit-code', '--name-only', base, '--', ...originalPanel)
  const client = readFileSync(join(root, 'lib/client.js'), 'utf8')
  checkReviewedUi()
  assert.equal(
    dashboardCss(client),
    dashboardCss(git('show', base + ':lib/client.js').toString('utf8')),
  )
  const source = git('archive', '--format=tar', base, '--', 'package.json', 'lib')
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: source })
  symlinkSync(
    join(root, 'node_modules'),
    join(dir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  Object.assign(process.env, {
    HOME: dir,
    USERPROFILE: dir,
    DSH_HOME: join(dir, 'dsh'),
    CODEX_HOME: join(dir, 'codex'),
    OBSIDIAN_MEM_VAULT: join(dir, 'vault'),
  })
  suite(await load(dir), await load(root))
  console.log(
    'V4 ' +
      base.slice(0, 7) +
      ' · ' +
      count +
      ' matching results and inputs · panel matches V4 ' +
      panelBase.slice(0, 7) +
      ' outside verified settings sections and Health additions · original dashboard styles · ' +
      visibilityChanges +
      ' profile fixtures differ from the old formatter on hidden text',
  )
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
