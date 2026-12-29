// @ts-check
/** Keep only handbook prose shared by both brief modes. */
export function stripFenceAndComments(text) {
  const out = []
  let fenced = false
  for (const raw of String(text).split('\n')) {
    if (/^\s*(?:```|~~~)/u.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const line = raw.replace(/<!--[\s\S]*?-->/gu, '').trim()
    if (line !== '') out.push(line)
  }
  return out
}

/** Collect headings and complete navigation targets from the project hub. */
export function outlineUnits(body) {
  const units = []
  const dirLabels = []
  const flushDirs = () => {
    if (dirLabels.length === 0) return
    if (units.at(-1) === '- 目录') units.pop()
    units.push(`- 目录：${dirLabels.join(' · ')}`)
    dirLabels.length = 0
  }
  for (const line of stripFenceAndComments(body)) {
    const h = /^(#{1,6})\s+(.*?)\s*$/u.exec(line)
    if (h !== null) {
      flushDirs()
      if (h[1].length >= 2) units.push(`${'  '.repeat(h[1].length - 2)}- ${h[2]}`)
      continue
    }
    if (line.includes('[[') && hasBalancedLinks(line)) {
      const cleaned = line.replace(/^\s*[-*+]\s+/u, '').trim()
      const dirMatch = /^\[\[[^\]|]+\/index\|([^\]]+)\]\]$/u.exec(cleaned)
      if (dirMatch !== null) dirLabels.push(dirMatch[1].trim())
      else {
        flushDirs()
        units.push(`- ${cleaned}`)
      }
    }
  }
  flushDirs()
  if (units.at(-1) === '- 条目') units.pop()
  return units
}

/** Preserve preference groups with at least one visible item. */
export function preferenceUnits(body) {
  const units = []
  let heading = null,
    group = []
  const flush = () => {
    if (group.length === 0) return
    if (heading !== null) units.push(heading)
    units.push(...group)
    group = []
  }
  for (const line of stripFenceAndComments(body)) {
    const title = /^(#{2,6})\s+(.*?)\s*$/u.exec(line)
    if (title !== null) {
      flush()
      heading = `${'  '.repeat(title[1].length - 2)}- ${title[2]}`
      continue
    }
    const text = /^\s*[-*+]\s+(.*)$/u.exec(line)?.[1].trim() ?? ''
    if (text !== '' && (!text.includes('[[') || hasBalancedLinks(text))) group.push(`- ${text}`)
  }
  flush()
  return units
}

/** Ignore incomplete links in user-authored lists. */
export const hasBalancedLinks = (t) => t.split('[[').length === t.split(']]').length
