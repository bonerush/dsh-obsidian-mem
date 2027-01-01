// Offline Cordis and search replay. Only --local-qwen enables the additional loopback study.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { registerHooks } from '../lib/hooks.js'
import { learningHooks, manageLearning } from '../lib/recall-learning.js'
import { LOCAL_LOOKUP } from '../lib/search.js'
import { evaluate, localComparison } from './bench-context-semantic.mjs'
import { isBenchmarkMain } from './bench-identity.mjs'
import { timings, withCorpus, withProvider } from './bench-feedback-fixtures.mjs'

const rows = [
  ['Maintenance', '本地快速查找的数据损坏后，可从原始笔记重新生成。', '如何重建坏掉的搜索加速表'],
  ['Release', '发布之前检查产物。', '打包时注意什么'],
]
async function offline(root) {
  return withProvider(false, (audit) =>
    withCorpus(root, rows, audit, async (corpus) => {
      const { semantic } = corpus
      const measure = (queries, automatic) => evaluate(queries, corpus, semantic, audit, automatic)
      const paraphrase = [0, rows[0][2]]
      const titles = rows.map(([title], i) => [i, title])
      const cold = await measure([paraphrase])
      const warm = await measure(Array(5).fill(paraphrase))
      const exact = await measure(titles)
      const negative = await measure([[null, 'Where is the bicycle shop?']])
      const autoExact = await measure(titles, true)
      const autoParaphrase = await measure([paraphrase], true)
      const events = await replay(root, corpus, audit)
      await corpus.policy('disable')
      const before = audit.provider.requests
      const hits = await semantic.services.search({ query: paraphrase[1], scope: 'context' })
      const revoked = { hits: hits.length, requests: audit.provider.requests - before }
      assert.deepEqual(revoked, { hits: 0, requests: 0 })
      return { cold, warm, exact, negative, autoExact, autoParaphrase, revoked, ...events }
    }),
  )
}

