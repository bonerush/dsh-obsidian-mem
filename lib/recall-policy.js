// @ts-check

/**
 * Use trusted host facts only. A model name is scoped to its host, never inferred
 * from prompt text, an embedding model, a previous turn or a distillation route.
 * Omitted hook/tool facts mean the stock adapter is expected, not verified.
 * @param {{host:string, model?:unknown, capable?:boolean, tools?:boolean, guide?:boolean,
 * skill?:boolean,startup?:boolean,prompt?:boolean,disabled?:boolean,refused?:boolean,
 * override?:string}} facts
 */
export function chooseRecall(facts) {
  const { host, model, tools, startup, prompt, override } = facts
  const result = (mode, reason) => ({
    mode,
    reason,
    brief: mode === 'automatic' && startup !== false,
    search: (mode === 'automatic' || mode === 'assisted') && prompt !== false,
    guidance: facts.guide === true ? 'project' : facts.skill === true ? 'skill' : 'unconfirmed',
  })
  if (facts.disabled || facts.refused)
    return result('suppressed', facts.refused ? 'refused' : 'disabled')
  if (override === 'autonomous')
    return result(tools === false ? 'unavailable' : 'autonomous', 'override')
  const forced = override === 'assisted' || override === 'automatic'
  const capable = facts.capable ?? (host === 'codex' && model === 'gpt-6.3-astra')
  if (!forced && tools !== false && capable)
    return result('autonomous', facts.capable === true ? 'host-confirmed' : 'codex-astra')
  // A manual prompt-only limit never expands to an unsolicited startup brief.
  if (prompt === false && (startup === false || override === 'assisted'))
    return result(tools === false ? 'unavailable' : 'autonomous', 'no-usable-read-hook')
  if (override === 'assisted' || startup === false)
    return result('assisted', forced ? 'override' : 'prompt-only')
  return result(
    'automatic',
    forced ? 'override' : tools === false ? 'tools-missing' : 'compatibility',
  )
}

/**
 * Hook-only view. Actual tool filtering and trust are visible to the host client,
 * not to a hook subprocess. Never treat a missing callback as a successful lookup.
 * @param {string} host @param {unknown} [model]
 */
export function hookRecall(host, model) {
  return chooseRecall({ host, model, override: process.env.OBSIDIAN_MEM_RECALL_MODE })
}
