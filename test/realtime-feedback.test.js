import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hooksConfig } from '../codex/prepare.mjs'
import { runHook as submit } from '../codex/prompt-submit.mjs'
import { openMemory, saveSettings } from '../codex/runtime.mjs'
import { hookSettings, saveHooks } from '../codex/settings.mjs'
import { manageLearning } from '../lib/recall-learning.js'
import { registerTreeCleanup } from './platform-capabilities.js'

test('the installed real-time hook only listens for supported commands and patches', () => {
  const hook = hooksConfig().hooks.PostToolUse?.[0]
  assert.ok(hook)
  const matches = new RegExp(hook.matcher)
  assert.ok(matches.test('Bash') && matches.test('apply_patch'))
  assert.ok(!matches.test('mcp__foo__Bash') && !matches.test('WebSearch'))
  assert.match(hook.hooks[0].command, /post-tool-use\.mjs/u)
})

const session_id = 'local-turn-test'
const turn_id = 'this-turn'
const original = 'cat fixture-missing.txt'
const title = 'ENOENT 找不到文件 not-found exec_command'
const marker = 'OneLocalReminder'
const encode = (type, payload, metadata) => JSON.stringify({ type, payload, metadata }) + '\n'
const event = (type, fields = {}) => encode('event_msg', { type, turn_id, ...fields })
const message = (role, text, order = true) =>
  encode(
    'response_item',
    {
      type: 'message',
      role,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
      ...(role === 'developer'
        ? {
            internal_chat_message_metadata_passthrough: {
              content_item_kinds: ['hooks.additional_context'],
              content_item_metadata: [{ provenance: { type: 'harness', hook: true } }],
            },
          }
        : {}),
    },
    role === 'developer' && order ? { history_sequence: 12 } : undefined,
  )
const io = { out: { write() {} }, err: { write() {} } }
async function world(
  t,
  {
    config = {},
    unified = false,
    mode = 'automatic',
    model = 'test-memory-model',
    prompt = 'Review the workspace task.',
    setup = null,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'codex-realtime-'))
  const close = registerTreeCleanup(t, root)
  const cwd = join(root, 'work'),
    vaultRoot = join(root, 'vault'),
    dshHome = join(root, 'dsh'),
    home = join(root, 'home')
  for (const dir of [cwd, vaultRoot, dshHome, home]) await mkdir(dir)
  execFileSync('git', ['init', '-q', cwd])
  for (const [k, v] of Object.entries({
    DSH_HOME: dshHome,
    CODEX_HOME: join(root, 'codex'),
    OBSIDIAN_MEM_VAULT: vaultRoot,
    OBSIDIAN_MEM_RECALL_MODE: mode,
    HOME: home,
    USERPROFILE: home,
  })) {
    const prior = process.env[k]
    t.after(() => {
      if (prior === undefined) delete process.env[k]
      else process.env[k] = prior
    })
    process.env[k] = v
  }
  const raw = {
    enabled: true,
    autoCapture: true,
    autoCurate: false,
    vaultPath: vaultRoot,
    ...config,
  }
  const memory = openMemory({ cwd, dshHome, home, raw })
  const { services, dataRoot } = memory
  close(() => services.close())
  saveSettings(dataRoot, raw)
  const location = { cwd, dataRoot, home, vaultRoot }
  const inspect = (clear = false) => manageLearning({ ...location, clear })
  const write = (opts) =>
    services.write({ type: 'gotcha', title, body: marker + ' 先生成目标文件。', ...opts })
  const { path } = await write()
  const transcript_path = join(root, 'rollout.jsonl')
  const { updateMemoryPolicy } = await import('../lib/context-policy.js')
  if (unified) await updateMemoryPolicy({ dataRoot, home, vaultRoot, action: 'enable' })
  await setup?.({ write, memory, location })
  const base = { cwd, session_id, turn_id, transcript_path, model }
  const event = (type, fields = {}) =>
    encode('event_msg', { type, turn_id: base.turn_id, ...fields })
  await writeFile(
    transcript_path,
    encode('session_meta', { id: session_id, cwd, source: 'exec', thread_source: 'user' }) +
      event('task_started') +
      encode('turn_context', { turn_id, cwd }),
  )
  const answer = await submit(
    JSON.stringify({ ...base, prompt, hook_event_name: 'UserPromptSubmit' }),
    io,
  )
  const append = (line) => appendFile(transcript_path, line)
  await append(
    message('user', prompt) +
      event('item_completed', {
        item: { type: 'UserMessage', id: 'req', content: [{ type: 'text', text: prompt }] },
      }),
  )
  let n = 0
  const run = async (
    exit = 1,
    cmd = original,
    err = 'ENOENT: no such file or directory',
    options = {},
  ) => {
    const call_id = 'call_' + n++
    const result = exit ? err : 'OK'
    await append(
      encode(
        'response_item',
        {
          type: 'function_call',
          name: 'exec_command',
          call_id,
          arguments: JSON.stringify({ cmd, login: false }),
        },
        options.skip
          ? undefined
          : { history_sequence: 2 + 3 * n, sampled_through_sequence: options.sampled ?? 1 + 3 * n },
      ) +
        event('item_completed', {
          item: {
            type: 'CommandExecution',
            id: call_id,
            source: 'unified_exec_startup',
            command: [options.shell ?? '/bin/sh', '-c', cmd],
            status: exit ? 'failed' : 'completed',
            exit_code: exit,
            cwd: pathToFileURL(cwd).href,
            aggregated_output: result,
          },
        }),
    )
    return {
      ...base,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_use_id: call_id,
      tool_input: { command: cmd },
      tool_response: result,
    }
  }
  const fail = async () => {
    await run()
    await run()
    return run()
  }
  const end = async (text = 'OK') =>
    append(message('assistant', text) + event('task_complete', { last_agent_message: text }))
  const stop = {
    ...base,
    hook_event_name: 'Stop',
    last_assistant_message: 'OK',
    stop_hook_active: false,
  }
  return {
    base,
    raw,
    write,
    inspect,
    answer,
    run,
    fail,
    append,
    end,
    stop,
    dataRoot,
    note: join(vaultRoot, path),
    transcript_path,
  }
}
const post = async (input) => {
  const { postToolUse } = await import('../codex/post-tool-use.mjs')
  return (await postToolUse(input))?.hookSpecificOutput?.additionalContext ?? ''
}
const finish = async (input) => (await import('../codex/turn-feedback.mjs')).settleTurn(input)

