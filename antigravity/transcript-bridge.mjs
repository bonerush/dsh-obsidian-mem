// @ts-check
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024
const BRIEF_MARKER = '<!-- obsidian-mem:brief '

/** Extract clean user request text from a `USER_INPUT` step body, stripping host tags. */
export function extractUserRequest(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const wrapped = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u)
  if (wrapped) return wrapped[1].trim()
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gu, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/u, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/u, '')
    .replace(/<!--\s*obsidian-mem:[\s\S]*?-->/gu, '')
    .trim()
}

const splitNonEmptyLines = (text) => text.split('\n').filter((line) => line.trim() !== '')
const stepIndexOf = (step, fallback) =>
  Number.isSafeInteger(step?.step_index) ? step.step_index : fallback

async function readBoundedFile(path, maxBytes = MAX_TRANSCRIPT_BYTES) {
  let stat
  try {
    stat = await fs.lstat(path)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return null
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null
  if (stat.size <= maxBytes) return fs.readFile(path, 'utf8')
  const handle = await fs.open(path, 'r')
  try {
    const start = Math.max(0, stat.size - maxBytes)
    const buffer = Buffer.alloc(stat.size - start)
    await handle.read(buffer, 0, buffer.length, start)
    const text = buffer.toString('utf8')
    const firstNewline = start > 0 ? text.indexOf('\n') : -1
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } finally {
    await handle.close()
  }
}

function indexFullLinesByStep(fullText) {
  const byStep = new Map()
  for (const [idx, line] of splitNonEmptyLines(fullText).entries()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object')
        byStep.set(stepIndexOf(parsed, idx), parsed)
    } catch {
      // Ignore corrupt lines.
    }
  }
  return byStep
}

/**
 * Parse an Antigravity `transcript.jsonl`, restoring `truncated_fields` from `transcript_full.jsonl`.
 *
 * @param {string} transcriptPath
 * @param {{ fullTranscriptPath?: string, maxBytes?: number }} [options]
 * @returns {Promise<object[]>}
 */
export async function readAntigravityTranscript(transcriptPath, options = {}) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return []
  const maxBytes =
    Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : MAX_TRANSCRIPT_BYTES
  const compactText = await readBoundedFile(transcriptPath, maxBytes)
  if (compactText === null) return []

  const steps = []
  let needsFull = false
  for (const [idx, line] of splitNonEmptyLines(compactText).entries()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      if (Array.isArray(parsed.truncated_fields) && parsed.truncated_fields.length > 0)
        needsFull = true
      steps.push({ lineIndex: idx, step: parsed })
    } catch {
      // Tolerate trailing incomplete lines.
    }
  }

  let fullByStep = null
  if (needsFull && !transcriptPath.endsWith('transcript_full.jsonl')) {
    const companionPath =
      typeof options.fullTranscriptPath === 'string' && options.fullTranscriptPath.trim() !== ''
        ? options.fullTranscriptPath
        : join(dirname(transcriptPath), 'transcript_full.jsonl')
    const fullText = await readBoundedFile(companionPath, maxBytes * 2)
    if (fullText !== null) fullByStep = indexFullLinesByStep(fullText)
  }

  return steps.map(({ lineIndex, step }) => {
    if (
      fullByStep !== null &&
      Array.isArray(step.truncated_fields) &&
      step.truncated_fields.length > 0
    ) {
      const fullStep = fullByStep.get(stepIndexOf(step, lineIndex))
      if (fullStep !== undefined) {
        const merged = { ...step }
        for (const field of step.truncated_fields)
          if (Object.hasOwn(fullStep, field)) merged[field] = fullStep[field]
        delete merged.truncated_fields
        return merged
      }
    }
    return step
  })
}

/** Stable key identifying the newest user turn in a transcript. */
export function latestUserTurnKey(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null
  for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
    const step = steps[idx]
    if (step?.type !== 'USER_INPUT' || step.source === 'SYSTEM') continue
    if (Number.isSafeInteger(step?.step_index)) return `step:${step.step_index}`
    const digest = createHash('sha256')
      .update(extractUserRequest(step.content))
      .digest('hex')
      .slice(0, 12)
    return `idx:${idx}:${digest}`
  }
  return null
}

/**
 * Inspect whether an Antigravity transcript carries an uncompacted injected brief.
 *
 * @param {object[]} steps
 * @returns {{hasBrief: boolean, compactedAfterBrief: boolean, briefStepIndex: number, compactionStepIndex: number}}
 */
export function transcriptBriefStatus(steps) {
  let briefStepIndex = -1
  let compactionStepIndex = -1
  if (!Array.isArray(steps))
    return { hasBrief: false, compactedAfterBrief: false, briefStepIndex, compactionStepIndex }
  for (const [idx, step] of steps.entries()) {
    const stepIdx = stepIndexOf(step, idx)
    const content = typeof step?.content === 'string' ? step.content : ''
    if (content.includes('<CONTEXT_SUMMARY>')) compactionStepIndex = stepIdx
    if (content.includes(BRIEF_MARKER)) briefStepIndex = stepIdx
  }
  return {
    hasBrief: briefStepIndex >= 0 && briefStepIndex > compactionStepIndex,
    compactedAfterBrief: compactionStepIndex > briefStepIndex,
    briefStepIndex,
    compactionStepIndex,
  }
}

