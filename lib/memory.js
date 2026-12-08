import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  assertOwnedFrontmatter,
  findReceipt,
  LOG_RELATIVE_PATH,
  newTransactionId,
  parseNote,
  patchOwnedFields,
  recoverTransactions,
  resolveVaultFile,
  runTransaction,
  serializeOwnedValue,
} from './vault.js'
import { lstatOrNull } from './fs-atomic.js'
import { resolveDataRoot } from './paths.js'
import { walkVaultTree } from './vault-walk.js'
import { readNote } from './index-db.js'
import { localDate } from './note-health.js'
export { localDate } from './note-health.js'
import {
  appendGeneratedLine,
  directoryFor,
  isValidNoteId,
  MemoryError,
  mocPathFor,
  normalizeType,
  noteIdFor,
  routeNote,
  sha256Hex,
  typePrefix,
  wikilinkLine,
} from './routing.js'

export { MemoryError, noteIdFor, routeNote, sha256Hex, typePrefix }

const CREATE_ATTEMPTS = 3
const DEFAULT_STATUS = 'active'
const SCAN_LIMIT = 5_000
const SCAN_MAX_BYTES = 1_048_576
const TX_OPTION_KEYS = ['failAfter', 'notifyIndex', 'lockTimeoutMs', 'pollMs', 'io']

const fail = (code, message, options) => {
  throw new MemoryError(code, message, options)
}

/** Validate and normalize dependency overrides (`dataRoot`, `home`, `now`, test seams, preconditions). */
export function normalizeDeps(deps = {}) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new RangeError('deps must be an object')
  }
  const dataRoot = deps.dataRoot ?? resolveDataRoot()
  const home = deps.home ?? homedir()
  for (const [k, v] of [
    ['dataRoot', dataRoot],
    ['home', home],
  ]) {
    if (typeof v !== 'string' || !v.trim())
      throw new RangeError(`deps.${k} must be a non-blank path`)
  }
  const now = deps.now ?? new Date()
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new RangeError('deps.now must be a valid Date')
  }
  const fns = {}
  for (const k of ['afterScan', 'findDuplicate', 'propose']) {
    const fn = deps[k] ?? null
    if (fn !== null && typeof fn !== 'function') {
      throw new RangeError(`deps.${k} must be a function`)
    }
    fns[k] = fn
  }
  const expectedSourceHashes = deps.expectedSourceHashes ?? []
  if (!Array.isArray(expectedSourceHashes)) {
    throw new RangeError('deps.expectedSourceHashes must be an array of {path, hash} entries')
  }
  for (const [i, entry] of expectedSourceHashes.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new RangeError(`deps.expectedSourceHashes[${i}] must be a {path, hash} entry`)
    }
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      throw new RangeError(`deps.expectedSourceHashes[${i}] needs a non-blank vault-relative path`)
    }
    if (typeof entry.hash !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.hash)) {
      throw new RangeError(
        `deps.expectedSourceHashes[${i}] for ${entry.path} needs the sha256 of the bytes it was read from`,
      )
    }
  }
  if (deps.recover !== undefined && typeof deps.recover !== 'boolean') {
    throw new RangeError('deps.recover must be a boolean')
  }
  return {
    dataRoot,
    home,
    now,
    ...fns,
    expectedSourceHashes,
    recover: deps.recover,
    ...Object.fromEntries(TX_OPTION_KEYS.map((k) => [k, deps[k]])),
  }
}

/** Serialize a new note from ordered §6.4 frontmatter fields and Markdown body. */
export function renderNote(fields, body) {
  const lines = ['---']
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) lines.push(`${k}: ${serializeOwnedValue(k, v)}`)
  }
  lines.push('---')
  return `${lines.join('\n')}\n${body}`
}

