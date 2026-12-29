#!/usr/bin/env node
// @ts-check

import { hookEnabled } from './settings.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

import { readPrivateJson, writePrivateJsonAtomic } from '../lib/private-state.js'
import { requestIntent } from '../lib/recall-cues.js'
import { hydrateRecallTracker, serializeRecallTracker } from '../lib/recall-state.js'
import { containsCredential, looksInjected } from '../lib/user-source.js'
import { readRootTurns } from './rollout.mjs'
import { hookRecall } from '../lib/recall-policy.js'

const CONTINUE = Object.freeze({ continue: true }),
  MAX_SEEN = 64,
  MAX_STATE_BYTES = 32768
const DEBUG = process.env.OBSIDIAN_MEM_HOOK_DEBUG === '1'
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
const canRecall = (text) =>
  typeof text === 'string' &&
  !containsCredential(text) &&
  !looksInjected(text) &&
  !requestIntent(text).refused
const statePath = (root, id) =>
  join(root, 'prompt-recall', `${createHash('sha256').update(id).digest('hex')}.json`)

async function readSeen(path, scope) {
  try {
    const val = await readPrivateJson(path, { maxBytes: MAX_STATE_BYTES })
    if (scope && val?.scope !== scope) return { seen: new Set(), existed: false }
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
    return { seen, existed: val !== null }
  } catch {
    return { seen: new Set(), existed: false }
  }
}

/**
 * @param {string} raw
 * @param {{out?: {write: Function}, err?: {write: Function}, open?: Function, onTurn?: Function}} [io]
 * @returns {Promise<object>}
 */
export async function runHook(raw, io = {}) {
  const out = io.out ?? process.stdout,
    err = io.err ?? process.stderr
  /** @type {object} */
  let answer = CONTINUE
  let memory
  let check
  try {
    const input = JSON.parse(raw)
    const enabledTurn =
      input?.hook_event_name === 'UserPromptSubmit' &&
      nonEmpty(input.cwd) &&
      nonEmpty(input.session_id) &&
      canRecall(input.prompt) &&
      (await hookEnabled('userPromptSubmit'))
    if (enabledTurn && io.onTurn) await io.onTurn(input).catch(() => {})
    if (enabledTurn && hookRecall('codex', input.model).search) {
      const open = io.open ?? (await import('./runtime.mjs')).openMemory
      memory = open({ cwd: input.cwd })
      const enabled = memory.config.enabled !== false
      const selection = enabled ? await memory.services.selectionFor?.(input.cwd) : null
      check = selection?.check
      const binding = !enabled || selection ? null : await memory.bindingFor(input.cwd)
      if (selection ? selection.context.kind !== 'blocked' : binding?.kind === 'bound') {
        // Keep one active area per session. An A → B → A switch should
        // neither revive an old follow-up nor suppress A's first result.
        const key = selection ? 'context\0' + input.session_id : input.session_id
        const scope = selection ? createHash('sha256').update(selection.key).digest('hex') : null
        const path = statePath(memory.dataRoot, key)
        const { seen, existed } = await readSeen(path, scope)
        const prev =
          selection && !existed
            ? null
            : (await readRootTurns(input).catch(() => null))?.previousUser
        const context = canRecall(prev) ? [...prev].slice(0, 800).join('') : null
        const { promptRecall } = await import('../lib/prompt-recall.js')
        const map = await promptRecall({
          prompt: input.prompt,
          search: memory.services.search,
          seenPaths: seen,
          maxChars: memory.config.recallBudgetChars,
          context,
        })
        await selection?.check()
        if (map.text !== null) {
          answer = {
            hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: map.text },
          }
          for (const s of map.paths) seen.add(s)
          memory.activity?.record(map.paths, 'recall')
        }
        if (
          map.text !== null ||
          (scope && !existed) ||
          (existed && map.outcome !== 'aborted' && map.outcome !== 'no-query')
        ) {
          const payload = {
            ...(scope ? { version: 3, scope } : { version: 2 }),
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
  if (check)
    await check().catch(() => {
      answer = CONTINUE
    })
  out.write(`${JSON.stringify(answer)}\n`)
  return answer
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runHook(process.stdin.isTTY ? '' : await text(process.stdin), {
      onTurn: async (input) => (await import('./turn-workspace.mjs')).rememberTurn(input),
    })
  } catch {
    process.stdout.write(`${JSON.stringify(CONTINUE)}\n`)
  }
}
