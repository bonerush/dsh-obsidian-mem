#!/usr/bin/env node
// @ts-check
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { isMainEntry } from '../adapters/panel-shell.mjs'
import { buildBrief } from '../lib/brief.js'
import {
  accountPrompt,
  createEventState,
  eventRequest,
  eventScope,
  eventRecall,
  commitEvent,
  observeTool,
} from '../lib/event-recall.js'
import { enqueueTurn } from '../lib/capture.js'
import { resolveCaptureBinding } from '../lib/context-capture.js'
import { readMemoryPolicy } from '../lib/context-policy.js'
import { memorySelection } from '../lib/context-runtime.js'
import { captureDirectory, isInside } from '../lib/paths.js'
import { readCurationView } from '../lib/curation-view.js'
import { requestIntent } from '../lib/recall-cues.js'
import { hookRecall } from '../lib/recall-policy.js'
import { learningHooks } from '../lib/recall-learning.js'
import { looksInjected } from '../lib/user-source.js'
import { readDeliveryState } from '../lib/delivery-state.js'
import { noteTouchFromToolCall } from '../lib/graph-activity.js'
import { weeklyLintHint } from '../lib/lint.js'
import { queueRootFor } from '../lib/pending.js'
import {
  hydrateRecallTracker,
  serializeRecallTracker,
  recordEventDelivery,
} from '../lib/recall-state.js'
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
  revokeConversationRecall,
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

