import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fs } from 'node:fs'
import {
  appendFile,
  chmod,
  cp,
  rename,
  readdir,
  mkdir,
  mkdtemp,
  realpath,
  writeFile,
  readFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { registerHooks } from '../lib/hooks.js'
import { learningHooks, manageLearning } from '../lib/recall-learning.js'
import { LOCAL_LOOKUP } from '../lib/search.js'
import { registerTreeCleanup } from './platform-capabilities.js'

import { runHook as antigravity } from '../antigravity/hooks.mjs'
import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { acquirePrivateLock } from '../lib/private-state.js'
import { readConversationState, updateConversationState } from '../antigravity/session-store.mjs'
import { runHook as codex } from '../codex/prompt-submit.mjs'
import { saveSettings } from '../codex/runtime.mjs'
import { pathToFileURL } from 'node:url'

const failure = 'ENOENT 找不到文件 not-found read'
const file = 'palette.properties'
const missing = 'Error: cannot read "private/log.txt": not found'

async function setup(t, options = {}, legacy = false) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'event-recall-')))
  const cleanup = registerTreeCleanup(t, home)
  const cwd = join(home, 'app'),
    vaultPath = join(home, 'vault'),
    dshHome = join(home, 'dsh')
  for (const d of [cwd, vaultPath, dshHome]) await mkdir(d)
  const original = {
    DSH_HOME: process.env.DSH_HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    OBSIDIAN_MEM_RECALL_MODE: process.env.OBSIDIAN_MEM_RECALL_MODE,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(original))
      if (v == null) delete process.env[k]
      else process.env[k] = v
  })
  Object.assign(process.env, {
    DSH_HOME: dshHome,
    CODEX_HOME: join(home, 'codex'),
    OBSIDIAN_MEM_RECALL_MODE: 'automatic',
  })
  const raw = {
    enabled: true,
    autoCapture: false,
    autoCurate: false,
    ...options,
  }
  const open = () => openMemory({ cwd, home, dshHome, vaultPath, raw })
  const m = open()
  cleanup(() => m.services.close())
  const { dataRoot } = m
  const policy = (action) => updateMemoryPolicy({ dataRoot, home, vaultRoot: vaultPath, action })
  if (legacy) {
    execFileSync('git', ['init', '-q'], { cwd })
    process.env.OBSIDIAN_MEM_RECALL_MODE = 'assisted'
  } else await policy('enable')
  const save = (title, type = 'gotcha', body = 'RETRYMARK 先生成目标文件。') =>
    callMemoryTool(m, 'mem_write', { type, title, body })
  const calls = [],
    exposures = [],
    proofs = []
  const host = new Context()
  const session = {
    header: { id: 'main', cwd },
    seq: 1,
    events: [],
    snapshotEvents(from, to) {
      return this.events.filter((e) => e.seq >= from && e.seq < to)
    },
  }
  const agent = { session }
  const control = { afterSearch: null, activity: [] }
  const deps = {
    onToolCall: () => control.activity.push('tool'),
    onRecall: () => control.activity.push('recall'),
    config: m.config,
    home,
    resolveBinding: m.bindingFor,
    selectionFor: async (...args) => {
      const selection = await m.services.selectionFor(...args)
      if (!selection || !control.afterCheck) return selection
      return {
        ...selection,
        check: async (...input) => {
          const value = await selection.check(...input)
          await control.afterCheck()
          return value
        },
      }
    },
    contextBrief: async () => ({ coverage: { shown: 0 } }),
    search: async (a, s, e) => {
      calls.push(a)
      const hits = await m.services.search(a, s, e)
      await control.afterSearch?.(a, hits, s)
      return hits
    },
    onEventExposure: (p) => exposures.push(p),
    onEventRecovery: async (proof) => proofs.push(proof),
  }
  if (options.recallLearning) {
    Object.assign(deps, learningHooks({ config: m.config, dataRoot, home }))
  }
  let disposers = registerHooks(host, deps)
  cleanup(async () => {
    for (const fn of disposers) await fn()
  })
  const emit = (type, data) => {
    const ev = { type, data, seq: session.seq++ }
    session.events.push(ev)
    host.emit('session/event', session, ev)
  }
  let turn = 0
  const step = async (text, signal = new AbortController().signal) => {
    const messages = text
      ? [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }]
      : []
    const d = await host.waterfall(
      'agent/pre-step',
      { agent, turn: ++turn, step: turn, signal, messages },
      async () => ({ kind: 'enter', messages }),
    )
    const injected = d.messages.filter((v) => v.source?.kind === 'plugin:obsidian-mem')
    if (!control.drop) for (const msg of injected) emit('user/message', msg)
    return injected.map((m) => m.content[0].text).join('\n')
  }
  const tool = (
    name = 'write',
    path = file,
    error = null,
    args = { file_path: path },
    ok = false,
  ) => {
    const callId = 'tool-' + session.seq
    emit('tool/call', { name, callId, turn, arguments: JSON.stringify(args) })
    emit('tool/result', {
      turn,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: error ? true : ok,
        content: [{ type: 'text', text: error ?? 'ok' }],
      },
    })
  }
  const fail = () => {
    for (let i = 0; i < 3; i++) tool('read', 'private/log.txt', missing)
  }
  const start = async (prompt = 'Inspect this task.') => {
    const msg = await step(prompt)
    calls.length = 0
    return msg
  }
  return {
    home,
    dshHome,
    dataRoot,
    cwd,
    vaultPath,
    save,
    step,
    start,
    tool,
    calls,
    emit,
    replay: (event) => host.emit('session/event', session, event),
    async resume() {
      for (const fn of disposers) await fn()
      disposers = registerHooks(host, deps)
      host.emit('agent/session-start', { agent })
    },
    proofs,
    exposures,
    finish: async (kind = 'completed') => {
      emit('turn/end', { reason: { kind } })
      await host.parallel('session/flush', session)
    },
    control,
    search: m.services.search,
    bindingFor: m.bindingFor,
    flush: () => host.parallel('session/flush', session),
    fail,
    session,
    policy,
    open,
    config: m.config,
  }
}

async function resumeFixture(t, { edit = false, reason = 'completed' } = {}) {
  const f = await setup(t)
  const note = edit ? await f.save(file, 'convention', 'COLOURMARK') : await f.save(failure)
  const cue = edit ? f.tool : f.fail
  f.emit('turn/start', { turn: 1 })
  await f.start()
  f.emit('user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Inspect this task.' }],
  })
  cue()
  assert.match(await f.step(), edit ? /COLOURMARK/u : /RETRYMARK/u)
  const prior = f.session.events.at(-1).data
  await f.finish(reason)
  f.exposures.length = 0
  await f.resume()
  f.emit('session/end-seed', {})
  const ranges = []
  const snapshot = f.session.snapshotEvents.bind(f.session)
  f.session.snapshotEvents = (from, to) => {
    ranges.push([from, to])
    return snapshot(from, to)
  }
  const repeat = async () => {
    f.emit('turn/start', { turn: 2 })
    await f.start()
    cue()
    return f.step()
  }
  return { ...f, repeat, prior, ranges, target: join(f.vaultPath, note.path) }
}

for (const edit of [false, true]) {
  test(
    'DSH resume skips the previous committed ' + (edit ? 'edit' : 'failure') + ' hint',
    async (t) => {
      const f = await resumeFixture(t, { edit })
      // A snapshot exposes whole rows. Only inspect text from matching plugin events.
      for (const { type, data } of f.session.events) {
        if (type === 'user/message' && data.source.kind === 'user')
          Object.defineProperty(data, 'content', { get: () => assert.fail('read user text') })
        if (type === 'tool/result')
          Object.defineProperty(data, 'message', { get: () => assert.fail('read tool result') })
      }
      const text = await f.repeat()
      f.tool('read', 'private/log.txt')
      await f.finish()
      assert.deepEqual([text, f.exposures.length, f.proofs.length], ['', 0, 0])
      assert.equal(f.calls.length, 1)
      assert.equal(f.ranges.length, 1)
    },
  )
}

for (const [scenario, alter, reason] of [
  ['user text', ({ prior }) => (prior.source.kind = 'user')],
  ['foreign plugin', ({ prior }) => (prior.source.kind = 'plugin:other')],
  ['other trigger', ({ prior }) => (prior.source.trigger = 'edit')],
  ['additional content', ({ prior }) => prior.content.push({ type: 'text', text: 'extra' })],
  ['aborted turn', () => {}, 'aborted'],
  ['incomplete turn', ({ emit }) => emit('turn/start', {})],
  ['missing event', ({ session }) => session.events.splice(2, 1)],
  ['compacted history', ({ emit }) => emit('compaction/summary', {})],
  ['inherited seed', ({ emit }) => emit('session/end-seed', { inherited: true })],
  [
    'intervening turn',
    async ({ emit, finish }) => {
      emit('turn/start', {})
      await finish()
    },
  ],
  [
    'forked session',
    ({ session }) => {
      session.header.id = 'fork'
      session.inheritedEventCount = session.seq
    },
  ],
  [
    'unavailable snapshot',
    ({ session }) => {
      session.snapshotEvents = () => {
        throw new Error('unavailable')
      }
    },
  ],
  ['missing snapshot', ({ session }) => delete session.snapshotEvents],
]) {
  test('DSH resume keeps a new hint eligible with ' + scenario, async (t) => {
    const f = await resumeFixture(t, { reason })
    await alter(f)
    assert.match(await f.repeat(), /RETRYMARK/u)
    assert.equal(f.exposures.length, 1)
  })
}

test('DSH resume allows revised Markdown and reads at most the last 256 events', async (t) => {
  const f = await resumeFixture(t)
  await writeFile(f.target, (await readFile(f.target, 'utf8')).replace('RETRYMARK', 'REVISEDMARK'))
  assert.match(await f.repeat(), /REVISEDMARK/u)
  await f.finish()
  await f.resume()
  for (let i = 0; i < 260; i++) f.emit('session/title', {})
  f.ranges.length = 0
  const text = await f.repeat()
  assert.match(text, /REVISEDMARK/u)
  assert.deepEqual(f.ranges, [[f.session.seq - 257, f.session.seq - 1]])
})