// The script supplies tool outcomes. A later success is observable but cannot prove adoption.
async function replay(root, corpus, audit) {
  await mkdir(join(root, 'home', 'workspace'))
  await corpus.policy('enable-capture')
  const m = corpus.open('home/workspace', {
    enabled: true,
    eventRecall: true,
    recallLearning: true,
    autoCapture: true,
    autoCurate: false,
    contextSemantic: true,
    retrievalEngine: 'hybrid',
    retrievalProvider: audit.retrievalProvider,
  })
  const { home, cwd, dataRoot, config, services } = m
  const file = 'palette.properties'
  await corpus.save(m, { type: 'convention', title: file, body: 'COLOURMARK 先核对配色。' }, 'edit')
  await corpus.save(
    m,
    {
      type: 'gotcha',
      title: 'ENOENT 找不到文件 not-found read',
      body: 'RETRYMARK 先生成目标文件。',
    },
    'failure',
  )
  const inspect = () => manageLearning({ cwd, home, dataRoot, vaultRoot: corpus.vaultRoot })
  const host = new Context()
  const calls = []
  const lookup = corpus.search(m)
  const dispose = registerHooks(host, {
    config,
    home,
    resolveBinding: m.bindingFor,
    selectionFor: services.selectionFor,
    contextBrief: async () => ({ coverage: { shown: 0 } }),
    search: (args, ...rest) => {
      calls.push(args)
      return lookup(args, ...rest)
    },
    ...learningHooks({ config, dataRoot, home }),
  })
  async function turn(id, count, name) {
    const session = {
      header: { id, cwd },
      seq: 1,
      events: [],
      snapshotEvents(from, to) {
        return this.events.filter((ev) => ev.seq >= from && ev.seq < to)
      },
    }
    const emit = (type, data) => {
      const event = { type, data, seq: session.seq++ }
      session.events.push(event)
      host.emit('session/event', session, event)
    }
    let step = 0
    const signal = new AbortController().signal
    const agent = { session }
    const enter = async (messages = []) => {
      const result = await host.waterfall(
        'agent/pre-step',
        { agent, turn: 1, step: ++step, signal, messages },
        async () => ({ kind: 'enter', messages }),
      )
      const added = result.messages.filter((msg) => msg.source?.kind === 'plugin:obsidian-mem')
      for (const msg of added) emit('user/message', msg)
      return added
    }
    const tool = (isError) => {
      const callId = 'op-' + session.seq
      const args =
        name === 'write' ? { file_path: file, content: 'blue' } : { file_path: 'private/log.txt' }
      emit('tool/call', { name, callId, turn: 1, arguments: JSON.stringify(args) })
      const text = isError ? 'Error: cannot read "private/log.txt": not found' : 'ok'
      emit('tool/result', {
        turn: 1,
        message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] },
      })
    }
    calls.length = 0
    const before = audit.provider.requests
    emit('turn/start', { turn: 1 })
    const text = id === 'denied' ? '不要查记忆。' : '继续'
    const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    assert.equal((await enter([user])).length, 0)
    emit('user/message', user)
    if (id !== 'denied') calls.length = 0
    const samples = []
    let deliveries = 0,
      extraChars = 0
    for (let i = 0; i < count; i++) {
      const began = performance.now()
      tool(name === 'read' && id !== 'noise')
      const added = await enter()
      samples.push(performance.now() - began)
      for (const msg of added) {
        const body = msg.content[0].text
        assert.ok(body.includes(name === 'write' ? 'COLOURMARK' : 'RETRYMARK'))
        assert.ok(!body.includes('FORBIDDEN_'))
        deliveries++
        extraChars += [...body].length
      }
    }
    if (id === 'retry') tool(false)
    emit('turn/end', { reason: { kind: 'completed' } })
    await host.parallel('session/flush', session)
    assert.ok(calls.every((args) => args[LOCAL_LOOKUP]))
    return {
      ...timings(samples),
      queries: calls.length,
      deliveries,
      extraChars,
      requests: audit.provider.requests - before,
    }
  }
  try {
    const noise = await turn('noise', 100, 'read')
    const repeated = await turn('repeated', 100, 'write')
    const denied = await turn('denied', 3, 'read')
    const incomplete = await turn('unknown', 3, 'read')
    const unknownState = await inspect()
    assert.ok(unknownState.authorized && unknownState.associations === 0)
    const retry = await turn('retry', 3, 'read')
    const { authorized, exposures, associations } = await inspect()
    assert.ok(authorized)
    // Neither outcome provides an independently verifiable obligation.
    const unknown = unknownState.exposures
    const recovery = {
      exposures,
      associations,
      unknown,
      unknownRate: exposures ? unknown / exposures : null,
      unmetRate: null,
    }
    return { noise, repeated, denied, incomplete, retry, recovery }
  } finally {
    for (const fn of dispose) await fn()
  }
}

if (isBenchmarkMain(import.meta)) {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && !args.includes('--local-qwen')))
    throw new Error('Usage: node scripts/bench-memory-feedback.mjs [--local-qwen]')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'feedback-')))
  try {
    for (const key of Object.keys(process.env))
      if (/^(?:GIT_|OBSIDIAN_MEM_)/u.test(key)) delete process.env[key]
    Object.assign(process.env, {
      HOME: root,
      USERPROFILE: root,
      DSH_HOME: join(root, 'dsh'),
      CODEX_HOME: join(root, 'codex'),
      XDG_CONFIG_HOME: join(root, 'config'),
      OBSIDIAN_MEM_VAULT: join(root, 'vault'),
      OBSIDIAN_MEM_RECALL_MODE: 'automatic',
      GIT_CONFIG_NOSYSTEM: '1',
    })
    const report = await offline(join(root, 'offline'))
    if (args.length) Object.assign(report, await localComparison(root))
    console.log(JSON.stringify(report))
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
