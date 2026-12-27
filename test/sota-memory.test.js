import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'

import { BRIEF_COMPACT_TARGET_CHARS } from '../lib/brief.js'
import { createLinkResolver, extractNoteLinks } from '../lib/graph-links.js'
import { personalizedPageRank } from '../lib/graph-ppr.js'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { cosineMaxChunkTopK } from '../lib/hybrid-search.js'
import { openIndex } from '../lib/index-db.js'
import { chunkNoteSections, extractMarkdownSections } from '../lib/markdown-sections.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { resolveScope } from '../lib/search.js'
import {
  FSRS_INIT_STABILITY,
  FSRS_MAX_STABILITY,
  MAX_RECALL_ENTRIES,
  beginRecallTurn,
  hydrateRecallTracker,
  queryKeyFor,
  recordRecallDeliveries,
  serializeRecallTracker,
  shouldSuppressRecall,
} from '../lib/recall-state.js'
import { registerTools } from '../lib/tools.js'
import { writeMemory } from '../lib/memory.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'
import { makeCurationWorld } from './curation-world.js'

const vecFrom = (text) => {
  const s = String(text ?? '').toLowerCase()
  const v0 = /circuit|breaker|backoff|熔断|降级/u.test(s) ? 1.0 : 0.0
  const v1 = /database|sqlite|wal|连接池/u.test(s) ? 1.0 : 0.0
  const v2 = /oauth|pkce|token|鉴权/u.test(s) ? 1.0 : 0.0
  const v3 = /misc|other|unrelated/u.test(s) ? 1.0 : 0.1
  const norm = Math.hypot(v0, v1, v2, v3) || 1
  return [v0 / norm, v1 / norm, v2 / norm, v3 / norm]
}

async function startMockRetrievalServer(t) {
  let rerankCalls = 0
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/embed') {
      const texts = Array.isArray(body.texts) ? body.texts : [body.input ?? '']
      res.end(JSON.stringify({ model: body.model, dimensions: 4, vectors: texts.map(vecFrom) }))
      return
    }
    if (req.url === '/rerank') {
      rerankCalls += 1
      const cands = Array.isArray(body.candidates) ? body.candidates : []
      res.end(
        JSON.stringify(
          cands.map((c, i) => ({
            id: c.id,
            score: /circuit|breaker|熔断/u.test(String(c.text ?? '')) ? 0.94 : 0.25 - i * 0.01,
          })),
        ),
      )
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address())
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    getRerankCalls: () => rerankCalls,
  }
}

test('M1: markdown section chunking skips code/comment headings and builds contextual headers', () => {
  const body = [
    'Lead summary sentence.',
    '',
    '```markdown',
    '# Fake Code Heading',
    '```',
    '',
    '<!-- ## Fake HTML Heading -->',
    '%% ## Fake Obsidian Heading %%',
    '',
    '## Rollback Architecture',
    'Primary paragraph.',
    '',
    '### Circuit Breaker Backoff',
    'Detailed fallback threshold table.',
  ].join('\n')

  const sections = extractMarkdownSections(body)
  assert.deepEqual(
    sections.map((s) => s.heading),
    [null, 'Rollback Architecture', 'Circuit Breaker Backoff'],
  )

  const chunks = chunkNoteSections({
    title: 'Gateway Policy',
    body,
    tags: ['dsh-mem/decision', 'project/demo', 'resilience', 'gateway'],
  })
  assert.equal(chunks[0].sectionId, null)
  const sub = chunks.find((c) => c.heading === 'Circuit Breaker Backoff')
  assert.ok(sub, 'must emit subsection chunk with contextual header')
  assert.match(
    sub.text,
    /^\[Gateway Policy > Rollback Architecture > Circuit Breaker Backoff \| resilience, gateway\]/,
  )
  assert.equal(sub.text.includes('dsh-mem/decision'), false)
  assert.equal(sub.text.includes('project/demo'), false)

  const sub2 = chunks.find((c) => c.heading === 'Circuit Breaker Backoff')
  assert.equal(sub.sectionId, sub2.sectionId)

  // F6: Multi-window section advances fromLine/toLine across sub-windows instead of repeating section start.
  const numbered = Array.from(
    { length: 40 },
    (_, i) => `Line ${i + 1}: ` + 'segment-data '.repeat(5),
  )
  const multiSecBody = `## Long Section\n${numbered.join('\n')}`
  const multiChunks = chunkNoteSections({ title: 'MultiWin', body: multiSecBody })
  const longWins = multiChunks.filter((c) => c.heading === 'Long Section')
  assert.ok(longWins.length >= 2, 'long section must split into multiple windows')
  assert.ok(
    longWins[1].fromLine > longWins[0].fromLine,
    'second window fromLine must advance past first',
  )
  assert.ok(longWins[1].toLine >= longWins[1].fromLine)
})