test('DSH resume does no history lookup for prompts, ordinary reads, misses or refusal', async (t) => {
  const f = await resumeFixture(t)
  f.emit('turn/start', { turn: 2 })
  await f.start()
  f.tool('read')
  await f.step()
  f.tool('edit', 'unknown.txt')
  await f.step()
  await f.start('不要查记忆。')
  f.fail()
  await f.step()
  assert.deepEqual(f.ranges, [])
})

test('DSH resume does no history lookup with event and legacy failure recall disabled', async (t) => {
  const f = await setup(t, { eventRecall: false, failureRecall: false })
  let reads = 0
  f.session.snapshotEvents = () => {
    reads++
    return []
  }
  await f.resume()
  await f.start()
  f.fail()
  await f.step()
  assert.equal(reads, 0)
})

test('100 ordinary reads never search, 100 confirmed edits search once and deliver one local convention', async (t) => {
  const { start, tool, step, calls, save } = await setup(t)
  await save(file, 'convention', 'COLOURMARK 先核对配色。')
  await start()
  for (let i = 0; i < 100; i++) {
    tool('read')
    assert.equal(await step(), '')
  }
  assert.equal(calls.length, 0)
  let extra = ''
  for (let i = 0; i < 100; i++) {
    tool()
    extra += await step()
  }
  assert.equal(calls.length, 1)
  assert.equal(calls[0][LOCAL_LOOKUP], true)
  assert.equal(calls[0].query, file)
  assert.match(extra, /COLOURMARK/u)
  assert.ok([...extra].length <= 200)
})

test('confirmed missing reads map to the local not-found category once, even across repeated failure runs', async (t) => {
  const { start, tool, step, calls, save, fail } = await setup(t)
  await save(failure)
  await start()
  fail()
  const first = await step()
  tool('read', 'private/log.txt')
  fail()
  await step()
  assert.equal(calls.length, 1)
  assert.equal(calls[0][LOCAL_LOOKUP], true)
  assert.equal(calls[0].query, failure)
  assert.match(first, /RETRYMARK/u)
  assert.ok([...first].length <= 200)
})

test('misses count against the same three lookups as positive cues across tool steps', async (t) => {
  const { start, tool, step, calls, save } = await setup(t)
  await save(file, 'convention', 'COLOURMARK')
  const prompt = await start()
  for (const f of ['unknown.txt', 'unknown.txt', 'theme.txt', 'colours.css', file]) {
    tool('edit', f)
    assert.equal(await step(), '')
  }
  assert.deepEqual(
    calls.map((a) => a.query),
    ['unknown.txt', 'theme.txt', 'colours.css'],
  )
  await start('Now update the workspace.')
  tool()
  const extra = await step()
  assert.match(extra, /COLOURMARK/u)
  assert.ok([...(prompt + extra)].length <= 900)
})

test('stale source is discarded before sending and never suppresses a subsequent prompt', async (t) => {
  const { start, tool, step, save, control, vaultPath } = await setup(t)
  const note = await save(file, 'convention', 'COLOURMARK')
  await start()
  const target = join(vaultPath, note.path)
  control.afterSearch = async () =>
    writeFile(target, (await readFile(target, 'utf8')).replace('COLOURMARK', 'CURRENTMARK'))
  tool()
  assert.doesNotMatch(await step(), /COLOURMARK/u)
  control.afterSearch = null
  assert.match(await step(file), /CURRENTMARK/u)
})

async function agFixture(t) {
  const f = await setup(t)
  const { home, cwd, dataRoot, dshHome, config, save } = f
  await saveAntigravityConfig({ dataRoot, config })
  const conversationId = 'antigravity-main'
  const lastUserInput = 'Inspect this task.'
  const transcriptPath = join(home, 'activity.jsonl')
  const writeTurn = async (i, content = lastUserInput) =>
    writeFile(
      transcriptPath,
      JSON.stringify({
        step_index: i,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content,
      }) + '\n',
    )
  await writeTurn(0)
  const io = { home, dshHome, dataRoot, out: { write() {} } }
  const invoke = async (hookEventName, input = {}) => {
    const reply = await antigravity(
      { conversationId, cwd, workspacePaths: [cwd], transcriptPath, hookEventName, ...input },
      io,
    )
    return reply.injectSteps?.map((s) => s.systemMessage.systemMessage).join('\n') ?? ''
  }
  const pre = (invocationNum, more) =>
    invoke('PreInvocation', { invocationNum, lastUserInput, ...more })
  const post = (stepIdx, error = null, edit = null) =>
    invoke('PostToolUse', {
      stepIdx,
      toolCall: {
        id: 'operation-' + stepIdx,
        ...(edit
          ? {
              name: 'write_to_file',
              args: { TargetFile: join(cwd, edit), CodeContent: 'UNSENT_BODY' },
            }
          : { name: 'run_command', args: { CommandLine: 'test PRIVATE_ARGUMENT' } }),
      },
      ...(error ? { error } : { toolResult: { success: true } }),
    })
  const snapshot = () => readConversationState({ dataRoot, conversationId })
  const fail = async () => {
    for (let i = 1; i <= 3; i++)
      assert.equal(await post(i, 'ENOENT: no such file or directory PRIVATE_LOG'), '')
  }
  await save(failure.replace('read', 'run_command'))
  const note = await save(file, 'convention', 'COLOURMARK')
  return {
    io,
    settings: (patch) => saveAntigravityConfig({ dataRoot, config: { ...config, ...patch } }),
    invoke,
    transcriptPath,
    pre,
    post,
    snapshot,
    fail,
    writeTurn,
    cwd,
    target: join(f.vaultPath, note.path),
  }
}

test('Antigravity reopens a sanitized clue only once at PreInvocation, and refreshes the budget on identical new user input', async (t) => {
  const { pre, post, snapshot, fail, writeTurn } = await agFixture(t)
  await pre(1)
  await fail()
  assert.doesNotMatch(JSON.stringify(await snapshot()), /RETRYMARK|PRIVATE_LOG|PRIVATE_ARGUMENT/u)
  assert.match(await pre(2), /RETRYMARK/u)
  await post(4, null, file)
  assert.doesNotMatch(await pre(3), /MARK/u)
  await writeTurn(5)
  await pre(4)
  await post(6, null, file)
  assert.doesNotMatch(JSON.stringify(await snapshot()), /UNSENT_BODY|COLOURMARK/u)
  assert.match(await pre(5), /COLOURMARK/u)
  assert.doesNotMatch(await pre(6), /MARK/u)
})

test('Antigravity cancels a pending clue on recovery, refusal or a scope change', async (t) => {
  const { pre, post, snapshot, fail, cwd } = await agFixture(t)
  await pre(1)
  await fail()
  await post(4)
  assert.doesNotMatch(await pre(2), /RETRYMARK/u)
  await post(5, null, file)
  assert.equal(await pre(3, { lastUserInput: '不要查记忆。' }), '')
  assert.doesNotMatch(JSON.stringify((await snapshot()).events), /palette/u)
  await pre(4)
  await post(6, null, file)
  const other = join(cwd, 'other')
  await mkdir(other)
  assert.doesNotMatch(await pre(5, { cwd: other, workspacePaths: [other] }), /MARK/u)
  assert.doesNotMatch(JSON.stringify((await snapshot()).events), /palette/u)
})

async function codexFixture(t, config) {
  const { open, save, cwd, home } = await setup(t, config)
  const note = await save(failure.replace('read', 'exec_command'))
  const session_id = 'codex-test'
  const transcript_path = join(home, 'synthetic-rollout.jsonl')
  const row = (type, payload) => ({ type, payload })
  const event = (type, turn_id, extra = {}) => row('event_msg', { type, turn_id, ...extra })
  const lines = [
    row('session_meta', { id: session_id, source: 'exec', thread_source: 'user', cwd }),
  ]
  const submit = async (turn_id, prompt, options = {}) => {
    lines.push(event('task_started', turn_id), row('turn_context', { turn_id, cwd }))
    await writeFile(transcript_path, lines.map((r) => JSON.stringify(r) + '\n').join(''))
    const input = {
      session_id,
      transcript_path,
      turn_id,
      prompt,
      cwd,
      hook_event_name: 'UserPromptSubmit',
    }
    const run = () =>
      codex(JSON.stringify(input), {
        open: () => {
          const m = open()
          return {
            ...m,
            services: {
              ...m.services,
              close: async () => {
                await m.services.close()
                await options.close?.({ input, transcript_path, memory: m })
              },
            },
          }
        },
        out: { write() {} },
      })
    if (options.duplicate) return Promise.all([run(), run()])
    const answer = await run()
    lines.push(
      event('item_completed', turn_id, {
        item: { type: 'UserMessage', content: [{ type: 'text', text: prompt }] },
      }),
    )
    return answer.hookSpecificOutput?.additionalContext ?? ''
  }
  const finish = (id, restored = false, where = cwd) => {
    for (let i = 0; i < (restored ? 4 : 3); i++) {
      const call_id = 'tool-' + i
      lines.push(
        row('response_item', {
          type: 'function_call',
          name: 'exec_command',
          call_id,
          arguments: JSON.stringify({ cmd: 'test PRIVATE_ARGUMENT' }),
        }),
        event('item_completed', id, {
          item: {
            type: 'CommandExecution',
            id: call_id,
            source: 'unified_exec_startup',
            cwd: pathToFileURL(where).href,
            status: i === 3 ? 'completed' : 'failed',
            exit_code: i === 3 ? 0 : 1,
            aggregated_output: i === 3 ? 'ok' : 'ENOENT: no such file or directory PRIVATE_LOG',
          },
        }),
        row('response_item', { type: 'function_call_output', call_id, output: 'ENOENT' }),
      )
    }
    lines.push(event('task_complete', id))
  }
  return { submit, finish, home, lines, target: join(home, 'vault', note.path) }
}

