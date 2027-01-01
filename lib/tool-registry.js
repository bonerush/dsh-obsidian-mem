import { defineTool } from '@deepseek-ai/dsh-tools'

import { WRITE_GUIDANCE } from './agent-memory.js'
import { blood } from './blood.js'
import * as spec from './tool-schema.js'

const DEFINITIONS = [
  [
    { name: 'mem_search', schema: spec.SEARCH_OUTPUT },
    'Search project memory before answering questions about this project\'s history, past decisions, pitfalls or conventions, and whenever the user refers back to earlier work ("继续", "那个", "之前说的"). Returns ranked notes with a short excerpt and match signals; an empty result means memory has no record of it — say so instead of guessing. Omit scope for normal recall (project by default, context in unified mode). Use "global" for Methods/ and _meta/user.md. Use "all" only for an explicit cross-project request. For a follow-up whose own wording carries no searchable terms, pass context with the earlier request.',
  ],
  [
    { name: 'mem_read', schema: spec.READ_OUTPUT },
    'Read one vault note. Prefer view="excerpt" by line, heading or unique body quote (around). Use view="full" to verify body and frontmatter. Only if applied, report useRef via mem_admin(action="feedback", used=[useRef]). For _meta/user.md choose only applied body lines from useRefs.',
  ],
  [{ name: 'mem_write', schema: spec.WRITE_OUTPUT }, WRITE_GUIDANCE],
  [
    { name: 'mem_log', schema: spec.RECEIPT_SCHEMA },
    'Append one idempotent log entry to the day log when the work itself (not the stable knowledge) should be recorded, or with section "hot" to the controlled hot zone. Use mem_write for durable knowledge. Unified mode saves to the current area without creating a pointer. Legacy Git writes can bind on first use.',
  ],
  [
    { name: 'mem_brief', schema: spec.BRIEF_OUTPUT },
    'Return the current project recall brief (the same source the session injects). Call it when a long session\'s earlier context has scrolled away or a page was cut off and the exact continuation call is printed. Check the reason on status "unbound". Request section "workspace" only when asked for progress in known child folders in unified mode.',
  ],
  [
    { name: 'mem_admin', schema: spec.ADMIN_OUTPUT },
    'Low-frequency vault maintenance: lint (read-only unless report=true and/or prune=true), index status/rebuild, bind (show/local/fork/retain), the project list, promote a note into Methods/, the pending job queue with an explicit retry, and curation (operation "status" reads the private cursor and review queue without scanning; "scan" runs one bounded pass and writes the navigation view). Choose a proposalId present in proposals.items for the interactive review command. A parked curation proposal is reviewed only by that command, never from here. hot (operation "status" reports the hot file fill level, its per-zone entry and pointer counts and what could still be moved; "compact" folds its pointer lines and archives the oldest movable entries from 已完成 and 进行中, which is the recovery path a hot-over-capacity refusal names). Ask before binding in legacy mode. Unified mode supports only bind (show), projects, promote, hot and feedback. Feedback reports actual agent use, never user approval. Never enable sharing or capture for the user.',
  ],
]

/**
 * @param {Record<string, any>} services
 * @param {string} name
 * @param {Record<string, any>} [args]
 * @param {{ signal?: AbortSignal, [key: string]: any }} [exec]
 * @returns {Promise<any>}
 */
export async function executeMemoryTool(services, name, args = {}, exec) {
  if (!Object.hasOwn(spec.TOOL_PARAMETERS, name)) {
    throw new RangeError(
      `unknown tool ${JSON.stringify(name)}; this server exposes ${spec.TOOL_NAMES.join(', ')}`,
    )
  }
  const safeArgs = args === undefined || args === null ? {} : args
  if (typeof safeArgs !== 'object' || Array.isArray(safeArgs)) {
    throw new TypeError(`${name} arguments must be an object`)
  }
  spec.assertKnownArguments(name, safeArgs)
  spec.assertNotAborted(exec)
  const plan = blood('dispatch', {
    name,
    action: typeof safeArgs.action === 'string' ? safeArgs.action : '',
    scoped: safeArgs.scope !== undefined,
    filtered: safeArgs.projectId != null,
  })
  if (!spec.SERVICE_KEYS.includes(plan.service)) throw new Error('Unknown memory service')
  if (plan.service === 'admin') spec.assertAdminArguments(safeArgs, plan)
  const forwarded = {}
  for (const key of plan.required) forwarded[key] = safeArgs[key]
  for (const key of plan.optional) if (safeArgs[key] !== undefined) forwarded[key] = safeArgs[key]
  for (const key of plan.flags) forwarded[key] = safeArgs[key] ?? false
  if (plan.default_key && forwarded[plan.default_key] === undefined)
    forwarded[plan.default_key] = plan.default_value
  if (plan.service === 'search') {
    forwarded.scope ??= 'project'
    forwarded.includeHistory ??= false
    forwarded.limit ??= spec.DEFAULT_SEARCH_LIMIT
    if (plan.implicit) Object.defineProperty(forwarded, spec.IMPLICIT_SCOPE, { value: true })
  }
  const value = await services[plan.service](forwarded, exec?.signal, exec)
  return plan.service === 'search' ? spec.searchEnvelope(value) : value
}

/** @param {object} ctx @param {object} services @returns {Function[]} */
export function registerTools(ctx, services) {
  const tools = ctx !== null && typeof ctx?.get === 'function' ? ctx.get('tools') : undefined
  if (tools === null || tools === undefined || typeof tools.register !== 'function') {
    throw new TypeError(
      "registerTools requires a Cordis context with the tools service (inject: ['tools'])",
    )
  }
  for (const key of spec.SERVICE_KEYS) {
    if (typeof services?.[key] !== 'function') {
      throw new RangeError(`registerTools requires services.${key} to be a function`)
    }
  }
  const disposers = DEFINITIONS.map(([{ name, schema }, description]) => {
    const definition = {
      name,
      description,
      parameters: spec.TOOL_PARAMETERS[name],
      output: { schema, render: spec.renderJson },
      async execute(args, exec) {
        return executeMemoryTool(services, name, args, exec)
      },
    }
    return tools.register(defineTool(definition))
  })
  if (typeof ctx.effect === 'function' && typeof services.close === 'function') {
    ctx.effect(() => () => {
      void services.close()
    })
  }
  return disposers
}