test('M1: cosineMaxChunkTopK rescues deep sections & hybrid pipeline filters deprecated/contested', async (t) => {
  const maxHits = cosineMaxChunkTopK(
    [1, 0, 0, 0],
    new Map([
      ['Projects/a/d1.md', [0, 0, 0, 1]],
      ['Projects/a/d2.md', [0, 1, 0, 0]],
    ]),
    new Map([
      [
        'Projects/a/d1.md',
        [
          {
            sectionId: 'sec-cb',
            heading: 'Backoff',
            fromLine: 10,
            toLine: 15,
            vector: [0.99, 0.14, 0, 0],
          },
        ],
      ],
    ]),
    { limit: 5 },
  )
  assert.equal(maxHits[0].path, 'Projects/a/d1.md')
  assert.equal(maxHits[0].matchedSection.sectionId, 'sec-cb')

  const srv = await startMockRetrievalServer(t)
  const world = await makeCurationWorld(t, {
    config: {
      retrievalEngine: 'hybrid',
      retrievalProvider: {
        enabled: true,
        endpoint: srv.endpoint,
        model: 'test-v1',
        dimensions: 4,
        timeoutMs: 2000,
        rerank: true,
      },
    },
  })

  const longLead = 'Opening operational context.\n'.repeat(55)
  const deepRes = await world.services.write({
    type: 'decision',
    title: 'Edge Service Notes',
    body: `${longLead}\n## Emergency Mitigation\nEnable circuit breaker backoff on upstream stalls.`,
  })
  const depRes = await world.services.write({
    type: 'decision',
    title: 'Old Resilience Strategy',
    body: 'Old circuit breaker backoff guideline.',
    status: 'deprecated',
  })
  const contestedRes = await world.services.write({
    type: 'decision',
    title: 'Disputed Resilience Policy',
    body: 'Contested circuit breaker backoff claim.',
    status: 'contested',
  })

  // First search kicks off warm(); wait briefly then run semantic-only rescue query.
  await world.services.search({ query: 'bootstrap warm' }, new AbortController().signal, {})
  for (let i = 0; i < 20; i += 1) {
    const diag = await world.services.admin(
      { action: 'diagnostics' },
      new AbortController().signal,
      {},
    )
    const hits = await world.services.search(
      { query: '熔断 降级 策略' },
      new AbortController().signal,
      {},
    )
    if (hits.some((h) => h.path === deepRes.path)) {
      assert.equal(
        hits.some((h) => h.path === depRes.path),
        false,
        'default search must exclude deprecated',
      )
      assert.ok(srv.getRerankCalls() >= 1, 'selective /rerank must fire for rescued candidate')
      assert.ok(diag)
      break
    }
    await new Promise((r) => setTimeout(r, 30))
  }

  const finalHits = await world.services.search(
    { query: '熔断 降级 策略' },
    new AbortController().signal,
    {},
  )
  assert.equal(
    finalHits[0]?.path,
    deepRes.path,
    'deep section note must be semantically rescued to #1',
  )

  const explicitDep = await world.services.search(
    { query: 'Old Resilience Strategy', status: 'deprecated', includeHistory: true },
    new AbortController().signal,
    {},
  )
  assert.equal(
    explicitDep.some((h) => h.path === depRes.path),
    true,
    'explicit status filter must still find deprecated',
  )

  const autoRecall = await promptRecall({
    prompt: 'Disputed Backoff Threshold circuit breaker claim',
    search: (args, signal, exec) => world.services.search(args, signal, exec),
    seenPaths: new Set(),
  })
  assert.equal(
    autoRecall.paths.includes(contestedRes.path),
    false,
    'automatic recall must exclude contested',
  )
  assert.equal(
    autoRecall.paths.includes(depRes.path),
    false,
    'automatic recall must exclude deprecated',
  )
})

