// @ts-check
import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { observeTool } from '../lib/event-recall.js'
import { HARD_STREAK_THRESHOLD } from '../lib/failure-streak.js'
import { recordObservation } from '../lib/recall-learning.js'
import { fingerprint, replay, turnArea } from './live-feedback.mjs'
import { activeTurn } from './prompt-state.mjs'
import { readToolTurn } from './tool-transcript.mjs'

// Never mine assistant text for exit codes or treat a copied passage as
// delivery. The supplied reminder must have entered as real hook context.
function evidence(input, turn, current) {
  const { receipt } = current.live
  const state = replay(input, turn, current, receipt.failure)
  const cue = state?.pending
  if (
    !cue?.kind ||
    !state.run?.identity ||
    !(state.run.same >= HARD_STREAK_THRESHOLD) ||
    !receipt.prefix ||
    receipt.prefix !== turn.prefix(receipt.failure)
  )
    return null
  const committed = turn.events.filter(
    (e) =>
      e.type === 'developer' &&
      e.hook &&
      e.seq > receipt.failure &&
      fingerprint(e.text) === receipt.marker,
  )
  if (committed.length !== 1) return null
  const delivery = committed[0]
  const label = delivery.text.split('\n')[1]
  const start = label?.indexOf('"')
  if (!label?.startsWith('- ') || start < 2) return null
  const path = JSON.parse(label.slice(start))
  if (typeof path !== 'string' || !path.endsWith('.md')) return null
  const { target, name, kind } = cue
  let recovered = false
  let ambiguous = receipt.ambiguous || !delivery.ordered
  const sessionId = 'codex:' + input.session_id
  const observation = fingerprint(
    JSON.stringify([sessionId, input.turn_id, current.witness, delivery.seq, receipt.marker]),
  )
  for (const event of turn.events) {
    // The next cell must be sampled after the hook and every nested call
    // must account for its entire parent invocation. Dynamic cells cannot.
    if ((event.nested && !event.literal) || event.type === 'other') ambiguous = true
    if (event.seq <= receipt.failure || event.type !== 'tool' || event.name !== name) continue
    if (event.callSeq <= delivery.seq) return null
    const result = observeTool(state, { ...event, cwd: input.cwd, paired: true })
    if (!result || result.target !== target) {
      // An unmatched success may just be another command. It cannot count
      // as recovery. A later same-target failure still revokes a prior win.
      if (!event.success) recovered = false
      continue
    }
    if (result.failed && result.kind !== kind) return null
    recovered = !result.failed
  }
  return { path, observation, sessionId, recovered, ambiguous }
}

/** Confirm only an already completed root. Missing or stale data is neutral. */
export async function settleTurn(input) {
  if (input?.hook_event_name !== 'Stop' || input.stop_hook_active === true) return false
  try {
    const current = await activeTurn(input, true)
    if (!current?.live.receipt) return false
    const turn = await readToolTurn(input)
    if (!turn?.completed) return false
    const result = evidence(input, turn, current)
    if (!result) return false
    const { openMemory } = await import('./runtime.mjs')
    const memory = openMemory({ cwd: input.cwd })
    try {
      const area = await turnArea(memory, current, turn)
      return area ? await recordObservation(memory, area, current.live.receipt, result) : false
    } finally {
      await memory.services.close()
    }
  } catch {
    return false
  }
}

// Stop is a pre-completion hook. Wait outside its lifetime, and only for a
// turn with an eligible receipt. A local pipe avoids putting paths or thread
// ids on the command line. No poller remains after the bounded window.
export async function scheduleFeedback(input) {
  if (
    input?.hook_event_name !== 'Stop' ||
    input.stop_hook_active === true ||
    !input.session_id ||
    !input.turn_id ||
    !input.transcript_path ||
    !input.cwd
  )
    return false
  const current = await activeTurn(input, true)
  if (!current?.live.receipt) return false
  const { cwd, session_id, turn_id, transcript_path, model } = input
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
  })
  child.on('error', () => {})
  child.stdin.on('error', () => {})
  child.stdin.end(
    JSON.stringify({ cwd, session_id, turn_id, transcript_path, model, hook_event_name: 'Stop' }),
  )
  child.unref()
  return true
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    let line = ''
    for await (const part of process.stdin.setEncoding('utf8')) {
      line += part
      if (line.length > 32768) throw new RangeError('Oversize turn identity')
    }
    const input = JSON.parse(line)
    let stamp
    for (const ms of [0, 35, 80, 160, 320, 640, 960]) {
      if (ms) await delay(ms)
      const stat = await lstat(input.transcript_path)
      if (stamp === stat.size) continue
      stamp = stat.size
      if (await settleTurn(input)) break
    }
  } catch {
    /* Best effort. No output or retries on invalid identity. */
  }
}