/** Splice a new body onto `original` while patching `updated` (and optional extra fields). */
export function spliceBody(original, nextText, { today, changes = {} }) {
  const note = parseNote(original)
  const patched = patchOwnedFields(original, { ...changes, updated: today }, sha256Hex(original))
  const patchedNote = parseNote(patched)
  return Buffer.concat([
    patched.subarray(0, patchedNote.bodyOffset),
    Buffer.from(nextText, 'utf8').subarray(note.bodyOffset),
  ])
}

function assertOwnedBase(note, path) {
  if (!note || note.hasFrontmatter !== true) {
    fail('ownership-unproven', `${path} has no frontmatter, so plugin ownership cannot be proven`)
  }
  const data = note.data ?? {}
  if (data.trust === 'owner') {
    fail(
      'human-owned',
      `${path} declares trust:owner; the plugin never rewrites a human-owned note`,
    )
  }
  return data
}

/** Prove a note carries `trust: agent`, `harness: dsh`, and a §6.4 prefix id (`expectId` if given). */
export function assertPluginOwnedNote(note, vaultRelativePath, { expectId } = {}) {
  const data = assertOwnedBase(note, vaultRelativePath)
  if (expectId !== undefined && data.id !== expectId) {
    fail(
      'ownership-mismatch',
      `${vaultRelativePath} carries id ${JSON.stringify(data.id)}, not ${JSON.stringify(expectId)}`,
    )
  }
  if (data.trust !== 'agent' || data.harness !== 'dsh' || !isValidNoteId(data.id)) {
    fail(
      'ownership-unproven',
      `${vaultRelativePath} has no plugin ownership evidence (trust:agent + harness:dsh + a §6.4 id), so it is never modified`,
    )
  }
}

/** Prove a plugin container note (such as `_meta/hot.md` or MOC `index.md`) is plugin-owned. */
export function assertPluginOwnedContainer(note, vaultRelativePath, expectedType) {
  const data = assertOwnedBase(note, vaultRelativePath)
  if (data.trust !== 'agent' || data.harness !== 'dsh' || data.type !== expectedType) {
    fail(
      'ownership-unproven',
      `${vaultRelativePath} is not a plugin-managed ${expectedType} file (trust:agent + harness:dsh), so it is never modified`,
    )
  }
}

/** Scan notes inside the bound project directory to locate a note by frontmatter `id`. */
export async function findNoteById(binding, id, deps = {}) {
  if (typeof id !== 'string' || !id.trim()) throw new RangeError('id must be a non-blank string')
  const { home } = normalizeDeps(deps)
  const projectDir = requireProjectDirectory(binding)
  const root = await resolveVaultFile(binding.vaultRoot, projectDir, { home })
  for (const relative of await listNotePaths(root)) {
    try {
      const bytes = await fs.readFile(join(root, ...relative.split('/')))
      const note = parseNote(bytes)
      if (note.data?.id === id) {
        return { id, path: `${projectDir}/${relative}`, bytes, note, hash: sha256Hex(bytes) }
      }
    } catch {
      continue
    }
  }
  return null
}

/** Read one note by `id`, or throw `MemoryError('note-not-found')`. */
export async function readNoteById(binding, id, deps = {}) {
  const found = await findNoteById(binding, id, deps)
  if (!found) {
    fail(
      'note-not-found',
      `no note in ${requireProjectDirectory(binding)} carries id ${JSON.stringify(id)}`,
    )
  }
  return {
    id,
    path: found.path,
    frontmatter: found.note.data,
    body: found.note.body,
    hash: found.hash,
  }
}

/** Create a new memory note or update an existing note identified by `request.id`. */
export async function writeMemory(binding, request, deps = {}) {
  const options = normalizeDeps(deps)
  assertRequest(request)
  const replay = await replayReceipt(binding, request.idempotencyKey, options)
  if (replay !== null) return replay
  if (request.id != null) return updateNote(binding, request, options)
  return createNote(binding, request, options, { preassignedId: null })
}

