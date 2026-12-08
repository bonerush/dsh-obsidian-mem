import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { arch, platform, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { decodeDiagnosticEvent } from './diagnostic-codec.js'
import { isPrivateMode } from './fs-atomic.js'
import { readDiagnosticJournal } from './diagnostic-journal.js'

const MAX_REPORT_BYTES = 256 * 1024
const LIMITATIONS = Object.freeze([
  'This report does not inspect conversation content, pending job bodies, notes, host logs, or user configuration files.',
  'An absent or incomplete journal does not prove the plugin operated correctly.',
  'The isolated smoke check does not verify a real vault, model route, or host session hook.',
])

const check = (id, status, code = null, count = null) => ({
  id,
  status,
  ...(code !== null ? { code } : {}),
  ...(count !== null ? { count } : {}),
})

function atLeast(actual, floor) {
  const parts = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? null
  const [a, b] = [parts(actual), parts(floor)]
  if (!a || !b) return false
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

async function fts5Check() {
  let db
  try {
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(':memory:')
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(value)')
    return check('fts5', 'pass')
  } catch {
    return check('fts5', 'fail', 'fts5-unavailable')
  } finally {
    try {
      db?.close()
    } catch {
      /* ignore close errors */
    }
  }
}

function packageInfo(packageRoot) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
    const plugin = JSON.parse(readFileSync(join(packageRoot, 'dsh.plugin.json'), 'utf8'))
    if (
      manifest.name !== 'dsh-obsidian-mem' ||
      manifest.main !== 'lib/index.js' ||
      manifest.bin?.['dsh-obsidian-mem-diagnose'] !== './lib/diagnose-cli.js' ||
      plugin.id !== manifest.name ||
      plugin.version !== manifest.version ||
      plugin.main !== manifest.main
    ) {
      return { version: 'unavailable', check: check('package-files', 'fail', 'package-invalid') }
    }
    if (
      ['lib/index.js', 'lib/diagnose-cli.js'].some((f) => !lstatSync(join(packageRoot, f)).isFile())
    ) {
      return { version: 'unavailable', check: check('package-files', 'fail', 'package-incomplete') }
    }
    const version =
      typeof manifest.version === 'string' &&
      /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(manifest.version)
        ? manifest.version
        : 'unavailable'
    return { version, check: check('package-files', 'pass') }
  } catch {
    return { version: 'unavailable', check: check('package-files', 'fail', 'package-incomplete') }
  }
}

function dataRootCheck(dataRoot) {
  try {
    const stat = lstatSync(dataRoot)
    if (!stat.isDirectory() || stat.isSymbolicLink())
      return check('data-root', 'fail', 'data-root-unsafe')
    return isPrivateMode(stat)
      ? check('data-root', 'pass')
      : check('data-root', 'partial', 'data-root-permissions')
  } catch {
    return check('data-root', 'unavailable', 'data-root-missing')
  }
}