for (const realtime of [true, false])
  test(
    'continue recovers an unresolved failure exactly once across live delivery, realtime=' +
      realtime,
    async (t) => {
      const w = await world(t, {
        setup: async ({ location }) => {
          if (!realtime)
            await saveHooks(location.dataRoot, {
              ...(await hookSettings(location.dataRoot)),
              postToolUse: false,
            })
        },
      })
      const hint = await post(await w.fail())
      assert.equal(hint.includes(marker), realtime)
      if (hint) await w.append(message('developer', hint))
      await w.end()
      const turn_id = 'next-verified-turn'
      await w.append(
        event('task_started', { turn_id }) + encode('turn_context', { turn_id, cwd: w.base.cwd }),
      )
      const answer = await submit(
        JSON.stringify({ ...w.base, turn_id, prompt: '继续', hook_event_name: 'UserPromptSubmit' }),
        io,
      )
      assert.equal((answer.hookSpecificOutput?.additionalContext ?? '').includes(marker), !realtime)
    },
  )

test('the legacy three-hook switch file is readable, a disabled prompt cannot implicitly start a tool observer', async (t) => {
  const { dataRoot } = await world(t)
  const old = { enabled: true, sessionStart: true, userPromptSubmit: false, stop: true }
  await writeFile(join(dataRoot, 'codex', 'hooks.json'), JSON.stringify(old), { mode: 0o600 })
  assert.deepEqual(await hookSettings(dataRoot), { ...old, postToolUse: false })
  const now = { ...old, userPromptSubmit: true, postToolUse: false }
  await saveHooks(dataRoot, now)
  assert.deepEqual(await hookSettings(dataRoot), now)
})
for (const unified of [false, true]) {
  test(
    'one real-time hint and completed, strictly later recovery with no background model, unified=' +
      unified,
    async (t) => {
      const w = await world(t, { unified })
      assert.equal(await post(await w.run()), '')
      assert.equal(await post(await w.run()), '')
      const input = await w.run()
      const hints = (await Promise.all([post(input), post(input), post(input)])).filter(Boolean)
      assert.equal(hints.length, 1)
      assert.match(hints[0], /OneLocalReminder/u)
      assert.ok([...hints[0]].length <= 200)
      assert.equal(await post(input), '')
      await w.append(message('developer', hints[0]))
      await w.run(0)
      await finish(w.stop)
      assert.equal((await w.inspect()).associations, 0)
      await w.end()
      await Promise.all([finish(w.stop), finish(w.stop)])
      const stats = await w.inspect()
      assert.equal(stats.exposures, 1)
      assert.equal(stats.associations, 1)
      await w.inspect(true)
      await finish(w.stop)
      assert.equal((await w.inspect()).exposures, 0)
    },
  )
}