/** Exclusively create a note with a pre-assigned UUIDv4 identity (supports crash-retry recovery). */
export async function createMemoryWithId(binding, request, deps = {}) {
  const options = normalizeDeps(deps)
  assertRequest(request)
  const { preassignedId } = request
  if (!isValidNoteId(preassignedId)) {
    throw new RangeError(
      `preassignedId must be "<known prefix>-<UUIDv4>": ${JSON.stringify(preassignedId)}`,
    )
  }
  const kind = normalizeType(request.type)
  if (typePrefix(kind) !== preassignedId.slice(0, 3)) {
    throw new RangeError(
      `preassignedId ${preassignedId} does not carry the ${typePrefix(kind)}- prefix of type ${kind}`,
    )
  }
  if (options.recover === true) {
    await recoverTransactions(binding, {
      dataRoot: options.dataRoot,
      home: options.home,
      notifyIndex: options.notifyIndex,
      io: options.io,
    })
  }
  const replay = await replayReceipt(binding, request.idempotencyKey, options)
  if (replay !== null) return replay
  return createNote(binding, { ...request, id: undefined }, options, { preassignedId })
}

/** Apply one validated distillation candidate, parking risky supersedes/duplicates via `deps.propose`. */
export async function applyCandidate(binding, job, item, deps = {}) {
  const options = normalizeDeps(deps)
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new RangeError('an applied candidate must be a plain object')
  }
  const kind = normalizeType(item.type)
  const conflicts = []
  let supersedesId = item.supersedesId ?? null
  let supersedesPath = null

  if (supersedesId !== null) {
    const found = await findNoteById(binding, supersedesId, options)
    if (!found) {
      conflicts.push({ supersedesId, reason: 'note-not-found' })
      supersedesId = null
    } else {
      try {
        assertPluginOwnedNote(found.note, found.path, { expectId: supersedesId })
        supersedesPath = found.path
      } catch (error) {
        conflicts.push({
          supersedesId,
          reason: typeof error?.code === 'string' ? error.code : 'ownership-unproven',
        })
        supersedesId = null
      }
      if (supersedesId !== null && options.afterScan !== null) {
        await options.afterScan({ path: found.path, id: supersedesId, hash: found.hash })
      }
    }
  }

  let twin = null
  if (supersedesId === null && typeof options.findDuplicate === 'function') {
    twin = (await options.findDuplicate(binding, item)) ?? null
    if (
      twin &&
      (twin.id === item.preassignedId || (twin.path !== null && twin.path === item.path))
    ) {
      twin = null
    }
  }

  if (supersedesId !== null || twin !== null) {
    if (typeof options.propose !== 'function') {
      fail(
        'propose-unavailable',
        supersedesId !== null
          ? `the candidate supersedes ${supersedesId}, but this apply path has no proposal seam to park it with`
          : 'the candidate duplicates an existing note, but this apply path has no proposal seam to park it with',
      )
    }
    return parkRiskyCandidate(binding, item, { supersedesId, supersedesPath, twin }, options)
  }

  const inbox = item.inbox === true || conflicts.length > 0
  const request = {
    preassignedId: item.preassignedId,
    idempotencyKey: item.idempotencyKey,
    type: kind,
    title: item.title,
    body: item.body,
    ...(Array.isArray(item.tags) ? { tags: item.tags } : {}),
    ...(typeof item.confidence === 'number' ? { confidence: item.confidence } : {}),
    ...(typeof item.assertion === 'string' ? { assertion: item.assertion } : {}),
    ...(typeof item.status === 'string' ? { status: item.status } : {}),
    session: typeof job?.sessionId === 'string' && job.sessionId ? job.sessionId : null,
    inbox,
  }
  const written = await createMemoryWithId(binding, request, options)
  return { ...written, superseded: false, inbox, conflicts }
}

