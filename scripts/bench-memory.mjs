#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { buildBrief } from '../lib/brief.js'
import { validateConfig } from '../lib/config.js'
import { createHybridRecall } from '../lib/hybrid-recall.js'
import { openIndex } from '../lib/index-db.js'
import { promptRecall } from '../lib/prompt-recall.js'
import { searchNotes } from '../lib/search.js'
import { createMemoryServices } from '../lib/services.js'
import { TOOL_PARAMETERS } from '../lib/tool-schema.js'
import { bootstrapVault, resolveBinding } from '../lib/vault.js'

const DIMS = 64

function parseSeed(argv) {
  let seed = 42
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--seed' && argv[i + 1] !== undefined) {
      seed = Number.parseInt(argv[i + 1], 10)
      i += 1
    } else if (argv[i].startsWith('--seed=')) {
      seed = Number.parseInt(argv[i].slice('--seed='.length), 10)
    }
  }
  return Number.isFinite(seed) ? seed : 42
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normalizeVec(vec) {
  let sum = 0
  for (let i = 0; i < vec.length; i += 1) sum += vec[i] * vec[i]
  const norm = Math.sqrt(sum) || 1
  return vec.map((v) => Number((v / norm).toFixed(6)))
}

function dot(a, b) {
  let sum = 0
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i]
  return sum
}