for (const scenario of [
  'opaque',
  'shell change',
  'ordered literal',
  'missing order',
  'different input',
  'dynamic suffix',
]) {
  test(
    'a Code Mode recovery requires the entire ordered literal invocation: ' + scenario,
    async (t) => {
      const w = await world(t)
      const inner = async (index, failed) => {
        const id = 'exec-00000000-1234-4567-8345-00000000000' + index
        const call_id = 'parent_' + index
        const result = failed ? 'ENOENT: no such file or directory' : 'OK'
        const cmd = !failed && scenario === 'different input' ? 'cat unrelated.txt' : original
        const exact =
          'text(await tools.exec_command(' + JSON.stringify({ cmd, login: false }) + '))'
        const parent = {
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            namespace: 'functions',
            name: 'exec',
            call_id,
            input:
              scenario === 'opaque'
                ? 'opaque'
                : exact + (scenario === 'dynamic suffix' ? '\ntext(1)' : ''),
          },
          metadata: { history_sequence: 3 * index + 1, sampled_through_sequence: 3 * index },
        }
        await w.append(
          JSON.stringify(parent) +
            '\n' +
            event('item_completed', {
              item: {
                type: 'CommandExecution',
                id,
                source: 'unified_exec_startup',
                command: [
                  scenario === 'shell change' && !failed ? '/bin/zsh' : '/bin/sh',
                  '-c',
                  original,
                ],
                cwd: w.base.cwd,
                status: failed ? 'failed' : 'completed',
                exit_code: failed ? 1 : 0,
                aggregated_output: result,
              },
            }),
        )
        const text = failed
          ? await post({
              ...w.base,
              hook_event_name: 'PostToolUse',
              tool_name: 'Bash',
              tool_use_id: id,
              tool_input: { command: original },
              tool_response: result,
            })
          : ''
        if (text) {
          const hint = JSON.parse(message('developer', text, false))
          if (scenario !== 'missing order') hint.metadata = { history_sequence: 8 }
          await w.append(JSON.stringify(hint) + '\n')
        }
        await w.append(
          encode('response_item', { type: 'custom_tool_call_output', call_id, output: 'ok' }),
        )
        return text
      }
      assert.equal(await inner(0, true), '')
      assert.equal(await inner(1, true), '')
      assert.match(await inner(2, true), /OneLocalReminder/u)
      await inner(3, false)
      await w.end()
      await finish(w.stop)
      const stats = await w.inspect()
      assert.equal(stats.exposures, 1)
      const exact = scenario === 'ordered literal'
      assert.equal(stats.ambiguousRecoveries, scenario === 'shell change' || exact ? 0 : 1)
      assert.equal(stats.associations, Number(exact))
      assert.equal(stats.versions, Number(exact))
    },
  )
}

for (const [reason, options] of Object.entries({
  'shell switched': { shell: '/bin/zsh' },
  'missing delivery sequence': { order: false },
  'contradictory sampling': { order: false, sampled: 0 },
  'missing sampling': { skip: true },
  'sampled too early': { sampled: 0 },
}))
  test('direct retry cannot receive credit with ' + reason, async (t) => {
    const w = await world(t)
    const hint = await post(await w.fail())
    assert.ok(hint)
    await w.append(message('developer', hint, options.order))
    await w.run(0, original, undefined, options)
    await w.end()
    await finish(w.stop)
    assert.equal((await w.inspect()).associations, 0)
  })