async function parkRiskyCandidate(binding, item, { supersedesId, supersedesPath, twin }, options) {
  const isTwin = supersedesId === null
  let proposal
  try {
    proposal = await options.propose(binding, {
      projectId: binding.projectId,
      itemKey: item.idempotencyKey,
      kind: isTwin ? 'near-duplicate' : 'supersede',
      reason: isTwin
        ? 'a distilled candidate restates a note that already exists'
        : 'a distilled conclusion proposes to supersede an existing note',
      risky: {
        supersedesId,
        twin: isTwin ? twin : { id: supersedesId, path: supersedesPath },
      },
      operation: isTwin
        ? { kind: 'create-separate', item }
        : { kind: 'supersede', item, supersedesId },
      evidence: Array.isArray(item.evidenceSeqs) ? item.evidenceSeqs : [],
    })
  } catch (error) {
    fail(
      'propose-failed',
      `the risky candidate could not be parked: ${error?.code ?? error?.message ?? 'unknown failure'}`,
      { cause: error },
    )
  }
  const proposalId = proposal?.proposalId
  if (typeof proposalId !== 'string' || !proposalId) {
    fail(
      'propose-failed',
      'the risky candidate was parked without an identity, so nothing durable records it',
    )
  }
  return {
    review: true,
    proposalId,
    skipped: false,
    id: null,
    path: null,
    superseded: false,
    inbox: false,
    conflicts: [],
  }
}

const METHOD_DIRECTORY_PREFIX = 'Methods/'

/** Copy a project note into a new cross-project `Methods/` note linked back to its source. */
export async function promoteNote(binding, request = {}, deps = {}) {
  const options = normalizeDeps(deps)
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new RangeError('a promote request object is required')
  }
  const { path } = request
  if (typeof path !== 'string' || !path.trim()) {
    throw new RangeError('promote needs the vault-relative path of the source note')
  }
  if (path.startsWith(METHOD_DIRECTORY_PREFIX)) {
    fail(
      'already-method',
      `${path} already lives in ${METHOD_DIRECTORY_PREFIX}; a promotion creates a cross-project note from a project fact and never rewrites one in place`,
    )
  }
  const sourceAbsolute = await resolveVaultFile(binding.vaultRoot, path, { home: options.home })
  if ((await lstatOrNull(sourceAbsolute)) === null) {
    fail('note-not-found', `no note exists at ${path} in this vault`)
  }
  const source = await readNote(binding.vaultRoot, path, undefined, { home: options.home })
  if (source.parseError !== null) {
    fail(
      'source-frontmatter-broken',
      `${path} has frontmatter that does not parse (${source.parseError.code}); fix the note before promoting it`,
    )
  }
  const requested = typeof request.title === 'string' ? request.title.trim() : ''
  const title = requested || source.title || sourceStem(path)
  const sourceTitle = source.title ?? title
  const body = `- 来源：[[${path.replace(/\.md$/i, '')}|${sourceTitle}]]\n\n${source.body ?? ''}`
  const written = await createNote(binding, { type: 'method', title, body }, options, {
    preassignedId: null,
  })
  return { ...written, source: path, moved: false }
}

function sourceStem(path) {
  const s = String(path)
  const stem = s.slice(s.lastIndexOf('/') + 1).replace(/\.md$/i, '')
  return stem.trim() || 'Methods'
}

