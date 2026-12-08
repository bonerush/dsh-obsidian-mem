// The `mem_*` contract: parameter specs, closed output schemas and the argument
// rules every `execute` shares (spec §9; split out of `lib/tools.js` in Task 11).
//
// `assertKnownArguments` validates keys against `TOOL_PARAMETERS`, output schemas
// close every object node (`additionalProperties: false`), and `forwardAdminArguments`
// enforces `ADMIN_ACTION_PARAMETERS` per action.
import { DEFAULT_LIMIT } from './index-db.js'

/** The complete tool surface (spec §9). Nothing else may be registered here. */
export const TOOL_NAMES = Object.freeze([
  'mem_search',
  'mem_read',
  'mem_write',
  'mem_log',
  'mem_brief',
  'mem_admin',
])

/** The service every tool needs; `registerTools` refuses a partial seam. */
export const SERVICE_KEYS = Object.freeze(['search', 'read', 'write', 'log', 'brief', 'admin'])

/** `default: 8`, mirroring `lib/index-db.js`'s bounded limit. */
export const DEFAULT_SEARCH_LIMIT = DEFAULT_LIMIT

/** Which optional `mem_admin` parameters each action can actually act on. */
export const ADMIN_ACTION_PARAMETERS = Object.freeze({
  lint: Object.freeze(['report', 'prune']),
  index: Object.freeze(['rebuild']),
  bind: Object.freeze(['mode']),
  projects: Object.freeze([]),
  promote: Object.freeze(['path']),
  jobs: Object.freeze(['jobId', 'retry']),
  diagnostics: Object.freeze([]),
  curation: Object.freeze(['operation']),
  hot: Object.freeze(['operation']),
  appraise: Object.freeze([]),
  digest: Object.freeze(['operation', 'days']),
})

// ---------------------------------------------------------------------------
// Parameter DSL & closed output schema builders
// ---------------------------------------------------------------------------

const p = (type, description, extra) => ({ type, ...extra, description })
const sp = (description, extra) => p('string', description, extra)
const np = (description, extra) => p('number', description, extra)
const bp = (description, def = false) => p('boolean', description, { default: def })

/**
 * The per-tool parameter specs, in DSH's shorthand DSL (`required: true` per
 * property). The compiled JSON Schema and `TOOL_ALLOWED_KEYS` derive from this.
 */