test('Codex automatic recall off suppresses even an exact prompt match', async (t) => {
  const { submit } = await codexFixture(t, { injectBrief: false })
  assert.equal(await submit('first', failure.replace('read', 'exec_command')), '')
})

test('AG automatic recall off pauses exact prompt lookups and can resume on a fresh request', async (t) => {
  const { pre, snapshot, writeTurn, settings } = await agFixture(t)
  await settings({ injectBrief: false })
  await writeTurn(1, file)
  assert.equal(await pre(1, { lastUserInput: file }), '')
  assert.equal((await snapshot()).events, null)
  await settings({ injectBrief: true })
  await writeTurn(2, file)
  assert.match(await pre(2, { lastUserInput: file }), /COLOURMARK/u)
})

test('Codex only continues the immediately preceding verified root failure', async (t) => {
  const { submit, finish, home } = await codexFixture(t)
  await submit('first', 'Inspect this task.')
  finish('first', true)
  assert.doesNotMatch(await submit('next', '继续'), /RETRYMARK/u)
  finish('next', false, home)
  assert.doesNotMatch(await submit('again', '继续'), /RETRYMARK/u)
  finish('again')
  assert.doesNotMatch(await submit('fresh', 'Switch topic'), /RETRYMARK/u)
  finish('fresh')
  assert.doesNotMatch(await submit('refused', '不要查记忆。'), /RETRYMARK/u)
  finish('refused')
  assert.doesNotMatch(await submit('task', '继续'), /RETRYMARK/u)
  finish('task')
  const answer = await submit('final', '继续')
  assert.match(answer, /RETRYMARK/u)
  assert.doesNotMatch(answer, /PRIVATE_ARGUMENT|PRIVATE_LOG/u)
})

test('DSH exposes verified delivery then same-target recovery only on a completed turn', async (t) => {
  const { start, tool, step, save, fail, finish, proofs, exposures } = await setup(t)
  const note = await save(failure)
  await start()
  fail()
  await step()
  assert.equal(exposures.length, 1)
  tool('read', 'private/log.txt')
  assert.equal(proofs.length, 0)
  await finish()
  assert.equal(proofs.length, 1)
  const proof = proofs[0]
  assert.equal(proof.sources[0].path, note.path)
  assert.match(proof.sources[0].hash, /^[a-f0-9]{64}$/u)
  assert.ok(proof.failureSeq < proof.deliverySeq && proof.deliverySeq < proof.successSeq)
  assert.equal(proof.grade, 'excerpt')
  assert.equal(proof.promptHits, 0)
  assert.equal(exposures[0].successSeq, undefined)
  assert.equal(JSON.stringify(proof).includes('private/log.txt'), false)
})

for (const mode of ['cancel', 'relapse', 'drop', 'unrelated', 'uncertain', 'new-kind']) {
  test('no positive recovery on ' + mode, async (t) => {
    const { start, tool, step, save, fail, finish, proofs, control } = await setup(t)
    await save(failure)
    await start()
    fail()
    control.drop = mode === 'drop'
    assert.match(await step(), /RETRYMARK/u)
    if (mode === 'new-kind') tool('read', 'private/log.txt', 'EACCES: permission denied')
    tool(
      'read',
      mode === 'unrelated' ? 'private/other.txt' : 'private/log.txt',
      null,
      undefined,
      mode === 'uncertain' ? null : false,
    )
    if (mode === 'relapse') tool('read', 'private/log.txt', missing)
    await finish(mode === 'cancel' ? 'aborted' : 'completed')
    assert.equal(proofs.length, 0)
  })
}

test('DSH skips unsafe inputs and ambiguous writes, cancels a resolved pending failure and prefers a failure over a simultaneous edit', async (t) => {
  const { start, tool, step, save, fail, calls, emit } = await setup(t)
  await save(failure)
  await save(file, 'convention', 'COLOURMARK')
  await start()
  for (const path of [
    '.env',
    '../palette.properties',
    '.hidden/palette.properties',
    'index.js',
    'main.js',
    'secrets.txt',
    'credential.json',
    'private.key',
    'ghp_12345678901234567890123.txt',
  ])
    tool('edit', path)
  tool('mem_write')
  tool('write', file, null, { file_path: file, content: 'Bearer example-test-token' })
  tool('bash', null, null, { command: 'echo abc > palette.properties' })
  tool('write', file, null, { file_path: file, files: ['x'] })
  tool('edit', file, null, undefined, null)
  emit('tool/ptc-dispatch', {
    rootCallId: 'root',
    name: 'write',
    arguments: { file_path: file },
    isError: false,
  })
  fail()
  tool('read', 'private/log.txt')
  assert.equal(await step(), '')
  assert.equal(calls.length, 0)
  tool()
  fail()
  assert.match(await step(), /RETRYMARK/u)
  assert.equal(calls.length, 1)
})

test('DSH discards in-flight aborts, recovery and scope revocation', async (t) => {
  const { start, tool, step, save, fail, control, policy } = await setup(t)
  await save(failure)
  await start()
  const a = new AbortController()
  control.afterSearch = () => a.abort()
  fail()
  assert.equal(await step(null, a.signal), '')
  control.afterSearch = null
  await start('Please try again.')
  control.afterSearch = () => tool('read', 'private/log.txt')
  fail()
  assert.equal(await step(), '')
  control.afterSearch = null
  await start('Another attempt.')
  control.afterSearch = () => policy('disable')
  fail()
  assert.equal(await step(), '')
})

test('DSH refusal, autonomous mode and independent failure switch remain silent', async (t) => {
  const { start, tool, step, save, fail, calls } = await setup(t, { failureRecall: false })
  await save(failure)
  await save(file, 'convention', 'COLOURMARK')
  await start('不要查记忆。')
  tool()
  assert.equal(await step(), '')
  process.env.OBSIDIAN_MEM_RECALL_MODE = 'autonomous'
  await start('Inspect the task.')
  tool()
  assert.equal(await step(), '')
  process.env.OBSIDIAN_MEM_RECALL_MODE = 'automatic'
  await start('Inspect the task.')
  fail()
  assert.equal(await step(), '')
  assert.equal(calls.length, 0)
  tool()
  assert.match(await step(), /COLOURMARK/u)
})

test('Antigravity remembers only the delivered version and releases a revised note', async (t) => {
  const { pre, post, snapshot, writeTurn, target } = await agFixture(t)
  await pre(1)
  await post(1, null, file)
  assert.match(await pre(2), /COLOURMARK/u)
  const state = await snapshot()
  assert.doesNotMatch(JSON.stringify(state.events), /palette|COLOURMARK/u)
  await writeTurn(2, file)
  assert.doesNotMatch(await pre(3, { lastUserInput: file }), /COLOURMARK/u)
  await writeFile(target, (await readFile(target, 'utf8')).replace('COLOURMARK', 'REVISEDMARK'))
  await writeTurn(3, file)
  assert.match(await pre(4, { lastUserInput: file }), /REVISEDMARK/u)
})

test('a complete leading gotcha sentence can fit when the regular excerpt is too long', async (t) => {
  const { start, save, fail, step } = await setup(t)
  const opening = 'RETRYMARK 先生成配置再读取目标文件。'
  await save(
    failure,
    'gotcha',
    opening + '历史排查记录显示校验程序的默认工作目录在临时项目目录中。'.repeat(10),
  )
  await start()
  fail()
  const msg = await step()
  assert.ok(msg.endsWith(opening))
  assert.ok([...msg].length <= 200)
})

for (const body of [
  'RETRYMARK ' + 'a'.repeat(250),
  'RETRYMARK 应当执行生成步骤。但是仅限未发布构建。' + '补充原因。'.repeat(50),
]) {
  test('no incomplete or misleading excerpt when shortened, length ' + body.length, async (t) => {
    const { start, save, fail, step } = await setup(t)
    await save(failure, 'gotcha', body)
    await start()
    fail()
    assert.equal(await step(), '')
  })
}

test('a delivered prompt spends the same quota across tool steps, including Unicode characters', async (t) => {
  const { start, save, tool, calls, step } = await setup(t, { recallBudgetChars: 256 })
  await save(file, 'convention', 'COLOURMARK')
  await save('Resonant River Guidelines', 'gotcha', '🌈'.repeat(67))
  const prompt = await start('Resonant River Guidelines')
  assert.match(prompt, /🌈/u)
  assert.ok([...prompt].length > 166)
  tool()
  assert.equal(await step(), '')
  assert.equal(calls.length, 0)
})

test('default budget permits real prompt and event hits and counts prior exposure for feedback', async (t) => {
  const { start, save, fail, step, finish, tool, proofs } = await setup(t)
  await save(failure)
  await save('Resonant River Guidelines', 'gotcha', 'PROMPTMARK')
  const prompt = await start('Resonant River Guidelines')
  assert.match(prompt, /PROMPTMARK/u)
  fail()
  const msg = await step()
  assert.match(msg, /RETRYMARK/u)
  assert.ok([...(prompt + msg)].length <= 900)
  tool('read', 'private/log.txt')
  await finish()
  assert.equal(proofs[0].promptHits, 1)
})

test('a single event needs an exact basename, valid direct local source and matching active type', async (t) => {
  const { start, save, tool, step } = await setup(t)
  await save('notpalette.properties', 'convention', 'PREFIXMARK')
  await save('palette.properties.bak', 'convention', 'SUFFIXMARK')
  await save(file, 'gotcha', 'WRONGTYPE')
  await start()
  tool()
  assert.equal(await step(), '')
})

test('a verified project can finish a slow lookup and still recheck authority before delivery', async (t) => {
  const f = await setup(t)
  execFileSync('git', ['init', '-q'], { cwd: f.cwd })
  await f.save(failure)
  await f.start()
  let checked = 0
  f.control.afterCheck = () => {
    checked++
  }
  f.control.afterSearch = () => delay(560)
  f.fail()
  assert.match(await f.step(), /RETRYMARK/u)
  assert.ok(checked > 0)
})

