#!/usr/bin/env node
// @ts-check
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { buildBrief } from '../lib/brief.js'
import { enqueueTurn } from '../lib/capture.js'
import { validateConfig } from '../lib/config.js'
import { readCurationView } from '../lib/curation-view.js'
import { readDeliveryState } from '../lib/delivery-state.js'
import { noteTouchFromToolCall } from '../lib/graph-activity.js'
import { weeklyLintHint } from '../lib/lint.js'
import { queueRootFor } from '../lib/pending.js'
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
import { loadEffectiveConfig } from './config-store.mjs'
import { applyRetrievalCredentialEnv } from './credentials.mjs'
import { openMemory } from './server.mjs'
import {
  appendGraphActivity,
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
const EPHEMERAL_STATE = Object.freeze({
  seenPaths: [],
  lastUserTurnKey: null,
  lastUserPrompt: null,
  lastCapturedStepIndex: -1,
  lastCompactionStepIndex: -1,
  briefInjected: false,
  briefEpoch: 1,
  bindHintShown: false,
  lintHintSent: false,
  curationRan: false,
  missNoticed: false,
  turnCount: 0,
  pendingFailureHint: null,
  failureStreak: {},
})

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

const patchState = async (dataRoot, conversationId, patch) => {
  if (conversationId && Object.keys(patch).length > 0)
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (cur) => ({ ...cur, ...patch }),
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
  if (!bindingResolution) return { changed, attachedBrief: false }
  if (bindingResolution.kind === 'bound') {
    if (!state.curationRan && config.autoCurate !== false) {
      changed.curationRan = true
      await services.curateForBinding(bindingResolution, { dueOnly: true }).catch(() => {})
    }
    if (config.injectBrief === false) return { changed, attachedBrief: false }
  }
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

async function handlePreInvocation(ctx) {
  const { input, bindingResolution, state, conversationId, cwd } = ctx,
    memory = await ctx.ensureOpen()
  const { config, dataRoot, diagnostics, services } = memory,
    working = { ...state }
  const steps = nonEmpty(input.transcriptPath)
    ? await readAntigravityTranscript(input.transcriptPath).catch(() => [])
    : []
  const briefStatus = transcriptBriefStatus(steps)
  /** @type {Record<string, any>} */
  const stateUpdate = {}
  if (
    briefStatus.compactedAfterBrief &&
    briefStatus.compactionStepIndex > working.lastCompactionStepIndex
  ) {
    Object.assign(stateUpdate, {
      briefEpoch: working.briefEpoch + 1,
      briefInjected: false,
      seenPaths: [],
      missNoticed: false,
      lastCompactionStepIndex: briefStatus.compactionStepIndex,
    })
    Object.assign(working, stateUpdate)
  }
  const rawPrompt = typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
    cleanPrompt = extractUserRequest(rawPrompt) || rawPrompt.trim()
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
  if (bindingResolution?.kind === 'bound' && isNewTurn) {
    const exec = execCtx(conversationId, cwd)
    const res = await executePromptRecall({
      prompt: cleanPrompt,
      search: (a, s) => services.search(a, s, exec),
      seenPaths: new Set(working.seenPaths),
      maxChars: recallMax(config),
      context: prevPrompt,
      diagnostics,
    })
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
  await patchState(dataRoot, conversationId, stateUpdate)
  return injectPayload(messages)
}

async function loadHookConfig({ dshHome, dataRoot, profile }) {
  const vaultPath = process.env.OBSIDIAN_MEM_VAULT,
    rawBindHint = process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())
  const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile })
  const baseRaw =
    loaded?.raw && typeof loaded.raw === 'object' && !Array.isArray(loaded.raw) ? loaded.raw : {}
  const merged = {
    ...baseRaw,
    ...(vaultPath === undefined ? {} : { vaultPath }),
    ...(bindHint === undefined ? {} : { bindHint }),
  }
  if (!loaded.valid && vaultPath === undefined && bindHint === undefined)
    throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
  return validateConfig(merged)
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
  if (!bound || config.failureRecall === false || !tc || typeof tc !== 'object') return {}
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
  await patchState(dataRoot, conversationId, stateUpdate)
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
  if (
    input.terminationReason !== 'NO_TOOL_CALL' ||
    config.autoCapture === false ||
    bindingResolution?.kind !== 'bound'
  )
    return {}
  const tPath = input.transcriptPath ?? state.transcriptPath
  if (!nonEmpty(tPath)) return {}
  const steps = await readAntigravityTranscript(tPath).catch(() => [])
  if (steps.length === 0) return {}
  const { session, turnEnds, highestStepIndex } = toDshSession({
    conversationId: conversationId ?? 'antigravity-session',
    cwd,
    steps,
    afterStepIndex: state.lastCapturedStepIndex,
    forceCompleteLastTurn: true,
    routeModel: typeof input.modelName === 'string' ? input.modelName : state.modelName,
  })
  if (turnEnds.length === 0) return {}
  const queueRoot = queueRootFor(dataRoot)
  let enqueued = 0
  for (const event of turnEnds)
    if (
      await enqueueTurn({ session, event, binding: bindingResolution, queueRoot, config }).catch(
        () => null,
      )
    )
      enqueued += 1
  if (conversationId && highestStepIndex > state.lastCapturedStepIndex) {
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (c) => ({
        ...c,
        lastCapturedStepIndex: Math.max(c.lastCapturedStepIndex, highestStepIndex),
      }),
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
  await patchState(opened.dataRoot, ctx.conversationId, changed)
  return injectPayload(messages)
}

/** @type {Record<string, (ctx: any) => Promise<object>>} */
const HOOK_HANDLERS = {
  SessionStart: handleSessionStart,
  PreInvocation: handlePreInvocation,
  PostToolUse: handlePostToolUse,
  Stop: handleStop,
}

/** Execute one Antigravity lifecycle hook (`SessionStart`, `PreInvocation`, `PostToolUse`, `Stop`), fail-open. @param {string|object} rawInput @param {object} [io] @returns {Promise<object>} */
export async function runHook(rawInput, io = {}) {
  const out = io.out ?? process.stdout,
    err = io.err ?? process.stderr,
    home = io.home ?? homedir()
  let response = {}
  /** @type {any} */
  let memory = null
  try {
    const input =
      typeof rawInput === 'string' ? (rawInput.trim() === '' ? {} : JSON.parse(rawInput)) : rawInput
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      out.write('{}\n')
      return {}
    }
    const dshHome = io.dshHome ?? process.env.DSH_HOME ?? join(home, '.dsh')
    const dataRoot = io.dataRoot ?? join(dshHome, 'data', 'obsidian-mem')
    const conversationId = nonEmpty(input.conversationId),
      cwd = await resolveTargetCwd(input, dataRoot)
    const config = await loadHookConfig({ dshHome, dataRoot, profile: io.profile })
    if (config.enabled === false) {
      out.write('{}\n')
      return {}
    }
    applyRetrievalCredentialEnv(config, { dshHome, home })
    const state =
      conversationId !== null
        ? await updateConversationState({
            dataRoot,
            conversationId,
            cwd,
            workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : undefined,
            transcriptPath: strOpt(input.transcriptPath),
            artifactDirectoryPath: strOpt(input.artifactDirectoryPath),
            modelName: strOpt(input.modelName),
          })
        : await readConversationState({ dataRoot, conversationId: 'ephemeral' }).catch(() => ({
            ...EPHEMERAL_STATE,
          }))
    const bindingResolution = await resolveBinding({
      cwd,
      vaultRoot: config.vaultPath,
      mode: 'show',
      home,
    }).catch(() => null)
    const handler = HOOK_HANDLERS[input.hookEventName]
    if (handler) {
      response = await handler({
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
  out.write(`${JSON.stringify(response)}\n`)
  return response
}

function isMainEntry() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href
  }
}
if (isMainEntry()) {
  try {
    await runHook(await readHookStdin())
  } catch {
    process.stdout.write('{}\n')
  }
}
