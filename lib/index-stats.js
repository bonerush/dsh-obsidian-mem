import { localDate } from './note-health.js'

const MIN_ACTIVITY_DAYS = 7
export const MAX_ACTIVITY_DAYS = 371
export const MAX_TAG_FREQUENCIES = 50
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function shiftDay(day, offset) {
  const match = DAY_PATTERN.exec(String(day))
  if (match === null) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  if (Number.isNaN(date.getTime())) return null
  date.setDate(date.getDate() + offset)
  return localDate(date)
}

function localDayOfMicros(micros) {
  const date = new Date(Math.round(Number(micros) / 1000))
  return Number.isNaN(date.getTime()) ? null : localDate(date)
}

function normalizeDay(value) {
  if (typeof value !== 'string') return null
  const day = value.trim().slice(0, 10)
  return DAY_PATTERN.test(day) ? day : null
}

/** @param {number} days @returns {{from: string, to: string, days: string[]}} */
export function activityWindow(days) {
  const to = localDate()
  const list = []
  for (let offset = days - 1; offset >= 0; offset -= 1) list.push(shiftDay(to, -offset))
  return { from: list[0], to, days: list }
}

export function activityRequest(options) {
  const days = options.days === undefined ? MAX_ACTIVITY_DAYS : options.days
  if (!Number.isInteger(days) || days < MIN_ACTIVITY_DAYS || days > MAX_ACTIVITY_DAYS)
    throw new RangeError(
      `activity days must be an integer between ${MIN_ACTIVITY_DAYS} and ${MAX_ACTIVITY_DAYS}`,
    )
  return days
}

function bucketOneDay(row, index, created, updated) {
  const creationDay = row.created ?? row.mtimeDay
  const creationAt = creationDay === null ? undefined : index.get(creationDay)
  if (creationAt !== undefined) created[creationAt] += 1
  const updatedAt = row.updated === null ? undefined : index.get(row.updated)
  if (updatedAt !== undefined && row.updated !== creationDay) updated[updatedAt] += 1
}

/**
 * @param {{from: string, to: string, days: string[]}} window
 * @param {Array<{created: string|null, updated: string|null, mtimeDay: string|null}>} rows
 * @returns {{from: string, to: string, days: string[], created: number[], updated: number[]}}
 */
export function bucketActivity(window, rows) {
  const index = new Map(window.days.map((day, position) => [day, position]))
  const created = new Array(window.days.length).fill(0)
  const updated = new Array(window.days.length).fill(0)
  for (const row of rows) bucketOneDay(row, index, created, updated)
  return { ...window, created, updated }
}

/**
 * @param {{created?: unknown, updated?: unknown, mtime: unknown}} row
 * @returns {{created: string|null, updated: string|null, mtimeDay: string|null}}
 */
export function normalizeActivityRow(row) {
  return {
    created: normalizeDay(row.created),
    updated: normalizeDay(row.updated),
    mtimeDay: localDayOfMicros(row.mtime),
  }
}

/** @param {object} row @param {{projectId: string, projectId8: string}} pair @returns {boolean} */
export function eligibleForProject(row, pair) {
  if (row.project === pair.projectId) return true
  return (
    (row.project === null || row.project === undefined) && row.projectDirId8 === pair.projectId8
  )
}

/**
 * @param {Map<string, number>} counts
 * @param {number} limit
 * @returns {{items: Array<{tag: string, n: number}>, total: number, distinct: number}}
 */
export function rankTags(counts, limit) {
  const total = [...counts.values()].reduce((sum, n) => sum + n, 0)
  const items = [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([tag, n]) => ({ tag, n }))
  return { items, total, distinct: counts.size }
}