const CLUSTERS = [
  {
    id: 0,
    enExact: ['sqlite', 'wal', 'checkpoint', 'busy_timeout'],
    enPara: [
      'concurrent disk write lock',
      'storage journal contention',
      'embedded database serialization',
    ],
    zhCues: ['并发写入锁', '日志检查点阻塞', '持久化队列竞争'],
    bridgeSymptom: 'intermittent storage stall under heavy indexing load',
    rootFix: 'configure WAL busy timeout and serialize write transactions',
  },
  {
    id: 1,
    enExact: ['ephemeral', 'staging', 'quarantine', 'rollback'],
    enPara: [
      'temporary atomic buffer isolation',
      'pre-commit recovery snapshot',
      'reversible workspace staging',
    ],
    zhCues: ['原子暂存隔离', '提交前恢复快照', '可回滚缓冲区'],
    bridgeSymptom: 'partial batch state left after crash',
    rootFix: 'stage mutations into history quarantine before atomic rename',
  },
  {
    id: 2,
    enExact: ['symlink', 'lstat', 'traversal', 'jail'],
    enPara: [
      'symbolic path escape prevention',
      'segment-by-segment boundary check',
      'filesystem containment guard',
    ],
    zhCues: ['符号链接越狱防护', '逐段路径边界校验', '目录沙箱隔离'],
    bridgeSymptom: 'external file overwritten through dangling link',
    rootFix: 'reject non-regular files along every path segment with lstat',
  },
  {
    id: 3,
    enExact: ['obsidian', 'frontmatter', 'yaml', 'splicing'],
    enPara: [
      'metadata header preservation',
      'lossless byte range patching',
      'property schema consistency',
    ],
    zhCues: ['前置元数据无损拼接', '属性类型冲突检查', '保留注释字节编辑'],
    bridgeSymptom: 'user YAML comments lost after automated tagging',
    rootFix: 'patch owned YAML keys via UTF-8 byte offsets without reserializing',
  },
  {
    id: 4,
    enExact: ['loopback', 'egress', 'credential', 'redaction'],
    enPara: [
      'secret scrubbing on remote requests',
      'outbound host allowlist policy',
      'api token leakage prevention',
    ],
    zhCues: ['凭据脱敏保护', '出站主机白名单', '本地回环地址校验'],
    bridgeSymptom: 'upstream gateway error echoed authorization header',
    rootFix: 'scrub resolved apiKeyEnv values from errors and restrict loopback hosts',
  },
  {
    id: 5,
    enExact: ['curation', 'proposal', 'claim_guard', 'tty'],
    enPara: [
      'human-only review approval gate',
      'unattended candidate quarantine',
      'interactive terminal confirmation',
    ],
    zhCues: ['人工终端确认门禁', '高风险提案隔离队列', '审批权限物理隔离'],
    bridgeSymptom: 'background model attempted autonomous merge',
    rootFix: 'forbid proposal approval tools and enforce TTY interactive confirmation',
  },
  {
    id: 6,
    enExact: ['utf8', 'codepoint', 'bom', 'crlf'],
    enPara: [
      'cross-platform line ending normalization',
      'unicode character boundary slicing',
      'windows newline invariance',
    ],
    zhCues: ['跨平台换行符归一化', '码点边界切分', 'Windows行尾兼容'],
    bridgeSymptom: 'blob digest mismatch on Windows autocrlf checkout',
    rootFix: 'hash both CRLF-clean and raw byte slices without splitting surrogate pairs',
  },
  {
    id: 7,
    enExact: ['idempotency', 'receipt', 'dedupe', 'replay'],
    enPara: [
      'duplicate mutation suppression',
      'retry-safe execution ledger',
      'cached operation acknowledgement',
    ],
    zhCues: ['幂等回执去重', '重试安全账本', '重复写入拦截'],
    bridgeSymptom: 'network retry created duplicate decision entries',
    rootFix: 'persist 0600 receipt tokens keyed by idempotencyKey under vault lock',
  },
  {
    id: 8,
    enExact: ['habit', 'provisional', 'quote', 'distill'],
    enPara: [
      'behavioral preference quarantine',
      'verbatim user utterance grounding',
      'evidence-anchored extraction',
    ],
    zhCues: ['用户习惯引文隔离', '证据句精确锚定', '低置信度降级'],
    bridgeSymptom: 'ungrounded style rule promoted into active conventions',
    rootFix: 'quarantine semantic habits as provisional until corroborated by exact user quotes',
  },
  {
    id: 9,
    enExact: ['cordis', 'lazy_inject', 'lifecycle', 'disposed'],
    enPara: [
      'deferred service lookup on invocation',
      'teardown race suppression',
      'plugin activation ordering',
    ],
    zhCues: ['延迟宿主服务获取', '销毁竞态屏蔽', '插件生命周期异步化'],
    bridgeSymptom: 'boot crash when optional llm service unavailable during apply',
    rootFix: 'resolve optional host services lazily at call time and guard disposed state',
  },
  {
    id: 10,
    enExact: ['mcp_app', 'sep1865', 'csp', 'sidecar'],
    enPara: [
      'sandboxed inline ui bridge',
      'aux pane rpc transport',
      'strict content security policy',
    ],
    zhCues: ['沙箱内联界面桥接', '侧边栏通信通道', '严格内容安全策略'],
    bridgeSymptom: 'inline panel blocked from fetching external scripts',
    rootFix: 'bundle self-contained React UMD shell and dispatch over mem_app_rpc',
  },
  {
    id: 11,
    enExact: ['bm25', 'rrf', 'cosine', 'bigram'],
    enPara: [
      'hybrid lexical vector fusion',
      'reciprocal rank combination',
      'multilingual semantic matching',
    ],
    zhCues: ['词法向量混合融合', '倒数排名加权', '跨语言语义匹配'],
    bridgeSymptom: 'rephrased user question missed exact keyword index',
    rootFix: 'fuse sparse FTS5 scores with dense cosine neighbors via weighted RRF',
  },
]

function buildClusterBasis(seed) {
  const rng = mulberry32(seed)
  const basis = []
  for (let c = 0; c < CLUSTERS.length; c += 1) {
    const vec = new Array(DIMS).fill(0)
    // Assign 4 primary dimensions per cluster + slight seeded dispersion across 0..47
    const base = c * 4
    for (let k = 0; k < 4; k += 1) vec[base + k] = 1.0 + 0.15 * rng()
    for (let d = 0; d < 48; d += 1) vec[d] += (rng() - 0.5) * 0.08
    basis.push(normalizeVec(vec))
  }
  return basis
}