test('plain workspace hints allow for Windows file latency and keep the short deadline elsewhere', async (t) => {
  const f = await setup(t)
  await f.save(failure)
  await f.start()
  f.control.afterSearch = () => delay(560)
  f.fail()
  const delivered = (await f.step()).includes('RETRYMARK')
  assert.equal(delivered, process.platform === 'win32')
})

test('event deadline also covers a search implementation which ignores cancellation', async (t) => {
  const { start, save, tool, step, control } = await setup(t)
  await save(file, 'convention', 'COLOURMARK')
  await start()
  let guard
  let timer
  control.afterSearch = (_args, _hits, signal) => {
    guard = signal
    // The fallback bounds a broken implementation as well. Only the real
    // deadline may cancel the lookup. Resolve late so a leaked result fails.
    return new Promise((resolve) => {
      timer = setTimeout(resolve, process.platform === 'win32' ? 2800 : 850)
    })
  }
  t.after(() => clearTimeout(timer))
  tool()
  assert.equal(await step(), '')
  assert.equal(guard?.aborted, true)
  control.afterSearch = null
  assert.match(await step(file), /COLOURMARK/u)
})

for (const transition of ['legacy', 'enabled', 'unbound']) {
  test('legacy event revalidates binding before injection: ' + transition, async (t) => {
    const { start, save, step, tool, cwd, control, policy } = await setup(t, {}, true)
    await save(file, 'convention', 'LOCALMARK')
    await start()
    control.afterSearch = async () => {
      if (transition === 'enabled') await policy('enable')
      if (transition === 'unbound') await writeFile(join(cwd, '.obsidian-mem'), '{}')
    }
    tool()
    const text = await step()
    if (transition === 'legacy') assert.match(text, /LOCALMARK/u)
    else assert.equal(text, '')
  })
}

test('pre-existing in-flight tool calls cannot qualify as a response to a reminder', async (t) => {
  const { start, save, fail, step, finish, emit, proofs } = await setup(t)
  await save(failure)
  await start()
  fail()
  emit('tool/call', {
    name: 'read',
    callId: 'early',
    arguments: JSON.stringify({ file_path: 'private/log.txt' }),
  })
  assert.match(await step(), /RETRYMARK/u)
  emit('tool/result', {
    message: { role: 'tool', toolCallId: 'early', content: [], isError: false },
  })
  await finish()
  assert.equal(proofs.length, 0)
})

test('Antigravity refuses a revoked event during adapter shutdown without recording it as seen', async (t) => {
  const { pre, post, snapshot, io, target } = await agFixture(t)
  await pre(1)
  await post(1, null, file)
  const { openMemory: openAG } = await import('../antigravity/server.mjs')
  io.open = async (args) => {
    const opened = await openAG(args)
    return {
      ...opened,
      services: {
        ...opened.services,
        close: async () => {
          await opened.services.close()
          await writeFile(
            target,
            (await readFile(target, 'utf8')).replace('COLOURMARK', 'UPDATEDMARK'),
          )
        },
      },
    }
  }
  assert.doesNotMatch(await pre(2), /COLOURMARK/u)
  assert.equal((await snapshot()).recallState?.event, undefined)
})

test('Antigravity overlapping recovery or refusal supersedes an in-flight lookup', async (t) => {
  const { pre, post, snapshot, io, fail } = await agFixture(t)
  await pre(1)
  await fail()
  const { openMemory: openAG } = await import('../antigravity/server.mjs')
  io.open = async (args) => {
    const opened = await openAG(args)
    return {
      ...opened,
      services: {
        ...opened.services,
        search: async (...input) => {
          const hits = await opened.services.search(...input)
          await pre(3, { lastUserInput: '不要查记忆。' })
          return hits
        },
      },
    }
  }
  assert.doesNotMatch(await pre(2), /RETRYMARK/u)
  assert.equal((await snapshot()).recallOptOut, true)
  await post(4, null, file)
  assert.equal((await snapshot()).events, null)
})

test('Antigravity ignores duplicate tool IDs and does not grant a new turn on disappearing transcript metadata', async (t) => {
  const { pre, post, snapshot, invoke } = await agFixture(t)
  await pre(1)
  for (const stepIdx of [1, 2, 3]) {
    await invoke('PostToolUse', {
      stepIdx,
      toolCall: { id: 'echo', name: 'run_command', args: { CommandLine: 'test PRIVATE_ARGUMENT' } },
      error: 'ENOENT',
    })
  }
  assert.doesNotMatch(await pre(2), /RETRYMARK/u)
  await post(4, null, file)
  assert.match(await pre(3), /COLOURMARK/u)
  await pre(4, { transcriptPath: null })
  assert.equal((await snapshot()).turnCount, 1)
})

test('AG compaction discards queued clues without claiming a second user request', async (t) => {
  const { pre, post, snapshot, transcriptPath } = await agFixture(t)
  await pre(1)
  await post(1, null, file)
  const summary = JSON.stringify({
    step_index: 2,
    type: 'USER_INPUT',
    source: 'SYSTEM',
    content: '<CONTEXT_SUMMARY>summary</CONTEXT_SUMMARY>',
  })
  await writeFile(transcriptPath, summary + '\n')
  assert.doesNotMatch(await pre(2), /COLOURMARK/u)
  assert.equal((await snapshot()).turnCount, 1)
  assert.equal((await snapshot()).events, null)
})

test('DSH drops exposed but uncommitted events without suppressing a genuine prompt', async (t) => {
  const { start, save, step, control, tool } = await setup(t)
  await save(file, 'convention', 'COLOURMARK')
  await start()
  control.drop = true
  tool()
  assert.match(await step(), /COLOURMARK/u)
  control.drop = false
  assert.match(await step(file), /COLOURMARK/u)
})

test('AG reconciles a late transcript with the prompt fallback without granting a second budget', async (t) => {
  const { pre, post, snapshot, writeTurn } = await agFixture(t)
  await pre(1, { transcriptPath: null })
  await post(1, null, file)
  assert.match(await pre(2, { transcriptPath: null }), /COLOURMARK/u)
  await pre(3)
  for (let i = 2; i <= 4; i++) await post(i, 'ENOENT')
  assert.doesNotMatch(await pre(4), /RETRYMARK/u)
  assert.equal((await snapshot()).turnCount, 1)
  await writeTurn(5)
  await pre(5)
  assert.equal((await snapshot()).turnCount, 2)
})

for (const flag of ['eventRecall', 'enabled', 'failureRecall']) {
  test('AG invalidates queued failure while ' + flag + ' is disabled', async (t) => {
    const { pre, post, snapshot, settings, fail } = await agFixture(t)
    await pre(1)
    await fail()
    await settings({ [flag]: false })
    await post(4)
    await settings({ [flag]: true })
    assert.doesNotMatch(await pre(2), /RETRYMARK/u)
    assert.ok(!(await snapshot()).events?.pending)
  })

  test('AG rechecks ' + flag + ' before deferred delivery', async (t) => {
    const { pre, snapshot, io, settings, fail } = await agFixture(t)
    await pre(1)
    await fail()
    const { openMemory: openAG } = await import('../antigravity/server.mjs')
    io.open = async (args) => {
      const opened = await openAG(args)
      return {
        ...opened,
        services: {
          ...opened.services,
          close: async () => {
            await opened.services.close()
            await settings({ [flag]: false })
          },
        },
      }
    }
    assert.doesNotMatch(await pre(2), /RETRYMARK/u)
    assert.equal((await snapshot()).recallState?.event, undefined)
  })
}

test('DSH a paired user cancellation clears the pending run before lookup', async (t) => {
  const { start, save, fail, step, tool, calls } = await setup(t)
  await save(failure)
  await start()
  fail()
  tool('read', 'private/log.txt', 'Canceled by user')
  tool('read', 'private/log.txt', missing)
  assert.equal(await step(), '')
  assert.equal(calls.length, 0)
})

for (const text of [
  '<environment_context>cwd</environment_context>不要查记忆。',
  '不要查记忆。',
  'Move to a new topic.',
  'Inspect this task.',
]) {
  test(
    'DSH a committed user message cancels a pending response during lookup: ' + text,
    async (t) => {
      const { start, save, step, control, emit, fail, proofs, exposures } = await setup(t)
      await save(failure)
      await start()
      fail()
      control.afterSearch = () =>
        emit('user/message', {
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text }],
        })
      assert.equal(await step(), '')
      assert.equal(proofs.length + exposures.length, 0)
    },
  )
}

test('DSH the claimed prompt itself can be committed before the first tool', async (t) => {
  const { start, save, step, emit, fail } = await setup(t)
  await save(failure)
  await start()
  emit('user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Inspect this task.' }],
  })
  fail()
  assert.match(await step(), /RETRYMARK/u)
})

test('AG honors refusal even when the workspace is unknown', async (t) => {
  const { pre, snapshot, fail } = await agFixture(t)
  await pre(1)
  await fail()
  await pre(2, { lastUserInput: '不要查记忆。', cwd: null, workspacePaths: [] })
  assert.equal((await snapshot()).recallOptOut, true)
  assert.equal((await snapshot()).events, null)
  assert.doesNotMatch(await pre(3, { lastUserInput: '' }), /RETRYMARK/u)
})

test('DSH does not count soft command failures as recovery even when the host reports completion', async (t) => {
  const { start, save, step, tool, emit, proofs, finish } = await setup(t)
  await save(failure.replace('read', 'bash'))
  await start()
  const args = { command: 'test synthetic' }
  for (let i = 0; i < 3; i++) tool('bash', null, 'ENOENT', args)
  assert.match(await step(), /RETRYMARK/u)
  emit('tool/call', { name: 'bash', callId: 'falseSuccess', arguments: JSON.stringify(args) })
  emit('tool/result', {
    message: {
      role: 'tool',
      toolCallId: 'falseSuccess',
      isError: false,
      content: [{ type: 'text', text: 'exit code 1' }],
    },
  })
  await finish()
  assert.equal(proofs.length, 0)
})

