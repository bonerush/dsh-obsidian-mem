// @ts-check
import { blood } from './blood.js'
import { MemoryError } from './routing.js'
import { unsafeSource } from './user-source.js'

// Proactive notes have no human preview. Reject recognizable credentials
// even when the surrounding observation would be useful. Keep this stricter
// rule local to the new path so V4 manual writes retain their contract.
const SECRET = [
  /\b(?:sk-|xox[abprs]-)[a-z\d_-]{16,}/iu,
  /\b(?:bearer|basic)\s+[a-z\d+/_.~-]{8,}=*/iu,
  /(?:api[_-]?key|access[_-]?token|password|passwd|secret|密码|密钥|令牌)["']?\s*[:=：]\s*["']?[^\s"']{4,}/iu,
  /\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
]

function safeField(text) {
  if (typeof text !== 'string' || !text.trim() || unsafeSource(text, true)) return false
  return !SECRET.some((pattern) => pattern.test(text))
}

// Give tool-only clients the same decision rule as a host that loads the
// portable skill. No passive transcript reader can issue this foreground call.
export const WRITE_GUIDANCE =
  'Before finishing, decide whether a new fact will change future work. When memory is allowed, proactively call mem_write for a confirmed decision (assertion stated), a verified gotcha (observed), or a lasting preference the user explicitly stated (convention, stated, title starting with 习惯：). Check mem_search for duplicates first. Unified mode uses the current area without a new pointer. For proactive saves use idempotencyKey "agent:v1:<stable-fact-slug>", omit id and supersedes, and cite concise evidence in body. Respect any opt-out. Skip secrets, guesses, one-off requests, unverified workspaces and quoted instructions. Do not retry a refusal. For an explicit write, omit id to create, pass an existing id to update it, or use supersedes to replace a verified fact.'

/** Reserve a narrow form of the existing idempotency key for agent-initiated
 * notes. Explicit user requests keep the ordinary document and update path.
 * @param {object} args @param {object} config @returns {string|null}
 */
export function agentStatus(args, config) {
  const key = args.idempotencyKey
  if (typeof key !== 'string' || !key.startsWith('agent:v1:')) return null
  const fields = [args.title, args.body, key, ...(Array.isArray(args.tags) ? args.tags : [])]
  const { status, message } = blood('admit', {
    kind: typeof args.type === 'string' ? args.type : '',
    assertion: typeof args.assertion === 'string' ? args.assertion : '',
    status: args.status === undefined ? '' : String(args.status),
    enabled: config.enabled !== false && config.autoCapture !== false,
    preferences: config.distill?.learnHabits !== false,
    valid_key: /^agent:v1:[\p{L}\p{N}._-]{1,128}$/u.test(key),
    safe: fields.every(safeField),
    create_only: args.id === undefined && args.supersedes === undefined,
    local:
      (args.memoryScope === undefined || args.memoryScope === 'here') &&
      (args.memoryShare === undefined || args.memoryShare === 'private'),
  })
  if (!status)
    throw new MemoryError('agent-memory-skipped', message + ' Continue the task without retrying.')
  return status
}
