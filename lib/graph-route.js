import { fail, guardRequest, ok, payloadOf, registerStaticAssets } from './route-guard.js'

/**
 * @param {object} ctx
 * @param {object} options
 * @param {object} options.activity
 * @param {Function} options.resolveBinding
 * @param {object} options.services
 * @param {string[]} [options.assets]
 * @returns {Function}
 */
export function registerGraphRoute(ctx, { activity, resolveBinding, services, assets } = {}) {
  const disposeAssets = registerStaticAssets(
    ctx,
    assets ?? [
      './graph-worker.js',
      './graph-renderer.js',
      './graph-palette.js',
      './graph-recall.js',
      './graph-settings.js',
    ],
    import.meta.url,
    'graph asset unavailable',
  )
  const disposeGraph = ctx.webServer.register({
    kind: 'exact',
    path: '/obsidian-mem/graph',
    handler: async (request, response) => {
      if (!guardRequest(request, response, ['POST'])) return
      try {
        const payload = await payloadOf(request)
        const sessionId = payload.sessionId
        if (typeof sessionId !== 'string' || sessionId.length > 180 || sessionId === '')
          throw new RangeError('sessionId required')
        const session = ctx.sessions.get(sessionId)
        if (session == null) return fail(response, 404, 'session-missing', 'session unavailable')
        const cwd = session.header?.cwd
        const selection = await services.selectionFor?.(
          cwd,
          () => ctx.sessions.get(sessionId)?.header?.cwd,
        )
        if (selection && !cwd) throw new RangeError('session has no working directory')
        if (payload.action === 'activity') {
          const cursor =
            Number.isSafeInteger(payload.cursor) && payload.cursor >= 0 ? payload.cursor : 0
          // Legacy activity windows can contain paths from a previous area.
          return ok(
            response,
            selection ? { events: [], cursor } : activity.since(sessionId, cursor),
          )
        }
        if (payload.action !== undefined && payload.action !== 'snapshot')
          throw new RangeError('unknown graph action')
        const scope = payload.scope ?? 'project'
        if (scope !== 'project' && scope !== 'all') throw new RangeError('invalid graph scope')
        if (typeof cwd !== 'string' || cwd === '')
          throw new RangeError('session has no working directory')
        if (selection) return ok(response, await services.contextGraph(selection))
        const binding = await resolveBinding(cwd)
        if (scope === 'project' && binding?.kind !== 'bound') {
          return ok(response, {
            nodes: [],
            edges: [],
            truncated: false,
            total: 0,
            unbound: true,
            reason: binding?.reason ?? null,
          })
        }
        const index = await services.indexForBinding(binding?.kind === 'bound' ? binding : null)
        return ok(response, await index.graph({ scope }))
      } catch (error) {
        const badInput = error instanceof SyntaxError || error instanceof RangeError
        fail(
          response,
          badInput ? 400 : 503,
          badInput ? 'bad-request' : typeof error?.code === 'string' ? error.code : 'unavailable',
          badInput ? error.message : 'memory graph unavailable',
        )
      }
    },
  })
  return () => {
    disposeGraph()
    for (const dispose of disposeAssets) dispose()
  }
}