function extractToolCalls(step) {
  if (!Array.isArray(step?.tool_calls)) return []
  return step.tool_calls
    .filter((tc) => tc !== null && typeof tc === 'object' && typeof tc.name === 'string')
    .map((tc, index) => ({
      id: typeof tc.id === 'string' && tc.id !== '' ? tc.id : `call-${index}`,
      name: tc.name,
    }))
}

/**
 * Project Antigravity transcript steps into a DSH root session shape plus `turn/end` events.
 *
 * @param {{ conversationId: string, cwd: string, steps: object[], afterStepIndex?: number, forceCompleteLastTurn?: boolean, routeModel?: string|null }} input
 * @returns {{session: object, turnEnds: object[], highestStepIndex: number}}
 */
export function toDshSession({
  conversationId,
  cwd,
  steps,
  afterStepIndex = -1,
  forceCompleteLastTurn = false,
  routeModel = null,
}) {
  const ordered = Array.isArray(steps) ? steps : []
  const rawTurns = []
  let current = null

  for (const [idx, step] of ordered.entries()) {
    const stepIdx = stepIndexOf(step, idx)
    if (step?.type === 'USER_INPUT' && step?.source !== 'SYSTEM') {
      const userText = extractUserRequest(step.content)
      if (userText !== '') {
        current = {
          turn: rawTurns.length + 1,
          startStepIndex: stepIdx,
          endStepIndex: stepIdx,
          userText,
          steps: [],
        }
        rawTurns.push(current)
        continue
      }
    }
    if (current !== null) {
      current.endStepIndex = Math.max(current.endStepIndex, stepIdx)
      current.steps.push({ step, stepIdx })
    }
  }

  /** @type {any[]} */
  const events = []
  const turnEnds = []
  let highestStepIndex = -1

  for (const [turnOffset, turnGroup] of rawTurns.entries()) {
    highestStepIndex = Math.max(highestStepIndex, turnGroup.endStepIndex)
    if (turnGroup.endStepIndex <= afterStepIndex) continue

    const isLastTurn = turnOffset === rawTurns.length - 1
    const lastModelStep =
      [...turnGroup.steps].reverse().find(({ step }) => step?.type === 'PLANNER_RESPONSE') ?? null
    const completed =
      (lastModelStep !== null &&
        lastModelStep.step?.status === 'DONE' &&
        extractToolCalls(lastModelStep.step).length === 0) ||
      (isLastTurn && forceCompleteLastTurn && turnGroup.steps.length > 0)
    if (!completed) continue

    const startSeq = (turnGroup.startStepIndex + 1) * 100
    events.push(
      { seq: startSeq, type: 'turn/start', data: { turn: turnGroup.turn } },
      {
        seq: startSeq + 1,
        type: 'user/message',
        data: {
          turn: turnGroup.turn,
          source: { kind: 'user' },
          content: [{ type: 'text', text: turnGroup.userText }],
        },
      },
    )

    let maxAssignedSeq = startSeq + 1
    for (const { step, stepIdx } of turnGroup.steps) {
      if (step?.type !== 'PLANNER_RESPONSE') continue
      const baseSeq = (stepIdx + 1) * 100
      const toolCalls = extractToolCalls(step)
      const text = typeof step.content === 'string' ? step.content.trim() : ''

      if (toolCalls.length > 0) {
        const msgContent = /** @type {any[]} */ (text !== '' ? [{ type: 'text', text }] : [])
        for (const call of toolCalls)
          msgContent.push({ type: 'tool-call', id: call.id, name: call.name })
        maxAssignedSeq = baseSeq
        events.push({
          seq: baseSeq,
          type: 'assistant/message',
          data: { turn: turnGroup.turn, message: { role: 'assistant', content: msgContent } },
        })
        let sub = 1
        for (const call of toolCalls) {
          const callId = `${stepIdx}:${call.id}:${sub}`
          events.push(
            {
              seq: baseSeq + sub,
              type: 'tool/call',
              data: { turn: turnGroup.turn, callId, name: call.name },
            },
            {
              seq: baseSeq + sub + 1,
              type: 'tool/result',
              data: {
                turn: turnGroup.turn,
                name: call.name,
                message: {
                  role: 'tool',
                  toolCallId: callId,
                  isError: step.status === 'ERROR',
                  content: [],
                },
              },
            },
          )
          maxAssignedSeq = baseSeq + sub + 1
          sub += 2
        }
      } else if (text !== '') {
        maxAssignedSeq = baseSeq
        events.push({
          seq: baseSeq,
          type: 'assistant/message',
          data: {
            turn: turnGroup.turn,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
          },
        })
      }
    }

    const endSeq = Math.max(maxAssignedSeq + 1, (turnGroup.endStepIndex + 1) * 100 + 99)
    const turnEndEvent = {
      seq: endSeq,
      type: 'turn/end',
      data: { turn: turnGroup.turn, reason: { kind: 'completed' } },
    }
    events.push(turnEndEvent)
    turnEnds.push(turnEndEvent)
  }

  const session = {
    header: { id: conversationId, cwd },
    events,
    snapshotEvents: (from = 0, to = Infinity) =>
      events.filter((event) => event.seq >= from && event.seq < to),
    requestContext() {
      return typeof routeModel === 'string' && routeModel.trim() !== ''
        ? { provider: 'antigravity', model: routeModel.trim() }
        : null
    },
  }
  return { session, turnEnds, highestStepIndex }
}
