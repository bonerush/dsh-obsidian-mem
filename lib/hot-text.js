/** Plugin-managed zones of `_meta/hot.md`. */
export const HOT_SECTIONS = Object.freeze(['强约束', '进行中', '已完成'])
/** Zone eligible for automatic archival. */
export const ARCHIVE_SECTION = '已完成'
/** Drain order for explicit `compact`. */
export const COMPACT_SECTIONS = Object.freeze([ARCHIVE_SECTION, '进行中'])
/** Prefix marking an archived-entry pointer payload. */
export const ARCHIVED_PREFIX = '已归档'
/** Default hard code-point cap for `_meta/hot.md`. */
export const HOT_CAPACITY_CHARS = 9000
/** Default trigger fraction of the hot-file cap. */
export const HOT_ARCHIVE_RATIO = 0.67
/** Title of the per-project hot-memory archive note. */
export const ARCHIVE_TITLE = '热记忆归档'
/** Fixed ASCII basename (without `.md`) of the hot-memory archive note. */
export const ARCHIVE_FILENAME = 'hot-archive'
/** Pattern matching a plugin-authored hot-layer entry line. */
export const HOT_ENTRY_PATTERN =
  /^- \[(hot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\] (.+)$/

/** Unicode code-point count. */
export const charCount = (text) => [...String(text)].length

/** Locate a `## <name>` zone of a Markdown document, or return `null`. */
export function locateSection(text, name) {
  let offset = 0
  let found = null
  for (const line of String(text).split('\n')) {
    const start = offset
    offset += line.length + 1
    if (!found) {
      if (line.startsWith('## ') && line.slice(3).trimEnd() === name) {
        found = { headingStart: start, bodyStart: Math.min(start + line.length + 1, text.length) }
      }
    } else if (line.startsWith('## ')) {
      found.bodyEnd = start
      break
    }
  }
  if (!found) return null
  const bodyEnd = found.bodyEnd ?? text.length
  return { ...found, bodyEnd, body: text.slice(found.bodyStart, bodyEnd) }
}

/** Return the entry payload text after `] `. */
export function entryPayload(line) {
  const s = String(line)
  const marker = s.indexOf('] ')
  return marker === -1 ? s : s.slice(marker + 2)
}

/** Whether a zone line is newline-terminated in `text`. */
export const isTerminated = (index, lines, zone, text) =>
  index < lines.length - 1 || (zone.bodyEnd === text.length && text.endsWith('\n'))

/** Wikilink prefix (without closing brackets) for `archivePath`. */
export const archiveLink = (archivePath) => `[[${archivePath.replace(/\.md$/, '')}`

/** Whether `line` is an archive pointer rather than a live hot entry. */
export function isPointerLine(line, archivePath) {
  const payload = entryPayload(line)
  return payload.startsWith(ARCHIVED_PREFIX) || payload.includes(archiveLink(archivePath))
}

/** Extract the `hot-...` id prefix from an entry/pointer line, or `null`. */
export const entryIdOf = (line) => /^- \[(hot-[^\]]+)\] /.exec(String(line))?.[1] ?? null

/** Extract every entry id present in `text` in file order. */
export const archiveEntryIds = (text) => String(text).split('\n').map(entryIdOf).filter(Boolean)
