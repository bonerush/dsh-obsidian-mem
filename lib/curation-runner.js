// @ts-check
// Shared single-flight curation and 5-minute cooldown automatic review runner.
//
// `lib/index.js`, `antigravity/panel-host.mjs`, and `adapters/worker-runtime.mjs`
// share this guard so changed-path hints, due curation scans, and background
// `autoReviewQueue` passes obey one per-project single-flight rule and one
// measured five-minute cooldown across all host adapters.
import { recordDiagnostic } from './debug.js'
import { resolveReviewRoute } from './route-state.js'

/**
 * How long one project waits between automatic review passes, in milliseconds.
 *
 * Spec R7's measured bound: five minutes per project, so a busy write path cannot
 * turn the reviewer into a burst of model calls. It is a constant, not a config key:
 * a bound an operator can raise is not a bound.
 */
export const AUTO_REVIEW_COOLDOWN_MS = 5 * 60 * 1000

/**
 * Create a single-flight automatic curation + cooldown-gated review runner.
 *
 * @param {object} options - runtime wiring seams.
 * @param {object} options.config - validated plugin config.
 * @param {string} options.dataRoot - plugin private data root.
 * @param {() => object} [options.getServices] - late-bound resolver returning `{ curateForBinding, autoReviewQueue }`.
 * @param {object} [options.services] - direct services object when already built.
 * @param {object} [options.diagnostics] - diagnostics ring for content-free error records.
 * @param {() => unknown} [options.getLlm] - LLM route resolver evaluated at review time.
 * @param {() => number} [options.now] - epoch milliseconds clock seam.
 * @param {Map<string, number>} [options.startedAt] - optional per-project cooldown map (persists across reloads when shared).
 * @param {boolean} [options.awaitReview] - when true, `curateNow` awaits the launched review pass before settling.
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

  /**
   * Ask for one bounded automatic review pass after a curation pass settles.
   *
   * @param {object} binding - the bound project whose queue may be drained.
   * @returns {Promise<void>} resolves once the pass is launched (or completed when `awaitReview` is true).
   */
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

  /**
   * Run one single-flight bounded curation pass for `binding` and follow up with
   * cooldown-gated automatic review.
   *
   * @param {object} binding - the bound project.
   * @param {object} [passOptions] - options forwarded to `services.curateForBinding`.
   * @returns {Promise<void>} resolves after the curation pass settles (never rejects).
   */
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
