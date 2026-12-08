// @ts-check
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'

import { PathSafetyError, resolveVaultFile } from './paths.js'
import { isUuidV4, isValidSlug } from './pointer.js'

/** Vault directory holding one fixed directory per project (R4). */
export const PROJECTS_DIR = 'Projects'
/** Separator between slug and short id in a project directory name. */
export const PROJECT_DIR_SEPARATOR = '--'
/** Plugin-managed registry path inside the vault. */
export const REGISTRY_RELATIVE_PATH = '_meta/registry.md'
/** Fixed columns of the plugin-managed registry table. */
export const REGISTRY_COLUMNS = Object.freeze([
  'projectId',
  'hub 相对路径',
  'displayName',
  'remote',
])

const REGISTRY_REGION_PATTERN =
  /<!--\s*obsidian-mem:registry begin([^>]*)-->(\r?\n)?([\s\S]*?)<!--\s*obsidian-mem:registry end\s*-->/
// eslint-disable-next-line no-control-regex -- detecting control characters in table cells
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const REGISTRY_PREAMBLE = [
  '# 项目注册表',
  '',
  '已绑定项目的 hub 索引（MOC）。由 dsh-obsidian-mem 生成的区块带有 `obsidian-mem:registry` 标记，',
  '区块内容哈希写在起始标记里；手工修改该区块会使哈希失配，插件将停止写入并报告冲突。',
  '',
  '',
].join('\n')

/** The vault registry exists but cannot be trusted. */
export class RegistryError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: Error }} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RegistryError'
    this.code = code
  }
}

const fail = (code, message, cause) => {
  throw new RegistryError(code, message, cause === undefined ? undefined : { cause })
}

/**
 * Fixed vault-relative project directory `Projects/<slug>--<id8>`.
 * @param {string} slug
 * @param {string} projectId
 * @returns {string}
 */
export function projectRelativeDir(slug, projectId) {
  if (!isValidSlug(slug)) throw new RangeError('slug')
  if (!isUuidV4(projectId)) throw new RangeError('projectId')
  return `${PROJECTS_DIR}/${slug}${PROJECT_DIR_SEPARATOR}${projectId.slice(0, 8)}`
}

/**
 * Parse and validate rows inside `_meta/registry.md`.
 * @param {string} text
 * @param {{ path?: string }} [options]
 * @returns {{ regionPresent: boolean, rows: object[] }}
 */
export function parseRegistryMarkdown(text, { path = REGISTRY_RELATIVE_PATH } = {}) {
  const body = String(text)
  const begins = body.match(/<!--\s*obsidian-mem:registry begin/g)?.length ?? 0
  const ends = body.match(/<!--\s*obsidian-mem:registry end/g)?.length ?? 0
  if (begins !== ends) fail('registry-invalid', `${path} has an unterminated registry region`)
  if (begins > 1) fail('registry-invalid', `${path} has more than one registry region`)
  if (begins === 0) return { regionPresent: false, rows: [] }
  const match =
    /<!--\s*obsidian-mem:registry begin[^>]*-->([\s\S]*?)<!--\s*obsidian-mem:registry end\s*-->/.exec(
      body,
    )
  if (!match) fail('registry-invalid', `${path} has a malformed registry region`)

  const rows = []
  const byId = new Map()
  const byDir = new Map()
  const lines = match[1]
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'))
  for (let i = 0; i < lines.length; i += 1) {
    const cells = splitTableCells(lines[i])
    if (isSeparatorRow(cells)) continue
    if (cells.length === 4 && cells[0].toLowerCase() === 'projectid') continue
    if (cells.length !== 4)
      fail('registry-invalid', `${path} row ${i + 1} must have exactly 4 columns`)
    const [projectId, hubCell, displayName, remote] = cells
    if (!isUuidV4(projectId)) {
      fail('registry-invalid', `${path} row ${i + 1} has no UUIDv4 projectId`)
    }
    const dir = hubCellToDir(hubCell)
    if (!dir) fail('registry-invalid', `${path} row ${i + 1} has no hub path`)
    if (byId.has(projectId))
      fail('registry-duplicate-id', `${path} lists ${projectId} more than once`)
    const owner = byDir.get(dir)
    if (owner !== undefined && owner !== projectId) {
      fail('registry-duplicate-directory', `${path} maps both ${owner} and ${projectId} to ${dir}`)
    }
    byId.set(projectId, dir)
    byDir.set(dir, projectId)
    rows.push({ projectId, dir, displayName, remote })
  }
  for (const row of rows) {
    const shape = parseProjectRelativeDir(row.dir)
    if (!shape) {
      fail('registry-invalid', `${path} hub path is not ${PROJECTS_DIR}/<slug>--<id8>: ${row.dir}`)
    }
    if (shape.id8 !== row.projectId.slice(0, 8)) {
      fail('registry-invalid', `${path} hub path ${row.dir} does not match ${row.projectId}`)
    }
  }
  return { regionPresent: true, rows }
}

