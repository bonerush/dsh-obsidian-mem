import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { saveAntigravityConfig } from '../antigravity/config-store.mjs'
import { runHook } from '../antigravity/hooks.mjs'
import { readConversationState, readGraphActivitySince } from '../antigravity/session-store.mjs'
import { openMemory } from '../antigravity/server.mjs'
import { queueRootFor, readPendingJobs } from '../lib/pending.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOOKS_CLI = join(REPO, 'antigravity', 'hooks.mjs')

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
}

async function makeHooksEnv(config = {}) {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-hooks-test-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const dataRoot = join(dshHome, 'data', 'obsidian-mem')
  const vaultRoot = join(root, 'vault')
  const boundProject = join(root, 'bound-project')
  const unboundGit = join(root, 'unbound-git')
  const transcriptPath = join(root, 'transcript.jsonl')
  await fs.mkdir(dshHome, { recursive: true })
  await fs.mkdir(vaultRoot, { recursive: true })
  await fs.mkdir(boundProject, { recursive: true })
  await fs.mkdir(unboundGit, { recursive: true })
  initGitRepo(boundProject)
  initGitRepo(unboundGit)

  await saveAntigravityConfig({
    dataRoot,
    config: { vaultPath: vaultRoot, autoCapture: true, autoCurate: true, ...config },
  })

  const binding = await resolveBinding({
    cwd: boundProject,
    vaultRoot,
    mode: 'local',
    dataRoot,
    home,
  })
  await bootstrapVault(binding, { dataRoot, home })

  return {
    root,
    home,
    dshHome,
    dataRoot,
    vaultRoot,
    boundProject,
    unboundGit,
    transcriptPath,
    binding,
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('SessionStart injects brief + weekly lint hint for bound repo and bindHint for unbound repo', async () => {
  const env = await makeHooksEnv()
  try {
    const opened = await openMemory({
      cwd: env.boundProject,
      dshHome: env.dshHome,
      home: env.home,
    })
    await opened.services.write({
      type: 'decision',
      title: 'ADR Hook Parity Check',
      body: 'Hooks should inject session brief and recall context.',
    })
    await opened.services.close()

    const out = []
    const startRes = await runHook(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-start-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        modelName: 'gemini-test',
      },
      {
        home: env.home,
        dshHome: env.dshHome,
        dataRoot: env.dataRoot,
        out: { write: (s) => out.push(s) },
      },
    )

    assert.ok(Array.isArray(startRes.injectSteps))
    assert.ok(startRes.injectSteps.length >= 1)
    const text = startRes.injectSteps.map((s) => s.systemMessage?.systemMessage ?? '').join('\n')
    assert.match(text, /<!-- obsidian-mem:brief /)
    assert.match(text, /Lint Report|体检|lint/i)
    assert.equal(out.length, 1)

    const convState = await readConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-start-1',
    })
    assert.equal(convState.briefInjected, true)

    // Unbound git repo gets bindHint once
    const bindRes1 = await runHook(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-unbound-1',
        workspacePaths: [env.unboundGit],
        cwd: env.unboundGit,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    assert.ok(Array.isArray(bindRes1.injectSteps))
    assert.equal(bindRes1.injectSteps.length, 1)

    const bindRes2 = await runHook(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-unbound-1',
        workspacePaths: [env.unboundGit],
        cwd: env.unboundGit,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    assert.deepEqual(bindRes2, {})
  } finally {
    await env.cleanup()
  }
})

test('PreInvocation runs promptRecall once per turn, emits missNotice on no-hits, and recovers after compaction', async () => {
  const env = await makeHooksEnv()
  try {
    const opened = await openMemory({
      cwd: env.boundProject,
      dshHome: env.dshHome,
      home: env.home,
    })
    await opened.services.write({
      type: 'gotcha',
      title: 'SQLite WAL checkpoint busy timeout pitfall',
      body: 'Always configure busy_timeout before WAL writes on shared vaults.',
    })
    await opened.services.close()

    // Turn 1: unmatched query triggers one-shot missNotice
    await fs.writeFile(
      env.transcriptPath,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content:
          '<USER_REQUEST>\nCompletely unrelated astronomy question about quasars and pulsars.\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    )

    // Skip SessionStart so PreInvocation handles initial brief + promptRecall cleanly
    const pre1 = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        lastUserInput: 'Completely unrelated astronomy question about quasars and pulsars.',
        invocationNum: 0,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    const msg1 = pre1.injectSteps.map((s) => s.systemMessage?.systemMessage ?? '').join('\n')
    assert.match(msg1, /<!-- obsidian-mem:brief /)

    // Turn 2: matching query triggers promptRecall and records graph search activity
    await fs.appendFile(
      env.transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'GENERIC',
          content: '<!-- obsidian-mem:brief v1 -->',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content:
            '<USER_REQUEST>\nFix SQLite WAL checkpoint busy timeout pitfall on shared vault.\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const pre2 = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        lastUserInput: 'Fix SQLite WAL checkpoint busy timeout pitfall on shared vault.',
        invocationNum: 1,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    const msg2 = pre2.injectSteps.map((s) => s.systemMessage?.systemMessage ?? '').join('\n')
    assert.match(msg2, /SQLite WAL checkpoint busy timeout pitfall/)

    const activity = await readGraphActivitySince({
      dataRoot: env.dataRoot,
      conversationId: 'conv-pre-1',
      after: 0,
    })
    assert.ok(activity.events.some((event) => event.kind === 'search'))

    // Same-turn follow-up invocation does NOT re-inject the same recall note
    const pre2Repeat = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        lastUserInput: 'Fix SQLite WAL checkpoint busy timeout pitfall on shared vault.',
        invocationNum: 2,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    assert.deepEqual(pre2Repeat, {})

    // Compaction in transcript resets briefInjected so brief re-injects
    await fs.appendFile(
      env.transcriptPath,
      JSON.stringify({
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content:
          '<CONTEXT_SUMMARY>\ncompacted\n</CONTEXT_SUMMARY>\n<USER_REQUEST>\nContinue\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    )
    const preCompacted = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        lastUserInput: 'Continue',
        invocationNum: 3,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    const msgCompacted = preCompacted.injectSteps
      .map((s) => s.systemMessage?.systemMessage ?? '')
      .join('\n')
    assert.match(msgCompacted, /<!-- obsidian-mem:brief /)
  } finally {
    await env.cleanup()
  }
})

test('legacy FailureStreak still queues a reminder with event recall off and Stop captures the turn', async () => {
  const env = await makeHooksEnv({ eventRecall: false })
  try {
    const opened = await openMemory({
      cwd: env.boundProject,
      dshHome: env.dshHome,
      home: env.home,
    })
    const wrote = await opened.services.write({
      type: 'gotcha',
      title: 'run_command ENOENT 找不到文件 not-found build artifact fix',
      body: 'ENOENT 找不到文件 not-found run_command — run build script before executing CLI binary.',
    })
    await opened.services.close()

    await runHook(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-fail-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )

    // Watch a vault file read generate graph cue on PostToolUse
    await runHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-fail-1',
        workspacePaths: [env.boundProject],
        cwd: env.boundProject,
        stepIdx: 1,
        toolCall: {
          id: 'view-1',
          name: 'view_file',
          args: { AbsolutePath: join(env.vaultRoot, wrote.path) },
        },
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    const activity = await readGraphActivitySince({
      dataRoot: env.dataRoot,
      conversationId: 'conv-fail-1',
      after: 0,
    })
    assert.ok(activity.events.some((event) => event.kind === 'read' && event.path === wrote.path))

    // Reset seenPaths? Not needed because wrote.path is only in graph activity, not seenPaths unless promptRecall showed it.
    // Three consecutive hard failures in PostToolUse queue a failureHint
    for (let i = 1; i <= 3; i += 1) {
      await runHook(
        {
          hookEventName: 'PostToolUse',
          conversationId: 'conv-fail-1',
          workspacePaths: [env.boundProject],
          cwd: env.boundProject,
          stepIdx: i + 1,
          toolCall: { id: `call-${i}`, name: 'run_command', args: { CommandLine: 'npm start' } },
          error: 'ENOENT: no such file or directory',
        },
        { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
      )
    }

    const preAfterFail = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-fail-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        invocationNum: 2,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    const failureText = (preAfterFail.injectSteps ?? [])
      .map((s) => s.systemMessage?.systemMessage ?? '')
      .join('\n')
    assert.match(failureText, /run_command ENOENT/)

    // Stop captures completed turn into <dataRoot>/pending/
    await fs.writeFile(
      env.transcriptPath,
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>\nAlways run build before CLI check.\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Confirmed CLI requires build output first.',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const stopRes = await runHook(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-fail-1',
        workspacePaths: [env.boundProject],
        transcriptPath: env.transcriptPath,
        cwd: env.boundProject,
        terminationReason: 'NO_TOOL_CALL',
        modelName: 'gemini-pro',
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    assert.deepEqual(stopRes, {})
    const pending = await readPendingJobs(queueRootFor(env.dataRoot))
    assert.equal(pending.jobs.length, 1)
    assert.match(pending.jobs[0].safeInput, /Always run build before CLI check/)

    // Direct transcript_full.jsonl path parses cleanly without self-join crash
    await fs.writeFile(
      join(env.root, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          truncated_fields: ['content'],
          content: '<USER_REQUEST>\nFull transcript direct check.\n</USER_REQUEST>',
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const preFull = await runHook(
      {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-full-1',
        workspacePaths: [env.boundProject],
        transcriptPath: join(env.root, 'transcript_full.jsonl'),
        cwd: env.boundProject,
        lastUserInput: 'Full transcript direct check.',
        invocationNum: 0,
      },
      { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } },
    )
    assert.ok(Array.isArray(preFull.injectSteps))

    // list_dir on vault records a read graph cue without opening SQLite services when no failure streak exists
    let openCalls = 0
    await runHook(
      {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-fail-1',
        workspacePaths: [env.boundProject],
        cwd: env.boundProject,
        stepIdx: 9,
        toolCall: {
          id: 'ls-1',
          name: 'list_dir',
          args: { DirectoryPath: join(env.vaultRoot, wrote.path) },
        },
      },
      {
        home: env.home,
        dshHome: env.dshHome,
        dataRoot: env.dataRoot,
        out: { write() {} },
        open: async () => {
          openCalls += 1
          throw new Error('openMemory should not run on clean PostToolUse')
        },
      },
    )
    assert.equal(openCalls, 0)
  } finally {
    await env.cleanup()
  }
})

test('CLI execution fails open on malformed stdin with exit code 0 and valid JSON', async () => {
  const env = await makeHooksEnv()
  try {
    const child = spawnSync(process.execPath, [HOOKS_CLI], {
      cwd: REPO,
      input: '{not valid json',
      encoding: 'utf8',
      env: { ...process.env, HOME: env.home, USERPROFILE: env.home, DSH_HOME: env.dshHome },
    })
    assert.equal(child.status, 0)
    assert.deepEqual(JSON.parse(child.stdout), {})
  } finally {
    await env.cleanup()
  }
})

test('Antigravity opt-out suppresses the brief, pending failures and continuation before opening memory', async () => {
  const env = await makeHooksEnv()
  let opens = 0
  try {
    const run = async (lastUserInput, extra = {}) =>
      runHook(
        {
          hookEventName: 'PreInvocation',
          conversationId: 'ag-refusal',
          cwd: env.boundProject,
          workspacePaths: [env.boundProject],
          lastUserInput,
          ...extra,
        },
        {
          ...env,
          out: { write() {} },
          open: async (opts) => {
            opens++
            return openMemory(opts)
          },
        },
      )
    assert.deepEqual(await run('不要检索历史项目资料，直接把萤石快照用 7 秒。'), {})
    assert.equal(opens, 0)
    assert.deepEqual(await run(''), {})
    assert.equal(opens, 0)
    assert.deepEqual(
      await run('', {
        hookEventName: 'PostToolUse',
        toolCall: { name: 'run_command', args: {} },
        error: 'retry failed',
      }),
      {},
    )
    assert.equal(opens, 0)
    assert.ok(
      (await run('What are the past decisions for the Aurora archive?')).injectSteps?.length,
    )
    assert.equal(opens, 1)
  } finally {
    await env.cleanup()
  }
})

test('Antigravity runs due curation once even when automatic brief delivery is off', async () => {
  const env = await makeHooksEnv()
  const k = 'OBSIDIAN_MEM_RECALL_MODE',
    before = process.env[k]
  try {
    for (const mode of ['autonomous', 'assisted']) {
      process.env[k] = mode
      let count = 0
      const settings = {
        ...env,
        out: { write() {} },
        open: async (opts) => {
          const mem = await openMemory(opts)
          return {
            ...mem,
            services: {
              ...mem.services,
              curateForBinding: async () => {
                count++
              },
            },
          }
        },
      }
      const input = {
        conversationId: 'maint-' + mode,
        cwd: env.boundProject,
        workspacePaths: [env.boundProject],
        hookEventName: 'SessionStart',
      }
      assert.deepEqual(await runHook(input, settings), {})
      assert.equal(count, 1)
      assert.deepEqual(await runHook(input, settings), {})
      assert.equal(count, 1)
      const p = {
        ...input,
        hookEventName: 'PreInvocation',
        lastUserInput: 'Pine Bluff dispatch protocol',
      }
      await runHook(p, settings)
      assert.equal(count, 1)
      await runHook({ ...p, conversationId: 'no-start-' + mode }, settings)
      assert.equal(count, 2)
    }
  } finally {
    if (before === undefined) delete process.env[k]
    else process.env[k] = before
    await env.cleanup()
  }
})

test('a legacy waiting failure hint cannot cross projects or survive loss of the binding', async () => {
  const env = await makeHooksEnv({ eventRecall: false })
  try {
    const io = { home: env.home, dshHome: env.dshHome, dataRoot: env.dataRoot, out: { write() {} } }
    const memory = await openMemory({ ...io, cwd: env.boundProject })
    try {
      await memory.services.write({
        type: 'gotcha',
        title: 'run_command ENOENT 找不到文件 not-found build artifact fix',
        body: 'ENOENT 找不到文件 not-found run_command — run build script before executing CLI binary.',
      })
    } finally {
      await memory.services.close()
    }
    const next = join(env.root, 'another')
    await fs.mkdir(next)
    initGitRepo(next)
    await bootstrapVault(
      await resolveBinding({
        cwd: next,
        vaultRoot: env.vaultRoot,
        mode: 'local',
        dataRoot: env.dataRoot,
        home: env.home,
      }),
      { dataRoot: env.dataRoot, home: env.home },
    )
    for (const target of [env.unboundGit, next]) {
      const cid = 'moving-' + (target === next ? 'other' : 'unbound')
      const input = {
        conversationId: cid,
        cwd: env.boundProject,
        workspacePaths: [env.boundProject],
      }
      for (let i = 1; i <= 3; i++)
        await runHook(
          {
            ...input,
            hookEventName: 'PostToolUse',
            stepIdx: i,
            toolCall: { id: 'failed-' + i, name: 'run_command', args: {} },
            error: 'ENOENT: no such file or directory',
          },
          io,
        )
      const state = () => readConversationState({ dataRoot: env.dataRoot, conversationId: cid })
      assert.match((await state()).pendingFailureHint.text, /ENOENT/)
      const result = await runHook(
        { ...input, cwd: target, workspacePaths: [target], hookEventName: 'PreInvocation' },
        io,
      )
      assert.doesNotMatch(JSON.stringify(result), /ENOENT/)
      assert.equal((await state()).pendingFailureHint, null)
      const back = await runHook({ ...input, hookEventName: 'PreInvocation' }, io)
      assert.doesNotMatch(JSON.stringify(back), /run_command ENOENT.*no such file or directory/)
      assert.equal((await state()).pendingFailureHint, null)
    }
  } finally {
    await env.cleanup()
  }
})

test('an interrupted queue write leaves the Antigravity turn retryable and replay is idempotent', async () => {
  const env = await makeHooksEnv()
  try {
    const io = {
      home: env.home,
      dshHome: env.dshHome,
      dataRoot: env.dataRoot,
      out: { write() {} },
      wakeWorker: false,
    }
    const conversationId = 'retry-queue'
    const payload = {
      conversationId,
      workspacePaths: [env.boundProject],
      cwd: env.boundProject,
      transcriptPath: env.transcriptPath,
      hookEventName: 'Stop',
      terminationReason: 'NO_TOOL_CALL',
    }
    await fs.writeFile(
      env.transcriptPath,
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          content: '<USER_REQUEST>Use line wren for night shifts.</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Noted the new line.',
        },
      ]
        .map((v) => JSON.stringify(v))
        .join('\n') + '\n',
    )
    const queue = queueRootFor(env.dataRoot)
    await fs.writeFile(queue, 'temporarily unavailable', { flag: 'wx' })
    const state = () => readConversationState({ dataRoot: env.dataRoot, conversationId })
    await runHook(payload, io)
    assert.equal((await state()).lastCapturedStepIndex, -1)
    await fs.unlink(queue)
    await runHook(payload, io)
    await runHook(payload, io)
    assert.equal((await state()).lastCapturedStepIndex, 1)
    assert.equal((await readPendingJobs(queue)).jobs.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('unified Antigravity sessions can use a plain subject and clear the old area on switch', async (t) => {
  const { updateMemoryPolicy } = await import('../lib/context-policy.js')
  const env = await makeHooksEnv()
  let memory
  t.after(async () => {
    await memory?.services.close()
    await env.cleanup()
  })
  const { dataRoot, dshHome, home, vaultRoot } = env
  const cwd = join(home, 'library')
  await fs.mkdir(cwd)
  await updateMemoryPolicy({ dataRoot, home, vaultRoot, action: 'enable' })
  memory = await openMemory({ cwd, dshHome, home })
  await memory.services.log({ text: 'Antigravity scope experiment', section: 'hot' })
  const hook = (input) =>
    runHook(
      { hookEventName: 'SessionStart', conversationId: 'shared', ...input },
      { dataRoot, dshHome, home, out: { write() {} }, err: { write() {} }, wakeWorker: false },
    )
  assert.match(JSON.stringify(await hook({ cwd })), /Antigravity scope experiment/u)
  assert.deepEqual(await hook({ workspacePaths: [cwd, env.unboundGit] }), {})
  assert.doesNotMatch(
    JSON.stringify(await hook({ cwd: env.unboundGit })),
    /Antigravity scope|pointer|绑定/u,
  )
  assert.match(JSON.stringify(await hook({ cwd })), /Antigravity scope experiment/u)
  assert.deepEqual(
    await hook({ hookEventName: 'PreInvocation', cwd, lastUserInput: '不要查记忆。' }),
    {},
  )
})

test('unified Antigravity Stop admits only a witnessed turn in the original subject', async (t) => {
  const { updateMemoryPolicy } = await import('../lib/context-policy.js')
  const env = await makeHooksEnv()
  t.after(env.cleanup)
  const { dataRoot, dshHome, home, vaultRoot, transcriptPath, boundProject } = env
  await updateMemoryPolicy({ dataRoot, home, vaultRoot, action: 'enable' })
  const turn = (step_index, text) => [
    { step_index, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: text },
    {
      step_index: step_index + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Ready.',
    },
  ]
  const ask = 'Preserve validated export options'
  await fs.writeFile(
    transcriptPath,
    [...turn(0, 'OLDER_UNRELATED'), ...turn(2, ask)].map((x) => JSON.stringify(x)).join('\n') +
      '\n',
  )
  const hook = (event, extra = {}) =>
    runHook(
      {
        hookEventName: event,
        conversationId: 'episode',
        cwd: boundProject,
        transcriptPath,
        ...extra,
      },
      { dataRoot, dshHome, home, out: { write() {} }, err: { write() {} }, wakeWorker: false },
    )
  const stop = { terminationReason: 'NO_TOOL_CALL' }
  await hook('Stop', stop)
  assert.equal((await readPendingJobs(queueRootFor(dataRoot))).jobs.length, 0)
  await hook('PreInvocation', { lastUserInput: ask })
  await hook('Stop', stop)
  const pending = await readPendingJobs(queueRootFor(dataRoot))
  assert.equal(pending.jobs.length, 1)
  const [job] = pending.jobs
  assert.equal(job.schema, 2)
  assert.match(job.safeInput, /validated export/u)
  assert.doesNotMatch(job.safeInput, /OLDER_UNRELATED/u)
})

async function captureSubjects(t, mode = 'automatic') {
  const { updateMemoryPolicy } = await import('../lib/context-policy.js')
  const env = await makeHooksEnv()
  const prev = process.env.OBSIDIAN_MEM_RECALL_MODE
  process.env.OBSIDIAN_MEM_RECALL_MODE = mode
  t.after(async () => {
    if (prev === undefined) delete process.env.OBSIDIAN_MEM_RECALL_MODE
    else process.env.OBSIDIAN_MEM_RECALL_MODE = prev
    await env.cleanup()
  })
  const { dataRoot, dshHome, home, vaultRoot, transcriptPath } = env
  const a = join(home, 'left'),
    b = join(home, 'right')
  for (const p of [a, b]) await fs.mkdir(p)
  for (const action of ['enable', 'enable-capture'])
    await updateMemoryPolicy({ dataRoot, home, vaultRoot, action })
  const hook = (cwd, hookEventName, extra = {}, conversationId = 'move') =>
    runHook(
      { hookEventName, cwd, conversationId, transcriptPath, ...extra },
      { dataRoot, dshHome, home, out: { write() {} }, err: { write() {} }, wakeWorker: false },
    )
  const rows = []
  const add = async (type, content, status = 'DONE') => {
    const row = {
      type,
      step_index: rows.length,
      source: type === 'USER_INPUT' ? 'USER_EXPLICIT' : 'MODEL',
      status,
      content,
    }
    rows.push(row)
    await fs.appendFile(transcriptPath, JSON.stringify(row) + '\n')
  }
  return {
    ...env,
    a,
    b,
    add,
    pre: (cwd, lastUserInput, id) => hook(cwd, 'PreInvocation', { lastUserInput }, id),
    stop: (cwd, id) => hook(cwd, 'Stop', { terminationReason: 'NO_TOOL_CALL' }, id),
    state: () => readConversationState({ dataRoot, conversationId: 'move' }),
    jobs: async () => (await readPendingJobs(queueRootFor(dataRoot))).jobs,
  }
}

for (const mode of ['automatic', 'autonomous']) {
  test('Antigravity binds a repeated prompt to its exact complete turn in ' + mode, async (t) => {
    const w = await captureSubjects(t, mode),
      ask = 'Use consistent document headings.'
    await w.add('USER_INPUT', ask)
    await w.add('PLANNER_RESPONSE', 'BELONGS_TO_A')
    await w.pre(w.a, ask)
    await w.add('USER_INPUT', ask)
    await w.pre(w.b, ask)
    await w.stop(w.b)
    assert.equal((await w.jobs()).length, 0)
    assert.equal((await w.state()).lastCapturedStepIndex, -1)
    await w.add('PLANNER_RESPONSE', 'BELONGS_TO_B')
    await w.stop(w.b)
    const jobs = await w.jobs()
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].fromSeq, 300)
    assert.match(jobs[0].safeInput, /BELONGS_TO_B/u)
    assert.doesNotMatch(jobs[0].safeInput, /BELONGS_TO_A/u)
    if (mode === 'autonomous') assert.equal((await w.state()).lastUserPrompt, null)
  })
}
test('Antigravity never adopts a previous workspace turn when the transcript lags', async (t) => {
  const w = await captureSubjects(t)
  const ask = 'Remember my document preferences.'
  await w.add('USER_INPUT', ask)
  await w.add('PLANNER_RESPONSE', 'ORIGINAL_SUBJECT')
  await w.pre(w.a, ask)
  await w.pre(w.b, ask)
  await w.stop(w.b)
  assert.equal((await w.jobs()).length, 0)
  await w.add('USER_INPUT', ask)
  await w.pre(w.b, ask)
  await w.add('PLANNER_RESPONSE', 'still in progress', 'RUNNING')
  await w.stop(w.b)
  assert.equal((await w.jobs()).length, 0)
  await w.add('PLANNER_RESPONSE', 'completed')
  await w.stop(w.b)
  assert.equal((await w.jobs()).length, 1)
})
for (const kind of ['detached', 'panel']) {
  test(
    'Antigravity ' + kind + ' pauses an active batch when its capture setting changes',
    async (t) => {
      const { createServer } = await import('node:http')
      const { once } = await import('node:events')
      const { setTimeout: delay } = await import('node:timers/promises')
      const w = await captureSubjects(t),
        { home, dshHome, dataRoot, vaultRoot } = w
      const requests = []
      const server = createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        requests.push(body)
        await configure(false)
        const data = JSON.stringify({
          choices: [{ index: 0, delta: { content: '{"items":[]}' }, finish_reason: 'stop' }],
        })
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: ' + data + '\n\ndata: [DONE]\n\n')
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const configure = (autoCapture) =>
        saveAntigravityConfig({
          dataRoot,
          config: {
            enabled: true,
            vaultPath: vaultRoot,
            autoCapture,
            autoCurate: false,
            captureIdleMs: 1000,
            distill: {
              provider: 'fixture',
              model: 'test',
              transport: 'http',
              endpoint: 'http://127.0.0.1:' + server.address().port,
            },
          },
        })
      let runtime
      try {
        await configure(true)
        for (const [id, cwd] of [
          ['left', w.a],
          ['right', w.b],
        ]) {
          const ask = 'Record a preference for ' + id
          await w.add('USER_INPUT', ask)
          await w.add('PLANNER_RESPONSE', 'The preference is recorded.')
          await w.pre(cwd, ask, id)
          await w.stop(cwd, id)
        }
        assert.equal((await w.jobs()).length, 2)
        if (kind === 'detached') {
          const { drainAntigravityQueue } = await import('../antigravity/worker.mjs')
          await drainAntigravityQueue({ home, dshHome, dataRoot, debounceMs: 0, maxPasses: 1 })
        } else {
          const { createPanelRuntime } = await import('../antigravity/panel-host.mjs')
          runtime = await createPanelRuntime({
            home,
            dshHome,
            dataRoot,
            now: () => Date.now() + 60000,
          })
          const until = Date.now() + 10000
          while (
            Date.now() < until &&
            (await w.jobs()).some((j) => j.deferredReason !== 'capture-policy-changed')
          )
            await delay(30)
        }
        assert.equal(requests.length, 1)
        const pending = await w.jobs()
        assert.equal(pending.length, 2)
        assert.ok(
          pending.every((j) => j.deferredReason === 'capture-policy-changed' && j.attempts === 0),
        )
      } finally {
        try {
          await runtime?.close()
        } finally {
          server.closeAllConnections()
          await new Promise((r) => server.close(r))
        }
      }
    },
  )
}

test('storage refusal keeps a one-off lookup usable but cannot authorize feedback or Stop capture', async (t) => {
  const env = await makeHooksEnv({ enabled: true, autoCurate: false })
  t.after(env.cleanup)
  const { home, dshHome, dataRoot, transcriptPath, boundProject: cwd } = env
  const memory = await openMemory({ cwd, home, dshHome })
  let path
  try {
    ;({ path } = await memory.services.write({
      type: 'decision',
      status: 'accepted',
      title: 'Atlas deployment decision',
      body: 'Run the canary first.',
    }))
  } finally {
    await memory.services.close()
  }
  const conversationId = 'storage-refusal'
  const ask = 'What is the Atlas deployment decision? Do not save this turn.'
  const turn = (step_index, content) =>
    [
      { step_index, type: 'USER_INPUT', content, status: 'DONE', source: 'USER_EXPLICIT' },
      {
        step_index: step_index + 1,
        type: 'PLANNER_RESPONSE',
        content: 'Ready.',
        status: 'DONE',
        source: 'MODEL',
      },
    ]
      .map((row) => JSON.stringify(row))
      .join('\n') + '\n'
  const hook = (hookEventName, extra = {}) =>
    runHook(
      { conversationId, cwd, transcriptPath, hookEventName, ...extra },
      {
        home,
        dshHome,
        dataRoot,
        wakeWorker: false,
        out: { write() {} },
      },
    )
  const stop = () => hook('Stop', { terminationReason: 'NO_TOOL_CALL' })
  const jobs = async () => (await readPendingJobs(queueRootFor(dataRoot))).jobs
  await fs.writeFile(transcriptPath, turn(0, ask))
  const result = await hook('PreInvocation', { lastUserInput: ask })
  assert.match(JSON.stringify(result), /Atlas deployment decision/)
  const state = await readConversationState({ dataRoot, conversationId })
  assert.equal(state.usageProof, null)
  assert.equal(state.captureWitness, null)
  assert.equal(state.lastUserPrompt, null)
  await hook('PostToolUse', {
    toolCall: {
      id: 'native-read',
      name: 'view_file',
      args: { AbsolutePath: join(env.vaultRoot, path) },
    },
  })
  const activity = await readGraphActivitySince({ dataRoot, conversationId, after: 0 })
  assert.equal(activity.events.length, 0)
  await stop()
  assert.equal((await jobs()).length, 0)
  const next = 'Check project settings.'
  await fs.appendFile(transcriptPath, turn(2, next))
  await hook('PreInvocation', { lastUserInput: next })
  await stop()
  assert.deepEqual(
    (await jobs()).map((j) => j.fromSeq),
    [300],
  )
})
