import {
  CURATION_PROPOSAL_CODES,
  CURATION_STATE_CODES,
  CURATION_TRUNCATION_REASONS,
  CURATION_VIEW_CODES,
} from './curation-codes.js'
import { EVENT_NAMES } from './debug.js'
import { BIND_HINT_REASONS } from './init-hint.js'

const EVENTS = new Set(EVENT_NAMES)
const OUTCOMES = Object.freeze({
  capture: new Set([
    'captured',
    'skipped-unbound',
    'auto-capture-off',
    'not-turn-end',
    'not-root-session',
    'no-session-id',
    'no-project-id',
    'no-end-seq',
    'no-user-messages',
    'no-segments',
    'already-processed',
  ]),
  distill: new Set([
    'deferred',
    'no-memory',
    'dry-run',
    'duplicate',
    'duplicate-check-failed',
    'review',
    'applied',
  ]),
  index: new Set(['open-failed', 'refresh-failed', 'none', 'refreshed']),
  bind: new Set(['refused']),
  job: new Set([
    'retry-refused',
    'retry-missing',
    'retried',
    'deferred',
    'completed',
    'failed',
    'retry',
  ]),
  transaction: new Set(['committed', 'refused']),
  brief: new Set(['none', 'hint-only', 'injected']),
  skill: new Set(['synced', 'unchanged', 'failed']),
  recall: new Set([
    'fired',
    'no-query',
    'no-hits',
    'below-floor',
    'near-miss',
    'all-seen',
    'budget',
    'aborted',
    'search-failed',
  ]),
  search: new Set(['ok', 'failed']),
  curation: new Set([
    'listed',
    'scanned',
    'skipped',
    'failed',
    'brief-fallback',
    'changed-path-dropped',
    'auto-reviewed',
  ]),
})

const CURATION_CODES = new Set([
  ...CURATION_TRUNCATION_REASONS,
  ...CURATION_STATE_CODES,
  ...CURATION_PROPOSAL_CODES,
  ...CURATION_VIEW_CODES,
  'not-bound',
])
const CODES = new Set([
  'no-binding',
  'no-route',
  'no-pointer',
  'vault-cloud-managed',
  'unsafe-path',
  'recovery-required',
  'job-corrupt',
  'schema',
  'evidence',
  'bind-hint',
  'vault',
  'not-bound',
  ...BIND_HINT_REASONS,
  ...CURATION_CODES,
])
const COUNTS = ['attempts', 'ms', 'hits', 'chars']
const EVENT_KEYS = new Set([
  'seq',
  'at',
  'event',
  'outcome',
  'code',
  'attempts',
  'ms',
  'hits',
  'chars',
  'project',
  'job',
  'transaction',
])
const BOOL_CONFIG_KEYS = ['enabled', 'autoCapture', 'injectBrief', 'dryRun']
const CONFIG_KEYS = new Set([...BOOL_CONFIG_KEYS, 'indexBackend'])
const ALIAS_KEYS = Object.freeze({ projectId: 'project', jobId: 'job', txId: 'transaction' })
const ALIAS_PREFIXES = Object.freeze({ project: 'p', job: 'j', transaction: 't' })

/** Per-run alias tables keeping raw project/job/tx identifiers off disk. */
export const createAliases = () => ({ project: new Map(), job: new Map(), transaction: new Map() })

function validTime(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const date = new Date(value)
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value
}

const validCount = (v) => Number.isSafeInteger(v) && v >= 0

function aliasFor(aliases, kind, raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 80) return null
  const map = aliases?.[kind]
  if (!(map instanceof Map)) return null
  if (!map.has(raw)) map.set(raw, `${ALIAS_PREFIXES[kind]}${map.size + 1}`)
  return map.get(raw)
}

function validBaseEvent(source) {
  return (
    source !== null &&
    typeof source === 'object' &&
    EVENTS.has(source.event) &&
    validCount(source.seq) &&
    source.seq > 0 &&
    validTime(source.at)
  )
}

/** Project a ring diagnostic event into the closed, alias-scrubbed disk schema. */
export function encodeDiagnosticEvent(source, aliases) {
  try {
    if (!validBaseEvent(source)) return null
    const event = { seq: source.seq, at: source.at, event: source.event }
    if (source.outcome !== undefined) {
      event.outcome = OUTCOMES[source.event]?.has(source.outcome) ? source.outcome : 'other'
    }
    if (source.code !== undefined) event.code = CODES.has(source.code) ? source.code : 'other'
    for (const k of COUNTS) if (validCount(source[k])) event[k] = source[k]
    for (const [rawKey, safeKey] of Object.entries(ALIAS_KEYS)) {
      const alias = aliasFor(aliases, safeKey, source[rawKey])
      if (alias !== null) event[safeKey] = alias
    }
    return event
  } catch {
    return null
  }
}

/** Strictly decode a persisted diagnostic event without forwarding unknown fields. */
export function decodeDiagnosticEvent(source) {
  if (!validBaseEvent(source) || Array.isArray(source)) return null
  if (Object.keys(source).some((k) => !EVENT_KEYS.has(k))) return null
  const event = { seq: source.seq, at: source.at, event: source.event }
  if (source.outcome !== undefined) {
    if (source.outcome !== 'other' && !OUTCOMES[source.event]?.has(source.outcome)) return null
    event.outcome = source.outcome
  }
  if (source.code !== undefined) {
    if (source.code !== 'other' && !CODES.has(source.code)) return null
    event.code = source.code
  }
  for (const k of COUNTS) {
    if (source[k] === undefined) continue
    if (!validCount(source[k])) return null
    event[k] = source[k]
  }
  for (const [kind, prefix] of Object.entries(ALIAS_PREFIXES)) {
    if (source[kind] === undefined) continue
    if (
      typeof source[kind] !== 'string' ||
      !new RegExp(`^${prefix}[1-9][0-9]*$`).test(source[kind])
    ) {
      return null
    }
    event[kind] = source[kind]
  }
  return event
}

/** Project safe non-identifying configuration flags for diagnostic headers. */
export const safeConfigSummary = (config) => ({
  enabled: config?.enabled === true,
  autoCapture: config?.autoCapture === true,
  injectBrief: config?.injectBrief === true,
  indexBackend: ['auto', 'sqlite', 'scan'].includes(config?.indexBackend)
    ? config.indexBackend
    : 'unavailable',
  dryRun: config?.distill?.dryRun === true,
})

/** Strictly decode a persisted config summary object. */
export function decodeDiagnosticConfig(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  const keys = Object.keys(source)
  if (keys.length !== CONFIG_KEYS.size || keys.some((k) => !CONFIG_KEYS.has(k))) return null
  if (BOOL_CONFIG_KEYS.some((k) => typeof source[k] !== 'boolean')) return null
  if (!['auto', 'sqlite', 'scan', 'unavailable'].includes(source.indexBackend)) return null
  return {
    enabled: source.enabled,
    autoCapture: source.autoCapture,
    injectBrief: source.injectBrief,
    indexBackend: source.indexBackend,
    dryRun: source.dryRun,
  }
}
