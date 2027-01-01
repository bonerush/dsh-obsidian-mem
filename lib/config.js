import z from '@deepseek-ai/schemastery'

import { validateProviderConfig } from './retrieval-provider.js'

export const Config = z.object({
  enabled: z.boolean().default(true),
  vaultPath: z.string().default('~/Documents/dsh-memory'),
  initGitOnCreate: z.boolean().default(true),
  injectBrief: z.boolean().default(true),
  bindHint: z.boolean().default(true),
  briefBudgetChars: z.number().default(6000),
  briefConventionMode: z.union([z.const('summary'), z.const('flat')]).default('summary'),
  recallBudgetChars: z.number().default(900),
  failureRecall: z.boolean().default(true),
  eventRecall: z.boolean().default(true),
  recallLearning: z.boolean().default(true),
  hotCapacityChars: z.number().default(9000),
  hotArchiveRatio: z.number().default(0.67),
  autoCapture: z.boolean().default(true),
  autoCurate: z.boolean().default(true),
  autoReview: z.boolean().default(true),
  captureIdleMs: z.number().default(90000),
  distill: z.object({
    provider: z.string().default(''),
    model: z.string().default(''),
    reasoningEffort: z
      .union(['auto', 'inherit', 'low', 'medium', 'high'].map((level) => z.const(level)))
      .default('auto'),
    transport: z.union([z.const('host'), z.const('http')]).default('host'),
    egress: z.union([z.const('loopback'), z.const('remote')]).default('loopback'),
    endpoint: z.string().default(''),
    apiStyle: z.union([z.const('openai-chat')]).default('openai-chat'),
    apiKeyEnv: z.string().default(''),
    maxItems: z.number().default(12),
    minConfidence: z.number().default(0.75),
    maxInputChars: z.number().default(24000),
    maxOutputTokens: z.number().default(4000),
    timeoutMs: z.number().default(60000),
    maxRetries: z.number().default(3),
    dryRun: z.boolean().default(false),
    learnHabits: z.boolean().default(true),
  }),
  indexBackend: z.union([z.const('auto'), z.const('sqlite'), z.const('scan')]).default('auto'),
  contextSemantic: z.boolean().default(true),
  retrievalEngine: z
    .union([z.const('lexical'), z.const('sparse'), z.const('hybrid')])
    .default('hybrid'),
  retrievalProvider: z.object({
    enabled: z.boolean().default(false),
    egress: z.union([z.const('loopback'), z.const('remote')]).default('loopback'),
    endpoint: z.string().default(''),
    apiStyle: z.union([z.const('embed'), z.const('openai')]).default('embed'),
    apiKeyEnv: z.string().default(''),
    model: z.string().default(''),
    dimensions: z.number().default(0),
    timeoutMs: z.number().default(500),
    rerank: z.boolean().default(false),
  }),
  ignoreGlobs: z.array(z.string()).default([]),
})

const SCHEMA_DEFAULTS = Config['~standard'].validate(undefined).value
const CONFIG_KEYS = new Set(Object.keys(SCHEMA_DEFAULTS))
const DISTILL_KEYS = new Set(Object.keys(SCHEMA_DEFAULTS.distill))
const PROVIDER_KEYS = new Set(Object.keys(SCHEMA_DEFAULTS.retrievalProvider))
const DROPPED_BY_DESIGN = Object.freeze([
  'projectsDir',
  'methodsDir',
  'metaDir',
  'reservedPrefixes',
  'docMirror',
  'distill.mode',
  'distill.maxCostPerSession',
])
const IGNORE_GLOB_MAX_CHARS = 200
const IGNORE_GLOB_ALLOWED = /^[\p{L}\p{N}\p{M}._\-/ *?]+$/u

function rejectUnknownKeys(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const unknown = Object.keys(raw).filter((k) => !CONFIG_KEYS.has(k))
  for (const [block, accepted] of [
    ['distill', DISTILL_KEYS],
    ['retrievalProvider', PROVIDER_KEYS],
  ]) {
    const nested = raw[block]
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue
    unknown.push(
      ...Object.keys(nested)
        .filter((k) => !accepted.has(k))
        .map((k) => `${block}.${k}`),
    )
  }
  if (unknown.length === 0) return
  throw new Error(
    `unknown config key${unknown.length === 1 ? '' : 's'} ${unknown.map((k) => JSON.stringify(k)).join(', ')}; ` +
      `this plugin's config is exactly ${[...CONFIG_KEYS].join(', ')} with ${[...DISTILL_KEYS].map((k) => `distill.${k}`).join(', ')} inside distill and ${[...PROVIDER_KEYS].map((k) => `retrievalProvider.${k}`).join(', ')} inside retrievalProvider. ` +
      'A key that is not in that set is refused instead of being ignored, because a typo in a known key would otherwise ' +
      'silently keep its default (for example a mistyped `vaultPath` would point the plugin at the default vault). ' +
      `The design document also lists fields that this plugin deliberately does not have and that are refused for the same reason: ${DROPPED_BY_DESIGN.join(', ')}.`,
  )
}