const patchState = async ({ dataRoot, conversationId, state }, patch, prepare = undefined) => {
  let applied = false
  if (conversationId && Object.keys(patch).length > 0)
    await updateConversationState({
      dataRoot,
      conversationId,
      update: async (cur) => {
        if (cur.recallScope !== state.recallScope) return null
        if (
          patch.recallOptOut !== true &&
          (state.events || cur.events || patch.events) &&
          (cur.events?.key !== state.events?.key || cur.recallOptOut !== state.recallOptOut)
        )
          return null
        if (patch.userPositionFloor != null && cur.userPositionFloor > patch.userPositionFloor)
          return null
        if (prepare && !(await prepare(cur))) return null
        applied = true
        return { ...cur, ...patch }
      },
    })
  return applied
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

// Only a fresh hook request can grant usage. A panel or tool continuation
// can touch the activity index but cannot create or renew a grant.
function beginUsage(ctx, cur) {
  const { config, input, cwd, fingerprint, sharing } = ctx
  const roots = input.workspacePaths ?? []
  if (
    cur.captureOptOut ||
    !config.injectBrief ||
    !config.autoCapture ||
    !config.recallLearning ||
    !Array.isArray(roots) ||
    roots.length > 1 ||
    (roots.length &&
      (!isAbsolute(roots[0]) ||
        !isInside(resolveMaybeSymlink(cwd), resolveMaybeSymlink(roots[0])))) ||
    !(input.cwd === cwd || (!input.cwd && roots[0] === cwd))
  )
    return null
  const directory = captureDirectory(cwd)
  if (!directory) return null
  const prompt = extractUserRequest(input.lastUserInput)
  if (input.continuationActive === true)
    return !prompt || cur.usageProof?.request === sha256Hex(prompt) ? cur.usageProof : null
  if (!requestIntent(prompt).hasRequest || looksInjected(prompt)) return null
  return {
    nonce: randomUUID(),
    at: Date.now(),
    directory,
    generation: sharing.generation,
    settings: sha256Hex(fingerprint),
    request: sha256Hex(prompt),
    ready: false,
  }
}

async function handlePreInvocation(ctx) {
  const { input, bindingResolution, state, conversationId, cwd, policy } = ctx
  const rawPrompt = typeof input.lastUserInput === 'string' ? input.lastUserInput : '',
    cleanPrompt = extractUserRequest(rawPrompt) || rawPrompt.trim()
  const intent = requestIntent(cleanPrompt)
  // Tool continuations have no fresh user request and must preserve an opt-out.
  if (state.recallOptOut && (!intent.hasRequest || looksInjected(cleanPrompt))) return {}
  const observe =
    ctx.sharing.generation > 0 && ctx.config.autoCapture !== false && conversationId && cleanPrompt
  const path = input.transcriptPath ?? (observe ? state.transcriptPath : null)
  const steps =
    (policy.search || observe) && nonEmpty(path)
      ? await readAntigravityTranscript(path).catch(() => [])
      : []
  const last = steps.findLast((s) => s?.type === 'USER_INPUT' && s.source !== 'SYSTEM')
  const recorded = extractUserRequest(last?.content)
  const transcriptIntent = requestIntent(recorded)
  if (transcriptIntent.refused || transcriptIntent.declinesStorage) {
    await revokeConversationRecall(
      ctx.dataRoot,
      conversationId,
      transcriptIntent.refused,
      transcriptIntent.declinesStorage,
    )
    if (transcriptIntent.refused) return {}
  }
  if (intent.declinesStorage || transcriptIntent.declinesStorage || state.captureOptOut) {
    // A one-off lookup must not persist the prompt, graph activity or a
    // future capture grant. Avoid the normal session delivery path.
    if (
      !policy.search ||
      !intent.hasRequest ||
      input.continuationActive ||
      (!ctx.selection && bindingResolution?.kind !== 'bound')
    )
      return {}
    const { services, config, diagnostics } = await ctx.ensureOpen()
    const result = await executePromptRecall({
      prompt: cleanPrompt,
      search: (a, s) => services.search(a, s, { agent: { session: { header: { cwd } } } }),
      seenPaths: new Set(),
      maxChars: recallMax(config),
      diagnostics,
    })
    return result.ok && result.decision.text ? injectPayload([result.decision.text]) : {}
  }
  const proof = state.usageProof
  if (proof && !proof.ready && !input.continuationActive) {
    await updateConversationState({
      dataRoot: ctx.dataRoot,
      conversationId,
      update(cur) {
        if (
          cur.usageProof?.nonce !== proof.nonce ||
          cur.cwd !== cwd ||
          cur.recallScope !== state.recallScope
        )
          return null
        cur.usageProof.ready = true
        return cur
      },
    })
  }
  if (observe) await witnessTurn(ctx, steps, path, cleanPrompt)
  if (!policy.search) {
    if (state.events) await patchState(ctx, { events: null })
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
  const stateUpdate = state.recallOptOut ? { recallOptOut: false } : {}
  if (
    briefStatus.compactedAfterBrief &&
    briefStatus.compactionStepIndex > working.lastCompactionStepIndex
  ) {
    Object.assign(stateUpdate, {
      briefEpoch: working.briefEpoch + 1,
      briefInjected: false,
      seenPaths: [],
      recallState: null,
      events: null,
      missNoticed: false,
      lastCompactionStepIndex: briefStatus.compactionStepIndex,
    })
    Object.assign(working, stateUpdate)
  }
  // A fallback key can change repeatedly while the transcript is behind.
  // Never bind a recycled prompt to a position we have already observed.
  const position = latestUserTurnKey(steps)
  const ordinal = (key) => Number(key?.match(/^(?:step|idx):(\d+)/u)?.[1] ?? -1)
  const index = ordinal(position)
  const changed = cleanPrompt !== '' && cleanPrompt !== working.lastUserPrompt
  const fallback = working.lastUserPrompt && working.lastUserTurnKey?.startsWith('prompt:')
  // Tools also advance step_index. Count only distinct new user rows to
  // account for requests seen first through lastUserInput.
  const prior = Math.max(working.userPositionFloor, ordinal(working.lastUserTurnKey))
  const fresh = index > prior
  let unmatched = (fallback ? Math.max(1, working.pendingUserTurns) : 0) + Number(changed)
  for (let i = steps.length - 1, end = index; fresh && unmatched > 0 && i >= 0; i--) {
    const step = steps[i]
    if (step?.type !== 'USER_INPUT' || step.source === 'SYSTEM') continue
    const at = Number.isSafeInteger(step.step_index) ? step.step_index : i
    if (at <= prior || at > end) continue
    unmatched--
    end = at - 1
  }
  const matches = fresh && !unmatched && recorded === (cleanPrompt || working.lastUserPrompt)
  const reconcile = matches && !changed && fallback
  if (cleanPrompt || reconcile) {
    stateUpdate.userPositionFloor = Math.max(index, prior)
    stateUpdate.pendingUserTurns = !matches && (changed || fallback) ? Math.max(1, unmatched) : 0
  }
  if (reconcile) stateUpdate.lastUserTurnKey = position
  const isNewTurn = changed || (!!cleanPrompt && matches && !reconcile)
  const userIndex = position?.startsWith('step:') ? index : -1
  const prevPrompt = working.lastUserPrompt,
    nextTurn = isNewTurn ? working.turnCount + 1 : working.turnCount
  if (isNewTurn)
    Object.assign(stateUpdate, {
      lastUserTurnKey: matches ? position : `prompt:${sha256Hex(cleanPrompt).slice(0, 12)}`,
      lastUserPrompt: cleanPrompt,
      turnCount: nextTurn,
    })
  const scope = fresh && !cleanPrompt && !fallback ? null : eventContext(ctx)
  if (reconcile && working.events && userIndex > working.events.lastSeq) {
    working.events = { ...working.events, lastSeq: userIndex, pending: null, run: null }
    stateUpdate.events = working.events
  }
  if (!scope || isNewTurn || working.events?.scope !== scope) {
    stateUpdate.events =
      scope && isNewTurn && eventRequest(cleanPrompt)
        ? createEventState(scope, Math.max(userIndex, working.events?.lastSeq ?? -1))
        : null
  }
  if (config.eventRecall && state.pendingFailureHint) stateUpdate.pendingFailureHint = null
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
      rankPrompt:
        conversationId && !state.recallOptOut
          ? learningHooks({ config, dataRoot, home: ctx.home }).rankPrompt?.({
              cwd,
              selection: ctx.selection,
              binding: bindingResolution,
              live: () => hookRecall('antigravity', input.modelName).search,
            })
          : undefined,
      search: (a, s) => services.search(a, s, exec),
      seenPaths: recallSeen,
      maxChars: recallMax(config),
      context: prevPrompt,
      diagnostics,
    })
    if (res.ok && res.decision.recheck) {
      const { decision } = res
      // A long-running close or a competing input can outlive the ranking
      // decision. Only commit focus and cooldowns after the final recheck.
      ctx.defer(async () => {
        const published = await patchState(ctx, stateUpdate, async (cur) => {
          if (
            cur.turnCount !== state.turnCount ||
            cur.recallOptOut ||
            cur.cwd !== cwd ||
            !(await currentSettings(ctx)) ||
            !(await decision.recheck())
          )
            return false
          decision.commit()
          accountPrompt(stateUpdate.events, decision)
          stateUpdate.recallState = serializeRecallTracker(recallSeen)
          stateUpdate.seenPaths = [...new Set([...working.seenPaths, ...decision.paths])]
          return true
        })
        if (!published) return {}
        await appendGraphActivity({
          dataRoot,
          conversationId,
          paths: decision.paths,
          kind: 'search',
        }).catch(() => {})
        if (!(await decision.recheck()) || !(await currentSettings(ctx))) return {}
        return injectPayload([...messages, decision.text])
      })
      return {}
    }
    if (res.ok && res.decision.outcome !== 'aborted' && res.decision.outcome !== 'no-query')
      stateUpdate.recallState = serializeRecallTracker(recallSeen)
    if (res.ok && res.decision.text !== null) {
      accountPrompt(stateUpdate.events, res.decision)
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
        if (stateUpdate.events) stateUpdate.events.spent += [...miss].length
        messages.push(miss)
        stateUpdate.missNoticed = true
      }
    }
  }
  if (scope && !isNewTurn && working.events?.scope === scope && working.events.pending) {
    const deliver = await recallPending(ctx, working, services)
    if (deliver)
      ctx.defer(async () => {
        const text = await deliver()
        if (text) messages.push(text)
        return injectPayload(messages)
      })
  }
  const pending = config.eventRecall ? null : working.pendingFailureHint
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

