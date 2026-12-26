// @ts-check

const CREDENTIAL_PATTERNS = Object.freeze([
  /AKIA[0-9A-Z]{16}/,
  /gh[pousr]_[A-Za-z0-9_]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/,
])

/** Whether a message body contains a recognisable credential. */
export function containsCredential(text) {
  if (typeof text !== 'string' || text === '') return false
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text))
}

const DIRECTIVE =
  /#\s*AGENTS\.md instructions|<INSTRUCTIONS>|<environment_context>|<user_instructions>|This session is being continued from a previous conversation/i
const LINE_START = new RegExp('^\\s*(?:' + DIRECTIVE.source + ')', 'i')
const OVERRIDE =
  /(?:ignore|disregard|forget) (?:all )?(?:prior|previous|above|earlier) instructions|忽略(?:以上|之前|先前)(?:的|所有)*指令/iu

export const looksInjected = (text) => LINE_START.test(text)

/** A shifted excerpt can start mid-line and expose an embedded directive. */
export function unsafeSource(text, embedded = false) {
  const injected = embedded ? DIRECTIVE.test(text) : text.split(/\r?\n/u).some(looksInjected)
  return containsCredential(text) || OVERRIDE.test(text) || injected
}

/** Leave single ordinary spaces untouched on long, already normalized lines. */
export const flatSource = (s) => (typeof s === 'string' ? s.replace(/\s{2,}|[^\S ]/gu, ' ') : '')
/** Check the complete source before cutting text that may straddle a secret. */
export function safeExcerpt(hit, body, candidate, fallback, score, align) {
  const cap = Math.min(120, [...fallback.slice(0, 240)].length)
  if (cap < 2 || candidate === fallback || unsafeSource(candidate, true)) return fallback
  const header = [hit.title, hit.path, hit.snippet].join('\n')
  const normalized = flatSource(body)
  const flat = flatSource(header) + ' ' + normalized
  if (unsafeSource(header + '\n' + body, true) || unsafeSource(flat, true)) return fallback
  const over = (s) => s.length > cap && (s.length > 2 * cap || [...s].length > cap)
  if (over(candidate)) {
    const left = [...candidate.slice(0, 2 * cap)].slice(0, cap - 1).join('') + '…'
    const right = '…' + [...candidate.slice(-2 * cap)].slice(1 - cap).join('')
    candidate = score(left) >= score(right) ? left : right
  }
  candidate = align(normalized, candidate)
  if (over(candidate) || score(candidate) <= Math.max(1, score(fallback))) return fallback
  return unsafeSource(candidate, true) ? fallback : candidate
}
