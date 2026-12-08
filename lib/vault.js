import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { lstatOrNull, renameWithRetry } from './fs-atomic.js'
import { localDate } from './note-health.js'
import { findGitRoot, runGit, scanSiblingPointers } from './git.js'
import { assertOwnedFrontmatter, validateKnownPropertyTypes } from './frontmatter.js'
import {
  isCloudManagedVaultRoot,
  isInside,
  PathSafetyError,
  resolveDataRoot,
  resolveVaultFile,
  resolveVaultRoot,
} from './paths.js'
import { TransactionError, newTransactionId, runTransaction } from './transaction.js'
import {
  createPointerExclusive,
  isValidSlug,
  isUuidV4,
  newPointer,
  POINTER_FILENAME,
  PointerError,
  readPointer,
  samePointer,
} from './pointer.js'
import {
  inspectRegistryRegion,
  parseProjectRelativeDir,
  parseRegistryMarkdown,
  PROJECTS_DIR,
  projectRelativeDir,
  readRegistry,
  REGISTRY_RELATIVE_PATH,
  renderRegistryDocument,
  renderRegistryRegion,
  RegistryError,
} from './registry.js'

/** Valid explicit binding modes (`resolveBinding({ mode })`). */
export const BIND_MODES = Object.freeze(['show', 'local', 'fork', 'retain'])

