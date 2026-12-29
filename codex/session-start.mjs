#!/usr/bin/env node
// @ts-check

import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

import { DEFAULT_MAX_MS, DEFAULT_MAX_NOTES } from '../lib/curation-scan.js'
import { deliveryStateEpoch, reconcileTranscript } from '../lib/delivery-state.js'
import { fitsBriefBudget, planBindHint, readHookStdin } from '../lib/session-planner.js'
import { resolveBinding } from '../lib/vault.js'
import { hookRecall } from '../lib/recall-policy.js'
import { hookEnabled } from './settings.mjs'
import { RECALL_GUIDE, hasProjectGuide, codexHome } from './project-guide.mjs'
import { openMemory } from './runtime.mjs'
import { wakeWorker } from './worker.mjs'

export const INJECT_SOURCES = Object.freeze(['startup', 'clear', 'compact'])
const RESET_SOURCES = new Set(INJECT_SOURCES)
export const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024
const INJECTION_NEEDLES = Object.freeze([
  '"text":"<!-- obsidian-mem:brief mode=',
  '"text": "<!-- obsidian-mem:brief mode=',
])
const COMPACTION_NEEDLES = Object.freeze(['"type":"compacted"', '"type": "compacted"'])
export const CONTINUE = Object.freeze({ continue: true })
const DEBUG = process.env.OBSIDIAN_MEM_HOOK_DEBUG === '1'
const lastIndexOfAny = (t, needles) =>
  needles.reduce((best, n) => Math.max(best, t.lastIndexOf(n)), -1)

