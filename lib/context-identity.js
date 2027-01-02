// @ts-check
import { createHash } from 'node:crypto'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

import { openContextMap, withContextReservation } from './context-map.js'
import { FRONTMATTER_SCAN_LIMIT, parseNote } from './frontmatter.js'
import { lstatOrNull } from './fs-atomic.js'
import { runGit } from './git.js'
import { isInside, resolveDataRoot, resolveVaultFile, resolveVaultRoot } from './paths.js'
import { newPointer, POINTER_FILENAME, readPointer, samePointer } from './pointer.js'
import { projectRelativeDir, readRegistry } from './registry.js'
import { bootstrapVault, resolveBinding } from './vault.js'

function refuse(code) {
  throw Object.assign(new Error(code), { code })
}

// An area names durable memory, but an in-flight request also needs the
// same physical directory. Keep that transient proof off every public view.
const inspected = new WeakMap()

async function directoryEvidence(path, explicit = false) {
  const info = await stat(path, { bigint: true })
  if (!info.isDirectory() || (!explicit && (!info.ino || info.birthtimeNs <= 0n)))
    refuse('directory-unverifiable')
  return JSON.stringify([path, String(info.dev), String(info.ino), String(info.birthtimeNs)])
}

// Area IDs only select notes within an already verified owner. A digest
// keeps directory names out of Markdown and works before the first write.
function areaId(...parts) {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const id = bytes.toString('hex')
  return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join(
    '-',
  )
}

function scope(ids) {
  return { areaId: ids[0], ancestors: Object.freeze(ids.slice(1)) }
}

async function personalScope(cwd, options) {
  const home = (await resolveVaultRoot(options.home)).root
  const ids = []
  let path = cwd
  for (;;) {
    ids.push(areaId('personal', options.realData, options.vaultRoot, await directoryEvidence(path)))
    const parent = dirname(path)
    if (path === home || parent === home || parent === dirname(parent) || ids.length >= 32) break
    path = parent
  }
  return scope(ids)
}

function projectScope(cwd, root, owner) {
  const ids = []
  for (let path = cwd; ; path = dirname(path)) {
    ids.push(areaId('project', owner, relative(root, path).split(sep).join('/')))
    if (path === root) return scope(ids)
  }
}

async function gitPaths(path) {
  const result = await runGit(path, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-common-dir',
  ])
  const lines = result.replace(/\r?\n$/, '').split(/\r?\n/)
  if (lines.length !== 2 || lines.some((line) => !isAbsolute(line))) refuse('git-root-mismatch')
  return { root: await realpath(lines[0]), common: await realpath(lines[1]) }
}

function checkStorage(root, { realData, vaultRoot }) {
  for (const storage of [realData, vaultRoot]) {
    if (isInside(storage, root) || isInside(root, storage)) refuse('unsafe-storage-root')
  }
}

// A .git file alone is not proof that Git recognizes this worktree. Check
// both directions, including every sibling that could lend us a pointer.
async function gitIdentity(root, local, options) {
  // A failed sibling must not leave Git holding the caller's directory open.
  const [pathsResult, listResult] = await Promise.allSettled([
    gitPaths(root),
    runGit(root, ['worktree', 'list', '--porcelain', '-z']),
  ])
  if (pathsResult.status === 'rejected') throw pathsResult.reason
  if (listResult.status === 'rejected') throw listResult.reason
  const paths = pathsResult.value
  const listed = listResult.value
  if (paths.root !== root) refuse('git-root-mismatch')
  checkStorage(paths.common, options)
  if (options.pin)
    await options.pin([paths.common, join(paths.common, 'config'), join(paths.common, 'HEAD')])
  let included = false
  let pointer = local
  const worktrees = []
  for (const block of listed.split('\0\0')) {
    const [item, ...fields] = block.split('\0')
    if (item.startsWith('worktree ') && !fields.includes('bare'))
      worktrees.push(item.slice('worktree '.length))
  }
  async function verify(path) {
    const dir = await realpath(path)
    // Submodule lists can name the common directory instead of a checkout.
    const sibling = dir === paths.common ? (await gitPaths(dir)).root : dir
    if (sibling === root) return sibling
    checkStorage(sibling, options)
    const other = await gitPaths(sibling)
    if (other.root !== sibling || other.common !== paths.common) refuse('sibling-mismatch')
    return sibling
  }
  // Only overlap independent Git probes. Read pointers in the same order,
  // keep refusal precedence and never reuse a proof across checks or turns.
  const width = 3
  for (let i = 0; i < worktrees.length; i += width) {
    const batch = await Promise.allSettled(worktrees.slice(i, i + width).map(verify))
    for (const result of batch) {
      if (result.status === 'rejected') throw result.reason
      if (result.value === root) {
        included = true
        continue
      }
      if (options.pin)
        await options.pin([join(result.value, '.git'), join(result.value, POINTER_FILENAME)])
      const found = await readPointer(result.value)
      if (!found) continue
      if (pointer && !samePointer(pointer, found.pointer)) refuse('sibling-disagreement')
      pointer = found.pointer
    }
  }
  if (!included) refuse('worktree-unverified')
  return { pointer, evidence: await directoryEvidence(paths.common, Boolean(pointer)) }
}

