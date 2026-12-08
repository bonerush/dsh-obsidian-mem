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
import { recordDiagnostic } from '../lib/debug.js'
import { readDeliveryState } from '../lib/delivery-state.js'
import { queryForFailure } from '../lib/failure-streak.js'
import { noteTouchFromToolCall } from '../lib/graph-activity.js'
import { weeklyLintHint } from '../lib/lint.js'
import { queueRootFor } from '../lib/pending.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { sha256Hex } from '../lib/routing.js'
import {
  ackPreparedDelivery,
  applyBriefSnapshot,
  codePointLength,
  missNotice,
  normalizeBriefSnapshot,
  planLintHint,
  planSessionBrief,
} from '../lib/session-planner.js'
import { readSessionState, saveSessionState } from '../lib/session-state.js'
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

function injectPayload(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return {}
  return {
    injectSteps: messages.map((systemMessage) => ({
      systemMessage: { systemMessage },
    })),
  }
}

function resolveMaybeSymlink(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim() === '') return targetPath
  if (!isAbsolute(targetPath)) return targetPath
  const nativeRealpath = realpathSync.native ?? realpathSync
  const absent = []
  let current = resolve(targetPath)
  for (;;) {
    try {
      const base = nativeRealpath(current)
      return absent.length === 0 ? base : join(base, ...absent)
    } catch {
      const parent = dirname(current)
      if (parent === current) return targetPath
      absent.unshift(basename(current))
      current = parent
    }
  }
}

function mapHostToolCall(toolCall) {
  if (toolCall === null || typeof toolCall !== 'object') return null
  const name = toolCall.name
  const args = toolCall.args
  if (typeof name !== 'string' || name === '') return null
  if (args === null || typeof args !== 'object') return { name, args }
  switch (name) {
    case 'view_file':
      return {
        name: 'read',
        args: {
          file_path: resolveMaybeSymlink(args.AbsolutePath ?? args.absolute_path ?? args.path),
        },
      }
    case 'write_to_file':
      return {
        name: 'write',
        args: {
          file_path: resolveMaybeSymlink(args.TargetFile ?? args.target_file ?? args.file_path),
        },
      }
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return {
        name: 'edit',
        args: {
          file_path: resolveMaybeSymlink(args.TargetFile ?? args.target_file ?? args.file_path),
        },
      }
    case 'grep_search':
      return {
        name: 'grep',
        args: { path: resolveMaybeSymlink(args.SearchPath ?? args.search_path ?? args.path) },
      }
    case 'list_dir':
      return {
        name: 'ls',
        args: { path: resolveMaybeSymlink(args.DirectoryPath ?? args.directory_path ?? args.path) },
      }
    case 'find_by_name':
      return {
        name: 'glob',
        args: {
          path: resolveMaybeSymlink(args.SearchDirectory ?? args.search_directory ?? args.path),
        },
      }
    default:
      return { name, args }
  }
}

async function resolveTargetCwd(input, dataRoot) {
  if (typeof input?.cwd === 'string' && input.cwd.trim() !== '') {
    return input.cwd.trim()
  }
  if (
    Array.isArray(input?.workspacePaths) &&
    typeof input.workspacePaths[0] === 'string' &&
    input.workspacePaths[0].trim() !== ''
  ) {
    return input.workspacePaths[0].trim()
  }
  if (typeof input?.conversationId === 'string' && input.conversationId.trim() !== '') {
    const saved = await findSessionCwd(dataRoot, input.conversationId)
    if (saved) return saved
  }
  return process.cwd()
}