// A fallback process cwd or a previous conversation cannot authorize an event.
function eventContext({
  config,
  conversationId,
  policy,
  input,
  selection,
  bindingResolution,
  cwd,
}) {
  if (!conversationId || !policy.search || !config.eventRecall || !config.injectBrief) return null
  if (!(
    input.cwd === cwd ||
    (input.workspacePaths?.length === 1 && input.workspacePaths[0] === cwd)
  ))
    return null
  return eventScope(cwd, selection, bindingResolution)
}

async function observePost(ctx, tc, error) {
  const { input, config, cwd, dataRoot, conversationId, state } = ctx
  const scope = eventContext(ctx)
  if (!state.events) return
  if (!scope || scope !== state.events.scope || state.recallOptOut) {
    await patchState(ctx, { events: null })
    return
  }
  if (!nonEmpty(tc?.id) || !Number.isSafeInteger(input.stepIdx) || input.stepIdx < 0) return
  const mapped = mapHostToolCall(tc)
  if (!mapped) return
  const aliases = HOST_TOOL_MAP[tc.name]?.[2]
  if (aliases && aliases.filter((k) => tc.args?.[k] !== undefined).length !== 1) return
  const tool = {
    cwd,
    seq: input.stepIdx,
    callId: tc.id,
    name: mapped.name,
    args: mapped.args,
    input: tc.args,
    error: error || null,
    success: input.toolResult?.success === true,
  }
  await updateConversationState({
    dataRoot,
    conversationId,
    update(cur) {
      if (
        cur.recallScope !== state.recallScope ||
        cur.events?.key !== state.events.key ||
        cur.recallOptOut
      )
        return null
      observeTool(cur.events, tool, config.failureRecall !== false)
      return cur
    },
  })
}

