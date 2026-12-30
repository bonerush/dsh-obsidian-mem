// @ts-check
import { blood } from './blood.js'

export const FAILURE_KINDS = Object.freeze([
  'directory-not-found',
  'host-unresolvable',
  'not-found',
  'permission-denied',
  'not-a-repo',
  'command-not-found',
  'nonzero-exit',
  'traceback',
  'tool-error',
  'unknown',
])

export const HARD_STREAK_THRESHOLD = 3
export const SOFT_STREAK_THRESHOLD = 2
const QUERY_ALIASES = Object.freeze({
  'not-found': 'ENOENT 找不到文件',
  'directory-not-found': 'ENOTDIR 目录',
  'permission-denied': 'EACCES EPERM 权限',
  'host-unresolvable': 'DNS hostname 解析',
  'not-a-repo': 'git repository 仓库',
  'command-not-found': 'command module 命令',
  'nonzero-exit': 'exit status 退出码',
  traceback: 'Traceback 异常',
  'tool-error': 'ToolCallError 工具错误',
  unknown: '',
})

export const MAX_SCAN_CHARS = 8000
const MAX_TRACKED_CALLS = 256

/** @param {object} data @returns {object|null} */
export function toolResultMessage(data) {
  const message = data?.message
  if (message && typeof message === 'object') {
    const nested = Array.isArray(message.content)
      ? message.content.find((part) => part?.type === 'tool-result')
      : null
    if (nested) return { ...nested, source: message.source }
    if (
      Array.isArray(message.content) ||
      message.role === 'tool' ||
      typeof message.isError === 'boolean' ||
      typeof message.toolCallId === 'string'
    )
      return message
  }
  return data?.error != null ? {} : null
}

/** @param {object} data @returns {string} */
export function failureKind(data) {
  return kindOf(textOf(toolResultMessage(data))) ?? 'unknown'
}

function safeToolName(name) {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/u.test(name)
    ? name
    : 'unknown'
}

function remember(map, key, value) {
  map.set(key, value)
  if (map.size > MAX_TRACKED_CALLS) map.delete(map.keys().next().value)
}

/** @type {ReadonlyArray<readonly [string, RegExp]>} */
const KIND_PATTERNS = Object.freeze([
  [
    'host-unresolvable',
    /resolves to a non-public IP address|Name or service not known|nodename nor servname|Could not resolve host/iu,
  ],
  ['not-a-repo', /not a git repository/iu],
  ['permission-denied', /\bEACCES\b|\bEPERM\b|Permission denied/iu],
  ['directory-not-found', /\bENOTDIR\b/iu],
  ['not-found', /\bENOENT\b|No such file or directory/iu],
  [
    'command-not-found',
    /command not found|Cannot find module|ModuleNotFoundError|\bcommand not recognized\b/iu,
  ],
  ['nonzero-exit', /exit code [1-9]\d*|exited with (?:code|status) [1-9]\d*|returned non-zero/iu],
  ['tool-error', /ToolCallError|npm ERR!/u],
  ['traceback', /Traceback \(most recent call last\)|(?:^|\s)[A-Z][A-Za-z]*(?:Error|Exception):/mu],
  ['unknown', /\bE[A-Z]{3,}\b/u],
])

// says `ENOENT`.
const SOFT_CAPABLE_TOOLS = Object.freeze([
  'bash',
  'shell',
  'exec',
  'run_code',
  'run-code',
  'code',
  'web_fetch',
  'web_fetch_batch',
  'fetch',
  'curl',
])

function softCapable(name) {
  const folded = String(name ?? '').toLowerCase()
  return SOFT_CAPABLE_TOOLS.includes(folded)
}

/** @param {{message?: object, error?: unknown}} data @param {string} [name] @returns {'ok'|'hard'|'soft'} */
export function classifyResult(data, name = '') {
  const message = toolResultMessage(data)
  if (data?.error != null) return 'hard'
  if (message === null) return 'ok'
  if (message.isError === true) return 'hard'
  if (!softCapable(name)) return 'ok'
  const text = textOf(message)
  if (text === '') return 'ok'
  return kindOf(text) === null ? 'ok' : 'soft'
}

/** Keep a memory refusal visible to its caller but out of failure recall
 * and automatic evidence. Never send tool output across the boundary.
 * @param {object} data @param {string} name
 */
export function projectResult(data, name) {
  const grade = classifyResult(data, name)
  if (grade !== 'hard') return grade
  const message = toolResultMessage(data)
  const category = data?.error?.code
  const prefix = (s) => (typeof s === 'string' ? /^\s*([a-z-]{2,40}):/u.exec(s)?.[1] : null)
  const reason =
    prefix(textOf(message)) ??
    prefix(data?.error?.message) ??
    (typeof category === 'string' && /^[a-z-]{2,40}$/u.test(category) ? category : null)
  return reason && blood('refusal', { name: safeToolName(name || data?.name), reason })
    ? 'refused'
    : grade
}

/** @param {string} text @returns {string|null} */
export function kindOf(text) {
  if (typeof text !== 'string' || text === '') return null
  const scanned =
    text.length > MAX_SCAN_CHARS * 2
      ? text.slice(0, MAX_SCAN_CHARS) + text.slice(-MAX_SCAN_CHARS)
      : text
  for (const [kind, pattern] of KIND_PATTERNS) {
    if (pattern.test(scanned)) return kind
  }
  return null
}

