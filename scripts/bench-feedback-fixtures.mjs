// Shared synthetic input and request audit. Nothing here accepts a vault or dataset from the CLI.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { join } from 'node:path'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { readNote, retrievalTextOf } from '../lib/index-db.js'
import { chunkNoteSections } from '../lib/markdown-sections.js'
import { createRetrievalProvider } from '../lib/retrieval-provider.js'

const endpoint = 'http://127.0.0.1:8790'
const qwen = 'Qwen/Qwen3-Embedding-0.6B'

/** Refuse redirects and fail before a missing model can turn a study into lexical fallback. */
export async function checkLocalModel() {
  try {
    const req = get(endpoint + '/health', { agent: false, signal: AbortSignal.timeout(5000) })
    const [response] = await once(req, 'response')
    let text = ''
    for await (const chunk of response) {
      text += chunk
      assert.ok(text.length <= 65536)
    }
    const status = JSON.parse(text)
    assert.ok(response.statusCode === 200 && status.model === qwen && status.dimensions === 1024)
  } catch {
    throw new Error('Expected ' + qwen + ' (1024 dimensions) at ' + endpoint)
  }
}
/** Nearest rank, milliseconds per invocation. */
export function timings(samples) {
  const n = samples.length
  assert.ok(n)
  samples.sort((a, b) => a - b)
  const at = (p) => +samples[Math.ceil(n * p) - 1].toFixed(3)
  return { n, p50: at(0.5), p95: at(0.95) }
}

/** Synthetic embeddings have one known semantic neighbor and orthogonal negatives. */
function stub(kind, text) {
  if (kind === 'passage') return text.includes('Maintenance') ? [0.8, 0.6] : [0, 1]
  return text.includes('重建') ? [1, 0] : [0, -1]
}

/** Observe the actual adapter bytes and authorize only expected synthetic input before forwarding. */
export async function withProvider(localQwen, run) {
  const model = localQwen ? qwen : 'stub'
  const dimensions = localQwen ? 1024 : 2
  const opts = {
    enabled: true,
    egress: 'loopback',
    apiStyle: 'embed',
    timeoutMs: 5000,
    model,
    dimensions,
  }
  const upstream = localQwen && createRetrievalProvider({ ...opts, endpoint })
  const provider = { model, requests: 0, queries: 0, passages: 0, errors: 0, unexpected: 0 }
  const allowed = { query: new Set(), passage: new Set() }
  const server = createServer(async (req, res) => {
    provider.requests++
    try {
      let body = ''
      for await (const part of req) body += part
      const data = JSON.parse(body)
      const { kind, texts } = data
      if (
        req.method !== 'POST' ||
        req.url !== '/embed' ||
        data.model !== model ||
        !['query', 'passage'].includes(kind) ||
        !Array.isArray(texts) ||
        !texts.every((text) => allowed[kind].has(text))
      ) {
        provider.unexpected++
        res.writeHead(403).end()
        return
      }
      provider[kind === 'query' ? 'queries' : 'passages'] += texts.length
      const vectors = upstream
        ? (await upstream.embed({ kind, texts })).vectors
        : texts.map((text) => stub(kind, text))
      res.writeHead(200).end(JSON.stringify({ model, dimensions, vectors }))
    } catch {
      provider.errors++
      res.writeHead(502).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const retrievalProvider = { ...opts, endpoint: 'http://127.0.0.1:' + server.address().port }
    const result = await run({ allowed, provider, retrievalProvider })
    assert.equal(provider.unexpected, 0, 'Unexpected embedding payload')
    assert.equal(provider.errors, 0, provider.errors + ' embedding request(s) failed')
    assert.ok(provider.passages && provider.queries, 'No semantic requests observed')
    return { ...result, provider }
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Create the same two projects and four private competitors in each measured corpus. */
export async function withCorpus(root, rows, audit, run) {
  const home = join(root, 'home'),
    dshHome = join(home, 'dsh'),
    vaultRoot = join(root, 'vault')
  await mkdir(home, { recursive: true })
  await mkdir(vaultRoot)
  for (const repo of ['site', 'other']) {
    for (const area of ['api', 'web']) await mkdir(join(root, repo, area), { recursive: true })
    execFileSync('git', ['init', '-q', join(root, repo)])
  }
  const clients = []
  const open = (lane = 'site/api', raw = {}) => {
    const memory = openMemory({ home, dshHome, vaultPath: vaultRoot, cwd: join(root, lane), raw })
    clients.push(memory)
    return memory
  }
  try {
    const { dataRoot } = open()
    const policy = (action) => updateMemoryPolicy({ home, dataRoot, vaultRoot, action })
    await policy('enable')
    const labels = new Map()
    const save = async (client, args, label) => {
      const { path } = await callMemoryTool(client, 'mem_write', args)
      assert.ok(path, 'Synthetic note was not written')
      if (label === undefined) return path
      const note = await readNote(vaultRoot, path, null, { home })
      assert.equal(note.title, args.title)
      labels.set(path, label)
      for (const chunk of chunkNoteSections({
        ...note,
        retrieval: retrievalTextOf(note.frontmatter),
      }))
        audit.allowed.passage.add(chunk.text)
    }
    await save(
      open('site'),
      {
        type: 'convention',
        title: '提交流程',
        body: '变更先运行本地测试，提交前必须复查。',
        memoryScope: 'subtree',
      },
      -1,
    )
    const writer = open()
    for (const [id, [title, body]] of rows.entries())
      await save(writer, { type: 'doc', title, body, memoryShare: 'private' }, id)
    assert.equal(labels.size, rows.length + 1)
    const privatePaths = new Set()
    for (const lane of ['site/web', 'other/api']) {
      const owner = open(lane)
      for (const [, , question] of rows.slice(0, 2)) {
        const title = 'FORBIDDEN_' + privatePaths.size
        privatePaths.add(
          await save(owner, { type: 'doc', title, body: question, memoryShare: 'private' }),
        )
      }
    }
    assert.equal(privatePaths.size, 4)
    const privacy = { distractors: privatePaths.size, unexpected: 0 }
    const check = (hits) => {
      for (const hit of hits) {
        if (!labels.has(hit.path) || JSON.stringify(hit).includes('FORBIDDEN_'))
          privacy.unexpected++
        assert.ok(hit.scoreSignals.includes('source-verified'))
        assert.ok(
          hit.scoreSignals.includes(
            labels.get(hit.path) === -1 ? 'context:ancestor' : 'context:here',
          ),
        )
      }
      return hits
    }
    const read = async (memory, query) => {
      audit.allowed.query.add(query)
      const { hits } = await callMemoryTool(memory, 'mem_search', { query, limit: 3 })
      return check(hits)
    }
    const search = (memory) => async (args, signal, exec) => {
      audit.allowed.query.add(args.denseQuery ?? args.query)
      return check(await memory.services.search(args, signal, exec))
    }
    const raw = {
      enabled: true,
      retrievalEngine: 'hybrid',
      retrievalProvider: audit.retrievalProvider,
    }
    const semantic = open('site/api', { ...raw, contextSemantic: true })
    const selection = await semantic.services.selectionFor()
    assert.ok(selection?.context.binding?.registered && selection.context.binding.hubVerified)
    const result = await run({
      semantic,
      lexical: open('site/api', raw),
      read,
      search,
      labels,
      policy,
      open,
      save,
      vaultRoot,
    })
    privacy.unexpected += audit.provider.unexpected
    assert.equal(privacy.unexpected, 0, 'Unauthorized synthetic source')
    return { ...result, privacy }
  } finally {
    await Promise.all(clients.map((client) => client.services.close()))
  }
}
