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

export function looksInjected(text) {
  return /^\s*(#\s*AGENTS\.md instructions|<INSTRUCTIONS>|<environment_context>|<user_instructions>|This session is being continued from a previous conversation)/i.test(
    text,
  )
}
