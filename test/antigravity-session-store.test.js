import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { FailureStreak } from '../lib/failure-streak.js'
import {
  appendGraphActivity,
  findSessionCwd,
  hydrateFailureStreak,
  listRecentSessions,
  readActiveSession,
  readConversationState,
  readGraphActivitySince,
  serializeFailureStreak,
  updateConversationState,
} from '../antigravity/session-store.mjs'
import { skipWithoutFileSymlink } from './platform-capabilities.js'

async function makeTempDataRoot() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-session-test-'))
  const dataRoot = join(root, 'data')
  await fs.mkdir(dataRoot, { recursive: true })
  return {
    root,
    dataRoot,
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('updateConversationState persists private state, updates active.json, and resolves session cwd', async () => {
  const env = await makeTempDataRoot()
  try {
    const workspaceA = join(env.root, 'proj-a')
    const workspaceB = join(env.root, 'proj-b')
    await fs.mkdir(workspaceA, { recursive: true })
    await fs.mkdir(workspaceB, { recursive: true })

    const updated = await updateConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-1',
      workspacePaths: [workspaceA],
      transcriptPath: join(env.root, 'transcript-1.jsonl'),
      now: 1700000001000,
      update: (state) => ({
        ...state,
        briefInjected: true,
        seenPaths: ['Decisions/ADR-1.md'],
      }),
    })

    assert.equal(updated.conversationId, 'conv-1')
    assert.equal(updated.cwd, workspaceA)
    assert.equal(updated.briefInjected, true)
    assert.deepEqual(updated.seenPaths, ['Decisions/ADR-1.md'])

    const readBack = await readConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-1',
    })
    assert.equal(readBack.briefInjected, true)
    assert.equal(readBack.cwd, workspaceA)

    assert.equal(await findSessionCwd(env.dataRoot, 'conv-1'), workspaceA)

    await updateConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-2',
      workspacePaths: [workspaceB],
      now: 1700000005000,
    })

    const activeGlobal = await readActiveSession({ dataRoot: env.dataRoot })
    assert.equal(activeGlobal?.conversationId, 'conv-2')
    assert.equal(activeGlobal?.cwd, workspaceB)

    const activeA = await readActiveSession({
      dataRoot: env.dataRoot,
      workspacePath: workspaceA,
    })
    assert.equal(activeA?.conversationId, 'conv-1')

    const recent = await listRecentSessions({ dataRoot: env.dataRoot, limit: 5 })
    assert.equal(recent.length, 2)
    assert.equal(recent[0].conversationId, 'conv-2')
    assert.equal(recent[1].conversationId, 'conv-1')
  } finally {
    await env.cleanup()
  }
})

test('concurrent updates to the same conversation preserve both mutations', async () => {
  const env = await makeTempDataRoot()
  try {
    await Promise.all([
      updateConversationState({
        dataRoot: env.dataRoot,
        conversationId: 'conv-concurrent',
        cwd: env.root,
        update: (state) => ({
          ...state,
          seenPaths: [...state.seenPaths, 'a.md'],
        }),
      }),
      updateConversationState({
        dataRoot: env.dataRoot,
        conversationId: 'conv-concurrent',
        cwd: env.root,
        update: (state) => ({
          ...state,
          seenPaths: [...state.seenPaths, 'b.md'],
        }),
      }),
    ])
    const state = await readConversationState({
      dataRoot: env.dataRoot,
      conversationId: 'conv-concurrent',
    })
    assert.equal(state.seenPaths.includes('a.md'), true)
    assert.equal(state.seenPaths.includes('b.md'), true)
  } finally {
    await env.cleanup()
  }
})

test('appendGraphActivity and readGraphActivitySince track monotonic cursors and trim safely', async () => {
  const env = await makeTempDataRoot()
  try {
    await appendGraphActivity({
      dataRoot: env.dataRoot,
      conversationId: 'conv-graph',
      paths: ['Decisions/ADR-1.md', 'Pitfalls/p1.md'],
      kind: 'search',
      at: 1700000000100,
    })
    const first = await readGraphActivitySince({
      dataRoot: env.dataRoot,
      conversationId: 'conv-graph',
      after: 0,
    })
    assert.equal(first.cursor, 2)
    assert.equal(first.events.length, 2)
    assert.equal(first.events[0].path, 'Decisions/ADR-1.md')
    assert.equal(first.events[1].kind, 'search')

    await appendGraphActivity({
      dataRoot: env.dataRoot,
      conversationId: 'conv-graph',
      paths: ['Daily/2026-11-24.md'],
      kind: 'write',
      at: 1700000000200,
    })
    const delta = await readGraphActivitySince({
      dataRoot: env.dataRoot,
      conversationId: 'conv-graph',
      after: first.cursor,
    })
    assert.equal(delta.cursor, 3)
    assert.equal(delta.events.length, 1)
    assert.equal(delta.events[0].path, 'Daily/2026-11-24.md')
  } finally {
    await env.cleanup()
  }
})

test('serializeFailureStreak and hydrateFailureStreak round-trip three-failure trigger across processes', async () => {
  const streak1 = new FailureStreak()
  streak1.observe({
    type: 'tool/call',
    data: { callId: 'c1', name: 'run_command' },
  })
  streak1.observe({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'c1',
        isError: true,
        content: [{ type: 'text', text: 'ENOENT: no such file' }],
      },
    },
  })
  streak1.observe({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 2,
      name: 'run_command',
      message: {
        role: 'tool',
        isError: true,
        content: [{ type: 'text', text: 'ENOENT: no such file' }],
      },
    },
  })
  assert.equal(streak1.consume(), null)

  const snap = serializeFailureStreak(streak1)
  const streak2 = hydrateFailureStreak(snap)
  streak2.observe({
    type: 'tool/result',
    data: {
      turn: 1,
      step: 3,
      name: 'run_command',
      message: {
        role: 'tool',
        isError: true,
        content: [{ type: 'text', text: 'ENOENT: no such file' }],
      },
    },
  })
  const run = streak2.consume()
  assert.ok(run)
  assert.equal(run.hard, 3)
  assert.deepEqual(run.tools, ['run_command'])
  assert.deepEqual(run.kinds, ['not-found'])
  assert.equal(hydrateFailureStreak(serializeFailureStreak(streak2)).consume(), null)
})

test(
  'symlinked conversation state fails closed instead of reading or writing outside root',
  { skip: skipWithoutFileSymlink() },
  async () => {
    const env = await makeTempDataRoot()
    try {
      const agDir = join(env.dataRoot, 'antigravity', 'sessions')
      await fs.mkdir(agDir, { recursive: true })
      const outside = join(env.root, 'outside.json')
      await fs.writeFile(outside, '{"briefInjected":true}', 'utf8')
      // Even if an attacker placed a symlink at active.json, reading refuses it
      await fs.symlink(outside, join(env.dataRoot, 'antigravity', 'active.json'))
      const active = await readActiveSession({ dataRoot: env.dataRoot })
      assert.equal(active, null)
    } finally {
      await env.cleanup()
    }
  },
)