export class FailureStreak {
  constructor() {
    /** @type {Map<string, string>} callId → tool name, from `tool/call`. */
    this.names = new Map()
    /** @type {number} consecutive hard failures. */
    this.hard = 0
    /** @type {number} soft failures seen in the current step. */
    this.soft = 0
    /** @type {number|null} the step the soft counter belongs to. */
    this.softStep = null
    this.softTurn = null
    this.nestedRoots = new Map()
    /** @type {Set<string>} tool names seen in the current run. */
    this.tools = new Set()
    /** @type {Set<string>} error kinds seen in the current run. */
    this.kinds = new Set()
    /** @type {boolean} whether a run is already being reported. */
    this.triggered = false
  }
  /** @param {object} event @returns {void} */
  observe(event) {
    if (event?.type === 'tool/call') {
      const callId = event.data?.callId
      const name = event.data?.name
      if (typeof callId === 'string') remember(this.names, callId, safeToolName(name))
      return
    }
    const nested = event?.type === 'tool/ptc-dispatch'
    if (!nested && event?.type !== 'tool/result') return
    const data = nested ? { ...event.data, message: event.data } : event.data
    const message = toolResultMessage(data) ?? {}
    const callId = message.toolCallId ?? message.source?.callId
    if (!nested && typeof callId === 'string') {
      const wrapper = this.nestedRoots.get(callId)
      this.nestedRoots.delete(callId)
      if (wrapper) {
        this.names.delete(callId)
        return
      }
    }
    const name = safeToolName(
      (typeof callId === 'string' ? this.names.get(callId) : undefined) ??
        (typeof event.data?.name === 'string' ? event.data.name : undefined) ??
        'unknown',
    )
    if (typeof callId === 'string') this.names.delete(callId)
    const classed = projectResult(data, name)
    if (nested && typeof data.rootCallId === 'string') {
      remember(
        this.nestedRoots,
        data.rootCallId,
        this.nestedRoots.get(data.rootCallId) === true || classed !== 'ok',
      )
    }
    if (classed === 'refused') return
    const step = Number.isSafeInteger(event.data?.step)
      ? event.data.step
      : Number.isSafeInteger(event.step)
        ? event.step
        : null
    const turn = Number.isSafeInteger(data?.turn) ? data.turn : null
    const next = blood('failure', {
      grade: classed,
      hard: this.hard,
      soft: this.soft,
      same: turn === this.softTurn && step === this.softStep,
      step: step !== null,
      reset: softCapable(name) || this.tools.has(name),
    })
    if (next.clear) return this.reset()
    this.softTurn = turn
    this.softStep = step
    this.hard = next.hard
    this.soft = next.soft
    if (!next.record) return
    this.tools.add(name)
    this.kinds.add(kindOf(textOf(message)) ?? 'unknown')
  }
  /** @returns {{hard: number, soft: number, tools: string[], kinds: string[]}|null} */
  consume() {
    if (this.triggered) return null
    const earned = this.hard >= HARD_STREAK_THRESHOLD || this.soft >= SOFT_STREAK_THRESHOLD
    if (!earned) return null
    if (this.tools.size === 0 && this.kinds.size === 0) return null
    this.triggered = true
    return {
      hard: this.hard,
      soft: this.soft,
      tools: [...this.tools].sort(),
      kinds: [...this.kinds].sort(),
    }
  }
  reset() {
    this.hard = 0
    this.soft = 0
    this.softStep = null
    this.softTurn = null
    this.tools.clear()
    this.kinds.clear()
    this.triggered = false
  }
}

/** @param {{tools?: string[], kinds?: string[]}} run @returns {string|null} */
export function queryForFailure(run) {
  const tools = Array.isArray(run?.tools)
    ? run.tools
        .map(safeToolName)
        .filter((name) => name !== 'unknown' || run.tools.includes('unknown'))
    : []
  const kinds = Array.isArray(run?.kinds)
    ? run.kinds.filter((kind) => FAILURE_KINDS.includes(kind))
    : []
  const pick = (values, limit) =>
    [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))]
      .sort((a, b) => b.length - a.length || a.localeCompare(b))
      .slice(0, limit)
  const selected = pick(kinds, 2)
  const tokens = [
    ...selected.flatMap((kind) => [QUERY_ALIASES[kind], kind]).filter(Boolean),
    ...pick(tools, 3),
  ]
  if (tokens.length === 0) return null
  return tokens.join(' ')
}

function textOf(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  let head = ''
  let tail = ''
  for (const part of content) {
    if (part !== null && typeof part === 'object' && typeof part.text === 'string') {
      if (head.length < MAX_SCAN_CHARS)
        head = (head + '\n' + part.text.slice(0, MAX_SCAN_CHARS - head.length)).slice(
          0,
          MAX_SCAN_CHARS,
        )
      tail = (tail + '\n' + part.text.slice(-MAX_SCAN_CHARS)).slice(-MAX_SCAN_CHARS)
    }
  }
  return head + '\n' + tail
}
