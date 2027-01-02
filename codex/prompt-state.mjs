// @ts-check
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { captureDirectory, resolveDataRoot } from '../lib/paths.js'
import {
  acquirePrivateLock,
  readPrivateJson,
  writePrivateJsonAtomic,
} from '../lib/private-state.js'
import { hydrateRecallTracker } from '../lib/recall-state.js'
import { readSettings, hookSettings } from './settings.mjs'

export const MAX_SEEN = 64,
  MAX_STATE_BYTES = 32768
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const statePath = (root, id) =>
  join(root, 'prompt-recall', `${createHash('sha256').update(id).digest('hex')}.json`)

export function recallSettings(root) {
  return hash([
    readSettings(root),
    process.env.OBSIDIAN_MEM_VAULT,
    process.env.OBSIDIAN_MEM_RECALL_MODE,
  ])
}

const revision = (row) => JSON.stringify([row?.scope, row?.witness, row?.claim, row?.live])

// A one-use claim coordinates independent processes. The lock covers only
// the final authority check and private state update. Retrieval runs outside.
export async function publish(path, root, expected, update) {
  const release = await acquirePrivateLock({ path, root }, { timeoutMs: 120 })
  try {
    const row = await readPrivateJson(path, { root, maxBytes: MAX_STATE_BYTES })
    if (revision(row) !== expected) return null
    const next = await update(row)
    if (!next) return null
    await writePrivateJsonAtomic(path, next, {
      root,
      pretty: false,
      durable: false,
      chmodDir: true,
      maxBytes: MAX_STATE_BYTES,
    })
    return revision(next)
  } finally {
    await release()
  }
}

export async function readSeen(path, scope) {
  try {
    const val = await readPrivateJson(path, { maxBytes: MAX_STATE_BYTES })
    const stamp = revision(val)
    if (scope && val?.scope !== scope) return { seen: new Set(), existed: false, stamp }
    const paths = Array.isArray(val?.paths)
      ? val.paths
          .filter(
            (p) =>
              typeof p === 'string' &&
              p.length <= 512 &&
              /^(?:Projects|Methods|Library\/Notes)\//u.test(p),
          )
          .slice(-MAX_SEEN)
      : []
    const seen = new Set(paths)
    if (val?.recall) hydrateRecallTracker(seen, val.recall)
    return {
      seen,
      existed: val !== null,
      witness: val?.witness,
      generation: val?.generation,
      claim: val?.claim,
      live: val?.live,
      stamp,
    }
  } catch {
    return { seen: new Set(), existed: false }
  }
}

// The acceptance proof is specific to this user input. An event must not
// revive a previous grant when the vault, physical directory or mode changes.
function ticket(input, root) {
  return hash([
    input.session_id,
    input.turn_id,
    input.transcript_path,
    input.cwd,
    captureDirectory(input.cwd, true),
    input.model ?? null,
    recallSettings(root),
  ])
}

/** A prompt can authorize an additional lookup without authorizing retention. */
export function liveBudget(input, root, area, generation, map) {
  return {
    ticket: ticket(input, root),
    area,
    generation,
    seed: randomUUID(),
    spent: map.chars,
    delivered: map.injected,
    attempts: [],
  }
}

/** Locate only the active area of this session without opening a vault. */
export async function activeTurn(input, settling = false) {
  const root = resolveDataRoot()
  const key = ticket(input, root)
  const current = async () => {
    const f = await hookSettings(root)
    return (
      f.enabled &&
      f.userPromptSubmit &&
      f.postToolUse &&
      (!settling || f.stop) &&
      ticket(input, root) === key
    )
  }
  if (!(await current())) return null
  for (const unified of [false, true]) {
    const path = statePath(root, (unified ? 'context\0' : '') + input.session_id)
    const row = await readPrivateJson(path, { root, maxBytes: MAX_STATE_BYTES })
    if (row?.live?.ticket !== key || !row.witness || !!row.scope !== unified) continue
    const { live } = row
    if (
      !Array.isArray(live.attempts) ||
      live.attempts.length > 3 ||
      !Number.isSafeInteger(live.spent) ||
      live.spent < 0 ||
      !Number.isSafeInteger(live.delivered) ||
      live.delivered < 0 ||
      typeof live.seed !== 'string'
    )
      return null
    const stamp = revision(row)
    const valid = async (expected = stamp) =>
      (await current()) &&
      expected === revision(await readPrivateJson(path, { root, maxBytes: MAX_STATE_BYTES }))
    return { root, path, live, scope: row.scope, witness: row.witness, stamp, current, valid }
  }
  return null
}
