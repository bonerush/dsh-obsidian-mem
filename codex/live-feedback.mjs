// @ts-check
import { createHash } from 'node:crypto'
import {
  createEventState,
  eventRecall,
  eventRequest,
  eventScope,
  observeTool,
} from '../lib/event-recall.js'
import { recordEventDelivery, serializeRecallTracker } from '../lib/recall-state.js'
import { readMemoryPolicy } from '../lib/context-policy.js'
import { requestIntent } from '../lib/recall-cues.js'
import { activeTurn, publish, readSeen } from './prompt-state.mjs'
import { eventWitness } from './rollout.mjs'
import { readToolTurn } from './tool-transcript.mjs'

export const fingerprint = (text) => createHash('sha256').update(text).digest('hex')

/** A bounded replay reconstructs the run, even when the host skipped an
 * individual callback. No command, output or changed filename goes to disk. */
export function replay(input, turn, current, through) {
  const { live, witness } = current
  if (
    !eventRequest(turn.user) ||
    witness !== eventWitness(input, live.area, input.turn_id, turn.user)
  )
    return null
  const state = createEventState(live.area)
  Object.assign(state, {
    key: live.seed,
    spent: live.spent,
    delivered: live.delivered,
    attempts: live.attempts.slice(),
  })
  for (const e of turn.events) {
    if (e.seq > through) break
    if (e.barrier) state.run = state.pending = null
    if (e.type !== 'tool') continue
    observeTool(state, { ...e, cwd: input.cwd, paired: true })
  }
  return state.pending?.seq === through ? state : null
}

function latest(input, turn) {
  if (!turn || turn.completed) return null
  const e = turn.events.at(-1)
  if (e?.type !== 'tool' || e.callId !== input.tool_use_id) return null
  const cmd = input.tool_input.command
  if (input.tool_name === 'Bash')
    return e.name === 'exec_command' && !e.success && e.args.cmd === cmd ? e : null
  return e.commandDigest === fingerprint(cmd) && e.success ? e : null
}

/** Reopen and rebind to the scope from the trusted prompt before doing
 * any retrieval. A different directory or policy generation is a new turn. */
export async function turnArea(memory, current, turn) {
  const { cwd, config } = memory
  if (!config.enabled || !config.injectBrief || !config.eventRecall) return null
  const selection = await memory.services.selectionFor(cwd)
  const binding = selection ? null : await memory.bindingFor(cwd)
  const live = async (expected = undefined) => {
    if (current.live.area !== eventScope(cwd, selection, binding)) return false
    const policy = await readMemoryPolicy({
      dataRoot: memory.dataRoot,
      home: memory.home,
      vaultRoot: config.vaultPath,
    })
    return (
      policy.enabled === !!selection &&
      current.live.generation === policy.generation &&
      (await current.valid(expected)) &&
      (await turn.unchanged())
    )
  }
  if (!(await live())) return null
  return {
    cwd,
    selection,
    binding,
    live,
  }
}

/** Issue one claim after retrieval and commit it only if the original
 * event, source, authority and shared prompt budget have survived. */
export async function liveHint(input) {
  const current = await activeTurn(input)
  if (
    !current ||
    current.live.shown ||
    current.live.attempts.length >= 3 ||
    current.live.delivered >= 3
  )
    return null
  const turn = await readToolTurn(input)
  const op = latest(input, turn)
  if (!op) return null
  const state = replay(input, turn, current, op.seq)
  if (!state) return null
  const { live, root, path, stamp } = current
  const { seen, stamp: readStamp } = await readSeen(path, current.scope)
  if (readStamp !== stamp) return null
  const { openMemory } = await import('./runtime.mjs')
  const memory = openMemory({ cwd: input.cwd })
  let closed = false
  try {
    const area = await turnArea(memory, current, turn)
    if (!area) return null
    const { config, home, dataRoot, services } = memory
    const hint = await eventRecall({
      ...area,
      config,
      home,
      dataRoot,
      state,
      seenPaths: seen,
      search: services.search,
    })
    if (state.attempts.length === live.attempts.length) return null
    let receipt
    if (hint?.proof && !requestIntent(turn.user).declinesStorage) {
      const { prepareObservation } = await import('../lib/recall-learning.js')
      const proof = hint.proof
      const ticket = await prepareObservation(
        memory,
        { ...area, generation: proof.generation },
        proof.sources[0],
      )
      if (ticket)
        receipt = {
          ...ticket,
          failure: op.seq,
          prefix: turn.prefix(op.seq),
          marker: fingerprint(hint.text),
          ambiguous: !!proof.promptHits || proof.candidateCount !== 1,
        }
    }
    // Close potentially slow indexes before taking the final lease. Event
    // paths are not activity telemetry: save only the version fingerprint.
    await memory.services.close()
    closed = true
    const published = await publish(path, root, stamp, async (row) => {
      if (!(await area.live()) || (hint && !(await hint.recheck()))) return null
      if (hint) recordEventDelivery(seen, hint.item)
      if (!(await area.live()) || (hint && !hint.valid())) return null
      return {
        ...row,
        recall: serializeRecallTracker(seen),
        live: {
          ...live,
          attempts: state.attempts,
          ...(hint ? { shown: true } : {}),
          ...(receipt ? { receipt } : {}),
        },
      }
    })
    if (!published || !hint) return null
    if (
      !(await area.live(published)) ||
      !(await hint.recheck()) ||
      !(await current.current()) ||
      !(await turn.unchanged()) ||
      !hint.valid()
    )
      return null
    return hint.text
  } finally {
    if (!closed) await memory.services.close().catch(() => {})
  }
}
