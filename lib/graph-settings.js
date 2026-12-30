// @ts-check

export const GRAPH_SETTINGS_KEY = 'dsh-obsidian-mem:graph-settings'
export const GRAPH_SETTINGS_VERSION = 3
const MAX_QUERY = 200
const MAX_GROUPS = 32
const COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu
const record = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
const section = (value, name) => record(record(value)[name])
const flag = (value, fallback) => (typeof value === 'boolean' ? value : fallback)
const text = (value, fallback) => (typeof value === 'string' ? value.slice(0, MAX_QUERY) : fallback)
const number = (value, fallback, min, max) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback

function groups(value, fallback) {
  if (!Array.isArray(value)) return fallback
  return value.slice(0, MAX_GROUPS).flatMap((group) => {
    const entry = record(group)
    if (typeof entry.query !== 'string' || !COLOR.test(String(entry.color))) return []
    return [{ query: entry.query.slice(0, MAX_QUERY), color: entry.color }]
  })
}

function sanitize(value, defaults) {
  const source = record(value)
  const filter = section(source, 'filter')
  const display = section(source, 'display')
  const forces = section(source, 'forces')
  const builtin = {
    filter: section(defaults, 'filter'),
    display: section(defaults, 'display'),
    forces: section(defaults, 'forces'),
  }
  return {
    scope: source.scope === 'project' || source.scope === 'all' ? source.scope : defaults.scope,
    filter: {
      search: text(filter.search, builtin.filter.search),
      tags: flag(filter.tags, builtin.filter.tags),
      attachments: flag(filter.attachments, builtin.filter.attachments),
      existing: flag(filter.existing, builtin.filter.existing),
      orphans: flag(filter.orphans, builtin.filter.orphans),
    },
    groups: groups(source.groups, defaults.groups),
    display: {
      arrows: flag(display.arrows, builtin.display.arrows),
      text: number(display.text, builtin.display.text, -3, 3),
      size: number(display.size, builtin.display.size, 0.1, 5),
      width: number(display.width, builtin.display.width, 0.1, 5),
      label: number(display.label, builtin.display.label, 0.4, 1.6),
    },
    forces: {
      center: number(forces.center, builtin.forces.center, 0, 1),
      repel: number(forces.repel, builtin.forces.repel, 0, 20),
      link: number(forces.link, builtin.forces.link, 0, 1),
      distance: number(forces.distance, builtin.forces.distance, 30, 500),
    },
  }
}

/** @param {object} defaults @param {object} [storage] @returns {object} */
export function readGraphSettings(defaults, storage = globalThis.localStorage) {
  let saved = null
  try {
    saved = JSON.parse(storage?.getItem(GRAPH_SETTINGS_KEY) ?? 'null')
  } catch {
    /* A disabled storage, or a record someone edited into invalid JSON: no record. */
  }
  // V2 wrote the five default groups even when the panel was never edited.
  // Keep explicit colors, filters, forces and narrower project scopes intact.
  if (record(saved).version === 2) {
    const next = sanitize(saved, defaults)
    const previous = defaults.legacyGroups
    if (
      previous?.length &&
      previous.length === next.groups.length &&
      previous.every((g, i) => g.query === next.groups[i].query && g.color === next.groups[i].color)
    ) {
      next.groups = []
      if (next.display.label === 0.85) next.display.label = defaults.display.label
    }
    return next
  }
  if (record(saved).version !== GRAPH_SETTINGS_VERSION) return sanitize(null, defaults)
  return sanitize(saved, defaults)
}

/** @param {object} settings @param {object} defaults @param {object} [storage] */
export function writeGraphSettings(settings, defaults, storage = globalThis.localStorage) {
  const value = { version: GRAPH_SETTINGS_VERSION, ...sanitize(settings, defaults) }
  try {
    storage?.setItem(GRAPH_SETTINGS_KEY, JSON.stringify(value))
  } catch {
    /* A full or disabled storage must not break the view it is remembering. */
  }
}

/** @param {object} defaults @param {object} [storage] @returns {{read: Function, write: Function}} */
export function createGraphSettingsStore(defaults, storage = globalThis.localStorage) {
  return {
    read: () => readGraphSettings(defaults, storage),
    write: (settings) => writeGraphSettings(settings, defaults, storage),
  }
}