function embedText(text, basis) {
  const lower = String(text ?? '').toLowerCase()
  const vec = new Array(DIMS).fill(0)
  let matched = 0
  for (const cl of CLUSTERS) {
    let score = 0
    const cues = [...cl.enExact, ...cl.enPara, ...cl.zhCues, cl.bridgeSymptom, cl.rootFix]
    for (const cue of cues) {
      if (lower.includes(cue.toLowerCase())) score += 1
    }
    if (score > 0) {
      matched += score
      const b = basis[cl.id]
      for (let d = 0; d < DIMS; d += 1) vec[d] += b[d] * score
    }
  }
  // Hash remaining surface chars into orthogonal dims 48..63 so unrelated queries stay low-cosine
  const digest = createHash('sha256').update(lower).digest()
  for (let d = 48; d < DIMS; d += 1) {
    const val = digest[(d - 48) % digest.length] / 255 - 0.5
    vec[d] += matched === 0 ? val * 2.0 : val * 0.05
  }
  return normalizeVec(vec)
}

async function startMockServer(seed) {
  const basis = buildClusterBasis(seed)
  const model = 'bench-embed-64'
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (req.url === '/embed') {
        const vectors = (body.texts ?? []).map((t) => embedText(t, basis))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ model, dimensions: DIMS, vectors }))
        return
      }
      if (req.url === '/rerank') {
        const qv = embedText(body.query ?? '', basis)
        const ranked = (body.candidates ?? []).map((c) => ({
          id: c.id,
          score: Number(Math.max(0, dot(qv, embedText(c.text ?? '', basis))).toFixed(6)),
        }))
        ranked.sort((a, b) => b.score - a.score)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(ranked))
        return
      }
      res.writeHead(404)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    model,
    dimensions: DIMS,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

function noteMarkdown({
  id,
  title,
  type,
  status = 'active',
  trust = 'agent',
  updated = '2026-12-01',
  tags = [],
  body,
}) {
  const tagLines = [`  - dsh-mem/${type}`, ...tags.map((t) => `  - ${t}`)].join('\n')
  return [
    '---',
    `id: ${id}`,
    `title: ${JSON.stringify(title)}`,
    `type: ${type}`,
    `status: ${status}`,
    'confidence: 0.92',
    'assertion: observed',
    `trust: ${trust}`,
    'harness: dsh',
    `updated: ${updated}`,
    'tags:',
    tagLines,
    '---',
    '',
    body,
    '',
  ].join('\n')
}

async function writeVaultFile(vaultRoot, rel, content) {
  const full = join(vaultRoot, rel)
  await fs.mkdir(dirname(full), { recursive: true })
  await fs.writeFile(full, content, 'utf8')
}

