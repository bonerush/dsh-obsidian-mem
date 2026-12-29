#!/usr/bin/env node
// @ts-check
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { isMainEntry } from '../adapters/panel-shell.mjs'
import { buildBrief } from '../lib/brief.js'
import { enqueueTurn } from '../lib/capture.js'
import { resolveCaptureBinding } from '../lib/context-capture.js'
import { readMemoryPolicy } from '../lib/context-policy.js'
import { memorySelection } from '../lib/context-runtime.js'
import { captureDirectory, isInside } from '../lib/paths.js'
import { readCurationView } from '../lib/curation-view.js'
import { requestIntent } from '../lib/recall-cues.js'
import { hookRecall } from '../lib/recall-policy.js'
import { looksInjected } from '../lib/user-source.js'
import { readDeliveryState } from '../lib/delivery-state.js'
import { noteTouchFromToolCall } from '../lib/graph-activity.js'
import { weeklyLintHint } from '../lib/lint.js'
import { queueRootFor } from '../lib/pending.js'
import { hydrateRecallTracker, serializeRecallTracker } from '../lib/recall-state.js'
import { sha256Hex } from '../lib/routing.js'
import {
  executePromptRecall,
  finalizeBriefDelivery,
  missNoticeFor,
  normalizeBriefSnapshot,
  planSessionBrief,
  readHookStdin,
  runFailureRecall,
} from '../lib/session-planner.js'
import { readSessionState } from '../lib/session-state.js'
import { resolveBinding } from '../lib/vault.js'
import { loadAntigravityConfig } from './config-store.mjs'
import { applyRetrievalCredentialEnv } from './credentials.mjs'
import { openMemory } from './server.mjs'
import {
  appendGraphActivity,
  emptyConversationState,
  findSessionCwd,
  hydrateFailureStreak,
  readConversationState,
  serializeFailureStreak,
  updateConversationState,
} from './session-store.mjs'
import {
  extractUserRequest,
  latestUserTurnKey,
  readAntigravityTranscript,
  toDshSession,
  transcriptBriefStatus,
} from './transcript-bridge.mjs'
import { wakeQueueWorker } from './worker.mjs'

const DEBUG = process.env.OBSIDIAN_MEM_HOOK_DEBUG === '1'
const composeBrief =
  /** @type {(binding: object, options: Record<string, any>) => Promise<any>} */ (buildBrief)
const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
const strOpt = (v) => (typeof v === 'string' ? v : undefined)
const recallMax = (cfg) =>
  Number.isSafeInteger(cfg.recallBudgetChars) ? cfg.recallBudgetChars : 900
const execCtx = (id, cwd) => ({ agent: { session: { header: { id: id ?? 'ag', cwd } } } })
const injectPayload = (msgs) =>
  !Array.isArray(msgs) || msgs.length === 0
    ? {}
    : { injectSteps: msgs.map((systemMessage) => ({ systemMessage: { systemMessage } })) }

/** @type {Record<string, [string, string, string[]]>} */
const HOST_TOOL_MAP = {
  view_file: ['read', 'file_path', ['AbsolutePath', 'absolute_path', 'path']],
  write_to_file: ['write', 'file_path', ['TargetFile', 'target_file', 'file_path']],
  replace_file_content: ['edit', 'file_path', ['TargetFile', 'target_file', 'file_path']],
  multi_replace_file_content: ['edit', 'file_path', ['TargetFile', 'target_file', 'file_path']],
  grep_search: ['grep', 'path', ['SearchPath', 'search_path', 'path']],
  list_dir: ['ls', 'path', ['DirectoryPath', 'directory_path', 'path']],
  find_by_name: ['glob', 'path', ['SearchDirectory', 'search_directory', 'path']],
}

function resolveMaybeSymlink(targetPath) {
  if (!nonEmpty(targetPath) || !isAbsolute(targetPath)) return targetPath
  const nativeReal = realpathSync.native ?? realpathSync,
    absent = []
  for (let cur = resolve(targetPath); ;) {
    try {
      const base = nativeReal(cur)
      return absent.length === 0 ? base : join(base, ...absent)
    } catch {
      const p = dirname(cur)
      if (p === cur) return targetPath
      absent.unshift(basename(cur))
      cur = p
    }
  }
}

function mapHostToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || !nonEmpty(toolCall.name)) return null
  const spec =
    toolCall.args && typeof toolCall.args === 'object' ? HOST_TOOL_MAP[toolCall.name] : null
  if (!spec) return { name: toolCall.name, args: toolCall.args }
  return {
    name: spec[0],
    args: {
      [spec[1]]: resolveMaybeSymlink(
        spec[2].map((k) => toolCall.args[k]).find((v) => v !== undefined),
      ),
    },
  }
}

async function resolveTargetCwd(input, dataRoot) {
  const direct = nonEmpty(input?.cwd) ?? nonEmpty(input?.workspacePaths?.[0])
  if (direct) return direct
  const cid = nonEmpty(input?.conversationId)
  return (cid ? await findSessionCwd(dataRoot, cid) : null) ?? process.cwd()
}

const patchState = async ({ dataRoot, conversationId, state }, patch) => {
  if (conversationId && Object.keys(patch).length > 0)
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (cur) => (cur.recallScope === state.recallScope ? { ...cur, ...patch } : null),
    })
}

async function recordGraphSearch(dataRoot, conversationId, paths, seenBase, patch) {
  patch.seenPaths = [...new Set([...seenBase, ...paths])]
  if (conversationId)
    await appendGraphActivity({ dataRoot, conversationId, paths, kind: 'search' }).catch(() => {})
}

async function maybePlanSessionBrief(memory, ctx, state, turn, messages) {
  const { bindingResolution, conversationId, home } = ctx,
    { config, dataRoot, diagnostics, services } = memory
  /** @type {Record<string, any>} */
  const changed = {}
  if (ctx.selection) {
    if (ctx.policy.brief && config.injectBrief !== false && !state.briefInjected) {
      const brief = await services.brief({}, undefined, execCtx(conversationId, ctx.cwd))
      if (brief.coverage?.shown > 0) {
        messages.push(brief.text)
        changed.briefInjected = true
      }
    }
    return { changed, attachedBrief: !!changed.briefInjected }
  }
  if (!bindingResolution) return { changed, attachedBrief: false }
  if (bindingResolution.kind === 'bound') {
    if (!state.curationRan && config.autoCurate !== false) {
      changed.curationRan = true
      await services.curateForBinding(bindingResolution, { dueOnly: true }).catch(() => {})
    }
    if (config.injectBrief === false) return { changed, attachedBrief: false }
  }
  if (!ctx.policy.brief) return { changed, attachedBrief: false }
  const epoch =
    Number.isSafeInteger(state.briefEpoch) && state.briefEpoch >= 1 ? state.briefEpoch : 1
  let snapshot = normalizeBriefSnapshot(null)
  const planned = await planSessionBrief({
    resolution: bindingResolution,
    config,
    hasSessionCwd: true,
    bindHintSent: state.bindHintShown,
    onHydrate: async (binding) => {
      snapshot = normalizeBriefSnapshot(
        (
          await readSessionState({ dataRoot, sessionKey: conversationId, binding, home }).catch(
            () => null,
          )
        )?.state?.brief,
      )
    },
    getSnapshot: () => ({ ...snapshot, sentFull: Boolean(state.briefInjected) }),
    resolveHandle: async (binding) => ({
      index: await services.indexForBinding(binding),
      curationView: !state.briefInjected
        ? await readCurationView({ dataRoot, projectId: binding.projectId }).catch(() => null)
        : undefined,
    }),
    composeBrief,
    getContinuationPlan: async (binding) =>
      (
        await readDeliveryState({
          binding,
          dataRoot,
          sessionKey: conversationId,
          epoch: state.briefEpoch,
          home,
        }).catch(() => null)
      )?.state?.continuation ?? null,
    dataRoot,
    sessionKey: conversationId,
    epoch,
    turn,
    home,
    diagnostics,
  })
  const done = await finalizeBriefDelivery({
    planned,
    binding: bindingResolution,
    config,
    dataRoot,
    sessionKey: conversationId,
    epoch: state.briefEpoch,
    home,
    diagnostics,
    snapshot,
    checkLint:
      !state.lintHintSent && (planned === null ? !state.briefInjected : planned.kind === 'full'),
    lintHintSent: state.lintHintSent,
    lintHint: () => weeklyLintHint({ vaultPath: config.vaultPath, home }),
  })
  messages.push(...done.messages)
  return { changed: { ...changed, ...done.patch }, attachedBrief: done.attached }
}