async function verifyHub(vaultRoot, relativeDir, projectId) {
  const path = await resolveVaultFile(vaultRoot, `${relativeDir}/index.md`)
  const file = await lstatOrNull(path)
  if (!file) return false
  if (!file.isFile()) refuse('project-hub-invalid')
  const handle = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(FRONTMATTER_SCAN_LIMIT))
    const { data } = parseNote(buffer.subarray(0, bytesRead), { truncated: file.size > bytesRead })
    if (data?.project !== undefined && data.project !== projectId) refuse('project-hub-conflict')
    return data?.project === projectId
  } finally {
    await handle.close()
  }
}

// Before creating the hub, bootstrapVault only makes empty directories
// inside this project. Anything else needs its own ownership proof.
async function verifyEmptySkeleton(projectDir) {
  for (const entry of await readdir(projectDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || (await readdir(join(projectDir, entry.name))).length > 0)
      refuse('project-directory-occupied')
  }
}

async function verifiedBinding(root, options, pointer, record, inherited) {
  const { vaultRoot, forWrite } = options
  const { byId, byDir } = await readRegistry(vaultRoot)
  const row = byId.get(pointer.projectId)
  if (!row && record?.phase === 'active') refuse('registry-row-missing')
  const relativeDir = row?.dir ?? projectRelativeDir(pointer.slug, pointer.projectId)
  if (record && record.relativeDir !== relativeDir) refuse('registry-id-conflict')
  if (!row && byDir.has(relativeDir)) refuse('directory-taken')
  const projectDir = await resolveVaultFile(vaultRoot, relativeDir)
  const directory = await lstatOrNull(projectDir)
  if (row && !directory) refuse('registry-directory-missing')
  if (directory && !directory.isDirectory()) refuse('project-directory-not-a-directory')
  const owned = directory ? await verifyHub(vaultRoot, relativeDir, pointer.projectId) : false
  if (directory) {
    if (row && forWrite && !owned) refuse('project-hub-unverified')
    if (!row && !record && (forWrite || !owned)) refuse('registry-row-missing')
    if (!row && record && !owned) await verifyEmptySkeleton(projectDir)
  }
  return {
    ...pointer,
    kind: 'bound',
    repoRoot: root,
    vaultRoot,
    vaultExists: Boolean(await lstatOrNull(vaultRoot)),
    registered: Boolean(row),
    hubVerified: owned,
    relativeDir,
    projectDir,
    pointerPath: join(root, POINTER_FILENAME),
    pointerCreated: false,
    pointerInherited: inherited,
  }
}

