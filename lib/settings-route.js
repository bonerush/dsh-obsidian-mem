// The plugin page's settings route: read and write this plugin's profile config row.
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

import { describeConfigFields, validateConfig } from './config.js'
import { PANEL_HEADER, PANEL_HEADER_VALUE } from './panel-route.js'
import { canonicalJson, writePrivateJsonAtomic } from './private-state.js'
import {
  clipCodepoints,
  csrfJsonRefusal,
  fail,
  guardRequest,
  isPlainObject,
  ok,
  payloadOf,
} from './route-guard.js'

/** The one route: `/obsidian-mem/settings` (GET reads, POST reads/writes). */
export const SETTINGS_ROUTE_PATH = '/obsidian-mem/settings'
/** The settings form sends one complete config in one JSON body. */
export const MAX_SETTINGS_BODY_BYTES = 64 * 1024
/** The private status record the page polls; orphaned on a plugin removal, harmless. */
export const SETTINGS_STATUS_FILE = 'settings-write.json'
const MAX_STATUS_MESSAGE_CHARS = 500
const SETTINGS_ACTIONS = Object.freeze(['read', 'save', 'status'])
const SETTINGS_STATES = Object.freeze(['pending', 'applied', 'failed'])
/** How long a `pending` record is trusted as "an edit is running". */
export const SETTINGS_PENDING_TTL_MS = 120_000
const STALE_PENDING_MESSAGE = 'previous save did not finish; a newer save may be attempted'
const EDITOR_UNAVAILABLE_MESSAGE = 'the config editor service is unavailable in this host'
const EDITOR_READ_ONLY_MESSAGE = 'this host cannot write plugin config from the page'
const CONFIG_INVALID_MESSAGE =
  'the stored configuration does not validate, so it cannot be saved from this page'
const LAYER_OVERRIDE_MESSAGE =
  'this config is overridden by a higher layer, the home patch at $DSH_HOME/cordis.patch.yml, which this plugin page cannot rewrite; edit that file or move the row into the profile patch'
const SETTINGS_STATUS_SCHEMA = 1

/**
 * Register the settings route on the host's web server.
 *
 * @param {object} ctx - the host context carrying `webServer`.
 * @param {object} options - the route's inputs.
 * @param {() => object|undefined} options.editor - resolves `ctx.get('configEditor')` at request time.
 * @param {string} options.dataRoot - the plugin's private data root (status record).
 * @param {string} options.packageName - the Loader row's `options.name` this page edits.
 * @param {() => number} [options.now] - the clock seam the status timestamps read.
 * @returns {Function} a disposer that unregisters the route.
 */
export function registerSettingsRoute(ctx, { editor, dataRoot, packageName, now = Date.now } = {}) {
  if (ctx === null || typeof ctx !== 'object' || ctx.webServer === undefined)
    throw new RangeError('the settings route needs the host webServer')
  if (typeof editor !== 'function')
    throw new RangeError('the settings route needs an editor resolver function')
  if (typeof dataRoot !== 'string' || dataRoot.trim() === '')
    throw new RangeError('the settings route needs the plugin data root')
  if (typeof packageName !== 'string' || packageName.trim() === '')
    throw new RangeError('the settings route needs the plugin package name')
  if (typeof now !== 'function')
    throw new RangeError('the settings route accepts only a function as now')
  const env = { editor, dataRoot, packageName, now }
  return ctx.webServer.register({
    kind: 'exact',
    path: SETTINGS_ROUTE_PATH,
    handler: (request, response) => handle(request, response, env),
  })
}