// A transcript position alone can be stale after a workspace switch. A
// prompt alone can repeat verbatim. Keep the pair without storing new prose.
function capturePosition(ctx, steps, path) {
  const last = steps.findLast((s) => s?.type === 'USER_INPUT' && s.source !== 'SYSTEM')
  const prompt = extractUserRequest(last?.content)
  if (!prompt || !nonEmpty(path)) return null
  const seen = sha256Hex(
    JSON.stringify([resolveMaybeSymlink(path), latestUserTurnKey(steps), prompt]),
  )
  const physical = captureDirectory(ctx.cwd)
  if (!physical) return null
  return {
    seen,
    prompt,
    witness: sha256Hex(JSON.stringify([seen, physical, ctx.state.recallScope])),
  }
}

async function witnessTurn(ctx, steps, path, request) {
  const position = capturePosition(ctx, steps, path)
  const { dataRoot, conversationId, state } = ctx
  await updateConversationState({
    dataRoot,
    conversationId,
    update: (cur) => {
      if (cur.recallScope !== state.recallScope) return null
      const match =
        position &&
        request === position.prompt &&
        (position.seen !== cur.captureSeen || position.witness === cur.captureWitness)
      return {
        ...cur,
        captureSeen: position?.seen ?? cur.captureSeen,
        captureWitness: match ? position.witness : null,
      }
    },
  })
}