/** Append one session block to `Daily/YYYY-MM-DD.md` (idempotent on key and block marker). */
export async function appendLog(binding, request, deps = {}) {
  const options = normalizeDeps(deps)
  assertRequest(request)
  const today = localDate(options.now)
  const session = requireText(request.session, 'session')
  const section = request.section == null ? '会话' : requireText(request.section, 'section')
  const text = requireText(request.text, 'text')
  const discriminator = request.seq == null ? section : String(request.seq)
  const idempotencyKey = request.idempotencyKey ?? null
  if (idempotencyKey !== null) {
    const stored = await findReceipt(binding, idempotencyKey, options)
    if (stored !== null) return stored
  }

  const path = routeNote(binding, 'session-log', '', { today })
  const heading = `## ${session} · ${section}`
  const marker = `<!-- mem-log:${session}:${discriminator} -->`
  const seq = numericSeq(request.seq)
  const transform = (current) => {
    if (current !== null) {
      assertPluginOwnedNote(parseNote(current), path)
      const noteText = current.toString('utf8')
      if (noteText.includes(marker)) return null
      const next = spliceBody(current, insertLogBlock(noteText, heading, text, marker), { today })
      return next.equals(current) ? null : next
    }
    const fresh = renderNote(
      logFields(binding, today),
      `# ${today}\n\n${heading}\n\n${text}\n\n${marker}\n`,
    )
    assertOwnedFrontmatter(fresh, { path })
    return Buffer.from(fresh, 'utf8')
  }

  return runTransaction(
    binding,
    {
      txId: newTransactionId(),
      idempotencyKey,
      updates: [{ path, hash: '*', transform }],
      receipt: { action: 'log', sessionId: session, fromSeq: seq, toSeq: seq },
    },
    { dataRoot: options.dataRoot, home: options.home },
  )
}

async function createNote(binding, request, options, { preassignedId }) {
  const today = localDate(options.now)
  const kind = normalizeType(request.type)
  const title = requireText(request.title, 'title').trim()
  if (!title) throw new RangeError('title must be a non-blank string')
  const inbox = requireFlag(request.inbox, 'inbox')
  const id = preassignedId ?? noteIdFor(kind)

  if (preassignedId !== null && (await findNoteById(binding, preassignedId, options)) !== null) {
    fail(
      'id-taken',
      `${preassignedId} already exists in this project; createMemoryWithId creates exclusively and never overwrites an id`,
    )
  }
  const supersedes = await relatedNote(binding, request.supersedes, options, 'supersedes')
  const contested = await relatedNote(binding, request.contestedWith, options, 'contestedWith')
  if (supersedes !== null && contested !== null) {
    throw new RangeError('supersedes and contestedWith cannot be combined in one write')
  }
  const supersedesHash =
    supersedes !== null &&
    typeof request.expectedSupersedesHash === 'string' &&
    request.expectedSupersedesHash
      ? request.expectedSupersedesHash
      : (supersedes?.hash ?? null)

  let lastError = null
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
    const adrNumber = kind === 'decision' && !inbox ? await nextAdrNumber(binding, options) : 1
    const existingNames =
      kind === 'session-log'
        ? []
        : await listNames(binding, directoryFor(binding, kind, { inbox }), options)
    const path = routeNote(binding, kind, title, { today, adrNumber, existingNames, inbox })
    const plan = buildCreatePlan({
      binding,
      request,
      kind,
      id,
      title,
      path,
      today,
      supersedes,
      contested,
      inbox,
      supersedesHash,
      expectedSourceHashes: options.expectedSourceHashes,
    })
    try {
      const receipt = await runTransaction(binding, plan, transactionOptions(options))
      return { id, path: receipt.paths[0] ?? path, receipt }
    } catch (error) {
      if (error?.code === 'target-exists') {
        lastError = error
        continue
      }
      throw error
    }
  }
  throw lastError
}