function assertIgnoreGlob(glob) {
  if (typeof glob !== 'string') throw new RangeError('ignoreGlobs entries must be strings')
  const points = [...glob]
  if (points.length === 0 || !glob.trim())
    throw new RangeError('ignoreGlobs entries must be non-blank globs')
  if (points.length > IGNORE_GLOB_MAX_CHARS) {
    throw new RangeError(
      `ignoreGlobs entry is longer than ${IGNORE_GLOB_MAX_CHARS} characters: ${JSON.stringify(glob)}`,
    )
  }
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(glob)) {
    throw new RangeError(
      `ignoreGlobs entry must not contain control characters: ${JSON.stringify(glob)}`,
    )
  }
  const unsupported = points.find((c) => !IGNORE_GLOB_ALLOWED.test(c))
  if (unsupported !== undefined) {
    throw new RangeError(
      `ignoreGlobs does not support ${JSON.stringify(unsupported)} in ${JSON.stringify(glob)}; only *, **, ? and ordinary path characters are allowed`,
    )
  }
  if (glob.startsWith('/')) {
    throw new RangeError(
      `ignoreGlobs must be vault- or repository-relative, never absolute: ${JSON.stringify(glob)}`,
    )
  }
  if (glob.split('/').includes('..'))
    throw new RangeError(`ignoreGlobs must not contain "..": ${JSON.stringify(glob)}`)
  return glob
}

function compileIgnoreGlob(glob) {
  assertIgnoreGlob(glob)
  let source = ''
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        source += glob[i + 2] === '/' ? '(?:[^/]+/)*' : '.*'
        i += glob[i + 2] === '/' ? 2 : 1
      } else {
        source += '[^/]*'
      }
    } else if (c === '?') {
      source += '[^/]'
    } else {
      source += /[.*+?^${}()|[\]\\]/.test(c) ? `\\${c}` : c
    }
  }
  return new RegExp(`^${source}$`, 'u')
}

export function compileIgnoreGlobs(globs) {
  if (!Array.isArray(globs)) throw new RangeError('ignoreGlobs must be an array of globs')
  return globs.map(compileIgnoreGlob)
}

export const matchesIgnoreGlob = (path, matchers) => matchers.some((m) => m.test(path))
export const CONFIG_RANGES = Object.freeze({
  briefBudgetChars: Object.freeze({ min: 256, max: 20000, integer: true }),
  recallBudgetChars: Object.freeze({ min: 256, max: 20000, integer: true }),
  hotCapacityChars: Object.freeze({ min: 1024, max: 50000, integer: true }),
  captureIdleMs: Object.freeze({ min: 1000, max: 3600000, integer: true }),
  'distill.maxItems': Object.freeze({ min: 1, max: 50, integer: true }),
  'distill.maxInputChars': Object.freeze({ min: 256, max: 100000, integer: true }),
  'distill.maxOutputTokens': Object.freeze({ min: 128, max: 32000, integer: true }),
  'distill.timeoutMs': Object.freeze({ min: 1000, max: 300000, integer: true }),
  'distill.maxRetries': Object.freeze({ min: 0, max: 10, integer: true }),
  hotArchiveRatio: Object.freeze({ exclusiveMin: 0, exclusiveMax: 1 }),
  'distill.minConfidence': Object.freeze({ min: 0, max: 1 }),
})

function configPathValue(config, path) {
  let node = config
  for (const key of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = node[key]
  }
  return node
}

function valueInRange(value, r) {
  if (r.integer) return Number.isSafeInteger(value) && value >= r.min && value <= r.max
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (r.min !== undefined && value < r.min) return false
  if (r.max !== undefined && value > r.max) return false
  if (r.exclusiveMin !== undefined && value <= r.exclusiveMin) return false
  if (r.exclusiveMax !== undefined && value >= r.exclusiveMax) return false
  return true
}