export const TOOL_PARAMETERS = Object.freeze({
  mem_search: Object.freeze({
    query: sp('Search text. Latin words are lowercased; CJK runs become overlapping bigrams.', {
      required: true,
    }),
    scope: sp(
      'project (default) is the bound project only; global is Methods/ plus _meta/user.md; all crosses projects.',
      { enum: ['project', 'global', 'all'], default: 'project' },
    ),
    type: sp('Optional note-type filter (doc, decision, gotcha, convention, glossary, …).'),
    projectId: sp(
      'Only meaningful with scope "all"; a different id under scope "project" is refused, never silently crossed.',
    ),
    includeHistory: bp('Include superseded and archived notes (excluded by default).'),
    limit: np(`Maximum hits, 1..50 (default ${DEFAULT_SEARCH_LIMIT}).`, {
      default: DEFAULT_SEARCH_LIMIT,
    }),
    context: sp(
      'Optional earlier conversation text (for example the previous user request) for a follow-up whose own wording carries no searchable terms, such as "continue" or "change that one". Only the semantic channel reads it; the lexical channel ignores it.',
    ),
  }),
  mem_read: Object.freeze({
    path: sp(
      'Vault-relative path of a retrievable .md note. Absolute paths, "..", symlinks and internal paths are refused.',
      { required: true },
    ),
    section: sp('Optional ATX heading; its body is returned as sectionBody.'),
  }),
  mem_write: Object.freeze({
    type: sp(
      'Note type; it selects the project directory: doc, decision, gotcha, convention (alias invariant), glossary.',
      { required: true },
    ),
    title: sp('Human title. Titles are not identity; the id is.', { required: true }),
    body: sp('Markdown body, without frontmatter.', { required: true }),
    tags: p('array', 'Extra tags. The plugin always adds its own dsh-mem/<type> tag.', {
      items: { type: 'string' },
    }),
    status: sp(
      'Lifecycle status (active, proposed, accepted, superseded, deprecated, provisional, contested, archived).',
    ),
    confidence: np('Confidence in [0,1].'),
    assertion: sp(
      'stated: the user said it; inferred: the model concluded it; observed: verifiable tool evidence exists.',
      { enum: ['stated', 'inferred', 'observed'] },
    ),
    supersedes: sp(
      'Stable id of the note this one replaces. The old note is marked superseded, never deleted.',
    ),
    id: sp(
      'Update this existing id. Omitting id always CREATES a new note with a fresh random id.',
    ),
    idempotencyKey: sp(
      'Retrying with the same key returns the original receipt instead of writing again.',
    ),
  }),
  mem_log: Object.freeze({
    text: sp('One log entry.', { required: true }),
    session: sp('Session the block belongs to; defaults to the calling agent session id.'),
    section: sp(
      'Day-log section heading. The reserved value "hot" (or one of 强约束/进行中/已完成) updates that controlled hot zone instead.',
    ),
    idempotencyKey: sp('Retrying with the same key returns the original receipt.'),
  }),
  mem_brief: Object.freeze({
    section: sp(
      'One brief section to page instead of the full brief: hot, hot-constraints, hot-active, hub, conventions, preferences, view or recent.',
      {
        enum: [
          'hot',
          'hot-constraints',
          'hot-active',
          'hub',
          'conventions',
          'preferences',
          'view',
          'recent',
        ],
      },
    ),
    offset: np('For section paging: 0-based start, 0..10000 (default 0).'),
    limit: np('For section paging: 1..50 entries (default 20).'),
    cursor: sp(
      'For section "hot": the bounded continuation cursor from the previous page; replaces offset.',
    ),
  }),
  mem_admin: Object.freeze({
    action: sp('Low-frequency maintenance action.', {
      required: true,
      enum: [
        'lint',
        'index',
        'bind',
        'projects',
        'promote',
        'jobs',
        'diagnostics',
        'curation',
        'hot',
        'appraise',
        'digest',
      ],
    }),
    operation: sp(
      "For curation: status reads the private cursor and proposal state without scanning; scan runs one bounded pass (256 notes / 500 ms) and writes the navigation view. No mem_admin action, parameter or value decides a parked proposal: one is decided from the panel's 待审阅 queue, by the interactive command, or — when autoReview is on and the distill route is configured — by the plugin-internal automatic reviewer. The session model still cannot approve one through a tool. For hot: status reports the hot file usage, its per-zone counts and what could still be moved; compact folds its pointer lines and moves the oldest archivable entries out of 已完成 and 进行中 into the archive note, in one transaction — the recovery path a hot-over-capacity refusal names.",
      { enum: ['status', 'scan', 'compact', 'read', 'refresh'], default: 'status' },
    ),
    days: np('For digest: trailing UTC days to inspect, an integer 1..30 (default 1).'),
    path: sp(
      'Only for promote: the vault-relative path of the source note a new Methods/ note is created from. The source is never moved or rewritten.',
    ),
    rebuild: bp('Only for index: re-hash every source instead of the cheap mtime/size pass.'),
    mode: sp(
      'Only for bind. show reports without writing; local binds this directory explicitly; fork mints a new project id here without moving the old project; retain confirms the current binding and records the origin remote hint.',
      { enum: ['show', 'local', 'fork', 'retain'], default: 'show' },
    ),
    jobId: sp('Only for jobs: the failed job to inspect or retry.'),
    retry: bp('Only for jobs: explicitly retry the named job (requires jobId).'),
    report: bp(
      'Only for lint: additionally write the dated _meta/Lint Report note. Default false = read-only.',
    ),
    prune: bp(
      'Only for lint: explicitly apply the .history retention policy (whole snapshot transactions older than the policy, never one a transaction still references). Default false = nothing is deleted.',
    ),
  }),
})