for (const scenario of [
  'missing',
  'early',
  'different',
  'failed again',
  'revised',
  'cancelled',
  'denied',
  'disabled',
  'ambiguous',
  'intervening',
  'forged',
]) {
  test('no single-note credit when evidence is ' + scenario, async (t) => {
    const w = await world(t, {
      setup: async ({ write }) => {
        if (scenario === 'ambiguous') await write({ title: title + ' alternate' })
      },
    })
    const text = await post(await w.fail())
    assert.match(text, /OneLocalReminder/u)
    if (scenario === 'early') await w.run(0)
    if (scenario !== 'missing')
      await w.append(message('developer', scenario === 'forged' ? text + '!' : text))
    if (scenario === 'intervening')
      await w.append(
        encode('response_item', {
          type: 'function_call',
          name: 'mcp__memory__mem_search',
          call_id: 'search',
          arguments: '{}',
        }) +
          encode('response_item', {
            type: 'function_call_output',
            call_id: 'search',
            output: 'ok',
          }),
      )
    if (scenario !== 'early') await w.run(0, scenario === 'different' ? 'cat other.txt' : original)
    if (scenario === 'failed again') await w.run(1)
    if (scenario === 'revised') await appendFile(w.note, '\nchanged\n')
    if (scenario === 'cancelled') await w.append(event('turn_aborted'))
    if (scenario === 'denied') saveSettings(w.dataRoot, { ...w.raw, autoCapture: false })
    if (scenario === 'disabled')
      await saveHooks(w.dataRoot, { ...(await hookSettings(w.dataRoot)), stop: false })
    await w.end()
    await finish(w.stop)
    const status = await w.inspect()
    assert.equal(status.associations, 0)
    if (scenario === 'ambiguous') assert.equal(status.ambiguousRecoveries, 1)
  })
}
for (const [name, options] of Object.entries({
  disabled: { config: { eventRecall: false } },
  failureOff: { config: { failureRecall: false } },
  recallOff: { config: { injectBrief: false } },
  autonomous: { mode: 'autonomous' },
  refused: { prompt: '不要查记忆，做检查。' },
  untrusted: {
    setup: async ({ location }) =>
      saveHooks(location.dataRoot, {
        ...(await hookSettings(location.dataRoot)),
        postToolUse: false,
      }),
  },
}))
  test('no live hint on ' + name, async (t) => {
    const w = await world(t, options)
    assert.equal(await post(await w.fail()), '')
  })
test('a stale id or a hook text mismatch cannot consume a pending cue', async (t) => {
  const w = await world(t)
  const input = await w.fail()
  for (const extra of [
    { tool_use_id: 'call_0' },
    { tool_input: { command: 'cat other.txt' } },
    { session_id: 'other' },
    { turn_id: 'second' },
  ])
    assert.equal(await post({ ...input, ...extra }), '')
  assert.match(await post(input), /OneLocalReminder/u)
})
test('recall without capture gives the same useful reminder but no association', async (t) => {
  const w = await world(t, { config: { autoCapture: false } })
  const text = await post(await w.fail())
  assert.match(text, /OneLocalReminder/u)
  await w.append(message('developer', text))
  await w.run(0)
  await w.end()
  await finish(w.stop)
  assert.equal((await w.inspect()).exposures, 0)
})
test('a matching command with an unreadable transcript fails silently', async (t) => {
  const w = await world(t)
  const input = await w.fail()
  await writeFile(w.transcript_path, 'oops')
  assert.equal(await post(input), '')
  assert.equal(await readFile(w.transcript_path, 'utf8'), 'oops')
})
test('automatic Astra keeps lookup agent-led but can receive a verified same-turn failure hint', async (t) => {
  const w = await world(t, { mode: 'auto', model: 'gpt-6.3-astra' })
  assert.equal(w.answer.hookSpecificOutput, undefined)
  assert.match(await post(await w.fail()), /OneLocalReminder/u)
})
for (const nested of [false, true])
  test(
    'a completed single-file change gets at most one scoped convention, nested=' + nested,
    async (t) => {
      const id = nested ? 'exec-ef6dc497-026f-4f7a-8f1a-a0bace229d9e' : 'patch'
      const file = 'schematic-edge.js'
      const w = await world(t, {
        setup: ({ write }) =>
          write({
            type: 'convention',
            title: file,
            body: 'EDITMARK Preserve the signed edge index.',
          }),
      })
      const input = '*** Begin Patch\n*** Add File: ' + file + '\n+hi\n*** End Patch'
      const path = join(w.base.cwd, file)
      await writeFile(path, 'hi\n')
      await w.append(
        encode('response_item', {
          type: 'custom_tool_call',
          name: nested ? 'exec' : 'apply_patch',
          call_id: 'patch',
          ...(nested ? { namespace: 'functions', input: 'opaque' } : { input }),
        }) +
          event('item_completed', {
            item: {
              type: 'FileChange',
              id,
              changes: { [path]: { type: 'add', content: 'hi\n' } },
              status: 'completed',
            },
          }),
      )
      const hook = {
        ...w.base,
        hook_event_name: 'PostToolUse',
        tool_name: 'apply_patch',
        tool_input: { command: input },
        tool_use_id: id,
        tool_response: 'ok',
      }
      assert.equal(await post({ ...hook, tool_input: { command: input + 'x' } }), '')
      assert.equal(await post({ ...hook, tool_use_id: 'other' }), '')
      assert.equal(
        await post({ ...hook, tool_input: { command: input.replace(file, 'unrelated.js') } }),
        '',
      )
      assert.match(await post(hook), /EDITMARK/u)
      assert.equal(await post(hook), '')
      assert.equal(await post(await w.fail()), '')
    },
  )