async function handlePreInvocation(ctx) {
  const { input, bindingResolution, state, conversationId, cwd, policy } = ctx
  const rawPrompt = typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
    cleanPrompt = extractUserRequest(rawPrompt) || rawPrompt.trim()
  const intent = requestIntent(cleanPrompt)
  // Tool continuations have no fresh user request and must preserve an opt-out.
  if (
    intent.refused ||
    (state.recallOptOut && (!intent.hasRequest || looksInjected(cleanPrompt)))
  ) {
    if (!state.recallOptOut || state.captureWitness)
      await patchState(ctx, {
        recallOptOut: true,
        captureWitness: null,
        lastUserPrompt: null,
        pendingFailureHint: null,
        failureStreak: null,
      })
    return {}
  }
  const observe =
    ctx.sharing.generation > 0 && ctx.config.autoCapture !== false && conversationId && cleanPrompt
  const path = input.transcriptPath ?? (observe ? state.transcriptPath : null)
  const steps =
    (policy.search || observe) && nonEmpty(path)
      ? await readAntigravityTranscript(path).catch(() => [])
      : []
  if (observe) await witnessTurn(ctx, steps, path, cleanPrompt)
  if (!policy.search) {
    if (
      !state.curationRan &&
      ctx.config.autoCurate !== false &&
      bindingResolution?.kind === 'bound'
    )
      await handleSessionStart(ctx)
    return {}
  }
  const memory = await ctx.ensureOpen()
  const { config, dataRoot, diagnostics, services } = memory,
    working = { ...state }
  const briefStatus = transcriptBriefStatus(steps)
  /** @type {Record<string, any>} */
  const stateUpdate = { recallOptOut: false }
  if (
    briefStatus.compactedAfterBrief &&
    briefStatus.compactionStepIndex > working.lastCompactionStepIndex
  ) {
    Object.assign(stateUpdate, {
      briefEpoch: working.briefEpoch + 1,
      briefInjected: false,
      seenPaths: [],
      recallState: null,
      missNoticed: false,
      lastCompactionStepIndex: briefStatus.compactionStepIndex,
    })
    Object.assign(working, stateUpdate)
  }
  const turnKey =
    latestUserTurnKey(steps) ??
    (cleanPrompt !== '' ? `prompt:${sha256Hex(cleanPrompt).slice(0, 12)}` : working.lastUserTurnKey)
  const isNewTurn =
    cleanPrompt !== '' &&
    (turnKey !== working.lastUserTurnKey || cleanPrompt !== working.lastUserPrompt)
  const prevPrompt = working.lastUserPrompt,
    nextTurn = isNewTurn ? working.turnCount + 1 : working.turnCount
  if (isNewTurn)
    Object.assign(stateUpdate, {
      lastUserTurnKey: turnKey,
      lastUserPrompt: cleanPrompt,
      turnCount: nextTurn,
    })
  const messages = []
  const briefPlan = await maybePlanSessionBrief(memory, ctx, working, nextTurn, messages)
  Object.assign(stateUpdate, briefPlan.changed)
  let recallInjected = false
  if ((ctx.selection || bindingResolution?.kind === 'bound') && isNewTurn) {
    const exec = execCtx(conversationId, cwd)
    const recallSeen = new Set(working.seenPaths)
    hydrateRecallTracker(recallSeen, working.recallState)
    const res = await executePromptRecall({
      prompt: cleanPrompt,
      search: (a, s) => services.search(a, s, exec),
      seenPaths: recallSeen,
      maxChars: recallMax(config),
      context: prevPrompt,
      diagnostics,
    })
    if (res.ok && res.decision.outcome !== 'aborted' && res.decision.outcome !== 'no-query')
      stateUpdate.recallState = serializeRecallTracker(recallSeen)
    if (res.ok && res.decision.text !== null) {
      messages.push(res.decision.text)
      recallInjected = true
      await recordGraphSearch(
        dataRoot,
        conversationId,
        res.decision.paths,
        working.seenPaths,
        stateUpdate,
      )
    } else if (res.ok) {
      const miss = missNoticeFor({
        promptLookupUsed: true,
        hasMap: false,
        hasAttachment: briefPlan.attachedBrief,
        alreadySent: working.missNoticed,
        outcome: res.decision.outcome,
        hits: res.decision.hits,
      })
      if (miss !== null) {
        messages.push(miss)
        stateUpdate.missNoticed = true
      }
    }
  }
  const pending = working.pendingFailureHint
  if (
    bindingResolution?.kind === 'bound' &&
    !recallInjected &&
    config.failureRecall !== false &&
    typeof pending?.text === 'string' &&
    pending.text !== ''
  ) {
    messages.push(pending.text)
    if (Array.isArray(pending.paths) && pending.paths.length > 0)
      await recordGraphSearch(
        dataRoot,
        conversationId,
        pending.paths,
        stateUpdate.seenPaths ?? working.seenPaths,
        stateUpdate,
      )
    stateUpdate.pendingFailureHint = null
  }
  await patchState(ctx, stateUpdate)
  return injectPayload(messages)
}

async function handlePostToolUse(ctx) {
  const { input, config, dataRoot, bindingResolution, state, conversationId, cwd, ensureOpen } = ctx
  const bound = bindingResolution?.kind === 'bound',
    tc = input.toolCall
  const rawError = typeof input.error === 'string' ? input.error : '',
    hasError = rawError.trim() !== ''
  if (bound && conversationId && tc && typeof tc === 'object') {
    const m = mapHostToolCall(tc),
      cue = m ? noteTouchFromToolCall(m.name, m.args, bindingResolution.vaultRoot) : null
    if (cue !== null)
      await appendGraphActivity({
        dataRoot,
        conversationId,
        paths: [cue.path],
        kind: cue.kind,
      }).catch(() => {})
  }
  if (
    state.recallOptOut ||
    !ctx.policy.search ||
    !bound ||
    config.failureRecall === false ||
    !tc ||
    typeof tc !== 'object'
  )
    return {}
  const streak = hydrateFailureStreak(state.failureStreak),
    callId = nonEmpty(tc.id) ?? `ag-${input.stepIdx ?? 0}`,
    name = nonEmpty(tc.name) ?? 'unknown'
  streak.observe({ type: 'tool/call', data: { callId, name } })
  streak.observe({
    type: 'tool/result',
    data: {
      turn: state.turnCount,
      step: Number.isSafeInteger(input.stepIdx) ? input.stepIdx : null,
      name,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: hasError,
        content: hasError ? [{ type: 'text', text: rawError }] : [],
      },
    },
  })
  /** @type {Record<string, any>} */
  const stateUpdate = { failureStreak: serializeFailureStreak(streak) }
  const run = streak.consume(),
    query = run === null ? null : (await import('../lib/failure-streak.js')).queryForFailure(run)
  if (query !== null) {
    const memory = await ensureOpen(),
      exec = execCtx(conversationId, cwd)
    const dec = await runFailureRecall({
      streak,
      query,
      search: (a, s) => memory.services.search(a, s, exec),
      seenPaths: new Set(state.seenPaths),
      maxChars: recallMax(config),
      diagnostics: memory.diagnostics,
      recordError: false,
    })
    if (dec?.text != null)
      Object.assign(stateUpdate, {
        pendingFailureHint: { text: dec.text, paths: dec.paths, query },
        failureStreak: serializeFailureStreak(streak),
      })
  }
  await patchState(ctx, stateUpdate)
  return {}
}

