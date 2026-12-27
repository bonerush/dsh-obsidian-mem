#!/usr/bin/env node
// @ts-check

import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readPrivateJson, writePrivateJsonAtomic } from '../lib/private-state.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { hydrateRecallTracker, serializeRecallTracker } from '../lib/recall-state.js'
import { readHookStdin } from '../lib/session-planner.js'
import { containsCredential, looksInjected } from '../lib/user-source.js'
import { resolveBinding } from '../lib/vault.js'
import { readRootTurns } from './rollout.mjs'
import { openMemory } from './runtime.mjs'

const CONTINUE = Object.freeze({ continue: true }),
  MAX_SEEN = 64,
  MAX_STATE_BYTES = 32768
const DEBUG = process.env.OBSIDIAN_MEM_HOOK_DEBUG === '1'
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
const statePath = (root, id) =>
  join(root, 'prompt-recall', `${createHash('sha256').update(id).digest('hex')}.json`)

async function readSeen(path) {
  try {
    const val = await readPrivateJson(path, { maxBytes: MAX_STATE_BYTES })
    const paths = Array.isArray(val?.paths)
      ? val.paths
          .filter((p) => typeof p === 'string' && p.length <= 512 && p.startsWith('Projects/'))
          .slice(-MAX_SEEN)
      : []
    const seen = new Set(paths)
    if (val?.recall) hydrateRecallTracker(seen, val.recall)
    return { seen, existed: val !== null }
  } catch {
    return { seen: new Set(), existed: false }
  }
}

/**
 * @param {string} raw
 * @param {{out?: {write: Function}, err?: {write: Function}, open?: Function}} [io]
 * @returns {Promise<object>}
 */
export async function runHook(raw, io = {}) {
  const out = io.out ?? process.stdout,
    err = io.err ?? process.stderr
  /** @type {object} */
  let answer = CONTINUE
  let memory
  try {
    const input = JSON.parse(raw)
    if (
      input?.hook_event_name === 'UserPromptSubmit' &&
      nonEmpty(input.cwd) &&
      nonEmpty(input.session_id) &&
      typeof input.prompt === 'string' &&
      !containsCredential(input.prompt) &&
      !looksInjected(input.prompt)
    ) {
      memory = (io.open ?? openMemory)({ cwd: input.cwd })
      const binding =
        memory.config.enabled === false
          ? null
          : await resolveBinding({
              cwd: input.cwd,
              vaultRoot: memory.config.vaultPath,
              mode: 'show',
              home: homedir(),
            })
      if (binding?.kind === 'bound') {
        const path = statePath(memory.dataRoot, input.session_id)
        const { seen, existed } = await readSeen(path)
        const prev = (await readRootTurns(input).catch(() => null))?.previousUser
        const context =
          typeof prev === 'string' && !containsCredential(prev) && !looksInjected(prev)
            ? [...prev].slice(0, 800).join('')
            : null
        const map = await promptRecall({
          prompt: input.prompt,
          search: memory.services.search,
          seenPaths: seen,
          maxChars: memory.config.recallBudgetChars,
          context,
        })
        if (map.text !== null) {
          answer = {
            hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: map.text },
          }
          for (const s of map.paths) seen.add(s)
          memory.activity?.record(map.paths, 'recall')
        }
        if (
          map.text !== null ||
          (existed && map.outcome !== 'aborted' && map.outcome !== 'no-query')
        ) {
          const payload = {
            version: 2,
            paths: [...seen].slice(-MAX_SEEN),
            recall: serializeRecallTracker(seen),
          }
          await writePrivateJsonAtomic(path, payload, {
            root: join(memory.dataRoot, 'prompt-recall'),
            pretty: false,
            durable: false,
            chmodDir: true,
          }).catch((e) => {
            if (DEBUG)
              err.write(`obsidian-mem(prompt): state write failed: ${e?.code ?? 'unknown'}\n`)
          })
        }
      }
    }
  } catch (e) {
    if (DEBUG) err.write(`obsidian-mem(prompt): recall skipped: ${e?.code ?? 'unknown'}\n`)
  } finally {
    await memory?.services?.close?.({ waitForLocalWarm: true }).catch(() => {})
  }
  out.write(`${JSON.stringify(answer)}\n`)
  return answer
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runHook(await readHookStdin())
  } catch {
    process.stdout.write(`${JSON.stringify(CONTINUE)}\n`)
  }
}
