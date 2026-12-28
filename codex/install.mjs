#!/usr/bin/env node
// @ts-check
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { main as prepare, mcpConfig } from './prepare.mjs'
import { codexHome, RECALL_GUIDE } from './project-guide.mjs'

const owner = '<!-- dsh-obsidian-mem:guide'
const end = '<!-- /dsh-obsidian-mem:guide -->'
const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
const changed = () =>
  new Error('Global memory guide was edited or duplicated. Preserving AGENTS.md.')

/** Keep the separator reversible so removing the rule restores even a missing final newline. */
function edit(text, remove) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const at = text.indexOf(owner)
  if (at < 0 && !text.includes(end)) {
    if (remove || text.split(/\r?\n/u).some((line) => line.trim() === RECALL_GUIDE)) return text
  } else {
    const last = text.indexOf(end)
    if (at < 0 || last <= at || text.lastIndexOf(owner) !== at || text.lastIndexOf(end) !== last)
      throw changed()
    const match =
      /^<!-- dsh-obsidian-mem:guide v1 ([01]) ([a-f0-9]{16}) -->\r?\n([^\r\n]+)\r?\n$/u.exec(
        text.slice(at, last),
      )
    if (!match || digest(match[3]) !== match[2]) throw changed()
    const before = text.slice(0, at)
    const after = text.slice(last + end.length)
    if ((before && !before.endsWith('\n')) || (after && !/^\r?\n/u.test(after))) throw changed()
    if (remove) {
      const tail = after.replace(/^\r?\n/u, '')
      return (match[1] === '1' && !tail ? before.replace(/\r?\n$/u, '') : before) + tail
    }
    if (match[3] === RECALL_GUIDE) return text
    if ((before + after).split(/\r?\n/u).some((line) => line.trim() === RECALL_GUIDE))
      throw changed()
    return before + block(match[1], nl) + after
  }
  const sep = text && !text.endsWith('\n')
  return text + (sep ? nl : '') + block(sep ? '1' : '0', nl) + nl
}

function block(sep, nl) {
  return [owner + ' v1 ' + sep + ' ' + digest(RECALL_GUIDE) + ' -->', RECALL_GUIDE, end].join(nl)
}

async function snapshot(file) {
  const stat = await fs.lstat(file).catch((e) => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 * 1024)
    throw new Error('Unsafe or oversized global AGENTS.md')
  const handle = await fs.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const actual = await handle.stat()
    if (actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== stat.size)
      throw changed()
    const bytes = await handle.readFile()
    if (!isUtf8(bytes) || bytes.includes(0) || bytes.length !== stat.size) throw changed()
    return { text: bytes.toString(), mode: stat.mode & 0o777, ino: stat.ino }
  } finally {
    await handle.close()
  }
}

/** Called only by an explicit install/update or removal. Hooks and MCP never edit instructions. */
export async function syncGuide(home = codexHome(), remove = false) {
  if (!isAbsolute(home) || !(await fs.lstat(home)).isDirectory())
    throw new Error('Unsafe CODEX_HOME')
  const file = join(home, 'AGENTS.md')
  const lock = file + '.obsidian-mem.lock'
  const guard = await fs.open(lock, 'wx', 0o600)
  try {
    const old = await snapshot(file)
    const next = edit(old?.text ?? '', remove)
    if (next === (old?.text ?? '')) return 'unchanged'
    if (Buffer.byteLength(next) > 256 * 1024) throw new Error('Oversized global AGENTS.md')
    const tmp = join(home, '.obsidian-mem-' + randomUUID() + '.tmp')
    const fd = await fs.open(tmp, 'wx', 0o600)
    try {
      try {
        await fd.writeFile(next)
        if (old && process.platform !== 'win32') await fd.chmod(old.mode)
        await fd.sync()
      } finally {
        await fd.close()
      }
      if (!old) await fs.link(tmp, file)
      else {
        if (JSON.stringify(old) !== JSON.stringify(await snapshot(file))) throw changed()
        await fs.rename(tmp, file)
      }
    } finally {
      await fs.rm(tmp, { force: true })
    }
    return remove ? 'removed' : old ? 'updated' : 'created'
  } finally {
    await guard.close()
    await fs.unlink(lock)
  }
}

/** Refresh the materialized plugin before publishing any global instructions. */
export async function install({
  bin = 'codex',
  guide = true,
  run = async (args) => JSON.parse(execFileSync(bin, [...args, '--json'], { encoding: 'utf8' })),
} = {}) {
  const home = codexHome()
  if (!isAbsolute(home)) throw new Error('CODEX_HOME must be absolute')
  const market = fileURLToPath(new URL('./marketplace', import.meta.url))
  const id = 'dsh-obsidian-mem@dsh-obsidian-mem-local'
  const registration = await run(['plugin', 'marketplace', 'add', market])
  if (registration.marketplaceName !== 'dsh-obsidian-mem-local')
    throw new Error('Unexpected marketplace')
  const result = await run(['plugin', 'add', id])
  const path = join(result.installedPath, '.mcp.json')
  if (
    result.pluginId !== id ||
    JSON.stringify(JSON.parse(await fs.readFile(path, 'utf8'))) !== JSON.stringify(mcpConfig())
  )
    throw new Error('Installed MCP declaration does not match this checkout')
  if (!guide) return 'skipped'
  const status = await syncGuide(home)
  const override = await fs.lstat(join(home, 'AGENTS.override.md')).catch((e) => {
    if (e.code !== 'ENOENT') throw e
    return null
  })
  if (override?.size)
    console.warn('AGENTS.override.md may shadow the global guide. Check instruction sources.')
  return status
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2)
    const bin = args[0] === '--codex' ? args.splice(0, 2)[1] : 'codex'
    if (
      !bin ||
      args.length > 1 ||
      (args.length && !['--no-guide', '--remove-guide'].includes(args[0]))
    )
      throw new Error('Usage: node codex/install.mjs [--codex path] [--no-guide | --remove-guide]')
    if (args[0] !== '--remove-guide' && prepare({ log: () => true }) !== 0)
      throw new Error('Preparation failed')
    const result =
      args[0] === '--remove-guide'
        ? await syncGuide(codexHome(), true)
        : await install({ bin, guide: args[0] !== '--no-guide' })
    console.log('Global memory guide ' + result + ' · ' + join(codexHome(), 'AGENTS.md'))
  } catch (e) {
    console.error('Codex setup: ' + e.message)
    process.exitCode = 1
  }
}