async function maybePlanSessionBrief({
  memory,
  bindingResolution,
  state,
  conversationId,
  cwd,
  turn,
  home,
  messages,
}) {
  const { config, dataRoot, diagnostics, services } = memory
  /** @type {Record<string, any>} */
  const changed = {}
  let attachedBrief = false

  if (bindingResolution === null || bindingResolution === undefined) {
    return { changed, attachedBrief }
  }

  if (bindingResolution.kind === 'bound') {
    if (!state.curationRan && config.autoCurate !== false) {
      changed.curationRan = true
      try {
        await services.curateForBinding(bindingResolution, { dueOnly: true })
      } catch {
        // Curation failure never blocks brief injection.
      }
    }
    if (config.injectBrief === false) {
      return { changed, attachedBrief }
    }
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
      const storedSession = await readSessionState({
        dataRoot,
        sessionKey: conversationId,
        binding,
        home,
      }).catch(() => null)
      snapshot = normalizeBriefSnapshot(storedSession?.state?.brief)
    },
    getSnapshot: () => ({ ...snapshot, sentFull: Boolean(state.briefInjected) }),
    resolveHandle: async (binding) => {
      const index = await services.indexForBinding(binding)
      const curationView = !state.briefInjected
        ? await readCurationView({ dataRoot, projectId: binding.projectId }).catch(() => null)
        : undefined
      return { index, curationView }
    },
    composeBrief,
    getContinuationPlan: async (binding) => {
      const deliveryState = await readDeliveryState({
        binding,
        dataRoot,
        sessionKey: conversationId,
        epoch: state.briefEpoch,
        home,
      }).catch(() => null)
      return deliveryState?.state?.continuation ?? null
    },
    dataRoot,
    sessionKey: conversationId,
    epoch,
    turn,
    home,
    diagnostics,
  })

  if (planned === null) {
    if (bindingResolution.kind === 'bound' && !state.briefInjected && !state.lintHintSent) {
      const lint = await planLintHint({
        lintHint: () => weeklyLintHint({ vaultPath: config.vaultPath, home }),
        config,
        alreadySent: state.lintHintSent,
      })
      if (lint !== null) {
        messages.push(lint.text)
        changed.lintHintSent = true
      }
    }
    void cwd
    return { changed, attachedBrief }
  }

  if (planned.kind === 'bind-hint') {
    messages.push(planned.text)
    changed.bindHintShown = true
    attachedBrief = true
    recordDiagnostic(diagnostics, 'brief', planned.diagnostic)
    void cwd
    return { changed, attachedBrief }
  }

  const binding = bindingResolution
  messages.push(planned.text)
  attachedBrief = true
  await ackPreparedDelivery({
    binding,
    dataRoot,
    sessionKey: conversationId,
    epoch: state.briefEpoch,
    deliveryReport: planned.delivery,
    home,
    failOpen: true,
  })

  if (planned.kind === 'full' || planned.kind === 'delta') {
    const nextSnapshot = applyBriefSnapshot(snapshot, {
      kind: planned.kind,
      text: planned.text,
      hotHash: planned.hotHash,
      hotItems: planned.hotItems,
      complete: planned.complete,
      ...(planned.kind === 'full'
        ? { fullHash: planned.fullHash }
        : { briefHash: planned.briefHash }),
    })
    await saveSessionState({
      dataRoot,
      sessionKey: conversationId,
      binding,
      brief: nextSnapshot,
      home,
    })
  }

  if (planned.kind === 'full') {
    changed.briefInjected = true
    recordDiagnostic(diagnostics, 'brief', {
      outcome: 'injected',
      chars: codePointLength(planned.text),
    })
    if (!state.lintHintSent) {
      const lint = await planLintHint({
        lintHint: () => weeklyLintHint({ vaultPath: config.vaultPath, home }),
        config,
        spent: codePointLength(planned.text),
        alreadySent: state.lintHintSent,
      })
      if (lint !== null) {
        messages.push(lint.text)
        changed.lintHintSent = true
      }
    }
  }

  void cwd
  return { changed, attachedBrief }
}

async function handleSessionStart({
  input,
  memory,
  bindingResolution,
  state,
  conversationId,
  cwd,
  home,
}) {
  const messages = []
  const { changed } = await maybePlanSessionBrief({
    memory,
    bindingResolution,
    state,
    conversationId,
    cwd,
    turn: 0,
    home,
    messages,
  })
  if (Object.keys(changed).length > 0 && conversationId) {
    await updateConversationState({
      dataRoot: memory.dataRoot,
      conversationId,
      update: (current) => ({ ...current, ...changed }),
    })
  }
  void input
  return injectPayload(messages)
}