async function findPointerRoot(cwd) {
  let current = resolve(cwd)
  for (;;) {
    if ((await lstatOrNull(join(current, POINTER_FILENAME))) !== null) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

const refusal = (reason, message, extra = {}) => ({ kind: 'conflict', reason, message, ...extra })

async function readRegistrySafe(vaultRoot, ctx) {
  try {
    return { registry: await readRegistry(vaultRoot) }
  } catch (error) {
    if (error instanceof RegistryError) return { refusal: refusal(error.code, error.message, ctx) }
    throw error
  }
}

async function resolveProjectDirSafe(vaultRoot, relativeDir, home, ctx) {
  try {
    return { projectDir: await resolveVaultFile(vaultRoot, relativeDir, { home }) }
  } catch (error) {
    if (error instanceof PathSafetyError) {
      return {
        refusal: refusal('project-directory-symlink', error.message, { ...ctx, relativeDir }),
      }
    }
    throw error
  }
}

/**
 * Resolve the bound vault project (or conflict/unbound status) for `cwd` and `vaultRoot`.
 * @param {{ cwd: string, vaultRoot: string, mode?: string, dataRoot?: string|null, home?: string }} [options]
 * @returns {Promise<object>}
 */
export async function resolveBinding({
  cwd,
  vaultRoot,
  mode,
  dataRoot = null,
  home = homedir(),
} = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new RangeError('cwd must be a non-blank path')
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) {
    throw new RangeError('vaultRoot must be a non-blank path')
  }
  if (mode !== undefined && !BIND_MODES.includes(mode)) {
    throw new RangeError(`mode must be one of ${BIND_MODES.join(', ')}`)
  }

  let cwdReal = null
  let cwdCode = null
  try {
    cwdReal = await fs.realpath(cwd)
    if (!(await fs.stat(cwdReal)).isDirectory()) {
      cwdCode = 'ENOTDIR'
      cwdReal = null
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    cwdCode = error.code
  }
  const vault = await resolveVaultRoot(vaultRoot, { home })
  if (cwdReal === null) {
    return {
      kind: 'unbound',
      reason: 'cwd-missing',
      cwd,
      vaultRoot: vault.root,
      message: `the working directory ${cwd} does not resolve to a directory (${cwdCode}), so there is nothing to bind and nothing to recall from`,
      hint: 'open the session in the project directory that exists now; a session keeps the directory it was created in',
    }
  }
  if (isInside(cwdReal, vault.root)) {
    return {
      kind: 'vault',
      reason: 'vault',
      vaultRoot: vault.root,
      cwd: cwdReal,
      message:
        'the working directory is inside the memory vault; the vault itself is not a project',
    }
  }
  if (await isCloudManagedVaultRoot(vault.root, { home })) {
    return refusal(
      'vault-cloud-managed',
      `the vault at ${vault.root} is under a cloud-managed directory; move it to a fully-downloaded local directory before enabling automatic writes`,
      { vaultRoot: vault.root },
    )
  }

  const gitRoot = await findGitRoot(cwdReal)
  let repoRoot = gitRoot ?? (await findPointerRoot(cwdReal))
  const unversionedLocal = repoRoot === null && mode === 'local'
  if (unversionedLocal) repoRoot = cwdReal
  if (repoRoot === null) {
    return {
      kind: 'unbound',
      reason: 'no-git-root',
      cwd: cwdReal,
      vaultRoot: vault.root,
      message:
        'this directory is not in a git repository, so it stays read-only and is not added to long-term memory',
      hint: 'bind it explicitly with mem_admin(action="bind", mode="local")',
    }
  }

  const pointerPath = join(repoRoot, POINTER_FILENAME)
  const ctx = { repoRoot, vaultRoot: vault.root, pointerPath }
  let existing
  try {
    existing = await readPointer(repoRoot)
  } catch (error) {
    if (error instanceof PointerError) return refusal(error.code, error.message, ctx)
    throw error
  }

  if (mode === 'fork' || mode === 'retain') {
    if (existing === null) {
      return refusal(
        'no-pointer',
        `${pointerPath} does not exist, so there is no ${mode === 'fork' ? 'project identity to fork away from' : 'binding to confirm'}`,
        ctx,
      )
    }
    return mode === 'fork'
      ? forkProject({ ...ctx, existing, home })
      : retainProject({ ...ctx, existing, dataRoot, home })
  }

  let pointer
  let pointerCreated = false
  let pointerInherited = false
  if (existing !== null) {
    pointer = existing.pointer
  } else if (mode === 'show') {
    return {
      kind: 'unbound',
      reason: 'no-pointer',
      cwd: cwdReal,
      ...ctx,
      message: 'this repository has no .obsidian-mem pointer yet',
    }
  } else if (unversionedLocal) {
    pointer = newPointer(repoRoot)
    pointerCreated = await createPointerExclusive(pointerPath, pointer)
    if (!pointerCreated) {
      const raced = await readPointerOrRefuse(repoRoot, ctx)
      if (raced.refusal !== undefined) return raced.refusal
      pointer = raced.pointer
    }
  } else {
    const inheritance = await inheritSiblingPointer(repoRoot)
    if (inheritance.failure) return { ...inheritance.failure, repoRoot, vaultRoot: vault.root }
    pointer = inheritance.pointer ?? newPointer(repoRoot)
    pointerInherited = inheritance.pointer !== null
    pointerCreated = await createPointerExclusive(pointerPath, pointer)
    if (pointerCreated) {
      const duplicate = await detectConcurrentBind(repoRoot, pointer.projectId)
      if (duplicate !== null) {
        const unwound = await removeOwnPointer(repoRoot, pointer.projectId)
        return { ...duplicate, ...ctx, unwound }
      }
    } else {
      const raced = await readPointerOrRefuse(repoRoot, ctx)
      if (raced.refusal !== undefined) return raced.refusal
      pointer = raced.pointer
      pointerInherited = false
    }
  }

  const unwindAndRefuse = async (value) =>
    pointerCreated
      ? { ...value, unwound: await removeOwnPointer(repoRoot, pointer.projectId) }
      : value

  const regRes = await readRegistrySafe(vault.root, { repoRoot, vaultRoot: vault.root })
  if (regRes.refusal) return unwindAndRefuse(regRes.refusal)
  const { registry } = regRes

  const registered = registry.byId.get(pointer.projectId) ?? null
  let relativeDir
  if (registered !== null) {
    relativeDir = registered.dir
  } else {
    relativeDir = projectRelativeDir(pointer.slug, pointer.projectId)
    const owner = registry.byDir.get(relativeDir)
    if (owner !== undefined && owner !== pointer.projectId) {
      return unwindAndRefuse(
        refusal('directory-taken', `${relativeDir} already belongs to project ${owner}`, {
          repoRoot,
          vaultRoot: vault.root,
          relativeDir,
        }),
      )
    }
  }

  const dirRes = await resolveProjectDirSafe(vault.root, relativeDir, home, {
    repoRoot,
    vaultRoot: vault.root,
  })
  if (dirRes.refusal) return unwindAndRefuse(dirRes.refusal)
  const { projectDir } = dirRes

  if (registered !== null) {
    const stat = await lstatOrNull(projectDir)
    if (stat === null) {
      return unwindAndRefuse(
        refusal(
          'registry-directory-missing',
          `${registry.path} lists ${relativeDir}, but it does not exist in the vault`,
          { repoRoot, vaultRoot: vault.root, relativeDir, projectDir },
        ),
      )
    }
    if (!stat.isDirectory()) {
      return unwindAndRefuse(
        refusal('project-directory-not-a-directory', `${projectDir} is not a directory`, {
          repoRoot,
          vaultRoot: vault.root,
          relativeDir,
          projectDir,
        }),
      )
    }
  }

  return {
    kind: 'bound',
    ...pointer,
    vaultRoot: vault.root,
    vaultExists: vault.exists,
    repoRoot,
    pointerPath,
    pointerCreated,
    pointerInherited,
    relativeDir,
    projectDir,
    registered: registered !== null,
  }
}

async function readPointerOrRefuse(repoRoot, context) {
  let raced
  try {
    raced = await readPointer(repoRoot)
  } catch (error) {
    if (error instanceof PointerError)
      return { refusal: refusal(error.code, error.message, context) }
    throw error
  }
  return raced === null
    ? {
        refusal: refusal(
          'pointer-race',
          `${context.pointerPath} appeared and vanished while binding`,
          context,
        ),
      }
    : { pointer: raced.pointer }
}

async function forkProject({ repoRoot, vaultRoot, pointerPath, existing, home }) {
  const ctx = { repoRoot, vaultRoot, pointerPath }
  const next = newPointer(repoRoot)
  if (next.projectId === existing.pointer.projectId) {
    return refusal(
      'fork-same-id',
      'the fresh identity collided with the current one; nothing was changed',
      ctx,
    )
  }
  const relativeDir = projectRelativeDir(next.slug, next.projectId)
  const regRes = await readRegistrySafe(vaultRoot, ctx)
  if (regRes.refusal) return regRes.refusal
  const { registry } = regRes
  if (registry.byId.has(next.projectId)) {
    return refusal(
      'fork-id-taken',
      `${next.projectId} already owns ${registry.byId.get(next.projectId)} in the vault registry`,
      ctx,
    )
  }
  const owner = registry.byDir.get(relativeDir)
  if (owner !== undefined) {
    return refusal('directory-taken', `${relativeDir} already belongs to project ${owner}`, {
      repoRoot,
      vaultRoot,
      relativeDir,
    })
  }
  const dirRes = await resolveProjectDirSafe(vaultRoot, relativeDir, home, { repoRoot, vaultRoot })
  if (dirRes.refusal) return dirRes.refusal
  if ((await lstatOrNull(dirRes.projectDir)) !== null) {
    return refusal(
      'directory-taken',
      `${relativeDir} already exists in the vault, so the fork would write into an unowned directory`,
      { repoRoot, vaultRoot, relativeDir },
    )
  }
  const swapped = await replacePointerAtomic(pointerPath, existing.bytes, next)
  if (swapped !== null) return refusal(swapped.reason, swapped.message, ctx)
  return {
    kind: 'bound',
    ...next,
    vaultRoot,
    vaultExists: true,
    repoRoot,
    pointerPath,
    pointerCreated: false,
    pointerInherited: false,
    pointerReplaced: true,
    previousProjectId: existing.pointer.projectId,
    relativeDir,
    projectDir: dirRes.projectDir,
    registered: false,
  }
}

async function replacePointerAtomic(pointerPath, expected, next) {
  let current
  try {
    current = await fs.readFile(pointerPath)
  } catch (error) {
    return {
      reason: 'pointer-unreadable',
      message: `cannot re-read ${pointerPath}: ${error.code ?? error.message}`,
    }
  }
  if (!current.equals(expected)) {
    return {
      reason: 'pointer-changed',
      message: `${pointerPath} changed after it was read; refusing to replace another writer's identity`,
    }
  }
  const temporary = `${pointerPath}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 })
    await renameWithRetry(temporary, pointerPath)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {})
    return {
      reason: 'pointer-write-failed',
      message: `cannot replace ${pointerPath}: ${error.code ?? error.message}`,
    }
  }
  try {
    const written = JSON.parse(await fs.readFile(pointerPath, 'utf8'))
    if (written.projectId !== next.projectId) {
      return {
        reason: 'pointer-write-failed',
        message: `${pointerPath} does not carry the new identity after the fork swap`,
      }
    }
  } catch (error) {
    return {
      reason: 'pointer-write-failed',
      message: `${pointerPath} is unreadable after the fork swap: ${error.code ?? error.message}`,
    }
  }
  return null
}

async function retainProject({ repoRoot, vaultRoot, pointerPath, existing, dataRoot, home }) {
  if (typeof dataRoot !== 'string' || !dataRoot.trim()) {
    throw new RangeError(
      'mode "retain" rewrites the vault registry and therefore needs the plugin data root',
    )
  }
  const ctx = { repoRoot, vaultRoot, pointerPath }
  const remote = await standardizedRemote(repoRoot)
  if (remote === null) {
    return refusal(
      'no-remote',
      'this repository has no origin remote, so there is no hint to confirm',
      ctx,
    )
  }
  const regRes = await readRegistrySafe(vaultRoot, ctx)
  if (regRes.refusal) return regRes.refusal
  const { projectId } = existing.pointer
  const row = regRes.registry.byId.get(projectId)
  if (!row) {
    return refusal(
      'unregistered',
      `${REGISTRY_RELATIVE_PATH} has no row for ${projectId}; bootstrap the project before confirming its remote`,
      ctx,
    )
  }
  const binding = {
    kind: 'bound',
    projectId,
    slug: existing.pointer.slug,
    displayName: row.displayName,
    schema: existing.pointer.schema,
    vaultRoot,
    vaultExists: true,
    repoRoot,
    pointerPath,
    pointerCreated: false,
    pointerInherited: false,
    relativeDir: row.dir,
    registered: true,
    remote,
    retained: row.remote !== remote,
  }
  if (row.remote === remote) return binding
  try {
    await runTransaction(
      binding,
      {
        txId: newTransactionId(),
        updates: [
          {
            path: REGISTRY_RELATIVE_PATH,
            hash: '*',
            transform: (bytes) => retainRemoteTransform(bytes.toString('utf8'), projectId, remote),
          },
        ],
        receipt: null,
      },
      { dataRoot, home },
    )
  } catch (error) {
    if (error instanceof BootstrapError || error instanceof TransactionError) {
      return refusal(error.code, error.message, ctx)
    }
    throw error
  }
  return binding
}

function retainRemoteTransform(text, projectId, remote) {
  const { rows } = parseRegistryMarkdown(text, { path: REGISTRY_RELATIVE_PATH })
  const region = inspectRegistryRegion(text)
  if (!region)
    bootFail('registry-invalid', `${REGISTRY_RELATIVE_PATH} has no generated region to update`)
  assertRegistryHashOk(region, REGISTRY_RELATIVE_PATH)
  const own = rows.find((entry) => entry.projectId === projectId)
  if (!own)
    bootFail('registry-row-missing', `${REGISTRY_RELATIVE_PATH} no longer lists ${projectId}`)
  if (own.remote === remote) return null
  const nextText = spliceRegistryRegion(
    text,
    region,
    renderRegistryRegion(rows.map((e) => (e.projectId === projectId ? { ...e, remote } : e))),
  )
  assertRegistryDocument(nextText, REGISTRY_RELATIVE_PATH)
  return Buffer.from(nextText, 'utf8')
}

async function standardizedRemote(repoRoot) {
  try {
    const url = (await runGit(repoRoot, ['remote', 'get-url', 'origin'])).trim()
    return url ? url.replace(/\/+$/, '').replace(/\.git$/i, '') : null
  } catch {
    return null
  }
}

async function inheritSiblingPointer(repoRoot) {
  const scan = await scanSiblingPointers(repoRoot)
  if (!scan.ok) {
    return {
      failure: refusal('git-unavailable', `cannot enumerate sibling worktrees: ${scan.message}`, {
        detail: scan.detail,
      }),
    }
  }
  if (scan.unreadable.length > 0) {
    return {
      failure: refusal(
        'sibling-unreadable',
        'a sibling worktree could not be read, so no new project id is invented',
        {
          details: scan.unreadable,
        },
      ),
    }
  }
  const pointers = scan.siblings.map((s) => s.pointer)
  if (pointers.length === 0) return { pointer: null }
  const [first, ...rest] = pointers
  for (const other of rest) {
    if (!samePointer(first, other)) {
      return {
        failure: refusal(
          'sibling-disagreement',
          'sibling worktrees carry different .obsidian-mem pointers; bind explicitly',
          { details: [first, other] },
        ),
      }
    }
  }
  return { pointer: first }
}

async function detectConcurrentBind(repoRoot, projectId) {
  const scan = await scanSiblingPointers(repoRoot)
  if (!scan.ok) {
    return refusal(
      'git-unavailable',
      `cannot re-check sibling worktrees after writing ${POINTER_FILENAME}: ${scan.message}`,
    )
  }
  for (const s of scan.siblings) {
    if (s.pointer.projectId !== projectId) {
      return refusal(
        'concurrent-bind',
        `${POINTER_FILENAME} was created with ${projectId}, but ${s.path} already binds this repository to ${s.pointer.projectId}`,
        { details: [{ path: s.path, projectId: s.pointer.projectId }] },
      )
    }
  }
  if (scan.unreadable.length > 0) {
    return refusal(
      'sibling-unreadable',
      'a sibling worktree could not be re-read after writing the pointer',
      {
        details: scan.unreadable,
      },
    )
  }
  return null
}

async function removeOwnPointer(repoRoot, projectId) {
  try {
    const current = await readPointer(repoRoot)
    if (!current || current.pointer.projectId !== projectId) return false
    await fs.rm(current.path, { force: true })
    return true
  } catch {
    return false
  }
}

/** Remove the `.obsidian-mem` pointer created during this process if `binding.pointerCreated` holds. */
export async function releaseCreatedPointer(binding) {
  if (
    !binding ||
    typeof binding !== 'object' ||
    binding.kind !== 'bound' ||
    binding.pointerCreated !== true
  ) {
    return false
  }
  return removeOwnPointer(binding.repoRoot, binding.projectId)
}

const USER_RELATIVE_PATH = '_meta/user.md'
const MOC_DIRECTORIES = Object.freeze([
  'Docs',
  'Decisions',
  'Conventions',
  'Pitfalls',
  'Daily',
  'Inbox',
])
const HOT_SECTIONS = Object.freeze(['强约束', '进行中', '已完成'])
const BARE_DATE_KEYS = new Set(['created', 'updated', 'review_after'])
const EMPTY_GENERATED_BEGIN = `<!-- obsidian-mem:generated begin sha256:${createHash('sha256').update('').digest('hex')} -->`
const EMPTY_GENERATED_END = '<!-- obsidian-mem:generated end -->'
const VAULT_GITIGNORE = [
  '# Obsidian volatile state: the workspace layout and cache are machine-local.',
  '.obsidian/workspace.json',
  '.obsidian/workspace-mobile.json',
  '.obsidian/cache',
  '.trash/',
  '',
].join('\n')

/** Refusal thrown when bootstrapping the vault skeleton or updating `_meta/registry.md` fails. */
export class BootstrapError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'BootstrapError'
    this.code = code
  }
}

const bootFail = (code, message, cause) => {
  throw new BootstrapError(code, message, cause === undefined ? undefined : { cause })
}

function assertRegistryHashOk(region, relativePath) {
  if (region.declaredHash === null) {
    bootFail('registry-hash-missing', `${relativePath} has no sha256 hash in its registry marker`)
  }
  if (!region.matches) {
    bootFail(
      'registry-hash-mismatch',
      `${relativePath} does not match its recorded sha256; refusing to write it`,
    )
  }
}

/** Idempotently create missing vault directories/templates and register the bound project. */
export async function bootstrapVault(
  binding,
  { initGitOnCreate = false, home = homedir(), dataRoot = resolveDataRoot() } = {},
) {
  if (typeof initGitOnCreate !== 'boolean')
    throw new RangeError('initGitOnCreate must be a boolean')
  const project = validateBootstrapBinding(binding)
  const vault = await resolveVaultRoot(binding.vaultRoot, { home })
  if (await isCloudManagedVaultRoot(vault.root, { home })) {
    bootFail(
      'vault-cloud-managed',
      `refusing to bootstrap the cloud-managed vault at ${vault.root}`,
    )
  }

  if (vault.exists) {
    const preflight = await validateKnownPropertyTypes(vault.root, { home })
    if (preflight.conflicts.length > 0) {
      const [first] = preflight.conflicts
      const reasons = new Set(preflight.conflicts.map((c) => c.reason))
      const code =
        reasons.size === 1 && reasons.has('type-conflict')
          ? 'property-type-conflict'
          : 'property-preflight-conflict'
      const msg =
        preflight.conflicts.length === 1
          ? first.message
          : `${first.message} (and ${preflight.conflicts.length - 1} more conflict${preflight.conflicts.length === 2 ? '' : 's'})`
      const error = new BootstrapError(code, msg)
      error.conflicts = preflight.conflicts
      error.scanned = preflight.scanned
      throw error
    }
  }

  const registryEntry = {
    projectId: project.projectId,
    dir: project.relativeDir,
    displayName: project.displayName,
    remote: '',
  }
  const registry = await prepareRegistry(vault.root, registryEntry, { home })

  let vaultWritten = false
  let vaultCreated = false
  let gitInitialized
  let registryUpdated = false
  const createdPaths = []
  const existingPaths = []
  try {
    if (vault.exists) {
      if (!(await fs.lstat(vault.root)).isDirectory()) {
        bootFail('vault-root-not-directory', `${vault.root} is not a directory`)
      }
    } else {
      await fs.mkdir(vault.root, { recursive: true })
      vaultCreated = true
    }
    gitInitialized = vaultCreated && initGitOnCreate ? await initVaultGit(vault.root) : false

    const targets = bootstrapTargets(project, localDate())
    for (const target of targets) {
      if (target.kind !== 'file' || !target.path.endsWith('.md')) continue
      try {
        assertOwnedFrontmatter(target.contents, { path: target.path })
      } catch (error) {
        bootFail('template-invalid', error.message, error)
      }
    }
    for (const target of targets) {
      const absolute = await resolveVaultFile(vault.root, target.path, { home })
      const created =
        target.kind === 'directory'
          ? await ensureDirectory(absolute, target.path)
          : await ensureFile(absolute, target.path, target.contents)
      if (created) {
        createdPaths.push(target.path)
        vaultWritten = true
      } else {
        existingPaths.push(target.path)
      }
    }

    if (registry.changed) {
      await runTransaction(
        binding,
        {
          txId: newTransactionId(),
          creates: registry.created
            ? [{ path: registry.relativePath, contents: registry.nextText }]
            : [],
          updates: registry.created
            ? []
            : [
                {
                  path: registry.relativePath,
                  transform: (current) =>
                    current === null
                      ? renderRegistryDocument([registryEntry])
                      : registryNextText(
                          current.toString('utf8'),
                          registryEntry,
                          registry.relativePath,
                        ),
                },
              ],
          receipt: null,
        },
        { dataRoot },
      )
      registryUpdated = true
      vaultWritten = true
    }
    ;(registry.created ? createdPaths : existingPaths).push(registry.relativePath)
  } catch (error) {
    if (error && typeof error === 'object') error.vaultWritten = vaultWritten
    throw error
  }

  return {
    ...project,
    vaultRoot: vault.root,
    projectDir: await resolveVaultFile(vault.root, project.relativeDir, { home }),
    vaultCreated,
    gitInitialized,
    registryUpdated,
    createdPaths,
    existingPaths,
  }
}

function validateBootstrapBinding(binding) {
  if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
    bootFail('binding-invalid', 'bootstrapVault requires a bound project binding')
  }
  if (binding.kind !== undefined && binding.kind !== 'bound') {
    bootFail(
      'binding-invalid',
      `bootstrapVault requires a bound binding, not ${JSON.stringify(binding.kind)}`,
    )
  }
  if (!isUuidV4(binding.projectId))
    bootFail('binding-invalid', 'binding.projectId must be a UUIDv4')
  if (!isValidSlug(binding.slug)) bootFail('binding-invalid', 'binding.slug must be a vault slug')
  const { displayName } = binding
  if (
    typeof displayName !== 'string' ||
    !displayName.trim() ||
    displayName.length > 200 ||
    // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
    /[\u0000-\u001f\u007f]/.test(displayName)
  ) {
    bootFail(
      'binding-invalid',
      'binding.displayName must be a non-blank, control-character-free name of at most 200 characters',
    )
  }
  if (typeof binding.vaultRoot !== 'string' || !binding.vaultRoot.trim()) {
    bootFail('binding-invalid', 'binding.vaultRoot must be a non-blank path')
  }
  const relativeDir = binding.relativeDir ?? projectRelativeDir(binding.slug, binding.projectId)
  const shape = parseProjectRelativeDir(relativeDir)
  if (!shape) {
    bootFail(
      'binding-invalid',
      `binding.relativeDir must be ${PROJECTS_DIR}/<slug>--<projectId 前8位>: ${relativeDir}`,
    )
  }
  if (shape.id8 !== binding.projectId.slice(0, 8)) {
    bootFail(
      'binding-invalid',
      `binding.relativeDir ${relativeDir} does not carry project id ${binding.projectId}`,
    )
  }
  return { projectId: binding.projectId, slug: binding.slug, displayName, relativeDir }
}

function bootstrapTargets({ relativeDir, displayName, slug, projectId }, today) {
  const directories = [
    '_meta',
    '_meta/.history',
    'Methods',
    PROJECTS_DIR,
    relativeDir,
    `${relativeDir}/_meta`,
    ...MOC_DIRECTORIES.map((dir) => `${relativeDir}/${dir}`),
  ]
  const files = [
    { path: '.gitignore', contents: VAULT_GITIGNORE },
    { path: USER_RELATIVE_PATH, contents: userTemplate() },
    {
      path: 'Methods/index.md',
      contents: mocTemplate({ title: 'Methods', projectId: null, slug: null, today }),
    },
    {
      path: `${relativeDir}/index.md`,
      contents: mocTemplate({ title: displayName, projectId, slug, today, relativeDir }),
    },
    { path: `${relativeDir}/_meta/hot.md`, contents: hotTemplate({ projectId, slug, today }) },
    ...MOC_DIRECTORIES.map((dir) => ({
      path: `${relativeDir}/${dir}/index.md`,
      contents: mocTemplate({ title: dir, projectId, slug, today }),
    })),
  ]
  return [
    ...directories.map((path) => ({ kind: 'directory', path })),
    ...files.map((f) => ({ kind: 'file', ...f })),
  ]
}

function userTemplate() {
  const sections = [
    ['技术与框架偏好', ['- 前端一律 React + TypeScript，不用 Vue', '- Python 项目用 uv 管理依赖']],
    ['常用技能与工具', ['- 提交前跑 npm run check', '- 结构性代码问题先用 codegraph，不用 grep']],
    [
      '惯用方法（按问题类型）',
      ['- 报错排查：先复现，再二分定位，最后补测试', '- 新功能：先写契约测试，再写实现'],
    ],
    ['产出与沟通偏好', ['- 中文回答，先给结论', '- 改动后列出文件与验证命令']],
    ['禁忌', ['- 不要自动提交，等我确认']],
  ]
  return [
    ...frontmatterLines({ tags: ['dsh-mem/user'] }),
    '# 用户习惯与偏好',
    '',
    '<!-- 本文件由 obsidian-mem 在首次引导时创建，之后插件永不改写（只读）。 -->',
    '<!-- 插件会把这里的列表注入每次会话，作为跨项目的长期习惯；请按自己的实际情况改写。 -->',
    '<!-- 只有 `- ` 开头的列表行和 `##`/`###` 标题会进入简报，段落在当前实现里不会。 -->',
    '<!-- 下面每个小节里的例子都是注释：照抄一遍并改掉文字，才会真的生效。 -->',
    '',
    ...sections.flatMap(([t, ex]) => [`## ${t}`, '', ...ex.map((e) => `<!-- 例：${e} -->`), '']),
  ].join('\n')
}

function mocTemplate({ title, projectId, slug, today, relativeDir = null }) {
  return [
    ...frontmatterLines({
      id: `hub-${randomUUID()}`,
      type: 'hub',
      title,
      status: 'active',
      created: today,
      updated: today,
      tags: projectId === null ? ['dsh-mem/hub'] : ['dsh-mem/hub', `project/${slug}`],
      project: projectId,
      source: 'agent',
      harness: 'dsh',
      trust: 'agent',
    }),
    `# ${title}`,
    '',
    ...(relativeDir === null
      ? []
      : ['## 目录', '', ...MOC_DIRECTORIES.map((d) => `- [[${relativeDir}/${d}/index|${d}]]`), '']),
    '## 条目',
    '',
    EMPTY_GENERATED_BEGIN,
    EMPTY_GENERATED_END,
    '',
  ].join('\n')
}

function hotTemplate({ projectId, slug, today }) {
  return [
    ...frontmatterLines({
      type: 'hot',
      title: '热记忆',
      status: 'active',
      created: today,
      updated: today,
      tags: ['dsh-mem/hot', `project/${slug}`],
      project: projectId,
      source: 'agent',
      harness: 'dsh',
      trust: 'agent',
    }),
    '# 热记忆',
    '',
    ...HOT_SECTIONS.flatMap((s) => [`## ${s}`, '']),
    '',
  ].join('\n')
}

function frontmatterLines(fields) {
  const lines = ['---']
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue
    if (Array.isArray(v))
      lines.push(`${k}: [${v.map((i) => JSON.stringify(String(i))).join(', ')}]`)
    else if (v === null || typeof v === 'number') lines.push(`${k}: ${v}`)
    else {
      const s = String(v)
      lines.push(
        BARE_DATE_KEYS.has(k) && /^\d{4}-\d{2}-\d{2}$/.test(s)
          ? `${k}: ${s}`
          : `${k}: ${JSON.stringify(s)}`,
      )
    }
  }
  lines.push('---')
  return lines
}

