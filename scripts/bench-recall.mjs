// Paired trigger checks. Only fixed synthetic strings can leave this process, and
// only with --embed. A saved fixture lets both revisions consume the same vectors.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [command, file, checkout = '.'] = process.argv.slice(2)
const base = pathToFileURL(join(checkout, 'lib') + '/')
const lib = (name) => import(new URL(name + '.js', base).href)
const { openIndex } = await lib('index-db')
const { promptRecall } = await lib('prompt-recall')
const { searchNotes } = await lib('search')
const { createHybridRecall } = await lib('hybrid-recall')
const { createRetrievalProvider } = await lib('retrieval-provider')
const { embeddingText } = await lib('embedding-store')
const projectId = 'c0ffee00-2468-4ace-8000-0123456789ab'
const dir = 'Projects/example--c0ffee00/Docs'
const cases = [
  [
    'Orchid export',
    'Orchid batches must use UTF-8 encoded JSON lines.',
    'Please check Orchid export before release',
    '兰花项目导出的字符集是什么',
    'Orchid watering needs in winter',
  ],
  [
    'Atlas rollback',
    'Restore the last green image and pause the job.',
    'How do we run Atlas rollback safely?',
    '图集服务怎样退回之前正常运行的版本',
    'Which atlas shows medieval trade routes?',
  ],
  [
    'Cedar retention',
    'Cedar purges temporary traces after eleven days.',
    'Check Cedar retention settings',
    'How long are ephemeral cedar logs kept?',
    'What wood stain suits cedar furniture?',
  ],
  [
    'Quartz scheduler',
    'Only the leader may start a Quartz batch.',
    'Please review Quartz scheduler',
    'Which node may initiate the periodic batch process?',
    'Which minerals are found in quartz?',
  ],
  [
    '星河验收流程',
    '验收需要保留订单截图与回执编号。',
    '帮忙看看星河验收流程再发版',
    'Which receipts do we need for Galaxy acceptance?',
    '星河摄影怎么设置快门',
  ],
  [
    '月桂缓存策略',
    '账号退出时清除本地图片缓存。',
    '今天核对月桂缓存策略',
    '退出账户后图片还会留下来吗',
    '月桂的种植季节是什么时候',
  ],
  [
    '灯塔重试间隔',
    '网络失败后等待三十秒再请求。',
    '需要查灯塔重试间隔的说明',
    'How long should Lighthouse wait before trying a failed request again?',
    '海上灯塔的照明原理是什么',
  ],
  [
    '云杉审批顺序',
    '管理员审批完成后由财务确认。',
    '先过一遍云杉审批顺序吧',
    '谁负责在管理员通过后签字',
    '云杉林冬天会落叶吗',
  ],
]
const groups = ['explicit', 'embeddedTitle', 'paraphrase', 'unrelated']
const questions = cases.flatMap(([title, , embedded, para, none], i) =>
  [title, embedded, para, none].map((prompt, j) => ({ i, kind: groups[j], prompt })),
)
const docs = cases.map(([title, body], i) => ({
  title,
  body: body + '\n',
  path: dir + '/' + i + '.md',
}))
let fixture = null
if (command === '--embed') {
  assert.ok(file, 'give a new fixture path')
  const model = 'qwen3.7-text-embedding',
    dimensions = 1024
  const provider = createRetrievalProvider({
    enabled: true,
    model,
    dimensions,
    endpoint: 'http://127.0.0.1:8790',
    timeoutMs: 5000,
    apiStyle: 'embed',
    egress: 'loopback',
  })
  fixture = { model, dimensions, query: {}, passage: {} }
  for (const kind of ['passage', 'query']) {
    const all = kind === 'query' ? questions.map((x) => x.prompt) : docs.map(embeddingText)
    for (let i = 0; i < all.length; i += 4) {
      const texts = all.slice(i, i + 4)
      let reply
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          reply = await provider.embed({ texts, kind })
          break
        } catch (e) {
          if (attempt === 2) throw e
        }
      }
      texts.forEach((text, j) => {
        const v = reply.vectors[j]
        assert.ok(v.some((x) => x !== 0))
        fixture[kind][text] = v
      })
    }
  }
  await writeFile(file, JSON.stringify(fixture), { flag: 'wx' })
} else if (command === '--replay') {
  fixture = JSON.parse(await readFile(file, 'utf8'))
} else
  assert.equal(
    command,
    '--lexical',
    'use --lexical, --embed <new.json> or --replay <saved.json> [checkout]',
  )

const root = await mkdtemp(join(tmpdir(), 'mem-trigger-'))
const vaultRoot = join(root, 'vault'),
  dataRoot = join(root, 'data'),
  home = join(root, 'home')
let index
try {
  await mkdir(join(vaultRoot, dir), { recursive: true })
  await mkdir(home)
  for (const d of docs) {
    await writeFile(
      join(vaultRoot, d.path),
      [
        '---',
        'type: doc',
        'status: active',
        'project: ' + projectId,
        'title: ' + d.title,
        '---',
        d.body,
      ].join('\n'),
    )
  }
  index = await openIndex({ vaultRoot, dataRoot, home, projectId })
  await index.refresh({ rebuild: true })
  let hybrid = null
  const missing = new Set()
  if (fixture) {
    const vectors = new Map(docs.map((d) => [d.path, fixture.passage[embeddingText(d)]]))
    for (const v of vectors.values()) assert.equal(v?.length, fixture.dimensions)
    const snapshot = () => ({ vectors, size: vectors.size })
    hybrid = createHybridRecall({
      index,
      dataRoot,
      vaultRoot,
      store: { snapshot },
      config: { retrievalProvider: fixture },
      provider: {
        async embed({ texts }) {
          return {
            vectors: texts.map((q) => {
              if (!fixture.query[q]) missing.add(q)
              return fixture.query[q]
            }),
          }
        },
      },
    })
  }
  const results = []
  for (const { prompt, i, kind } of questions) {
    let hits
    const r = await promptRecall({
      prompt,
      search: async (args) => {
        hits = await searchNotes(index, { ...args, engine: hybrid ? 'hybrid' : 'lexical', hybrid })
        return hits
      },
    })
    assert.equal(hits.hybridFallback ?? null, null)
    assert.ok(r.chars <= 900)
    const match = r.paths.includes(docs[i].path)
    results.push({
      i,
      kind,
      outcome: r.outcome,
      match,
      shown: r.injected,
      offTarget: r.injected - Number(match && kind !== 'unrelated'),
      chars: r.chars,
      candidates: hits.map((h) => [
        h.path.split('/').pop(),
        h.signals.tokenHits,
        h.signals.semanticScore?.toFixed(3) ?? null,
      ]),
    })
  }
  assert.equal(missing.size, 0)
  const summary = Object.fromEntries(
    groups.map((kind) => {
      const rows = results.filter((r) => r.kind === kind)
      const count = (f) => rows.filter(f).length
      return [
        kind,
        {
          total: rows.length,
          targetExcerpt: count((r) => r.match && r.outcome === 'fired' && kind !== 'unrelated'),
          targetHint: count((r) => r.match && r.outcome === 'near-miss' && kind !== 'unrelated'),
          anyTrigger: count((r) => r.shown > 0),
          offTarget: rows.reduce((n, r) => n + r.offTarget, 0),
        },
      ]
    }),
  )
  console.log(JSON.stringify({ model: fixture?.model ?? 'lexical', summary, results }, null, 2))
} finally {
  await index?.close()
  await rm(root, { recursive: true, force: true, maxRetries: 4 })
}
