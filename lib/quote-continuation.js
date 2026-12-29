// @ts-check
import { alignExcerpt, indexText } from './index-text.js'
import { flatSource, unsafeSource } from './user-source.js'

// A pronoun or a function word cannot establish the object being discussed.
const filler =
  /^(?:what|when|where|which|whose|who|that|this|were|how|does|did|are|the|for|to|of|and|can|with|from|why|has|have|was|about|do|is|in|it|their|her|his|she|him|they|had|our|you|didn|什么|时候|怎么|如何|哪些|这个|那个|他的|她的|他们|她们|是否|么时|为什|的是|是在|就是|一个|哪个|那一|多少|哪里|怎样)$/iu
const changing =
  /(?:\b(?:as of|currently|current|newest|latest|recently|old|previous|deprecated|revised|instead|except|before|versus|v(?:er(?:sion)?)?\.?\s*\d+(?:\.\d+)*|not|never)\b|\d{4}[-年./]\d|截至|目前|现在|当前|最新|新版|旧版|版本|不再|曾经|之前|此前|作废|修改|撤回|纠正|更正|改为|而非|不是|除外)/iu
const risk =
  /[<>\x60\u202a-\u202e\u2066-\u2069]|#{1,6}\s|\b(?:no|never|not|no longer|retracted|incorrect|invalid|deprecated|superseded|replaced|instead|correction|draft|except|unless|rejected|password|secret|token|api[ _-]?key)\b|(?:并非|不再|禁止|不可|不应|不支持|不是|除非|相反|修订|弃用|旧版|废弃|失效|原定|取消|取代|更正|不要|作废|草案|改为|改成|而非|口令|密码|密钥|凭证)/iu
const split = /[。！？!?；;\n]|\.(?=\s|$)/u
const ask =
  /(?:为什么|什么(?:时候|时间|地方|原因|人|名字|名称)?|多少|几(?:个|名|位)?|谁|何时|何人|如何|哪(?:一)?(?:个|里|儿|些|位|种|项|部|座|所|家|名|条)?|为何|多(?:大|长|高|久|远|重)|怎样|怎么)/u
const distinct = (s) => [...new Set(s)]
const key = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const strip = (s) => s.replace(/^…|…$/gu, '').trim()
const terms = (s) => indexText(s).filter((t) => t.length >= 2 && !filler.test(t))

// Do not fold technical qualifiers to lower case. Mixed-language questions
// often use a single letter, flag or unit to distinguish two different facts.
function qualifiers(q, phrase) {
  const tokens = (s) => s.match(/-*[a-zA-Z0-9]+(?:[-_/.][a-zA-Z0-9]+)*/gu) ?? []
  const mixed = /\p{Script=Han}/u.test(q)
  const source = tokens(phrase)
  const literal = (t) => mixed || t.length === 1 || !/^[A-Z]?[a-z]+$/u.test(t)
  for (const word of tokens(q)) {
    if (source.includes(word)) continue
    if (!mixed && filler.test(word) && !literal(word)) continue
    if (literal(word) || source.some((t) => literal(t) && t.toLowerCase() === word.toLowerCase()))
      return false
  }
  return true
}