async function handleStop(ctx) {
  const {
    input,
    config,
    dataRoot,
    dshHome,
    home,
    bindingResolution,
    state,
    conversationId,
    cwd,
    io,
  } = ctx
  if (input.terminationReason !== 'NO_TOOL_CALL' || config.autoCapture === false) return {}
  const verified = ctx.sharing.generation > 0
  if (verified && (!conversationId || !state.captureWitness)) return {}
  const observedDirectory = captureDirectory(cwd)
  const tPath = input.transcriptPath ?? state.transcriptPath
  if (!nonEmpty(tPath)) return {}
  const steps = await readAntigravityTranscript(tPath).catch(() => [])
  if (steps.length === 0) return {}
  if (verified && capturePosition(ctx, steps, tPath)?.witness !== state.captureWitness) return {}
  const { session, turnEnds, highestStepIndex } = toDshSession({
    conversationId: conversationId ?? 'antigravity-session',
    cwd,
    steps,
    afterStepIndex: state.lastCapturedStepIndex,
    forceCompleteLastTurn: !verified,
    latestTurnOnly: verified,
    routeModel: typeof input.modelName === 'string' ? input.modelName : state.modelName,
  })
  if (turnEnds.length === 0) return {}
  await ctx.selection?.check()
  const binding = await resolveCaptureBinding({
    cwd,
    observedDirectory,
    vaultRoot: config.vaultPath,
    home,
    dataRoot,
    resolveBinding: async () => bindingResolution,
  })
  if (!binding) return {}
  const queueRoot = queueRootFor(dataRoot)
  let enqueued = 0
  // Only a completed batch can advance the transcript cursor. The queue
  // already deduplicates any earlier turns that committed before a failure.
  let completed = true
  for (const event of turnEnds) {
    try {
      if (await enqueueTurn({ session, event, binding, queueRoot, config, coalesce: !verified }))
        enqueued++
    } catch {
      completed = false
      break
    }
  }
  if (completed && conversationId && highestStepIndex > state.lastCapturedStepIndex) {
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (c) =>
        c.recallScope === state.recallScope
          ? {
              ...c,
              lastCapturedStepIndex: Math.max(c.lastCapturedStepIndex, highestStepIndex),
            }
          : null,
    })
  }
  if (enqueued > 0 && io?.wakeWorker !== false)
    wakeQueueWorker({ dshHome, dataRoot, home, config, profile: io?.profile })
  return {}
}

async function handleSessionStart(ctx) {
  const opened = await ctx.ensureOpen(),
    messages = []
  const { changed } = await maybePlanSessionBrief(opened, ctx, ctx.state, 0, messages)
  await patchState(ctx, changed)
  return injectPayload(messages)
}

/** @type {Record<string, (ctx: any) => Promise<object>>} */
const HOOK_HANDLERS = {
  SessionStart: handleSessionStart,
  PreInvocation: handlePreInvocation,
  PostToolUse: handlePostToolUse,
  Stop: handleStop,
}

