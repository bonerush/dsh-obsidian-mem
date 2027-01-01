#!/usr/bin/env node
// @ts-check

import { hookEnabled, readSettings } from './settings.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

import {
  acquirePrivateLock,
  readPrivateJson,
  writePrivateJsonAtomic,
} from '../lib/private-state.js'
import { requestIntent } from '../lib/recall-cues.js'
import {
  hydrateRecallTracker,
  serializeRecallTracker,
  recordEventDelivery,
} from '../lib/recall-state.js'
import { containsCredential, looksInjected } from '../lib/user-source.js'
import { eventWitness, readRootTurns } from './rollout.mjs'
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

function recallSettings(root) {
  const { enabled, eventRecall, injectBrief, failureRecall, vaultPath, recallBudgetChars } =
    readSettings(root)
  return JSON.stringify([
    enabled,
    eventRecall,
    injectBrief,
    failureRecall,
    vaultPath,
    recallBudgetChars,
  ])
}

const revision = (row) => JSON.stringify([row?.scope, row?.witness, row?.claim])

// A one-use claim coordinates independent processes. The lock covers only
// the final authority check and private state update. Retrieval runs outside.
async function publish(path, root, expected, update) {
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

async function readSeen(path, scope) {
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
    return { seen, existed: val !== null, witness: val?.witness, claim: val?.claim, stamp }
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
  let deliver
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
      const enabled = memory.config.enabled !== false && memory.config.injectBrief !== false
      const selection = enabled ? await memory.services.selectionFor?.(input.cwd) : null
      check = selection?.check
      const binding = !enabled || selection ? null : await memory.bindingFor(input.cwd)
      if (selection ? selection.context.kind !== 'blocked' : binding?.kind === 'bound') {
        // Keep one active area per session. An A → B → A switch should
        // neither revive an old follow-up nor suppress A's first result.
        const key = selection ? 'context\0' + input.session_id : input.session_id
        const scope = selection ? createHash('sha256').update(selection.key).digest('hex') : null
        const path = statePath(memory.dataRoot, key)
        const { seen, existed, witness, claim, stamp } = await readSeen(path, scope)
        const events =
          memory.config.eventRecall && memory.config.failureRecall && memory.config.injectBrief
            ? await import('../lib/event-recall.js')
            : null
        const area = events?.eventRequest(input.prompt)
          ? events.eventScope(input.cwd, selection, binding)
          : null
        const nextWitness = eventWitness(input, area)
        if (nextWitness && (claim === nextWitness || witness === nextWitness))
          throw new Error('Repeated event turn')
        const continuing =
          /^(?:(?:请)?继续(?:吧|做|处理)?|接着做|(?:please )?(?:continue|go on|resume|keep going))[.!。！]*$/iu.test(
            input.prompt.trim(),
          )
        const watch =
          nextWitness && continuing && witness
            ? {
                scope: area,
                cwd: input.cwd,
                create: events.createEventState,
                observe: events.observeTool,
                witness,
              }
            : null
        const initialSettings = watch ? recallSettings(memory.dataRoot) : null
        const history =
          selection && !existed ? null : await readRootTurns(input, watch).catch(() => null)
        let expected = stamp
        if (history?.previousEvent) {
          expected = await publish(path, memory.dataRoot, stamp, (row) => ({
            ...row,
            claim: nextWitness,
          }))
          if (!expected) throw new Error('Event turn superseded')
        }
        const prev = history?.previousUser
        const context = canRecall(prev) ? [...prev].slice(0, 800).join('') : null
        const { promptRecall } = await import('../lib/prompt-recall.js')
        const map = await promptRecall({
          prompt: input.prompt,
          search: memory.services.search,
          seenPaths: seen,
          maxChars: memory.config.recallBudgetChars,
          context,
        })
        const previous = history?.previousEvent
        let extra = null
        if (previous && events.eventRequest(prev)) {
          events.accountPrompt(previous, map)
          if (map.text) previous.spent++
          extra = await events.eventRecall({
            state: previous,
            dataRoot: memory.dataRoot,
            home: memory.home,
            config: memory.config,
            selection,
            binding,
            cwd: input.cwd,
            search: memory.services.search,
            seenPaths: seen,
          })
        }
        await selection?.check()
        if (map.text !== null) {
          answer = {
            hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: map.text },
          }
          for (const s of map.paths) seen.add(s)
          memory.activity?.record(map.paths, 'recall')
        }
        if (
          nextWitness ||
          map.text !== null ||
          (scope && !existed) ||
          (existed && map.outcome !== 'aborted' && map.outcome !== 'no-query')
        ) {
          deliver = async () => {
            const payload = () => ({
              ...(scope ? { version: 3, scope } : { version: 2 }),
              ...(nextWitness ? { witness: nextWitness } : {}),
              paths: [...seen].slice(-MAX_SEEN),
              recall: serializeRecallTracker(seen),
            })
            if (nextWitness) {
              // A competing writer can outlive our earlier checks. Validate
              // after acquiring the lease, then publish the receipt and
              // return exactly the response accepted by that transaction.
              if (extra) answer = CONTINUE
              const published = await publish(path, memory.dataRoot, expected, async () => {
                if (extra) {
                  if (
                    !(await extra.recheck()) ||
                    !(await hookEnabled('userPromptSubmit')) ||
                    !hookRecall('codex', input.model).search ||
                    initialSettings !== recallSettings(memory.dataRoot) ||
                    !(await history.unchanged()) ||
                    !extra.valid()
                  )
                    return null
                  recordEventDelivery(seen, extra.item)
                }
                return payload()
              })
              if (published && extra)
                answer = {
                  hookSpecificOutput: {
                    hookEventName: 'UserPromptSubmit',
                    additionalContext: [map.text, extra.text].filter(Boolean).join('\n'),
                  },
                }
              return
            }
            await writePrivateJsonAtomic(path, payload(), {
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
    }
  } catch (e) {
    if (DEBUG) err.write(`obsidian-mem(prompt): recall skipped: ${e?.code ?? 'unknown'}\n`)
  } finally {
    await memory?.services?.close?.({ waitForLocalWarm: true }).catch(() => {})
  }
  if (check)
    await check().catch(() => {
      answer = CONTINUE
      deliver = null
    })
  if (deliver) await deliver().catch(() => {})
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