// A shared subject alone cannot answer why, where or when. A duration must
// not be promoted to a location, a reason or a point in time.
function answers(q, phrase) {
  // Prepositions can introduce a medium, a year, a state or a location.
  // Without a reliable way to tell those apart, keep the original wording.
  if (/哪里|哪儿|何处|什么地方|\b(?:where|whose|who|why|how)\b/iu.test(q)) return false
  if (/为什么|为何|原因/u.test(q)) return /因为|由于|因而|为了|原因|致使|导致|以便/u.test(phrase)
  if (/什么时候|何时|哪一年|\bwhen\b/iu.test(q))
    return /[零〇一二三四五六七八九十百\d]+[年月号日点]|[昨今明]天|[上下本]周|\b(?:\d{4}|today|yesterday|tomorrow|nightly|daily|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(
      phrase,
    )
  if (/多久/u.test(q))
    return /[零一二三四五六七八九十百\d]+\s*(?:小时|分|秒|天|周|年|个月)/u.test(phrase)
  if (/多少|几(?:个|天|年|位)/u.test(q))
    return /\d|[一二三四五六七八九十百千万]+[位个名天日年月周秒次小时]/u.test(phrase)
  return true
}

// Match the original order, including an uninterrupted phrase. A bag of
// familiar words lets an unrelated clause in the same paragraph win.
function consecutive(q, words) {
  for (let i = 0; i + 2 < q.length; i++) {
    for (let at = words.indexOf(q[i]); at >= 0; at = words.indexOf(q[i], at + 1))
      if (words[at + 1] === q[i + 1] && words[at + 2] === q[i + 2]) return true
  }
  return false
}

// A scoped setting is not interchangeable with another setting sharing
// most of its words. Match the entire field (including per-file vs batch).
// A requested unit is part of the question. Do not silently convert it.
function field(q, phrase, body) {
  if (!/[:：]/u.test(phrase)) return null
  const row = /^\s*(?:[-*+]\s+)?([^：:\r\n]{4,76}?)[：:]\s*([^：:\r\n]{1,40}?)\s*[。.]?$/u.exec(
    phrase,
  )
  if (!row) return 0
  const [, label, text] = row
  const number = /^\d+(?:\.\d+)?\s*([a-zA-Z%]+|[\p{Script=Han}]{1,5})$/u.exec(text)
  const unit = number?.[1]
  if (
    !unit &&
    (!/^[\p{L}][\p{L}\p{M} ]{1,27}$/u.test(text) ||
      !/(?:格式|类型|模式|主题|字体|语言|时区|排序方式|布局|渠道|编码|算法|策略|规则|默认值)$|\b(?:format|type|mode|theme|font|language|time zone|order|layout|channel|codec|algorithm|policy|strategy)\b/iu.test(
        label,
      ))
  )
    return 0
  const normalize = (value) =>
    value
      .trim()
      .toLowerCase()
      .replace(/(\p{Script=Han})的(?=\p{Script=Han})/gu, '$1')
      .replace(/\s+/gu, ' ')
  const name = normalize(label)
  const document = normalize(body)
  const line = phrase.trim()
  if (
    name.length < 6 ||
    !document.includes(name) ||
    document.indexOf(name) !== document.lastIndexOf(name) ||
    !body.split(/\r?\n/u).some((s) => flatSource(s).trim() === line)
  )
    return 0
  const raw = q
    .trim()
    .replace(/^(?:请问|what is (?:the )?)/iu, '')
    .replace(/[?？]$/u, '')
  if (normalize(raw) === name && /^what is /iu.test(q)) return 3
  if (!unit) return /是什么$/u.test(raw) && normalize(raw.slice(0, -3)) === name ? 3 : 0
  const match = /^(.+?)(?:是|为)?(多少|几|多久)\s*([\p{L}%]*)$/u.exec(raw)
  if (!match || normalize(match[1]) !== name) return 0
  if (match[2] === '多久' && !/^(?:毫秒|秒|分|分钟|小时|天|周|月|年|ms|s|min|h)$/iu.test(unit))
    return 0
  // Uppercase B (bytes) and lowercase b (bits) are different units.
  if (match[3] && match[3] !== unit) return 0
  return 3
}

function support(q, phrase, edge, original, left, body, proof) {
  // Treat a second quantity anywhere in the note as competing evidence.
  // Checking only a repeated field name misses differently worded overrides.
  const quantities =
    /[\p{N}]+(?:\.[\p{N}]+)?|[零〇一二三四五六七八九十百千万亿两壹贰叁肆伍陆柒捌玖拾佰仟萬億兩貳參陸]+|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million)\b/giu
  if (phrase.match(quantities) && proof.match(quantities)?.length !== 1) return 0
  // A repeated setting also competes when written in prose or a different
  // list style. Ignore spacing, punctuation and optional possessive markers.
  const simplify = (v) => key(v.normalize('NFKC')).replaceAll('的', '')
  const han = /\p{Script=Han}/u.test(q)
  const slot = han ? ask.exec(q) : null
  // Normalize once, before checking both uniqueness and semantic support.
  // An introductory expression may change the question but not the claim.
  const a = key(q.slice(0, slot?.index)).replace(/^(?:请问|请说出|请告诉我|据说|文中)/u, '')
  const subject = han
    ? a.replace(/[是为]$/u, '')
    : q.replace(/^(?:what|which|when) (?:(?:is|are) )?(?:the )?/iu, '')
  const label = phrase.split(/[:：是为]|\b(?:is|are)\b/iu, 1)[0]
  const document = simplify(proof)
  for (const part of [subject, label]) {
    const name = simplify(part)
    if (name.length >= 4 && document.indexOf(name) !== document.lastIndexOf(name)) return 0
  }
  if (!qualifiers(q, phrase)) return 0
  const fieldScore = field(q, phrase, body)
  if (fieldScore !== null) return fieldScore
  if (!answers(q, phrase)) return 0
  const words = indexText(phrase)
  if (!han) {
    if (!/\b(?:what|when|where|who|how|which|why|whose)\b/iu.test(q)) return 0
    // Do not lose a one-letter identifier or a quantity to stop-word filtering.
    if (
      (q.toLowerCase().match(/[a-z0-9]+/gu) ?? []).some(
        (t) => !filler.test(t) && !words.includes(t),
      )
    )
      return 0
    const seq = terms(q)
    if (distinct(seq).length < 5 || !consecutive(seq, words)) return 0
    let from = 0
    for (const t of seq) {
      const found = words.indexOf(t, from)
      if (found < 0) return 0
      from = found + 1
    }
    return 1
  }
  if (!slot) return 0
  const b = key(q.slice(slot.index + slot[0].length)).replace(/[的呢吗啊了]+$/u, '')
  const topical = a + ' ' + b
  const seq = terms(topical)
  const required = distinct(seq)
  const inClause = new Set(words)
  const matched = required.filter((t) => inClause.has(t))
  if (matched.length < 3 || matched.length < 0.6 * required.length || !consecutive(seq, words))
    return 0
  // In particular, a product suffix or a numeric qualifier must not go missing.
  if ((topical.match(/[a-z0-9]+/gu) ?? []).some((t) => !inClause.has(t))) return 0
  const plain = key(phrase)
  const counts = new Map()
  for (const ch of plain) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  for (const ch of (a + b).replace(/[的了在是于有和为将与由把被]/gu, '')) {
    if (!counts.get(ch)) return 0
    counts.set(ch, counts.get(ch) - 1)
  }
  const old = new Set(indexText(original))
  const gain = matched.filter((t) => !old.has(t)).length
  if (gain) return gain + 1
  if (left || !a) return 0
  // The predicate runs into the cut, e.g. “...保留期限是…”. Require an
  // ordered match on both sides of the question word in the *same* sentence.
  const [head, tail, claim] = [a, b, plain].map((s) => s.replace(/[的了]/gu, ''))
  const at = claim.indexOf(head)
  const end = at + head.length
  if (at < 0 || !head || end >= claim.length || (tail && end >= claim.lastIndexOf(tail))) return 0
  return end >= key(edge).length - 4 ||
    /(?:是|为|有|占|由|包括|称作|叫作|属于|设在|位于|建于|始于|来自|负责|于)[^，。！？、]{0,8}$/u.test(
      edge,
    )
    ? 1
    : 0
}

