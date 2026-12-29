import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { briefFor } from '../codex/session-start.mjs'
import { runHook } from '../codex/prompt-submit.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { registerTreeCleanup } from './platform-capabilities.js'

async function session(t) {
  const home = await mkdtemp(join(tmpdir(), 'memory-context-session-'))
  const dshHome = join(home, 'dsh'),
    vaultPath = join(home, 'vault')
  const before = {
    DSH_HOME: process.env.DSH_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    OBSIDIAN_MEM_RECALL_MODE: process.env.OBSIDIAN_MEM_RECALL_MODE,
  }
  process.env.DSH_HOME = dshHome
  process.env.CODEX_HOME = join(home, 'codex')
  process.env.OBSIDIAN_MEM_RECALL_MODE = 'automatic'
  const paths = Object.fromEntries(
    ['suite', 'suite/api', 'suite/web', 'thesis', 'review'].map((n) => [
      n,
      join(home, 'workspace', n),
    ]),
  )
  await mkdir(vaultPath)
  for (const path of Object.values(paths)) await mkdir(path, { recursive: true })
  execFileSync('git', ['init', '-q', paths.suite])
  const open = ({ cwd }) =>
    openMemory({
      cwd,
      dshHome,
      home,
      vaultPath,
      raw: { enabled: true, autoCurate: false, autoCapture: false },
    })
  const action = (action, opts = {}) =>
    updateMemoryPolicy({
      dataRoot: join(dshHome, 'data', 'obsidian-mem'),
      vaultRoot: vaultPath,
      home,
      action,
      ...opts,
    })
  await action('enable')
  const call = async (place, name, args = {}) => {
    const m = open({ cwd: paths[place] })
    try {
      return await callMemoryTool(m, name, args)
    } finally {
      await m.services.close()
    }
  }
  const prompt = async (place, prompt, session = 'session-one') => {
    let answer = ''
    await runHook(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: paths[place],
        session_id: session,
        prompt,
      }),
      {
        open,
        out: {
          write: (line) => {
            answer += line
          },
        },
        err: { write: () => {} },
      },
    )
    return JSON.parse(answer).hookSpecificOutput?.additionalContext ?? ''
  }
  const cleanup = registerTreeCleanup(t, home)
  t.after(() => {
    for (const [key, v] of Object.entries(before))
      if (v == null) delete process.env[key]
      else process.env[key] = v
  })
  return { action, open, paths, call, prompt, cleanup }
}

test('Codex boots a plain subject quietly and recalls its own hot entries without a pointer', async (t) => {
  const { open, paths, call } = await session(t)
  const before = await briefFor(paths.thesis, open)
  assert.doesNotMatch(before ?? '', /绑定|bind|\.obsidian-mem/i)
  await call('thesis', 'mem_log', { text: 'Finish the sampling table.', section: 'hot' })
  const after = await briefFor(paths.thesis, open)
  assert.match(after, /Finish the sampling table/)
  assert.doesNotMatch((await briefFor(paths.review, open)) ?? '', /sampling table/)
  assert.deepEqual(await readdir(paths.thesis), [])
})

test('a DSH pre-step follows its session directory and clears prior-scope state', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { registerHooks } = await import('../lib/hooks.js')
  const { paths, call, open, cleanup } = await session(t)
  await call('thesis', 'mem_log', { text: 'Thesis portrait trial', section: 'hot' })
  await call('review', 'mem_log', { text: 'Review benchmark', section: 'hot' })
  const host = new Context()
  const m = open({ cwd: paths.review })
  const listeners = registerHooks(host, {
    config: m.config,
    resolveBinding: m.bindingFor,
    selectionFor: m.services.selectionFor,
    contextBrief: m.services.brief,
    search: m.services.search,
  })
  cleanup(async () => {
    for (const dispose of listeners) await dispose()
    await m.services.close()
  })
  const step = async (place, turn, text) => {
    const agent = { session: { header: { id: 'main-1', cwd: paths[place] } } }
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }]
    const d = await host.waterfall(
      'agent/pre-step',
      { agent, messages, turn, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }),
    )
    return d.messages
      .filter((v) => v.source?.kind === 'plugin:obsidian-mem')
      .map((v) => v.content[0].text)
      .join('\n')
  }
  assert.match(await step('thesis', 1, '继续之前的任务'), /Thesis portrait trial/)
  assert.doesNotMatch(await step('thesis', 2, '继续之前的任务'), /Thesis portrait trial/)
  const next = await step('review', 3, '继续之前的任务')
  assert.match(next, /Review benchmark/)
  assert.doesNotMatch(next, /Thesis portrait trial/)
  assert.equal(await step('thesis', 4, '不要查记忆。'), '')
})