async function prepareRegistry(vaultRoot, entry, { home }) {
  const relativePath = REGISTRY_RELATIVE_PATH
  const path = await resolveVaultFile(vaultRoot, relativePath, { home })
  const stat = await lstatOrNull(path)
  if (!stat) {
    const nextText = renderRegistryDocument([entry])
    assertRegistryDocument(nextText, relativePath)
    return { path, relativePath, created: true, changed: true, nextText }
  }
  if (!stat.isFile()) {
    bootFail('registry-not-a-file', `${relativePath} exists in the vault but is not a regular file`)
  }
  let text
  try {
    text = (await fs.readFile(path)).toString('utf8')
  } catch (error) {
    bootFail(
      'registry-unreadable',
      `cannot read ${relativePath}: ${error.code ?? error.message}`,
      error,
    )
  }
  const nextText = registryNextText(text, entry, relativePath)
  return {
    path,
    relativePath,
    created: false,
    changed: nextText !== null,
    nextText: nextText ?? text,
  }
}

function registryNextText(text, entry, relativePath = REGISTRY_RELATIVE_PATH) {
  const { regionPresent, rows } = parseRegistryMarkdown(text, { path: relativePath })
  const own = rows.find((r) => r.projectId === entry.projectId)
  if (own && own.dir !== entry.dir) {
    bootFail(
      'registry-id-conflict',
      `${relativePath} already maps ${entry.projectId} to ${own.dir}, not ${entry.dir}`,
    )
  }
  const owner = rows.find((r) => r.dir === entry.dir)
  if (owner && owner.projectId !== entry.projectId) {
    bootFail('registry-directory-taken', `${entry.dir} already belongs to ${owner.projectId}`)
  }
  const region = regionPresent ? inspectRegistryRegion(text) : null
  if (regionPresent) {
    if (!region)
      bootFail('registry-invalid', `${relativePath} has a registry region that cannot be located`)
    if (region.declaredHash === null) {
      bootFail('registry-hash-missing', `${relativePath} has no sha256 hash in its registry marker`)
    }
    if (!region.matches) {
      bootFail(
        'registry-hash-mismatch',
        `${relativePath} generated region does not match its recorded sha256; refusing to write it`,
      )
    }
  }
  if (own) return null
  const nextRegion = renderRegistryRegion([...rows, entry])
  const nextText = region
    ? spliceRegistryRegion(text, region, nextRegion)
    : appendRegistryRegion(text, nextRegion)
  assertRegistryDocument(nextText, relativePath)
  return nextText
}