/** Per-tool argument allow-list, derived from the specs above. */
export const TOOL_ALLOWED_KEYS = Object.freeze(
  Object.fromEntries(
    Object.entries(TOOL_PARAMETERS).map(([name, spec]) => [name, Object.freeze(Object.keys(spec))]),
  ),
)

/**
 * The optional (non-required) parameter names of one tool, derived from the same
 * spec the schema is built from.
 *
 * @param {string} name - the tool name.
 * @param {string[]} requiredKeys - that tool's required parameters.
 * @returns {string[]} every other declared parameter, in declaration order.
 */
function optionalKeysOf(name, requiredKeys) {
  return Object.freeze(
    Object.keys(TOOL_PARAMETERS[name]).filter((key) => !requiredKeys.includes(key)),
  )
}

export const SEARCH_OPTIONS = optionalKeysOf('mem_search', ['query'])
export const READ_OPTIONS = optionalKeysOf('mem_read', ['path'])
export const WRITE_OPTIONS = optionalKeysOf('mem_write', ['type', 'title', 'body'])
export const LOG_OPTIONS = optionalKeysOf('mem_log', ['text'])
export const BRIEF_OPTIONS = optionalKeysOf('mem_brief', [])

// ---------------------------------------------------------------------------
// Value schemas (the output contract)
// ---------------------------------------------------------------------------

const STRING_OR_NULL = Object.freeze({ oneOf: [{ type: 'string' }, { type: 'null' }] })
const NUMBER_OR_NULL = Object.freeze({ oneOf: [{ type: 'number' }, { type: 'null' }] })
const OPEN_OBJECT = Object.freeze({ type: 'object', additionalProperties: true })

const SCALAR = {
  s: { type: 'string' },
  n: { type: 'number' },
  b: { type: 'boolean' },
  's?': STRING_OR_NULL,
  'n?': NUMBER_OR_NULL,
  's[]': { type: 'array', items: { type: 'string' } },
  o: OPEN_OBJECT,
}

const props = (...parts) => {
  const out = {}
  for (const part of parts) {
    if (typeof part === 'string') {
      for (const tok of part.trim().split(/\s+/)) {
        if (!tok) continue
        const required = tok.startsWith('!')
        const [name, kind = 's'] = (required ? tok.slice(1) : tok).split(':')
        out[name] = required ? { ...SCALAR[kind], required: true } : { ...SCALAR[kind] }
      }
    } else Object.assign(out, part)
  }
  return out
}

const closed = (...parts) =>
  Object.freeze({ type: 'object', additionalProperties: false, properties: props(...parts) })
const req = (schema) => ({ ...schema, required: true })
const arr = (items, required = true) =>
  required ? { type: 'array', required: true, items } : { type: 'array', items }
const enm = (values, required = true) =>
  required ? { type: 'string', required: true, enum: values } : { type: 'string', enum: values }
const nullable = (value) => ({ oneOf: [value, { type: 'null' }] })

/** `mem_search`'s hit, exactly the fields spec §9 promises. */
const HIT_SCHEMA = closed(
  '!path id projectId !title !type !status !source !snippet !scoreSignals:s[]',
)

/**
 * The search-level facts `lib/index-db.js` attaches to a result array as
 * non-enumerable properties.
 */
export const SEARCH_FACTS = Object.freeze([
  'truncated',
  'truncationReason',
  'candidateWindow',
  'rowsExamined',
  'candidatesScored',
])

export const SEARCH_OUTPUT = closed(
  { hits: arr(HIT_SCHEMA) },
  'truncated:b truncationReason:s? candidateWindow:n rowsExamined:n candidatesScored:n',
)

/**
 * Lift the non-enumerable search facts onto a JSON-safe envelope.
 *
 * @param {object[]} hits - a hits array, decorated or not.
 * @returns {{hits: object[]}} the envelope, with every fact the array stated.
 */
