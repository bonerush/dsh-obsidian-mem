// @ts-check

export const PREVIOUS =
  /^(?:请|再|那)?(?:回到|回去看|回看|接着说|继续说|切回|说回)(?:之前|前面|上一|第一|最早|最初|最开始|原来|一开始|刚才)(?:的|那|个|一|最初){0,4}(?:个|件|条|项)?(?:话题|任务|问题|主题|件事|事情|项目|方案|那条|那件|规则|笔记|记录|事|条)(?=$|[\s,，、。?？！!])|^(?:(?:please|let's) )?(?:(?:go |get |switch )?back to|return(?:ing)? to|resume|revisit) (?:our |the )?(?:first|original|earlier|previous|prior|other|initial) (?:one|topic|subject|plan|task|question|item|note|project|rule|discussion|issue)\b/iu
export const FIRST = /第一|最开始|最早|最初|一开始|原来|\b(?:first|original|initial)\b/iu
export const RETURN_CUE =
  /^(?:请|再|那)?(?:回到(?!刚刚[这那]一?[条段项]|上面那条)|回去看|回头看|回看|再说说|说说(?=[\p{Script=Han}]{2,12}[，,])|刚刚(?=[\p{Script=Han}]{2,10}(?:要|里|提到))|接着说|继续说|切回|说回|先说(?=[\p{Script=Han}]{2,18}[吧，,])|再说最初|最早说的|先前说的|之前说的(?=[\p{Script=Han}]{2,18}[，,])|还是聊|先看(?=[\p{Script=Han}]{2,12}那份)|刚才(?=[\p{Script=Han}]{2,10}那边))|^(?:(?:please|let's) )?(?:(?:go |going |get |switch )?back to|return(?:ing)? to|resume|revisit|about(?= (?:that|those) .{1,50} (?:from )?earlier)|for(?= (?:the|that earlier) [a-z -]{2,28},)) /iu
// An update request can lack a pronoun. Require a changed file before using
// this cue alone. Asking to quote the same text again has a different intent.
export const REVISION =
  /(?:刚|我|我们|最近|最新)(?:做的|的)?(?:改了|改过|更新|修改|修订)|(?:修改|更新|修订|替换|换|调整|更正)了|按最新规定|(?:按|以|读|看)(?:最新|新)(?:版|的|表|单|规定)|(?:原文|原记录|原笔记|源文件).{0,26}(?:改了|改掉了|改过|变了)|现在改到|最新的|^(?:新版|更新后|修订后|改过后|新规定)|\b(?:the new (?:deadline|time|[a-z]+ time|date|amount|price|limit|location)|latest (?:version|revision|update|(?:[a-z]+ )?(?:deadline|time|date|limit|requirement))|(?:i|we)(?:[\x27’]ve| have)? (?:just )?(?:updated|changed|revised|edited)|changed in (?:the |our )?(?:source|original) (?:note|document|record)|revised|revision|has been (?:updated|changed|corrected|replaced)|(?:plan|schedule|spec|rule|note|document|entry) (?:just )?changed)\b/iu
export const REPRINT =
  /(?:再|重新|重贴|重发).{0,52}(?:原文|原话|原样|全文|照抄|整段|逐字)|(?:逐字|完整重发|照抄|一字不差|原样.{0,12}(?:发|贴|复述|显示))|(?:原文|全文|原话).{0,12}(?:一遍|一次|重新|再(?:发|看|贴|读|给|念))|(?:完整|整段)(?:原文|原话)|\b(?:repeat|reproduce|quote) (?:the |that )?(?:original|entire|full|exact)\b|原文.{0,12}(?:一遍|一次)|\b(?:show|read|quote|repeat|print|display|paste|reproduce|give|have|get|drop|repost|see|send|copy)\b.{0,96}\b(?:again|one more time|once more|verbatim|word for word|original wording|exactly as written)\b/iu
export const DEICTIC =
  /^(?:按|在|从)?(?:[这那](?:项|份|条|一?批|趟|一?步|个任务|个计划)|其中|里面|原定的|原计划)|\b(?:that|those|this|these) (?:jobs?|plans?|tasks?|work|process|steps?|schedules?|procedure|project|operation|reports?|records?|files?|updates?)\b/iu
export const EXTRA =
  /^(?:那|再)?(?:后来呢|然后呢|下一步呢|具体呢|要多久|多少钱|谁负责|什么时候|还有呢|原文呢|怎么操作)[?？。!！]*$|^(?:and |so )?(?:what about (?:that|it|the (?:timing|cost|deadline))|by when|what next|who (?:handles|owns) (?:it|that)|what happens next|what else|how often|how much|how soon|and then)[.? !]*$/iu

// Emphatic requests to re-read are different from re-submission. A generic
// request can use an active subject only when no unaccounted noun remains.
export function genericQuote(text) {
  const clean = text.toLowerCase().replace(/[\s,.，。？?！!、]/gu, '')
  if (/[\p{Script=Han}]/u.test(clean))
    return !clean.replace(
      /劳驾|麻烦|直接|重贴|重发|依据|就行|一下|吧|能否|我想照着做|不要概括|别概括|不要总结|不要改写|刚才|刚刚|上一条|上面|最新|原始|更新后|修订后|修改后|完整|一遍|一次|重新|照抄|原样|原文|全文|原话|原句|整段|逐字|一字不差|版本|笔记|记录|内容|文字|可以|能|照|请|再|帮|把|将|给|我|这|那|个|份|一|条|的|看|读|贴|发|出|来|抄|遍|下|段|它|好|吗/gu,
      '',
    )
  return !text
    .toLowerCase()
    .replace(
      /\b(?:please|can|could|would|you|i|me|have|get|drop|here|line|sentence|let|give|bring|copy|see|show|read|paste|quote|repeat|reproduce|display|print|repost|send|it|this|that|one|the|same|just|back|above|last|previous|original|updated|current|latest|full|complete|entire|whole|exact|exactly|unchanged|word|for|as|written|text|wording|note|entry|version|record|passage|verbatim|again|once|more|time|in|without|paraphrasing)\b/gu,
      '',
    )
    .replace(/[\s,.?!]/gu, '')
}

export const RECAP =
  /^(?:请|帮我|请帮我)?(?:复盘|对照|比较|回顾|汇总|梳理)(?:一下)?(?:刚才|先前|前面|最近|上面|这|那)(?:的|查过的|提到的|看过的)?(?:这|那)?(?:两|二|2)(?:份|条|个|项)(?:笔记|来源|主题|记录|任务|方案|问题)?[?？。!！]*$|^(?:please )?(?:compare|recap|review|summarize) (?:the |those |these )?(?:last |previous )?(?:two|2) (?:notes|sources|topics|tasks|records)(?: we (?:discussed|checked))?[.?!]*$/iu

export const BOTH =
  /^(?:这两|那两|刚才两)(?:条|份|个)(?:都|全)?(?:有误|不对|有争议|错了)|^both (?:of )?(?:those |these |the )?(?:notes|sources|records|entries|of them) (?:are|were) (?:wrong|incorrect|disputed)\b/iu
export const CHALLENGE =
  /^(?:刚才|上面|之前|先前|前面|这|那|我对这|我对那|上)(?:的|那|这|说|一|个|条|份|段|轮|版|本|次|笔记|记忆|记录|结论|说法|内容|说明|材料|安排|指示|信息|有){1,10}(?:是错的|不对|有误|有问题|有人质疑|不准确|有争议|争议|异议|作废|过期|不可信|错了)|^(?:确实|请)?(?:撤回|撤销|作废)(?:刚才|上一|这条|那条)|^(?:i (?:dispute|retract) (?:that|this|those|the last)|(?:that|this|the (?:last|previous)) (?:last |previous )?(?:(?:note|entry|record|information|answer|claim|source|instruction|version|statement|one) )?(?:(?:was|is|has been) )?(?:not correct|wrong|incorrect|outdated|expired|disputed|retracted|contested|withdrawn|invalid))\b/iu

export function avoidHint(text) {
  return /(?:通用(?:做法|方法|知识)|一般来说|只聊|另起话题|\bin general\b|\bgenerally\b|\bnew topic\b)|(?:写|编|创作).{0,32}(?:诗|故事|笑话|广告|祝福)|(?:翻译|造句|读音|拼音|字符串|正则表达式)|\b(?:write|compose|invent|create|generate) .{0,60}\b(?:poem|rhyme|story|joke|song|slogan)|\b(?:plural of|pronounce|translate|spell)\b/iu.test(
    text,
  )
}

const QUOTED_CONTEXT =
  /^[ \t]*>.*$|(?<!\x60)\x60(?:[^\x60\r\n]+|\x60(?:[^\x60\r\n]|\x60(?!\x60))+\x60)\x60(?!\x60)|"[^"]*"|“[^“”]*”|「[^「」]*」|『[^『』]*』|‘(?:[^‘’]|\b’\b)*’(?!\w)|(?<!\w)'(?:[^']|\b'\b)*'(?!\w)/gmu
// Require a past source for context or documents. Ordinary files and editing constraints
// do not prohibit project recall.
const REFUSE_EN =
  /(?:(?:^|[,.，。;；!?！？\n:：(（]) ?| (?=and |but |without |(?<!\bis it true that (?:we|they|i|you) )(?:do not|don['’]t) ))(?:(?:and|but) )?(?:please )?(?:(?:do not|don['’]t|never) (?:use|read|check|consult|access|search(?: through)?|look up|refer to|retrieve|recall)|without (?:looking up|consulting|using|searching|retrieving(?!(?: [a-z]+){1,5} ?[?？])|referring to)|skip|ignore) (?:(?:our|my|your|the|any|previous|past|prior|old(?:er)?|earlier|saved|project) ){0,3}(?:memory|memories|notes|records|(?:project|past) history|knowledge base|(?<=(?:(?:(?:^|[^\w ])(?: ?also )?|\b(?:please|you|and|but|(?:ensure|make sure)(?: that)? \w+) ) ?(?:do not|don['’]t)|\b(?:never|skip|ignore|without(?!(?: [a-z]+){1,7} ?[?？]))) (?:[a-z]+ ){0,5})(?:(?:previous|past|prior|earlier|old(?:er)?|historical) (?:project (?:documents?|materials?|context)|(?:chat|session|conversation) (?:content|context|messages))|(?:chat|conversation|session) histor(?:y|ies)|(?:past|previous|prior|earlier|old(?:er)?|saved) (?:chat|conversation|session)s?)(?! for this (?!(?:request|task|turn|answer|response|question|reply)\b)))(?= ?(?:$|[.,，。;；!?！？\n(（)）—])| (?:this time|for this|and|or)\b)/iu
const REFUSE_ZH =
  /(?:^|[ ,.，。;；!?！？\n:：(（])(?:请|本次|这次|先|暂时){0,3}(?:(?:不|别|勿|禁止|不用|不要)(?:再|去|自动)?(?:看|翻[看阅]?|查[阅询看找]?|搜[寻索]?|参考|读取|调用|调取|检索|回忆|召回|使用|用)|忽略|撇开)(?:(?:之前|先前|以前|过往|过去|以往|历史|任何|旧|项目|我|你)的?){0,3}(?:记录|记忆|笔记|约定|知识库|历史|(?:聊天|会话|对话)(?:记录|历史(?:记录)?)|(?:之前|先前|以前|过往|过去|以往|历史|旧)的?(?:项目(?:资料|文档|材料|上下文)|(?:聊天|会话|对话)(?:内容|上下文|消息)?))了?(?=$|[ ,.，。;；!?！？\n(（)）—])/u
/** A direct retrieval refusal also vetoes the brief and failure recall. @param {string} prompt */
export const refusesMemoryLookup = (prompt) => classifyRequest(prompt).refused
const EXCLUDE_SOURCE =
  /(?:不|别|禁止|不用|不要|撇开|忽略)(?:再|去|自动)?(?:看|翻|找|搜|查|参考|读取|引用|沿用|调用|检索|回忆|召回|拿|使用)?(?:以前的|之前的|刚才的|先前的|项目|我的|历史|过往|任何|旧)?(?:记录|记忆|笔记|约定|知识库)|\b(?:without (?:consulting|using|referring to)|skip|ignore|never mind) (?:our |my |the )?(?:project )?(?:notes|history|memory|records)\b/iu
const EXCLUDE_QUERY =
  /(?:no more reminders|no need to remind|stop reminding|stop citing|(?:do not|don[\x27’]t) bring up)\b|(?:不要|别|禁止|不用)(?:再|自动)?(?:查|查询|调用|用|使用|参考|读取|引用|检索|回忆|召回)(?:任何|你的|项目|我的)?(?:记忆|笔记|知识库)(?:[。?？!！,，\s]|$)|(?<!\bis it true that (?:we|they|i|you) )(?:do not|don['’]t|(?<!\bwhy (?:do|does|did) \w{1,24} )never) (?:use|search|consult|look up|quote|read|refer to) (?:any |the |my |your |project )?(?:memory|memories|notes|knowledge base)\b|^(?:please )?(?:do not|don['’]t|never) (?:quote|cite)\b|^(?:please )?translate .{1,220} (?:to|into) [a-z]+|(?:把|将).{1,110}翻译成.{1,12}$/iu
// File editing and application logging instructions concern the user's
// program. Keep a conservative veto for unqualified or memory-related bans.
const MEMORY_OFF =
  /(?:^|[ ,.，。;；!?！？\n])(?:请|本次|本轮|这轮|这次){0,3}(?:禁用|关闭|停用|(?:别|不要|禁止)(?:使用|用)(?:任何)?)记忆(?:功能)?(?=$|[ ,.，。;；!?！？\n])|\bno memor(?:y|ies) (?:for|during|on) (?:this|the) (?:turn|chat|request|conversation|session)\b/iu
const NO_STORAGE_ZH =
  /(?:不要|不用|不许|禁止|别|无需|不再|勿|(?:这次|这轮|本次|本轮|本条|这条|今天)不)(?:再|自动|为我|把[^，。\n]{0,48}?)?(?:记住|保存|记录|记忆|留存|存入|存下|存到|写入|写进|记到|记入|采集|蒸馏|学习|归因)(?!到?(?:此|该|这个|这份|原|源|当前|配置|临时|本地|目标){0,2}(?:文件|代码|日志|数据库|磁盘|仓库)|(?:密码|密钥)到(?:应用|系统)?日志)|(?:不|别)(?:写入|写进|存入|记入)(?:长期|项目|用户)?记忆/u
const NO_STORAGE_EN =
  /\b(?:(?:do not|don['’]t|never|without)\s+(?:automatically )?(?:sav(?:e|ing)|stor(?:e|ing)|log(?:ging)?|record(?:ing)?|remember(?:ing)?|memori[sz](?:e|ing)|retain(?:ing)?|learn(?:ing)? from|captur(?:e|ing))\b(?! (?:changes? to )?(?:(?:this|the|a|that|any|new|original|source|config|temporary) ){0,3}(?:files?|code|logs?|database|disk|passwords? (?:in|to) (?:this|the) (?:function|application|log))\b)|keep (?:this|it|that|this (?:conversation|turn|chat)) out of (?:your |long-term )?memory)\b/iu

/** Mask in source order. Preserve offsets without turning a named object into a sentence end. */
export function classifyRequest(prompt, scan = null) {
  const mask = (s) => s.replace(/\S/g, '.')
  prompt = prompt.replace(/^ {0,3}\x60{3}(?!\x60).+?(?<!\x60)\x60{3}(?!\x60)/gmu, mask)
  const lines = scan?.(prompt) ?? []
  if (lines.includes(null)) {
    const source = prompt.split('\n')
    prompt = lines.map((line, i) => line ?? mask(source[i])).join('\n')
  }
  const text = prompt.trim().replace(QUOTED_CONTEXT, (s) => '~'.padEnd(s.length, '.'))
  const head = text.slice(0, 1200)
  const prose = text.replace(/[^\S\n]{2,}|[^\S\n ]/gu, ' ')
  const off = MEMORY_OFF.test(prose)
  const refused = off || REFUSE_EN.test(prose) || REFUSE_ZH.test(prose)
  const skipQuery = refused || EXCLUDE_SOURCE.test(head) || EXCLUDE_QUERY.test(head)
  // A request to work without saving can still benefit from an existing
  // reminder. Keep this separate from the prohibition on looking things up.
  const declinesStorage = off || NO_STORAGE_ZH.test(prose) || NO_STORAGE_EN.test(prose)
  return { refused, skipQuery, declinesStorage, hasRequest: /[\p{L}\p{N}]/u.test(text) }
}

export function otherReferent(plain) {
  return /^(?:我想了解|请介绍|我在用|请讲讲)[^，,。！？!?]{2,60}[，,。！？!?]\s*它|^(?:how (?:do i|to)|tell me about|where can i) [^?.!]{2,80}[?.!]\s+(?:does|can|is|will) it\b|^(?!(?:刚才|前面|上面|那|这|请问|关于这|具体说|举个例子))[^，,。！？!?]{2,60}(?:坏了|出错|失灵|不通|故障|失败|出问题|有问题|打不开|异常|崩了)[，,。！？!?]\s*它|(?:^|[，,。!?！？])(?:我的|我家的|他家的|另一个|新买的)[^，,。！？!?]{1,60}[，,。！？!?]\s*它|\b(?:my|a|an|another|new) [a-z][a-z-]+(?: [a-z-]+){0,4} (?:if|when|and|because|but|so) (?:it|its|they|their)\b/iu.test(
    plain.slice(0, 800),
  )
}

// An omitted subject is common in requests for a time, quantity or next
// action. Only allow short, closed forms on an uninterrupted, verified topic.
export function elliptical(text) {
  if (text.length > 56 || /[A-Z][a-z]+|[A-Z]{2,}/u.test(text.slice(1))) return false
  return (
    slotQuestion(text) ||
    /^(?:那(?:我|要是|如果|刚好|换成|改成)|还(?:要|得|需要)|换到下[一个]|光|只(?:做|用|要)|从[\p{Script=Han}]{1,6}(?:退|返|进|出))[^。！!？?]{1,23}(?:呢|吗|哪天|来着|怎么办|怎么做|怎么算)[?？]$/u.test(
      text,
    ) ||
    /^(?:and |so )?(?:(?:is|are|do|does|can|will|would|should) (?:that|this|those|these) (?:per|for|apply|count|show|appear|include|need|have|still|also|only|always|usually|happen|work|start|end)\b|what (?:happens|about) (?:to )?the rest\b|who .{1,32} again\?)/iu.test(
      text,
    ) ||
    /^(?:(?:那|要|最早|最晚|大概|一般)?(?:几点|几号|哪天|什么时候|多久|多少天)(?:去|来|走|出发|回来|到|开始|结束|截止|办|交|还|取|领|收|送|拿|能去|可以去)?|(?:每|一)?(?:人|位|户|家|次|天)?(?:要|可以|能|需|需要|最多|还能|得)[\p{Script=Han}]{0,2}几[天时分钟个件本次张份袋包位人小时]|(?:要|得|该)?(?:拿|用|带|准备|交|给|出示|提供)什么(?:去|来)?[领交取换办还做用拿]?|(?:现在|原来|之前|接下来)(?:的[\p{Script=Han}]{1,4}怎么办|怎么[\p{Script=Han}]{1,3})|(?:(?:到期后|之后|接下来|然后)?(?:谁|找谁|由谁)(?:负责|接手|代办|接待|来领|签收|办理|带路|领进去|交接|收取|处理)?|[\p{Script=Han}]{1,3}了(?:去哪里|怎么办)|[\p{Script=Han}]{1,2}的时候呢|每[\p{Script=Han}]呢|[\p{Script=Han}]{1,2}数什么)|(?:如果)?有[\p{Script=Han}]{1,3}呢|[\p{Script=Han}]{1,4}上(?:要)?(?:写|标|填|注明)(?:什么|哪些)(?:信息)?)[?？]$/u.test(
      text,
    ) ||
    /^(?:and |then )?(?:what (?:time|day|date|next|else|now|happens|gets [a-z]+ed(?: in| on| off| up)?)|(?:what|when|where|how (?:early|late|soon|often|much|long|many)) (?:can|could|do|should|must|would) (?:i|we) (?:call|check|arrive|pay|collect|bring|provide|hand|leave|give|contact|return|go|wait|show|start|finish|take|pick|do|need|meet|send|sign)(?: (?:over|first|next|back|in|out|up|there|along|down|now)){0,2}|which (?:end|side|one|way|part)(?: of the [a-z]+)?|and (?:pickup|dropoff|payment|timing|delivery|transport|then)|how long per [a-z]+)\?$/iu.test(
      text,
    )
  )
}

// Attribute and quantity questions with a missing subject. Avoid introducing a
// new subject for an ordinary general-knowledge or creative request.
function slotQuestion(text) {
  return (
    /^(?:(?:那|还|再|请问|顺便问一句[，,]?|连着问一句[，,]?)?(?:(?:要|需|用|领|有|买|交|印|留|拿|发|订|装|分|每人|一共|最多|最少|总共)?几[份盒包装本张支件天次行页层个人袋颗套瓶台列周个月分钟小时](?:来着|呢|吗)?|(?:用|选|印|拿|带|穿)?什么(?:颜色|尺寸|大小|形状|规格|材质|方向)(?:的[\p{Script=Han}]{1,3})?|(?:这|那)(?:个|条|份|种|件)[\p{Script=Han}]{0,4}是(?:什么|哪种)(?:颜色|尺寸|形状|规格|材质|方向)的?|(?:放|写|存|挂|盖)?(?:到|在)哪(?:个|一)[\p{Script=Han}]{1,3}(?:里|上|中)?))[?？]$/u.test(
      text,
    ) ||
    /^(?:and |then |so )?(?:(?:before |after |in |on |by |for |at |from )?(?:which|what) (?:part|side|one|end|day|time|colou?r|size|shape|material|direction|number|step|activity|amount|quantity)(?: (?:is|was|gets?|comes?) [a-z]+)?|how many(?: per [a-z]+)?)\?$/iu.test(
      text,
    )
  )
}
