// @ts-check
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'

const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024
const BRIEF_MARKER = '<!-- obsidian-mem:brief '

/**
 * Extract the clean user request text from an Antigravity `USER_INPUT` step body,
 * stripping host wrapper tags and injected/ephemeral metadata sections.
 *
 * @param {unknown} raw - raw `content` string from a `USER_INPUT` transcript step.
 * @returns {string} cleaned user request text, or `''`.
 */
export function extractUserRequest(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const wrapped = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/u)
  if (wrapped) return wrapped[1].trim()

  const stripped = raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gu, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*$/u, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*$/u, '')
    .replace(/<!--\s*obsidian-mem:[\s\S]*?-->/gu, '')
  return stripped.trim()
}

function splitNonEmptyLines(text) {
  const out = []
  for (const line of text.split('\n')) {
    if (line.trim() !== '') out.push(line)
  }
  return out
}

async function readBoundedFile(path, maxBytes = MAX_TRANSCRIPT_BYTES) {
  let stat
  try {
    stat = await fs.lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null
  if (stat.size <= maxBytes) {
    return fs.readFile(path, 'utf8')
  }
  // Bounded tail read so huge long-running logs stay fast and safe in hooks.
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
  const lines = splitNonEmptyLines(fullText)
  for (const [idx, line] of lines.entries()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') {
        const key = Number.isSafeInteger(parsed.step_index) ? parsed.step_index : idx
        byStep.set(key, parsed)
      }
    } catch {
      // Ignore corrupt line in full transcript.
    }
  }
  return byStep
}

/**
 * Parse an Antigravity `transcript.jsonl`, restoring any fields listed in
 * `truncated_fields` from the companion `transcript_full.jsonl` when present.
 *
 * @param {string} transcriptPath - path to compact `transcript.jsonl`.
 * @param {object} [options] - optional bounds or companion full path.
 * @param {string} [options.fullTranscriptPath] - explicit `transcript_full.jsonl` path.
 * @param {number} [options.maxBytes] - maximum bytes read from each file.
 * @returns {Promise<object[]>} ordered array of parsed transcript steps.
 */
export async function readAntigravityTranscript(transcriptPath, options = {}) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return []
  const maxBytes =
    Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : MAX_TRANSCRIPT_BYTES
  const compactText = await readBoundedFile(transcriptPath, maxBytes)
  if (compactText === null) return []

  const compactLines = splitNonEmptyLines(compactText)
  const steps = []
  let needsFull = false

  for (const [idx, line] of compactLines.entries()) {
    try {
      const parsed = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      if (Array.isArray(parsed.truncated_fields) && parsed.truncated_fields.length > 0) {
        needsFull = true
      }
      steps.push({ lineIndex: idx, step: parsed })
    } catch {
      // Tolerate incomplete trailing line while host is writing.
    }
  }

  let fullByStep = null
  if (needsFull && !transcriptPath.endsWith('transcript_full.jsonl')) {
    const companionPath =
      typeof options.fullTranscriptPath === 'string' && options.fullTranscriptPath.trim() !== ''
        ? options.fullTranscriptPath
        : join(dirname(transcriptPath), 'transcript_full.jsonl')
    const fullText = await readBoundedFile(companionPath, maxBytes * 2)
    if (fullText !== null) {
      fullByStep = indexFullLinesByStep(fullText)
    }
  }

  return steps.map(({ lineIndex, step }) => {
    if (
      fullByStep !== null &&
      Array.isArray(step.truncated_fields) &&
      step.truncated_fields.length > 0
    ) {
      const key = Number.isSafeInteger(step.step_index) ? step.step_index : lineIndex
      const fullStep = fullByStep.get(key)
      if (fullStep !== undefined) {
        const merged = { ...step }
        for (const field of step.truncated_fields) {
          if (Object.hasOwn(fullStep, field)) {
            merged[field] = fullStep[field]
          }
        }
        delete merged.truncated_fields
        return merged
      }
    }
    return step
  })
}

function stepIndexOf(step, fallbackIndex) {
  return Number.isSafeInteger(step?.step_index) ? step.step_index : fallbackIndex
}

/**
 * Stable key identifying the newest user turn in a transcript (e.g. `step:3`).
 *
 * @param {object[]} steps - parsed transcript steps.
 * @returns {string|null} deterministic turn key, or `null` when no user turn exists.
 */
export function latestUserTurnKey(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null
  for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
    const step = steps[idx]
    if (step?.type !== 'USER_INPUT') continue
    if (step.source === 'SYSTEM') continue
    const stepIndex = stepIndexOf(step, idx)
    if (Number.isSafeInteger(step?.step_index)) {
      return `step:${stepIndex}`
    }
    const text = extractUserRequest(step.content)
    const digest = createHash('sha256').update(text).digest('hex').slice(0, 12)
    return `idx:${idx}:${digest}`
  }
  return null
}

