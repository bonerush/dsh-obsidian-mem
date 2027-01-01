#!/usr/bin/env node
// @ts-check

import { hookEnabled } from './settings.mjs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

import { writePrivateJsonAtomic } from '../lib/private-state.js'
import { requestIntent } from '../lib/recall-cues.js'
import {
  beginRecallTurn,
  serializeRecallTracker,
  recordEventDelivery,
} from '../lib/recall-state.js'
import { containsCredential, looksInjected } from '../lib/user-source.js'
import { eventWitness, readRootTurns } from './rollout.mjs'
import { hookRecall } from '../lib/recall-policy.js'

import {
  MAX_SEEN,
  statePath,
  readSeen,
  publish,
  recallSettings,
  liveBudget,
} from './prompt-state.mjs'

const CONTINUE = Object.freeze({ continue: true })
const DEBUG = process.env.OBSIDIAN_MEM_HOOK_DEBUG === '1'
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== ''
const canRecall = (text) =>
  typeof text === 'string' &&
  !containsCredential(text) &&
  !looksInjected(text) &&
  !requestIntent(text).refused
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
    const eligible =
      input?.hook_event_name === 'UserPromptSubmit' &&
      nonEmpty(input.cwd) &&
      nonEmpty(input.session_id) &&
      (await hookEnabled('userPromptSubmit'))
    const enabledTurn = eligible && canRecall(input.prompt)
    if (eligible && io.onTurn && !enabledTurn)
      await (await import('./turn-workspace.mjs')).revokeUsage(input).catch(() => {})
    if (enabledTurn && io.onTurn) await io.onTurn(input).catch(() => {})
    const route = enabledTurn && hookRecall('codex', input.model)
    // Automatic agent-led lookup skips the prompt search. A trusted tool
    // hook can still assist after a verified incident. A forced opt-out wins.
    const realtime = !!(
      route &&
      input.turn_id &&
      input.transcript_path &&
      (route.search || route.reason === 'codex-astra') &&
      (await hookEnabled('postToolUse'))
    )
    if (route && (route.search || realtime)) {
      const open = route.search
        ? (io.open ?? (await import('./runtime.mjs')).openMemory)
        : (await import('./runtime-settings.mjs')).eventContext
      memory = await open({ cwd: input.cwd })
      const initialSettings = memory.dataRoot ? recallSettings(memory.dataRoot) : null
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
        const {
          seen,
          existed,
          witness,
          claim,
          stamp,
          generation: priorGeneration,
        } = await readSeen(path, scope)
        const events =
          memory.config.eventRecall &&
          (realtime || memory.config.failureRecall) &&
          memory.config.injectBrief
            ? await import('../lib/event-recall.js')
            : null
        const area = events?.eventRequest(input.prompt)
          ? events.eventScope(input.cwd, selection, binding)
          : null
        const nextWitness = eventWitness(input, area)
        const location = {
          home: memory.home,
          dataRoot: memory.dataRoot,
          vaultRoot: memory.config.vaultPath,
        }
        const readPolicy = async () =>
          (await import('../lib/context-policy.js')).readMemoryPolicy(location)
        const generation = nextWitness
          ? (selection?.policy.generation ?? (await readPolicy()).generation)
          : null
        const permitted = async () => {
          if (!(await hookEnabled('userPromptSubmit')) || !active()) return false
          if (selection) await selection.check()
          else if (nextWitness) {
            const policy = await readPolicy()
            if (policy.enabled || policy.generation !== generation) return false
          }
          return true
        }
        if (nextWitness && (claim === nextWitness || witness === nextWitness))
          throw new Error('Repeated event turn')
        const continuing =
          /^(?:(?:请)?继续(?:吧|做|处理)?|接着做|(?:please )?(?:continue|go on|resume|keep going))[.!。！]*$/iu.test(
            input.prompt.trim(),
          )
        const watch =
          route.search &&
          memory.config.failureRecall &&
          nextWitness &&
          continuing &&
          witness &&
          priorGeneration === generation
            ? {
                scope: area,
                cwd: input.cwd,
                create: events.createEventState,
                observe: events.observeTool,
                witness,
              }
            : null
        const history =
          !route.search || (selection && !existed)
            ? null
            : await readRootTurns(input, watch).catch(() => null)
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

        const active = () =>
          memory.config.enabled !== false &&
          memory.config.injectBrief !== false &&
          initialSettings === recallSettings(memory.dataRoot)
        const learning =
          route.search && memory.config.recallLearning && memory.config.autoCapture
            ? (await import('../lib/recall-learning.js')).learningHooks(memory)
            : null
        const map = route.search
          ? await (
              await import('../lib/prompt-recall.js')
            ).promptRecall({
              rankPrompt: learning?.rankPrompt?.({
                cwd: input.cwd,
                binding,
                selection,
                live: active,
              }),
              prompt: input.prompt,
              search: memory.services.search,
              seenPaths: seen,
              maxChars: memory.config.recallBudgetChars,
              context,
            })
          : {
              text: null,
              chars: 0,
              injected: 0,
              paths: [],
              outcome: 'no-query',
              commit: undefined,
              recheck: undefined,
            }
        if (!route.search && nextWitness) beginRecallTurn(seen, [])
        const live =
          realtime && nextWitness ? liveBudget(input, memory.dataRoot, area, generation, map) : null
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
          if (!nextWitness && !map.recheck)
            answer = {
              hookSpecificOutput: {
                hookEventName: 'UserPromptSubmit',
                additionalContext: map.text,
              },
            }
          for (const s of map.paths) seen.add(s)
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
              ...(nextWitness ? { witness: nextWitness, generation } : {}),
              ...(live && !extra ? { live } : {}),
              paths: [...seen].slice(-MAX_SEEN),
              recall: serializeRecallTracker(seen),
            })
            if (nextWitness || map.recheck) {
              // A competing writer can outlive our earlier checks. Validate
              // after acquiring the lease, then publish the receipt and
              // return exactly the response accepted by that transaction.
              const published = await publish(path, memory.dataRoot, expected, async () => {
                if (!(await permitted())) return null
                if (map.recheck) {
                  if (!(await map.recheck())) return null
                  map.commit()
                }
                if (extra) {
                  if (!(await extra.recheck()) || !(await history.unchanged()) || !extra.valid())
                    return null
                  recordEventDelivery(seen, extra.item)
                }
                return active() ? payload() : null
              })
              if (!published || !(map.text || extra)) return
              if (map.text && !requestIntent(input.prompt).declinesStorage)
                memory.activity?.record(map.paths, 'recall')
              if (
                !(await permitted()) ||
                (map.recheck && !(await map.recheck())) ||
                (extra && (!(await history.unchanged()) || !(await extra.recheck()))) ||
                !active()
              )
                return
              answer = {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: [map.text, extra?.text].filter(Boolean).join('\n'),
                },
              }
              return
            }
            if (map.text && !requestIntent(input.prompt).declinesStorage)
              memory.activity?.record(map.paths, 'recall')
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
