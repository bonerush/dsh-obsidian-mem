import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runHook as start } from '../codex/session-start.mjs'
import { runHook as submit } from '../codex/prompt-submit.mjs'

const model = 'gpt-6.3-astra'
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'mem-mode-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  // Keep direct node --test invocations independent of the user's profile and panel toggles.
  for (const [key, dir] of [
    ['CODEX_HOME', 'profile'],
    ['DSH_HOME', 'private'],
  ]) {
    const before = process.env[key]
    process.env[key] = join(cwd, dir)
    t.after(() => {
      if (before === undefined) delete process.env[key]
      else process.env[key] = before
    })
  }
  const calls = { opened: 0, brief: 0, curate: 0, closed: 0, search: 0, read: 0 }
  const config = { enabled: true, autoCurate: true, briefBudgetChars: 1200, recallBudgetChars: 500 }
  const io = {
    out: { write() {} },
    err: { write() {} },
    read: async () => {
      calls.read++
      return null
    },
    open() {
      calls.opened++
      return {
        cwd,
        config,
        dataRoot: cwd,
        bindingFor: async () => ({ kind: 'bound', repoRoot: cwd }),
        services: {
          brief: async () => {
            calls.brief++
            return { text: 'private decision', status: 'ready' }
          },
          close: async () => {
            calls.closed++
          },
          curateCurrentProject: async () => {
            calls.curate++
          },
          search: async () => {
            calls.search++
            return []
          },
        },
      }
    },
  }
  const send = (f, extra = {}) =>
    f(
      JSON.stringify({
        session_id: 'temporary',
        hook_event_name: f === submit ? 'UserPromptSubmit' : 'SessionStart',
        source: 'startup',
        cwd,
        model,
        prompt: '修复 Aurora 导入格式。',
        ...extra,
      }),
      io,
    )
  return { send, cwd, io, config, calls }
}

test('an exact Astra turn never opens a recall service, including after a model change', async (t) => {
  const { send, calls } = fixture(t)
  await send(submit)
  assert.equal(calls.opened, 0)
  await send(submit, { model: 'unverified-astra' })
  assert.equal(calls.search, 1)
  await send(submit, { model })
  assert.equal(calls.opened, 1)
  await send(submit, { model: null, prompt: '不要检索历史项目资料，直接把萤石快照用 7 秒。' })
  assert.equal(calls.search, 1)
  await send(submit, { model: null })
  assert.equal(calls.search, 2)
})

test('Astra gets a procedure once, no historical startup text or transcript scan, maintenance remains separate', async (t) => {
  const { send, calls, cwd, config } = fixture(t)
  const guide = (await send(start, { transcript_path: join(cwd, 'rollout') })).hookSpecificOutput
    ?.additionalContext
  assert.match(guide, /mem_search.*mem_read/s)
  assert.doesNotMatch(guide, /private decision/)
  assert.equal(calls.read, 0)
  assert.equal(calls.brief, 0)
  assert.equal(calls.curate, 1)
  assert.equal(calls.closed, 1)
  assert.deepEqual(await send(start, { source: 'resume' }), { continue: true })
  assert.equal(calls.read, 0)
  writeFileSync(join(cwd, 'AGENTS.md'), guide + '\n')
  assert.deepEqual(await send(start), { continue: true })
  assert.equal(calls.brief, 0)
  assert.equal(readFileSync(join(cwd, 'AGENTS.md'), 'utf8'), guide + '\n')
  writeFileSync(join(cwd, 'AGENTS.override.md'), 'Different policy')
  assert.equal((await send(start)).hookSpecificOutput.additionalContext, guide)
  assert.equal(
    (await send(start, { model: 'other' })).hookSpecificOutput.additionalContext,
    'private decision',
  )
  config.injectBrief = false
  assert.deepEqual(await send(start), { continue: true })
  config.injectBrief = true
  config.enabled = false
  assert.deepEqual(await send(start), { continue: true })
  assert.equal(calls.opened, calls.closed)
})
test('inactive hook modes and tool inventory are evaluated separately from capture', async () => {
  const { chooseRecall } = await import('../lib/recall-policy.js')
  const base = { host: 'codex', model, tools: true, guide: true, startup: true, prompt: true }
  const mode = (o) => chooseRecall({ ...base, ...o }).mode
  assert.equal(mode({}), 'autonomous')
  assert.equal(mode({ model: 'gpt-6.3-astra-test' }), 'automatic')
  assert.equal(mode({ model: 'gpt-6.3-astra\n' }), 'automatic')
  assert.equal(mode({ host: 'dsh' }), 'automatic')
  assert.equal(mode({ host: 'antigravity' }), 'automatic')
  assert.equal(mode({ host: 'other', capable: true }), 'autonomous')
  assert.equal(mode({ host: 'other', capable: true, tools: false }), 'automatic')
  assert.equal(mode({ tools: false, prompt: true, startup: false }), 'assisted')
  assert.equal(mode({ tools: false, prompt: false, startup: false }), 'unavailable')
  assert.equal(mode({ tools: true, model: 'other', startup: false, prompt: false }), 'autonomous')
  assert.equal(mode({ override: 'automatic' }), 'automatic')
  assert.equal(mode({ override: 'assisted' }), 'assisted')
  assert.equal(mode({ override: 'autonomous', model: 'other' }), 'autonomous')
  assert.equal(mode({ override: 'autonomous', tools: false }), 'unavailable')
  assert.equal(mode({ override: 'bogus' }), 'autonomous')
  assert.equal(mode({ refused: true }), 'suppressed')
  assert.equal(mode({ disabled: true, override: 'automatic' }), 'suppressed')
})

