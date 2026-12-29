// @ts-check
import { createReadStream } from 'node:fs'
import { lstat, mkdir } from 'node:fs/promises'
import { isAbsolute, posix } from 'node:path'

import { parseNote, readNoteHead, unscoped, validateKnownPropertyTypes } from './frontmatter.js'
import { isCloudManagedVaultRoot, resolveVaultFile } from './paths.js'
import { isUuidV4 } from './pointer.js'
import { readRegistry } from './registry.js'
import {
  isValidNoteId,
  locateGeneratedBlock,
  MemoryError,
  mocPathFor,
  removeGeneratedLink,
  typePrefix,
  wikilinkLine,
} from './routing.js'
import { withVaultLock } from './transaction.js'
import { walkVaultTree } from './vault-walk.js'

const scopes = ['here', 'subtree', 'project']
const sharing = ['auto', 'private']

/** A hand-written Obsidian link may omit directories, use an alias, or point
 * at a heading. It cannot be removed by editing the managed navigation block.
 * @param {string} text
 * @param {string} path
 */
export function hasNavigationLink(text, path) {
  const target = '/' + path.replace(/\.md$/i, '')
  for (const [, link] of text.matchAll(/\[\[([^\]|#\r\n]+)(?=[\]|#])/gu)) {
    if (target.endsWith('/' + link.trim().replace(/\.md$/i, ''))) return true
  }
  return false
}

/**
 * A dispute has no permanent status or frontmatter pointer. Even if one body
 * has been replaced, the opposite note can still quote the title and path.
 * Check both directions under the transaction lock, excluding only the hub
 * whose generated link is being edited by the same transaction.
 * @param {object} binding
 * @param {object} found
 * @param {string|null} hub
 */
export async function assertShareLinks(binding, found, hub) {
  const fail = () => {
    throw new MemoryError(
      'private-link',
      'Cannot safely change sharing while another note may refer to this one',
    )
  }
  if (found.note.body.includes('（contested，双方证据保留）。')) fail()
  const directory = binding.relativeDir
  const root = await resolveVaultFile(binding.vaultRoot, directory)
  await walkVaultTree(root, {
    onFile: async ({ relative, name, absolute }) => {
      const path = directory + '/' + relative
      if (path === found.path || path === hub || !/\.md$/i.test(name)) return
      // The alias can be arbitrary. Only the closing delimiter of the target
      // itself needs to fit alongside the path across a chunk boundary.
      let tail = ''
      for await (const chunk of createReadStream(absolute, { encoding: 'utf8' })) {
        const text = tail + chunk
        if (hasNavigationLink(text, found.path)) fail()
        tail = text.slice(-found.path.length - 8)
      }
    },
  })
}

/** Check the whole owner under lock, even where a long note exceeds the body
 * lookup limit. A preassigned ID must be unique across sibling areas.
 * @param {object} binding @param {string} id
 */
export async function assertAvailableId(binding, id) {
  const root = await resolveVaultFile(binding.vaultRoot, binding.relativeDir)
  await walkVaultTree(root, {
    onFile: async ({ name, absolute }) => {
      if (!/\.md$/i.test(name)) return
      const { bytes, truncated } = await readNoteHead(absolute)
      if (parseNote(bytes, { truncated }).data?.id === id)
        throw new MemoryError(
          'id-taken',
          'The requested ID already exists in this memory directory',
        )
    },
  })
}

/** The project navigation is shared. An area-owned copy cannot stand in for it.
 * @param {object} binding @param {object} data
 */
export function assertNavigationOwner(binding, data) {
  if (binding.areaId && (data.project !== binding.projectId || !unscoped(data))) {
    throw new MemoryError(
      'context-mismatch',
      'The navigation is not an unscoped hub of this project',
    )
  }
}

async function matchesNavigationSource(binding, hub, path, row) {
  if (path === hub || path.includes('\\') || posix.dirname(path) !== posix.dirname(hub))
    return false
  try {
    const file = await resolveVaultFile(binding.vaultRoot, path, { mustExist: true })
    if (!(await lstat(file)).isFile()) return false
    const { bytes, truncated } = await readNoteHead(file)
    const { data } = parseNote(bytes, { truncated })
    return (
      data?.project === binding.projectId &&
      data.trust === 'agent' &&
      data.harness === 'dsh' &&
      isValidNoteId(data.id) &&
      data.id.startsWith(typePrefix(data.type) + '-') &&
      mocPathFor(binding, data.type, { inbox: hub.endsWith('/Inbox/index.md') }) === hub &&
      (unscoped(data) ||
        (isUuidV4(data.mem_area) &&
          scopes.includes(data.mem_scope) &&
          data.mem_share === 'auto')) &&
      typeof data.title === 'string' &&
      wikilinkLine(path, data.title) === row
    )
  } catch {
    return false
  }
}

/**
 * Legacy multiline titles can imitate whole navigation rows. A prior rename
 * erases the raw alias, so verify every following row against its source
 * before removing the link. Never rewrite an ambiguous alias to make it fit.
 * @param {object} binding @param {string} hub @param {string} text
 * @param {string} path @param {string} title
 */
export async function hideNavigationLink(binding, hub, text, path, title) {
  const conflict = () => {
    throw new MemoryError(
      'generated-block-conflict',
      `Cannot safely separate the navigation links in ${hub}`,
    )
  }
  const start = `[[${path.replace(/\.md$/, '')}|`
  if (/[\r\n]/.test(title) && text.includes(start + title + ']]')) conflict()
  const next = removeGeneratedLink(text, path)
  if (hasNavigationLink(next ?? text, path)) conflict()
  if (next === null) return null
  const rows = locateGeneratedBlock(text).body.split(/\r?\n/u)
  const first = rows.findIndex((row) => row.startsWith('- ' + start))
  for (const row of rows.slice(first + 1)) {
    const sibling = row.slice(4, row.indexOf('|')) + '.md'
    if (sibling === path || !(await matchesNavigationSource(binding, hub, sibling, row))) conflict()
  }
  return next
}

function changed() {
  throw new MemoryError('context-changed', 'The write target is no longer the verified context')
}

/**
 * Adapt a resolved owner, never a caller-supplied project or area. The optional
 * resolver runs under the vault lock so it must be strictly read-only.
 * @param {object} context
 * @param {() => Promise<object>} [resolveCurrent]
 */
export function bindingForContext(context, resolveCurrent) {
  const { kind, vaultRoot, areaId, atRoot } = context
  const personal = kind === 'personal'
  const owner = personal
    ? { kind: 'library', projectId: null, relativeDir: 'Library', vaultRoot }
    : context.binding
  if (
    !isUuidV4(areaId) ||
    typeof atRoot !== 'boolean' ||
    !isAbsolute(vaultRoot) ||
    (personal
      ? atRoot || context.binding !== null
      : kind !== 'project' ||
        owner?.kind !== 'bound' ||
        !owner.registered ||
        owner.vaultRoot !== vaultRoot ||
        !isUuidV4(owner.projectId))
  )
    changed()
  const { projectId, relativeDir } = owner
  const checkTarget = async (identity) => {
    if (identity.vaultRoot !== vaultRoot || owner.hubVerified === false) changed()
    if (resolveCurrent) {
      const current = await resolveCurrent()
      if (
        current.kind !== kind ||
        current.areaId !== areaId ||
        current.atRoot !== atRoot ||
        current.vaultRoot !== vaultRoot ||
        (!personal &&
          (current.binding?.projectId !== projectId ||
            current.binding?.relativeDir !== relativeDir ||
            current.binding?.hubVerified === false ||
            !current.binding?.registered))
      )
        changed()
    } else if (
      !personal &&
      (await readRegistry(vaultRoot)).byId.get(projectId)?.dir !== relativeDir
    ) {
      changed()
    }
  }
  // Transactions require existing parent directories. Only create a directory
  // selected by the actual write, after any pending recovery and key replay.
  const prepareDirectory = async (path) => {
    const directory = posix.dirname(path)
    if (
      (personal && ['Library/Notes', 'Library/Inbox', 'Methods'].includes(directory)) ||
      (!atRoot &&
        [`${relativeDir}/Daily/${areaId}`, `${relativeDir}/_meta/areas/${areaId}`].includes(
          directory,
        ))
    ) {
      await mkdir(await resolveVaultFile(vaultRoot, directory), { recursive: true })
    }
  }
  return Object.freeze({ ...owner, areaId, atRoot, checkTarget, prepareDirectory })
}

/**
 * Create only the shared log parent for a first personal write. Project
 * registration and all bootstrap files belong to the identity resolver.
 * @param {object} binding
 * @param {{dataRoot?: string, home?: string}} [options]
 */
export async function ensureContextTarget(binding, { dataRoot, home } = {}) {
  await withVaultLock(
    binding,
    async ({ identity }) => {
      await binding.checkTarget(identity)
      const { vaultRoot } = identity
      if (await isCloudManagedVaultRoot(vaultRoot, { home })) {
        throw new MemoryError('vault-cloud-managed', 'Cannot prepare a cloud-managed vault')
      }
      const { conflicts } = await validateKnownPropertyTypes(vaultRoot, { home })
      if (conflicts.length) {
        const code = conflicts.every((c) => c.reason === 'type-conflict')
          ? 'property-type-conflict'
          : 'property-preflight-conflict'
        throw new MemoryError(code, conflicts[0].message)
      }
      if (binding.kind === 'library') {
        await mkdir(await resolveVaultFile(vaultRoot, '_meta'), { recursive: true })
      }
    },
    { dataRoot, home, recover: true },
  )
  return binding
}

/** Render the scope from the binding, ignoring any raw Markdown keys in input.
 * @param {object} binding
 * @param {object} [request]
 * @param {object} [previous]
 */
export function contextFields(binding, request = {}, previous = undefined) {
  const { memoryScope, memoryShare } = request
  if (!binding.areaId || (previous && memoryScope === undefined && memoryShare === undefined))
    return {}
  const scope = memoryScope === undefined ? (previous?.mem_scope ?? 'here') : memoryScope
  const share = memoryShare === undefined ? (previous?.mem_share ?? 'auto') : memoryShare
  if (!scopes.includes(scope) || (scope === 'project' && binding.projectId === null)) {
    throw new RangeError('memoryScope must be here, subtree or (in a project) project')
  }
  if (!sharing.includes(share)) throw new RangeError('memoryShare must be auto or private')
  if (
    previous &&
    share !== (previous.mem_share ?? 'auto') &&
    (previous.supersedes || previous.superseded_by || previous.status === 'contested')
  ) {
    throw new MemoryError(
      'private-link',
      'Changing one side of a lifecycle link could disclose a private title',
    )
  }
  return { mem_area: binding.areaId, mem_scope: scope, mem_share: share }
}

function areaPathMatches(binding, path) {
  const prefix = binding.relativeDir + '/'
  if (!path.startsWith(prefix)) return false
  const relative = path.slice(prefix.length)
  const parts = relative.split('/')
  if (parts[0] === 'Daily') {
    return binding.atRoot ? parts.length === 2 : parts.length === 3 && parts[1] === binding.areaId
  }
  if (relative.startsWith('_meta/areas/')) return !binding.atRoot && parts[2] === binding.areaId
  if (relative === '_meta/hot.md') return binding.atRoot
  return true
}

/** Wider applicability confers no right to update the note from another area.
 * @param {object} binding
 * @param {object} data
 * @param {string} [path]
 */
export function noteInContext(binding, data, path = undefined) {
  if (!binding.areaId) return true
  if (data?.project !== binding.projectId || (path && !areaPathMatches(binding, path))) return false
  const { mem_area: area, mem_scope: scope, mem_share: share } = data
  if (area === undefined && scope === undefined && share === undefined)
    return binding.atRoot === true
  return (
    area === binding.areaId &&
    scopes.includes(scope) &&
    sharing.includes(share) &&
    (scope !== 'project' || binding.projectId !== null)
  )
}

/** Containers are selected by path, so their recorded owner must agree too.
 * @param {object} binding
 * @param {object} data
 * @param {string} path
 */
export function assertContextOwner(binding, data, path) {
  if (!noteInContext(binding, data, path)) {
    throw new MemoryError('context-mismatch', `${path} does not belong to this write target`)
  }
}
