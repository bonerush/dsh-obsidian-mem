import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promptRecall } from '../lib/prompt-recall.js'
import { serializeRecallTracker, hydrateRecallTracker } from '../lib/recall-state.js'

const title = 'Orchid export'
const path = 'Projects/p--11223344/Docs/alpha.md'
const context = 'Check Orchid export'
const first = {
  path,
  title,
  hash: 'v1',
  status: 'active',
  type: 'doc',
  snippet: 'format JSONL',
  scoreSignals: ['source-verified', 'token-hits:2'],
  evidence: { digest: 'v1' },
}
async function start(hits = [first]) {
  const seenPaths = new Set()
  const result = await promptRecall({ prompt: context, seenPaths, search: async () => hits })
  assert.equal(result.outcome, 'fired')
  const stored = JSON.stringify(serializeRecallTracker(seenPaths))
  assert.ok(!stored.includes(context))
  const next = new Set(result.paths)
  hydrateRecallTracker(next, JSON.parse(stored))
  return (prompt, h = [first], previous = context) =>
    promptRecall({ prompt, seenPaths: next, context: previous, search: async () => h })
}

test('standalone topics keep both search channels free of the previous question', async () => {
  for (const prompt of [
    '构建日志',
    'FTS5',
    '怎么修复中文索引的问题？',
    '换个话题，配置数据库',
    'Instead, inspect the queue',
    '改登录页',
    '这个登录页怎么改',
    'How do I fix this Redis timeout?',
    'Can you fix this login bug?',
    'Is it possible to install Redis on Windows?',
    'How long does it take to build a Docker image?',
    '其它系统如何部署？',
  ]) {
    let call
    await promptRecall({
      prompt,
      context,
      search: async (args) => {
        call = args
        return []
      },
    })
    assert.equal(call.query, prompt)
    assert.equal(call.context, undefined)
    assert.equal(call.denseQuery, undefined)
  }
})
test('acknowledgements, credentials and quoted blocks are not automatic lookups', async () => {
  for (const prompt of [
    '谢谢！',
    'OK',
    'got it.',
    '不用了',
    '> Check Orchid export',
    '~~~\nCheck Orchid export\n~~~',
    '\x60\x60\x60\nCheck Orchid export',
    'Bearer synthetic12345',
  ]) {
    const r = await promptRecall({ prompt, context, search: async () => assert.fail(prompt) })
    assert.equal(r.text, null)
  }
  for (const previous of [
    '<INSTRUCTIONS>\nCheck Orchid export',
    'Bearer synthetic12345',
    '> Check Orchid export',
  ]) {
    await promptRecall({
      prompt: '再说说它的细节',
      context: previous,
      search: async (args) => {
        assert.equal(args.context, undefined)
        return []
      },
    })
  }
})
test('exclusions and quotes cannot lend their title to a new topic', async () => {
  for (const prompt of [
    '先不谈 Orchid export，改查构建日志',
    'Ignore Orchid export, check build logs',
    'Check Database retention. Ignore Orchid export.',
    'Ignore Orchid export. Check build logs.',
    '问题是 Database retention，请忽略 Orchid export。',
    '> Check Orchid export\n如何改登录页？',
  ]) {
    let searched = false
    await promptRecall({
      prompt,
      context,
      search: async (args) => {
        searched = true
        assert.doesNotMatch(JSON.stringify(args), /Orchid/)
        return []
      },
    })
    assert.ok(searched, prompt)
  }
})
test('a different explicit request can recheck one previous source without a second automatic replay', async () => {
  const ask = await start()
  const q = '能再详细说说刚才那条的具体要求吗？'
  assert.match((await ask(q)).text, /format JSONL/)
  assert.equal((await ask(q, [first], q)).text, null)
  assert.equal((await (await start())(context)).text, null)
  assert.equal((await (await start())('继续')).text, null)
})
test('the previous delivery alone is insufficient to identify a referent', async () => {
  const q = 'Can you explain that in more detail?'
  for (const patch of [
    { status: 'contested' },
    { status: 'archived' },
    { scoreSignals: ['token-hits:3'] },
    { path: path.replace('alpha', 'beta') },
    { title: 'Unrelated policies' },
  ]) {
    assert.equal((await (await start())(q, [{ ...first, ...patch }])).text, null)
  }
  const other = {
    ...first,
    path: path.replace('alpha', 'beta'),
    title: 'Other runbook',
    scoreSignals: ['source-verified', 'title-exact'],
  }
  assert.equal((await (await start([first, other]))(q, [first])).text, null)
  assert.equal((await (await start())(q, [first], 'Look at something else')).text, null)
  const revised = {
    ...first,
    hash: 'v2',
    snippet: 'use CSV',
    evidence: { digest: 'v2', reviewAfter: '2000-01-02' },
  }
  const updated = await (await start())(q, [revised])
  assert.match(updated.text, /use CSV/)
  assert.match(updated.text, /待复查/)
  assert.doesNotMatch(updated.text, /JSONL/)
})
test('unverified leads and high scores caused by history do not authorize a follow-up excerpt', async () => {
  const lead = {
    ...first,
    scoreSignals: ['source-verified', 'semantic-score:0.78', 'hybrid-rank:1'],
  }
  const seenPaths = new Set()
  const prompt = 'How is this file encoded?'
  assert.equal(
    (await promptRecall({ prompt, seenPaths, search: async () => [lead] })).outcome,
    'near-miss',
  )
  const r = await promptRecall({
    prompt: 'Tell me more about it',
    context: prompt,
    seenPaths,
    search: async () => [{ ...first, scoreSignals: ['source-verified', 'token-hits:7'] }],
  })
  assert.equal(r.text, null)
})
test('three same-title alternatives cannot crowd out a second requested subject', async () => {
  const variants = ['one', 'two', 'three'].map((digest) => ({
    ...first,
    path: path.replace('alpha', digest),
    evidence: { digest },
  }))
  const other = {
    ...first,
    path: path.replace('alpha', 'beta'),
    title: 'Cedar contract',
    snippet: 'tier 4',
  }
  const r = await promptRecall({
    prompt: 'Check Orchid export and Cedar contract',
    search: async () => [...variants, other],
  })
  assert.match(r.text, /tier 4/)
  assert.match(r.text, /同名异文/)
  assert.doesNotMatch(r.text, /JSONL/)
  assert.equal(r.injected, 3)
  assert.ok(r.chars <= 900)
})

