export const HOT_SECTIONS = Object.freeze(['强约束', '进行中', '已完成'])

export const ARCHIVE_SECTION = '已完成'

export const COMPACT_SECTIONS = Object.freeze([ARCHIVE_SECTION, '进行中'])

export const ARCHIVED_PREFIX = '已归档'

export const HOT_CAPACITY_CHARS = 9000

export const HOT_ARCHIVE_RATIO = 0.67

export const ARCHIVE_TITLE = '热记忆归档'

export const ARCHIVE_FILENAME = 'hot-archive'

export const HOT_ENTRY_PATTERN =
  /^- \[(hot-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\] (.+)$/

export const charCount = (text) => [...String(text)].length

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

export function entryPayload(line) {
  const s = String(line)
  const marker = s.indexOf('] ')
  return marker === -1 ? s : s.slice(marker + 2)
}

export const isTerminated = (index, lines, zone, text) =>
  index < lines.length - 1 || (zone.bodyEnd === text.length && text.endsWith('\n'))

export const archiveLink = (archivePath) => `[[${archivePath.replace(/\.md$/, '')}`

export function isPointerLine(line, archivePath) {
  const payload = entryPayload(line)
  return payload.startsWith(ARCHIVED_PREFIX) || payload.includes(archiveLink(archivePath))
}

export const entryIdOf = (line) => /^- \[(hot-[^\]]+)\] /.exec(String(line))?.[1] ?? null

export const archiveEntryIds = (text) => String(text).split('\n').map(entryIdOf).filter(Boolean)
