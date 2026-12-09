// @ts-check

import { recordDiagnostic } from './debug.js'
import { resolveReviewRoute } from './route-state.js'

export const AUTO_REVIEW_COOLDOWN_MS = 5 * 60 * 1000

/**
 * @param {object} options
 * @param {object} options.config
 * @param {string} options.dataRoot
 * @param {() => object} [options.getServices]
 * @param {object} [options.services]
 * @param {object} [options.diagnostics]
 * @param {() => unknown} [options.getLlm]
 * @param {() => number} [options.now]
 * @param {Map<string, number>} [options.startedAt]
 * @param {boolean} [options.awaitReview]
 * @returns {{
 *   curateNow: (binding: object, passOptions?: object) => Promise<void>,
 *   curateChanged: (binding: object, paths: string[], context?: { route?: object }) => Promise<void>,
 *   curateDue: (binding: object) => Promise<void>,
 *   maybeAutoReview: (binding: object) => Promise<void>,
 *   dispose: () => void,
 * }} runner controls.
 */
export function createAutoCurationRunner({
  config,
  dataRoot,
  getServices,
  services,
  diagnostics,
  getLlm,
  now = Date.now,
  startedAt = new Map(),
  awaitReview = false,
}) {
  const resolveServices =
    typeof getServices === 'function' ? getServices : () => /** @type {any} */ (services)
  /** @type {Set<string>} */
  const curationInFlight = new Set()
  /** @type {Set<string>} */
  const autoReviewInFlight = new Set()
  let disposed = false
  /** @param {object} binding @returns {Promise<void>} */
  async function maybeAutoReview(binding) {
    if (disposed || config?.autoReview === false) return
    const projectId = /** @type {any} */ (binding)?.projectId
    if (typeof projectId !== 'string' || projectId === '') return
    if (autoReviewInFlight.has(projectId)) return
    const nowMs = now()
    const lastStarted = startedAt.get(projectId)
    if (typeof lastStarted === 'number' && nowMs - lastStarted < AUTO_REVIEW_COOLDOWN_MS) return
    const route = await resolveReviewRoute({
      config,
      dataRoot,
      projectId,
    })
    if (route === null || disposed || autoReviewInFlight.has(projectId)) return
    autoReviewInFlight.add(projectId)
    startedAt.set(projectId, nowMs)
    const llm = typeof getLlm === 'function' ? getLlm() : null
    const reviewTask = Promise.resolve()
      .then(() => resolveServices().autoReviewQueue(binding, { llm }))
      .catch((error) => {
        recordDiagnostic(diagnostics, 'curation', {
          outcome: 'failed',
          code: typeof error?.code === 'string' ? error.code : undefined,
          projectId,
        })
      })
      .finally(() => autoReviewInFlight.delete(projectId))
    if (awaitReview) await reviewTask
  }
  /** @param {object} binding @param {object} [passOptions] @returns {Promise<void>} */
  function curateNow(binding, passOptions = {}) {
    const projectId = /** @type {any} */ (binding)?.projectId
    if (disposed || typeof projectId !== 'string' || projectId === '') {
      return Promise.resolve()
    }
    if (curationInFlight.has(projectId)) return Promise.resolve()
    curationInFlight.add(projectId)
    return Promise.resolve()
      .then(() => resolveServices().curateForBinding(binding, passOptions))
      .then(() => maybeAutoReview(binding))
      .catch((error) => {
        recordDiagnostic(diagnostics, 'curation', {
          outcome: 'failed',
          code: typeof error?.code === 'string' ? error.code : undefined,
          projectId,
        })
      })
      .finally(() => curationInFlight.delete(projectId))
  }
  const curateChanged = (binding, paths, context) =>
    curateNow(binding, { changedPaths: paths, route: context?.route })
  const curateDue = (binding) => curateNow(binding, { dueOnly: true })
  return {
    curateNow,
    curateChanged,
    curateDue,
    maybeAutoReview,
    dispose() {
      disposed = true
    },
  }
}