function buildCreatePlan({
  binding,
  request,
  kind,
  id,
  title,
  path,
  today,
  supersedes,
  contested,
  inbox = false,
  supersedesHash = null,
  expectedSourceHashes = [],
}) {
  const fields = newNoteFields({ binding, request, kind, id, title, today, supersedes, contested })
  const links = []
  if (supersedes !== null)
    links.push(`- 取代 [[${noExtension(supersedes.path)}|${supersedes.title}]]。\n`)
  if (contested !== null) {
    links.push(
      `- 与 [[${noExtension(contested.path)}|${contested.title}]] 并存（contested，双方证据保留）。\n`,
    )
  }
  const contents = renderNote(fields, `${normalizeBody(request.body)}${links.join('')}`)
  assertOwnedFrontmatter(contents, { path })

  const updates = []
  if (supersedes !== null) {
    updates.push({
      path: supersedes.path,
      own: { id: supersedes.id },
      hash: supersedesHash ?? supersedes.hash,
      transform: relinkTransform(supersedes, {
        today,
        changes: { status: 'superseded', superseded_by: id },
        linkLine: `- 已被 [[${noExtension(path)}|${title}]] 取代。\n`,
      }),
    })
  }
  if (contested !== null) {
    updates.push({
      path: contested.path,
      own: { id: contested.id },
      hash: contested.hash,
      transform: relinkTransform(contested, {
        today,
        changes: { status: 'contested' },
        linkLine: `- 与 [[${noExtension(path)}|${title}]] 并存（contested，双方证据保留）。\n`,
      }),
    })
  }
  const moc = mocPathFor(binding, kind, { inbox })
  if (moc !== null) {
    updates.push({
      path: moc,
      transform: generatedLineAppender(moc, wikilinkLine(path, title), today),
    })
  }
  return {
    txId: newTransactionId(),
    idempotencyKey: request.idempotencyKey ?? null,
    creates: [{ path, contents }],
    updates,
    ...(expectedSourceHashes.length === 0 ? {} : { expectedSourceHashes }),
    receipt: { action: 'write', sessionId: request.session ?? null },
  }
}

function newNoteFields({ binding, request, kind, id, title, today, supersedes, contested }) {
  const project = kind === 'method' ? null : binding.projectId
  return {
    id,
    type: kind,
    title,
    status:
      request.status ??
      (contested !== null ? 'contested' : kind === 'decision' ? 'proposed' : DEFAULT_STATUS),
    created: today,
    updated: today,
    tags:
      request.tags == null
        ? project === null
          ? [`dsh-mem/${kind}`]
          : [`dsh-mem/${kind}`, `project/${binding.slug}`]
        : request.tags,
    project,
    source: request.source ?? 'agent',
    session: request.session ?? null,
    harness: 'dsh',
    trust: 'agent',
    confidence: request.confidence,
    assertion: request.assertion,
    supersedes: supersedes === null ? null : supersedes.id,
    superseded_by: null,
    review_after: request.review_after,
  }
}

function relinkTransform(target, { today, changes, linkLine }) {
  return (current) => {
    if (current === null) {
      fail('note-missing', `${target.path} disappeared before the transaction could update it`)
    }
    const note = parseNote(current)
    assertPluginOwnedNote(note, target.path, { expectId: target.id })
    const patched = patchOwnedFields(current, { ...changes, updated: today }, sha256Hex(current))
    const next = Buffer.concat([
      patched.subarray(0, parseNote(patched).bodyOffset),
      Buffer.from(`${note.body}${linkLine}`, 'utf8'),
    ])
    return next.equals(current) ? null : next
  }
}

function generatedLineAppender(mocPath, line, today) {
  return (current) => {
    if (current === null) {
      fail('moc-missing', `${mocPath} is missing; bootstrap the project before writing memories`)
    }
    assertPluginOwnedContainer(parseNote(current), mocPath, 'hub')
    const next = appendGeneratedLine(current.toString('utf8'), line)
    if (next === null) return null
    const nextBytes = spliceBody(current, next, { today })
    return nextBytes.equals(current) ? null : nextBytes
  }
}