/**
 * Read and validate `_meta/registry.md`, guarding symlinks and read errors.
 * @param {string} vaultRoot
 * @returns {Promise<{path: string, regionPresent: boolean, rows: object[], byId: Map<string, object>, byDir: Map<string, string>}>}
 */
export async function readRegistry(vaultRoot) {
  const configuredPath = join(vaultRoot, REGISTRY_RELATIVE_PATH)
  let path
  try {
    path = await resolveVaultFile(vaultRoot, REGISTRY_RELATIVE_PATH)
  } catch (error) {
    if (error instanceof PathSafetyError) fail('registry-symlink', error.message, error)
    if (typeof error?.code === 'string') {
      fail('registry-unreadable', `cannot read ${configuredPath}: ${error.code}`, error)
    }
    throw error
  }
  let stat
  try {
    stat = await fs.lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { path, regionPresent: false, rows: [], byId: new Map(), byDir: new Map() }
    }
    fail('registry-unreadable', `cannot read ${path}: ${error.code ?? error.message}`, error)
  }
  if (!stat.isFile()) fail('registry-invalid', `${path} is not a regular file`)
  let bytes
  try {
    bytes = await fs.readFile(path)
  } catch (error) {
    fail('registry-unreadable', `cannot read ${path}: ${error.code ?? error.message}`, error)
  }
  const { regionPresent, rows } = parseRegistryMarkdown(bytes.toString('utf8'), { path })
  return {
    path,
    regionPresent,
    rows,
    byId: new Map(rows.map((r) => [r.projectId, r])),
    byDir: new Map(rows.map((r) => [r.dir, r.projectId])),
  }
}

/**
 * Escape a Markdown table cell (`\\` and `|`); rejects control characters.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeRegistryCell(value) {
  const text = String(value ?? '')
  if (CONTROL_CHARACTERS.test(text)) {
    throw new RangeError('a registry cell must not contain control characters')
  }
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')
}

const registryRowText = (row) =>
  `| ${[
    escapeRegistryCell(row.projectId),
    escapeRegistryCell(`[[${row.dir}/index|${basename(row.dir)}]]`),
    escapeRegistryCell(row.displayName),
    escapeRegistryCell(row.remote ?? ''),
  ].join(' | ')} |`

/**
 * Render the plugin-managed registry table region including markers and body sha256.
 * @param {object[]} rows
 * @returns {string}
 */
export function renderRegistryRegion(rows) {
  const body = `${[
    `| ${REGISTRY_COLUMNS.join(' | ')} |`,
    `| ${REGISTRY_COLUMNS.map(() => '---').join(' | ')} |`,
    ...rows.map(registryRowText),
  ].join('\n')}\n`
  return `<!-- obsidian-mem:registry begin sha256:${sha256Hex(body)} -->\n${body}<!-- obsidian-mem:registry end -->\n`
}

/**
 * Locate the generated registry region and verify its declared hash.
 * @param {string} text
 * @returns {{regionText: string, body: string, declaredHash: string|null, matches: boolean, start: number, end: number}|null}
 */
export function inspectRegistryRegion(text) {
  const match = REGISTRY_REGION_PATTERN.exec(String(text))
  if (!match) return null
  const body = match[3]
  const declaredHash = /sha256:([0-9a-f]{64})/.exec(match[1])?.[1] ?? null
  return {
    regionText: match[0],
    body,
    declaredHash,
    matches: declaredHash !== null && declaredHash === sha256Hex(body),
    start: match.index,
    end: match.index + match[0].length,
  }
}

/** @param {object[]} rows @returns {string} */
export const renderRegistryDocument = (rows) => `${REGISTRY_PREAMBLE}${renderRegistryRegion(rows)}`

/** @param {string} value @returns {string} */
export const sha256Hex = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex')

function splitTableCells(line) {
  let body = line.trim()
  if (body.startsWith('|')) body = body.slice(1)
  if (body.endsWith('|')) body = body.slice(0, -1)
  const cells = []
  let current = ''
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]
    if (ch === '\\' && (body[i + 1] === '|' || body[i + 1] === '\\')) {
      current += body[i + 1]
      i += 1
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

const isSeparatorRow = (cells) => cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c))

function hubCellToDir(cell) {
  let value = String(cell).trim()
  const wikilink = /^\[\[([^\]|]+)(?:\|[^\]]*)?\]\]$/.exec(value)
  if (wikilink) value = wikilink[1].trim()
  return value
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .replace(/\/index(?:\.md)?$/, '')
}

/**
 * Parse `Projects/<slug>--<8-hex>` into `{ slug, id8 }` or `null`.
 * @param {string} dir
 * @returns {{slug: string, id8: string}|null}
 */
export function parseProjectRelativeDir(dir) {
  if (typeof dir !== 'string' || !dir.startsWith(`${PROJECTS_DIR}/`)) return null
  const match = /^(.*)--([0-9a-f]{8})$/.exec(dir.slice(PROJECTS_DIR.length + 1))
  return match && isValidSlug(match[1]) ? { slug: match[1], id8: match[2] } : null
}