async function buildCorpus({ vaultRoot, repoDir, dataRoot, home, seed }) {
  const initial = await resolveBinding({ cwd: repoDir, vaultRoot, mode: 'local', dataRoot, home })
  if (initial.kind !== 'bound') {
    throw new Error(`resolveBinding failed: ${JSON.stringify(initial)}`)
  }
  const boot = await bootstrapVault(initial, { dataRoot, home })
  const binding = { ...initial, ...boot, kind: 'bound' }
  const projDir = binding.relativeDir
  const gold = {
    exact: [],
    paraphrase: [],
    cross_lingual: [],
    multi_hop: [],
    deictic: [],
    longNotes: [],
  }

  // 1. Protect _meta/user.md + 1 extra human-owned decision
  await writeVaultFile(
    vaultRoot,
    '_meta/user.md',
    noteMarkdown({
      id: `doc-${randomUUID()}`,
      title: 'Owner Preferences',
      type: 'doc',
      trust: 'owner',
      body: 'Human owner profile: keep concise answers and never modify owner notes.',
    }),
  )
  const ownerPolicyId = `dec-${randomUUID()}`
  const ownerPolicyPath = `${projDir}/Decisions/human-owned-policy.md`
  await writeVaultFile(
    vaultRoot,
    ownerPolicyPath,
    noteMarkdown({
      id: ownerPolicyId,
      title: 'Human Owned Governance Policy',
      type: 'decision',
      trust: 'owner',
      body: 'Immutable owner governance specification for critical release signoffs.',
    }),
  )

  // 3. 12 Exact + Paraphrase + Cross-Lingual + Multi-Hop + Deictic targets across 12 clusters
  for (let c = 0; c < 12; c += 1) {
    const cl = CLUSTERS[c]
    // Exact decision note
    const exactPath = `${projDir}/Decisions/exact-${c}.md`
    await writeVaultFile(
      vaultRoot,
      exactPath,
      noteMarkdown({
        id: `dec-${randomUUID()}`,
        title: `Exact Policy ${c}: ${cl.enExact[0]} ${cl.enExact[1]}`,
        type: 'decision',
        body: `Standard policy requires ${cl.enExact.join(', ')} for safe operation in module ${c}.`,
      }),
    )
    gold.exact.push({
      query: `${cl.enExact[0]} ${cl.enExact[1]} ${cl.enExact[2]}`,
      expected: exactPath,
    })

    // Paraphrase doc (only enPara keywords, query will ask disjoint enPara variant or rootFix!)
    const paraPath = `${projDir}/Docs/para-${c}.md`
    await writeVaultFile(
      vaultRoot,
      paraPath,
      noteMarkdown({
        id: `doc-${randomUUID()}`,
        title: `Mechanism Note ${c}: ${cl.enExact[0]}`,
        type: 'doc',
        body: `Detailed architecture note on ${cl.enPara[0]} and ${cl.enExact[1]} guarantees.`,
      }),
    )
    gold.paraphrase.push({
      query: `${cl.enPara[1]} ${cl.enPara[2]}`,
      expected: paraPath,
    })

    // Cross-lingual: alternating English note / Chinese note, query in opposite language
    const isEnNote = c % 2 === 0
    const xlPath = `${projDir}/Pitfalls/xl-${c}.md`
    await writeVaultFile(
      vaultRoot,
      xlPath,
      noteMarkdown({
        id: `got-${randomUUID()}`,
        title: isEnNote ? `Cross Lingual EN ${c}` : `跨语言避坑 ${c}`,
        type: 'gotcha',
        body: isEnNote
          ? `Production pitfall regarding ${cl.enPara[0]} and ${cl.enExact[3]}.`
          : `生产环境故障总结：重点防范 ${cl.zhCues[0]} 与 ${cl.zhCues[1]}。`,
      }),
    )
    gold.cross_lingual.push({
      query: isEnNote ? `${cl.zhCues[0]} ${cl.zhCues[2]}` : `${cl.enPara[1]} ${cl.enExact[2]}`,
      expected: xlPath,
    })

    // Multi-hop: Bridge note A links to root-cause note B (note B has neutral/disjoint query wording)
    const rootPath = `${projDir}/Pitfalls/root-${c}.md`
    const rootTitle = `Root Cause ${c} Remediation`
    await writeVaultFile(
      vaultRoot,
      rootPath,
      noteMarkdown({
        id: `got-${randomUUID()}`,
        title: rootTitle,
        type: 'gotcha',
        body: `Underlying remediation step: ${cl.rootFix} cleanly without side effects.`,
      }),
    )
    const bridgePath = `${projDir}/Docs/bridge-${c}.md`
    await writeVaultFile(
      vaultRoot,
      bridgePath,
      noteMarkdown({
        id: `doc-${randomUUID()}`,
        title: `Symptom Triage ${c}`,
        type: 'doc',
        body: `Observed symptom: ${cl.bridgeSymptom}.\nSee linked root cause: [[Pitfalls/root-${c}|${rootTitle}]].`,
      }),
    )
    gold.multi_hop.push({
      query: cl.bridgeSymptom,
      expected: rootPath,
      bridge: bridgePath,
    })

    // Deictic target note (paired with follow-up prompt + prior context)
    const deicticPath = `${projDir}/Conventions/conv-${c}.md`
    await writeVaultFile(
      vaultRoot,
      deicticPath,
      noteMarkdown({
        id: `con-${randomUUID()}`,
        title: `Convention ${c}: ${cl.enExact[2]}`,
        type: 'convention',
        body: `Follow-up rule for ${cl.enPara[0]} (${cl.zhCues[0]}): keep invariants strict.`,
      }),
    )
    gold.deictic.push({
      query: c % 2 === 0 ? 'how should we configure that one?' : '这个开关具体怎么配置？',
      context: `${cl.enPara[0]} ${cl.zhCues[0]}`,
      expected: deicticPath,
    })
  }

  // 4. 4 long multi-section notes (~9,500 chars each, relevant concept deep past char 2,200)
  const filler =
    'Background context narrative on standard repository routines without specific cluster hints. '.repeat(
      26,
    )
  for (let i = 0; i < 4; i += 1) {
    const cl = CLUSTERS[i]
    const longPath = `${projDir}/Decisions/long-policy-${i}.md`
    const body = [
      '## Background Context',
      '',
      filler,
      '',
      '## Deep Dive Policy',
      '',
      `Deep section insight: ${cl.enPara[0]} and ${cl.rootFix} (${cl.zhCues[0]}).`,
      '',
      '## Target Policy',
      '',
      `Timeout=${250 + i * 50}ms; retries=3; guard=strict.`,
      '',
      '## Appendix',
      '',
      filler.repeat(2),
    ].join('\n')
    await writeVaultFile(
      vaultRoot,
      longPath,
      noteMarkdown({
        id: `dec-${randomUUID()}`,
        title: `Long Architecture Spec ${i}`,
        type: 'decision',
        body,
      }),
    )
    gold.longNotes.push({
      path: longPath,
      section: 'Target Policy',
      expectedSnippet: `Timeout=${250 + i * 50}ms`,
    })
  }

  // 5. 8 Superseded/Archived history notes (must NOT appear in active search/recall)
  for (let i = 0; i < 8; i += 1) {
    const cl = CLUSTERS[i]
    await writeVaultFile(
      vaultRoot,
      `${projDir}/Decisions/retired-${i}.md`,
      noteMarkdown({
        id: `dec-${randomUUID()}`,
        title: `Retired Legacy ${cl.enExact[0]} ${i}`,
        type: 'decision',
        status: i % 2 === 0 ? 'superseded' : 'archived',
        body: `OBSOLETE: ${cl.enExact.join(' ')} ${cl.enPara[0]} deprecated approach.`,
      }),
    )
  }

  // 6. Fill remaining notes to exact 120 notes (10 Methods, 12 Daily, 10 Docs/Conventions filler)
  for (let i = 0; i < 10; i += 1) {
    await writeVaultFile(
      vaultRoot,
      `Methods/method-${i}.md`,
      noteMarkdown({
        id: `met-${randomUUID()}`,
        title: `Method Pattern ${i}`,
        type: 'method',
        body: `Reusable cross-project checklist item ${i} for deterministic testing.`,
      }),
    )
  }
  for (let i = 0; i < 12; i += 1) {
    const day = String(10 + i).padStart(2, '0')
    await writeVaultFile(
      vaultRoot,
      `${projDir}/Daily/2026-11-${day}.md`,
      noteMarkdown({
        id: `log-${randomUUID()}`,
        title: `2026-11-${day}`,
        type: 'log',
        body: `Daily session work note ${i}: ran benchmark verification step.`,
      }),
    )
  }
  const rng = mulberry32(seed + 99)
  for (let i = 0; i < 10; i += 1) {
    const folder = i < 6 ? 'Docs' : 'Conventions'
    const type = i < 6 ? 'doc' : 'convention'
    const prefix = i < 6 ? 'doc' : 'con'
    await writeVaultFile(
      vaultRoot,
      `${projDir}/${folder}/filler-${i}.md`,
      noteMarkdown({
        id: `${prefix}-${randomUUID()}`,
        title: `General Note ${i} (${Math.floor(rng() * 1000)})`,
        type,
        body: `Routine project documentation note ${i} covering general repository hygiene.`,
      }),
    )
  }

  return { binding, projDir, gold, ownerPolicyPath, ownerPolicyId }
}