export function searchEnvelope(hits) {
  const envelope = { hits: Array.from(hits) }
  for (const fact of SEARCH_FACTS) {
    if (hits[fact] !== undefined) envelope[fact] = hits[fact]
  }
  return envelope
}

/** `mem_read`'s `Note`: source-verified bytes plus the parsed frontmatter. */
export const NOTE_SCHEMA = closed(
  '!path id type title status projectId updated tags:s[] !hash !size:n !body',
  { frontmatter: req(nullable(OPEN_OBJECT)) },
  'section sectionBody',
  { parseError: nullable(closed('!code !message')) },
)

/** The Task 7 receipt (`lib/receipts.js` `makeReceipt`), every field present. */
export const RECEIPT_SCHEMA = closed(
  '!schema:n !txId !idempotencyKey:s? !sessionId:s? !fromSeq:n? !toSeq:n? !action !paths:s[] !beforeHashes:o !afterHashes:o !result:o !at',
)

export const WRITE_OUTPUT = closed('!id !path', { receipt: req(RECEIPT_SCHEMA) })

const HOT_ITEM_SCHEMA = closed('!id !section !text !source:s?')
const INDEX_STATE_SCHEMA = closed('!status !reason:s? !backend:s? !notes:n !scanning:b')
const COVERAGE_SECTION_SCHEMA = closed('!key !title !considered:n !shown:n !omitted:n')
const COVERAGE_SCHEMA = closed(
  { sections: arr(COVERAGE_SECTION_SCHEMA) },
  '!considered:n !shown:n !omitted:n',
)
const BRIEF_VALUE_SCHEMA = closed(
  '!text !charCount:n !hotHash:s?',
  { hotItems: arr(HOT_ITEM_SCHEMA), indexState: req(INDEX_STATE_SCHEMA) },
  '!truncated:b !omitted:n',
  { coverage: req(COVERAGE_SCHEMA) },
)

const briefStatusArm = (status) =>
  closed({ status: { type: 'string', required: true, const: status } }, '!message reason repoRoot')

const BRIEF_PAGE_SCHEMA = closed(
  '!section !offset:n !limit:n !total:n !hasMore:b !nextOffset:n !charCount:n !lines:s[]',
)

export const BRIEF_OUTPUT = Object.freeze({
  oneOf: [BRIEF_VALUE_SCHEMA, BRIEF_PAGE_SCHEMA, briefStatusArm('unbound')],
})

const INDEX_STATUS_SCHEMA = closed(
  '!backend:s? !requestedBackend !degraded:b !reason:s? !ready:b !scanning:b !stale:b !notes:n !schemaVersion:s? !lastScan:s? !lastError:s? !boundProjectId:s? !fts:b !rebuilt:b',
)

const PROJECTS_RESULT = closed({
  projects: arr(closed('!projectId !dir !displayName !remote')),
})

const RESOLUTION_SCHEMA = closed(
  '!kind reason message hint projectId slug displayName relativeDir registered:b pointerCreated:b pointerInherited:b pointerReplaced:b previousProjectId remote retained:b vaultExists:b',
)

const BIND_RESULT = closed(
  {
    mode: enm(['show', 'local', 'fork', 'retain']),
    status: enm(['shown', 'bound', 'forked', 'retained', 'refused']),
    resolution: req(RESOLUTION_SCHEMA),
  },
  'message previousProjectId remote retained:b bootstrapped:b registryUpdated:b createdPaths:s[]',
)

const LINT_RESULT = closed(
  '!projectId !relativeDir !generatedAt !readOnly:b !total:n !counts:o',
  {
    findings: arr(
      closed('!kind', { severity: enm(['error', 'warn', 'info']) }, '!path:s? !message'),
    ),
    index: req(closed('!backend:s? !ready:b !notes:n? !rows:n? !files:n !compared:b !reason:s?')),
    history: req(
      closed(
        '!policy:o !directories:n !bytes:n !prunable:n !pruned:s[] !needsRepair:s[] !oversized:b',
      ),
    ),
    pending: req(closed('!jobs:n !failed:n !invalid:n !known:b')),
    repository: req(closed('!scanned:n !candidates:n !truncated:b !known:b')),
    report: req(
      closed({ status: enm(['none', 'written', 'unchanged', 'conflict']) }, '!path:s? !message:s?'),
    ),
  },
  '!safetyExclusions:s[] !ignoreGlobs:s[]',
  { truncated: req(closed('!vault:b !repo:b')) },
)

