import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import { assertContextOwner, contextFields } from './context-write.js'
import {
  assertPluginOwnedContainer,
  assertPluginOwnedNote,
  findNoteById,
  localDate,
  MemoryError,
  normalizeDeps,
  renderNote,
  spliceBody,
} from './memory.js'
import { isValidNoteId, noteIdFor, projectDirectory, requireText } from './routing.js'
import {
  findReceipt,
  hotTemplate,
  newTransactionId,
  parseNote,
  resolveVaultFile,
  runTransaction,
  assertOwnedFrontmatter,
} from './vault.js'

import {
  ARCHIVE_FILENAME,
  ARCHIVE_SECTION,
  ARCHIVED_PREFIX,
  ARCHIVE_TITLE,
  COMPACT_SECTIONS,
  HOT_ARCHIVE_RATIO,
  HOT_CAPACITY_CHARS,
  HOT_ENTRY_PATTERN,
  HOT_SECTIONS,
  archiveEntryIds,
  charCount,
  entryIdOf,
  entryPayload,
  isPointerLine,
  locateSection,
} from './hot-text.js'
import {
  describeZones,
  foldPointers,
  planArchive,
  totalEligibility,
  zoneStats,
} from './hot-archive.js'

export {
  ARCHIVE_FILENAME,
  ARCHIVE_SECTION,
  ARCHIVED_PREFIX,
  ARCHIVE_TITLE,
  COMPACT_SECTIONS,
  HOT_ARCHIVE_RATIO,
  HOT_CAPACITY_CHARS,
  HOT_ENTRY_PATTERN,
  HOT_SECTIONS,
  MemoryError,
  charCount,
  isPointerLine,
  locateSection,
}

const EMPTY_COMPACT_OUTCOME = Object.freeze({
  usedBefore: null,
  used: null,
  reclaimed: 0,
  moved: 0,
  folded: 0,
})

const fail = (code, message) => {
  throw new MemoryError(code, message)
}

const areaHot = (binding) => binding.areaId && !binding.atRoot
const areaDirectory = (binding) => `${projectDirectory(binding)}/_meta/areas/${binding.areaId}`

export const hotPathFor = (binding) =>
  areaHot(binding)
    ? `${areaDirectory(binding)}/hot.md`
    : `${projectDirectory(binding)}/_meta/hot.md`

export const archivePathFor = (binding) =>
  `${areaHot(binding) ? areaDirectory(binding) : projectDirectory(binding) + '/Docs'}/${ARCHIVE_FILENAME}.md`

export async function updateHot(binding, request, deps = {}) {
  const options = normalizeDeps(deps)
  const today = localDate(options.now)
  const capacity = numberOption(deps, 'capacityChars', HOT_CAPACITY_CHARS)
  if (!Number.isSafeInteger(capacity) || capacity < 64) {
    throw new RangeError('deps.capacityChars must be an integer of at least 64')
  }
  const ratio = numberOption(deps, 'archiveRatio', HOT_ARCHIVE_RATIO)
  if (!(ratio > 0 && ratio < 1)) throw new RangeError('deps.archiveRatio must be between 0 and 1')
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new RangeError('an updateHot request object is required')
  }
  const section = requireText(request.section, 'section')
  if (!HOT_SECTIONS.includes(section)) {
    throw new RangeError(`section must be one of ${HOT_SECTIONS.join(', ')}`)
  }
  const entryText = singleLine(requireText(request.text, 'text'))
  const idempotencyKey = request.idempotencyKey ?? null
  if (idempotencyKey !== null) {
    if (typeof idempotencyKey !== 'string' || !idempotencyKey) {
      throw new RangeError('idempotencyKey must be a non-blank string when present')
    }
    const stored = await findReceipt(binding, idempotencyKey, options)
    if (stored !== null) return stored
  }
  const hotPath = hotPathFor(binding)
  const archivePath = archivePathFor(binding)
  const entryId = `hot-${randomUUID()}`
  const source = await sourceLabel(binding, request.sourceId, options)
  const entryLine = `- [${entryId}] ${entryText}${source === null ? '' : ` — ${source}`}`
  const stash = { lines: [] }
  return runHotTransaction(binding, options, {
    hotPath,
    archivePath,
    stash,
    today,
    idempotencyKey,
    action: 'hot',
    sessionId: request.session ?? null,
    plan: (current) =>
      planHotWrite({
        current,
        hotPath,
        section,
        entryLine,
        entryId,
        today,
        archivePath,
        stash,
        capacity,
        trigger: capacity * ratio,
      }),
  })
}

