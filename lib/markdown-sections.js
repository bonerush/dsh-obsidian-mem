// @ts-check
import { createHash } from 'node:crypto'

export const EMBEDDING_TEXT_CHARS = 1200
export const SECTION_WINDOW_CHARS = 960
export const SECTION_WINDOW_OVERLAP = 120
export const MAX_NOTE_CHUNKS = 16
const BOILERPLATE_TAG = /^(?:dsh-mem|project)\//u
const HEADING = /^(#{1,6})\s+(.*?)\s*$/u
const FENCE = /^ {0,3}(`{3,}|~{3,})/u
const sliceCp = (text, start, end) => [...String(text ?? '')].slice(start, end).join('')

function visibleHeadingLine(line, state) {
  let s = line
  for (const [k, close] of [
    ['html', '-->'],
    ['obsidian', '%%'],
  ]) {
    if (!state[k]) continue
    const end = s.indexOf(close)
    if (end < 0) return ''
    state[k] = false
    s = s.slice(end + close.length)
  }
  s = s.replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/gu, '')
  const [hAt, oAt] = [s.indexOf('<!--'), s.indexOf('%%')]
  if (hAt >= 0 && (oAt < 0 || hAt <= oAt)) {
    state.html = true
    return s.slice(0, hAt)
  }
  if (oAt >= 0) {
    state.obsidian = true
    return s.slice(0, oAt)
  }
  return s
}

/** @param {string} body */
export function extractMarkdownSections(body) {
  const source = typeof body === 'string' ? body : ''
  if (source === '') return []
  const lines = source.split(/\r?\n/u)
  const [sections, stack, seen] = [[], [], new Map()]
  const comments = { html: false, obsidian: false }
  let fence = null
  let cur = { heading: null, level: 0, headingPath: [], occurrence: 1, startIdx: 0 }
  const flush = (endIdx) => {
    if (endIdx < cur.startIdx) return
    const text = lines.slice(cur.startIdx, endIdx + 1).join('\n')
    if (cur.heading === null && sections.length === 0 && text.trim() === '') return
    const { startIdx, ...meta } = cur
    sections.push({ ...meta, fromLine: startIdx + 1, toLine: endIdx + 1, text })
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!comments.html && !comments.obsidian) {
      const open = FENCE.exec(line)
      if (fence !== null) {
        const rest = open ? line.slice(open[0].length).trim() : 'x'
        if (open?.[1][0] === fence[0] && open[1].length >= fence.length && !rest) fence = null
        continue
      }
      if (open) {
        fence = open[1]
        continue
      }
    }
    const m = HEADING.exec(visibleHeadingLine(line, comments))
    if (!m || !m[2].trim()) continue
    const [level, heading] = [m[1].length, m[2].trim()]
    flush(i - 1)
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop()
    stack.push({ level, heading })
    const occurrence = (seen.get(heading) ?? 0) + 1
    seen.set(heading, occurrence)
    cur = { heading, level, headingPath: stack.map((e) => e.heading), occurrence, startIdx: i }
  }
  flush(lines.length - 1)
  return sections
}

/** @param {{ title?: string|null, body?: string|null, retrieval?: string|null, tags?: string[]|null }} note */
export function chunkNoteSections(note) {
  const title = typeof note?.title === 'string' ? note.title : ''
  const body = typeof note?.body === 'string' ? note.body : ''
  const ret =
    typeof note?.retrieval === 'string' && note.retrieval !== '' ? `${note.retrieval}\n` : ''
  const sections = extractMarkdownSections(body)
  const lead = sliceCp(`${title}\n${ret}${body}`, 0, EMBEDDING_TEXT_CHARS)
  const chunks = [
    {
      text: lead,
      sectionId: null,
      heading: null,
      fromLine: 1,
      toLine: sections.at(-1)?.toLine ?? 1,
    },
  ]
  if (sections.length === 0) return chunks
  const rawTags = Array.isArray(note?.tags) ? note.tags : []
  const okTag = (t) => typeof t === 'string' && t.trim() !== '' && !BOILERPLATE_TAG.test(t)
  const tags = [...new Set(rawTags.filter(okTag))].slice(0, 6)
  const tagSuffix = tags.length > 0 ? ` | ${tags.join(', ')}` : ''
  const step = SECTION_WINDOW_CHARS - SECTION_WINDOW_OVERLAP
  const [primary, secondary] = [[], []]
  for (let sIdx = 0; sIdx < sections.length; sIdx += 1) {
    const sec = sections[sIdx]
    const trimmed = sec.text.trim()
    if (trimmed === '') continue
    const label = [title.trim(), sec.headingPath.join(' > ')].filter(Boolean).join(' > ')
    const headBase = sliceCp(label, 0, 240)
    const header = headBase === '' && tagSuffix === '' ? '' : `[${headBase}${tagSuffix}]`
    const leadPrefix = sec.text.slice(0, sec.text.length - sec.text.trimStart().length)
    let [lineAtPos, scan] = [sec.fromLine + (leadPrefix.match(/\n/gu)?.length ?? 0), 0]
    const pts = [...trimmed]
    let winIdx = 0
    for (let pos = 0; pos < pts.length; pos += step) {
      while (scan < pos) if (pts[scan++] === '\n') lineAtPos += 1
      const endPos = Math.min(pts.length, pos + SECTION_WINDOW_CHARS)
      if (sIdx === 0 && winIdx === 0) {
        if (endPos >= pts.length) break
        winIdx += 1
        continue
      }
      const slice = pts.slice(pos, endPos).join('')
      const idSeed = `${sec.headingPath.join('\0')}\0${sec.occurrence}\0${winIdx}`
      const sectionId = createHash('sha256').update(idSeed).digest('hex').slice(0, 16)
      const text = sliceCp(header === '' ? slice : `${header}\n${slice}`, 0, EMBEDDING_TEXT_CHARS)
      const nlInside = (slice.replace(/\n$/u, '').match(/\n/gu) ?? []).length
      const fromLine = pos === 0 ? sec.fromLine : lineAtPos
      const toLine = endPos >= pts.length ? sec.toLine : Math.min(sec.toLine, lineAtPos + nlInside)
      const entry = {
        text,
        sectionId,
        heading: sec.heading,
        fromLine,
        toLine,
      }
      if (winIdx === 0 || (sIdx === 0 && winIdx === 1)) primary.push(entry)
      else secondary.push(entry)
      winIdx += 1
      if (endPos >= pts.length) break
    }
  }
  return chunks.concat(primary, secondary).slice(0, MAX_NOTE_CHUNKS)
}
