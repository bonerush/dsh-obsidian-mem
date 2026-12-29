// @ts-check

import { alignExcerpt, indexText, MAX_QUERY_TOKENS, spreadTerms, breakTie } from './index-text.js'
import { proseLines } from './note-health.js'
import * as intent from './recall-intent.js'
import { excerptKey } from './recall-state.js'
import {
  containsCredential,
  flatSource,
  looksInjected,
  safeExcerpt,
  unsafeSource,
} from './user-source.js'

export const DENSE_QUERY_MAX_CHARS = 800
export const THIN_PROMPT_MAX_CHARS = 8

// Restrict carry-over to requests about a referent. Brevity alone is not evidence.
const ACK =
  /^(?:好[的吧哒]?|行|知道了|明白了?|收到[了]?|谢谢你?|多谢|不用了|不需要了|停[止下]?|取消|ok(?:ay)?|got it|thanks?|thank you|understood|never mind|nevermind|stop|no thanks|all right|(?:好[的吧]?|行|嗯|收到)[，, ]*先?这样(?:吧)?|先这样(?:吧)?|that[’\x27]s all)[\s.!！。~～]*$/iu
const EXCLUDE =
  /^(?:(?:请|先|暂时|这次|我们|现在|可以)?(?:别|不要|不再|不用|不)(?:再|要)?(?:提|看|谈|说|考虑|参考|管|用|查|搜索|使用|讨论|引用|检索|回忆|召回)|(?:请|先|暂时)?(?:忽略|跳过|排除|剔除)|[^，,。；;\n]{1,48}(?:(?:剔除|排除)\s*(?=[“「『"])|不用提|不要提|不用解释)|(?:please )?leave .{1,160} out\b|(?:please )?(?:ignore|skip|avoid|exclude|omit|disregard|forget|do(?:n['’]t| not) (?:use|search|read|refer to|mention|consider|recall|look up))\b)/iu
const SHIFT =
  /换个?(?:话题|问题|主题)|另外|改查|改看|转到|先不|不谈|回到(?!刚[刚才][这那]一?[条段项]|上面那条)|无关|(?:^|\s)(?:instead|switch|unrelated|new topic|different topic|moving on|ignore|skip|forget|(?<!fall |falls |falling |fell )back to)\b/iu
const RESUME =
  /^(?:请|再|那)?(?:继续(?:推进|做|修|处理|吧)?|接着(?:做|来|说)?|然后呢|下一步呢?|怎么办|怎么做|为什么|原因|怎么改|怎么修|这个|那个|go on|continue|next|what next|why|how so)[?？.。!！]*$/iu
const POINT =
  /(?:(?<!其)它[们的]?|[他她]们|(?:刚[才刚]|前面|之前)(?:说|提到|引用|依据|提及|给出)?的|刚[才刚][这那]一?[条段份项件个]|^[这那](?:天|次|场|时|会|笔|份|一批|一组)|^那[\p{Script=Han}]{1,6}的呢|上(?:一[条轮个]|面(?:提到)?的|述)|[这那](?:一?[条项点件步份段个]|种做法|件事|里|方面|样)(?:的|里|中|呢|吗|具体|要|还|该|现在|到底|怎么|如何|有|是|能|会|问题|方案|规则|记录|笔记|要求|流程|限制|情况|再|[?？。.!！,，]|$))/u
const REQUEST =
  /(?:具体|细节|的呢|详细|展开|原文|解释|举例|说明|依据|来源|要求|步骤|限制|条件|多久|多少|怎么|为什么|如何|哪[些里个]|什么|[?？])/u
const EN_POINT =
  /\b(?:they|them|their|there(?=[?!. ]*$)|it(?! (?:[a-z]+ to|to(?! (?:me|us)\b))\b)|its|(?:that|this|those|these)(?=[?.,! ]*$| (?:in|again|mean|take|work|require|apply|include|one|step|note|rule|case|policy|point|process|decision|requirement|detail|setting|procedure|change|limit)s?\b)|the (?:last|above|previous|same|earlier) (?:one|note|rule|point|step|item|policy|document|answer))\b/iu
// Distal pronoun as the subject of a question, e.g. "Does that change persist?".
// Keep a new named object ("this Redis issue") independent.
const THAT_SUBJECT =
  /^(?:(?:[Hh]ow (?:long|often|many times)|[Ww]hen|[Ww]hy|[Ww]here) )?(?:[Cc]an|[Dd]oes|[Dd]id|[Ww]ill|[Cc]ould|[Ss]hould) that [a-z]+ [a-z]+\b/u

const EN_REQUEST =
  /^(?:(?:please|and|so|then|also)[, ]+)*(?:what|when|who|where|why|which|how|can|could|would|is|does|do|are|explain|show|give|clarify|expand|elaborate|tell|repeat|quote|summarize)\b/iu
const DETAIL =
  /^(?:(?:请|再|能否|能不能|可以|帮我|那|说得|给我|讲得|把|具体|详细|更|一下|一点|多|些|继续|说|讲|点|解释|展开|补充|说明|举个例子|看看|原文|细节|内容|步骤|要求|呢|吧|吗|嘛|了|多少|怎么做|怎么办|是什么|是多少)+|(?:please )?(?:more details?|tell me more|go into detail|show (?:me )?the original|can you elaborate|elaborate|say that again|what else|how long|until when|since when|how much|how many|what are the details))[?？.。!！]*$/iu

// Distinguish operations on example text from asking about a quoted source.
const WORDING =
  /(?:正则|标签里|标签中|字符串|(?:这|那)[一二三四五六七八九十两0-9]+个字|字形|字头|字数|几个字|个字里|汉字|笔画|字体|标点|书名号|当(?:作)?例子|作(?:为)?示例|占位|拼写|大小写|\b(?:sample text|dummy|example|literal|test string|regular expression|regex|markup|phrase|vowels?|consonants?|letters?|spelling|characters?|placeholder|typography|punctuation|uppercase|lowercase)\b)/iu
const EXAMPLE =
  /^(?:[“「『"][^”」』"]+[”」』"]\s*$|(?:仅为|只是|这是|以下是)?(?:样例|示例|例句|引文|引用[：:]|举例|例如|字面量|占位符)|(?:an? )?(?:sample|example|quote(?=[: ])(?= *[:“"])|quotation|literal|placeholder)\b)/iu

function prose(text) {
  if (typeof text !== 'string' || containsCredential(text) || looksInjected(text))
    return { plain: '', excluded: true }
  // Reuse the fence scanner, but never backtrack over delimiter runs in pasted data.
  const clean = proseLines(text)
    .map((line) => {
      if (!line || /^[ \t]*>/u.test(line)) return ''
      // Preserve explicit inline identifiers in prose, but skip standalone code samples.
      if (!/\x60{2}/u.test(line) && /[^\s\x60]/u.test(line.replace(/\x60[^\x60]*\x60/gu, '')))
        return line.replace(/\x60/gu, '')
      const segments = line.split(/\x60+/u)
      return segments.filter((_, i) => i % 2 === 0).join(' ')
    })
    .join('\n')
    .trim()
  if (WORDING.test(clean) && /[“「『"‘\x27][^“「『"‘\x27\n]*[”」』"’\x27]/u.test(clean))
    return { plain: '', excluded: true }
  let excluded = false
  const plain = clean
    .split(/(?<=[，,。；;！!？?\n])|(?<=\.)(?=\s)/u)
    .filter((s) => {
      if (!EXCLUDE.test(s.trim()) && !EXAMPLE.test(s.trim())) return true
      excluded = true
      return false
    })
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
  return { plain, excluded }
}

// A correction can arrive before an updated note. Do not echo the stale text
// into the correction itself or the next deictic question.
const CORRECTION =
  /(?:说法|记录|结论|之前说的|刚才说的)(?:有误|不对|错了|作废)|(?:现在|已经|已|其实)(?:正式)?改[为成](?!什么|几|多少|哪|谁|多久|怎么)|(?:现在|已经|已)改了|(?:更正|纠正|撤回)(?:一下|刚才|前面|上面|之前|[，,:：])|(?:不要|别)再引用|\b(?:correction:|i (?:was wrong|retract)|(?:that|this) (?:was|is) (?:wrong|incorrect|out of date)|(?:has|have) (?:now )?changed to|no longer applies)/iu

const DISPUTE =
  /^(?:更正一下|更正[：:]|刚才说的(?:错了|有误)|它现在改(?:为|成)(?!什么|几|多少|哪|谁|多久|怎么)|correction:)/iu

/** Treat a fenced sample as data for both host admission and the lookup itself. */
export const requestIntent = (prompt) => intent.classifyRequest(prompt, proseLines)

export function recallCues(prompt, context) {
  if (requestIntent(prompt).skipQuery) return null
  const { plain, excluded } = prose(prompt)
  if (!plain || ACK.test(plain)) return null
  if (intent.BOTH.test(plain) || intent.CHALLENGE.test(plain) || DISPUTE.test(plain))
    return { challenge: true, plain, raw: prompt }
  if (CORRECTION.test(plain)) return null
  const thin = [...plain].length <= THIN_PROMPT_MAX_CHARS
  const pointed = POINT.test(plain)
  const detail =
    (pointed && REQUEST.test(plain)) ||
    ((EN_POINT.test(plain) || THAT_SUBJECT.test(plain)) && EN_REQUEST.test(plain)) ||
    (DETAIL.test(plain) && (REQUEST.test(plain) || /^[a-z]/iu.test(plain)))
  // Common connective words can displace an explicitly named revision from
  // the top K. Keep the current user-supplied title as the lexical query.
  const namedEdit =
    intent.REVISION.test(plain) &&
    (plain.match(
      /^(?:The |Our |My )?(?:original )?([A-Z][\w-]+(?: [A-Z][\w-]+){1,6}) (?:note|document|entry|file|record) (?:just )?(?:changed|was updated)/u,
    )?.[1] ??
      plain.match(/《([^》]{3,64})》/u)?.[1] ??
      plain.match(
        /\b(?:in|of|to|updated|edited|revised|changed) (?:the )?(?:original )?([A-Z][\w-]+(?: [A-Z][\w-]+){1,6}) (?:note|document|record|file)\b/u,
      )?.[1])
  const carry = detail || RESUME.test(plain) || (thin && pointed)
  if (carry && typeof context === 'string' && CORRECTION.test(context)) return null
  const question = REQUEST.test(plain) || EN_REQUEST.test(plain)
  // A named new subject can be the referent of a later pronoun in the same question.
  const localSubject =
    intent.otherReferent(plain) ||
    /^[^，,。?？!！]{0,80}[a-z0-9_]{2,}[^，,。?？!！]{0,80}[，,。?？!！]\s*那?它/iu.test(plain) ||
    /\b[A-Z][A-Za-z0-9._-]+(?: [a-z]+){0,4} (?:and|but) .*\b(?:it|its|they|their)\b/u.test(
      plain.slice(1, 801),
    )
  const previous =
    !namedEdit &&
    (carry || question || intent.REVISION.test(plain) || intent.REPRINT.test(plain)) &&
    !excluded &&
    !localSubject &&
    !SHIFT.test(prompt) &&
    !intent.RETURN_CUE.test(plain)
      ? prose(context).plain
      : ''
  const anchor =
    previous && previous !== plain && !ACK.test(previous)
      ? [...previous].slice(0, DENSE_QUERY_MAX_CHARS).join('')
      : ''
  const prior = carry && !intent.RECAP.test(plain) ? anchor : ''
  const query = namedEdit || queryFor(prior ? plain + ' ' + prior : plain)
  if (!query) return null
  const args = { query, scope: 'project', limit: 8, automaticRecall: true }
  // Keep intent independent of the compressed lexical query and of a
  // previous turn. Never put this extra text into serialized tool calls.
  Object.defineProperty(args, CURRENT_REQUEST, { value: plain })
  if (prior) args.context = prior
  if (plain !== query) args.denseQuery = [...plain].slice(0, DENSE_QUERY_MAX_CHARS).join('')
  return { challenge: false, plain, args, namedEdit, prior, detail, excluded, anchor, raw: prompt }
}

/** Form the same bounded query for recall and prior-source review. */
export function queryFor(plain) {
  if ([...plain].length < 3) return null
  const tokens = [...new Set(indexText(plain))]
  if (tokens.length === 0) return null
  if (tokens.length <= MAX_QUERY_TOKENS && [...plain].length <= 160) return plain
  return spreadTerms(tokens).join(' ')
}

export const MAX_SNIPPET_CHARS = 140
export const CURRENT_REQUEST = Symbol('current memory request')
export const EXCERPT_SCAN_UNITS = 16384
/** The display budget always reserves the original, normalized public line. */
export const excerptOf = (hit) =>
  [...flatSource(hit?.snippet).trim()].slice(0, MAX_SNIPPET_CHARS).join('')

const STOP =
  /^(?:the|and|it|its|how|this|that|what|does|can|which|about|怎么|这个|那个|什么|如何|刚才|具体)$/iu
// Direct and service-projected hits share only this private evidence identity.
const alternates = new WeakMap()

const alternate = (hit) => alternates.get(hit.evidence) ?? alternates.get(hit.signals?.evidence)
/** Compare the directory when supplied. Service projections legitimately omit it. */
export function consistentExcerpt(hit, alt = alternate(hit)) {
  if (!alt) return true
  if (hit.evidence && hit.signals?.evidence && hit.evidence !== hit.signals.evidence) return false
  if ('projectDirId8' in hit && hit.projectDirId8 !== alt.dir) return false
  return alt.key && alt.key === excerptKey(hit)
}

/** Defer delivery until the original line passes every gate. Large bodies must not escape. */
export function prepareExcerpt(hit, body, terms, complete = null) {
  const choose = (source, original, request = null) => {
    const quote = focusSnippet(body, [...new Set(terms)], original, false, source)
    if (
      !complete ||
      !request ||
      unsafeSource([source.path, source.title, source.snippet].join(' '), true)
    )
      return quote
    // No evidence can move between scopes via a mutated projection.
    const scope = source.scoreSignals?.filter(
      (s) => typeof s === 'string' && s.startsWith('context:'),
    )
    if (
      (source.signals && (source.signals.context !== 'here' || !source.signals.verifiedSource)) ||
      (scope
        ? scope.length !== 1 ||
          scope[0] !== 'context:here' ||
          !source.scoreSignals.includes('source-verified')
        : !source.signals?.verifiedSource)
    )
      return quote
    const extra = request.spare + [...original].length - [...quote].length
    return complete({ body, title: source.title ?? '', question: request.question, quote }, extra)
  }
  const { evidence } = hit.signals
  if (!evidence) hit.snippet = choose(hit, hit.snippet)
  else if (body?.length > MAX_SNIPPET_CHARS) {
    const original = excerptOf(hit)
    const quote = body.length > EXCERPT_SCAN_UNITS ? choose(hit, original) : choose
    alternates.set(evidence, { key: excerptKey(hit), dir: hit.projectDirId8, original, quote })
  }
}

/** @returns {string} */
export function displayExcerpt(hit, fallback, request = null) {
  const alt = alternate(hit)
  if (!alt || alt.original !== fallback || !consistentExcerpt(hit, alt)) return fallback
  return typeof alt.quote === 'function' ? alt.quote(hit, fallback, request) : alt.quote
}

// The first question word may also occur in the preamble. Prefer a denser
// cluster of distinct current-turn words in the verified body. This changes
// only the visible excerpt, never eligibility, rank or the evidence digest.
export function focusSnippet(body, terms, fallback, focused = false, hit = null) {
  if (focused && body && body.length <= MAX_SNIPPET_CHARS) return body
  if (!body || body.length <= MAX_SNIPPET_CHARS || (!focused && terms.length < 2)) return fallback
  const needles = terms.filter((t) => t.length >= 2 && !STOP.test(t))
  if (needles.length < (focused ? 1 : 2)) return fallback
  const matches = (s) => {
    const tokens = new Set(indexText(s))
    return needles.filter((t) => tokens.has(t))
  }
  const score = (s) => matches(s).length
  let best = focused ? 0 : Math.max(1, score(fallback))
  const chars = [...flatSource(body.slice(0, EXCERPT_SCAN_UNITS).toWellFormed()).trim()]
  const windowAt = (i) => chars.slice(i, i + 128).join('')
  const winners = new Map()
  for (let i = 0; i < chars.length; i += 60) {
    const window = windowAt(i)
    const lower = window.toLowerCase()
    const minimum = hit && !focused && winners.size ? best : best + 1
    if (needles.filter((t) => lower.includes(t)).length < minimum) continue
    const matched = matches(window)
    const n = matched.length
    if (n < minimum || (focused && window.length === 128 && score(windowAt(i + 60)) >= n)) continue
    if (n > best) winners.clear()
    best = n
    const key = matched.join(' ')
    if (!winners.has(key)) winners.set(key, { i, terms: matched })
    if (n === needles.length) break
  }
  if (!winners.size) return fallback
  const i = breakTie(chars, [...winners.values()])
  const trailing = i + 128 < chars.length || body.length > EXCERPT_SCAN_UNITS
  const excerpt = (i ? '…' : '') + windowAt(i) + (trailing ? '…' : '')
  return hit ? safeExcerpt(hit, body, excerpt, fallback, score, alignExcerpt) : excerpt
}