test('a sibling subject inherits project conventions but no other area tasks', async (t) => {
  const { open, paths, call } = await session(t)
  await call('suite', 'mem_write', {
    type: 'convention',
    memoryScope: 'project',
    title: 'Pinned engine',
    body: 'Pin the runtime version.',
  })
  await call('suite/api', 'mem_log', { text: 'API_PENDING', section: '进行中' })
  await call('suite/web', 'mem_log', { text: 'WEB_PENDING', section: '进行中' })
  const api = await call('suite/api', 'mem_brief')
  assert.match(api.text, /API_PENDING/)
  assert.match(api.text, /Pinned engine/)
  assert.doesNotMatch(api.text, /WEB_PENDING/)
  assert.equal([...api.text].length, api.charCount)
  assert.ok(api.charCount <= 6000)
  const web = await briefFor(paths['suite/web'], open)
  assert.match(web, /WEB_PENDING/)
  assert.doesNotMatch(web, /API_PENDING/)
  const page = await call('suite/api', 'mem_brief', { section: 'hot-active' })
  assert.match(page.lines.join('\n'), /API_PENDING/)
  assert.doesNotMatch(page.lines.join('\n'), /WEB_PENDING/)
})

test('trusted prompt recall labels a prior project, forgets scope state on switch and obeys opt-out', async (t) => {
  const { action, call, prompt } = await session(t)
  const title = 'SQLite FTS5 模块加载异常'
  await call('suite', 'mem_write', {
    type: 'gotcha',
    title,
    body: '要先创建临时虚拟表验证扩展是否可用。',
  })
  const ask = '之前遇到过 SQLite FTS5 模块加载异常 吗？'
  assert.equal(await prompt('thesis', ask), '')
  await action('enable-history', { confirmHistory: true })
  const text = await prompt('thesis', ask)
  assert.match(text, /跨项目参考/)
  assert.match(text, /临时虚拟表/)
  assert.ok([...text].length <= 900)
  assert.equal(await prompt('thesis', ask), '')
  assert.match(await prompt('review', ask), /跨项目参考/)
  assert.equal(await prompt('thesis', '不要查询记忆。' + ask, 'no-search'), '')
  assert.equal(
    await prompt('review', '本项目的 SQLite FTS5 模块加载异常 规定是什么？', 'local-only'),
    '',
  )
  await action('disable-history')
  assert.equal(await prompt('review', ask, 'after-revoke'), '')
})

test('automatic recall preserves local intent before long prompts are compressed', async (t) => {
  const { action, call, prompt } = await session(t)
  const title = 'Atlas SQLite WAL migration'
  await call('suite', 'mem_write', {
    type: 'gotcha',
    title,
    body: title + ' 要先关闭所有连接并检查数据库锁。',
  })
  await action('enable-history', { confirmHistory: true })
  const ask = title + ' 相关的数据库锁问题应该如何处理和验证？'
  assert.equal(await prompt('thesis', '本项目 ' + ask), '')
  assert.match(await prompt('thesis', '以前遇到过 ' + ask, 'other-request'), /跨项目参考/u)
})

test('Codex rechecks visibility after a closing runtime yields and across a subject round trip', async (t) => {
  const { action, call, prompt, paths, open } = await session(t)
  const title = 'SQLite FTS5 模块加载异常'
  await call('suite', 'mem_write', {
    type: 'gotcha',
    title,
    body: '要先创建临时虚拟表验证扩展是否可用。',
  })
  await action('enable-history', { confirmHistory: true })
  const ask = '之前遇到过 SQLite FTS5 模块加载异常 吗？'
  assert.match(await prompt('thesis', ask), /跨项目参考/u)
  assert.match(await prompt('review', ask), /跨项目参考/u)
  assert.match(await prompt('thesis', ask), /跨项目参考/u)
  let output = ''
  const delayedOpen = (opts) => {
    const m = open(opts),
      close = m.services.close
    m.services.close = async () => {
      await close()
      await action('disable-history')
    }
    return m
  }
  await runHook(
    JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      cwd: paths.thesis,
      session_id: 'closing-session',
      prompt: ask,
    }),
    {
      open: delayedOpen,
      out: {
        write(s) {
          output += s
        },
      },
      err: { write() {} },
    },
  )
  assert.doesNotMatch(output, /跨项目参考|虚拟表/u)
})

