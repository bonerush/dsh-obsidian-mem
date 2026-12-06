import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { startPanel } from '../codex/panel.mjs'
import { openMemory, saveSettings } from '../codex/runtime.mjs'
import { callMemoryTool } from '../codex/server.mjs'
import { captureStop } from '../codex/stop.mjs'
import { drainQueue } from '../codex/worker.mjs'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { readPendingJobs } from '../lib/pending.js'
import { registerTreeCleanup } from './platform-capabilities.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-memory-'))
  const cwd = join(root, 'repo')
  mkdirSync(cwd)
  execFileSync('git', ['init', '-q'], { cwd })
  const cleanup = registerTreeCleanup(t, root)
  const env = {
    DSH_HOME: join(root, 'dsh'),
    OBSIDIAN_MEM_VAULT: join(root, 'vault'),
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    cleanup(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const memory = openMemory({ cwd })
  cleanup(() => memory.services.close())
  return { root, cwd, memory, cleanup }
}

test('a cold memory index becomes ready before embedding warm reads candidates', async () => {
  const steps = []
  const recall = createHybridRecall({
    provider: {},
    index: {
      waitReady: async () => {
        steps.push('index ready')
        return { ready: true }
      },
      candidateNotes: async () => {
        steps.push('candidates')
        return []
      },
    },
    store: { sync: async () => steps.push('synced') },
  })
  await recall.warm()
  assert.deepEqual(steps, ['index ready', 'candidates', 'synced'])
})

test('Stop captures one real root turn, then the shared worker makes it searchable', async (t) => {
  const { root, cwd, memory, cleanup } = fixture(t)
  await memory.services.admin({ action: 'bind', mode: 'local' })
  const requests = []
  let answer
  const llm = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, body })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [
            { index: 0, delta: { content: JSON.stringify(answer) }, finish_reason: 'stop' },
          ],
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  llm.listen(0, '127.0.0.1')
  await once(llm, 'listening')
  cleanup(() => new Promise((ok) => llm.close(ok)))
  saveSettings(memory.dataRoot, {
    autoCurate: false,
    captureIdleMs: 1000,
    distill: {
      provider: 'fixture',
      model: 'fixture',
      transport: 'http',
      endpoint: `http://127.0.0.1:${llm.address().port}`,
    },
  })

  const sessionId = 'codex-root'
  const turnId = 'completed-turn'
  const transcript = join(root, 'rollout.jsonl')
  const rows = [
    {
      type: 'session_meta',
      payload: { id: sessionId, cwd, source: 'vscode', thread_source: 'user' },
    },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId, root_turn_id: turnId } },
    { type: 'turn_context', payload: { turn_id: turnId, cwd } },
    {
      type: 'response_item',
      payload: { role: 'developer', content: [{ text: 'injection sentinel' }] },
    },
    {
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: turnId,
        item: {
          type: 'UserMessage',
          content: [{ type: 'text', text: '调度器决定改为可插拔后端。' }],
        },
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', output: 'tool output sentinel' },
    },
  ]
  writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const payload = {
    hook_event_name: 'Stop',
    cwd,
    transcript_path: transcript,
    session_id: sessionId,
    turn_id: turnId,
    last_assistant_message: '已确认使用可插拔后端。',
  }
  const noLaunch = { launch() {} }
  assert.equal(await captureStop({ ...payload, turn_id: 'another-turn' }, noLaunch), null)
  const job = await captureStop(payload, noLaunch)
  assert.ok(job)
  assert.equal(await captureStop(payload, noLaunch), null)
  assert.match(job.safeInput, /调度器决定改为可插拔后端/)
  assert.doesNotMatch(job.safeInput, /sentinel/)
  answer = {
    items: [
      {
        type: 'decision',
        title: '调度器使用可插拔后端',
        body: '调度器统一通过可插拔后端接口注册。',
        tags: [],
        status: 'accepted',
        confidence: 0.96,
        assertion: 'stated',
        supersedesId: null,
        evidenceSeqs: [job.allowedEvents[0].seq],
      },
    ],
  }
  await drainQueue(cwd)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/chat/completions')
  assert.doesNotMatch(requests[0].body, /sentinel/)
  assert.deepEqual((await readPendingJobs(memory.queueRoot)).jobs, [])
  const hits = await callMemoryTool(memory, 'mem_search', { query: answer.items[0].title })
  assert.ok(hits.hits.some((hit) => hit.title === answer.items[0].title))
})

test('the panel uses shared routes and reloads Codex settings across runtimes', async (t) => {
  const { cwd, memory, cleanup } = fixture(t)
  const receipt = await callMemoryTool(memory, 'mem_write', {
    type: 'doc',
    title: 'Release checklist',
    body: 'Verify the service before release.',
  })
  const panel = await startPanel({ cwd })
  cleanup(() => panel.close())
  const origin = new URL(panel.url).origin
  const open = await fetch(panel.url, { redirect: 'manual' })
  assert.equal(open.status, 303)
  const cookie = open.headers.get('set-cookie').split(';')[0]
  assert.equal((await fetch(origin + '/obsidian-mem/settings')).status, 403)
  const request = (url, body) =>
    fetch(origin + url, {
      headers: {
        cookie,
        'content-type': 'application/json',
        'x-obsidian-mem-panel': '1',
      },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    })
  assert.match(await (await request('/')).text(), /Obsidian Memory/)
  const snapshot = await (await request('/obsidian-mem/graph', { sessionId: 'codex-panel' })).json()
  assert.ok(snapshot.value.nodes.some((node) => JSON.stringify(node).includes('Release checklist')))
  const activity = await (
    await request('/obsidian-mem/graph', { sessionId: 'codex-panel', action: 'activity' })
  ).json()
  assert.ok(
    activity.value.events.some((event) => event.path === receipt.path && event.kind === 'write'),
  )

  const settings = (await (await request('/obsidian-mem/settings')).json()).value
  const saved = await request('/obsidian-mem/settings', {
    action: 'save',
    values: { ...settings.values, autoCapture: false, retrievalEngine: 'sparse' },
  })
  assert.equal(saved.status, 200)
  const fresh = openMemory({ cwd })
  cleanup(() => fresh.services.close())
  assert.equal(fresh.config.autoCapture, false)
  assert.equal(fresh.config.retrievalEngine, 'sparse')
  const current = (await (await request('/obsidian-mem/settings')).json()).value
  assert.equal(current.values.autoCapture, false)
})
