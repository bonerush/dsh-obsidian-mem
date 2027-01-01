// @ts-check
import { resolveMemoryContext } from './context-identity.js'
import { readMemoryPolicy } from './context-policy.js'
import { contextAccess } from './context-search.js'
import { bindingForContext, contextFields, ensureContextTarget } from './context-write.js'
import { captureDirectory } from './paths.js'
import { MemoryError, normalizeType, requireText } from './routing.js'

/** Load a fresh immutable selection for a single operation, never "last active" state. */
export async function memorySelection(
  s,
  cwd,
  { force = false, forWrite = false, getCwd = () => cwd } = {},
) {
  // Unlike background capture, explicit requests accept a verified directory alias.
  const before = captureDirectory(cwd, true)
  const location = { vaultRoot: s.config.vaultPath, home: s.home, dataRoot: s.dataRoot }
  const policy = await readMemoryPolicy(location)
  if (!policy.enabled && !force) return null
  const context = await resolveMemoryContext({ ...location, cwd, forWrite })
  if (getCwd() !== cwd || captureDirectory(cwd, true) !== before)
    throw new MemoryError('context-changed', 'The workspace changed before selection')
  if (s.binding && s.binding.projectId !== context.binding?.projectId) {
    throw new MemoryError('context-mismatch', 'Working directory and selected project disagree')
  }
  // A directory can be replaced at the same path while a query is in flight.
  // Recheck its physical identity as well as the live host and vault policy.
  const check = async (expectedContext = context) => {
    const verified =
      expectedContext.kind === 'blocked'
        ? expectedContext
        : await resolveMemoryContext({ ...location, cwd, expectedContext })
    const current = await readMemoryPolicy(location)
    if (
      policy.generation !== current.generation ||
      getCwd() !== cwd ||
      (expectedContext.kind !== 'blocked' && verified.kind === 'blocked')
    )
      throw new MemoryError(
        'context-changed',
        'Memory settings or workspace changed during this request',
      )
    return verified
  }
  const key = [context.vaultRoot, context.kind, context.areaId, policy.generation].join('\0')
  return { policy, context, check, key }
}

/** A blocked request must not fall through to a legacy write or a wider search. */
export function requireSelection(selection) {
  const { context } = selection
  if (context.kind === 'blocked')
    throw new MemoryError(
      'context-unavailable',
      'Cannot resolve a safe memory location (' + context.reason + ')',
    )
  return context
}

/** Check the note read from disk before projecting sections, snippets or metadata. */
export async function readGuard(selection) {
  if (!selection) return undefined
  return (await contextAccess(requireSelection(selection), selection.policy)).check
}

/** A foreground agent save still observes project exclusions. The scoped
 * target already checks policy generation under lock. Legacy targets need
 * the same protection when unified mode is off but exclusions remain. */
export async function protectAgentProject({ config, home, dataRoot }, project) {
  const check = async () => {
    const policy = await readMemoryPolicy({ vaultRoot: config.vaultPath, home, dataRoot })
    if (policy.enabled !== !!project.areaId || policy.excludedProjects.includes(project.projectId))
      throw new MemoryError('agent-memory-skipped', 'This project does not allow proactive saving.')
  }
  await check()
  if (project.areaId) return project
  return {
    ...project,
    async checkTarget(identity) {
      await project.checkTarget?.(identity)
      await check()
    },
  }
}

/** Hide excluded identities from the model even when it asks for the project directory. */
export function projectList(rows, selection) {
  if (!selection) return rows
  const current = requireSelection(selection).binding?.projectId
  const hidden = new Set(selection.policy.excludedProjects)
  return rows.filter(
    (row) => row.projectId === current || (!hidden.has(current) && !hidden.has(row.projectId)),
  )
}

/** Limit model-facing maintenance to operations with a verified projection.
 * Project-wide queues and reports contain paths from other areas, including
 * private titles. A plain project binding is insufficient to filter them.
 */
export function adminContext(selection, args, signal) {
  if (!selection) return null
  const action = args.action
  if (action === 'bind' && (args.mode ?? 'show') === 'show') return selection.context
  if (!['hot', 'promote', 'projects', 'feedback'].includes(action))
    throw new MemoryError(
      'context-admin',
      'This project-wide action is unavailable in unified mode',
    )
  const context = requireSelection(selection)
  if (action === 'projects' || action === 'feedback') return null
  if (context.kind === 'new-project' || context.binding?.registered === false)
    throw new MemoryError('not-bound', 'There is no saved area to maintain yet')
  if (
    action === 'promote' &&
    selection.policy.excludedProjects.includes(context.binding?.projectId)
  )
    throw new MemoryError('context-restricted', 'Excluded projects cannot publish shared methods')
  return bindingForContext(context, async () => {
    signal?.throwIfAborted?.()
    return selection.check()
  })
}

/** A request must carry content before reserving a real project. Recheck inside the write lock. */
export async function contextWriter(
  s,
  cwd,
  tool,
  args,
  signal,
  getCwd = () => cwd,
  writeGuard = null,
) {
  signal?.throwIfAborted?.()
  const initial = await memorySelection(s, cwd, { getCwd })
  // A Desktop runtime root cannot enroll, bootstrap, select a child area
  // or fall back to a legacy write. Check it again under the actual lock.
  const verifyRoot = async (context) => {
    if (
      context?.kind !== 'project' ||
      !context.atRoot ||
      context.root !== cwd ||
      !context.binding?.registered ||
      !context.binding.hubVerified ||
      !(await writeGuard())
    ) {
      throw new MemoryError(
        'cwd-unverified',
        'No current, registered project root for this write. Leave memory unchanged.',
      )
    }
  }
  if (writeGuard) await verifyRoot(initial?.context)
  if (!initial) {
    if (args.memoryScope !== undefined || args.memoryShare !== undefined)
      throw new MemoryError('context-disabled', 'Enable unified memory before using scope fields')
    return null
  }
  const origin = requireSelection(initial)
  if (tool === 'mem_write') {
    if (!['doc', 'decision', 'gotcha', 'convention', 'glossary'].includes(normalizeType(args.type)))
      throw new RangeError('Unsupported memory type')
    requireText(args.title, 'title')
    requireText(args.body, 'body')
    contextFields(
      {
        areaId: origin.areaId,
        projectId: origin.kind === 'personal' ? null : origin.binding?.projectId,
      },
      args,
    )
    if (origin.kind === 'new-project' && (args.id !== undefined || args.supersedes !== undefined))
      throw new MemoryError('note-not-found', 'There are no prior notes in this new project')
  } else requireText(args.text, 'text')
  await initial.check()
  signal?.throwIfAborted?.()
  const location = { cwd, vaultRoot: s.config.vaultPath, dataRoot: s.dataRoot, home: s.home }
  const resolved = await resolveMemoryContext({
    ...location,
    forWrite: true,
    expectedContext: origin,
  })
  if (resolved.kind === 'blocked') requireSelection({ context: resolved })
  const binding = bindingForContext(resolved, async () => {
    signal?.throwIfAborted?.()
    const current = await initial.check(resolved)
    if (writeGuard) await verifyRoot(current)
    return current
  })
  return ensureContextTarget(binding, location)
}