async function handlePreInvocation({
  input,
  memory,
  bindingResolution,
  state,
  conversationId,
  cwd,
  home,
}) {
  const { config, dataRoot, diagnostics, services } = memory
  let workingState = { ...state }

  const steps =
    typeof input.transcriptPath === 'string' && input.transcriptPath.trim() !== ''
      ? await readAntigravityTranscript(input.transcriptPath).catch(() => [])
      : []

  const briefStatus = transcriptBriefStatus(steps)
  const stateUpdate = {}

  if (
    briefStatus.compactedAfterBrief &&
    briefStatus.compactionStepIndex > workingState.lastCompactionStepIndex
  ) {
    workingState.briefEpoch += 1
    workingState.briefInjected = false
    workingState.seenPaths = []
    workingState.missNoticed = false
    workingState.lastCompactionStepIndex = briefStatus.compactionStepIndex
    stateUpdate.briefEpoch = workingState.briefEpoch
    stateUpdate.briefInjected = false
    stateUpdate.seenPaths = []
    stateUpdate.missNoticed = false
    stateUpdate.lastCompactionStepIndex = workingState.lastCompactionStepIndex
  }

  const rawPrompt = typeof input.lastUserInput === 'string' ? input.lastUserInput : ''
  const cleanPrompt = extractUserRequest(rawPrompt) || rawPrompt.trim()
  const transcriptTurnKey = latestUserTurnKey(steps)
  const turnKey =
    transcriptTurnKey ??
    (cleanPrompt !== ''
      ? `prompt:${sha256Hex(cleanPrompt).slice(0, 12)}`
      : workingState.lastUserTurnKey)

  const isNewTurn =
    cleanPrompt !== '' &&
    (turnKey !== workingState.lastUserTurnKey || cleanPrompt !== workingState.lastUserPrompt)
  const previousPrompt = workingState.lastUserPrompt
  const nextTurnCount = isNewTurn ? workingState.turnCount + 1 : workingState.turnCount

  if (isNewTurn) {
    stateUpdate.lastUserTurnKey = turnKey
    stateUpdate.lastUserPrompt = cleanPrompt
    stateUpdate.turnCount = nextTurnCount
  }

  const messages = []
  const briefPlan = await maybePlanSessionBrief({
    memory,
    bindingResolution,
    state: workingState,
    conversationId,
    cwd,
    turn: nextTurnCount,
    home,
    messages,
  })
  Object.assign(stateUpdate, briefPlan.changed)

  const bound = bindingResolution?.kind === 'bound'
  let recallInjected = false

  if (bound && isNewTurn) {
    const exec = { agent: { session: { header: { id: conversationId ?? 'ag', cwd } } } }
    const recallBudget = Number.isSafeInteger(config.recallBudgetChars)
      ? config.recallBudgetChars
      : 900
    try {
      const decision = await promptRecall({
        prompt: cleanPrompt,
        search: (args, signal) => services.search(args, signal, exec),
        seenPaths: new Set(workingState.seenPaths),
        maxChars: recallBudget,
        context: previousPrompt,
      })
      recordDiagnostic(diagnostics, 'recall', {
        outcome: decision.outcome,
        hits: decision.hits,
        chars: decision.chars,
      })
      if (decision.text !== null) {
        messages.push(decision.text)
        recallInjected = true
        const mergedSeen = new Set(workingState.seenPaths)
        for (const shown of decision.paths) mergedSeen.add(shown)
        stateUpdate.seenPaths = [...mergedSeen]
        if (conversationId) {
          await appendGraphActivity({
            dataRoot,
            conversationId,
            paths: decision.paths,
            kind: 'search',
          }).catch(() => {})
        }
      } else if (
        !briefPlan.attachedBrief &&
        !workingState.missNoticed &&
        (decision.outcome === 'below-floor' || decision.outcome === 'no-hits')
      ) {
        messages.push(missNotice(decision.hits))
        stateUpdate.missNoticed = true
      }
    } catch {
      recordDiagnostic(diagnostics, 'recall', { outcome: 'search-failed' })
    }
  }

  // Drain pending failure-triggered recall (at most one retrieval per step).
  if (
    !recallInjected &&
    config.failureRecall !== false &&
    workingState.pendingFailureHint !== null &&
    typeof workingState.pendingFailureHint.text === 'string' &&
    workingState.pendingFailureHint.text !== ''
  ) {
    messages.push(workingState.pendingFailureHint.text)
    const hintPaths = Array.isArray(workingState.pendingFailureHint.paths)
      ? workingState.pendingFailureHint.paths
      : []
    if (hintPaths.length > 0) {
      const mergedSeen = new Set(stateUpdate.seenPaths ?? workingState.seenPaths)
      for (const p of hintPaths) mergedSeen.add(p)
      stateUpdate.seenPaths = [...mergedSeen]
      if (conversationId) {
        await appendGraphActivity({
          dataRoot,
          conversationId,
          paths: hintPaths,
          kind: 'search',
        }).catch(() => {})
      }
    }
    stateUpdate.pendingFailureHint = null
  }

  if (Object.keys(stateUpdate).length > 0 && conversationId) {
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (current) => ({ ...current, ...stateUpdate }),
    })
  }

  return injectPayload(messages)
}

