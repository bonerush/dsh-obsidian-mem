// @ts-check

import { blood, keysForCall } from './blood.js'
import { FAILURE_KINDS, HARD_STREAK_THRESHOLD } from './failure-streak.js'

function toolName(name) {
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/u.test(name)
    ? name
    : 'unknown'
}

/** @param {object[]} items @param {object[]} events @param {{maxItems: number}} settings @returns {object[]} */
export function finalizeFailureMemory(items, events, settings) {
  const { id } = keysForCall()
  const facts = []
  for (const event of events) {
    if (!Number.isSafeInteger(event?.seq)) continue
    const seq = event.seq
    if (event.kind === 'user' || event.kind === 'assistant-final') {
      facts.push({ seq, explained: true })
    } else if (event.kind === 'tool') {
      const tool = toolName(event.name)
      facts.push({
        seq,
        tool,
        key: id(String(event.turn ?? '?') + ':' + tool),
        failed: event.ok === false,
        success: event.ok === true && event.verified !== false,
        category: FAILURE_KINDS.includes(event.failureKind) ? event.failureKind : '',
      })
    }
  }
  const { changes, extra } = blood('incidents', {
    limit: settings.maxItems,
    threshold: HARD_STREAK_THRESHOLD,
    items: items.length,
    events: facts,
    evidence: items.flatMap((item, index) =>
      item.type === 'gotcha' ? [{ index, seqs: item.evidenceSeqs }] : [],
    ),
  })
  const result = items.slice()
  for (const { index, inbox, reasons } of changes) {
    const item = items[index]
    result[index] = {
      ...item,
      assertion: 'inferred',
      status: 'provisional',
      inbox: item.inbox || inbox,
      supersedesId: null,
      downgrades: [...item.downgrades, ...reasons],
    }
  }
  for (const { tool: name, category: kinds, seqs } of extra) {
    result.push({
      type: 'gotcha',
      title: `${name} repeated failure: ${kinds}`,
      body: `${name} failed repeatedly with category ${kinds}. The cause and remedy remain unverified. Review committed evidence before treating a retry as a fix.`,
      tags: ['dsh-mem/gotcha'],
      confidence: 0.5,
      assertion: 'inferred',
      status: 'provisional',
      supersedesId: null,
      inbox: true,
      evidenceSeqs: seqs,
      downgrades: ['failure-review-required'],
    })
  }
  return result
}