async function handle(request, response, env) {
  if (!guardRequest(request, response, ['GET', 'POST'])) return
  if (request.method === 'GET') {
    try {
      ok(response, await readValue(env))
    } catch {
      fail(response, 503, 'unavailable', 'settings unavailable')
    }
    return
  }
  const refusal = csrfJsonRefusal(request, { header: PANEL_HEADER, value: PANEL_HEADER_VALUE })
  if (refusal !== null) return fail(response, refusal.status, refusal.code, refusal.message)
  let payload
  try {
    payload = await payloadOf(request, MAX_SETTINGS_BODY_BYTES)
  } catch (error) {
    return fail(
      response,
      400,
      'bad-request',
      error instanceof RangeError && error.message === 'request too large'
        ? 'request body is larger than 64 KiB'
        : 'request must be one JSON object',
    )
  }
  try {
    const action = payload.action
    if (!SETTINGS_ACTIONS.includes(action))
      return fail(response, 400, 'bad-request', 'unknown settings action')
    if (action === 'read') return ok(response, await readValue(env))
    if (action === 'status') return ok(response, await statusValue(env, payload))
    // A save must answer the page *before* it starts the reload the edit causes.
    const planned = await planSave(env, payload)
    ok(response, { scheduled: true, attempt: planned.attempt })
    planned.run()
  } catch (error) {
    const coded = typeof error?.status === 'number' && typeof error?.code === 'string'
    fail(
      response,
      coded ? error.status : 503,
      coded ? error.code : 'unavailable',
      coded ? error.message : 'settings unavailable',
    )
  }
}

function resolveEditorEntry(editor, packageName) {
  let service = null
  try {
    const candidate = editor()
    if (candidate !== null && typeof candidate === 'object') service = candidate
  } catch {
    return { service: null, entry: null }
  }
  if (service === null || typeof service.entries !== 'function') return { service, entry: null }
  try {
    const listed = service.entries()
    const entries = listed == null ? [] : Array.isArray(listed) ? listed : Array.from(listed)
    return {
      service,
      entry:
        entries.find((item) => isPlainObject(item?.options) && item.options.name === packageName) ??
        null,
    }
  } catch {
    return { service, entry: null }
  }
}

function writableOf(service, entry, live) {
  if (typeof service.configuration !== 'function') return { writable: true }
  let rows
  try {
    rows = service.configuration()
  } catch {
    return { writable: true }
  }
  const row = Array.isArray(rows) ? rows.find((candidate) => candidate?.entry === entry) : undefined
  const expected =
    isPlainObject(row?.override) && Object.keys(row.override).length > 0
      ? row.override
      : isPlainObject(row?.inherited)
        ? row.inherited
        : {}
  if (canonicalJson(live) === canonicalJson(expected)) return { writable: true }
  return { writable: false, reason: 'layer-override', message: LAYER_OVERRIDE_MESSAGE }
}

function rowDecision(service, entry, packageName) {
  const defaults = validateConfig(undefined)
  if (service === null)
    return {
      writable: false,
      values: defaults,
      reason: 'editor-unavailable',
      message: EDITOR_UNAVAILABLE_MESSAGE,
    }
  if (entry === null)
    return {
      writable: false,
      values: defaults,
      reason: 'entry-missing',
      message: `no Loader entry named ${packageName} is installed in this profile`,
    }
  const live = isPlainObject(entry.options?.config) ? entry.options.config : {}
  let values
  try {
    values = validateConfig(live)
  } catch (error) {
    const readError = messageOf(error)
    return {
      writable: false,
      values: defaults,
      reason: 'config-invalid',
      message: `${CONFIG_INVALID_MESSAGE}: ${readError}`,
      readError,
    }
  }
  if (typeof service.edit !== 'function')
    return {
      writable: false,
      values,
      reason: 'editor-unavailable',
      message: EDITOR_READ_ONLY_MESSAGE,
    }
  const availability = writableOf(service, entry, live)
  if (!availability.writable)
    return { writable: false, values, reason: availability.reason, message: availability.message }
  return { writable: true, values }
}