test('DSH rechecks enabled after search', async (t) => {
  const { start, save, step, control, config, fail } = await setup(t)
  await save(failure)
  await start()
  fail()
  control.afterSearch = () => {
    config.enabled = false
  }
  assert.equal(await step(), '')
})

test('Codex rejects a transcript aborted during shutdown', async (t) => {
  const { submit, finish } = await codexFixture(t)
  await submit('first', 'Inspect this task.')
  finish('first')
  const res = await submit('second', '继续', {
    close: async ({ transcript_path }) =>
      appendFile(
        transcript_path,
        JSON.stringify({
          type: 'event_msg',
          payload: { type: 'turn_aborted', turn_id: 'second' },
        }) + '\n',
      ),
  })
  assert.doesNotMatch(res, /RETRYMARK/u)
})

test('Codex consumes the previous evidence only once across concurrent submissions', async (t) => {
  const { submit, finish } = await codexFixture(t)
  await submit('first', 'Inspect this task.')
  finish('first')
  const replies = await submit('second', '继续', { duplicate: true })
  assert.equal(
    replies.filter((reply) => reply.hookSpecificOutput?.additionalContext.includes('RETRYMARK'))
      .length,
    1,
  )
})

test('Codex conflicting prior user_message invalidates the structured witness', async (t) => {
  const { submit, finish, lines } = await codexFixture(t)
  await submit('first', 'Inspect this task.')
  lines.push({ type: 'event_msg', payload: { type: 'user_message', message: '不要查记忆。' } })
  finish('first')
  assert.doesNotMatch(await submit('second', '继续'), /RETRYMARK/u)
})

test('AG rejects delayed tool results older than a newly verified user step', async (t) => {
  const { pre, writeTurn, fail } = await agFixture(t)
  await pre(1, { lastUserInput: '不要查记忆。' })
  await writeTurn(9)
  await pre(2)
  await fail()
  assert.doesNotMatch(await pre(3), /RETRYMARK/u)
})

test('DSH unknown failures invalidate a queued run even before a confirmed retry', async (t) => {
  const { save, start, step, proofs, tool, fail, finish } = await setup(t)
  await save(failure)
  await start()
  fail()
  tool('read', 'private/log.txt', 'Unknown error')
  assert.equal(await step(), '')
  tool('read', 'private/log.txt')
  await finish()
  assert.equal(proofs.length, 0)
})

test('DSH never credits a gotcha that explicitly identifies a different tool', async (t) => {
  const { save, start, step, proofs, tool, fail, finish } = await setup(t)
  await save(failure.replace('read', 'bash'))
  await start()
  fail()
  await step()
  tool('read', 'private/log.txt')
  await finish()
  assert.equal(proofs.length, 0)
})

test('Codex respects event recall settings changed during shutdown', async (t) => {
  const { submit, finish } = await codexFixture(t)
  await submit('first', 'Inspect this task.')
  finish('first')
  const res = await submit('second', '继续', {
    close: async ({ memory }) =>
      saveSettings(memory.dataRoot, { ...memory.config, eventRecall: false }),
  })
  assert.doesNotMatch(res, /RETRYMARK/u)
})

for (const change of ['settings', 'policy', 'source', 'abort']) {
  test('Codex checks ' + change + ' after waiting for the final prompt lock', async (t) => {
    const { submit, finish, target } = await codexFixture(t)
    await submit('first', 'Inspect this task.')
    finish('first')
    let pending, path
    const answer = await submit('second', '继续', {
      close: async ({ memory, transcript_path }) => {
        const { dataRoot, config, home } = memory
        const dir = join(dataRoot, 'prompt-recall')
        path = join(
          dir,
          (await readdir(dir)).find((p) => p.endsWith('.json')),
        )
        const release = await acquirePrivateLock({ path, root: dataRoot })
        pending = delay(65)
          .then(async () => {
            if (change === 'settings') saveSettings(dataRoot, { ...config, eventRecall: false })
            if (change === 'policy')
              await updateMemoryPolicy({
                home,
                dataRoot,
                vaultRoot: config.vaultPath,
                action: 'disable',
              })
            if (change === 'source')
              await writeFile(
                target,
                (await readFile(target, 'utf8')).replace('RETRYMARK', 'REVISED'),
              )
            if (change === 'abort')
              await appendFile(
                transcript_path,
                JSON.stringify({
                  type: 'event_msg',
                  payload: { type: 'turn_aborted', turn_id: 'second' },
                }) + '\n',
              )
          })
          .finally(release)
      },
    })
    await pending
    const state = JSON.parse(await readFile(path, 'utf8'))
    assert.doesNotMatch(answer, /RETRYMARK/u)
    assert.equal(state.recall.event, undefined)
  })
}

for (const change of ['settings', 'policy', 'source']) {
  test('AG checks ' + change + ' after waiting for the final session lock', async (t) => {
    const { pre, post, snapshot, settings, io, target } = await agFixture(t)
    await pre(1)
    await post(1, null, file)
    const { openMemory: openAG } = await import('../antigravity/server.mjs')
    let pending
    io.open = async (args) => {
      const m = await openAG(args)
      return {
        ...m,
        services: {
          ...m.services,
          close: async () => {
            await m.services.close()
            const entered = Promise.withResolvers()
            pending = updateConversationState({
              dataRoot: io.dataRoot,
              conversationId: 'antigravity-main',
              update: async (cur) => {
                entered.resolve()
                await delay(80)
                if (change === 'settings') await settings({ eventRecall: false })
                if (change === 'policy')
                  await updateMemoryPolicy({
                    home: io.home,
                    dataRoot: io.dataRoot,
                    vaultRoot: m.config.vaultPath,
                    action: 'disable',
                  })
                if (change === 'source')
                  await writeFile(
                    target,
                    (await readFile(target, 'utf8')).replace('COLOURMARK', 'REVISED'),
                  )
                return cur
              },
            })
            await entered.promise
          },
        },
      }
    }
    const answer = await pre(2)
    await pending
    assert.doesNotMatch(answer, /COLOURMARK/u)
    assert.equal((await snapshot()).recallState?.event, undefined)
  })
}

test('DSH verifies the source again after the last scope check even with no attached brief', async (t) => {
  const { save, step, start, tool, control, calls, vaultPath } = await setup(t)
  const note = await save(file, 'convention', 'COLOURMARK')
  const path = join(vaultPath, note.path)
  await start()
  let checks = 0
  control.afterCheck = async () => {
    if (++checks === 2)
      await writeFile(path, (await readFile(path, 'utf8')).replace('COLOURMARK', 'REVISEDMARK'))
  }
  tool()
  assert.equal(await step(), '')
  assert.equal(calls.length, 1)
  assert.ok(checks >= 2)
  control.afterCheck = null
  assert.match(await step(file), /REVISEDMARK/u)
})

test('DSH revising a gotcha in the final successful scope check prevents exposure and recovery', async (t) => {
  const { save, start, step, fail, tool, control, finish, calls, exposures, proofs, vaultPath } =
    await setup(t)
  const note = await save(failure)
  const path = join(vaultPath, note.path)
  // Measure the actual delivery path so an extra awaited check cannot silently
  // move the injected change earlier than the last asynchronous scope check.
  await start()
  let deliveryChecks = 0
  control.afterCheck = () => deliveryChecks++
  control.drop = true
  fail()
  assert.match(await step(), /RETRYMARK/u)
  assert.ok(deliveryChecks > 0)
  await finish('aborted')

  control.drop = false
  control.afterCheck = null
  await start('Try the request again.')
  let checks = 0
  control.afterCheck = async () => {
    if (++checks === deliveryChecks)
      await writeFile(path, (await readFile(path, 'utf8')).replace('RETRYMARK', 'NEWADVICE'))
  }
  fail()
  const message = await step()
  tool('read', 'private/log.txt')
  await finish()
  assert.deepEqual(
    {
      message,
      queries: calls.length,
      exposures: exposures.length,
      recoveries: proofs.length,
      checks,
    },
    { message: '', queries: 1, exposures: 0, recoveries: 0, checks: deliveryChecks },
  )
  control.afterCheck = null
  assert.match(await step(failure), /NEWADVICE/u)
})

for (const legacy of [true, false]) {
  test(
    'DSH learns only after a verified local recovery in ' +
      (legacy ? 'project' : 'unified') +
      ' mode',
    async (t) => {
      const f = await setup(t, { autoCapture: true, recallLearning: true }, legacy)
      if (!legacy) await f.policy('enable-capture')
      await f.save(failure)
      const inspect = () =>
        JSON.parse(
          execFileSync(
            process.execPath,
            ['lib/recall-learning-cli.js', 'status', f.vaultPath, f.cwd],
            { env: { ...process.env, HOME: f.home, USERPROFILE: f.home } },
          ),
        )
      await f.start()
      f.tool('read', 'private/log.txt')
      assert.equal(inspect().associations, 0)
      f.fail()
      assert.match(await f.step(), /RETRYMARK/u)
      f.tool('read', 'private/log.txt')
      await f.finish()
      const state = inspect()
      assert.equal(state.associations, 1)
      assert.equal(state.exposures, 1)
      assert.equal(state.versions, 1)
    },
  )
}

const learning = { autoCapture: true, recallLearning: true }

