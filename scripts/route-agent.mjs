import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const model = 'gpt-6.3-astra'
const efforts = {
  triage: 'low',
  formatting: 'low',
  inventory: 'low',
  verification: 'medium',
  review: 'medium',
  lookup: 'medium',
  docs: 'medium',
  code: 'high',
  debugging: 'high',
  'critical-review': 'high',
  manuscript: 'high',
  design: 'xhigh',
  research: 'xhigh',
  synthesis: 'xhigh',
}

const stages = {
  direction: 'design',
  pool: 'design',
  research: 'research',
  prelim: 'code',
  prelim_eval: 'critical-review',
  experiment: 'code',
  eval: 'critical-review',
  knowledge: 'docs',
  write: 'manuscript',
  review: 'critical-review',
  discuss: 'local',
  done: 'local',
}

function workerRole(stage, worker) {
  if (stage === 'research') {
    if (worker === 'lit-falsifier') return 'critical-review'
    if (worker === 'venue-exemplar') return 'lookup'
  }
  if (stage === 'write') {
    if (worker === 'corpus-figs' || worker === 'manuscript') return 'manuscript'
    if (worker === 'draft-verifier') return 'verification'
  }
  if (stage === 'prelim' || stage === 'experiment') {
    // This reserved name also matches the solution slug pattern.
    if (worker === 'exp-verifier') return 'verification'
    if (/^exp-[a-z0-9_-]+$/.test(worker)) return 'code'
  }
  throw new TypeError('Unknown worker for this stage')
}

function selectRole(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('Expected a request object')
  }
  // A selector must be explicit. Inherited defaults must never upgrade a request.
  const fields = Object.create(null)
  for (const key of Reflect.ownKeys(request)) {
    if (!['kind', 'stage', 'worker', 'escalate'].includes(key)) {
      throw new TypeError('Unknown request field')
    }
    const { value } = Object.getOwnPropertyDescriptor(request, key)
    if (typeof value !== (key === 'escalate' ? 'boolean' : 'string')) {
      throw new TypeError('Invalid selector or escalation type')
    }
    fields[key] = value
  }
  const { kind, stage, worker, escalate = false } = fields
  if (kind !== undefined) {
    if (stage !== undefined || worker !== undefined) throw new TypeError('Choose kind or stage')
    if (kind !== 'local' && !Object.hasOwn(efforts, kind)) throw new TypeError('Unknown kind')
    return { role: kind, escalate }
  }
  if (!Object.hasOwn(stages, stage)) throw new TypeError('Missing or unknown stage')
  const role = worker === undefined ? stages[stage] : workerRole(stage, worker)
  return { role, stage, worker, escalate }
}

/**
 * Plan one delegation from trusted selectors, without starting a worker.
 * Set escalate only after a concrete reasoning failure on the original task.
 */
export function routeAgent(request) {
  const { role, stage, worker, escalate } = selectRole(request)
  const source = worker ? stage + '/' + worker : stage || role
  if (role === 'local') {
    if (escalate) throw new TypeError('Local work cannot be escalated')
    return { action: 'local', role, reason: source + ' requires no agent' }
  }

  const base = efforts[role]
  let effort = base
  if (escalate) {
    if (base === 'low') effort = 'medium'
    else if (base === 'medium') effort = 'high'
    else throw new TypeError('Only low and medium effort can be escalated')
  }
  const result = {
    action: 'spawn_agent',
    fork_turns: 'none',
    model,
    reasoning_effort: effort,
    role,
    reason: source + ' selects ' + base + (escalate ? ', escalated to ' + effort : ''),
  }
  // Blind review is a single isolated decision. The tool is a preference for
  // the caller, never a second judge alongside a spawned reviewer.
  if (stage && stages[stage] === 'critical-review') {
    return { ...result, readOnly: true, swarm: false, reviewTool: 'rw_blind_review' }
  }
  if (worker && role === 'verification') return { ...result, readOnly: true }
  return result
}

/** Return fresh Research Workflow stage defaults, excluding non-agent stages. */
export function stageModels() {
  const models = {}
  for (const [stage, role] of Object.entries(stages)) {
    if (role !== 'local')
      models[stage] = { provider: 'codex', model, reasoningEffort: efforts[role] }
  }
  return models
}

function main(args) {
  if (args.length !== 1) throw new TypeError('Expected one kind, --json or --stage-models')
  const [mode] = args
  if (mode === '--stage-models') return { stageModels: stageModels() }
  if (mode === '--json') return routeAgent(JSON.parse(readFileSync(0, 'utf8')))
  return routeAgent({ kind: mode })
}

const entry = process.argv[1]
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2))))
  } catch (error) {
    // JSON.parse error messages may include a fragment of private input.
    console.error(error instanceof TypeError ? error.message : 'Expected a valid JSON request')
    process.exitCode = 1
  }
}
