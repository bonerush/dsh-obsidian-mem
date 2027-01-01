// @ts-check
import { createHmac, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

import { lstatOrNull } from './fs-atomic.js'
import { runGit } from './git.js'
import { contextOwnerHome, matchesDirectoryPath } from './paths.js'
import { parsePointerBytes } from './pointer.js'
import {
  canonicalJson,
  ensurePrivateDirChain,
  readPrivateJson,
  writePrivateJsonAtomic,
} from './private-state.js'
import { parseProjectRelativeDir, sha256Hex } from './registry.js'
import { withVaultLock } from './transaction.js'

const MAX_BYTES = 4 * 1024 * 1024
const HEX = /^[0-9a-f]{64}$/

function invalidMap() {
  throw Object.assign(new Error('Invalid local project map'), { code: 'context-map-invalid' })
}

const pathChain = (root, path) => [root, join(root, 'contexts'), dirname(path), path]

async function checkPath(root, path, directory = false) {
  for (const part of pathChain(root, path)) {
    const stat = await lstatOrNull(part)
    if (!stat) return false
    const file = part === path && !directory
    if (file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) invalidMap()
    // Legacy plugin roots can be 0755. Everything we put below contexts
    // must be private, including the directory that publishes reservations.
    if (
      process.getuid &&
      (stat.uid !== process.getuid() || stat.mode & (part === root ? 0o022 : 0o077))
    ) {
      invalidMap()
    }
  }
  return true
}

function checksum({ schema, vaultHash, owner, key, projects }) {
  return sha256Hex(canonicalJson({ schema, vaultHash, owner, key, projects }))
}

function validateMap(map, vaultHash, owner) {
  if (
    map.schema !== 1 ||
    map.vaultHash !== vaultHash ||
    map.owner !== owner ||
    typeof map.key !== 'string' ||
    !HEX.test(map.key) ||
    map.checksum !== checksum(map) ||
    !map.projects ||
    typeof map.projects !== 'object' ||
    Array.isArray(map.projects)
  )
    invalidMap()
  for (const [key, record] of Object.entries(map.projects)) {
    if (
      !HEX.test(key) ||
      !['reserved', 'active'].includes(record?.phase) ||
      !record.pointer ||
      (record.origin !== null && !HEX.test(record.origin))
    )
      invalidMap()
    const pointer = parsePointerBytes(Buffer.from(JSON.stringify(record.pointer)))
    if (parseProjectRelativeDir(record.relativeDir)?.id8 !== pointer.projectId.slice(0, 8))
      invalidMap()
  }
}

function keyedHash(map, evidence) {
  return createHmac('sha256', Buffer.from(map.key, 'hex')).update(evidence).digest('hex')
}

// The remote can contradict an existing mapping. It never establishes one.
// Local paths, credentials and query strings are outside the comparison.
async function originHint(root) {
  const raw = await runGit(root, ['config', '--local', '--get', 'remote.origin.url']).catch(
    (error) => {
      if (error.code === 1) return ''
      throw error
    },
  )
  const value = raw.trim()
  if (!value || /^[a-z]:[\\/]/i.test(value)) return null
  const scp = /^(?:[^@/\s]+@)?([^/:\s]+):([^/].*)$/u.exec(value)
  let url
  try {
    url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value)
  } catch {
    return null
  }
  if (!['https:', 'http:', 'git:', 'ssh:'].includes(url.protocol) || !url.host) return null
  return url.host.toLowerCase() + url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
}

/**
 * Look up an exact common-directory object, scoped to the canonical vault.
 * The first read creates neither a local key nor a reservation. Only a writer
 * inside withContextReservation may persist a newly allocated project.
 * @param {{dataRoot: string, realData: string, vaultRoot: string, home: string, pin?:Function}} options
 * @param {string} evidence
 * @param {string} root
 * @param {{projectId:string, schema:number, slug:string, displayName:string}|null} explicit
 */
export async function openContextMap(
  { dataRoot, realData, vaultRoot, home, pin },
  evidence,
  root,
  explicit,
) {
  if (!matchesDirectoryPath(dataRoot, realData)) invalidMap()
  const owner = sha256Hex(
    canonicalJson([process.getuid?.(), await contextOwnerHome(home), realData]),
  )
  const vaultHash = sha256Hex(vaultRoot)
  const path = join(dataRoot, 'contexts', vaultHash, 'projects.json')
  if (pin) await pin(pathChain(dataRoot, path))
  const io = { root: dataRoot, maxBytes: MAX_BYTES }
  let map = null
  if (await checkPath(dataRoot, path)) {
    map = await readPrivateJson(path, io)
    if (!map || !(await checkPath(dataRoot, path))) invalidMap()
    validateMap(map, vaultHash, owner)
  }
  // A legacy reservation only proves ownership of an interrupted bootstrap.
  // Never let removal of a pointer turn it into a pointerless mapping.
  const legacy = explicit && !map?.projects[keyedHash(map, evidence)]
  const locator = legacy
    ? canonicalJson([
        evidence,
        explicit.schema,
        explicit.projectId,
        explicit.slug,
        explicit.displayName,
      ])
    : evidence
  const record = map?.projects[keyedHash(map, locator)] ?? null
  const hint = record?.origin ? await originHint(root) : null
  if (record?.origin && (!hint || record.origin !== keyedHash(map, hint))) {
    throw Object.assign(new Error('The project origin changed'), { code: 'context-origin-changed' })
  }
  return {
    record,
    async save(binding, phase) {
      map ??= { schema: 1, vaultHash, owner, key: randomBytes(32).toString('hex'), projects: {} }
      const { projectId, displayName, slug, schema, relativeDir } = binding
      const origin = record || legacy ? null : await originHint(root)
      const key = keyedHash(map, locator)
      if (legacy && phase === 'active') delete map.projects[key]
      else
        map.projects[key] = {
          phase,
          origin: record?.origin ?? (origin ? keyedHash(map, origin) : null),
          relativeDir,
          pointer: { projectId, displayName, slug, schema },
        }
      map.checksum = checksum(map)
      validateMap(map, vaultHash, owner)
      await checkPath(dataRoot, path)
      await writePrivateJsonAtomic(path, map, {
        ...io,
        beforeRename: async () => {
          await checkPath(dataRoot, path)
        },
      })
    },
  }
}

/**
 * Serialize reservations across processes. A separate, vault-scoped lock under
 * contexts lets bootstrapVault take the transaction lock for the registry.
 * @param {{dataRoot: string, vaultRoot: string, home: string}} options
 * @param {string} projectId - an existing or proposed real project UUID.
 * @param {() => Promise<*>} task
 */
export async function withContextReservation({ dataRoot, vaultRoot, home }, projectId, task) {
  const directory = join(dataRoot, 'contexts', sha256Hex(vaultRoot))
  await ensurePrivateDirChain(join(directory, 'locks', 'reservation'), dataRoot)
  if (!(await checkPath(dataRoot, join(directory, 'locks'), true))) invalidMap()
  return withVaultLock({ projectId, vaultRoot }, task, { dataRoot: directory, home })
}