async function currentSettings(ctx) {
  const live = await loadAntigravityConfig({
    dataRoot: ctx.dataRoot,
    home: ctx.home,
    dshHome: ctx.dshHome,
    profile: ctx.io.profile,
  }).catch(() => null)
  return (
    live?.fingerprint === ctx.fingerprint && hookRecall('antigravity', ctx.input.modelName).search
  )
}

// Claim under the conversation lock before search. Release it during I/O so
// recovery, refusal and workspace changes can supersede an in-flight result.
async function recallPending(ctx, state, services) {
  const { dataRoot, conversationId, cwd, config, selection, bindingResolution } = ctx
  const events = state.events
  const update = async (match, apply) => {
    let changed = false
    await updateConversationState({
      dataRoot,
      conversationId,
      update(cur) {
        if (cur.recallOptOut || cur.recallScope !== state.recallScope || !match(cur.events))
          return null
        changed = true
        return apply(cur)
      },
    })
    return changed
  }
  if (
    !(await update(
      (p) =>
        p?.key === events.key && p.lastSeq === events.lastSeq && p.pending && !p.shown && !p.claim,
      (cur) => {
        cur.events.claim = true
        cur.events.pending = null
        return cur
      },
    ))
  )
    return null
  const seenPaths = new Set(state.seenPaths)
  hydrateRecallTracker(seenPaths, state.recallState)
  const addition = await eventRecall({
    dataRoot,
    home: ctx.home,
    state: events,
    config,
    selection,
    binding: bindingResolution,
    cwd,
    search: services.search,
    seenPaths,
    exec: execCtx(conversationId, cwd),
  })
  return async () => {
    let committed = false
    await update(
      (p) => p?.key === events.key && p.claim,
      async (cur) => {
        // The lock may have blocked on a concurrent settings or policy
        // update. Only the final proof is repeated here, never the search.
        if (!(await currentSettings(ctx))) return { ...cur, events: null }
        const e = cur.events
        delete e.claim
        e.attempts = events.attempts
        if (
          e.lastSeq === events.lastSeq &&
          addition &&
          (await addition.recheck().catch(() => false)) &&
          addition.valid()
        ) {
          commitEvent(e, addition)
          recordEventDelivery(seenPaths, addition.item)
          cur.recallState = serializeRecallTracker(seenPaths)
          committed = true
        }
        return cur
      },
    )
    return committed ? addition.text : null
  }
}

