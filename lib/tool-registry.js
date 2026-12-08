// The six `defineTool` definitions and `registerTools` (spec §9; split out of
// `lib/tools.js` in Task 11).
//
// Nothing here decides a result. Every definition validates its own arguments,
// checks the abort signal, forwards to exactly one service and renders whatever
// came back through `renderJson`; the decisions are in `./services.js` and the
// contract is in `./tool-schema.js`. That division is what makes the surface
// testable without a vault: `registerTools(ctx, services)` takes the six
// functions as a seam, so a test can register the real tools against a stub.
//
// The registration returns the six disposers. A surviving fiber effect closes
// every open index when the owning fiber stops, because an index handle is a
// process resource and the caller is allowed to drop the returned array.
import { defineTool } from '@deepseek-ai/dsh-tools'

import {
  ADMIN_OUTPUT,
  assertKnownArguments,
  assertNotAborted,
  BRIEF_OPTIONS,
  BRIEF_OUTPUT,
  DEFAULT_SEARCH_LIMIT,
  forwardAdminArguments,
  forwardedOptions,
  LOG_OPTIONS,
  NOTE_SCHEMA,
  READ_OPTIONS,
  RECEIPT_SCHEMA,
  renderJson,
  searchEnvelope,
  SEARCH_OPTIONS,
  SEARCH_OUTPUT,
  SERVICE_KEYS,
  TOOL_NAMES,
  TOOL_PARAMETERS,
  WRITE_OPTIONS,
  WRITE_OUTPUT,
} from './tool-schema.js'

/**
 * Validate tool arguments, enforce cooperative cancellation, forward allow-listed
 * options, and invoke the corresponding memory service for DSH and MCP hosts.
 *
 * @param {Record<string, any>} services - memory service functions from {@link createMemoryServices}.
 * @param {string} name - declared tool name in `TOOL_NAMES`.
 * @param {Record<string, any>} [args] - parsed tool arguments object.
 * @param {{ signal?: AbortSignal, [key: string]: any }} [exec] - host execution context.
 * @returns {Promise<any>} tool result payload (with `searchEnvelope` applied for `mem_search`).
 * @throws {RangeError} when the tool name, argument key, or `mem_admin` option is unknown.
 * @throws {TypeError} when supplied arguments are not a plain object.
 */