function assertRegistryDocument(text, relativePath) {
  const { regionPresent, rows } = parseRegistryMarkdown(text, { path: relativePath })
  const region = inspectRegistryRegion(text)
  if (!regionPresent || !region?.matches) {
    bootFail('registry-invalid', `${relativePath} was not rendered as a valid generated region`)
  }
  return rows
}

function spliceRegistryRegion(text, region, nextRegion) {
  let end = region.end
  if (text.startsWith('\r\n', end)) end += 2
  else if (text.charAt(end) === '\n') end += 1
  return `${text.slice(0, region.start)}${nextRegion}${text.slice(end)}`
}

const appendRegistryRegion = (text, region) =>
  text.length === 0 ? region : `${text}${text.endsWith('\n') ? '\n' : '\n\n'}${region}`

async function ensureDirectory(path, relativePath) {
  const check = (stat) => {
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      bootFail('not-a-directory', `${relativePath} exists in the vault but is not a directory`)
    }
    return false
  }
  const stat = await lstatOrNull(path)
  if (stat) return check(stat)
  try {
    await fs.mkdir(path, { recursive: true })
    return true
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    return check(await lstatOrNull(path))
  }
}

async function ensureFile(path, relativePath, contents) {
  let handle
  try {
    handle = await fs.open(path, 'wx', 0o644)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const stat = await fs.lstat(path)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      bootFail('not-a-file', `${relativePath} exists in the vault but is not a regular file`)
    }
    return false
  }
  try {
    await handle.writeFile(contents, 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fs.rm(path, { force: true }).catch(() => {})
    throw error
  }
  await handle.close()
  return true
}

