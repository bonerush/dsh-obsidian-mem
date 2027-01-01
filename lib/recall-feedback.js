// @ts-check
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

import { blood } from './blood.js'
import { lstatOrNull } from './fs-atomic.js'
import { acquirePrivateLock, readPrivateJson, writePrivateJsonAtomic } from './private-state.js'
import { sha256Hex } from './routing.js'

const maxBytes = 64 * 1024
const DAY = 86400000
const LIMIT = 256
const DIGEST = /^[a-f0-9]{64}$/u
const count = (n) => Number.isSafeInteger(n) && n >= 0
const declarations = Object.freeze({
  decision: 'decisions',
  preference: 'preferences',
  convention: 'conventions',
})
const strength = (row, now, credit = false) =>
  blood('recovery_strength', {
    days: row ? Math.max(0, now - row.at) / DAY : 0,
    strength: row?.strength ?? 0,
    credit,
  })

// An 8 KiB append-only Bloom filter remembers credited session/version
// pairs even after eviction. A collision can only decline new credit.
function novel(state, key) {
  const bits = Buffer.from(state.seen, 'base64')
  const hash = Buffer.from(sha256Hex(key), 'hex')
  let fresh = false
  for (let offset = 0; offset < 8; offset += 2) {
    const index = hash.readUInt16LE(offset)
    const mask = 1 << (index % 8)
    if (!(bits[index >> 3] & mask)) fresh = true
    bits[index >> 3] |= mask
  }
  if (fresh) state.seen = bits.toString('base64')
  return fresh
}

function empty({ owner, generation }, clearedAt = null) {
  return {
    schema: 1,
    owner,
    generation,
    reset: sha256Hex(randomUUID()),
    clearedAt,
    exposures: 0,
    ambiguousRecoveries: 0,
    associations: 0,
    seen: Buffer.alloc(8192).toString('base64'),
    rows: [],
  }
}

async function safe({ root, path }) {
  for (const part of [root, dirname(path), path]) {
    const info = await lstatOrNull(part)
    if (!info) return false
    if (
      (part === path ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) ||
      (process.getuid &&
        (info.uid !== process.getuid() || info.mode & (part === root ? 0o022 : 0o077)))
    )
      throw new Error('unsafe-feedback')
    if (part === path)
      return [info.dev, info.ino, info.birthtimeMs, info.ctimeMs, info.size].join('/')
  }
}

async function load(scope, now) {
  if (!(await safe(scope))) return empty(scope)
  const { checksum, ...state } = await readPrivateJson(scope.path, { root: scope.root, maxBytes })
  if (
    state.schema !== 1 ||
    state.owner !== scope.owner ||
    checksum !== sha256Hex(JSON.stringify(state)) ||
    !count(state.generation) ||
    !DIGEST.test(state.reset) ||
    (state.clearedAt !== null && !count(state.clearedAt)) ||
    ![state.exposures, state.ambiguousRecoveries, state.associations].every(count) ||
    !Object.values(declarations).every((key) => state[key] === undefined || count(state[key])) ||
    typeof state.seen !== 'string' ||
    Buffer.from(state.seen, 'base64').length !== 8192 ||
    !Array.isArray(state.rows) ||
    state.rows.length > LIMIT ||
    !state.rows.every(
      (r) =>
        DIGEST.test(r.version) &&
        count(r.at) &&
        typeof r.strength === 'number' &&
        r.strength > 0 &&
        r.strength <= 3,
    )
  )
    throw new Error('invalid-feedback')
  if (state.generation !== scope.generation) return empty(scope)
  state.rows = state.rows.filter((r) => now - r.at < 180 * DAY)
  return state
}

/** Return active weights only for matching version digests. */
export async function feedbackScores(scope, now) {
  const { rows } = await load(scope, now)
  return new Map(rows.map((r) => [r.version, r.at <= now ? strength(r, now) : 0]))
}

/** Expose counts only. An association records event order, never causality. */
export async function feedbackStatus(scope, now) {
  const {
    rows,
    exposures,
    ambiguousRecoveries,
    associations,
    decisions = 0,
    preferences = 0,
    conventions = 0,
  } = scope ? await load(scope, now) : empty({ owner: null, generation: 0 })
  return {
    authorized: !!scope,
    exposures,
    ambiguousRecoveries,
    associations,
    decisions,
    preferences,
    conventions,
    declarations: decisions + preferences + conventions,
    versions: rows.length,
  }
}

function credit(state, event, now) {
  const { version, session, usage } = event
  if (!DIGEST.test(version) || !DIGEST.test(session)) return false
  const prior = state.rows.find((r) => r.version === version)
  if (prior?.at > now || !novel(state, version + session)) return false
  const counter = usage ? declarations[usage] : 'associations'
  state[counter] = (state[counter] ?? 0) + 1
  // Shared profile lines remain in the user's order and never displace
  // a project note from the limited set of ranking weights.
  if (event.counterOnly) return true
  // A self-report is weaker than a paired recovery. Decay before adding
  // either signal and keep the existing shared cap and eviction window.
  const weight = usage ? Math.min(3, strength(prior, now) + 0.5) : strength(prior, now, true)
  state.rows = state.rows.filter((r) => r !== prior).slice(1 - LIMIT)
  state.rows.push({ version, at: now, strength: weight })
  return true
}

// DSH supplies two ordered callbacks. A transcript can attest both at once,
// including an exposure without a successful retry. Never count it twice.
function apply(state, event, now) {
  if (event.clear) return true
  if (event.usage || event.exposure || event.observation) {
    if (
      !count(event.at) ||
      event.at > now ||
      (state.clearedAt !== null && event.at <= state.clearedAt)
    )
      return false
    if (event.usage) return Object.hasOwn(declarations, event.usage) && credit(state, event, now)
    if (
      event.observation &&
      (!DIGEST.test(event.observation) || !novel(state, 'event:' + event.observation))
    )
      return false
    state.exposures++
    if (!event.observation || !event.recovered) return true
  } else if (event.reset !== state.reset || !state.exposures) return false
  if (event.ambiguous) state.ambiguousRecoveries++
  else if (!credit(state, event, now) && !event.observation) return false
  return true
}

/** Serialize updates across hosts. Clear leaves a fence for in-flight retries. */
export async function updateFeedback(scope, event, verify, clock) {
  const { root, path } = scope
  await safe(scope)
  const release = await acquirePrivateLock(scope, { timeoutMs: 250 })
  try {
    const stamp = await safe(scope)
    await verify()
    const now = clock()
    const state = event.clear ? empty(scope, now) : await load(scope, now)
    if (!apply(state, event, now)) return
    const checksum = sha256Hex(JSON.stringify(state))
    await writePrivateJsonAtomic(
      path,
      { ...state, checksum },
      {
        root,
        maxBytes,
        pretty: false,
        beforeRename: async () => {
          await verify()
          if ((await safe(scope)) !== stamp) throw new Error('feedback-replaced')
        },
      },
    )
    return state.reset
  } finally {
    await release()
  }
}
