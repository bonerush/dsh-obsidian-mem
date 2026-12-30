// @ts-check
import { blood } from './blood.js'

/**
 * Use trusted host facts only. A model name is scoped to its host, never inferred
 * from prompt text, an embedding model, a previous turn or a distillation route.
 * Omitted hook/tool facts mean the stock adapter is expected, not verified.
 * @param {{host:string, model?:unknown, capable?:boolean, tools?:boolean, guide?:boolean,
 * skill?:boolean,startup?:boolean,prompt?:boolean,disabled?:boolean,refused?:boolean,
 * override?:string}} facts
 */
export function chooseRecall(facts) {
  return blood('recall', {
    host: facts.host ?? '',
    model: typeof facts.model === 'string' ? facts.model : '',
    capable: facts.capable ?? null,
    tools: facts.tools !== false,
    guide: facts.guide === true,
    skill: facts.skill === true,
    startup: facts.startup !== false,
    prompt: facts.prompt !== false,
    disabled: !!facts.disabled,
    refused: !!facts.refused,
    override: facts.override ?? '',
  })
}

/**
 * Hook-only view. Actual tool filtering and trust are visible to the host client,
 * not to a hook subprocess. Never treat a missing callback as a successful lookup.
 * @param {string} host @param {unknown} [model]
 */
export function hookRecall(host, model) {
  return chooseRecall({ host, model, override: process.env.OBSIDIAN_MEM_RECALL_MODE })
}