const PROMOTE_RESULT = closed('!source !moved:b !id !path', { receipt: req(RECEIPT_SCHEMA) })

const JOBS_RESULT = closed(
  { status: enm(['listed', 'retried', 'refused']) },
  {
    jobs: arr(
      closed(
        '!jobId !state !sessionId !projectId !fromSeq:n !toSeq:n !attempts:n !createdAt:s? !failedAt:s? !lastError:s? !outputState:s?',
      ),
    ),
  },
  '!failed:n !message:s?',
)

const CURATION_RESULT = closed(
  {
    status: enm(['listed', 'scanned', 'skipped']),
    operation: enm(['status', 'scan']),
  },
  '!projectId !complete:b !cursor:s? !scannedAt:s? !examined:n',
  {
    counts: req(closed('!entries:n !exactGroups:n !findings:n !unexamined:n')),
    proposals: req(
      closed(
        '!total:n !pending:n',
        {
          items: arr(closed('!proposalId !kind !reason:s? !reviewOnly:b')),
        },
        '!truncated:b !unreadable:s[]',
      ),
    ),
  },
  '!truncated:s? !autoEnabled:b',
)

const DIAGNOSTICS_RESULT = closed({
  window: req(closed('!capacity:n !size:n !oldestSeq:n? !newestSeq:n? !dropped:n')),
  events: arr(
    closed(
      '!seq:n !at',
      {
        event: enm([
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
        ]),
      },
      'projectId txId jobId outcome code attempts:n ms:n hits:n chars:n accepted:n injected:n coverage tool',
      { engine: enm(['lexical', 'sparse', 'hybrid'], false) },
      'denseCandidates:n embedMs:n fallback',
      { egress: enm(['loopback', 'remote'], false) },
    ),
  ),
})

const HOT_SECTIONS_FIELD = arr(closed('!name !chars:n !entries:n !pointers:n !moveable:n'))

const HOT_RESULT = closed(
  { operation: enm(['status', 'compact']) },
  '!projectId !missing:b !used:n !capacity:n !trigger:n !ratio:n !archivable:n !compactable:n !moved:n !folded:n !reclaimed:n',
  { sections: HOT_SECTIONS_FIELD },
)

const adminArm = (action, resultSchema) =>
  closed({
    action: { type: 'string', required: true, const: action },
    result: req(resultSchema),
  })

const APPRAISE_RESULT = closed(
  {
    findings: arr(
      closed('!code', { severity: enm(['error', 'warn', 'info']) }, '!path !title !detail'),
    ),
  },
  '!total:n !truncated:b !scanned:n',
)

const DIGEST_HOT = closed(
  '!missing:b !used:n !capacity:n !trigger:n !ratio:n !archivable:n !compactable:n',
  {
    sections: HOT_SECTIONS_FIELD,
  },
)
const DIGEST_QUEUE = closed('!queued:n !failed:n !deferred:n')

const DIGEST_RESULT = closed({
  window: closed('!days:n !from !to'),
  notes: closed('!created:n !updated:n !superseded:n', {
    byType: arr(closed('!type !created:n !updated:n')),
  }),
  hot: req(nullable(DIGEST_HOT)),
  queue: req(nullable(DIGEST_QUEUE)),
  appraisal: req(nullable(APPRAISE_RESULT)),
  recent: arr(closed('!path !title !type !status !updated:s?')),
  snapshot: closed('!at !basis !fields:s[]'),
  collection: closed('!basis !inspected:n !limit:n !truncated:b !incomplete:b !reasons:s[]'),
  publication: nullable(
    closed({ status: enm(['created', 'updated', 'unchanged']) }, '!path !id !charCount:n !txId:s?'),
  ),
})