export async function runHook(rawInput, io = {}) {
  const out = io.out ?? process.stdout,
    err = io.err ?? process.stderr,
    home = io.home ?? homedir()
  let response = {}
  /** @type {any} */
  let memory = null
  let selection = null
  try {
    const input =
      typeof rawInput === 'string' ? (rawInput.trim() === '' ? {} : JSON.parse(rawInput)) : rawInput
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      out.write('{}\n')
      return {}
    }
    const dshHome = io.dshHome ?? process.env.DSH_HOME ?? join(home, '.dsh')
    const dataRoot = io.dataRoot ?? join(dshHome, 'data', 'obsidian-mem')
    const conversationId = nonEmpty(input.conversationId)
    const { config } = await loadAntigravityConfig({ home, dshHome, dataRoot, profile: io.profile })
    if (config.enabled === false) {
      out.write('{}\n')
      return {}
    }
    applyRetrievalCredentialEnv(config, { dshHome, home })
    const sharing = await readMemoryPolicy({ dataRoot, home, vaultRoot: config.vaultPath })
    const roots = Array.isArray(input.workspacePaths) ? input.workspacePaths : []
    const cwd = sharing.enabled
      ? (nonEmpty(input.cwd) ?? (roots.length === 1 ? nonEmpty(roots[0]) : null))
      : await resolveTargetCwd(input, dataRoot)
    if (sharing.enabled) {
      if (
        !cwd ||
        !isAbsolute(cwd) ||
        roots.some((r) => typeof r !== 'string' || !isAbsolute(r)) ||
        (roots.length &&
          !roots.some((r) => isInside(resolveMaybeSymlink(cwd), resolveMaybeSymlink(r))))
      )
        throw new Error('Workspace is ambiguous')
      selection = await memorySelection({ config, dataRoot, home }, cwd)
      if (
        !selection ||
        selection.context.kind === 'blocked' ||
        selection.policy.generation !== sharing.generation
      )
        throw new Error('Workspace could not be verified')
    }
    const bindingResolution = selection
      ? null
      : await resolveBinding({
          cwd,
          vaultRoot: config.vaultPath,
          mode: 'show',
          home,
        }).catch(() => null)
    const recallScope = selection
      ? sha256Hex(selection.key)
      : bindingResolution?.kind === 'bound'
        ? sha256Hex(JSON.stringify([bindingResolution.vaultRoot, bindingResolution.projectId]))
        : 'unbound'
    const state =
      conversationId !== null
        ? await updateConversationState({
            dataRoot,
            conversationId,
            cwd,
            recallScope,
            workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : undefined,
            transcriptPath: strOpt(input.transcriptPath),
            artifactDirectoryPath: strOpt(input.artifactDirectoryPath),
            modelName: strOpt(input.modelName),
          })
        : await readConversationState({ dataRoot, conversationId: 'ephemeral' }).catch(() =>
            emptyConversationState('ephemeral'),
          )
    const policy = hookRecall('antigravity', input.modelName)
    if (input.hookEventName === 'SessionStart' && state.recallOptOut) {
      out.write('{}\n')
      return {}
    }
    const handler = HOOK_HANDLERS[input.hookEventName]
    if (handler) {
      response = await handler({
        selection,
        sharing,
        policy,
        input,
        config,
        dataRoot,
        dshHome,
        home,
        bindingResolution,
        state,
        conversationId,
        cwd,
        ensureOpen: async () =>
          (memory ??= await (io.open ?? openMemory)({
            cwd,
            dshHome,
            dataRoot,
            home,
            conversationId,
          })),
        io,
      })
    }
  } catch (error) {
    if (DEBUG) err.write(`obsidian-mem(ag-hook): ${error?.stack ?? error}\n`)
    response = {}
  } finally {
    await memory?.flushActivity?.().catch(() => {})
    await memory?.services?.close?.().catch(() => {})
  }
  if (selection)
    await selection.check().catch(() => {
      response = {}
    })
  out.write(`${JSON.stringify(response)}\n`)
  return response
}

if (isMainEntry(import.meta.url)) {
  try {
    await runHook(await readHookStdin())
  } catch {
    process.stdout.write('{}\n')
  }
}
