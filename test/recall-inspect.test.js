import assert from 'node:assert/strict'
import test from 'node:test'
import { describeRecall } from '../scripts/check-codex-recall.mjs'
const hooks = ['sessionStart', 'userPromptSubmit', 'stop'].map((eventName) => ({
  eventName,
  trustStatus: 'trusted',
  enabled: true,
  key: 'dsh-obsidian-mem@dsh-obsidian-mem-local:hooks/hooks.json:' + eventName,
}))
const facts = {
  model: 'gpt-6.3-astra',
  guide: true,
  skill: false,
  hooks,
  tools: ['mem_read', 'mem_search'],
  approvalPolicy: 'never',
}
test('registered, trusted, selected and executed are distinct observations', () => {
  const report = describeRecall(facts)
  assert.equal(report.expected.mode, 'autonomous')
  assert.equal(report.execution, 'unverified')
  const global = describeRecall({ ...facts, guideSource: 'global' })
  assert.equal(global.expected.guidance, 'global')
  assert.equal(global.withKnownCapabilities.guidance, 'global')
  assert.equal(report.stop, 'trusted')
  assert.ok(report.warnings.includes('approval-unverified'))
  const missing = describeRecall({ ...facts, tools: ['mem_read'], guide: false })
  assert.equal(missing.expected.mode, 'autonomous')
  assert.equal(missing.withKnownCapabilities.mode, 'automatic')
  assert.ok(missing.warnings.includes('reader-unavailable'))
  assert.ok(missing.warnings.includes('project-rule-unconfirmed'))
})
test('the report ignores unrelated hooks, distinguishes Stop and never grants approval', () => {
  const missing = describeRecall({
    ...facts,
    tools: [],
    hooks: [
      ...hooks.map((h) => ({ ...h, trustStatus: 'modified' })),
      ...hooks.map((h) => ({ ...h, key: 'other@elsewhere:abc' })),
    ],
  })
  assert.equal(missing.stop, 'modified')
  assert.equal(missing.withKnownCapabilities.mode, 'unavailable')
  assert.ok(missing.warnings.includes('review-hooks'))
  const limited = describeRecall({ ...facts, model: 'unknown', hooks: [hooks[1]] })
  assert.equal(limited.withKnownCapabilities.mode, 'assisted')
  assert.equal(limited.stop, 'absent')
  const single = describeRecall({ ...facts, model: 'unknown', hooks: [hooks[2]] })
  assert.equal(single.withKnownCapabilities.mode, 'autonomous')
  assert.equal(single.stop, 'trusted')
})
test('disabled or modified hooks cannot make a separate active hook look unavailable', () => {
  const d = describeRecall({
    ...facts,
    hooks: [{ ...hooks[2], enabled: false }, hooks[2], hooks[2]],
  })
  assert.equal(d.stop, 'trusted')
  assert.ok(d.warnings.includes('duplicate-hooks'))
  assert.equal(
    describeRecall({ ...facts, override: 'assisted', hooks: [] }).withKnownCapabilities.mode,
    'autonomous',
  )
})
