#!/usr/bin/env node
// @ts-check
import { pathToFileURL } from 'node:url'
import { kindOf } from '../lib/failure-streak.js'
import { hookEnabled } from './settings.mjs'

/** A negative text filter keeps ordinary commands off the vault and rollout.
 * Only a matched, structured host result can establish an actual failure. */
export async function postToolUse(input) {
  try {
    if (
      input?.hook_event_name !== 'PostToolUse' ||
      !input.turn_id ||
      !input.session_id ||
      !input.transcript_path ||
      typeof input.tool_use_id !== 'string' ||
      !input.tool_use_id ||
      typeof input.tool_input?.command !== 'string' ||
      (input.tool_name !== 'apply_patch' &&
        (input.tool_name !== 'Bash' || !kindOf(input.tool_response))) ||
      process.env.OBSIDIAN_MEM_RECALL_MODE === 'autonomous' ||
      !(await hookEnabled('postToolUse'))
    )
      return {}
    const { liveHint } = await import('./live-feedback.mjs')
    const text = await liveHint(input)
    return text
      ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }
      : {}
  } catch {
    return {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let answer = {}
  try {
    let size = 0
    const chunks = []
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 2 * 1024 * 1024) throw new RangeError('Oversized tool record')
      chunks.push(chunk)
    }
    answer = await postToolUse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    // Malformed or missing events must not interfere with the tool result.
  }
  process.stdout.write(JSON.stringify(answer) + '\n')
}
