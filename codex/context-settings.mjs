// @ts-check
import { basename } from 'node:path'
import { resolveMemoryContext } from '../lib/context-identity.js'
import { memoryPolicyTarget, readMemoryPolicy, updateMemoryPolicy } from '../lib/context-policy.js'
import { sha256Hex } from '../lib/registry.js'
import { csrfJsonRefusal, payloadOf, reply } from '../lib/route-guard.js'

const actions = [
  'enable',
  'disable',
  'enable-history',
  'disable-history',
  'enable-capture',
  'disable-capture',
  'exclude',
  'include',
]
async function current({ cwd, config, dataRoot, home }) {
  const location = { vaultRoot: config.vaultPath, dataRoot, home }
  const policy = await readMemoryPolicy(location)
  const vaultId = await memoryPolicyTarget(location)
  const context = vaultId ? await resolveMemoryContext({ ...location, cwd }) : null
  const projectId = context?.binding?.registered ? context.binding.projectId : null
  const { enabled, history, capture, generation } = policy
  const revision = sha256Hex(
    JSON.stringify([vaultId, config.vaultPath, generation, projectId, context?.areaId]),
  )
  return {
    location,
    projectId,
    expected: { vaultId, generation },
    value: {
      enabled,
      history,
      capture,
      revision,
      available: !!vaultId,
      folder: basename(cwd),
      vault: config.vaultPath,
      source: context?.source ?? null,
      project: context?.binding?.displayName ?? null,
      excluded: policy.excludedProjects.includes(projectId),
      canExclude: !!projectId,
    },
  }
}

/** This endpoint is mounted only inside the authenticated loopback panel.
 * The browser cannot nominate a vault, an arbitrary path or a foreign ID.
 */
export async function contextSettings(request, response, settings) {
  if (!['GET', 'POST'].includes(request.method)) return reply(response, 405, { ok: false })
  const save = request.method === 'POST'
  if (save) {
    const refusal = csrfJsonRefusal(request, { header: 'x-obsidian-mem-panel', value: '1' })
    if (refusal) return reply(response, refusal.status, { ok: false })
  }
  try {
    const payload = save ? await payloadOf(request, 512) : null
    let snapshot = await current(settings())
    if (save) {
      const { value, location, projectId, expected } = snapshot
      const action = payload?.action
      const confirm = action === 'enable-history'
      if (
        !actions.includes(action) ||
        typeof payload.revision !== 'string' ||
        Object.keys(payload).length !== (confirm ? 3 : 2) ||
        (confirm && payload.confirmHistory !== true)
      )
        return reply(response, 400, { ok: false })
      if (!value.available || value.revision !== payload.revision)
        return reply(response, 409, { ok: false })
      const targeting = ['exclude', 'include'].includes(action)
      if (targeting && (!projectId || !value.enabled)) return reply(response, 409, { ok: false })
      await updateMemoryPolicy(
        {
          ...location,
          action,
          ...(targeting ? { projectId } : {}),
          ...(confirm ? { confirmHistory: true } : {}),
        },
        expected,
      )
      snapshot = await current(settings())
    }
    return reply(response, 200, { ok: true, value: snapshot.value })
  } catch (error) {
    const code = error?.code
    const status =
      error instanceof SyntaxError || error instanceof RangeError
        ? 400
        : ['policy-version', 'policy-locked', 'policy-enable-first'].includes(code)
          ? 409
          : 503
    return reply(response, status, { ok: false })
  }
}
