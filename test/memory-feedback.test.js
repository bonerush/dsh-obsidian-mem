import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const command = (args, env) =>
  promisify(execFile)(process.execPath, ['scripts/bench-memory-feedback.mjs', ...args], { env })
function samples({ n, p50, p95 }, count) {
  assert.equal(n, count)
  assert.ok(p50 >= 0 && p50 <= p95 && Number.isFinite(p95))
}

test('feedback benchmark crosses authorized search, committed event and recovery boundaries offline', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'feedback-sentinel-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let intercepted = 0
  const proxy = createServer((req, res) => {
    intercepted++
    req.resume()
    res.writeHead(502).end()
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  t.after(() => new Promise((resolve) => proxy.close(resolve)))
  const sentinel = 'http://127.0.0.1:' + proxy.address().port
  const { stdout } = await command([], {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: home,
    DSH_HOME: home,
    OBSIDIAN_MEM_VAULT: home,
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: sentinel,
    http_proxy: sentinel,
    HTTPS_PROXY: sentinel,
    https_proxy: sentinel,
    NO_PROXY: '',
    no_proxy: '',
  })
  assert.equal(intercepted, 0)
  assert.deepEqual(await readdir(home), [])
  assert.doesNotMatch(
    stdout,
    /FORBIDDEN_|palette\.properties|ENOENT|提交流程|Maintenance|\/vault\//u,
  )
  const report = JSON.parse(stdout)
  assert.equal(report.provider.model, 'stub')
  assert.ok(report.provider.passages >= 2 && report.provider.queries > 0)
  assert.equal(report.provider.errors, 0)
  assert.equal(report.privacy.unexpected, 0)
  assert.equal(report.privacy.distractors, 4)
  assert.equal(report.exact.hit1, report.exact.n)
  assert.ok(report.exact.n > 0)
  assert.equal(report.cold.hit3, 1)
  samples(report.cold, 1)
  samples(report.warm, 5)
  assert.equal(report.warm.hit3, 5)
  assert.equal(report.warm.requests, 0)
  assert.equal(report.negative.falsePositives, 0)
  assert.equal(report.negative.n, 1)
  assert.equal(report.autoExact.targetExcerpt, 2)
  assert.equal(report.autoExact.hint, 0)
  assert.equal(report.autoParaphrase.targetHint, 1)
  assert.equal(report.autoParaphrase.nearMiss, 1)
  assert.equal(report.autoParaphrase.excerpt, 0)
  assert.deepEqual(report.revoked, { hits: 0, requests: 0 })
  assert.equal(report.noise.queries, 0)
  assert.equal(report.noise.deliveries, 0)
  assert.equal(report.repeated.queries, 1)
  assert.equal(report.repeated.deliveries, 1)
  assert.ok(report.repeated.extraChars > 0 && report.repeated.extraChars <= 200)
  for (const series of [report.noise, report.repeated]) {
    samples(series, 100)
    assert.equal(series.requests, 0)
  }
  assert.equal(report.denied.queries, 0)
  assert.equal(report.denied.deliveries, 0)
  assert.equal(report.denied.requests, 0)
  for (const series of [report.incomplete, report.retry]) {
    samples(series, 3)
    assert.equal(series.queries, 1)
    assert.equal(series.deliveries, 1)
    assert.equal(series.requests, 0)
  }
  assert.equal(report.recovery.exposures, 2)
  assert.equal(report.recovery.associations, 1)
  assert.equal(report.recovery.unknown, 1)
  assert.equal(report.recovery.unknownRate, 0.5)
  assert.equal(report.recovery.unmetRate, null)
  assert.ok(!report.pairs && !report.fixedScopes)
})

test('a model or vault cannot be selected through a benchmark argument', async () => {
  await assert.rejects(command(['--local-qwen', '--vault=external']), /Usage:/u)
})

test('unexpected provider inputs fail the entire study even on lexical fallback', async () => {
  const { withProvider } = await import('../scripts/bench-feedback-fixtures.mjs')
  await assert.rejects(
    withProvider(false, async ({ retrievalProvider }) => {
      const req = request(retrievalProvider.endpoint + '/embed', { method: 'POST', agent: false })
      req.end(JSON.stringify({ model: 'stub', kind: 'passage', texts: ['FORBIDDEN_0'] }))
      const [response] = await once(req, 'response')
      response.resume()
      assert.equal(response.statusCode, 403)
    }),
    /Unexpected embedding payload/u,
  )
})

test('paired synthetic groups preserve all six sets of twelve independent controls', async () => {
  const { feedbackPairs } = await import('../scripts/bench-context-semantic.mjs')
  const groups = await feedbackPairs()
  assert.deepEqual(Object.keys(groups), [
    'span-fixture',
    'holdout-a',
    'holdout-b',
    'cross-lang',
    'cross-extra',
    'english',
  ])
  for (const rows of Object.values(groups)) {
    assert.equal(rows.length, 12)
    assert.equal(new Set(rows.map(([title]) => title)).size, 12)
    for (const row of rows) {
      assert.equal(row.length, 4)
      assert.ok(row.every((v) => typeof v === 'string' && v.trim()))
      assert.notEqual(row[2], row[3])
    }
  }
})