async function updateNote(binding, request, options) {
  const today = localDate(options.now)
  for (const field of ['supersedes', 'contestedWith']) {
    if (request[field] != null) {
      fail(
        'lifecycle-on-update',
        `${field} is a lifecycle field of a new note; an update to ${JSON.stringify(request.id)} cannot relink an existing note`,
      )
    }
  }
  if (requireFlag(request.inbox, 'inbox')) {
    fail(
      'destination-on-update',
      'inbox is a destination for a new note; moving an existing note is an explicit promote, not an in-place update',
    )
  }
  const found = await findNoteById(binding, request.id, options)
  if (!found) {
    fail(
      'note-not-found',
      `no note in ${requireProjectDirectory(binding)} carries id ${JSON.stringify(request.id)}; mem_write creates with a random id and updates only a known id`,
    )
  }
  assertPluginOwnedNote(found.note, found.path, { expectId: request.id })
  const kind = normalizeType(found.note.data.type)
  if (request.type != null && normalizeType(request.type) !== kind) {
    fail(
      'type-mismatch',
      `${found.path} is a ${kind} note; a type change is a new fact, not an update`,
    )
  }
  const transform = updateTransform({ path: found.path, id: request.id, request, today })
  if (options.afterScan !== null) {
    await options.afterScan({ path: found.path, id: request.id, hash: found.hash })
  }
  const receipt = await runTransaction(
    binding,
    {
      txId: newTransactionId(),
      idempotencyKey: request.idempotencyKey ?? null,
      updates: [{ path: found.path, own: { id: request.id }, hash: found.hash, transform }],
      receipt: { action: 'write', sessionId: request.session ?? null },
    },
    transactionOptions(options),
  )
  return { id: request.id, path: found.path, receipt }
}

function transactionOptions(options) {
  const out = { dataRoot: options.dataRoot, home: options.home }
  for (const k of TX_OPTION_KEYS) {
    if (options[k] !== undefined) out[k] = options[k]
  }
  return out
}

function updateTransform({ path, id, request, today }) {
  return (current) => {
    if (current === null)
      fail('note-missing', `${path} disappeared before the transaction could update it`)
    const note = parseNote(current)
    assertPluginOwnedNote(note, path, { expectId: id })
    const changes = {}
    if (request.title !== undefined) changes.title = requireText(request.title, 'title').trim()
    if (request.status !== undefined) changes.status = requireText(request.status, 'status')
    for (const k of ['tags', 'confidence', 'assertion', 'review_after']) {
      if (request[k] !== undefined) changes[k] = request[k]
    }
    const nextBody = request.body === undefined ? null : normalizeBody(request.body)
    const bodyChanged = nextBody !== null && nextBody !== note.body
    if (bodyChanged) changes.updated = today
    const patched =
      Object.keys(changes).length === 0
        ? current
        : patchOwnedFields(current, changes, sha256Hex(current))
    if (!bodyChanged) return patched.equals(current) ? null : patched
    const next = Buffer.concat([
      patched.subarray(0, parseNote(patched).bodyOffset),
      Buffer.from(nextBody, 'utf8'),
    ])
    return next.equals(current) ? null : next
  }
}

async function replayReceipt(binding, idempotencyKey, options) {
  if (idempotencyKey == null) return null
  if (typeof idempotencyKey !== 'string' || !idempotencyKey) {
    throw new RangeError('idempotencyKey must be a non-blank string when present')
  }
  const stored = await findReceipt(binding, idempotencyKey, options)
  if (!stored) return null
  const path = (stored.paths ?? []).find((c) => c.endsWith('.md') && c !== LOG_RELATIVE_PATH)
  if (path === undefined) {
    fail(
      'receipt-corrupt',
      `receipt ${stored.txId} names no note path, so the replay cannot be resolved`,
    )
  }
  const found = await findNoteByPath(binding, path, options)
  if (!found || typeof found.note?.data?.id !== 'string') {
    fail(
      'receipt-note-missing',
      `receipt ${stored.txId} names ${path}, which is no longer a plugin note in the vault`,
    )
  }
  return { id: found.note.data.id, path, receipt: stored }
}

async function findNoteByPath(binding, path, options) {
  try {
    const bytes = await fs.readFile(
      await resolveVaultFile(binding.vaultRoot, path, { home: options.home }),
    )
    return { note: parseNote(bytes), bytes, hash: sha256Hex(bytes) }
  } catch {
    return null
  }
}