/**
 * Inspect whether an Antigravity transcript currently contains the injected
 * session brief or whether a later `<CONTEXT_SUMMARY>` compaction wiped it.
 *
 * @param {object[]} steps - parsed transcript steps.
 * @returns {{hasBrief: boolean, compactedAfterBrief: boolean, briefStepIndex: number, compactionStepIndex: number}} brief visibility status.
 */
export function transcriptBriefStatus(steps) {
  let briefStepIndex = -1
  let compactionStepIndex = -1
  if (!Array.isArray(steps)) {
    return {
      hasBrief: false,
      compactedAfterBrief: false,
      briefStepIndex,
      compactionStepIndex,
    }
  }
  for (const [idx, step] of steps.entries()) {
    const stepIdx = stepIndexOf(step, idx)
    const content = typeof step?.content === 'string' ? step.content : ''
    if (content.includes('<CONTEXT_SUMMARY>')) {
      compactionStepIndex = stepIdx
    }
    if (content.includes(BRIEF_MARKER)) {
      briefStepIndex = stepIdx
    }
  }
  const hasBrief = briefStepIndex >= 0 && briefStepIndex > compactionStepIndex
  const compactedAfterBrief = compactionStepIndex > briefStepIndex
  return {
    hasBrief,
    compactedAfterBrief,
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
 * Project Antigravity transcript steps into a DSH root session shape plus
 * completed `turn/end` events ready for `lib/capture.js#enqueueTurn`.
 *
 * @param {object} input - projection inputs.
 * @param {string} input.conversationId - Antigravity conversation id.
 * @param {string} input.cwd - bound workspace directory.
 * @param {object[]} input.steps - ordered Antigravity transcript steps.
 * @param {number} [input.afterStepIndex] - optional floor skipping older turns whose final step `<= afterStepIndex`.
 * @param {boolean} [input.forceCompleteLastTurn] - treat latest turn as completed (e.g. `Stop` hook `NO_TOOL_CALL`).
 * @param {string|null} [input.routeModel] - optional host model identifier.
 * @returns {{session: object, turnEnds: object[], highestStepIndex: number}} DSH-compatible session and turn-end events.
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
    events.push({
      seq: startSeq,
      type: 'turn/start',
      data: { turn: turnGroup.turn },
    })
    events.push({
      seq: startSeq + 1,
      type: 'user/message',
      data: {
        turn: turnGroup.turn,
        source: { kind: 'user' },
        content: [{ type: 'text', text: turnGroup.userText }],
      },
    })

    let maxAssignedSeq = startSeq + 1
    for (const { step, stepIdx } of turnGroup.steps) {
      if (step?.type !== 'PLANNER_RESPONSE') continue
      const baseSeq = (stepIdx + 1) * 100
      const toolCalls = extractToolCalls(step)
      const text = typeof step.content === 'string' ? step.content.trim() : ''

      if (toolCalls.length > 0) {
        const msgContent = []
        if (text !== '') msgContent.push({ type: 'text', text })
        for (const call of toolCalls) {
          msgContent.push({ type: 'tool-call', id: call.id, name: call.name })
        }
        maxAssignedSeq = baseSeq
        events.push({
          seq: baseSeq,
          type: 'assistant/message',
          data: {
            turn: turnGroup.turn,
            message: { role: 'assistant', content: msgContent },
          },
        })
        let sub = 1
        for (const call of toolCalls) {
          const callId = `${stepIdx}:${call.id}:${sub}`
          events.push({
            seq: baseSeq + sub,
            type: 'tool/call',
            data: { turn: turnGroup.turn, callId, name: call.name },
          })
          events.push({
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
          })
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
            message: {
              role: 'assistant',
              content: [{ type: 'text', text }],
            },
          },
        })
      }
    }

    const endSeq = Math.max(maxAssignedSeq + 1, (turnGroup.endStepIndex + 1) * 100 + 99)
    const turnEndEvent = {
      seq: endSeq,
      type: 'turn/end',
      data: {
        turn: turnGroup.turn,
        reason: { kind: 'completed' },
      },
    }
    events.push(turnEndEvent)
    turnEnds.push(turnEndEvent)
  }

  const session = {
    header: {
      id: conversationId,
      cwd,
    },
    events,
    snapshotEvents(from = 0, to = Infinity) {
      return events.filter((event) => event.seq >= from && event.seq < to)
    },
    requestContext() {
      if (typeof routeModel === 'string' && routeModel.trim() !== '') {
        return { provider: 'antigravity', model: routeModel.trim() }
      }
      return null
    },
  }

  return { session, turnEnds, highestStepIndex }
}
