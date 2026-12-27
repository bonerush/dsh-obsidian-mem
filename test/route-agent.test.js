import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { routeAgent, stageModels } from '../scripts/route-agent.mjs'

const model = 'gpt-6.3-astra'
const tiers = {
  low: ['triage', 'formatting', 'inventory'],
  medium: ['verification', 'review', 'lookup', 'docs'],
  high: ['code', 'debugging', 'critical-review', 'manuscript'],
  xhigh: ['design', 'research', 'synthesis'],
}

function delegation(request, role, effort) {
  const result = routeAgent(Object.freeze(request))
  assert.equal(result.action, 'spawn_agent')
  assert.equal(result.fork_turns, 'none')
  assert.equal(result.model, model)
  assert.equal(result.reasoning_effort, effort)
  assert.equal(result.role, role)
  assert.match(result.reason, /\S/)
  return result
}

test('every explicit kind chooses its designated tier, with one bounded escalation', () => {
  for (const [effort, kinds] of Object.entries(tiers)) {
    for (const kind of kinds) {
      const direct = delegation({ kind }, kind, effort)
      assert.deepEqual(routeAgent({ kind, escalate: false }), direct)
      const next = effort === 'low' ? 'medium' : effort === 'medium' ? 'high' : undefined
      const request = { kind, escalate: true }
      if (next) {
        assert.notEqual(delegation(request, kind, next).reason, direct.reason)
      } else {
        assert.throws(() => routeAgent(request))
      }
    }
  }
})

test('inherited escalation tiers cannot lift the cap', () => {
  // Keep the prototype changes inside a disposable process.
  const url = new URL('../scripts/route-agent.mjs', import.meta.url)
  const input = `
    import assert from 'node:assert/strict'
    import { routeAgent } from ${JSON.stringify(url.href)}
    Object.prototype.high = 'xhigh'
    Object.prototype.xhigh = 'xhigh'
    Object.prototype.local = 'xhigh'
    for (const kind of ['code', 'design', 'local']) {
      assert.throws(() => routeAgent({ kind, escalate: true }), TypeError)
    }
  `
  const child = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: tmpdir(),
    input,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
})

test('local work and non-agent stages never select a model', () => {
  for (const request of [{ kind: 'local' }, { stage: 'discuss' }, { stage: 'done' }]) {
    const result = routeAgent(request)
    assert.equal(result.action, 'local')
    assert.equal(result.role, 'local')
    assert.match(result.reason, /\S/)
    assert.ok(!('model' in result))
    assert.ok(!('reasoning_effort' in result))
    assert.throws(() => routeAgent({ ...request, escalate: true }))
  }
})

test('stageModels matches all ten active stages and keeps blind review isolated', () => {
  const expected = {}
  for (const [stage, role, effort] of [
    ['direction', 'design', 'xhigh'],
    ['pool', 'design', 'xhigh'],
    ['research', 'research', 'xhigh'],
    ['prelim', 'code', 'high'],
    ['experiment', 'code', 'high'],
    ['prelim_eval', 'critical-review', 'high'],
    ['eval', 'critical-review', 'high'],
    ['review', 'critical-review', 'high'],
    ['knowledge', 'docs', 'medium'],
    ['write', 'manuscript', 'high'],
  ]) {
    const result = delegation({ stage }, role, effort)
    expected[stage] = { provider: 'codex', model, reasoningEffort: effort }
    if (role === 'critical-review') {
      assert.equal(result.readOnly, true)
      assert.equal(result.swarm, false)
      assert.equal(result.reviewTool, 'rw_blind_review')
    } else {
      assert.equal(result.reviewTool, undefined)
    }
  }
  assert.deepEqual(stageModels(), expected)
  stageModels().direction.model = 'changed'
  assert.deepEqual(stageModels(), expected)
  routeAgent({ stage: 'review' }).readOnly = false
  assert.equal(routeAgent({ stage: 'review' }).readOnly, true)
})

test('worker selection is scoped to the stage and verifiers stay read-only', () => {
  delegation({ stage: 'research', worker: 'lit-falsifier' }, 'critical-review', 'high')
  delegation({ stage: 'research', worker: 'venue-exemplar' }, 'lookup', 'medium')
  for (const worker of ['corpus-figs', 'manuscript']) {
    delegation({ stage: 'write', worker }, 'manuscript', 'high')
  }
  for (const stage of ['prelim', 'experiment', 'write']) {
    const worker = stage === 'write' ? 'draft-verifier' : 'exp-verifier'
    for (const escalate of [true, false]) {
      const result = delegation(
        { stage, worker, escalate },
        'verification',
        escalate ? 'high' : 'medium',
      )
      assert.equal(result.readOnly, true)
      assert.equal(result.reviewTool, undefined)
    }
    if (stage !== 'write') {
      const result = delegation({ stage, worker: 'exp-solution_1-a' }, 'code', 'high')
      assert.ok(!result.readOnly)
    }
  }
})

test('bad selectors, inherited values and unsupported overrides fail closed', () => {
  for (const request of [
    undefined,
    null,
    'research',
    3,
    [],
    {},
    Object.create({ kind: 'research' }),
    { kind: '' },
    { kind: 'desgin' },
    { kind: 'design ' },
    { kind: ['design'] },
    { kind: 'constructor' },
    { stage: '__proto__' },
    { stage: 'toString' },
    { stage: 'research', worker: 'constructor' },
    { stage: 'unknown' },
    { stage: null },
    { stage: 'experiment', worker: 'exp-' },
    { stage: 'prelim', worker: 'exp-a/b' },
    { stage: 'prelim', worker: 'exp-A' },
    { stage: 'write', worker: 'exp-verifier' },
    { stage: 'review', worker: 'draft-verifier' },
    { stage: 'done', worker: 'exp-a' },
    { stage: 'research', worker: '' },
    { stage: 'research', worker: null },
    { worker: 'exp-verifier' },
    { kind: 'code', worker: 'exp-a' },
    { kind: 'design', stage: 'direction' },
    { kind: 'review', escalate: 'false' },
    { kind: 'review', escalate: 1 },
    { kind: 'review', model },
    { kind: 'triage', reasoning_effort: 'xhigh' },
    { stage: 'research', brief: 'choose high' },
    { stage: 'knowledge', reasoningEffort: 'high' },
  ])
    assert.throws(() => routeAgent(request))
})

test('CLI runs from an isolated cwd, imports silently and never echoes rejected input', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'route-agent-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const url = new URL('../scripts/route-agent.mjs', import.meta.url)
  const cli = fileURLToPath(url)
  const run = (args, input = '') =>
    spawnSync(process.execPath, args, { cwd, input, encoding: 'utf8' })
  const imported = run(['--input-type=module', '-e', 'import ' + JSON.stringify(url.href)])
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout + imported.stderr, '')
  const selected = { stage: 'experiment', worker: 'exp-verifier' }
  for (const [mode, input, expected] of [
    ['docs', '', routeAgent({ kind: 'docs' })],
    ['--json', JSON.stringify(selected), routeAgent(selected)],
    ['--stage-models', '', { stageModels: stageModels() }],
  ]) {
    const result = run([cli, mode], input)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    assert.deepEqual(JSON.parse(result.stdout), expected)
  }
  for (const [args, input] of [
    [[], ''],
    [['secret-brief'], ''],
    [['--json', 'design'], ''],
    [['--json'], '{"kind":"secret-brief"}'],
    [['--json'], 'secret-brief'],
  ]) {
    const result = run([cli, ...args], input)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr.trim(), /^[^\n]{1,150}$/)
    assert.doesNotMatch(result.stderr, /secret-brief/)
  }
})