for (const [type, prefix] of [
  ['decision', 'Studio'],
  ['convention', '习惯：'],
]) {
  test(
    'a reported ' + type + ' breaks an automatic tie across Codex and Antigravity only',
    async (t) => {
      const { runHook } = await import('../antigravity/hooks.mjs')
      const { saveAntigravityConfig } = await import('../antigravity/config-store.mjs')
      const query = 'gradient archive path'
      let agentReply
      const w = await world(t, {
        prompt: query,
        setup: async ({ write, memory, location }) => {
          const { home, dataRoot, cwd } = location
          const { services, config } = memory
          const exec = { agent: { session: { header: { id: 'reporting-agent', cwd } } } }
          const add = (word) =>
            write({
              type,
              title: prefix + ' palette ' + word,
              body: 'Inspect gradient archive path sample ' + word + '.',
              assertion: 'stated',
              status: type === 'decision' ? 'accepted' : 'active',
            })
          const aria = await add('aria')
          const zulu = await add('zulu')
          const read = await services.read({ path: zulu.path }, undefined, exec)
          assert.ok(read.useRef)
          assert.equal(
            (await services.admin({ action: 'feedback', used: [read.useRef] }, undefined, exec))
              .result.recorded,
            1,
          )
          const manual = await services.search({ query })
          assert.deepEqual(
            manual.map((h) => h.path),
            [aria.path, zulu.path],
          )
          await saveAntigravityConfig({ dataRoot, config })
          const reply = await runHook(
            {
              hookEventName: 'PreInvocation',
              conversationId: 'ag-test',
              lastUserInput: query,
              invocationNum: 1,
              cwd,
              workspacePaths: [cwd],
            },
            { ...io, home, dshHome: process.env.DSH_HOME, dataRoot },
          )
          agentReply = reply.injectSteps
            ?.map((s) => s.systemMessage.systemMessage)
            .find((text) => text.includes('gradient'))
        },
      })
      const isAhead = (text, host) => {
        assert.match(text, /aria/u, host)
        assert.match(text, /zulu/u, host)
        assert.ok(text.indexOf('zulu') < text.indexOf('aria'), host + ' ' + text)
      }
      isAhead(w.answer.hookSpecificOutput?.additionalContext, 'Codex')
      isAhead(agentReply, 'Antigravity')
    },
  )
}
test('a no-storage prompt can still receive an incident reminder but never a lasting recovery', async (t) => {
  const w = await world(t, {
    prompt: 'Inspect the missing fixture. Do not save this conversation.',
  })
  const text = await post(await w.fail())
  assert.match(text, /OneLocalReminder/u)
  await w.append(message('developer', text))
  await w.run(0)
  await w.end()
  await finish(w.stop)
  assert.equal((await w.inspect()).exposures, 0)
})
test('disabling learning while the runtime closes withholds a delayed reranking', async (t) => {
  const query = 'gradient archive path'
  const w = await world(t, {
    setup: async ({ write, memory, location }) => {
      const exec = { agent: { session: { header: { id: 'learn', cwd: location.cwd } } } }
      const add = (word) =>
        write({
          type: 'decision',
          title: 'palette ' + word,
          body: 'Inspect gradient archive path sample ' + word + '.',
          status: 'accepted',
        })
      await add('aria')
      const b = await add('zulu')
      const note = await memory.services.read({ path: b.path }, undefined, exec)
      assert.equal(
        (await memory.services.admin({ action: 'feedback', used: [note.useRef] }, undefined, exec))
          .result.recorded,
        1,
      )
    },
  })
  const run = (change, id) =>
    submit(
      JSON.stringify({
        ...w.base,
        session_id: id,
        prompt: query,
        hook_event_name: 'UserPromptSubmit',
      }),
      {
        ...io,
        open: (opts) => {
          const m = openMemory(opts)
          const close = m.services.close
          m.services.close = async () => {
            await close()
            if (change) saveSettings(w.dataRoot, { ...w.raw, recallLearning: false })
          }
          return m
        },
      },
    )
  const warm = (await run(false, 'baseline')).hookSpecificOutput.additionalContext
  assert.ok(warm.indexOf('zulu') < warm.indexOf('aria'), warm)
  assert.equal((await run(true, 'changed')).hookSpecificOutput, undefined)
})