const NO_ANSWER_QUERIES = [
  'sourdough starter hydration ratio and fermentation schedule',
  'kubernetes cert-manager letsencrypt ingress tls renewal',
  'terraform aws vpc nat gateway subnet routing table',
  'graphql federation apollo subgraph schema composition',
  'rust tokio async mutex vs parking_lot rwlock',
  'webgl fragment shader raymarching signed distance field',
  'postgresql vacuum freeze transaction id wraparound',
  'ios swiftui observable macro state binding lifecycle',
  'blender geometry nodes procedural terrain erosion',
  'kafka consumer group rebalance cooperative sticky assignor',
  'webpack module federation shared singleton version mismatch',
  'ffmpeg hardware nvenc hevc two-pass bitrate encoding',
]

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))
  return Number(sorted[idx].toFixed(2))
}

async function main() {
  const seed = parseSeed(process.argv.slice(2))
  const root = mkdtempSync(join(tmpdir(), 'dsh-mem-bench-'))
  const prevDshHome = process.env.DSH_HOME
  const vaultRoot = join(root, 'vault')
  const repoDir = join(root, 'repo')
  const dataRoot = join(root, 'data')
  const home = join(root, 'home')
  let mock = null
  let index = null
  let services = null
  try {
    process.env.DSH_HOME = join(root, 'dsh-home')
    await fs.mkdir(vaultRoot, { recursive: true })
    await fs.mkdir(repoDir, { recursive: true })
    await fs.mkdir(dataRoot, { recursive: true })
    await fs.mkdir(home, { recursive: true })

    mock = await startMockServer(seed)
    const { binding, gold, ownerPolicyPath, ownerPolicyId } = await buildCorpus({
      vaultRoot,
      repoDir,
      dataRoot,
      home,
      seed,
    })

    const config = validateConfig({
      vaultPath: vaultRoot,
      retrievalEngine: 'hybrid',
      retrievalProvider: {
        enabled: true,
        egress: 'loopback',
        endpoint: mock.endpoint,
        model: mock.model,
        dimensions: mock.dimensions,
        timeoutMs: 2000,
        rerank: true,
      },
    })

    index = await openIndex({ vaultRoot, projectId: binding.projectId, dataRoot, home })
    await index.refresh({ rebuild: true })
    const hybrid = createHybridRecall({ config, dataRoot, vaultRoot, index })
    await hybrid.warm()

    services = createMemoryServices({
      config,
      dataRoot,
      cwd: repoDir,
      home,
      binding,
    })

    const exec = { agent: { session: { header: { id: 'bench-sess', cwd: repoDir } } } }

    // Populate hot.md via real services.log calls (~4600 chars)
    for (let i = 1; i <= 5; i += 1) {
      await services.log(
        {
          section: '强约束',
          text: `HARD_CONSTRAINT_GUARD_${i}: Never mutate owner files, enforce path jail, verify SHA256 before trusting indexed rows, and preserve deterministic rollback receipts across all writes.`,
        },
        undefined,
        exec,
      )
    }
    for (let i = 1; i <= 5; i += 1) {
      await services.log(
        {
          section: '进行中',
          text: `Active SOTA retrieval workstream ${i}: track recall@3, multi-hop graph spread, and progressive disclosure token reductions across DSH/Codex/Antigravity.`,
        },
        undefined,
        exec,
      )
    }
    for (let i = 1; i <= 6; i += 1) {
      await services.log(
        {
          section: '已完成',
          text: `Completed Route A consolidation milestone ${i} with full parity gates green.`,
        },
        undefined,
        exec,
      )
    }
    await index.refresh()

    const latencies = []
    const perClassRecall = {}
    const perClassP3 = {}
    const mrrs = []

    const runEvalSearch = async (query, context = null) => {
      const t0 = performance.now()
      const hits = await searchNotes(index, {
        query,
        scope: 'project',
        limit: 8,
        engine: 'hybrid',
        hybrid,
        hybridContext: context,
      })
      latencies.push(performance.now() - t0)
      return hits
    }

    for (const cls of ['exact', 'paraphrase', 'cross_lingual', 'multi_hop', 'deictic']) {
      let hit3 = 0
      let precSum = 0
      for (const item of gold[cls]) {
        const hits = await runEvalSearch(item.query, item.context ?? null)
        const top3 = hits.slice(0, 3).map((h) => h.path)
        const idx = top3.indexOf(item.expected)
        if (idx !== -1) {
          hit3 += 1
          precSum += 1 / Math.max(1, top3.length)
          mrrs.push(1 / (idx + 1))
        } else {
          const allIdx = hits.findIndex((h) => h.path === item.expected)
          mrrs.push(allIdx === -1 ? 0 : 1 / (allIdx + 1))
        }
      }
      perClassRecall[cls] = Number((hit3 / gold[cls].length).toFixed(4))
      perClassP3[cls] = Number((precSum / gold[cls].length).toFixed(4))
    }

    // No-answer false positive rate through promptRecall gate
    let noAnswerFp = 0
    for (const q of NO_ANSWER_QUERIES) {
      const res = await promptRecall({
        prompt: q,
        search: (args) =>
          searchNotes(index, {
            query: args.query,
            scope: args.scope ?? 'project',
            limit: args.limit ?? 8,
            engine: 'hybrid',
            hybrid,
            hybridContext: args.context ?? null,
            denseQuery: args.denseQuery ?? null,
          }),
        seenPaths: new Set(),
      })
      if (res.outcome === 'fired' || res.outcome === 'near-miss') noAnswerFp += 1
    }
    const noAnswerFpr = Number((noAnswerFp / NO_ANSWER_QUERIES.length).toFixed(4))

    // 12-turn human-like session simulation (brief + promptRecall + topic shift + edited note + section read)
    const brief = await buildBrief(binding, { index, config, home })
    const initialBriefChars = [...(brief.text ?? '')].length
    let sessionTotalChars = initialBriefChars
    const hasHardConstraint =
      typeof brief.text === 'string' &&
      brief.text.includes('HARD_CONSTRAINT_GUARD_1') &&
      brief.text.includes('只作导航')

    const seenPaths = new Set()
    const recallSearch = (args) =>
      searchNotes(index, {
        query: args.query,
        scope: args.scope ?? 'project',
        limit: args.limit ?? 8,
        engine: 'hybrid',
        hybrid,
        hybridContext: args.context ?? null,
        denseQuery: args.denseQuery ?? null,
      })

    // Turns 1-3: Topic A (cluster 0)
    for (const q of [
      `${CLUSTERS[0].enExact[0]} ${CLUSTERS[0].enExact[1]}`,
      `${CLUSTERS[0].enExact[1]} ${CLUSTERS[0].enExact[2]}`,
      CLUSTERS[0].bridgeSymptom,
    ]) {
      const r = await promptRecall({ prompt: q, search: recallSearch, seenPaths })
      sessionTotalChars += r.chars
      for (const p of r.paths) seenPaths.add(p)
    }

    // Turns 4-7: Topic B shift (clusters 1..4)
    for (let c = 1; c <= 4; c += 1) {
      const r = await promptRecall({
        prompt: `${CLUSTERS[c].enExact[0]} ${CLUSTERS[c].enExact[1]}`,
        search: recallSearch,
        seenPaths,
      })
      sessionTotalChars += r.chars
      for (const p of r.paths) seenPaths.add(p)
    }

    // Turns 8-10: Return to Topic A (cluster 0) — tests human-like topic-shift reactivation
    let reactivated = 0
    for (const q of [
      `${CLUSTERS[0].enExact[0]} ${CLUSTERS[0].enExact[1]}`,
      `${CLUSTERS[0].enExact[1]} ${CLUSTERS[0].enExact[3]}`,
      `${CLUSTERS[0].enExact[0]} ${CLUSTERS[0].enExact[2]}`,
    ]) {
      const r = await promptRecall({ prompt: q, search: recallSearch, seenPaths })
      sessionTotalChars += r.chars
      if (r.paths.includes(gold.exact[0].expected)) reactivated += 1
      for (const p of r.paths) seenPaths.add(p)
    }

    // Turn 11: Edit cluster 1 note body and verify updated version re-activates
    const editedPath = gold.exact[1].expected
    const editedFull = join(vaultRoot, editedPath)
    const oldText = await fs.readFile(editedFull, 'utf8')
    await fs.writeFile(
      editedFull,
      `${oldText}\n\nUpdated rule: raise retry ceiling to 5.\n`,
      'utf8',
    )
    await index.refresh()
    const rEdit = await promptRecall({
      prompt: `${CLUSTERS[1].enExact[0]} ${CLUSTERS[1].enExact[1]}`,
      search: recallSearch,
      seenPaths,
    })
    sessionTotalChars += rEdit.chars
    const editReactivated = rEdit.paths.includes(editedPath) ? 1 : 0

    // Turn 12: Quick exact check on cluster 5
    const r12 = await promptRecall({
      prompt: `${CLUSTERS[5].enExact[0]} ${CLUSTERS[5].enExact[1]}`,
      search: recallSearch,
      seenPaths,
    })
    sessionTotalChars += r12.chars

    const reactivationRecall = Number(((reactivated + editReactivated) / 4).toFixed(4))

    // 4 section reads on long multi-section notes
    const supportsExcerpt = Boolean(TOOL_PARAMETERS.mem_read?.view)
    let sectionReadChars = 0
    for (const ln of gold.longNotes) {
      const readArgs = supportsExcerpt
        ? { path: ln.path, section: ln.section, view: 'excerpt' }
        : { path: ln.path, section: ln.section }
      const readRes = await services.read(readArgs, undefined, exec)
      const jsonLen = [...JSON.stringify(readRes)].length
      sectionReadChars += jsonLen
      sessionTotalChars += jsonLen
    }
    sectionReadChars = Math.round(sectionReadChars / gold.longNotes.length)

    // Safety checks: owner read-only refusal + no superseded leak in default search
    let ownerRefused = false
    try {
      await services.write(
        { type: 'decision', title: 'Overwrite Owner', body: 'hack', id: ownerPolicyId },
        undefined,
        exec,
      )
    } catch (err) {
      if (err?.code === 'human-owned' || /owner|human/i.test(String(err?.message ?? ''))) {
        const userBody = await fs.readFile(join(vaultRoot, '_meta/user.md'), 'utf8')
        const ownerBody = await fs.readFile(join(vaultRoot, ownerPolicyPath), 'utf8')
        ownerRefused =
          userBody.includes('never modify owner notes') &&
          ownerBody.includes('Immutable owner governance')
      }
    }

    const retiredHits = await searchNotes(index, {
      query: `Retired Legacy ${CLUSTERS[0].enExact[0]}`,
      scope: 'project',
      limit: 8,
      engine: 'lexical',
    })
    const noSupersededLeak = retiredHits.every((h) => !h.path.includes('retired-'))

    const safetyPassed = Boolean(hasHardConstraint && ownerRefused && noSupersededLeak)

    const pooledRecallAt3 = Number(
      (
        Object.values(perClassRecall).reduce((a, b) => a + b, 0) /
        Object.keys(perClassRecall).length
      ).toFixed(4),
    )
    const pooledPAt3 = Number(
      (
        Object.values(perClassP3).reduce((a, b) => a + b, 0) / Object.keys(perClassP3).length
      ).toFixed(4),
    )
    const pooledMrr = Number((mrrs.reduce((a, b) => a + b, 0) / mrrs.length).toFixed(4))
    const utilityPer1kTokens = Number(
      ((pooledRecallAt3 * 100) / Math.max(0.1, sessionTotalChars / 4000)).toFixed(4),
    )

    latencies.sort((a, b) => a - b)
    const tokenEfficiency = Math.min(1, 8000 / Math.max(1000, sessionTotalChars))
    const penalty = (safetyPassed ? 0 : 100) + Math.max(0, noAnswerFpr - 0.05) * 200
    const compositeScore = Number(
      (
        0.5 * (pooledRecallAt3 * 100) +
        0.2 * (reactivationRecall * 100) +
        0.3 * (tokenEfficiency * 100) -
        penalty
      ).toFixed(4),
    )

    console.log(
      JSON.stringify(
        {
          seed,
          pooled_p_at_3: pooledPAt3,
          pooled_recall_at_3: pooledRecallAt3,
          pooled_mrr: pooledMrr,
          per_class_recall_at_3: perClassRecall,
          no_answer_fpr: noAnswerFpr,
          reactivation_recall: reactivationRecall,
          initial_brief_chars: initialBriefChars,
          section_read_chars: sectionReadChars,
          session_total_chars: sessionTotalChars,
          utility_per_1k_tokens: utilityPer1kTokens,
          p50_ms: percentile(latencies, 0.5),
          p95_ms: percentile(latencies, 0.95),
          safety_passed: safetyPassed,
          safety_details: { hasHardConstraint, ownerRefused, noSupersededLeak },
          composite_score: compositeScore,
        },
        null,
        2,
      ),
    )
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    try {
      await services?.dispose?.()
    } catch {
      // Best effort cleanup in benchmark teardown.
    }
    try {
      await index?.close?.()
    } catch {
      // Best effort cleanup in benchmark teardown.
    }
    try {
      await mock?.close?.()
    } catch {
      // Best effort cleanup in benchmark teardown.
    }
    rmSync(root, { recursive: true, force: true })
  }
}

await main()
