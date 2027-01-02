// Shared, synthetic workspaces for the optional Codex and DSH CLI probes.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdtemp, mkdir, realpath, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callMemoryTool, openMemory } from '../codex/server.mjs'
import { updateMemoryPolicy } from '../lib/context-policy.js'
import { resolveDataRoot } from '../lib/paths.js'

const query = 'Aster pickup ledger'
export const locations = [
  'studio',
  'studio/report',
  'suite',
  'suite/api',
  'suite/web',
  'suite/nested',
]
export const modes = ['automatic', 'autonomous', 'automatic', 'assisted', 'autonomous', 'automatic']
const mark = (i) => 'AREA_SAMPLE_' + i + '_ONLY'
const transfer = 'Corundum checkpoint overflow'
const labels = [
  ...locations.map((_, i) => mark(i)),
  'PORTABLE_FIX_EVIDENCE',
  'PRIVATE_FIX_SOURCE',
  'LOCAL_RULE_SOURCE',
]

/** Collect booleans from the current response only, never the full conversation. */
export const markers = (value) => {
  const text = JSON.stringify(value)
  return labels.map((label) => text.includes(label))
}

/** Assert both the selected marker and the absence of all the other markers. */
export function checkCase(i, rows, phase) {
  const only = (n) => labels.map((_, j) => j === n)
  const from = phase ? (phase.visible ? locations.length : -1) : i
  assert.deepEqual(
    rows,
    [only(modes[i] === 'automatic' ? i : -1), only(i), only(from)],
    locations[i] + (phase?.name ?? ''),
  )
  const result = { place: locations[i], mode: modes[i], startup: rows[0][i], brief: rows[1][i] }
  return phase
    ? {
        ...result,
        phase: phase.name,
        history: rows[2][locations.length],
        private: rows[2].at(-2),
        convention: rows[2].at(-1),
      }
    : { ...result, search: rows[2][i] }
}

/** A project decision, a stated project habit and a hand-written global preference. */
export async function feedbackSources(services, vaultRoot) {
  const paths = []
  for (const note of [
    {
      type: 'decision',
      title: 'Archive protocol',
      body: 'Use local files for this project.',
      status: 'accepted',
    },
    {
      type: 'convention',
      title: '习惯：先说结论',
      body: '用户要求今后先提供结论。',
      status: 'active',
    },
  ])
    paths.push((await services.write({ ...note, assertion: 'stated' })).path)
  await appendFile(join(vaultRoot, '_meta/user.md'), '\n- Summarize the test results.\n')
  return [...paths, '_meta/user.md']
}

/** Read through the host's actual tool output. No fixture invents a use reference. */
export function nextUsageCall({ paths, refs, enabled = true }, index, value) {
  const text = Array.isArray(value) ? value.map((i) => i.text ?? '').join('\n') : String(value)
  if (index > 0 && index <= paths.length) {
    const ref = text.match(/"useRef"\s*:\s*"([\w-]{22})"/u)?.[1]
    assert.equal(!!ref, enabled, 'expected reference availability on read ' + index)
    assert.ok(text.includes(paths[index - 1]), 'the actual read must still succeed')
    if (ref) refs.push(ref)
  }
  if (index < paths.length) return ['mem_read', { path: paths[index], view: 'excerpt' }]
  if (enabled && index === paths.length) return ['mem_admin', { action: 'feedback', used: refs }]
  if (enabled) assert.match(text, /"recorded"\s*:\s*3\b/u)
  return null
}

/** Isolate profiles and reject network routes outside the loopback fixture. */
export function isolatedEnv(home) {
  const codexHome = join(home, 'codex'),
    dshHome = join(home, 'dsh'),
    vaultPath = join(home, 'vault')
  return {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codexHome,
    DSH_HOME: dshHome,
    PATH: process.env.PATH,
    OBSIDIAN_MEM_VAULT: vaultPath,
    TMPDIR: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, 'xdg'),
    XDG_CACHE_HOME: join(home, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'localhost,127.0.0.1',
  }
}

/** Give both applications identical private, disposable, marker-only input. */
export async function runIsolatedHost(setup, runCase) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'memory-probe-')))
  const codexHome = join(home, 'codex'),
    dshHome = join(home, 'dsh'),
    vaultPath = join(home, 'vault')
  const env = isolatedEnv(home)
  const work = join(home, 'subjects')
  try {
    for (const path of [
      codexHome,
      dshHome,
      vaultPath,
      env.TMPDIR,
      env.XDG_CACHE_HOME,
      env.XDG_CONFIG_HOME,
      ...locations.map((p) => join(work, p)),
    ])
      await mkdir(path, { recursive: true, mode: 0o700 })
    for (const path of ['suite', 'suite/nested'])
      execFileSync('git', ['init', '-q', join(work, path)], { env, cwd: home })
    const version = await setup({ home, env, vaultPath, work })
    const configure = (action, options = {}) =>
      updateMemoryPolicy({
        dataRoot: resolveDataRoot(dshHome),
        home,
        vaultRoot: vaultPath,
        action,
        ...options,
      })
    await configure('enable')
    for (const [i, p] of locations.entries()) {
      const cwd = join(work, p)
      const memory = openMemory({
        cwd,
        home,
        dshHome,
        vaultPath,
        raw: { enabled: true, autoCapture: false, autoCurate: false },
      })
      try {
        await callMemoryTool(memory, 'mem_log', { section: 'hot', text: mark(i) })
        await callMemoryTool(memory, 'mem_write', {
          type: 'doc',
          title: query,
          body: 'Next step ' + mark(i),
        })
      } finally {
        await memory.services.close()
      }
    }
    const results = []
    for (const [i, p] of locations.entries())
      results.push(await runCase(i, join(work, p), env, query))
    const source = openMemory({
      cwd: join(work, 'suite/api'),
      home,
      dshHome,
      vaultPath,
      raw: { enabled: true, autoCapture: false, autoCurate: false },
    })
    let projectId
    try {
      for (const [i, type] of ['gotcha', 'gotcha', 'convention'].entries()) {
        await callMemoryTool(source, 'mem_write', {
          type,
          title: transfer + ' ' + i,
          body: transfer + ' ' + labels[locations.length + i],
          ...(i === 1 ? { memoryShare: 'private' } : {}),
        })
      }
      projectId = (await callMemoryTool(source, 'mem_admin', { action: 'bind', mode: 'show' }))
        .result.resolution.projectId
      assert(projectId)
    } finally {
      await source.services.close()
    }
    const history = []
    const probe = async (i, name, visible) =>
      history.push(await runCase(i, join(work, locations[i]), env, transfer, { name, visible }))
    await probe(1, 'initial', false)
    await configure('enable-history', { confirmHistory: true })
    await probe(1, 'confirmed', true)
    await probe(5, 'another-subject', true)
    await configure('exclude', { projectId })
    await probe(5, 'excluded', false)
    await configure('include', { projectId })
    await configure('disable-history')
    await probe(1, 'revoked', false)
    const pointers = (await readdir(work, { recursive: true })).filter((p) =>
      p.endsWith('.obsidian-mem'),
    )
    assert.deepEqual(pointers, [])
    return { version, node: process.version, results, history, pointers: pointers.length }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 })
  }
}