/** Read bounded rollout prefix `{ text, truncated }` or `null`. @param {string} path @param {number} maxBytes @returns {Promise<{text: string, truncated: boolean}|null>} */
export async function readRolloutHead(path, maxBytes) {
  let handle
  try {
    handle = await open(path, 'r')
  } catch {
    return null
  }
  try {
    const stats = await handle.stat()
    const buffer = Buffer.alloc(
      Math.min(Number.isSafeInteger(stats.size) ? stats.size : 0, maxBytes),
    )
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return {
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      truncated: stats.size > bytesRead,
    }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

function looksLikeRollout(text) {
  const end = text.indexOf('\n'),
    first = (end === -1 ? text : text.slice(0, end)).trim()
  if (first === '') return false
  try {
    const p = JSON.parse(first)
    return p !== null && typeof p === 'object' && p.type === 'session_meta'
  } catch {
    return false
  }
}

/** Determine whether a resumed conversation retains the brief (`present`, `absent`, or `unknown`). @param {unknown} transcriptPath @param {{read?: Function, maxBytes?: number}} [io] @returns {Promise<'present'|'absent'|'unknown'>} */
export async function resumeVerdict(transcriptPath, io = {}) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return 'unknown'
  const head = await (io.read ?? readRolloutHead)(transcriptPath, io.maxBytes ?? MAX_ROLLOUT_BYTES)
  if (!head || typeof head.text !== 'string' || !looksLikeRollout(head.text)) return 'unknown'
  const markerAt = lastIndexOfAny(head.text, INJECTION_NEEDLES)
  if (markerAt === -1) return head.truncated === true ? 'unknown' : 'absent'
  if (lastIndexOfAny(head.text, COMPACTION_NEEDLES) > markerAt) return 'absent'
  return head.truncated === true ? 'unknown' : 'present'
}

/** Build SessionStart success payload. @param {string} additionalContext @returns {object} */
export const hookOutput = (additionalContext) => ({
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
})

/** Decide whether a SessionStart payload should inject context and why. @param {unknown} payload @param {{read?: Function, maxBytes?: number}} [io] @returns {Promise<{inject: boolean, reason: string}>} */
export async function decide(payload, io = {}) {
  if (!payload || typeof payload !== 'object') return { inject: false, reason: 'no-payload' }
  const ev = /** @type {Record<string, unknown>} */ (payload)
  if (ev.hook_event_name !== 'SessionStart')
    return { inject: false, reason: `event-${String(ev.hook_event_name ?? 'missing')}` }
  if (typeof ev.cwd !== 'string' || ev.cwd.trim() === '')
    return { inject: false, reason: 'cwd-missing' }
  const src = typeof ev.source === 'string' ? ev.source : ''
  if (INJECT_SOURCES.includes(src)) return { inject: true, reason: src }
  if (src === 'resume') {
    const v = await resumeVerdict(ev.transcript_path, io)
    return v === 'absent'
      ? { inject: true, reason: 'resume-without-brief' }
      : { inject: false, reason: `resume-${v}` }
  }
  return { inject: false, reason: `source-${src === '' ? 'missing' : src}` }
}

async function deliveryContextFor(memory, cwd, opts) {
  if (typeof opts.sessionKey !== 'string' || opts.sessionKey.trim() === '') return null
  const binding = await resolveBinding({
    cwd,
    vaultRoot: memory.config.vaultPath,
    mode: 'show',
    home: homedir(),
  })
  if (binding?.kind !== 'bound') return null
  let priorEpoch
  try {
    priorEpoch = await deliveryStateEpoch({
      binding,
      dataRoot: memory.dataRoot,
      sessionKey: opts.sessionKey,
    })
  } catch {
    return null
  }
  const epoch = priorEpoch === 0 ? 1 : priorEpoch
  if (typeof opts.transcript === 'string' && opts.transcript !== '') {
    await reconcileTranscript({
      binding,
      dataRoot: memory.dataRoot,
      sessionKey: opts.sessionKey,
      epoch,
      transcript: opts.transcript,
      truncated: opts.truncated === true,
      proofKind: 'transcript',
      home: homedir(),
    }).catch(() => {})
  }
  const reset = RESET_SOURCES.has(typeof opts.source === 'string' ? opts.source : '')
  return {
    sessionKey: opts.sessionKey,
    epoch: priorEpoch === 0 ? 1 : reset ? priorEpoch + 1 : priorEpoch,
  }
}

/** Compose brief or bind hint for `cwd`, or `null` when quiet. @param {string} cwd @param {Function} openFn @param {Function} [onCurated] @param {object} [options] @returns {Promise<string|null>} */
export async function briefFor(cwd, openFn, onCurated, options = {}) {
  const memory = openFn({ cwd })
  let check
  try {
    if (memory.config?.enabled === false) return null
    if (memory.config?.distill?.transport === 'http') wakeWorker(cwd)
    const guideOnly = options.guideOnly === true
    const selection = await memory.services.selectionFor?.(cwd)
    check = selection?.check
    if (selection) {
      if (
        options.maintenanceOnly ||
        memory.config?.injectBrief === false ||
        selection.context.kind === 'blocked'
      )
        return null
      if (guideOnly) {
        const home = codexHome()
        if (
          !fitsBriefBudget(RECALL_GUIDE, memory.config) ||
          (await hasProjectGuide(home, home)) ||
          (await hasProjectGuide(selection.context.root ?? cwd, cwd))
        )
          return null
        return RECALL_GUIDE
      }
      const value = await memory.services.brief({})
      await selection.check()
      return value.coverage?.shown > 0 && fitsBriefBudget(value.text, memory.config)
        ? value.text
        : null
    }
    const delivery = guideOnly
      ? null
      : await deliveryContextFor(memory, cwd, options).catch(() => null)
    const binding = guideOnly ? await memory.bindingFor(cwd) : null
    const brief = guideOnly
      ? binding?.kind === 'bound'
        ? { status: 'guide' }
        : { ...binding, status: 'unbound' }
      : await memory.services.brief(
          delivery === null
            ? {}
            : { delivery: { sessionKey: delivery.sessionKey, epoch: delivery.epoch } },
        )
    if (!brief || typeof brief !== 'object') return null
    if (brief.status === 'unbound') {
      if (options.maintenanceOnly) return null
      return (
        planBindHint({
          config: memory.config,
          resolution: {
            reason: brief.reason,
            cwd,
            ...(typeof brief.repoRoot === 'string' ? { repoRoot: brief.repoRoot } : {}),
          },
        })?.text ?? null
      )
    }
    if (memory.config?.autoCurate !== false) {
      try {
        onCurated?.(cwd)
        await memory.services.curateCurrentProject({
          dueOnly: true,
          maxNotes: DEFAULT_MAX_NOTES,
          maxMs: DEFAULT_MAX_MS,
        })
      } catch (e) {
        memory.diagnostics?.event?.('curation', {
          outcome: 'failed',
          code: typeof e?.code === 'string' ? e.code : undefined,
        })
      }
    }
    if (guideOnly) {
      if (options.maintenanceOnly) return null
      if (memory.config?.injectBrief === false || !fitsBriefBudget(RECALL_GUIDE, memory.config))
        return null
      const home = codexHome()
      return (await hasProjectGuide(home, home)) || (await hasProjectGuide(binding.repoRoot, cwd))
        ? null
        : RECALL_GUIDE
    }
    const text = typeof brief.text === 'string' ? brief.text.trim() : ''
    return text !== '' &&
      memory.config?.injectBrief !== false &&
      fitsBriefBudget(text, memory.config)
      ? text
      : null
  } finally {
    await memory.services.close?.()
    await check?.()
  }
}

/** Execute Codex `SessionStart` hook, fail-open. @param {string} raw @param {object} [io] @returns {Promise<object>} */
export async function runHook(raw, io = {}) {
  const out = io.out ?? process.stdout,
    err = io.err ?? process.stderr
  if (!(await hookEnabled('sessionStart'))) {
    out.write(JSON.stringify(CONTINUE) + '\n')
    return CONTINUE
  }
  const note = (m) => {
    if (DEBUG) err.write(`obsidian-mem(hook): ${m}\n`)
  }
  let payload = null
  try {
    payload = JSON.parse(raw)
  } catch {
    note('stdin was not JSON; injecting nothing')
  }
  const policy = hookRecall('codex', payload?.model)
  if (DEBUG) note('read mode ' + policy.mode + ' (' + policy.reason + ')')
  // No history is needed for a procedure. A resume must not replay a startup cue.
  if (!policy.brief && payload?.source === 'resume') {
    out.write(JSON.stringify(CONTINUE) + '\n')
    return CONTINUE
  }
  const tPath =
    policy.brief && typeof payload?.transcript_path === 'string' ? payload.transcript_path : null
  const evidence =
    tPath && tPath.trim() !== ''
      ? await (io.read ?? readRolloutHead)(tPath, io.maxBytes ?? MAX_ROLLOUT_BYTES).catch(
          () => null,
        )
      : null
  const { inject, reason } = await decide(payload, {
    read: async () => evidence,
    maxBytes: io.maxBytes,
  })
  let answer = CONTINUE
  try {
    if (inject) {
      const text = await briefFor(payload.cwd, io.open ?? openMemory, undefined, {
        sessionKey: payload.session_id,
        guideOnly: !policy.brief,
        maintenanceOnly: !policy.brief && policy.reason !== 'codex-astra',
        source: payload.source,
        ...(evidence === null ? {} : { transcript: evidence.text, truncated: evidence.truncated }),
      })
      if (text === null) note(`no brief for ${payload.cwd}; injecting nothing`)
      else answer = hookOutput(text)
    } else note(`not injecting (${reason})`)
  } catch (e) {
    err.write(`obsidian-mem(hook): brief failed: ${e?.message ?? e}\n`)
  }
  out.write(`${JSON.stringify(answer)}\n`)
  return answer
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await runHook(await readHookStdin())
  } catch (e) {
    process.stderr.write(`obsidian-mem(hook): fatal: ${e?.stack ?? e}\n`)
    process.stdout.write(`${JSON.stringify(CONTINUE)}\n`)
  }
}