test('nested guidance suppresses duplicate reminders without reading paths outside the project', async (t) => {
  const { send, cwd } = fixture(t)
  const guide = (await send(start)).hookSpecificOutput?.additionalContext
  assert.match(guide, /mem_search/)
  const sub = join(cwd, 'nested')
  mkdirSync(sub)
  writeFileSync(join(sub, 'AGENTS.md'), 'Project notes\n\n' + guide + '\n')
  assert.deepEqual(await send(start, { cwd: sub }), { continue: true })
  assert.equal((await send(start, { cwd: tmpdir() })).hookSpecificOutput.additionalContext, guide)
})

test('the idle Stop and Astra submit paths keep heavy dependencies unloaded', (t) => {
  const { cwd } = fixture(t)
  const input = {
    cwd,
    model,
    session_id: 'root',
    turn_id: 'one',
    prompt: 'Fix the import',
    last_assistant_message: 'OK',
    transcript_path: join(cwd, 'absent'),
  }
  for (const [entry, hook_event_name] of [
    ['stop', 'Stop'],
    ['prompt-submit', 'UserPromptSubmit'],
  ]) {
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { registerHooks } from 'node:module'
    import { pathToFileURL } from 'node:url'
    registerHooks({load(url,ctx,next){
     if(/(runtime[.]mjs|capture[.]js|prompt-recall[.]js|session-planner[.]js)$/.test(url))process.stderr.write('unnecessary load '+url)
     return next(url,ctx)
    }})
    await import(pathToFileURL(process.argv[1]))
  `,
        fileURLToPath(new URL('../codex/' + entry + '.mjs', import.meta.url)),
      ],
      {
        cwd,
        input: JSON.stringify({ ...input, hook_event_name }),
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: cwd,
          DSH_HOME: join(cwd, 'dsh'),
          CODEX_HOME: join(cwd, 'code'),
        },
      },
    )
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stderr, '')
    assert.deepEqual(JSON.parse(r.stdout), entry === 'stop' ? {} : { continue: true })
  }
})

test('Codex manual read overrides preserve due curation without injecting a startup rule or history', async (t) => {
  const key = 'OBSIDIAN_MEM_RECALL_MODE',
    prior = process.env[key]
  try {
    for (const mode of ['assisted', 'autonomous']) {
      const { send, calls } = fixture(t)
      process.env[key] = mode
      assert.deepEqual(await send(start), { continue: true })
      assert.equal(calls.curate, 1, mode)
      assert.equal(calls.brief, 0)
      await send(submit)
      assert.equal(calls.search, Number(mode === 'assisted'))
      assert.equal(calls.closed, calls.opened)
    }
  } finally {
    if (prior === undefined) delete process.env[key]
    else process.env[key] = prior
  }
})

test('Codex keeps explicit access to the full portable protocol without an implicit trigger', () => {
  const dir = new URL(
    '../codex/marketplace/plugins/dsh-obsidian-mem/skills/obsidian-mem/',
    import.meta.url,
  )
  const guide = readFileSync(new URL('SKILL.md', dir), 'utf8')
  assert.match(guide, /Before binding, writing, reviewing proposals/)
  assert.match(guide, /Never delete any vault file/)
  const policy = readFileSync(new URL('agents/openai.yaml', dir), 'utf8')
  assert.equal(policy.trim().replaceAll('\r', ''), 'policy:\n  allow_implicit_invocation: false')
})