export function describeConfigFields() {
  const doc = Config.toJSON()
  const refs = doc?.refs ?? {}
  const nodeOf = (uid) =>
    refs[String(uid)] && typeof refs[String(uid)] === 'object' ? refs[String(uid)] : null
  const defaultOf = (n) => (Object.hasOwn(n.meta ?? {}, 'default') ? n.meta.default : null)
  const fields = []
  const project = (node, path) => {
    if (node.meta?.hidden === true) return
    const dotted = path.join('.')
    if (node.type === 'object') {
      for (const [k, child] of Object.entries(node.dict ?? {})) {
        if (path.length === 0 && k === 'enabled') continue
        const childNode = nodeOf(child)
        if (!childNode)
          throw new RangeError(`Config schema node ${[...path, k].join('.')} is missing`)
        project(childNode, [...path, k])
      }
      return
    }
    if (node.type === 'array') {
      if (nodeOf(node.inner)?.type !== 'string') {
        throw new RangeError(`Config array ${dotted} is not an array of strings`)
      }
      fields.push({ path: dotted, segments: path, type: 'stringArray', default: defaultOf(node) })
      return
    }
    if (node.type === 'union') {
      const values = (node.list ?? []).map((u) => {
        const m = nodeOf(u)
        return m?.type === 'const' ? m.value : undefined
      })
      if (values.length === 0 || values.some((v) => typeof v !== 'string')) {
        throw new RangeError(`Config union ${dotted} is not a union of string constants`)
      }
      fields.push({
        path: dotted,
        segments: path,
        type: 'enum',
        default: defaultOf(node),
        enum: values,
      })
      return
    }
    if (node.type === 'boolean' || node.type === 'string') {
      fields.push({ path: dotted, segments: path, type: node.type, default: defaultOf(node) })
      return
    }
    if (node.type === 'number') {
      const r = CONFIG_RANGES[dotted]
      const integer = r?.integer === true || node.meta?.step === 1
      const field = {
        path: dotted,
        segments: path,
        type: integer ? 'integer' : 'number',
        default: defaultOf(node),
      }
      if (integer) field.integer = true
      const min = r?.min ?? r?.exclusiveMin ?? node.meta?.min
      const max = r?.max ?? r?.exclusiveMax ?? node.meta?.max
      if (Number.isFinite(min)) field.min = min
      if (Number.isFinite(max)) field.max = max
      if (r?.exclusiveMin !== undefined) field.exclusiveMin = true
      if (r?.exclusiveMax !== undefined) field.exclusiveMax = true
      fields.push(field)
      return
    }
    throw new RangeError(
      `describeConfigFields cannot project ${dotted || '(root)'}: unsupported schema type ${JSON.stringify(node.type)}`,
    )
  }
  const root = nodeOf(doc?.uid)
  if (!root) throw new RangeError('Config.toJSON() did not answer its root node')
  project(root, [])
  return fields
}

/**
 * Direct model IDs may include spaces. Only a wholly absent pair permits
 * fallback. The private remembered-route file has its own narrower grammar.
 * @param {object} [input]
 * @returns {{provider:string,model:string}|null|undefined} null for malformed, undefined for absent
 */
export function directModelRoute(input) {
  const { provider = '', model = '' } = input ?? {}
  if (provider === '' && model === '') return undefined
  for (const value of [provider, model]) {
    if (typeof value !== 'string' || !value.trim() || /\p{Cc}/u.test(value)) return null
  }
  return { provider: provider.trim(), model: model.trim() }
}

export function validateConfig(raw) {
  rejectUnknownKeys(raw)
  const result = Config['~standard'].validate(raw)
  if (result.issues) throw new Error(result.issues.map((x) => x.message).join('; '))
  const c = result.value
  for (const [path, range] of Object.entries(CONFIG_RANGES)) {
    if (!valueInRange(configPathValue(c, path), range)) throw new RangeError(path)
  }
  if (!c.vaultPath.trim()) throw new RangeError('vaultPath')
  if (directModelRoute(c.distill) === null) throw new RangeError('distill.route')
  if (c.distill.transport === 'host' && c.distill.endpoint !== '')
    throw new RangeError('distill.endpoint')
  if (c.distill.transport === 'http' && !c.distill.endpoint.trim())
    throw new RangeError('distill.endpoint')
  void validateProviderConfig(c.retrievalProvider)
  compileIgnoreGlobs(c.ignoreGlobs)
  return c
}
