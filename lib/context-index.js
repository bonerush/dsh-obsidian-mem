// @ts-check
// These SQLite hints reduce crowding. Never turn a derived row into read
// permission. The original Markdown is checked again before returning a hit.
function narrowArea(context, where, params, inventory = false) {
  const ids = [context.areaId, ...context.ancestors]
  if (inventory) {
    // Only a path and hash pair can identify the source of a hint. An ID
    // can retain a sibling's metadata even after a collision has ended.
    where.push(`NOT EXISTS (SELECT 1 FROM note_areas a WHERE a.path=n.path AND a.hash=n.hash
      AND ((a.area NOT IN (${ids.map(() => '?').join(',')}) AND COALESCE(a.scope,'')<>'project')
        OR (a.share='private' AND a.area<>?)))`)
  } else {
    const note = 'COALESCE(n.id,n.path)'
    where.push(
      note +
        " NOT IN (SELECT note_id FROM fm_kv WHERE key='mem_area' AND value NOT IN (" +
        ids.map(() => '?').join(',') +
        ") AND note_id NOT IN (SELECT note_id FROM fm_kv WHERE key='mem_scope' AND value='project'))",
      note +
        " NOT IN (SELECT note_id FROM fm_kv WHERE key='mem_share' AND value='private' AND note_id NOT IN (SELECT note_id FROM fm_kv WHERE key='mem_area' AND value=?))",
    )
  }
  params.push(...ids, context.areaId)
}

/** Prefer the actual subject before moving the SQL page boundary. */
export function recentAreaRows(db, context, limit) {
  const where = [
    'n.broken=0',
    "n.type IN ('doc','glossary','decision','gotcha','convention')",
    "n.status IN ('active','accepted')",
    "n.path NOT GLOB '*/index.md'",
  ]
  const params = []
  if (context.binding) {
    where.push('n.project=?')
    params.push(context.binding.projectId)
  } else where.push("n.path GLOB 'Library/Notes/*'")
  narrowArea(context, where, params)
  return db
    .prepare(
      'SELECT n.path, n.type, n.title, n.status, n.updated, n.size FROM notes n WHERE ' +
        where.join(' AND ') +
        ' ORDER BY n.mtime DESC, n.path ASC LIMIT ?',
    )
    .all(...params, limit)
}

/** Apply cheap owner and type constraints before LIMIT. On an underfilled
 * page, one additional pass may use rebuildable area hints. */
export function contextFilters(filters, where, params) {
  const { contextLane: lane, area, narrow, excludedProjects } = filters
  if (lane === 'personal') where.push("n.path GLOB 'Library/Notes/*'")
  if (lane === 'reference') {
    where.push(
      "(n.path GLOB 'Projects/*/Pitfalls/*' OR n.path GLOB 'Projects/*/Decisions/*' OR n.path GLOB 'Library/Notes/*')",
      "((n.type = 'gotcha' AND n.status = 'active') OR (n.type = 'decision' AND n.status = 'accepted'))",
    )
  }
  if (excludedProjects?.length) {
    where.push(
      '(n.project IS NULL OR n.project NOT IN (' + excludedProjects.map(() => '?').join(',') + '))',
    )
    params.push(...excludedProjects)
  }
  if (filters.semanticInventory && area) return narrowArea(area, where, params, true)
  if (!narrow || !area) return
  if (lane === 'local' || lane === 'personal') narrowArea(area, where, params)
  if (lane === 'reference' || lane === 'explicit') {
    where.push(
      "COALESCE(n.id,n.path) NOT IN (SELECT note_id FROM fm_kv WHERE key='mem_share' AND value='private')",
    )
    if (lane === 'reference' && area.binding) {
      where.push(
        "(n.project IS NULL OR n.project<>? OR COALESCE(n.id,n.path) IN (SELECT note_id FROM fm_kv WHERE key='mem_area' AND value<>?))",
      )
      params.push(area.binding.projectId, area.areaId)
    }
  }
}

/** Reuse only the small routing fields of exactly the verified bytes.
 * A change of policy or scope always reruns the predicate. */
export function contextMetadata(state, hash, read) {
  const fields = (state.contextFields ??= new Map())
  if (!fields.has(hash)) {
    const data = read()
    const keys = [
      'mem_area',
      'mem_scope',
      'mem_share',
      'assertion',
      'confidence',
      'review_after',
      'superseded_by',
    ]
    if (fields.size >= 1024) fields.delete(fields.keys().next().value)
    const meta = data == null ? null : Object.fromEntries(keys.map((k) => [k, data[k]]))
    if (
      meta &&
      keys.some(
        (k) => meta[k] != null && (typeof meta[k] === 'object' || String(meta[k]).length > 256),
      )
    )
      return undefined
    fields.set(hash, Object.freeze(meta))
  }
  return fields.get(hash)
}
