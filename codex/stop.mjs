import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

import { enqueueTurn } from '../lib/capture.js'
import { withVaultLock } from '../lib/transaction.js'
import { readRootTurns } from './rollout.mjs'
import { openMemory } from './runtime.mjs'
import { wakeWorker } from './worker.mjs'

const text = (value) => [{ type: 'text', text: value }]

async function snapshotOf(input) {
  const turn = (await readRootTurns(input))?.current
  if (turn == null) return null

  // The byte offset is stable even if Codex appends events between duplicate hooks.
  const seq = turn.seq * 4
  const event = { seq: seq + 3, type: 'turn/end', data: { turn: seq, reason: 'completed' } }
  return {
    event,
    events: [
      { seq, type: 'turn/start', data: { turn: seq } },
      {
        seq: seq + 1,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: text(turn.user) },
      },
      {
        seq: seq + 2,
        type: 'assistant/message',
        data: { message: { content: text(input.last_assistant_message) } },
      },
      event,
    ],
  }
}

export async function captureStop(input, { launch = wakeWorker } = {}) {
  if (
    input?.hook_event_name !== 'Stop' ||
    input.stop_hook_active === true ||
    !['cwd', 'session_id', 'turn_id', 'transcript_path', 'last_assistant_message'].every(
      (key) => typeof input[key] === 'string' && input[key].trim() !== '',
    ) ||
    !isAbsolute(input.transcript_path) ||
    !isAbsolute(input.cwd)
  )
    return null
  const memory = openMemory({ cwd: input.cwd })
  try {
    const { config, queueRoot, queueHome, bindingFor } = memory
    if (!config.enabled || !config.autoCapture || config.distill.transport !== 'http') return null
    const snapshot = await snapshotOf(input)
    if (snapshot === null) return null
    const binding = await bindingFor()
    if (binding.kind !== 'bound') return null
    const job = await withVaultLock(
      binding,
      () =>
        enqueueTurn({
          session: {
            header: { id: 'codex:' + input.session_id, cwd: input.cwd },
            events: snapshot.events,
            requestContext: () => ({
              provider: config.distill.provider,
              model: config.distill.model,
            }),
          },
          event: snapshot.event,
          binding,
          queueRoot,
          config,
          coalesce: false,
        }),
      { dataRoot: queueHome, lockTimeoutMs: 2000, home: memory.home },
    )
    launch(input.cwd)
    return job
  } finally {
    await memory.services.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 2 * 1024 * 1024) throw new RangeError('Stop payload too large')
      chunks.push(chunk)
    }
    await captureStop(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch (error) {
    process.stderr.write(
      `obsidian-mem(stop): capture skipped (${error?.code ?? error?.name ?? 'unknown'})\n`,
    )
  }
  process.stdout.write('{}\n')
}
