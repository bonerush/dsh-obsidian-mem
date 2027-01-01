// @ts-check
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'

import { captureDirectory, resolveDataRoot } from '../lib/paths.js'
import { readRootTurns } from './rollout.mjs'
import { hookEnabled, readSettings } from './settings.mjs'

const text = (value) => [{ type: 'text', text: value }]
const REQUIRED_STOP_KEYS = [
  'cwd',
  'session_id',
  'turn_id',
  'transcript_path',
  'last_assistant_message',
]

async function snapshotOf(input) {
  const turn = (await readRootTurns(input))?.current
  if (turn == null) return null
  // Avoid creating a capture binding or waking unrelated pending work.
  const { requestIntent } = await import('../lib/recall-cues.js')
  if (requestIntent(turn.user).declinesStorage) return null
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

/**
 * Keep capture independent of recall. Load the heavy service only for a configured
 * transport. The normal validator still checks the exact same settings snapshot.
 * @param {any} input @param {{launch?:Function}} [options]
 */
export async function captureStop(input, { launch } = {}) {
  if (
    input?.hook_event_name !== 'Stop' ||
    input.stop_hook_active === true ||
    !REQUIRED_STOP_KEYS.every((k) => typeof input[k] === 'string' && input[k].trim() !== '') ||
    !isAbsolute(input.transcript_path) ||
    !isAbsolute(input.cwd)
  ) {
    return null
  }
  const observedDirectory = captureDirectory(input.cwd)
  if (!(await hookEnabled('stop'))) return null
  const raw = readSettings(resolveDataRoot())
  if (raw.enabled === false || raw.autoCapture === false || raw.distill?.transport !== 'http')
    return null
  const { openMemory } = await import('./runtime.mjs')
  const memory = openMemory({ cwd: input.cwd, raw })
  try {
    const { config, queueRoot, queueHome, bindingFor } = memory
    if (!config.enabled || !config.autoCapture || config.distill.transport !== 'http') return null
    const snapshot = await snapshotOf(input)
    if (snapshot === null) return null
    const { resolveCaptureBinding } = await import('../lib/context-capture.js')
    const binding = await resolveCaptureBinding({
      observedDirectory,
      cwd: input.cwd,
      vaultRoot: config.vaultPath,
      dataRoot: memory.dataRoot,
      home: memory.home,
      resolveBinding: bindingFor,
    })
    if (!binding) return null
    const { enqueueTurn } = await import('../lib/capture.js')
    const { withVaultLock } = await import('../lib/transaction.js')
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
    const wake = launch ?? (await import('./worker.mjs')).wakeWorker
    wake()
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
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    // Feedback never requires a distillation endpoint or a second model.
    if (input?.hook_event_name === 'Stop' && (await hookEnabled('stop'))) {
      const { activeTurn } = await import('./prompt-state.mjs')
      if ((await activeTurn(input, true).catch(() => null))?.live.receipt)
        await import('./turn-feedback.mjs').then((m) => m.scheduleFeedback(input)).catch(() => {})
    }
    await captureStop(input)
  } catch (error) {
    process.stderr.write(
      `obsidian-mem(stop): capture skipped (${error?.code ?? error?.name ?? 'unknown'})\n`,
    )
  }
  process.stdout.write('{}\n')
}