async function inspect(options) {
  const legacy = await resolveBinding({ ...options, mode: 'show' })
  const { vaultRoot } = legacy
  if (legacy.kind !== 'bound' && !['no-pointer', 'no-git-root'].includes(legacy.reason)) {
    refuse(legacy.reason)
  }
  const cwd = await realpath(options.cwd)
  if (legacy.cwd && legacy.cwd !== cwd) refuse('cwd-changed')
  if (vaultRoot !== options.vaultRoot) refuse('vault-changed')
  if (isInside(cwd, vaultRoot)) refuse('vault')
  if (isInside(cwd, options.realData)) refuse('private-storage')
  if (legacy.reason === 'no-git-root') {
    return {
      context: {
        kind: 'personal',
        source: 'personal',
        binding: null,
        atRoot: false,
        vaultRoot,
        ...(await personalScope(cwd, options)),
      },
    }
  }
  const root = legacy.repoRoot
  if (!isInside(cwd, root)) refuse('cwd-changed')
  // Feedback may need to revalidate ownership inside a short filesystem
  // lease, where a second Git process cannot be started.
  if (options.pin) await options.pin([join(root, '.git'), join(root, POINTER_FILENAME)])
  const marker = await lstatOrNull(join(root, '.git'))
  const local = legacy.kind === 'bound' ? legacy : null
  if (!marker && !local) refuse('git-root-missing')
  if (marker && !marker.isFile() && !marker.isDirectory()) refuse('git-root-invalid')
  if (marker || options.forWrite) checkStorage(root, options)
  const git = marker ? await gitIdentity(root, local, options) : null
  const explicit = local ?? git?.pointer
  const evidence = git?.evidence ?? (await directoryEvidence(root, true))
  const map = await openContextMap(options, evidence, root, explicit)
  const record = map.record
  if (explicit && record && explicit.projectId !== record.pointer.projectId)
    refuse('context-map-conflict')
  const pointer = explicit ?? record?.pointer
  if (!pointer) await readRegistry(vaultRoot)
  const project = pointer
    ? await verifiedBinding(root, options, pointer, record, !local && Boolean(explicit))
    : null
  const binding = explicit || project?.registered ? Object.freeze(project) : null
  const source = local ? 'legacy-pointer' : explicit ? 'worktree' : binding ? 'local-map' : 'git'
  return {
    map,
    project,
    proof: [await directoryEvidence(cwd, true), evidence, root].join('\0'),
    context: {
      kind: binding ? 'project' : 'new-project',
      source,
      binding,
      ...(!binding && project ? { reservedProjectId: project.projectId } : {}),
      ...projectScope(cwd, root, project?.projectId ?? evidence),
      atRoot: cwd === root,
      root,
      vaultRoot,
    },
  }
}

async function prepare(options, initial) {
  const { root } = initial.context
  const candidate = initial.project ?? newPointer(root)
  return withContextReservation(options, candidate.projectId, async () => {
    const current = await inspect(options)
    if (
      current.proof !== initial.proof ||
      (initial.project && current.project?.projectId !== candidate.projectId) ||
      (!initial.project && ['legacy-pointer', 'worktree'].includes(current.context.source))
    ) {
      refuse('context-changed')
    }
    if (current.context.binding?.registered && current.map?.record?.phase !== 'reserved')
      return current.context
    const project =
      current.project ?? (await verifiedBinding(root, options, candidate, null, false))
    if (!current.map.record && !project.registered) await current.map.save(project, 'reserved')
    if (options.forWrite && !project.registered) await bootstrapVault(project, options)
    const after = await inspect(options)
    if (
      after.proof !== current.proof ||
      after.project?.projectId !== project.projectId ||
      (options.forWrite && !after.context.binding?.registered)
    )
      refuse('context-changed')
    // Registry publication is the durable middle step. A crash before this
    // final update is reconciled against that exact UUID on the next write.
    if (options.forWrite && after.map.record?.phase === 'reserved')
      await after.map.save(project, 'active')
    return after.context
  })
}

