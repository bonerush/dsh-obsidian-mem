// @ts-check

export const EVENT_NAMES = Object.freeze([
  'capture',
  'distill',
  'index',
  'bind',
  'job',
  'transaction',
  'brief',
  'skill',
  'search',
  'recall',
  'curation',
  'tool',
])

const EVENT_SET = new Set(EVENT_NAMES)
const TOKEN = /^[a-z][a-z0-9-]*$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/
const FIELDS = Object.freeze({
  projectId: (value) => typeof value === 'string' && value.length <= 80 && IDENTIFIER.test(value),
  txId: (value) => typeof value === 'string' && value.length <= 80 && IDENTIFIER.test(value),
  jobId: (value) => typeof value === 'string' && value.length <= 80 && IDENTIFIER.test(value),
  outcome: (value) => typeof value === 'string' && value.length <= 40 && TOKEN.test(value),
  code: (value) => typeof value === 'string' && value.length <= 60 && TOKEN.test(value),
  attempts: (value) => Number.isInteger(value) && value >= 0,
  ms: (value) => Number.isInteger(value) && value >= 0,
  hits: (value) => Number.isInteger(value) && value >= 0,
  chars: (value) => Number.isInteger(value) && value >= 0,
  accepted: (value) => Number.isInteger(value) && value >= 0,
  injected: (value) => Number.isInteger(value) && value >= 0,
  engine: (value) => typeof value === 'string' && value.length <= 20 && TOKEN.test(value),
  denseCandidates: (value) => Number.isInteger(value) && value >= 0,
  embedMs: (value) => Number.isInteger(value) && value >= 0,
  fallback: (value) => typeof value === 'string' && value.length <= 60 && TOKEN.test(value),
  egress: (value) => typeof value === 'string' && value.length <= 20 && TOKEN.test(value),
  tool: (value) =>
    typeof value === 'string' && value.length <= 40 && /^[a-z][a-z0-9_-]*$/u.test(value),
  coverage: (value) =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 200 &&
    /^[a-z-]+:\d+\/\d+(,[a-z-]+:\d+\/\d+)*$/u.test(value),
})

export const DIAGNOSTIC_FIELDS = Object.freeze(Object.keys(FIELDS))

/**
 * @param {object} [options]
 * @param {{info?: Function}} [options.logger]
 * @param {number} [options.capacity]
 * @param {() => Date} [options.now]
 * @param {{record?: Function}|null} [options.sink]
 * @returns {{event: Function, snapshot: Function, size: Function}}
 */
export function createDiagnostics({
  logger,
  capacity = 200,
  now = () => new Date(),
  sink = null,
} = {}) {
  const limit = Number.isInteger(capacity) && capacity > 0 ? capacity : 200
  const events = []
  let sequence = 0
  let dropped = 0
  const stamp = () => {
    try {
      return now().toISOString()
    } catch {
      return new Date().toISOString()
    }
  }
  const sanitise = (fields) => {
    const record = {}
    if (fields === null || typeof fields !== 'object') return record
    for (const [name, check] of Object.entries(FIELDS)) {
      let value
      try {
        value = fields[name]
      } catch {
        continue
      }
      if (value !== undefined && check(value)) record[name] = value
    }
    return record
  }
  return {
    /** @param {string} name @param {object} [fields] @returns {void} */
    event(name, fields) {
      try {
        if (!EVENT_SET.has(name)) return
        sequence += 1
        const record = { seq: sequence, at: stamp(), event: name, ...sanitise(fields) }
        events.push(record)
        if (events.length > limit) {
          events.shift()
          dropped += 1
        }
        try {
          if (typeof sink?.record === 'function') sink.record(record)
        } catch {
          // The disk view is advisory; the in-process ring remains available.
        }
        if (process.env.DSH_OBSIDIAN_MEM_DEBUG === '1' && typeof logger?.info === 'function') {
          logger.info(JSON.stringify(record))
        }
      } catch {
        // A diagnostic is never allowed to change an outcome.
      }
    },
    /** @returns {{window: object, events: object[]}} */
    snapshot() {
      return {
        window: {
          capacity: limit,
          size: events.length,
          oldestSeq: events.length === 0 ? null : events[0].seq,
          newestSeq: events.length === 0 ? null : events[events.length - 1].seq,
          dropped,
        },
        events: events.map((record) => ({ ...record })),
      }
    },
    /** @returns {number} */
    size() {
      return events.length
    },
  }
}

/** @param {{event?: Function}|null|undefined} diagnostics @param {string} name @param {object} [fields] @returns {void} */
export function recordDiagnostic(diagnostics, name, fields) {
  try {
    const event = diagnostics?.event
    if (typeof event === 'function') event.call(diagnostics, name, fields)
  } catch {
    // See above: diagnostics never change an outcome.
  }
}
