import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { enqueueTurn } from '../lib/capture.js'
import { queueRootFor, readPendingJobs } from '../lib/pending.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import {
  extractUserRequest,
  latestUserTurnKey,
  readAntigravityTranscript,
  toDshSession,
  transcriptBriefStatus,
} from '../antigravity/transcript-bridge.mjs'

async function makeWorkspaceWithVault() {
  const root = await fs.mkdtemp(join(tmpdir(), 'ag-transcript-test-'))
  const vaultRoot = join(root, 'vault')
  const dataRoot = join(root, 'data')
  const projectDir = join(root, 'project')
  await fs.mkdir(vaultRoot, { recursive: true })
  await fs.mkdir(dataRoot, { recursive: true })
  await fs.mkdir(projectDir, { recursive: true })
  const binding = await resolveBinding({
    cwd: projectDir,
    vaultRoot,
    mode: 'local',
    dataRoot,
  })
  await bootstrapVault(binding, { dataRoot })
  return {
    root,
    vaultRoot,
    dataRoot,
    projectDir,
    binding,
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

test('extractUserRequest strips wrapper tags, metadata, and compaction summaries cleanly', () => {
  const raw = [
    '<USER_REQUEST>',
    'Always run npm run check before pushing.',
    '</USER_REQUEST>',
    '',
    '<ADDITIONAL_METADATA>',
    'cursor: foo',
    '</ADDITIONAL_METADATA>',
  ].join('\n')
  assert.equal(extractUserRequest(raw), 'Always run npm run check before pushing.')

  const plain = 'Plain user question without wrapper tags'
  assert.equal(extractUserRequest(plain), plain)

  const compacted = [
    '<CONTEXT_SUMMARY>',
    'previous summary text',
    '</CONTEXT_SUMMARY>',
    '<USER_REQUEST>',
    'Resume task 4',
    '</USER_REQUEST>',
  ].join('\n')
  assert.equal(extractUserRequest(compacted), 'Resume task 4')
})

test('readAntigravityTranscript restores truncated_fields lines from transcript_full.jsonl', async () => {
  const env = await makeWorkspaceWithVault()
  try {
    const logsDir = join(env.root, 'logs')
    await fs.mkdir(logsDir, { recursive: true })
    const compactPath = join(logsDir, 'transcript.jsonl')
    const fullPath = join(logsDir, 'transcript_full.jsonl')

    const compactLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nFix sqlite FTS5 locking.\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'trunc...',
        tool_calls: [{ name: 'mem_read', args: {} }],
        truncated_fields: ['content', 'tool_calls'],
      }),
    ]
    const fullLines = [
      compactLines[0],
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Full recovered explanation about sqlite busy_timeout.',
        tool_calls: [{ name: 'mem_read', args: { path: 'Pitfalls/sqlite.md' } }],
      }),
    ]
    await fs.writeFile(compactPath, compactLines.join('\n') + '\n', 'utf8')
    await fs.writeFile(fullPath, fullLines.join('\n') + '\n', 'utf8')

    const steps = await readAntigravityTranscript(compactPath)
    assert.equal(steps.length, 2)
    assert.equal(steps[1].content, 'Full recovered explanation about sqlite busy_timeout.')
    assert.equal(steps[1].tool_calls[0].args.path, 'Pitfalls/sqlite.md')
  } finally {
    await env.cleanup()
  }
})

test('transcriptBriefStatus detects present briefs and resets after CONTEXT_SUMMARY compaction', () => {
  const normalWithBrief = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<!-- obsidian-mem:brief v1 -->\n<USER_REQUEST>\nhello\n</USER_REQUEST>',
    },
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'hi' },
  ]
  assert.deepEqual(transcriptBriefStatus(normalWithBrief), {
    hasBrief: true,
    compactedAfterBrief: false,
    briefStepIndex: 0,
    compactionStepIndex: -1,
  })

  const compactedAfter = [
    normalWithBrief[0],
    {
      step_index: 2,
      type: 'USER_INPUT',
      content:
        '<CONTEXT_SUMMARY>\nsummarized\n</CONTEXT_SUMMARY>\n<USER_REQUEST>\ncontinue\n</USER_REQUEST>',
    },
  ]
  assert.deepEqual(transcriptBriefStatus(compactedAfter), {
    hasBrief: false,
    compactedAfterBrief: true,
    briefStepIndex: 0,
    compactionStepIndex: 2,
  })
})

test('toDshSession projects Antigravity turns into enqueueTurn with idempotent floor and credential scrub', async () => {
  const env = await makeWorkspaceWithVault()
  try {
    const compactPath = join(env.root, 'transcript.jsonl')
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-24T10:00:00Z',
        content:
          '<USER_REQUEST>\nRemember rule: never mutate real ~/.dsh in tests.\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'internal reasoning should never enter capture',
        content: 'Draft before tool call',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Verified all tests use mktemp -d for isolation.',
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content:
          '<USER_REQUEST>\nUse ghp_1234567890abcdefghijklmnop as test token.\n</USER_REQUEST>',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Done testing.',
      },
    ]
    await fs.writeFile(
      compactPath,
      steps.map((step) => JSON.stringify(step)).join('\n') + '\n',
      'utf8',
    )

    const loaded = await readAntigravityTranscript(compactPath)
    assert.equal(latestUserTurnKey(loaded), 'step:3')

    const { session, turnEnds } = toDshSession({
      conversationId: 'conv-transcript-1',
      cwd: env.projectDir,
      steps: loaded,
    })
    assert.equal(turnEnds.length, 2)

    const queueRoot = queueRootFor(env.dataRoot)
    const job1 = await enqueueTurn({
      session,
      event: turnEnds[0],
      binding: env.binding,
      queueRoot,
      now: 1700000001000,
    })
    assert.ok(job1)
    assert.match(job1.safeInput, /never mutate real ~\/\.dsh in tests/)
    assert.match(job1.safeInput, /Verified all tests use mktemp -d/)
    assert.equal(job1.safeInput.includes('Draft before tool call'), false)
    assert.equal(job1.safeInput.includes('internal reasoning should never enter capture'), false)

    // Re-running same turn is blocked idempotently by the processed floor
    const dupSkipReasons = []
    const dup = await enqueueTurn({
      session,
      event: turnEnds[0],
      binding: env.binding,
      queueRoot,
      now: 1700000002000,
      onSkip: (reason) => dupSkipReasons.push(reason),
    })
    assert.equal(dup, null)
    assert.deepEqual(dupSkipReasons, ['already-processed'])

    // Turn containing credential triggers credentialSkips without leaking token
    const skippedReasons = []
    const job2 = await enqueueTurn({
      session,
      event: turnEnds[1],
      binding: env.binding,
      queueRoot,
      now: 1700000099000,
      onSkip: (reason) => skippedReasons.push(reason),
    })
    if (job2) {
      assert.equal(job2.safeInput.includes('ghp_1234567890'), false)
      assert.ok(job2.credentialSkips >= 1)
    } else {
      assert.ok(skippedReasons.length > 0)
    }

    const pending = await readPendingJobs(queueRoot)
    assert.ok(pending.jobs.length >= 1)
  } finally {
    await env.cleanup()
  }
})