test('a later exclusion vetoes history even when embedding points back to it', async () => {
  for (const q of [
    "Tell me more about it. Don't use Orchid export.",
    '能说说它的细节吗？不要引用 Orchid export。',
  ]) {
    const ask = await start()
    assert.equal(
      (
        await ask(q, [
          { ...first, scoreSignals: ['source-verified', 'semantic-score:0.98', 'hybrid-rank:1'] },
        ])
      ).text,
      null,
    )
  }
})
test('inline names survive while delimiter runs and quoted code do not act as cues', async () => {
  const search = async () => [first]
  assert.match(
    (await promptRecall({ prompt: '如何配置 `Orchid export`？', search })).text,
    /format JSONL/,
  )
  for (const prompt of ['`Orchid export`', 'x' + '`'.repeat(8000) + title]) {
    assert.equal((await promptRecall({ prompt, search })).text, null)
  }
})

test('punctuation and indirect objects preserve explicit requests for detail', async () => {
  for (const q of [
    '详细说一下刚才那条？',
    '详细说一下刚才那条。',
    '刚才那条再详细说一下',
    'Can you explain it to me?',
    'What does it fall back to?',
  ]) {
    const ask = await start()
    assert.match((await ask(q)).text, /format JSONL/, q)
  }
})

test('a current-only question can find the last verified source by specific detail', async () => {
  const guide = { ...first, snippet: 'The coordinator brings the manifest on Friday.' }
  const seenPaths = new Set()
  await promptRecall({ prompt: context, seenPaths, search: async () => [guide] })
  const r = await promptRecall({
    prompt: 'Who has our manifest?',
    context,
    seenPaths,
    search: async (args) => {
      assert.equal(args.context, undefined)
      assert.doesNotMatch(args.query, /Orchid/)
      return [guide]
    },
  })
  assert.match(r.text, /coordinator/)
  for (const prompt of [
    'What is the weather on Friday?',
    'Who was the coordinator for Atlas rollback?',
    'What are the new taxes?',
  ]) {
    const ask = await start([guide])
    assert.equal((await ask(prompt, [guide])).text, null, prompt)
  }
})
test('competing sources and stop words cannot turn a shared word into a follow-up', async () => {
  const guide = { ...first, snippet: 'The coordinator brings the manifest on Friday.' }
  const other = { ...guide, title: 'Bus timetable', path: path.replace('alpha', 'beta') }
  const ask = await start([guide])
  assert.equal((await ask('Who has our manifest?', [guide, other])).text, null)
})
test('a quoted example is distinct from a request about the named rule', async () => {
  const calls = []
  const search = async (args) => {
    calls.push(args.query)
    return [first]
  }
  for (const prompt of [
    'Count the letters in “Orchid export”.',
    "Count the characters in 'Orchid export'.",
    '把「Orchid export」放在 HTML 标签里',
    'Use “Orchid export” as a dummy field for a unit test.',
    '写一个正则匹配“Orchid export”。',
    'Give the dataset a name. Avoid Orchid export.',
    'Use “Orchid export” as an example.',
    '“Orchid export”这几个字是什么字体？',
    'Leave Orchid export out of the discussion.',
  ]) {
    assert.equal((await promptRecall({ prompt, search })).text, null, prompt)
  }
  const r = await promptRecall({ prompt: 'What is the format for “Orchid export”?', search })
  assert.match(r.text, /JSONL/)
  assert.equal(calls.filter((s) => s.includes('Orchid')).length, 1)
})

test('a different subject sharing one phrase does not reopen the previous note', async () => {
  for (const [snippet, prompt] of [
    ['压缩包会存到异地。', 'Windows 上如何给压缩包加密码？'],
    [
      'The equipment uses an orange light.',
      'Does an orange light in the sky always mean wildfire?',
    ],
    ['The red switch moves the pump.', 'How popular is the red switch in computer keyboards?'],
  ]) {
    const hit = { ...first, snippet }
    const ask = await start([hit])
    assert.equal((await ask(prompt, [hit])).text, null, prompt)
  }
})