async function relatedNote(binding, id, options, field) {
  if (id == null) return null
  if (typeof id !== 'string' || !id.trim()) throw new RangeError(`${field} must be a non-blank id`)
  const found = await findNoteById(binding, id, options)
  if (!found) fail('note-not-found', `${field} names ${id}, which does not exist in this project`)
  assertPluginOwnedNote(found.note, found.path, { expectId: id })
  return { id, path: found.path, title: String(found.note.data.title ?? id), hash: found.hash }
}

async function nextAdrNumber(binding, options) {
  let highest = 0
  for (const name of await listNames(binding, directoryFor(binding, 'decision'), options)) {
    const match = /^ADR-(\d+)-/.exec(name)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return highest + 1
}

async function listNames(binding, relativeDir, options) {
  const absolute = await resolveVaultFile(binding.vaultRoot, relativeDir, { home: options.home })
  try {
    return await fs.readdir(absolute)
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
}

async function listNotePaths(root) {
  const found = []
  await walkVaultTree(root, {
    onReadError: () => 'continue',
    onFile: async ({ name, relative, absolute }) => {
      if (found.length >= SCAN_LIMIT) return 'stop'
      if (!name.toLowerCase().endsWith('.md')) return
      try {
        if ((await fs.stat(absolute)).size > SCAN_MAX_BYTES) return
      } catch {
        return
      }
      found.push(relative)
      if (found.length >= SCAN_LIMIT) return 'stop'
    },
  })
  return found
}

function normalizeBody(body) {
  if (body == null) return ''
  if (typeof body !== 'string') throw new RangeError('body must be a string')
  return body === '' || body.endsWith('\n') ? body : `${body}\n`
}

function insertLogBlock(noteText, heading, text, marker) {
  const fragment = `\n${text}\n\n${marker}\n`
  const headingLine = `${heading}\n`
  const headingAt = noteText.startsWith(headingLine) ? 0 : noteText.indexOf(`\n${headingLine}`)
  if (headingAt === -1) {
    const base = noteText.endsWith('\n') ? noteText : `${noteText}\n`
    return `${base}\n${heading}\n${fragment}`
  }
  const sectionStart = headingAt === 0 ? 0 : headingAt + 1
  const next = noteText.indexOf('\n## ', sectionStart + headingLine.length)
  if (next === -1)
    return noteText.endsWith('\n') ? `${noteText}${fragment}` : `${noteText}\n${fragment}`
  return `${noteText.slice(0, next + 1)}${fragment}${noteText.slice(next + 1)}`
}

const logFields = (binding, today) => ({
  id: noteIdFor('session-log'),
  type: 'session-log',
  title: `${today} 会话日志`,
  status: 'active',
  created: today,
  updated: today,
  tags: ['dsh-mem/session-log', `project/${binding.slug}`],
  project: binding.projectId,
  source: 'agent',
  session: null,
  harness: 'dsh',
  trust: 'agent',
  superseded_by: null,
})

const numericSeq = (seq) =>
  Number.isSafeInteger(seq)
    ? seq
    : typeof seq === 'string' && /^\d+$/.test(seq)
      ? Number(seq)
      : null

function requireText(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RangeError(`${field} must be a non-blank string`)
  }
  return value
}

function requireFlag(value, field) {
  if (value == null) return false
  if (typeof value !== 'boolean') throw new RangeError(`${field} must be a boolean when present`)
  return value
}

function assertRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new RangeError('a write request object is required')
  }
}

function requireProjectDirectory(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    throw new RangeError('a bound project binding is required')
  }
  if (typeof binding.relativeDir !== 'string' || !binding.relativeDir.trim()) {
    throw new RangeError('binding.relativeDir must be a non-blank vault-relative path')
  }
  return binding.relativeDir.replace(/\/+$/, '')
}

const noExtension = (path) => String(path).replace(/\.md$/, '')