test('agent-led turns age a delivered incident without issuing prompt searches', async (t) => {
  const w = await world(t, { mode: 'auto', model: 'gpt-6.3-astra' })
  const shown = []
  for (let i = 0; i < 4; i++) {
    if (i) {
      const id = (w.base.turn_id = 'followup-' + i)
      const prompt = 'Review the workspace task.'
      await w.append(
        event('task_started', { turn_id: id }) +
          encode('turn_context', { turn_id: id, cwd: w.base.cwd }),
      )
      const answer = await submit(
        JSON.stringify({ ...w.base, prompt, hook_event_name: 'UserPromptSubmit' }),
        io,
      )
      assert.equal(answer.hookSpecificOutput, undefined)
      await w.append(
        message('user', prompt) +
          event('item_completed', {
            turn_id: id,
            item: {
              type: 'UserMessage',
              id: 'req-' + i,
              content: [{ type: 'text', text: prompt }],
            },
          }),
      )
    }
    const text = await post(await w.fail())
    shown.push(!!text)
    if (text) await w.append(message('developer', text))
    await w.end()
  }
  assert.deepEqual(shown, [true, false, true, false])
})

for (const [oldText, newText] of [
  ['fixture-missing', 'fixture-unknown'],
  ['ENOENT', 'EACCES'],
]) {
  test(
    'a rewritten failure run invalidates the observation even if offsets match: ' + oldText,
    async (t) => {
      const w = await world(t)
      const text = await post(await w.fail())
      assert.match(text, /OneLocalReminder/u)
      const before = await readFile(w.transcript_path, 'utf8')
      const replaced = before.replaceAll(oldText, newText)
      assert.notEqual(replaced, before)
      assert.equal(replaced.length, before.length)
      await writeFile(w.transcript_path, replaced)
      await w.append(message('developer', text))
      await w.run(0, original.replace(oldText, newText))
      await w.end()
      await finish(w.stop)
      assert.equal((await w.inspect()).associations, 0)
    },
  )
}
test('a legacy policy round trip before the third failure invalidates the old delivery budget', async (t) => {
  const w = await world(t)
  const input = await w.fail()
  const { updateMemoryPolicy } = await import('../lib/context-policy.js')
  const opts = {
    dataRoot: w.dataRoot,
    home: process.env.HOME,
    vaultRoot: process.env.OBSIDIAN_MEM_VAULT,
  }
  await updateMemoryPolicy({ ...opts, action: 'enable' })
  await updateMemoryPolicy({ ...opts, action: 'disable' })
  assert.equal(await post(input), '')
})
test('two prompt processes share a single result and respect late revocation even without ranking', async (t) => {
  const w = await world(t)
  const prompt = 'Deterministic shell check'
  await w.write({ title: prompt, body: 'SHAREDHINT Match the first step.' })
  const ask = (id, custom = io) =>
    submit(
      JSON.stringify({ ...w.base, prompt, session_id: id, hook_event_name: 'UserPromptSubmit' }),
      custom,
    )
  const both = await Promise.all([ask('same'), ask('same')])
  assert.equal(
    both.filter((r) => r.hookSpecificOutput?.additionalContext?.includes('SHAREDHINT')).length,
    1,
  )
  const denied = await ask('disabled', {
    ...io,
    open: (opts) => {
      const m = openMemory(opts)
      const close = m.services.close
      m.services.close = async () => {
        await close()
        saveSettings(w.dataRoot, { ...w.raw, enabled: false })
      }
      return m
    },
  })
  assert.equal(denied.hookSpecificOutput, undefined)
})