async function handlePostToolUse(ctx) {
  const { input, config, dataRoot, bindingResolution, state, conversationId, cwd, ensureOpen } = ctx
  if (state.captureOptOut || state.recallOptOut) return {}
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
  if (config.eventRecall) {
    if (conversationId) await observePost(ctx, tc, rawError)
    return {}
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
  if (state.events) await patchState(ctx, { events: null })
  if (
    input.terminationReason !== 'NO_TOOL_CALL' ||
    config.autoCapture === false ||
    state.captureOptOut
  )
    return {}
  const verified = ctx.sharing.generation > 0
  if (verified && (!conversationId || !state.captureWitness)) return {}
  const observedDirectory = captureDirectory(cwd)
  const tPath = input.transcriptPath ?? state.transcriptPath
  if (!nonEmpty(tPath)) return {}
  const steps = await readAntigravityTranscript(tPath).catch(() => [])
  if (steps.length === 0) return {}
  if (verified && capturePosition(ctx, steps, tPath)?.witness !== state.captureWitness) return {}
  // A later legacy Stop may replay several uncaptured turns. Keep the
  // original step numbers when excluding a turn the user declined to save.
  let denied = false
  const permitted = []
  for (const [i, step] of steps.entries()) {
    if (step?.type === 'USER_INPUT' && step.source !== 'SYSTEM')
      denied = requestIntent(extractUserRequest(step.content)).declinesStorage
    if (!denied)
      permitted.push(Number.isSafeInteger(step?.step_index) ? step : { ...step, step_index: i })
  }
  if (denied) return {}
  const { session, turnEnds, highestStepIndex } = toDshSession({
    conversationId: conversationId ?? 'antigravity-session',
    cwd,
    steps: permitted,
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
  if (ctx.state.events) await patchState(ctx, { events: null })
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
  /** @type {Function|null} */
  let deliver = null
  /** @type {any} */
  let memory = null
  let selection = null
  let invalidate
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
    invalidate = () => revokeConversationRecall(dataRoot, conversationId)
    const pre = input.hookEventName === 'PreInvocation'
    const prompt = pre ? extractUserRequest(input.lastUserInput) : ''
    const intent = requestIntent(prompt)
    if (intent.refused || intent.declinesStorage) {
      await revokeConversationRecall(
        dataRoot,
        conversationId,
        intent.refused,
        intent.declinesStorage,
      )
      if (intent.refused) {
        out.write('{}\n')
        return {}
      }
    }
    const { config, fingerprint } = await loadAntigravityConfig({
      home,
      dshHome,
      dataRoot,
      profile: io.profile,
    })
    if (config.enabled === false) {
      await invalidate()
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
            update: (cur) => {
              if (pre) {
                if (
                  !intent.declinesStorage &&
                  intent.hasRequest &&
                  !looksInjected(prompt) &&
                  !input.continuationActive
                )
                  cur.captureOptOut = false
                cur.usageProof = beginUsage({ config, input, cwd, fingerprint, sharing }, cur)
              } else if (
                input.hookEventName !== 'PostToolUse' ||
                !config.autoCapture ||
                !config.recallLearning
              )
                cur.usageProof = null
              if (!config.injectBrief || !config.failureRecall || config.eventRecall) {
                cur.pendingFailureHint = null
                cur.failureStreak = serializeFailureStreak(null)
              }
              if (!config.eventRecall || !config.injectBrief) cur.events = null
              else if (!config.failureRecall && cur.events) {
                cur.events.run = null
                if (cur.events.pending?.kind) cur.events.pending = null
              }
              return cur
            },
            workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : undefined,
            transcriptPath: strOpt(input.transcriptPath),
            artifactDirectoryPath: strOpt(input.artifactDirectoryPath),
            modelName: strOpt(input.modelName),
          })
        : await readConversationState({ dataRoot, conversationId: 'ephemeral' }).catch(() =>
            emptyConversationState('ephemeral'),
          )
    const policy = config.injectBrief
      ? hookRecall('antigravity', input.modelName)
      : { brief: false, search: false }
    if (input.hookEventName === 'SessionStart' && state.recallOptOut) {
      out.write('{}\n')
      return {}
    }
    const handler = HOOK_HANDLERS[input.hookEventName]
    if (handler) {
      response = await handler({
        defer: (fn) => {
          deliver = fn
        },
        selection,
        sharing,
        fingerprint,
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
    await invalidate?.().catch(() => {})
    deliver = null
    if (DEBUG) err.write(`obsidian-mem(ag-hook): ${error?.stack ?? error}\n`)
    response = {}
  } finally {
    await memory?.flushActivity?.().catch(() => {})
    await memory?.services?.close?.().catch(() => {})
  }
  if (selection)
    await selection.check().catch(() => {
      response = {}
      deliver = null
    })
  if (deliver) response = await deliver().catch(() => response)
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