for (const legacy of [true, false]) {
  test(
    'DSH breaks only automatic prompt ties in ' + (legacy ? 'project' : 'unified') + ' mode',
    async (t) => {
      const f = await setup(t, learning, legacy)
      if (!legacy) {
        execFileSync('git', ['init', '-q'], { cwd: f.cwd })
        await f.policy('enable-capture')
      }
      const save = (word) =>
        f.save(failure + ' ' + word, 'gotcha', 'Inspect gradient archive path sample ' + word + '.')
      const zulu = await save('zulu')
      await f.start()
      f.fail()
      assert.match(await f.step(), /zulu/u)
      f.tool('read', 'private/log.txt')
      await f.finish()
      const aria = await save('aria')
      const query = 'gradient archive path'
      const manual = async () => (await f.search({ query })).map((h) => h.path)
      assert.deepEqual(await manual(), [aria.path, zulu.path])
      const prompt = async (first) => {
        await f.resume()
        const text = await f.start(query)
        assert.match(text, /aria/u)
        assert.match(text, /zulu/u)
        assert.equal(text.indexOf('aria') < text.indexOf('zulu'), first === 'aria', text)
      }
      await prompt('zulu')
      assert.deepEqual(await manual(), [aria.path, zulu.path])
      for (const key of ['autoCapture', 'recallLearning']) {
        f.config[key] = false
        await prompt('aria')
        f.config[key] = true
      }
      f.config.eventRecall = false
      await prompt('zulu')
      if (!legacy) {
        // Preserve higher-scoring, exact and named evidence even with a learned peer.
        for (const label of ['score:9999', 'title-exact', 'context:reference']) {
          f.control.afterSearch = (_, hits) => {
            const labels = hits[0].scoreSignals
            if (label.startsWith('score:'))
              labels.splice(
                labels.findIndex((v) => v.startsWith('score:')),
                1,
                label,
              )
            else if (label.startsWith('context:'))
              labels.splice(labels.indexOf('context:here'), 1, label)
            else labels.push(label)
          }
          await prompt('aria')
        }
        f.control.afterSearch = null
        await f.resume()
        f.control.afterCheck = () => {
          f.config.autoCapture = false
        }
        const text = await f.start(query)
        assert.ok(!text.includes('zulu') || text.indexOf('aria') < text.indexOf('zulu'), text)
        f.control.afterCheck = null
        f.config.autoCapture = true
        const next = await f.start(query)
        assert.ok(next.includes('zulu') && next.indexOf('zulu') < next.indexOf('aria'), next)
      }
      await appendFile(join(f.vaultPath, zulu.path), '\n')
      await prompt('aria')
    },
  )
}

async function delivery(t, mode = '') {
  const f = await setup(t, { ...learning, autoCapture: mode !== 'off' })
  if (mode !== 'no grant') await f.policy('enable-capture')
  const note = await f.save(failure)
  if (mode === 'ambiguous') await f.save(failure + ' alternate', 'gotcha', 'SECONDADVICE')
  if (mode === 'prompt') await f.save('Resonant River Guidelines', 'gotcha', 'PROMPTMARK')
  await f.start(mode === 'prompt' ? 'Resonant River Guidelines' : undefined)
  f.fail()
  assert.match(await f.step(), /RETRYMARK|SECONDADVICE/u)
  await f.flush()
  const inspect = (clear = false) => manageLearning({ ...f, vaultRoot: f.vaultPath, clear })
  const retry = async (path = 'private/log.txt') => {
    f.tool('read', path)
    await f.finish()
  }
  return {
    ...f,
    inspect,
    retry,
    source: join(f.vaultPath, note.path),
    dir: join(f.dataRoot, 'recall-learning'),
  }
}

for (const mode of [
  'no grant',
  'off',
  'prompt',
  'ambiguous',
  'different',
  'revision',
  'reset',
  'revoke',
  'veto',
  'corrupt',
]) {
  test('DSH does not assign a recovery to a version with ' + mode, async (t) => {
    const f = await delivery(t, mode)
    if (mode === 'off' || mode === 'no grant') {
      await f.retry()
      await assert.rejects(readdir(f.dir), { code: 'ENOENT' })
      return
    }
    const before = await f.inspect()
    assert.equal(before.exposures, 1)
    assert.equal(before.associations, 0)
    const [file] = await readdir(f.dir)
    const path = join(f.dir, file)
    assert.doesNotMatch(
      await readFile(path, 'utf8'),
      /RETRYMARK|ENOENT|log\.txt|private\/|Inspect this task|Pitfalls|Library\/Notes/u,
    )
    if (mode === 'revision') await appendFile(f.source, '\nChanged after delivery.')
    if (mode === 'reset') assert.deepEqual(await f.inspect(true), { cleared: true })
    if (mode === 'revoke') {
      await f.policy('disable-capture')
      await f.policy('enable-capture')
    }
    if (mode === 'veto') await f.start('不要查记忆。')
    if (mode === 'corrupt') await writeFile(path, '{')
    await f.retry(mode === 'different' ? 'other.txt' : undefined)
    const after = await f.inspect()
    assert.equal(after.associations, 0)
    assert.equal(after.ambiguousRecoveries, Number(mode === 'prompt' || mode === 'ambiguous'))
    if (mode === 'corrupt') {
      assert.equal(await readFile(path, 'utf8'), '{')
      assert.deepEqual(await f.inspect(true), { cleared: true })
    }
  })
}

for (const change of ['directory', 'policy', 'source', 'busy', 'switch']) {
  test('DSH checks ' + change + ' after waiting for feedback lock', async (t) => {
    const f = await delivery(t)
    const [file] = await readdir(f.dir)
    const release = await acquirePrivateLock({ root: f.dataRoot, path: join(f.dir, file) })
    const pending = f.retry()
    await delay(45)
    if (change === 'directory') f.session.header.cwd = f.home
    if (change === 'policy') await f.policy('disable-capture')
    if (change === 'source') await appendFile(f.source, '\nUpdated')
    if (change === 'switch') f.config.autoCapture = false
    if (change === 'busy') await pending
    await release()
    await pending
    assert.equal(JSON.parse(await readFile(join(f.dir, file), 'utf8')).associations, 0)
  })
}

for (const [legacy, change] of [
  [true, 'registration'],
  [false, 'registration'],
  [false, 'local map'],
  ...(process.getuid
    ? [
        [false, 'local map parent mode'],
        [false, 'local map vault mode'],
      ]
    : []),
  [false, 'Git directory'],
]) {
  test(
    'a late change to project ' +
      change +
      ' prevents credit in ' +
      (legacy ? 'project' : 'unified'),
    async (t) => {
      const f = await setup(t, learning, legacy)
      if (!legacy) {
        execFileSync('git', ['init', '-q'], { cwd: f.cwd })
        await f.policy('enable-capture')
      }
      const note = await f.save(failure)
      await f.start()
      f.fail()
      assert.match(await f.step(), /RETRYMARK/u)
      await f.flush()
      const dir = join(f.dataRoot, 'recall-learning')
      const [file] = await readdir(dir)
      const release = await acquirePrivateLock({ root: f.dataRoot, path: join(dir, file) })
      // Observe an actual collision. A temporary filename is neither a
      // guarantee that the writer is waiting nor part of the lock contract.
      const collision = Promise.withResolvers()
      const lock = join(dir, file) + '.lock'
      let acquired = false
      t.mock.method(fs, 'mkdir', async (path, ...args) => {
        if (path !== lock) return mkdir(path, ...args)
        try {
          const result = await mkdir(path, ...args)
          acquired = true
          return result
        } catch (error) {
          collision.resolve(true)
          throw error
        }
      })
      f.tool('read', 'private/log.txt')
      const pending = f.finish()
      try {
        assert.ok(await Promise.race([collision.promise, pending.then(() => false)]))
        if (change.startsWith('local map')) {
          const base = join(f.dataRoot, 'contexts')
          const [vault] = await readdir(base)
          if (change === 'local map')
            await rename(join(base, vault, 'projects.json'), join(f.home, 'withdrawn.json'))
          else await chmod(change === 'local map parent mode' ? base : join(base, vault), 0o755)
        } else if (change === 'Git directory') {
          await rename(join(f.cwd, '.git'), join(f.home, 'previous-git'))
          await mkdir(join(f.cwd, '.git'))
        } else
          await writeFile(
            join(f.vaultPath, ...note.path.split('/').slice(0, 2), 'index.md'),
            'missing project',
          )
      } finally {
        await release()
      }
      await pending
      assert.ok(acquired)
      assert.equal(JSON.parse(await readFile(join(dir, file), 'utf8')).associations, 0)
    },
  )
}

test('an excluded owner can clear historical results without gaining read authority', async (t) => {
  const f = await setup(t, learning, true)
  await f.save(failure)
  await f.start()
  f.fail()
  assert.match(await f.step(), /RETRYMARK/u)
  f.tool('read', 'private/log.txt')
  await f.finish()
  const area = { ...f, vaultRoot: f.vaultPath }
  const dir = join(f.dataRoot, 'recall-learning')
  const [file] = await readdir(dir)
  const read = async () => JSON.parse(await readFile(join(dir, file), 'utf8'))
  assert.equal((await read()).associations, 1)
  const projectId = (await f.bindingFor(f.cwd)).projectId
  await updateMemoryPolicy({
    home: f.home,
    dataRoot: f.dataRoot,
    vaultRoot: f.vaultPath,
    projectId,
    action: 'exclude',
  })
  assert.equal((await manageLearning(area)).authorized, false)
  assert.deepEqual(await manageLearning({ ...area, clear: true }), { cleared: true })
  assert.equal((await read()).associations, 0)
  assert.equal((await manageLearning(area)).authorized, false)
})