export async function compactHot(binding, deps = {}) {
  const options = normalizeDeps(deps)
  const today = localDate(options.now)
  const trigger =
    numberOption(deps, 'capacityChars', HOT_CAPACITY_CHARS) *
    numberOption(deps, 'archiveRatio', HOT_ARCHIVE_RATIO)
  const hotPath = hotPathFor(binding)
  const archivePath = archivePathFor(binding)
  const stash = { lines: [] }
  const receipt = await runHotTransaction(binding, options, {
    hotPath,
    archivePath,
    stash,
    today,
    action: 'hot-compact',
    sessionId: deps.session ?? null,
    plan: (current) => planCompact({ current, hotPath, archivePath, stash, trigger, today }),
  })
  return { receipt, outcome: stash.outcome ?? EMPTY_COMPACT_OUTCOME }
}

export async function hotStatus(binding, deps = {}) {
  const capacity = numberOption(deps, 'capacityChars', HOT_CAPACITY_CHARS)
  const ratio = numberOption(deps, 'archiveRatio', HOT_ARCHIVE_RATIO)
  const trigger = capacity * ratio
  const text = await readHotText(binding, hotPathFor(binding))
  if (text === null) {
    return {
      missing: true,
      used: 0,
      capacity,
      trigger,
      ratio,
      sections: [],
      archivable: 0,
      compactable: 0,
    }
  }
  const sections = zoneStats(text, { archivePath: archivePathFor(binding) })
  return {
    missing: false,
    used: charCount(text),
    capacity,
    trigger,
    ratio,
    sections,
    ...totalEligibility(sections),
  }
}

function runHotTransaction(
  binding,
  { dataRoot, home },
  { hotPath, archivePath, stash, today, action, sessionId, idempotencyKey = null, plan },
) {
  return runTransaction(
    binding,
    {
      txId: newTransactionId(),
      idempotencyKey,
      updates: [
        {
          path: hotPath,
          transform: (current) => {
            if (current === null && action === 'hot' && areaHot(binding)) {
              const template = hotTemplate({ ...binding, today })
              assertOwnedFrontmatter(template, { path: hotPath })
              return plan(Buffer.from(template))
            }
            if (current && binding.areaId)
              assertContextOwner(binding, parseNote(current).data, hotPath)
            return plan(current)
          },
        },
        {
          path: archivePath,
          hash: '*',
          transform: (current) =>
            stash.lines.length === 0
              ? null
              : archiveUpdate(current, { binding, archivePath, today, lines: stash.lines }),
        },
      ],
      receipt: { action, sessionId },
    },
    { dataRoot, home },
  )
}

