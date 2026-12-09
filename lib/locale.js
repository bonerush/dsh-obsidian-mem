// @ts-check

export const SUPPORTED_LOCALES = Object.freeze(['zh', 'en'])
export const DEFAULT_LOCALE = 'zh'

export function normalizeLocale(value) {
  if (typeof value !== 'string') return null
  const tag = value.trim().toLowerCase()
  if (tag === '') return null
  const base = tag.split(/[-_]/u)[0]
  return SUPPORTED_LOCALES.includes(base) ? base : null
}

/** @param {string} header @returns {Array<{tag: string, quality: number}>} */
function acceptLanguageEntries(header) {
  if (typeof header !== 'string' || header.trim() === '') return []
  const entries = []
  for (const part of header.split(',')) {
    const [tagPart, ...params] = part.split(';')
    let quality = 1
    for (const param of params) {
      const [name, raw] = param.split('=')
      if (name.trim().toLowerCase() !== 'q') continue
      const parsed = Number.parseFloat(raw)
      quality = Number.isFinite(parsed) ? parsed : 0
    }
    entries.push({ tag: tagPart.trim().toLowerCase(), quality })
  }
  return entries
}

/** @param {string} header @returns {string|null} */
export function localeFromAcceptLanguage(header) {
  let best = null
  let bestQuality = 0
  for (const { tag, quality } of acceptLanguageEntries(header)) {
    const locale = normalizeLocale(tag)
    if (locale === null) continue
    if (quality <= 0 || quality <= bestQuality) continue
    best = locale
    bestQuality = quality
  }
  return best
}

/** @param {string} header @returns {boolean} */
function namesAcceptedLanguage(header) {
  return acceptLanguageEntries(header).some(
    (entry) => entry.tag !== '' && entry.tag !== '*' && entry.quality > 0,
  )
}

/** @param {object} [input] @returns {string} */
export function resolveLocale({ value, acceptLanguage } = {}) {
  const explicit = normalizeLocale(value)
  if (explicit !== null) return explicit
  const preferred = localeFromAcceptLanguage(acceptLanguage)
  if (preferred !== null) return preferred
  if (namesAcceptedLanguage(acceptLanguage)) return 'en'
  return DEFAULT_LOCALE
}
