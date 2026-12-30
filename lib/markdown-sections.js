// @ts-check
import { createHash } from 'node:crypto'
import { blood } from './blood.js'

export const EMBEDDING_TEXT_CHARS = 1200
export const SECTION_WINDOW_CHARS = 960
export const SECTION_WINDOW_OVERLAP = 120
export const MAX_NOTE_CHUNKS = 16
const BOILERPLATE_TAG = /^(?:dsh-mem|project)\//u

/** @param {string} body */
export function extractMarkdownSections(body) {
  if (typeof body !== 'string' || !body) return []
  return blood('sections', body).map(({ heading, level, path, occurrence, start, end, text }) => ({
    heading,
    level,
    headingPath: path,
    occurrence,
    fromLine: start,
    toLine: end,
    text,
  }))
}

/** @param {{ title?: string|null, body?: string|null, retrieval?: string|null, tags?: string[]|null }} note */
export function chunkNoteSections(note) {
  const raw = Array.isArray(note?.tags) ? note.tags : []
  const keep = (t) => typeof t === 'string' && t.trim() !== '' && !BOILERPLATE_TAG.test(t)
  const chunks = blood('chunks', {
    title: typeof note?.title === 'string' ? note.title : '',
    body: typeof note?.body === 'string' ? note.body : '',
    retrieval: typeof note?.retrieval === 'string' ? note.retrieval : '',
    tags: [...new Set(raw.filter(keep))].slice(0, 6),
  })
  // Use the host's established digest implementation so section identities
  // stay compatible with existing embedding stores.
  return chunks.map(({ text, seed, heading, start, end }) => ({
    text,
    sectionId: seed === null ? null : createHash('sha256').update(seed).digest('hex').slice(0, 16),
    heading,
    fromLine: start,
    toLine: end,
  }))
}