function pendingCheck(dataRoot) {
  try {
    const directory = join(dataRoot, 'pending')
    if (!lstatSync(directory).isDirectory())
      return check('pending-files', 'unavailable', 'pending-unavailable')
    const count = readdirSync(directory, { withFileTypes: true }).filter(
      (e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.json'),
    ).length
    return check('pending-files', 'pass', null, count)
  } catch {
    return check('pending-files', 'unavailable', 'pending-unavailable')
  }
}

async function isolatedPluginSmoke() {
  const root = mkdtempSync(join(tmpdir(), 'obsidian-mem-diagnostic-smoke-'))
  let services
  try {
    const vaultPath = join(root, 'vault')
    mkdirSync(vaultPath, { mode: 0o700 })
    await import('./index.js')
    const { validateConfig } = await import('./config.js')
    const { createMemoryServices } = await import('./tools.js')
    services = createMemoryServices({
      config: validateConfig({ vaultPath }),
      dataRoot: join(root, 'dsh', 'data', 'obsidian-mem'),
      cwd: root,
      home: root,
    })
    const result = await services.admin({ action: 'diagnostics' })
    return result?.action === 'diagnostics' && Array.isArray(result?.result?.events)
  } finally {
    try {
      await services?.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/** Build a content-free diagnostic report from environment checks and recent journal events. */
export async function buildDiagnosticReport({
  dataRoot,
  packageRoot,
  now = () => new Date(),
  smoke = isolatedPluginSmoke,
}) {
  const packageState = packageInfo(packageRoot)
  let journal
  try {
    journal = readDiagnosticJournal({ dataRoot, now })
  } catch {
    journal = { events: [], dropped: 0, corrupt: 0, expired: 0, status: 'partial', config: null }
  }
  let smokeCheck
  try {
    smokeCheck = (await smoke())
      ? check('plugin-smoke', 'pass')
      : check('plugin-smoke', 'fail', 'plugin-smoke-failed')
  } catch {
    smokeCheck = check('plugin-smoke', 'unavailable', 'plugin-smoke-failed')
  }
  const events = []
  for (const item of journal.events) {
    if (typeof item?.run !== 'string' || !/^r[1-9][0-9]*$/.test(item.run)) continue
    const { run, ...raw } = item
    const event = decodeDiagnosticEvent(raw)
    if (event) events.push({ run, ...event })
  }
  const report = {
    format: 'dsh-obsidian-mem-diagnostics',
    schemaVersion: 1,
    generatedAt: now().toISOString(),
    environment: {
      pluginVersion: packageState.version,
      nodeVersion: process.versions.node,
      dshVersion: 'unavailable',
      platform: platform(),
      arch: arch(),
      config: journal.config ?? 'unavailable',
    },
    checks: [
      atLeast(process.versions.node, '22.22.2')
        ? check('node-floor', 'pass')
        : check('node-floor', 'fail', 'node-too-old'),
      await fts5Check(),
      packageState.check,
      dataRootCheck(dataRoot),
      check(
        'diagnostic-journal',
        journal.status === 'ok' ? 'pass' : journal.status,
        journal.status === 'ok' ? null : 'journal-unavailable',
      ),
      pendingCheck(dataRoot),
      smokeCheck,
    ],
    eventWindow: {
      status: journal.status,
      included: events.length,
      runs: new Set(events.map((e) => e.run)).size,
      oldestAt: events[0]?.at ?? null,
      newestAt: events.at(-1)?.at ?? null,
      dropped: journal.dropped,
      corrupt: journal.corrupt,
      expired: journal.expired,
      truncated: 0,
    },
    events,
    limitations: [...LIMITATIONS],
  }
  while (
    Buffer.byteLength(`${JSON.stringify(report, null, 2)}\n`) > MAX_REPORT_BYTES &&
    report.events.length > 0
  ) {
    report.events.shift()
    report.eventWindow.truncated += 1
  }
  report.eventWindow.included = report.events.length
  report.eventWindow.oldestAt = report.events[0]?.at ?? null
  report.eventWindow.runs = new Set(report.events.map((e) => e.run)).size
  return report
}

const fixedError = (code) => Object.assign(new Error(code), { code })

function isSymbolicLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Exclusively write a bounded report JSON file without overwriting existing files or symlinks. */
export function writeDiagnosticReport(report, outputPath) {
  const bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`)
  if (bytes.length > MAX_REPORT_BYTES) throw fixedError('report-size-limit')
  if (typeof outputPath !== 'string' || !outputPath.trim()) throw fixedError('output-invalid')
  const requested = isAbsolute(outputPath) ? outputPath : resolve(outputPath)
  let destination
  try {
    destination = join(realpathSync(dirname(requested)), basename(requested))
    if (existsSync(destination) || isSymbolicLink(destination)) throw fixedError('output-exists')
  } catch (error) {
    if (error?.code === 'output-exists') throw error
    throw fixedError('output-write-failed')
  }
  const temporary = `${destination}.${randomUUID()}.tmp`
  let fd
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    writeFileSync(fd, bytes)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    linkSync(temporary, destination)
  } catch (error) {
    if (error?.code === 'EEXIST') throw fixedError('output-exists')
    if (typeof error?.code === 'string' && error.code.startsWith('output-')) throw error
    throw fixedError('output-write-failed')
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return destination
}
