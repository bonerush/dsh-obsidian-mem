import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { blood } from '../lib/blood.js'
import { TOOL_PARAMETERS, ADMIN_ACTION_PARAMETERS } from '../lib/tool-schema.js'

test('the shipped Blood module matches its source and requires no compiler at runtime', () => {
  const script = fileURLToPath(new URL('../scripts/build-blood.mjs', import.meta.url))
  execFileSync(process.execPath, [script, '--check'], { env: { PATH: '' } })
})

test('the Blood call plans exactly cover the public schemas and each maintenance action', () => {
  for (const [name, schema] of Object.entries(TOOL_PARAMETERS)) {
    const plan = blood('dispatch', { name, action: '', scoped: false, filtered: false })
    assert.equal(plan.service, name.slice(4))
    assert.deepEqual(
      plan.required,
      Object.keys(schema).filter((k) => schema[k].required),
    )
    if (name === 'mem_admin') continue
    assert.deepEqual(
      plan.optional,
      Object.keys(schema).filter((k) => !schema[k].required),
    )
  }
  assert.deepEqual(Object.keys(ADMIN_ACTION_PARAMETERS), TOOL_PARAMETERS.mem_admin.action.enum)
  for (const [action, keys] of Object.entries(ADMIN_ACTION_PARAMETERS)) {
    const plan = blood('dispatch', { name: 'mem_admin', action, scoped: false, filtered: false })
    assert.deepEqual([...plan.optional, ...plan.flags], keys)
  }
})

test('a failed or malformed calculation cannot contaminate subsequent tool calls', () => {
  assert.throws(() => blood('dispatch', {}), /Invalid Blood request/u)
  assert.throws(() => blood('unknown', {}), /Invalid Blood request/u)
  const call = { name: 'mem_search', action: '记忆'.repeat(100000), scoped: false, filtered: false }
  assert.equal(blood('dispatch', call).service, 'search')
  assert.equal(blood('dispatch', { ...call, name: 'mem_log', action: '' }).service, 'log')
})