export const ADMIN_OUTPUT = Object.freeze({
  oneOf: [
    adminArm('index', INDEX_STATUS_SCHEMA),
    adminArm('projects', PROJECTS_RESULT),
    adminArm('bind', BIND_RESULT),
    adminArm('lint', LINT_RESULT),
    adminArm('promote', PROMOTE_RESULT),
    adminArm('jobs', JOBS_RESULT),
    adminArm('diagnostics', DIAGNOSTICS_RESULT),
    adminArm('curation', CURATION_RESULT),
    adminArm('hot', HOT_RESULT),
    adminArm('appraise', APPRAISE_RESULT),
    adminArm('digest', DIGEST_RESULT),
  ],
})

/** One pure renderer for all six tools: the canonical value as JSON text. */
export const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

// ---------------------------------------------------------------------------
// The argument rules every `execute` shares
// ---------------------------------------------------------------------------

/**
 * Refuse an argument key the tool's schema does not declare.
 *
 * @param {string} name - the tool name, for the diagnostic.
 * @param {object} args - the parsed arguments.
 * @throws {RangeError} when at least one key is undeclared.
 */
export function assertKnownArguments(name, args) {
  const allowed = TOOL_ALLOWED_KEYS[name]
  const unknown = Object.keys(args ?? {}).filter((key) => !allowed.includes(key))
  if (unknown.length === 0) return
  const named = unknown
    .sort()
    .map((key) => JSON.stringify(key))
    .join(', ')
  throw new RangeError(
    `${name} does not accept ${named}; allowed arguments are ${allowed.map((key) => JSON.stringify(key)).join(', ')}`,
  )
}

/** Cooperative cancellation: the runtime always supplies `exec.signal`. */
export function assertNotAborted(exec) {
  exec?.signal?.throwIfAborted?.()
}

/**
 * Copy the optional arguments a call actually supplied, in declaration order.
 *
 * @param {object} args - the parsed arguments.
 * @param {readonly string[]} keys - the tool's optional parameter names.
 * @returns {object} the supplied optional arguments.
 */
export function forwardedOptions(args, keys) {
  const forwarded = {}
  for (const key of keys) {
    if (args[key] !== undefined) forwarded[key] = args[key]
  }
  return forwarded
}

const ADMIN_COPY_KEYS = ['path', 'jobId', 'mode', 'operation', 'days']
const ADMIN_STR_DEFAULTS = {
  bind: ['mode', 'show'],
  curation: ['operation', 'status'],
  hot: ['operation', 'status'],
  digest: ['operation', 'read'],
}
const ADMIN_BOOL_DEFAULTS = {
  index: ['rebuild'],
  jobs: ['retry'],
  lint: ['report', 'prune'],
}

/**
 * Validate `mem_admin`'s cross-parameter rules and apply its per-action defaults.
 *
 * @param {object} args - the parsed arguments.
 * @returns {object} the arguments the service sees.
 * @throws {RangeError} when a parameter does not belong to the requested action.
 */
export function forwardAdminArguments(args) {
  const allowed = ADMIN_ACTION_PARAMETERS[args.action] ?? []
  const irrelevant = Object.keys(args)
    .filter((key) => key !== 'action' && !allowed.includes(key))
    .sort()
  if (irrelevant.length > 0) {
    throw new RangeError(
      `mem_admin(action="${args.action}") does not accept ${irrelevant.map((key) => JSON.stringify(key)).join(', ')}; it accepts ${allowed.map((key) => JSON.stringify(key)).join(', ') || 'no further arguments'}`,
    )
  }
  const forwarded = { action: args.action, ...forwardedOptions(args, ADMIN_COPY_KEYS) }
  const strDef = ADMIN_STR_DEFAULTS[args.action]
  if (strDef && forwarded[strDef[0]] === undefined) forwarded[strDef[0]] = strDef[1]
  for (const key of ADMIN_BOOL_DEFAULTS[args.action] ?? []) forwarded[key] = args[key] ?? false
  return forwarded
}