// A later paragraph can withdraw a claim even if the selected sentence
// looks complete. Run the same check on prose and formatted fields.
function conflicting(value) {
  return (
    risk.test(value) ||
    changing.test(value) ||
    /账户|验证码|令牌|私钥|\b(?:key|credential|passphrase|bearer)\b/iu.test(value) ||
    /以上|上面|上述|前述|上文|旧值|原先|旧规则|旧配置|曾用|原来|历史记录|现已|从未|例外|为准|请以|变更|已改|更改|应为|应改|替代|调整为|写错|错误|有误|无效|停用|停产|废止|废除|删除|关闭|解除|移除|忽略|撤销|禁用|过期|过时|作廢|撤銷|無效/u.test(
      value,
    ) ||
    /勿|切忌|未生效|不(?:得|必|用|允许|生效|正确|启用|适合|执行|能|准|适用|限|设|需要|准确|建议|采用|使用|推荐)|没有|无(?:上限|限制|需)|仅(?:供|作|用|限|在|适用)|只(?:用于|适用|供)|限于|例子|示例|样例|举例|例如|假设|演示|示范/u.test(
      value,
    ) ||
    /\b(?:retired|revoked|disabled|unlimited|unrestricted|removed|expired|lifted|ignor(?:e[ds]?|ing)|disregard(?:ed|s)?|withdrawn?|delete[ds]?|formerly|legacy|above|overrides?|overridden|void|excluded|obsolete|outdated|wrong|corrected|erratum|cancelled|canceled|should (?:be|read)|(?:doesn|isn|can|won|don)['’]t)\b/iu.test(
      value,
    ) ||
    /\b(?:demo|demonstration|examples?|samples?|test(?:s|ing)?[- ]only|for testing|for illustration|for reference only|only for)\b/iu.test(
      value,
    )
  )
}

/**
 * Complete at most one clipped sentence. Do not manufacture a second ellipsis
 * inside the quote, move the existing evidence or cut a second partial phrase.
 * @param {{question:string,body:string,quote:string,title:string}} input
 * @param {number} room
 */
export function finishQuote({ question: q, body, quote, title }, room) {
  if (
    !quote ||
    !body ||
    body.length > 16384 ||
    q.length > 320 ||
    !Number.isSafeInteger(room) ||
    room <= 0 ||
    !q.isWellFormed()
  )
    return quote
  const proof = title + '\n' + body
  // Normalize risk markers only. Never quote or locate text in a transformed source.
  const normalized = proof.normalize('NFKC')
  const plain = normalized
    .replace(/[\p{Cf}*_~]/gu, '')
    .replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, '$1')
  const free = Math.min(120 - [...quote].length, room)
  if (
    free <= 0 ||
    changing.test(q) ||
    conflicting(normalized) ||
    (plain !== normalized && conflicting(plain)) ||
    !body.isWellFormed() ||
    !quote.isWellFormed() ||
    /(?:\x60{3}|~~~|<!--)/u.test(body)
  )
    return quote
  const old = strip(quote)
  if (
    [...old].length < 26 ||
    unsafeSource(proof, true) ||
    unsafeSource(flatSource(proof), true) ||
    unsafeSource(flatSource(normalized), true)
  )
    return quote
  // Each normalized newline occupies the same position as a display space.
  const marked = proof.trim().replace(/\s+/gu, (s) => (/[\r\n]/u.test(s) ? '\n' : ' '))
  const source = flatSource(marked)
  const start = source.indexOf(old)
  if (start < 0 || source.lastIndexOf(old) !== start) return quote
  const end = start + old.length
  const chunks = marked.slice(start, end).split(split)
  const originalTokens = new Set(indexText(old))
  const cues = distinct(terms(q))
  if (cues.filter((t) => originalTokens.has(t)).length < 2) return quote
  let best = quote,
    score = 0
  for (const left of [false, true]) {
    if (!(left ? quote.startsWith('…') : quote.endsWith('…'))) continue
    // Extending a sentence with both ends clipped can keep the predicate
    // while omitting its subject, a negation or a condition.
    if (
      chunks.length === 1 &&
      (left
        ? end !== source.length && !/^ *[。！？!?；;\n.]/u.test(marked.slice(end))
        : start > 0 && !/[。！？!?；;\n.] *$/u.test(marked.slice(0, start)))
    )
      continue
    const edge = left ? chunks[0] : chunks.at(-1)
    if (!edge?.trim()) continue
    const adjacent = new Set(indexText(edge))
    if (!cues.some((t) => adjacent.has(t))) continue
    const suffix = marked.slice(end, end + 240)
    const extra = left
      ? marked
          .slice(Math.max(0, start - 240), start)
          .split(split)
          .at(-1)
      : suffix.slice(0, suffix.search(split) + 1 || suffix.length)
    if (!extra?.trim() || [...extra].length > free) continue
    const phrase = left ? extra + edge : edge + extra
    if (!key(extra) || key(edge).length < 4 || /[?？]/u.test(phrase)) continue
    // A result marker at the beginning points to a cause outside the quote.
    if (
      /为什么|为何|原因|\bwhy\b/iu.test(q) &&
      /^[\s”"'）)]*(?:因而|因此|故而|于是|所以|结果|从而|thus\b|therefore\b|as a result\b)/iu.test(
        phrase,
      )
    )
      continue
    const a = left ? start - extra.length : start
    const b = left ? end : end + extra.length
    const raw = (a ? '…' : '') + source.slice(a, b) + (b < source.length ? '…' : '')
    const next = alignExcerpt(source, raw)
    const part = strip(next)
    if (
      !part.includes(old) ||
      part.length <= old.length ||
      unsafeSource(next, true) ||
      [...next].length > [...quote].length + free
    )
      continue
    const value = support(q, phrase, edge, old, left, body, normalized)
    // Equal evidence on both sides does not identify a unique continuation.
    if (value && value === score) return quote
    if (value > score) {
      best = next
      score = value
    }
  }
  return best
}