async function readValue({ editor, dataRoot, packageName }) {
  const lastWrite = await readStatus(dataRoot).catch(() => null)
  const { service, entry } = resolveEditorEntry(editor, packageName)
  const decision = rowDecision(service, entry, packageName)
  return {
    writable: decision.writable,
    entry: entry === null ? null : { id: entry.id, patchId: entry.options.id },
    fields: describeConfigFields(),
    values: decision.values,
    defaults: validateConfig(undefined),
    lastWrite,
    ...(!decision.writable
      ? {
          reason: decision.reason,
          ...(typeof decision.message === 'string' ? { message: decision.message } : {}),
        }
      : {}),
    ...(typeof decision.readError === 'string' ? { readError: decision.readError } : {}),
  }
}

async function planSave({ editor, dataRoot, packageName, now }, payload) {
  const { service, entry } = resolveEditorEntry(editor, packageName)
  const decision = rowDecision(service, entry, packageName)
  if (!decision.writable) {
    throw settingsError(
      'not-writable',
      decision.message ?? 'this configuration cannot be saved from the plugin page',
      409,
    )
  }
  if (!isPlainObject(payload.values))
    throw settingsError('invalid-config', 'save needs a complete values object', 400)
  let next
  try {
    next = validateConfig(payload.values)
  } catch (error) {
    throw settingsError('invalid-config', messageOf(error), 400)
  }
  const at = now()
  const current = await readStatus(dataRoot)
  if (current !== null && current.state === 'pending' && !pendingIsStale(current, at))
    throw settingsError('save-in-flight', 'another settings save is still pending', 409)
  const attempt = randomUUID()
  const scheduledAt = new Date(at).toISOString()
  const saveStatus = (state, message = null) =>
    writeStatus(dataRoot, {
      version: SETTINGS_STATUS_SCHEMA,
      attempt,
      state,
      scheduledAt,
      updatedAt: state === 'pending' ? scheduledAt : new Date(now()).toISOString(),
      message,
    })
  await saveStatus('pending')
  return {
    attempt,
    run: () => {
      void Promise.resolve()
        .then(() => service.edit(entry, () => next))
        .then(() => saveStatus('applied'))
        .catch((error) => saveStatus('failed', clipMessage(messageOf(error))).catch(() => {}))
    },
  }
}

async function statusValue({ dataRoot, now }, payload) {
  const requested =
    typeof payload.attempt === 'string' && payload.attempt !== '' ? payload.attempt : null
  const record = await readStatus(dataRoot)
  if (record === null || (requested !== null && record.attempt !== requested))
    return { attempt: requested, state: 'missing' }
  if (record.state === 'pending' && pendingIsStale(record, now()))
    return { ...record, state: 'failed', message: STALE_PENDING_MESSAGE }
  return record
}

function pendingIsStale(record, at) {
  const stamp = Date.parse(record?.updatedAt ?? record?.scheduledAt ?? '')
  return !Number.isFinite(stamp) || at - stamp >= SETTINGS_PENDING_TTL_MS
}

async function readStatus(dataRoot) {
  let raw
  try {
    raw = await fs.readFile(join(dataRoot, SETTINGS_STATUS_FILE), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (
    !isPlainObject(parsed) ||
    parsed.version !== SETTINGS_STATUS_SCHEMA ||
    !SETTINGS_STATES.includes(parsed.state)
  )
    return null
  return {
    attempt: typeof parsed.attempt === 'string' ? parsed.attempt : null,
    state: parsed.state,
    scheduledAt: typeof parsed.scheduledAt === 'string' ? parsed.scheduledAt : null,
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    message: typeof parsed.message === 'string' ? clipMessage(parsed.message) : null,
  }
}

async function writeStatus(dataRoot, record) {
  await writePrivateJsonAtomic(join(dataRoot, SETTINGS_STATUS_FILE), record, { chmodDir: true })
}

function settingsError(code, message, status) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

function clipMessage(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  return text ? clipCodepoints(text, MAX_STATUS_MESSAGE_CHARS) : 'the settings edit failed'
}

function messageOf(error) {
  return typeof error?.message === 'string' && error.message.trim() !== ''
    ? error.message
    : 'the settings edit failed'
}