for (const [name, type, prior] of [
  ['mem_read', 'tool/call', true],
  ['mem_read', 'tool/call', false],
  ['mem_search', 'tool/call', false],
  ['mem_brief', 'tool/call', false],
  ['mem_read', 'tool/ptc-dispatch-start', true],
  ['mem_search', 'tool/ptc-dispatch', false],
]) {
  test(
    'DSH counts a recovery with ' +
      name +
      ' through ' +
      type +
      (prior ? ' before failure' : ' after the hint') +
      ' as ambiguous',
    async (t) => {
      const f = await setup(t, learning)
      await f.policy('enable-capture')
      await f.save(failure)
      const consult = () =>
        type === 'tool/call'
          ? f.tool(name, 'unrelated.md')
          : f.emit(type, { rootCallId: 'nested', name, arguments: { path: 'unrelated.md' } })
      await f.start()
      if (prior) consult()
      f.fail()
      assert.match(await f.step(), /RETRYMARK/u)
      if (!prior) consult()
      f.tool('read', 'private/log.txt')
      await f.finish()
      const result = await manageLearning({ ...f, vaultRoot: f.vaultPath })
      assert.deepEqual(
        [result.exposures, result.ambiguousRecoveries, result.associations],
        [1, 1, 0],
      )
      assert.equal(f.calls.length, 1)
    },
  )
}

for (const scenario of ['incomplete', 'unknown', 'revival']) {
  test('a same-target ' + scenario + ' retry cannot leave a confirmed outcome', async (t) => {
    const f = await delivery(t)
    if (scenario !== 'revival') f.tool('read', 'private/log.txt')
    f.emit('tool/call', {
      name: 'read',
      callId: 'unfinished',
      arguments: JSON.stringify({ file_path: 'private/log.txt' }),
    })
    if (scenario !== 'incomplete')
      f.emit('tool/result', {
        message: {
          role: 'tool',
          toolCallId: 'unfinished',
          content: [{ type: 'text', text: 'unknown' }],
        },
      })
    if (scenario === 'revival') f.tool('read', 'private/log.txt')
    await f.finish()
    assert.equal((await f.inspect()).associations, 0)
  })
}

for (const when of ['before planning', 'after exposure', 'lost snapshot', 'new snapshot']) {
  test('DSH pins recovery to one physical vault and exposure store: ' + when, async (t) => {
    const f = await setup(t, learning, true)
    await f.save(failure)
    await f.start()
    f.fail()
    const replace = async () => {
      const old = join(f.home, 'prior')
      await rename(f.vaultPath, old)
      await cp(old, f.vaultPath, { recursive: true })
    }
    if (when === 'before planning') await replace()
    const text = await f.step()
    await f.flush()
    const inspect = () => manageLearning({ ...f, vaultRoot: f.vaultPath })
    if (when !== 'before planning') {
      assert.equal((await inspect()).exposures, 1)
      if (when === 'after exposure') await replace()
      else {
        const dir = join(f.dataRoot, 'recall-learning')
        const [file] = await readdir(dir)
        await rename(join(dir, file), join(f.home, 'previous.json'))
        if (when === 'new snapshot') {
          const { owner, generation } = JSON.parse(
            await readFile(join(f.home, 'previous.json'), 'utf8'),
          )
          const { updateFeedback } = await import('../lib/recall-feedback.js')
          await updateFeedback(
            { owner, generation, root: f.dataRoot, path: join(dir, file) },
            { exposure: true },
            () => {},
            Date.now,
          )
        }
      }
    }
    f.tool('read', 'private/log.txt')
    await f.finish()
    assert.equal((await inspect()).associations, 0)
    if (when === 'before planning') assert.doesNotMatch(text, /RETRYMARK/u)
  })
}

for (const mode of [
  'unresolved',
  'missing verdict',
  'wrong role',
  'duplicate',
  'bad id',
  'late bad id',
  'late duplicate',
  'late duplicate after 40 calls',
]) {
  test('DSH vetoes same-operation evidence for ' + mode, async (t) => {
    const f = await setup(t, learning)
    await f.policy('enable-capture')
    await f.save(failure)
    await f.start()
    f.fail()
    const dup = f.session.events.find((e) => e.type === 'tool/call').data.callId
    const call = () =>
      f.emit('tool/call', {
        name: 'read',
        callId: mode.includes('duplicate') ? dup : mode.includes('bad') ? '' : 'unknown',
        arguments: JSON.stringify({ file_path: 'private/log.txt' }),
      })
    if (mode.endsWith('40 calls')) for (let i = 0; i < 40; i++) f.tool('read', 'unrelated.txt')
    if (!mode.startsWith('late')) call()
    if (mode === 'missing verdict' || mode === 'wrong role') {
      const message = {
        toolCallId: 'unknown',
        role: 'tool',
        content: [{ type: 'text', text: 'ok' }],
      }
      if (mode === 'wrong role') Object.assign(message, { role: 'assistant', isError: false })
      f.emit('tool/result', { message })
    }
    assert.match(await f.step(), /RETRYMARK/u)
    if (!mode.endsWith('40 calls')) f.tool('read', 'private/log.txt')
    if (mode.startsWith('late')) call()
    if (mode.endsWith('40 calls'))
      f.emit('tool/result', {
        message: { toolCallId: dup, role: 'tool', isError: false, content: [] },
      })
    await f.finish()
    assert.equal((await manageLearning({ ...f, vaultRoot: f.vaultPath })).associations, 0)
  })
}

for (const [name, initial, changed] of [
  ['read', { offset: 8, limit: 2 }, { offset: 9, limit: 2 }],
  ['write', { content: 'sample payload' }, { content: 'other payload' }],
  ['edit', { old_string: 'old', new_string: 'one' }, { old_string: 'old', new_string: 'two' }],
]) {
  for (const same of [true, false])
    test('DSH checks the complete operation for ' + name + ' same=' + same, async (t) => {
      const f = await setup(t, learning)
      await f.policy('enable-capture')
      await f.save(failure.replace('read', name))
      await f.start()
      for (let i = 0; i < 3; i++)
        f.tool(name, null, 'ENOENT', { file_path: 'private/log.txt', ...initial })
      assert.match(await f.step(), /RETRYMARK/u)
      f.tool(name, null, null, { ...(same ? initial : changed), file_path: 'private/log.txt' })
      await f.finish()
      assert.equal(
        (await manageLearning({ ...f, vaultRoot: f.vaultPath })).associations,
        Number(same),
      )
    })
}

for (const legacy of [true, false]) {
  test('DSH clear fences an asynchronously publishing hint legacy=' + legacy, async (t) => {
    const f = await setup(t, learning, legacy)
    if (!legacy) await f.policy('enable-capture')
    await f.save(failure)
    await f.start()
    f.fail()
    assert.match(await f.step(), /RETRYMARK/u)
    const area = { ...f, vaultRoot: f.vaultPath }
    assert.equal((await manageLearning({ ...area, clear: true })).cleared, true)
    await f.flush()
    f.tool('read', 'private/log.txt')
    await f.finish()
    const counts = await manageLearning(area)
    assert.deepEqual([counts.exposures, counts.associations], [0, 0])
  })
}

for (const mode of [
  'autoCapture',
  'recallLearning',
  'failureRecall',
  'eventRecall',
  'turn',
  'gap',
]) {
  test('DSH abandons a learning observation across ' + mode, async (t) => {
    const f = await delivery(t)
    if (mode === 'turn') f.emit('turn/start', { turn: 2 })
    else if (mode === 'gap') f.session.seq++
    else f.config[mode] = false
    f.tool('read', 'private/log.txt')
    if (mode !== 'turn' && mode !== 'gap') f.config[mode] = true
    await f.finish()
    assert.equal((await f.inspect()).associations, 0)
  })
}

for (const boundary of ['missing refusal', 'silent refusal during lookup', 'new turn']) {
  test('DSH discards stale reminders across ' + boundary, async (t) => {
    const f = await setup(t, learning)
    await f.policy('enable-capture')
    await f.save(failure)
    await f.start()
    f.fail()
    const refuse = () =>
      f.session.events.push({
        seq: f.session.seq++,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '不要查记忆。' }] },
      })
    if (boundary === 'missing refusal') {
      refuse()
      f.emit('step/start', { turn: 1 })
    } else
      f.control.afterSearch =
        boundary === 'new turn' ? () => f.emit('turn/start', { turn: 3 }) : refuse
    const text = await f.step()
    f.tool('read', 'private/log.txt')
    await f.finish()
    const counts = await manageLearning({ ...f, vaultRoot: f.vaultPath })
    assert.deepEqual([text, counts.exposures, counts.associations], ['', 0, 0])
  })
}

test('DSH preserves a late notification for the existing turn and repeated notifications for a committed result', async (t) => {
  const f = await setup(t, learning)
  await f.policy('enable-capture')
  await f.save(failure)
  const start = { seq: f.session.seq++, type: 'turn/start', data: { turn: 1 } }
  f.session.events.push(start)
  await f.start()
  f.replay(start)
  f.emit('user/message', {
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Inspect this task.' }],
  })
  f.fail()
  assert.match(await f.step(), /RETRYMARK/u)
  f.tool('read', 'private/log.txt')
  f.replay(f.session.events.at(-1))
  await f.finish()
  assert.equal((await manageLearning({ ...f, vaultRoot: f.vaultPath })).associations, 1)
})

test('DSH never rewards a retry with contradictory committed results', async (t) => {
  const f = await delivery(t)
  const n = f.session.seq
  f.tool('read', 'private/log.txt')
  f.emit('tool/result', {
    message: {
      role: 'tool',
      toolCallId: 'tool-' + n,
      isError: true,
      content: [{ type: 'text', text: missing }],
    },
  })
  await f.finish()
  assert.equal((await f.inspect()).associations, 0)
})

for (const mode of ['late', 'absent first', 'toggle']) {
  test(
    'AG preserves one quota while the previous prompt lingers in the transcript: ' + mode,
    async (t) => {
      const { pre, post, snapshot, transcriptPath, writeTurn, settings } = await agFixture(t)
      const next = { lastUserInput: 'Check the logs.' }
      await pre(1, mode === 'absent first' ? { transcriptPath: null } : {})
      await pre(2, next)
      await post(2, null, file)
      assert.match(await pre(3, next), /COLOURMARK/u)
      assert.equal((await snapshot()).turnCount, 2)
      if (mode === 'toggle') await settings({ eventRecall: false })
      await appendFile(
        transcriptPath,
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          content: '<USER_REQUEST>Check the logs.</USER_REQUEST>',
        }) + '\n',
      )
      await pre(4, next)
      if (mode === 'toggle') await settings({ eventRecall: true })
      for (let i = 3; i <= 5; i++) await post(i, 'ENOENT')
      assert.doesNotMatch(await pre(5, next), /RETRYMARK/u)
      assert.equal((await snapshot()).turnCount, 2)
      await writeTurn(6, next.lastUserInput)
      await pre(6, next)
      for (let i = 7; i <= 9; i++) await post(i, 'ENOENT')
      assert.match(await pre(7, next), /RETRYMARK/u)
      assert.equal((await snapshot()).turnCount, 3)
    },
  )
}