async function loadHookConfig({ dshHome, dataRoot, profile }) {
  const vaultPath = process.env.OBSIDIAN_MEM_VAULT
  const rawBindHint = process.env.OBSIDIAN_MEM_BIND_HINT
  const bindHint =
    rawBindHint === undefined ? undefined : !/^(?:0|false)$/i.test(String(rawBindHint).trim())
  const loaded = await loadEffectiveConfig({ dshHome, dataRoot, profile })
  const baseRaw =
    loaded?.raw !== null && typeof loaded?.raw === 'object' && !Array.isArray(loaded.raw)
      ? loaded.raw
      : {}
  const merged = {
    ...baseRaw,
    ...(vaultPath === undefined ? {} : { vaultPath }),
    ...(bindHint === undefined ? {} : { bindHint }),
  }
  if (!loaded.valid && vaultPath === undefined && bindHint === undefined) {
    throw new Error(loaded.error ?? 'invalid obsidian-mem configuration')
  }
  return validateConfig(merged)
}

async function handlePostToolUse({
  input,
  config,
  dataRoot,
  bindingResolution,
  state,
  conversationId,
  cwd,
  ensureOpen,
}) {
  const bound = bindingResolution?.kind === 'bound'
  const toolCall = input.toolCall
  const rawError = typeof input.error === 'string' ? input.error : ''
  const hasError = rawError.trim() !== ''

  // Record vault file touches (view_file / write_to_file / replace_file_content / grep_search) in graph activity.
  if (bound && conversationId && toolCall !== null && typeof toolCall === 'object') {
    const mapped = mapHostToolCall(toolCall)
    if (mapped !== null) {
      const cue = noteTouchFromToolCall(mapped.name, mapped.args, bindingResolution.vaultRoot)
      if (cue !== null) {
        await appendGraphActivity({
          dataRoot,
          conversationId,
          paths: [cue.path],
          kind: cue.kind,
        }).catch(() => {})
      }
    }
  }

  if (
    !bound ||
    config.failureRecall === false ||
    toolCall === null ||
    typeof toolCall !== 'object'
  ) {
    return {}
  }

  const streak = hydrateFailureStreak(state.failureStreak)
  const callId =
    typeof toolCall.id === 'string' && toolCall.id !== '' ? toolCall.id : `ag-${input.stepIdx ?? 0}`
  const toolName =
    typeof toolCall.name === 'string' && toolCall.name !== '' ? toolCall.name : 'unknown'
  const stepNum = Number.isSafeInteger(input.stepIdx) ? input.stepIdx : null

  streak.observe({
    type: 'tool/call',
    data: { callId, name: toolName },
  })
  streak.observe({
    type: 'tool/result',
    data: {
      turn: state.turnCount,
      step: stepNum,
      name: toolName,
      message: {
        role: 'tool',
        toolCallId: callId,
        isError: hasError,
        content: hasError ? [{ type: 'text', text: rawError }] : [],
      },
    },
  })

  const stateUpdate = {
    failureStreak: serializeFailureStreak(streak),
  }

  const run = streak.consume()
  if (run !== null) {
    const query = queryForFailure(run)
    if (query !== null) {
      const memory = await ensureOpen()
      const { diagnostics, services } = memory
      const exec = { agent: { session: { header: { id: conversationId ?? 'ag', cwd } } } }
      const maxChars = Number.isSafeInteger(config.recallBudgetChars)
        ? config.recallBudgetChars
        : 900
      try {
        const decision = await promptRecall({
          prompt: query,
          search: (args, signal) => services.search(args, signal, exec),
          seenPaths: new Set(state.seenPaths),
          maxChars,
        })
        recordDiagnostic(diagnostics, 'recall', {
          outcome: decision.outcome,
          code: 'failure',
          hits: decision.hits,
          chars: decision.chars,
        })
        if (decision.text !== null) {
          stateUpdate.pendingFailureHint = {
            text: decision.text,
            paths: decision.paths,
            query,
          }
          // Save updated `triggered: true` snapshot so the same failure run never fires twice.
          stateUpdate.failureStreak = serializeFailureStreak(streak)
        }
      } catch {
        // Keep fail-open behavior and preserve non-triggered streak for retry if search failed.
      }
    }
  }

  if (conversationId) {
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (current) => ({ ...current, ...stateUpdate }),
    })
  }
  return {}
}