async function initVaultGit(vaultRoot) {
  try {
    await runGit(vaultRoot, ['init', '-q'])
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export { findGitRoot, scanSiblingPointers } from './git.js'
export { MAX_BASENAME_BYTES, safeBasename } from './naming.js'
export {
  assertOwnedFrontmatter,
  FRONTMATTER_SCAN_LIMIT,
  FrontmatterError,
  OWNED_FIELDS,
  OWNED_FIELD_TYPES,
  parseNote,
  patchOwnedFields,
  PROPERTY_PREFLIGHT_MAX_FILES,
  serializeOwnedValue,
  validateKnownPropertyTypes,
} from './frontmatter.js'
export {
  isCloudManagedVaultRoot,
  resolveVaultFile,
  resolveVaultRoot,
  splitRelativeVaultPath,
} from './paths.js'
export {
  createPointerExclusive,
  isUuidV4,
  isValidSlug,
  MAX_POINTER_BYTES,
  newPointer,
  parsePointerBytes,
  POINTER_FILENAME,
  POINTER_SCHEMA,
  PointerError,
  readPointer,
  samePointer,
  slugify,
} from './pointer.js'
export {
  escapeRegistryCell,
  inspectRegistryRegion,
  parseProjectRelativeDir,
  parseRegistryMarkdown,
  PROJECT_DIR_SEPARATOR,
  PROJECTS_DIR,
  projectRelativeDir,
  readRegistry,
  REGISTRY_COLUMNS,
  REGISTRY_RELATIVE_PATH,
  RegistryError,
  renderRegistryDocument,
  renderRegistryRegion,
} from './registry.js'
export {
  DEFAULT_LOCK_POLL_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  listPendingIndexNotifications,
  markIndexNotified,
  newTransactionId,
  recoverTransactions,
  runTransaction,
  TRANSACTION_SCHEMA,
  TransactionError,
  withVaultLock,
} from './transaction.js'
export {
  appendLogEntry,
  findReceipt,
  LOG_RELATIVE_PATH,
  makeReceipt,
  RECEIPT_SCHEMA,
  ReceiptError,
  receiptKeyHash,
  renderLogEntry,
  vaultIdentity,
} from './receipts.js'