test('AG honors a transcript refusal even when lastUserInput still shows the prior prompt', async (t) => {
  const { pre, post, snapshot, writeTurn } = await agFixture(t)
  await pre(1)
  await post(1, null, file)
  await writeTurn(2, '<USER_REQUEST>不要查记忆。</USER_REQUEST>')
  assert.equal(await pre(2), '')
  assert.equal((await snapshot()).recallOptOut, true)
  assert.equal((await snapshot()).events, null)
})

for (const mode of ['unified', 'project', 'promotion']) {
  test('DSH withdraws a reordered prompt when an untied source changes in ' + mode, async (t) => {
    const legacy = mode === 'project'
    const f = await setup(t, learning, legacy)
    if (!legacy) {
      execFileSync('git', ['init', '-q'], { cwd: f.cwd })
      await f.policy('enable-capture')
    }
    const save = (word) =>
      f.save(failure + ' ' + word, 'gotcha', 'Inspect gradient archive path sample ' + word + '.')
    await save('zulu')
    await f.start()
    f.fail()
    assert.match(await f.step(), /zulu/u)
    f.tool('read', 'private/log.txt')
    await f.finish()
    await save('aria')
    const query = 'gradient archive path'
    const title = query + ' template'
    const body = 'DO_NOT_DELIVER after withdrawal.'
    let note
    if (mode === 'promotion') {
      const cwd = join(f.home, 'other')
      await mkdir(cwd)
      execFileSync('git', ['init', '-q'], { cwd })
      const exec = { agent: { session: { header: { cwd } } } }
      const { services } = f.open()
      try {
        note = await services.write({ type: 'gotcha', title, body }, undefined, exec)
        await services.admin({ action: 'promote', path: note.path }, undefined, exec)
      } finally {
        await services.close()
      }
    } else note = await f.save(title, 'convention', body)
    const path = join(f.vaultPath, note.path)
    const original = await readFile(path, 'utf8')
    const changed = legacy
      ? original + '\n'
      : mode === 'promotion'
        ? original.replace('mem_share: "auto"', 'mem_share: "private"')
        : original.replace(/^mem_area:.*$/mu, 'mem_area: ' + crypto.randomUUID())
    assert.notEqual(changed, original)
    await f.resume()
    const hook = legacy ? 'afterSearch' : 'afterCheck'
    f.control[hook] = () => writeFile(path, changed)
    assert.equal(await f.start(query), '')
    f.control[hook] = null
    await writeFile(path, original)
    const text = await f.start(query)
    assert.match(text, /DO_NOT_DELIVER/u)
    assert.ok(text.includes('zulu') && text.indexOf('zulu') < text.indexOf('aria'), text)
  })
}

test('AG never reuses an old matching user step after intervening prompt changes', async (t) => {
  const { pre, post, snapshot, transcriptPath, writeTurn } = await agFixture(t)
  const turns = []
  const request = async (i, opts) => {
    const text = await pre(i, opts)
    turns.push((await snapshot()).turnCount)
    return text
  }
  await request(1)
  await request(2, { lastUserInput: 'Check the logs.' })
  await request(3)
  await post(3, null, file)
  assert.match(await request(4), /COLOURMARK/u)
  for (const [step_index, content] of [
    [1, 'Check the logs.'],
    [2, 'Inspect this task.'],
  ])
    await appendFile(
      transcriptPath,
      JSON.stringify({
        step_index,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content,
      }) + '\n',
    )
  await request(5)
  for (let i = 4; i <= 6; i++) await post(i, 'ENOENT')
  const repeated = await request(6)
  assert.deepEqual(turns, [1, 2, 3, 3, 3, 3])
  assert.doesNotMatch(repeated, /RETRYMARK/u)
  await writeTurn(7)
  await pre(7)
  for (let i = 8; i <= 10; i++) await post(i, 'ENOENT')
  assert.match(await pre(8), /RETRYMARK/u)
  assert.equal((await snapshot()).turnCount, 4)
})

test('AG preserves pending credit and quota across empty tool input and a regressed transcript', async (t) => {
  const { pre, post, snapshot, writeTurn } = await agFixture(t)
  await writeTurn(5)
  await pre(1)
  await post(6, null, file)
  await writeTurn(0)
  assert.match(await pre(2, { lastUserInput: '' }), /COLOURMARK/u)
  await pre(3)
  await writeTurn(5)
  await pre(4)
  for (let i = 7; i <= 9; i++) await post(i, 'ENOENT')
  assert.doesNotMatch(await pre(5), /RETRYMARK/u)
  assert.equal((await snapshot()).turnCount, 1)
})

test('AG waits for the current occurrence when intervening prompts are still missing', async (t) => {
  const { pre, post, writeTurn, snapshot } = await agFixture(t)
  const next = { lastUserInput: 'Check the logs.' }
  await pre(1)
  await pre(2, next)
  await pre(3, { lastUserInput: 'Inspect the exception.' })
  await pre(4, next)
  await post(4, null, file)
  await writeTurn(1, next.lastUserInput)
  assert.match(await pre(5, next), /COLOURMARK/u)
  await writeTurn(2, 'Inspect the exception.')
  await pre(6, next)
  await writeTurn(3, next.lastUserInput)
  await pre(7, next)
  assert.equal((await snapshot()).turnCount, 4)
  await writeTurn(5, next.lastUserInput)
  await pre(8, next)
  assert.equal((await snapshot()).turnCount, 5)
})

test('AG reconciles alternating prompts by user rows when tool steps leave sparse positions', async (t) => {
  const { pre, post, snapshot, transcriptPath } = await agFixture(t)
  const task = 'Inspect this task.'
  const logs = 'Check the logs.'
  const append = (step_index, content) =>
    appendFile(
      transcriptPath,
      JSON.stringify({
        step_index,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content,
      }) + '\n',
    )
  const turns = []
  let invocation = 0
  const request = async (lastUserInput) => {
    const text = await pre(++invocation, { lastUserInput })
    turns.push((await snapshot()).turnCount)
    return text
  }
  for (const text of [task, logs, task, logs, task]) await request(text)
  await post(41, null, file)
  assert.match(await request(task), /COLOURMARK/u)
  for (const i of [10, 20, 30, 40]) {
    await append(i, i % 20 ? logs : task)
    await request(task)
  }
  for (const i of [42, 43, 44]) await post(i, 'ENOENT')
  const repeated = await request(task)
  assert.deepEqual(turns, [1, 2, 3, 4, 5, 5, 5, 5, 5, 5, 5])
  assert.doesNotMatch(repeated, /RETRYMARK/u)
  await append(45, task)
  await request(task)
  for (const i of [46, 47, 48]) await post(i, 'ENOENT')
  assert.match(await request(task), /RETRYMARK/u)
  assert.equal((await snapshot()).turnCount, 6)
})

for (const injectBrief of [true, false])
  test(
    'DSH keeps storage opt-outs independent of automatic recall, injectBrief=' + injectBrief,
    async (t) => {
      const f = await setup(t, { autoCapture: true, injectBrief }, true)
      const memory = f.open()
      t.after(() => memory.services.close())
      await f.save('Atlas deployment decision', 'decision', 'Use canary tests first.')
      const exec = { agent: { session: f.session } }
      const save = () =>
        memory.services.write(
          {
            type: 'decision',
            title: 'Release schedule',
            body: 'Tests before the release.',
            assertion: 'stated',
            idempotencyKey: 'agent:v1:release-day',
          },
          undefined,
          exec,
        )
      await f.start('What is the Atlas deployment decision? Do not save this turn.')
      await assert.rejects(save(), { code: 'agent-memory-skipped' })
      f.emit('tool/call', {
        name: 'read',
        callId: 'no-activity',
        arguments: JSON.stringify({ file_path: join(f.vaultPath, 'index.md') }),
      })
      assert.deepEqual(f.control.activity, [])
      await f.step('')
      await assert.rejects(save(), { code: 'agent-memory-skipped' })
      await f.start('Now check the tests.')
      f.emit('tool/call', { name: 'read', callId: 'with-activity', arguments: '{}' })
      assert.ok(f.control.activity.includes('tool'))
      assert.ok((await save()).id)
    },
  )

test('a DSH storage refusal revokes outstanding reports without disabling explicit reads', async (t) => {
  const f = await setup(t, { autoCapture: true, recallLearning: true }, true)
  const memory = f.open()
  const { path } = await memory.services.write({
    type: 'decision',
    title: 'Deploy the signed release',
    body: 'Deploy only after signing.',
    status: 'accepted',
  })
  t.after(() => memory.services.close())
  const exec = { agent: { session: f.session } }
  const read = () => memory.services.read({ path }, undefined, exec)
  await f.start('Check the release.')
  const note = await read()
  assert.ok(note.useRef)
  for (const refusal of ['不要保存这次记忆。', 'Do not log this conversation.', '不要查记忆。']) {
    await f.start(refusal)
    const skipped = await read()
    assert.equal(skipped.useRef, undefined)
    assert.equal(skipped.path, path)
  }
  await f.start('Check the next release.')
  assert.ok((await read()).useRef)
  assert.equal(
    (await memory.services.admin({ action: 'feedback', used: [note.useRef] }, undefined, exec))
      .result.recorded,
    0,
  )
})