async function handleStop({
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
}) {
  if (input.terminationReason !== 'NO_TOOL_CALL' || config.autoCapture === false) {
    return {}
  }
  if (bindingResolution?.kind !== 'bound') return {}
  const transcriptPath = input.transcriptPath ?? state.transcriptPath
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return {}

  const steps = await readAntigravityTranscript(transcriptPath).catch(() => [])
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
  for (const event of turnEnds) {
    const queued = await enqueueTurn({
      session,
      event,
      binding: bindingResolution,
      queueRoot,
      config,
    }).catch(() => null)
    if (queued !== null) enqueued += 1
  }

  if (conversationId && highestStepIndex > state.lastCapturedStepIndex) {
    await updateConversationState({
      dataRoot,
      conversationId,
      update: (current) => ({
        ...current,
        lastCapturedStepIndex: Math.max(current.lastCapturedStepIndex, highestStepIndex),
      }),
    })
  }

  if (enqueued > 0 && io?.wakeWorker !== false) {
    wakeQueueWorker({
      dshHome,
      dataRoot,
      home,
      config,
      profile: io?.profile,
    })
  }
  return {}
}

/**
 * Execute one Antigravity lifecycle hook (`SessionStart`, `PreInvocation`,
 * `PostToolUse`, `Stop`), fail-open and guaranteed to emit valid JSON to stdout.
 *
 * @param {string|object} rawInput - JSON string from stdin or parsed payload object.
 * @param {object} [io] - injectable `home`, `dshHome`, `dataRoot`, `out`, `err`, `open`.
 * @returns {Promise<object>} emitted JSON payload.
 */
export async function runHook(rawInput, io = {}) {
  const out = io.out ?? process.stdout
  const err = io.err ?? process.stderr
  const home = io.home ?? homedir()
  /** @type {object} */
  let response
  /** @type {any} */
  let memory = null

  try {
    const input =
      typeof rawInput === 'string' ? (rawInput.trim() === '' ? {} : JSON.parse(rawInput)) : rawInput
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      out.write('{}\n')
      return {}
    }

    const dshHome = io.dshHome ?? process.env.DSH_HOME ?? join(home, '.dsh')
    const dataRoot = io.dataRoot ?? join(dshHome, 'data', 'obsidian-mem')
    const conversationId =
      typeof input.conversationId === 'string' && input.conversationId.trim() !== ''
        ? input.conversationId.trim()
        : null
    const cwd = await resolveTargetCwd(input, dataRoot)

    const ensureOpen = async () => {
      if (memory === null) {
        memory = await (io.open ?? openMemory)({
          cwd,
          dshHome,
          dataRoot,
          home,
          conversationId,
        })
      }
      return memory
    }

    const config = await loadHookConfig({ dshHome, dataRoot, profile: io.profile })
    if (config.enabled === false) {
      out.write('{}\n')
      return {}
    }
    applyRetrievalCredentialEnv(config, { dshHome, home })

    let state =
      conversationId !== null
        ? await updateConversationState({
            dataRoot,
            conversationId,
            workspacePaths: Array.isArray(input.workspacePaths) ? input.workspacePaths : undefined,
            cwd,
            transcriptPath:
              typeof input.transcriptPath === 'string' ? input.transcriptPath : undefined,
            artifactDirectoryPath:
              typeof input.artifactDirectoryPath === 'string'
                ? input.artifactDirectoryPath
                : undefined,
            modelName: typeof input.modelName === 'string' ? input.modelName : undefined,
          })
        : await readConversationState({
            dataRoot,
            conversationId: 'ephemeral',
          }).catch(() => ({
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
          }))

    const bindingResolution = await resolveBinding({
      cwd,
      vaultRoot: config.vaultPath,
      mode: 'show',
      home,
    }).catch(() => null)

    switch (input.hookEventName) {
      case 'SessionStart': {
        const opened = await ensureOpen()
        response = await handleSessionStart({
          input,
          memory: opened,
          bindingResolution,
          state,
          conversationId,
          cwd,
          home,
        })
        break
      }
      case 'PreInvocation': {
        const opened = await ensureOpen()
        response = await handlePreInvocation({
          input,
          memory: opened,
          bindingResolution,
          state,
          conversationId,
          cwd,
          home,
        })
        break
      }
      case 'PostToolUse':
        response = await handlePostToolUse({
          input,
          config,
          dataRoot,
          bindingResolution,
          state,
          conversationId,
          cwd,
          ensureOpen,
        })
        break
      case 'Stop':
        response = await handleStop({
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
        })
        break
      default:
        response = {}
    }
  } catch (error) {
    if (DEBUG) {
      err.write(`obsidian-mem(ag-hook): ${error?.stack ?? error}\n`)
    }
    response = {}
  } finally {
    try {
      await memory?.flushActivity?.()
      await memory?.services?.close?.()
    } catch {
      // Fail open on cleanup errors.
    }
  }

  out.write(`${JSON.stringify(response)}\n`)
  return response
}

async function readStdin() {
  if (process.stdin.isTTY === true) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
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
    await runHook(await readStdin())
  } catch {
    process.stdout.write('{}\n')
  }
}