async function readHotText(binding, relativePath) {
  try {
    const bytes = await readFile(await resolveVaultFile(binding.vaultRoot, relativePath))
    if (binding.areaId) assertContextOwner(binding, parseNote(bytes).data, relativePath)
    return bytes.toString('utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function assertHotContainer(current, hotPath, verb) {
  if (current === null) {
    fail('hot-missing', `${hotPath} is missing; bootstrap the project before ${verb} hot memory`)
  }
  const text = current.toString('utf8')
  assertPluginOwnedContainer(parseNote(current), hotPath, 'hot')
  return text
}

function planHotWrite({
  current,
  hotPath,
  section,
  entryLine,
  entryId,
  today,
  archivePath,
  stash,
  capacity,
  trigger,
}) {
  const text = assertHotContainer(current, hotPath, 'writing')
  const appended = appendEntry(text, section, entryLine)
  if (appended === null) return null
  let next = appended
  if (charCount(next) > trigger) {
    const move = planArchive(next, { archivePath, excludeId: entryId, trigger })
    if (move.archived.length > 0) {
      stash.lines = move.archived
      next = move.text
    }
  }
  const used = charCount(next)
  if (used > capacity) {
    const sections = zoneStats(next, { archivePath, excludeId: entryId })
    const { compactable } = totalEligibility(sections)
    fail(
      'hot-over-capacity',
      `${hotPath} would hold ${used} characters, above the ${capacity} character cap. ${describeZones(sections)}. Automatic archival moves only complete ${ARCHIVE_SECTION} entries, so it cannot free the ${used - capacity} characters this write needs; ${compactable} more entry(ies) can be moved by mem_admin(action="hot", operation="compact"), which also folds pointer lines and may drain 进行中. Refusing to exceed the cap or truncate an entry`,
    )
  }
  const out = spliceBody(current, next, { today })
  return out.equals(current) ? null : out
}

function appendEntry(text, section, line) {
  const zone = locateSection(text, section)
  if (!zone) fail('hot-section-missing', `the hot file has no \`## ${section}\` zone to write into`)
  const payload = entryPayload(line)
  for (const existing of zone.body.split('\n')) {
    if (
      existing === line ||
      (HOT_ENTRY_PATTERN.test(existing) && entryPayload(existing) === payload)
    ) {
      return null
    }
  }
  return `${text.slice(0, zone.bodyEnd)}${line}\n${zone.bodyEnd < text.length ? '\n' : ''}${text.slice(zone.bodyEnd)}`
}

function planCompact({ current, hotPath, archivePath, stash, trigger, today }) {
  const text = assertHotContainer(current, hotPath, 'compacting')
  const before = charCount(text)
  const first = foldPointers(text, archivePath)
  const move = planArchive(first.text, {
    archivePath,
    trigger,
    sections: COMPACT_SECTIONS,
    mustHelp: true,
  })
  if (move.archived.length > 0) stash.lines = move.archived
  const second = foldPointers(move.text, archivePath)
  const next = second.text
  const used = charCount(next)
  stash.outcome = {
    usedBefore: before,
    used,
    reclaimed: before - used,
    moved: move.archived.length,
    folded: first.removed + second.removed,
  }
  return next === text ? null : spliceBody(current, next, { today })
}

function archiveUpdate(current, { binding, archivePath, today, lines }) {
  const seen = new Set(current === null ? [] : archiveEntryIds(current.toString('utf8')))
  const fresh = []
  for (const line of lines) {
    if (isPointerLine(line, archivePath)) continue
    const id = entryIdOf(line)
    if (id !== null) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    fresh.push(line)
  }
  if (fresh.length === 0) return null
  return renderArchiveNext(current, { binding, archivePath, today, lines: fresh })
}

function renderArchiveNext(current, { binding, archivePath, today, lines }) {
  if (current === null) {
    const text = renderNote(
      {
        id: noteIdFor('doc'),
        type: 'doc',
        title: ARCHIVE_TITLE,
        status: 'active',
        created: today,
        updated: today,
        tags:
          binding.projectId === null ? ['dsh-mem/doc'] : ['dsh-mem/doc', `project/${binding.slug}`],
        project: binding.projectId,
        ...contextFields(binding),
        source: 'agent',
        session: null,
        harness: 'dsh',
        trust: 'agent',
        superseded_by: null,
      },
      `# ${ARCHIVE_TITLE}\n\n## ${today} 归档\n\n${lines.join('\n')}\n`,
    )
    assertOwnedFrontmatter(text, { path: archivePath })
    return Buffer.from(text, 'utf8')
  }
  const note = parseNote(current)
  assertPluginOwnedNote(note, archivePath)
  assertContextOwner(binding, note.data, archivePath)
  if (!isValidNoteId(note.data?.id)) {
    fail(
      'ownership-unproven',
      `${archivePath} carries no plugin id, so the archive is never appended to`,
    )
  }
  const text = current.toString('utf8')
  const heading = `## ${today} 归档`
  const base = text.endsWith('\n') ? text : `${text}\n`
  const hasHeading = text.includes(`\n${heading}\n`) || text.startsWith(`${heading}\n`)
  const nextText = `${base}\n${hasHeading ? '' : `${heading}\n\n`}${lines.join('\n')}\n`
  const out = spliceBody(current, nextText, { today })
  return out.equals(current) ? null : out
}

async function sourceLabel(binding, sourceId, options) {
  if (sourceId == null) return null
  if (typeof sourceId !== 'string' || !sourceId.trim()) {
    throw new RangeError('sourceId must be a non-blank id')
  }
  const found = await findNoteById(binding, sourceId, options)
  if (!found) {
    fail(
      'note-not-found',
      `sourceId ${JSON.stringify(sourceId)} does not exist in this project, so the hot entry cannot link its source`,
    )
  }
  return `[[${found.path.replace(/\.md$/, '')}|${String(found.note.data?.title ?? sourceId)}]]`
}

function singleLine(text) {
  const collapsed = String(text).replace(/\s+/gu, ' ').trim()
  if (!collapsed) throw new RangeError('text must carry at least one visible character')
  return collapsed
}

function numberOption(deps, key, fallback) {
  const raw = deps?.[key] ?? fallback
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new RangeError(`deps.${key} must be a finite number`)
  }
  return raw
}