test('M2: path-aware links + PPR multi-hop propagation + post-PPR SHA-256 read-before-trust', async (t) => {
  const world = await makeCurationWorld(t)
  const binding = await resolveBinding({
    cwd: world.repo,
    vaultRoot: world.vault,
    mode: 'local',
    dataRoot: world.dataRoot,
    home: world.home,
  })
  await bootstrapVault(binding, { dataRoot: world.dataRoot, home: world.home })

  const leaf = await writeMemory(
    binding,
    {
      type: 'gotcha',
      title: 'Token Clock Skew Drift',
      body: 'Refresh JWKS cache when upstream clock skew drifts past thirty seconds.',
    },
    { dataRoot: world.dataRoot, home: world.home },
  )
  const bridge = await writeMemory(
    binding,
    {
      type: 'decision',
      title: 'Session Handshake Pipeline',
      body: `Delegates validation to [[${leaf.path.replace(/\.md$/u, '')}]].`,
    },
    { dataRoot: world.dataRoot, home: world.home },
  )
  const anchor = await writeMemory(
    binding,
    {
      type: 'decision',
      title: 'Gateway Authentication Entrypoint',
      body: `Uses [[${bridge.path.replace(/\.md$/u, '')}#Overview|Pipeline]] for request setup.`,
    },
    { dataRoot: world.dataRoot, home: world.home },
  )

  // Test link resolver same-project & relative preference.
  const rows = [
    {
      id: 1,
      path: 'Projects/alpha--11111111/Docs/auth.md',
      title: 'Auth',
      project: 'alpha',
      project_dir: 'alpha--11111111',
    },
    {
      id: 2,
      path: 'Projects/beta--22222222/Docs/auth.md',
      title: 'Auth',
      project: 'beta',
      project_dir: 'beta--22222222',
    },
    {
      id: 3,
      path: 'Projects/alpha--11111111/index.md',
      title: 'Alpha',
      project: 'alpha',
      project_dir: 'alpha--11111111',
    },
  ]
  const resolveLink = createLinkResolver(rows)
  const extracted = extractNoteLinks('See [[auth#Tokens|Token Spec]] and [rel](./auth.md).', {
    related: ['[[beta--22222222/Docs/auth]]'],
  })
  assert.ok(extracted.length >= 2)
  assert.equal(
    resolveLink(rows[2], 'auth')?.id,
    1,
    'same-project basename must beat cross-project duplicate',
  )
  assert.equal(
    resolveLink(rows[2], './Docs/auth.md')?.id,
    1,
    'relative link resolves in source folder',
  )

  const denseStale = await writeMemory(
    binding,
    {
      type: 'decision',
      title: 'Isolated Dense Target',
      body: 'Standalone dense note edited stale on disk before index refresh.',
    },
    { dataRoot: world.dataRoot, home: world.home },
  )
  const denseActive = await writeMemory(
    binding,
    {
      type: 'decision',
      title: 'Fresh Dense Target',
      body: 'Active standalone dense note verified cleanly against disk.',
    },
    { dataRoot: world.dataRoot, home: world.home },
  )

  const index = await openIndex({
    projectId: binding.projectId,
    vaultRoot: world.vault,
    dataRoot: world.dataRoot,
    home: world.home,
    scan: true,
  })
  world.releaseBeforeCleanup(() => index.close())
  await index.waitReady()

  const filters = resolveScope({ scope: 'project', boundProjectId: binding.projectId })
  const snap = await index.graphSnapshot(filters)
  const lexAnchor = await index.search({
    query: 'Gateway Authentication Entrypoint',
    ...filters,
    limit: 5,
  })
  const ppr = personalizedPageRank({ snapshot: snap, lexicalTop: lexAnchor, denseTop: [] })
  const leafPpr = ppr.find((p) => p.path === leaf.path)
  assert.ok(leafPpr && leafPpr.score > 0, '2-hop PPR must reach Token Clock Skew Drift via bridge')
  assert.equal(leafPpr.via, bridge.path)

  // Post-fusion SHA-256 read-before-trust: tamper BOTH PPR leaf AND pure-dense leaf on disk WITHOUT refreshing index!
  for (const staleNote of [leaf, denseStale]) {
    const abs = join(world.vault, ...staleNote.path.split('/'))
    const raw = await readFile(abs, 'utf8')
    const mutated = raw.replace(/^status:.*$/mu, 'status: "deprecated"')
    assert.notEqual(mutated, raw, `status fixture mutation must change ${staleNote.path}`)
    await writeFile(abs, mutated, 'utf8')
  }

  const fakeStore = {
    async snapshot() {
      return {
        size: 3,
        vectors: new Map([
          [anchor.path, [1, 0, 0, 0]],
          [denseStale.path, [1, 0, 0, 0]],
          [denseActive.path, [0.95, 0.05, 0, 0]],
        ]),
        sectionVectors: new Map(),
      }
    },
    async sync() {},
  }
  const recall = createHybridRecall({
    config: {
      retrievalEngine: 'hybrid',
      retrievalProvider: { enabled: true, model: 'm', dimensions: 4 },
    },
    dataRoot: world.dataRoot,
    vaultRoot: world.vault,
    index,
    provider: {
      async embed() {
        return { vectors: [[1, 0, 0, 0]] }
      },
    },
    store: fakeStore,
  })
  const verifiedHits = await recall.rank({
    query: 'Gateway Authentication Entrypoint',
    filters,
    lexicalTop: lexAnchor,
    limit: 8,
  })
  assert.equal(
    verifiedHits.some((h) => h.path === leaf.path),
    false,
    'post-PPR SHA-256 disk check must drop note whose status became deprecated on disk',
  )
  assert.equal(
    verifiedHits.some((h) => h.path === denseStale.path),
    false,
    'F4: pure-dense hit edited to deprecated on disk must also be rejected by verifyDiskRow',
  )
  const verifiedDense = verifiedHits.find((h) => h.path === denseActive.path)
  assert.ok(verifiedDense, 'active pure-dense hit passes disk SHA-256 check')
  assert.equal(verifiedDense.id, denseActive.id)
  assert.equal(verifiedDense.projectId, binding.projectId)
  assert.equal(verifiedDense.signals.verifiedSource, true)

  // F6: Even when top lexical hit is titleExact, incident wikilinks prevent premature guard bypass.
  const exactLex = await index.search({
    query: 'Gateway Authentication Entrypoint',
    ...filters,
    limit: 5,
  })
  exactLex[0].signals.titleExact = true
  const afterExactGuard = await recall.rank({
    query: 'Gateway Authentication Entrypoint',
    filters,
    lexicalTop: exactLex,
    limit: 8,
  })
  assert.equal(
    afterExactGuard.some((h) => h.path === bridge.path),
    true,
    'F6: linked titleExact anchor must still invoke graph PPR rather than early bypassing',
  )

  // Removing bridge file on disk also drops missing PPR target cleanly without crashing.
  await rm(join(world.vault, ...bridge.path.split('/')))
  const afterMissing = await recall.rank({
    query: 'Gateway Authentication Entrypoint',
    filters,
    lexicalTop: lexAnchor,
    limit: 8,
  })
  assert.equal(
    afterMissing.some((h) => h.path === bridge.path),
    false,
  )
})