export async function executeMemoryTool(services, name, args = {}, exec) {
  if (!Object.hasOwn(TOOL_PARAMETERS, name)) {
    throw new RangeError(
      `unknown tool ${JSON.stringify(name)}; this server exposes ${TOOL_NAMES.join(', ')}`,
    )
  }
  const safeArgs = args === undefined || args === null ? {} : args
  if (typeof safeArgs !== 'object' || Array.isArray(safeArgs)) {
    throw new TypeError(`${name} arguments must be an object`)
  }
  assertKnownArguments(name, safeArgs)
  assertNotAborted(exec)

  const signal = exec?.signal
  switch (name) {
    case 'mem_search': {
      const forwarded = {
        query: safeArgs.query,
        ...forwardedOptions(safeArgs, SEARCH_OPTIONS),
        scope: safeArgs.scope ?? 'project',
        includeHistory: safeArgs.includeHistory ?? false,
        limit: safeArgs.limit ?? DEFAULT_SEARCH_LIMIT,
      }
      const hits = await services.search(forwarded, signal, exec)
      // The facts ride on the array as non-enumerable properties; the shared
      // envelope rebuilds the list and lifts them into named fields. A stub that
      // returns a bare array keeps its old `{ hits }` shape, which is why the
      // schema marks these optional rather than inventing defaults.
      return searchEnvelope(hits)
    }
    case 'mem_read':
      return services.read(
        { path: safeArgs.path, ...forwardedOptions(safeArgs, READ_OPTIONS) },
        signal,
        exec,
      )
    case 'mem_write':
      return services.write(
        {
          type: safeArgs.type,
          title: safeArgs.title,
          body: safeArgs.body,
          ...forwardedOptions(safeArgs, WRITE_OPTIONS),
        },
        signal,
        exec,
      )
    case 'mem_log':
      return services.log(
        { text: safeArgs.text, ...forwardedOptions(safeArgs, LOG_OPTIONS) },
        signal,
        exec,
      )
    case 'mem_brief':
      // The page options are forwarded rather than dropped: a cut brief prints the
      // exact `mem_brief(section=…, cursor=…)` call that reaches the rest, and a tool
      // that answered with the full brief instead would make that instruction a lie.
      return services.brief(forwardedOptions(safeArgs, BRIEF_OPTIONS), signal, exec)
    case 'mem_admin':
      return services.admin(forwardAdminArguments(safeArgs), signal, exec)
  }
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * Register the six `mem_*` tools against a Cordis context.
 *
 * @param {object} ctx - the Cordis context of the owning fiber (must expose the `tools` service).
 * @param {object} services - the six service functions (`search`, `read`, `write`, `log`, `brief`, `admin`), each `(args, signal, exec) => Promise<value>`.
 * @returns {Function[]} the six registration disposers, in `TOOL_NAMES` order.
 * @throws {TypeError} when the context has no `tools` service.
 * @throws {RangeError} when the service seam is incomplete.
 */
export function registerTools(ctx, services) {
  const tools = ctx !== null && typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (tools === null || tools === undefined || typeof tools.register !== 'function') {
    throw new TypeError(
      "registerTools requires a Cordis context with the tools service (inject: ['tools'])",
    )
  }
  for (const key of SERVICE_KEYS) {
    if (typeof services?.[key] !== 'function') {
      throw new RangeError(`registerTools requires services.${key} to be a function`)
    }
  }

  const definitions = [
    searchTool(services),
    readTool(services),
    writeTool(services),
    logTool(services),
    briefTool(services),
    adminTool(services),
  ]
  const disposers = definitions.map((definition) => tools.register(defineTool(definition)))

  // Index handles are process resources: when the owning fiber stops, close
  // them. The registrations above are already fiber effects; this makes the
  // index lifetime match them even if the caller drops the returned array.
  if (typeof ctx.effect === 'function' && typeof services.close === 'function') {
    ctx.effect(() => () => {
      void services.close()
    })
  }
  return disposers
}

/** `mem_search`. */
function searchTool(services) {
  return {
    name: 'mem_search',
    description:
      'Search project memory before answering questions about this project\'s history, past decisions, pitfalls or conventions, and whenever the user refers back to earlier work ("继续", "那个", "之前说的"). Returns ranked notes with a short excerpt and match signals; an empty result means memory has no record of it — say so instead of guessing. Defaults to the bound project; pass scope "global" for Methods/ and _meta/user.md, or "all" to cross projects. For a follow-up whose own wording carries no searchable terms, pass context with the earlier request.',
    parameters: TOOL_PARAMETERS.mem_search,
    output: { schema: SEARCH_OUTPUT, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_search', args, exec)
    },
  }
}

/** `mem_read`. */
function readTool(services) {
  return {
    name: 'mem_read',
    description:
      'Read one vault note by its vault-relative path: source-verified body, parsed frontmatter and content hash. Open the note before relying on it for a decision or quoting it: excerpts and recall hints are pointers, and the body is the source of truth.',
    parameters: TOOL_PARAMETERS.mem_read,
    output: { schema: NOTE_SCHEMA, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_read', args, exec)
    },
  }
}

/** `mem_write`. */
function writeTool(services) {
  return {
    name: 'mem_write',
    description:
      'Write a memory note when the user states a durable decision, convention, glossary term, document or pitfall that should outlive this session — and never record a guess as a fact. Without an id this always CREATES a note with a fresh random id; pass an existing id to update it. Superseding verifies the old id. A Git repository with no .obsidian-mem pointer is bound on first write.',
    parameters: TOOL_PARAMETERS.mem_write,
    output: { schema: WRITE_OUTPUT, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_write', args, exec)
    },
  }
}

/** `mem_log`. */
function logTool(services) {
  return {
    name: 'mem_log',
    description:
      'Append one idempotent log entry to the day log when the work itself (not the stable knowledge) should be recorded, or with section "hot" to the controlled hot zone. Use mem_write for durable knowledge. A Git repository with no .obsidian-mem pointer is bound on first write.',
    parameters: TOOL_PARAMETERS.mem_log,
    output: { schema: RECEIPT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_log', args, exec)
    },
  }
}

/** `mem_brief` — the same source as the injected recall brief (Task 11). */
function briefTool(services) {
  return {
    name: 'mem_brief',
    description:
      'Return the current project recall brief (the same source the session injects). Call it when a long session\'s earlier context has scrolled away or a page was cut off and the exact continuation call is printed. An unbound directory answers status "unbound" with a machine-readable reason instead of a brief.',
    parameters: TOOL_PARAMETERS.mem_brief,
    output: { schema: BRIEF_OUTPUT, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_brief', args, exec)
    },
  }
}

/** `mem_admin`. */
function adminTool(services) {
  return {
    name: 'mem_admin',
    description:
      'Low-frequency vault maintenance: lint (read-only unless report=true and/or prune=true), index status/rebuild, bind (show/local/fork/retain), the project list, promote a note into Methods/, the pending job queue with an explicit retry, and curation (operation "status" reads the private cursor and review queue without scanning; "scan" runs one bounded pass and writes the navigation view). Choose a proposalId present in proposals.items for the interactive review command. A parked curation proposal is reviewed only by that command, never from here. hot (operation "status" reports the hot file fill level, its per-zone entry and pointer counts and what could still be moved; "compact" folds its pointer lines and archives the oldest movable entries from 已完成 and 进行中, which is the recovery path a hot-over-capacity refusal names). A read never binds a pointerless directory: ask the user before binding one, while an explicit write binds it as designed.',
    parameters: TOOL_PARAMETERS.mem_admin,
    output: { schema: ADMIN_OUTPUT, render: renderJson },
    async execute(args, exec) {
      return executeMemoryTool(services, 'mem_admin', args, exec)
    },
  }
}