test('DSH tools cannot inherit the process or adapter directory when a session omits cwd', async (t) => {
  const { createMemoryServices } = await import('../lib/services.js')
  const { executeMemoryTool } = await import('../lib/tool-registry.js')
  const { paths, call, open } = await session(t)
  const doc = { type: 'doc', title: 'Private title', body: 'UNIQUE_ONLY', memoryShare: 'private' }
  const { path } = await call('thesis', 'mem_write', doc)
  const m = open({ cwd: paths.thesis })
  const cwd = process.cwd()
  process.chdir(paths.thesis)
  const host = createMemoryServices({ config: m.config, dataRoot: m.dataRoot, home: m.home })
  try {
    assert.match((await executeMemoryTool(m.services, 'mem_read', { path })).body, /UNIQUE_ONLY/u)
    for (const [services, exec] of [
      [m.services, { agent: { session: { header: { id: 'no-cwd' } } } }],
      [host, undefined],
    ]) {
      const run = (name, args) => executeMemoryTool(services, name, args, exec)
      for (const [name, args] of [
        ['mem_read', { path }],
        ['mem_search', { scope: 'all', query: doc.title }],
        ['mem_admin', { action: 'projects' }],
        ['mem_write', doc],
        ['mem_log', { section: 'hot', text: 'unlocated' }],
      ])
        await assert.rejects(run(name, args), { code: 'context-unavailable' }, name)
      assert.equal((await run('mem_brief', {})).status, 'unbound')
      assert.equal(
        (await run('mem_admin', { action: 'bind', mode: 'show' })).result.resolution.kind,
        'blocked',
      )
    }
  } finally {
    process.chdir(cwd)
    await m.services.close()
    await host.close()
  }
})

async function dshStep(w, m, extra = {}) {
  const { cleanup } = w
  const { Context } = await import('@deepseek-ai/cordis')
  const { registerHooks } = await import('../lib/hooks.js')
  const host = new Context()
  const listeners = registerHooks(host, {
    config: m.config,
    resolveBinding: m.bindingFor,
    selectionFor: m.services.selectionFor,
    contextBrief: m.services.brief,
    search: m.services.search,
    ...extra,
  })
  cleanup(async () => {
    for (const dispose of listeners) await dispose()
    await m.services.close()
  })
  const agent = { session: { header: { id: 'single-session', cwd: w.paths.thesis } } }
  const messages = [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续之前的工作' }] },
  ]
  return {
    agent,
    async step() {
      const result = await host.waterfall(
        'agent/pre-step',
        { agent, messages, turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages }),
      )
      return JSON.stringify(result.messages)
    },
  }
}

for (const change of ['directory', 'header']) {
  test('DSH drops a delayed brief after a change of ' + change, async (t) => {
    const { rename } = await import('node:fs/promises')
    const w = await session(t),
      cwd = w.paths.thesis
    await w.call('thesis', 'mem_write', {
      type: 'doc',
      title: 'THESIS_ONLY',
      body: 'Private notes',
      memoryShare: 'private',
    })
    const m = w.open({ cwd })
    let delivered = false
    const { agent, step } = await dshStep(w, m, {
      contextBrief: async (...args) => {
        const b = await m.services.brief(...args)
        delivered = b.text.includes('THESIS_ONLY')
        if (change === 'directory') {
          await rename(cwd, cwd + '-old')
          await mkdir(cwd)
        } else agent.session.header.cwd = w.paths.review
        return b
      },
    })
    const result = await step()
    assert.equal(delivered, true)
    assert.doesNotMatch(result, /THESIS_ONLY/u)
  })
}

test('autonomous DSH does not schedule project-wide curation on a scoped pre-step', async (t) => {
  const w = await session(t),
    cwd = w.paths.thesis
  const m = w.open({ cwd })
  process.env.OBSIDIAN_MEM_RECALL_MODE = 'autonomous'
  let scheduled = 0
  const { step } = await dshStep(w, m, {
    resolveBinding: async () => ({ kind: 'bound', projectId: 'bound' }),
    onCurationDue: () => scheduled++,
  })
  await step()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(scheduled, 0)
})