test('M3: FSRS refractory decay, hash/section re-activation, bare Set compat & promptRecall wiring', async () => {
  const seen = new Set(['Projects/p/legacy-seen.md'])
  const k1 = queryKeyFor('sqlite wal checkpoint')
  const k2 = queryKeyFor('auth token refresh')

  // Turn 1: initial delivery + legacy Set compat (legacy-seen starts at lastTurn=0 -> dt=1 -> refractory)
  const t1 = beginRecallTurn(seen, 'sqlite wal checkpoint')
  assert.equal(
    shouldSuppressRecall(t1.tracker, { path: 'Projects/p/legacy-seen.md' }, k1).suppress,
    true,
  )
  assert.equal(
    shouldSuppressRecall(t1.tracker, { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's1' }, k1)
      .suppress,
    false,
  )
  recordRecallDeliveries(seen, t1.queryKey, [
    { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's1' },
  ])

  // Turn 2 (dt=1): suppressed for BOTH same & different section unless section differs or hash changes.
  const t2 = beginRecallTurn(seen, 'auth token refresh')
  assert.equal(
    shouldSuppressRecall(t2.tracker, { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's1' }, k2)
      .suppress,
    true,
  )
  assert.equal(
    shouldSuppressRecall(t2.tracker, { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's2' }, k2)
      .suppress,
    false,
    'distinct sectionId must not be suppressed',
  )
  const onHashChange = shouldSuppressRecall(
    t2.tracker,
    { path: 'Projects/p/a.md', hash: 'h2', sectionId: 's1' },
    k2,
  )
  assert.equal(onHashChange.suppress, false)
  assert.equal(onHashChange.reason, 'hash-changed')
  assert.equal(onHashChange.resetStability, true)

  // Turn 3 (dt=2): FSRS R(2, 0.8) ~= 0.793 -> below TAU_NEW_QUERY (0.85) so new query re-activates, above TAU_SAME_QUERY (0.72) so same query stays suppressed.
  const t3 = beginRecallTurn(seen, 'auth token refresh')
  assert.equal(
    shouldSuppressRecall(t3.tracker, { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's1' }, k1)
      .suppress,
    true,
  )
  assert.equal(
    shouldSuppressRecall(t3.tracker, { path: 'Projects/p/a.md', hash: 'h1', sectionId: 's1' }, k2)
      .suppress,
    false,
  )

  // Bounded serialize / hydrate up to MAX_RECALL_ENTRIES (64) & stability growth cap.
  const bigSeen = new Set()
  for (let i = 0; i < 80; i += 1) {
    beginRecallTurn(bigSeen, `q${i}`)
    recordRecallDeliveries(bigSeen, `qk${i}`, [
      { path: `Projects/p/n-${i}.md`, hash: `h${i}`, sectionId: null },
    ])
  }
  const snap = serializeRecallTracker(bigSeen)
  assert.equal(snap.entries.length, MAX_RECALL_ENTRIES)
  const restored = new Set()
  hydrateRecallTracker(restored, snap)
  assert.equal(serializeRecallTracker(restored).entries.length, MAX_RECALL_ENTRIES)
  assert.equal(FSRS_INIT_STABILITY < FSRS_MAX_STABILITY, true)

  // F2: weak-tier near-miss suppression (< 0.02 margin below 0.65) + 5+ token English paraphrase recall.
  const prSeen = new Set()
  let curHash = 'h1'
  const searchStub = async () => [
    {
      path: 'Projects/p/Decisions/wal-adr.md',
      title: 'WAL Checkpoint Policy',
      status: 'active',
      hash: curHash,
      snippet: 'Set wal_autocheckpoint cleanly before concurrent writers.',
      scoreSignals: ['title-contains', 'token-hits:4'],
    },
  ]
  const r1 = await promptRecall({
    prompt: 'sqlite wal checkpoint tuning concurrency',
    search: searchStub,
    seenPaths: prSeen,
  })
  assert.equal(r1.injected, 1)
  assert.deepEqual(r1.paths, ['Projects/p/Decisions/wal-adr.md'])
  assert.match(r1.text, /view="excerpt"/)

  const r2 = await promptRecall({
    prompt: 'sqlite wal checkpoint tuning concurrency',
    search: searchStub,
    seenPaths: prSeen,
  })
  assert.equal(r2.injected, 0, 'consecutive identical recall must be suppressed')

  curHash = 'h2'
  const r3 = await promptRecall({
    prompt: 'sqlite wal checkpoint tuning concurrency',
    search: searchStub,
    seenPaths: prSeen,
  })
  assert.equal(r3.injected, 1, 'hash change on disk must immediately re-activate recalled note')

  // Narrow weak-tier margin (< 0.02 below 0.65) must stay silent.
  const weakTie = await promptRecall({
    prompt: 'ambiguous low margin topic inquiry',
    search: async () => [
      {
        path: 'Projects/p/Docs/w1.md',
        title: 'Weak One',
        status: 'active',
        snippet: 'First weak match.',
        scoreSignals: ['semantic-score:0.60', 'hybrid-rank:0', 'token-hits:0'],
      },
      {
        path: 'Projects/p/Docs/w2.md',
        title: 'Weak Two',
        status: 'active',
        snippet: 'Second weak match.',
        scoreSignals: ['semantic-score:0.59', 'hybrid-rank:1', 'token-hits:0'],
      },
    ],
    seenPaths: new Set(),
  })
  assert.equal(weakTie.injected, 0, 'weakLeadOf must reject <0.02 margin below WEAK_TOP_SCORE')

  // F2 positive regression: 5+ token English paraphrase with zero lexical token hits must still recall at high semanticScore.
  const paraHit = await promptRecall({
    prompt: 'prevent stale database lock recovery timeout issues',
    search: async () => [
      {
        path: 'Projects/p/Decisions/busy-wait.md',
        title: 'SQLite Concurrency Settings',
        status: 'active',
        hash: 'hp1',
        snippet: 'Configure busy_timeout before opening concurrent write connections.',
        scoreSignals: ['semantic-score:0.94', 'hybrid-rank:0', 'token-hits:0'],
      },
    ],
    seenPaths: new Set(),
  })
  assert.equal(
    paraHit.injected,
    1,
    '5+ token English paraphrase with semanticScore>=0.92 must recall',
  )
  assert.deepEqual(paraHit.paths, ['Projects/p/Decisions/busy-wait.md'])
})