/**
 * Resolve one trusted working directory. Only pass forWrite after accepting
 * actual content. A new repository's read-only area is provisional until it
 * has a project UUID. Use the area returned by the write call for the note.
 * Ancestors run from the nearest parent to the project boundary. Personal
 * scopes stop below the home or volume root and never have a project binding.
 * An authorized capture may reserve a UUID without bootstrapping a vault.
 * Ordinary reads then expose reservedProjectId until registration. Supply
 * expectedProjectId on replay to refuse missing or redirected identities.
 * @param {{cwd: string, vaultRoot: string, dataRoot?: string, home?: string, forWrite?: boolean, reserve?: boolean, expectedProjectId?: string, expectedContext?:object,pin?:Function}} input
 */
export async function resolveMemoryContext({
  cwd,
  vaultRoot,
  dataRoot = resolveDataRoot(),
  home = homedir(),
  forWrite = false,
  reserve = false,
  expectedProjectId,
  expectedContext: expected,
  pin,
}) {
  try {
    if (typeof reserve !== 'boolean' || typeof forWrite !== 'boolean' || (reserve && forWrite))
      refuse('context-mode-invalid')
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) refuse('cwd-missing')
    if (!isAbsolute(dataRoot)) refuse('unsafe-storage-root')
    const vault = await resolveVaultRoot(vaultRoot, { home })
    vaultRoot = vault.root
    if (vault.exists && !(await stat(vaultRoot)).isDirectory()) refuse('vault-root-not-directory')
    const realData = (await resolveVaultRoot(dataRoot)).root
    if (isInside(realData, vaultRoot) || isInside(vaultRoot, realData))
      refuse('unsafe-storage-root')
    const options = { cwd, vaultRoot, home, dataRoot, realData, forWrite, pin }
    const initial = await inspect(options)
    const { context } = initial
    const proof = initial.proof ?? context.areaId
    if (expected !== undefined) {
      const prior = expected.binding?.projectId ?? expected.reservedProjectId
      if (
        !inspected.has(expected) ||
        inspected.get(expected) !== proof ||
        expected.vaultRoot !== vaultRoot ||
        (prior && initial.project?.projectId !== prior) ||
        (expected.kind === 'new-project'
          ? !['git', 'local-map'].includes(context.source)
          : expected.kind !== context.kind || expected.areaId !== context.areaId)
      )
        refuse('context-changed')
    }
    if (expectedProjectId !== undefined && initial.project?.projectId !== expectedProjectId)
      refuse('context-changed')
    let result = context
    if (
      (reserve && context.kind === 'new-project' && !initial.project) ||
      (forWrite &&
        context.kind !== 'personal' &&
        (!context.binding?.registered || initial.map?.record?.phase === 'reserved'))
    ) {
      result = await prepare(options, initial)
    }
    inspected.set(result, proof)
    return Object.freeze(result)
  } catch (error) {
    const reason = typeof error.code === 'string' ? error.code : 'identity-unavailable'
    return Object.freeze({
      kind: 'blocked',
      source: 'blocked',
      reason,
      binding: null,
      areaId: null,
      ancestors: Object.freeze([]),
      atRoot: false,
      vaultRoot,
    })
  }
}

/**
 * Explain the selected area without exposing a machine path. A marker left
 * below a later Git root can still identify historical material, but cannot
 * replace the repository owner or silently redirect the next write.
 */
export async function describeContext(selection, cwd) {
  const { context, policy } = selection
  if (context.kind === 'blocked') return {}
  const actual = await realpath(cwd)
  const root = context.root ?? actual
  if (!isInside(actual, root)) refuse('cwd-changed')
  const excluded = policy.excludedProjects.includes(context.binding?.projectId)
  const area = relative(root, actual).split(sep).join('/') || '.'
  const details = {
    area,
    source: context.source,
    excluded,
    historyEnabled: policy.history && !excluded,
  }
  if (excluded) return details
  for (let dir = actual; dir !== root; dir = dirname(dir)) {
    const local = await readPointer(dir).catch(() => null)
    if (!local) continue
    const id = local.pointer.projectId
    if (id !== context.binding?.projectId && !policy.excludedProjects.includes(id)) {
      const row = (await readRegistry(context.vaultRoot)).byId.get(id)
      if (row && (await verifyHub(context.vaultRoot, row.dir, id).catch(() => false)))
        details.previousProjectId = id
    }
    break
  }
  return details
}