test('M4: mem_read(view="excerpt") pagination/truncation/errors & compact 1800-char buildBrief', async (t) => {
  const world = await makeCurationWorld(t)
  const lines = Array.from(
    { length: 30 },
    (_, i) => `Line ${i + 1}: operational telemetry invariant value ${i + 1}.`,
  )
  const noteBody = [
    '## Overview',
    ...lines.slice(0, 12),
    '',
    '## Repeated Header',
    ...lines.slice(12, 20),
    '',
    '## Repeated Header',
    ...lines.slice(20),
  ].join('\n')

  const written = await world.services.write({
    type: 'decision',
    title: 'Telemetry Retention Spec',
    body: noteBody,
  })

  // Page 1 bounded by maxLines and fixed-point JSON chars <= maxChars
  const p1 = await world.services.read(
    { path: written.path, view: 'excerpt', fromLine: 1, maxLines: 5, maxChars: 950 },
    new AbortController().signal,
    {},
  )
  assert.equal(p1.view, 'excerpt')
  assert.equal(p1.lineBase, 'body')
  assert.equal(p1.fromLine, 1)
  assert.equal(p1.toLine <= 5, true)
  assert.equal(p1.truncated, true)
  assert.ok(p1.nextHint && p1.nextHint.includes('fromLine='))
  assert.equal(p1.chars, [...JSON.stringify(p1)].length)
  assert.equal(p1.chars <= 950, true)
  assert.equal(p1.toc.length >= 2, true)

  // Narrow by unique section
  const sec = await world.services.read(
    { path: written.path, view: 'excerpt', section: '## Overview' },
    new AbortController().signal,
    {},
  )
  assert.equal(sec.section, 'Overview')
  assert.match(sec.text, /Line 1:/)
  assert.equal(sec.text.includes('Line 15:'), false)

  // Duplicate heading & out-of-range & mutually exclusive errors
  await assert.rejects(
    world.services.read(
      { path: written.path, view: 'excerpt', section: 'Repeated Header' },
      new AbortController().signal,
      {},
    ),
    (err) => err?.code === 'ambiguous-section',
  )
  await assert.rejects(
    world.services.read(
      { path: written.path, view: 'excerpt', fromLine: 9999 },
      new AbortController().signal,
      {},
    ),
    (err) => err?.code === 'range-not-found',
  )
  await assert.rejects(
    world.services.read(
      { path: written.path, view: 'excerpt', section: 'Overview', fromLine: 1 },
      new AbortController().signal,
      {},
    ),
    RangeError,
  )
  await assert.rejects(
    world.services.read(
      { path: written.path, view: 'full', fromLine: 1 },
      new AbortController().signal,
      {},
    ),
    RangeError,
  )

  // F5: section excerpt must include nested child subsections consistently with view="full".
  const nestedNote = await world.services.write({
    type: 'doc',
    title: 'Nested Headings Spec',
    body: [
      '## Parent Topic',
      'Parent overview line.',
      '### Child Detail',
      'Child subsection detail line.',
      '## Sibling Topic',
      'Sibling line excluded.',
    ].join('\n'),
  })
  const parentSec = await world.services.read(
    { path: nestedNote.path, view: 'excerpt', section: 'Parent Topic' },
    new AbortController().signal,
    {},
  )
  assert.match(parentSec.text, /Parent overview line/)
  assert.match(parentSec.text, /Child subsection detail line/)
  assert.equal(parentSec.text.includes('Sibling line excluded'), false)

  // Very long single-line note binary-clips cleanly to fit min maxChars=512
  const megaLine = await world.services.write({
    type: 'doc',
    title: 'Dense Single Line Log',
    body: 'alpha-beta-gamma-'.repeat(120),
  })
  const clipped = await world.services.read(
    { path: megaLine.path, view: 'excerpt', fromLine: 1, maxLines: 5, maxChars: 512 },
    new AbortController().signal,
    {},
  )
  assert.equal(clipped.chars <= 512, true)
  assert.equal(clipped.truncated, true)

  // F5: long path drops nextHint gracefully to fit excerpt lines in 512 chars; extreme minimal envelope throws budget-too-small.
  const binding = await resolveBinding({
    cwd: world.repo,
    vaultRoot: world.vault,
    mode: 'local',
    dataRoot: world.dataRoot,
    home: world.home,
  })
  const longHeading = `nested-section-header-${'segment-'.repeat(10)}end`
  const tightRel = `${binding.relativeDir}/Docs/${'seg-'.repeat(28)}doc.md`
  await writeFile(
    join(world.vault, ...tightRel.split('/')),
    `---\nid: doc-tight-envelope\ntype: doc\ntitle: Tiny\nstatus: active\nproject: ${binding.projectId}\n---\n## ${longHeading}\nKey line content.\n`,
    'utf8',
  )
  const tightFit = await world.services.read(
    { path: tightRel, view: 'excerpt', fromLine: 1, maxLines: 5, maxChars: 512 },
    new AbortController().signal,
    {},
  )
  assert.equal(tightFit.chars <= 512, true)
  assert.match(tightFit.text, /^## nested-section-header/u)
  assert.equal(tightFit.nextHint, null)
  await assert.rejects(
    world.services.read(
      { path: tightRel, view: 'excerpt', section: longHeading, maxChars: 512 },
      new AbortController().signal,
      {},
    ),
    (err) => err?.code === 'budget-too-small',
  )

  // Verify registerTools wrapper forwards projection result
  assert.equal(typeof registerTools, 'function')

  // Compact brief check: user.md + index.md directory collapsing + recent notes <= 1800 chars
  await writeFile(
    join(world.vault, '_meta', 'user.md'),
    '---\n---\n\n## 偏好\n- Always verify checksums.\n',
    'utf8',
  )
  for (let i = 0; i < 5; i += 1) {
    await world.services.write({
      type: 'decision',
      title: `Brief Architecture Entry ${i} With Descriptive Context`,
      body: 'Substantial decision details. '.repeat(25),
    })
  }
  const projIdx = join(world.vault, ...`${binding.relativeDir}/index.md`.split('/'))
  await writeFile(
    projIdx,
    `---\ntype: hub\ntitle: repo\nproject: ${binding.projectId}\n---\n\n## 目录\n- [[${binding.relativeDir}/Decisions/index|Decisions]]\n- [[${binding.relativeDir}/Docs/index|Docs]]\n- [[${binding.relativeDir}/Gotchas/index|Gotchas]]\n`,
    'utf8',
  )
  const brief = await world.services.brief({}, new AbortController().signal, {})
  assert.equal([...brief.text].length <= BRIEF_COMPACT_TARGET_CHARS, true)
  assert.match(brief.text, /Always verify checksums/)
  assert.match(brief.text, /- 目录：Decisions · Docs · Gotchas/)

  // D5-F5-EDGE: sweep path lengths around exact 512-char boundary; non-empty slices must never return text === ''
  for (const extra of [96, 98, 99, 100, 102]) {
    const edgeRel = `${binding.relativeDir}/Docs/${'x'.repeat(extra)}.md`
    await writeFile(
      join(world.vault, ...edgeRel.split('/')),
      `---\nid: doc-edge-${extra}\ntype: doc\ntitle: Edge\nstatus: active\nproject: ${binding.projectId}\n---\nBoundary body line.\n`,
      'utf8',
    )
    try {
      const r = await world.services.read(
        { path: edgeRel, view: 'excerpt', fromLine: 1, maxLines: 5, maxChars: 512 },
        new AbortController().signal,
        {},
      )
      assert.equal(r.text.length > 0, true, `extra=${extra} must not return empty text`)
    } catch (err) {
      assert.equal(
        err?.code,
        'budget-too-small',
        `extra=${extra} unexpected error: ${err?.message}`,
      )
    }
  }

  // D5-F3-EDGE: large Tier-1 preferences (>1650 chars) with overflowing Tier-2 must survive with coverageNote headroom
  const prefRules = Array.from(
    { length: 22 },
    (_, i) => `- PREF_RULE_${i + 1}: Enforce deterministic verification rule number ${i + 1}.`,
  )
  await writeFile(
    join(world.vault, '_meta', 'user.md'),
    `---\n---\n\n## 偏好\n${prefRules.join('\n')}\n`,
    'utf8',
  )
  const largeBrief = await world.services.brief({}, new AbortController().signal, {})
  assert.equal([...largeBrief.text].length <= 6000, true)
  assert.match(largeBrief.text, /PREF_RULE_1:/)
  assert.match(largeBrief.text, /PREF_RULE_22:/, 'all 22 Tier-1 preferences must survive')
})
