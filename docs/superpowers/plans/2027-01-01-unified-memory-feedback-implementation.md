# V4-blood 统一检索与记忆反馈实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标** — 用可重复的证据检索、事件提示和恢复观测，减少漏查与重复提醒，同时维持项目隔离。

以下代码片段说明要验证的行为。可执行的测试、验证命令和运行结果见[验证记录](../../unified-memory-feedback-validation.md)。

**架构** — 宿主将请求转换为可核验范围，统一检索器处理同一授权视图。工具事件与用户问题共用预算。反馈模块只在受支持的证据上累积有限排序权重。任务 1–2 是检索，3 是宿主，4 是反馈，5 是集成验收。

**技术栈** — Node ESM, SQLite FTS5, Blood WASM, node:test.

**设计** — [docs/superpowers/specs/2027-01-01-unified-memory-feedback-design.md](../specs/2027-01-01-unified-memory-feedback-design.md)

## 实施顺序与约束

| 顺序 | 交付 | 前置条件与回退办法 |
|---|---|---|
| 1 | 共用执行器、按范围复用编码和旧向量修复 | 不增加开关。旧索引可从 Markdown 重建。 |
| 2、2a、2b | 统一语义、并发合并、弱提示复核 | 依赖 1。关闭 `contextSemantic` 后统一检索回到本机词法。 |
| 3、3a | 三宿主事件合并、投递预算与会话恢复去重 | 依赖 1 的本机通道。关闭 `eventRecall`，保留既有 `failureRecall` 行为。 |
| 4 | 使用观测、衰减、查看与清除 | 依赖 3 的已投递记录。关闭 `recallLearning` 停止加分与使用历史加成。 |
| 5 | 集成测量和发布前复核 | 在真实用户数据之外运行。任何越界或无法核实的权限均阻止上线。 |

- 以 V4-blood / ae9063e 为基线。保持 Node >=22.22.2、ESM、两个运行时依赖和现有六个工具。保留双语设置与文档约束、现有权限、热层、事务和回滚契约。不得直接修改用户配置或真实知识库。
- 按后续极简配置要求，contextSemantic、eventRecall、recallLearning 缺省时跟随已有能力生效，显式 false 继续有效。仅本机统一语义，拒绝自动召回时不发请求。自动事件与用户提示共用配置预算，默认 900 码点、至多 3 条，事件额外提示至多 1 条、200 码点。长期学习还要求 autoCapture，按范围和版本隔离。
- 测试使用临时 DSH_HOME、模拟材料和真实调用边界，日志不含用户内容。新行为先失败再实现并重测。新增模块需同步层表、尺寸预算、类型检查清单，Blood 0.0.27 改动必须有原生测试与可复现 WASM。无额外运行时依赖。
- 在同一小分支按序执行。任务报告记下实际红绿命令、输出、风险。各任务提交由主控汇总全量检查后处理，工作者不自行提交、切换分支、合并或推送。保留原有未跟踪 .agents/。

---

### Task 1: 按范围执行检索与查询缓存

让 `searchNotes` 和 `searchContext` 经过同一个执行入口。先保持两种模式的既有行为，再引入新通道。

**涉及文件** — lib/search.js, lib/context-search.js, lib/hybrid-recall.js, lib/services.js, lib/index-db.js, lib/query-cache.js（新增）, test/architecture.test.js, tsconfig.json。验证文件为 test/retrieval-execution.test.js test/hybrid-recall.test.js test/hybrid-search.test.js test/context-search.test.js test/architecture.test.js.

**接口** — `lib/search.js` 导出 `executeSearch(index, request)`，只接收已解析范围的请求。`searchNotes` 处理传统范围，`searchContext` 构造各个来源的筛选条件，两者共用 `index.search`、稀疏和混合检索分派。`createHybridRecall.rank(input, source)` 兼容原调用。内部符号 `LOCAL_LOOKUP` 在服务层限定本机词法查询。普通模式限绑定项目，统一模式限当前区域。公开工具不能传入这个符号。

- [x] 初始红灯。把以下验收断言放入真实临时夹具，运行本任务命令，预期失败原因是相同的混合查询连续编码两次，未复用查询向量。

```js
const first = await searchNotes(index, options)
const second = await searchNotes(index, options)
assert.deepEqual(second.map(x => x.path), first.map(x => x.path))
assert.equal(queryRequests.length, 1)
```

```sh
tmp=$(mktemp -d)
DSH_HOME="$tmp" node --test test/retrieval-execution.test.js test/hybrid-recall.test.js test/hybrid-search.test.js test/context-search.test.js test/architecture.test.js
```

- [x] 在已有边界实现最小变化。用临时索引和确定性提供商测试实际读取。缓存键包含编码后的精确输入、提供商、项目绑定、范围、区域及策略代次。只在内存保留成功的查询向量，容量 32，期限 60 秒。同键并发请求共用一次编码，独立取消，关闭后清理。每次核对当前版本。先查路径和哈希，只为缺失的片段或有限的重排候选加载正文。验证单篇旧向量补齐、缓存范围变化、取消、缺失来源和服务降级。保留稀疏检索、结果元数据、精确命中保护和原有焦点逻辑。

```js
const request = {query, filters, limit, signal, focusBody, engine, hybrid, context, denseQuery}
return executeSearch(index, request)
```

- [x] 同一命令复测应通过。运行 npm run types，涉及 Blood 时运行 npm run blood:build 与 npm run blood:check。按文件运行 ESLint 和 Prettier。确保任何新模块符合架构与打包要求。
- [x] 复查差异并交付报告。建议本地提交名 `refactor(search): share query execution and reuse scoped encodings`，主控负责提交。

### Task 2: 统一模式的本机语义检索

在不扩大用户授权的前提下，向共用检索器提供可选的本机语义候选。

**涉及文件** — lib/config.js, lib/services.js, lib/context-search.js, lib/search.js, lib/hybrid-recall.js, lib/embedding-store.js, lib/index-db.js, lib/scoped-retrieval.js（新增）, lib/client.js, blood/context.blood, blood/*_tests.blood, blood/build.json, lib/blood.wasm, tsconfig.json, test/architecture.test.js, test/config.test.js。验证文件为 test/context-hybrid.test.js test/context-search.test.js test/context-panel.test.js test/hybrid-recall.test.js test/config.test.js test/architecture.test.js.

**接口** — `contextSemantic` 初版默认为 `false`，任务 6 改为 `true`。由服务内部传递可信的 `selection`、`check`、`policy` 和 `dataRoot`，由 `createScopedRetrieval` 适配本机向量。`searchContext` 不传向量能力时继续使用词法。保留六个公开工具。

- [x] 初始红灯。把以下验收断言放入真实临时夹具，运行本任务命令，预期失败原因是只有语义相似、没有足够共同词项的本地候选无法被找回。

```js
const hits = await services.search({query: '如何重建坏掉的搜索加速表'}, undefined, exec)
assert.equal(hits[0]?.id, authorizedLocalId)
assert.ok(hits[0].scoreSignals.includes('source-verified'))
assert.ok(hits[0].scoreSignals.includes('context:here'))
```

```sh
tmp=$(mktemp -d)
DSH_HOME="$tmp" node --test test/context-hybrid.test.js test/context-search.test.js test/context-panel.test.js test/hybrid-recall.test.js test/config.test.js test/architecture.test.js
```

- [x] 在已有边界实现最小变化。通过实际服务和回环 HTTP 接收端检查两个已登记项目、私密邻区、继承、个人范围、显式查询、排除和历史参考。先核验当前 Markdown，再使用同版本的文档和章节向量。查询前、片段发送和重试前、模型返回后及结果输出前分别核对适用的权限。禁止统一链路启动全库预热、跨区图扩展、重排或远端请求。核验原文、解析后的标签与别名，以及实际拼接出的输入。全局和跨项目来源维持词法。明确标题和原文优先，弱证据不得变成自动正文。授权失败停止，提供商出错退回同范围词法。测试冷启动、并发取消、来源被修改、提案和权限撤回。设置页新增开关，保留已有交互和样式。

```js
const allowSemantic = config.contextSemantic === true && config.retrievalEngine === 'hybrid'
  && config.retrievalProvider?.enabled === true && config.retrievalProvider.egress === 'loopback'
  && !args[LOCAL_LOOKUP]
```

- [x] 同一命令复测应通过。运行 npm run types，涉及 Blood 时运行 npm run blood:build 与 npm run blood:check。按文件运行 ESLint 和 Prettier。确保任何新模块符合架构与打包要求。
- [x] 复查差异并交付报告。建议本地提交名 `feat(search): support opt-in local semantic recall in verified areas`，主控负责提交。

### Task 2a: 降低大库检索延迟，合并并发缓存增量

2027-01-01 实测补项。1,000 条合成笔记，500 条私密邻区干扰项，单次热查询 1,018 次读取，4 次额外工作区认证。21 次重复测量中位数约 216 ms。临时副本的两项对照分别减少约一半文件读取和两次重复核验，8 次中位数约 136 ms。独立缓存句柄并行准备两个范围时，晚返回者会覆盖先返回者的更新。原始 Markdown 不受影响。

**涉及文件** — lib/scoped-retrieval.js, lib/context-index.js, lib/context-search.js, lib/embedding-store.js, lib/index-db.js, lib/private-state.js, lib/delivery-state.js, lib/hybrid-recall.js, lib/services.js, lib/query-cache.js, test/context-hybrid.test.js, test/embedding-store.test.js, test/retrieval-execution.test.js, test/architecture.test.js, 按需补充已有测试.

**接口** — 保留任务 1、2 的所有接口和授权范围。独立请求与策略代次之间不缓存请求授权。默认配置无变更。

- [x] 先写失败测试。两个独立 openEmbeddingStore 同目标，A 与 B 分别更新不同区域，A 的请求先发后回，最终重开后两个区域的向量和章节均存在。再测同路径新版本、旧响应、同时首次保存和完整库存剪枝。检查命中项的读取量、重复 ID、项目内私密笔记、显式范围和授权撤销。
- [x] 复用区域 SQL 索引，保守地排除明显隐藏的邻区。遇到重复 note ID 不能依赖不唯一的派生字段误删合法候选，仍须核对当前 Markdown。减少同一请求内重复的昂贵工作区解析，保留每次发送、重试、模型返回、源材料复核和服务返回的必要校验。用已读的当前请求视图做内部初筛。只允许按已验证的字节哈希复用有界、非正文的元数据。不得用时间戳、大小或旧目录授权代替原文校验。
- [x] 用最短的本机互斥区合并存储差异。不得持锁等待网络、覆盖其他范围或把局部库存当成全库清单。优先复用现有私有锁语义，必要时下移到 lib/private-state.js 并保持已有导出和报错契约。锁忙和存储不可用不应阻止范围内的词法结果。避免引入新依赖和定期清理任务。
- [x] 在临时 DSH_HOME 下执行 `node --test test/{context-hybrid,context-search,embedding-store,scoped-warm,retrieval-execution,hybrid-recall,delivery-state,architecture}.test.js`、`npm run types` 和变更文件 lint/format。主控用相同语料重测耗时和质量，报告误差与残余限制。

### Task 2b: 避免把同一段词组当成多份证据

补充实验：每条笔记分别配一个可回答的问题和一个同主题但缺少答案的问题。12 个后者在词法、初始混合方案下分别触发 3、9 次提醒，新增 6 次都是弱提示。中文连续字对的命中数量容易把同一个主题词误算成多项证据。对照通用的候选规则后，只在新引入的统一模式弱提示上加一个检查。本文的 0.70 是合成数据上的初始工作点，须在独立题目复核，不能解释为概率。

**涉及文件** — lib/context-rank.js, lib/recall-evidence.js, lib/prompt-recall.js, lib/context-search.js, lib/scoped-retrieval.js, lib/recall-cues.js, test/context-hybrid.test.js, test/prompt-recall.test.js, test/architecture.test.js. 若涉及 Blood，同步更新 blood/evidence.blood, blood/evidence_tests.blood, blood/build.json, lib/blood.wasm. 不增加配置、提供商调用或持久化字段。

- [x] 在真实 promptRecall 上增加失败测试。例：当前笔记仅写到“温室试验下一步调整灯架。”，提问“温室试验的样本编号是什么？”只有一个连续词组命中，其余细节未见于证据。原先中等相似度会触发路径提示。保留独立证据、纯语义高分、真实续接、具名标题、普通项目模式的正例。
- [x] 优先复用已有的 indexText、无信息词过滤和进度识别。仅在自动召回准备投递一条弱提示时检查最终胜出项。对来自 context:here/ancestor、相似度低于 0.70 的候选，若有效命中全在一个连续片段，且至少两项实质内容没匹配，连续命中多个词项或笔记本身只在讲待办，跳过这次提示。显式问进度时不因待办词而抑制。无命中的纯语义改写沿用原有弱门槛。不可用第二名替补，不改已有强证据、显式查询、其他来源或默认词法，不在各项目配置规则。
- [x] 在临时 DSH_HOME 运行 `node --test test/{context-hybrid,context-search,prompt-recall,architecture}.test.js`（按实际测试文件）与类型、lint、格式、如有 Blood 改动则附构建和可复现性检查。主控以固定主测试、扩展集和额外合成问题量化收益与损失，若无整体收益则不合入此附加检查。

### Task 3: 事件过滤、跨宿主预算与投递

在已验证的宿主事件边界投递少量本地提醒。工具事件不需要模型。

**涉及文件** — lib/event-recall.js（新增）, lib/session-planner.js, lib/hooks.js, lib/index.js, lib/failure-streak.js, lib/prompt-recall.js, lib/recall-state.js, lib/config.js, lib/client.js, antigravity/hooks.mjs, antigravity/session-store.mjs, codex/prompt-submit.mjs, codex/rollout.mjs, blood/session.blood, blood/lib.blood, blood/*_tests.blood, blood/build.json, lib/blood.wasm, tsconfig.json, test/architecture.test.js, test/config.test.js。验证文件为 test/event-recall.test.js test/failure-streak.test.js test/config.test.js test/architecture.test.js.

**接口** — `eventRecall` 初版默认为 `false`，任务 6 改为 `true`。通过 `LOCAL_LOOKUP` 强制本机查询。`lib/event-recall.js` 维护有限的会话事件状态。任务 4 通过私有接口接收已投递故障提醒的工具、顺序、版本、证据等级和确认过的后续结果。对外输出不含这些私有字段。

- [x] 初始红灯。把以下验收断言放入真实临时夹具，运行本任务命令，预期失败原因是结构化修改没有触发提醒，重复失败又发起了额外查询。

```js
assert.equal(replay.readOnly100.queries, 0)
assert.equal(replay.sameSubject100.queries, 1)
assert.ok(replay.sameSubject100.extraChars <= 200)
assert.ok(replay.mixed.promptChars + replay.mixed.extraChars <= 900)
```

```sh
tmp=$(mktemp -d)
DSH_HOME="$tmp" node --test test/event-recall.test.js test/failure-streak.test.js test/config.test.js test/architecture.test.js
```

- [x] 在已有边界实现最小变化。按真实用户输入重置预算，共用既有 900 码点和 3 条上限。事件每轮至多查 3 次，只追加 1 条、最多 200 码点。沿用 `failureRecall` 的独立拒绝。对拒绝、停用、自主模式、噪声和缺乏确定来源的输入静默。只接受已成功的单文件结构化修改和经分类的连续错误。禁止猜测 shell 修改与发送原始日志。检索前合并重复和落空事件。换区、换题、取消或恢复后丢弃过时线索。验证 DSH 下一次 pre-step、Antigravity 两个进程间的 PostToolUse 与 PreInvocation、Codex 在可信根会话中明确继续上一轮故障。核对同一命令的重复记录。覆盖真实文件参数 `file_path` 和 Codex 本机文件 URL。

```js
const remaining = Math.min(200, config.recallBudgetChars - state.spent)
if (remaining >= 90 && state.delivered < 3 && state.lookups < 3) {
  const local = { ...args, [LOCAL_LOOKUP]: true, automaticRecall: true }
  return search(local, signal, exec)
}
```

- [x] 同一命令复测应通过。运行 npm run types，涉及 Blood 时运行 npm run blood:build 与 npm run blood:check。按文件运行 ESLint 和 Prettier。确保任何新模块符合架构与打包要求。
- [x] 复查差异并交付报告。建议本地提交名 `feat(recall): coalesce tool evidence and bound delivery per user turn`，主控负责提交。

### Task 3a: DSH 恢复会话时避免重复投递

2027-01-01 实测补项。真实 DSH 0.4.0-rc.2 的无界面进程以 `--session-id` 恢复后，上一轮已发出的同一条 108 码点提醒仍在请求内，重现故障会展示两份。会话提供已有的 `snapshotEvents(from, to)`，不必创建新的持久化记录。

**涉及文件** — lib/hooks.js, lib/event-recall.js（按需）, test/event-recall.test.js。保持原有模块上限，集中在一个小的判断。只比较上一个已完成回合仍在有效历史内的插件事件。只在已有真实事件候选后查看当前会话至多 256 条结构化事件。不得读取用户文字或工具结果来推断采纳，不从旧事件创建投递、权限或强化证据。

- [x] 先用复用同一会话历史、重建插件状态的注册边界写失败测试。相同故障和相同消息不重复展示，不创建曝光和恢复证据。其他来源、修订文字、新会话、压缩后的历史不抑制。普通读取、拒绝和关闭时不增加历史读取。
- [x] 在最终投递前比较插件来源、事件类型和完整内容。使用当前根会话的有界快照，无新增模型请求、磁盘状态和公有接口，不延长历史影响时间。无可靠记录时沿用本轮原有判断。
- [x] 用临时 `DSH_HOME` 运行 `node --test test/event-recall.test.js test/hooks.test.js test/context-session.test.js test/architecture.test.js`，复测类型、格式和静态检查。主控再用真实宿主分进程复现。
- [x] 复审并记录脚本、指标和限制。建议本地提交名 `fix(recall): skip duplicate hints when DSH restores a turn`，主控负责提交。

### Task 4: 可追溯的使用观测、强化和失效

为确认过的结果建立可查看、可清除、会过期的本地关联。

**涉及文件** — lib/recall-learning.js（新增）, lib/recall-feedback.js（按需新增）, lib/hooks.js, lib/services.js, lib/index.js, lib/event-recall.js, lib/session-planner.js, lib/prompt-recall.js, lib/recall-state.js, lib/client.js, lib/config.js, lib/debug.js, lib/diagnostic-codec.js, antigravity/hooks.mjs, antigravity/session-store.mjs, codex/prompt-submit.mjs, blood/session.blood, blood/lib.blood, blood/*_tests.blood, blood/build.json, lib/blood.wasm, tsconfig.json, test/architecture.test.js, test/config.test.js。验证文件为 test/recall-learning.test.js test/event-recall.test.js test/config.test.js test/architecture.test.js.

**接口** — `recallLearning` 初版默认为 `false`，任务 6 改为 `true`。继续要求 `autoCapture` 和适用的采集授权。使用任务 3 的投递与恢复证据，只有当前范围和版本能读取排序加成。通过现有安全入口或本机命令提供聚合状态与清除功能。纯衰减运算交给 Blood，持久化仍在宿主私有数据目录。

- [x] 初始红灯。把以下验收断言放入真实临时夹具，运行本任务命令，预期失败原因是还没有按版本计数、衰减和只在相同证据下打破平局的持久关联。

```js
assert.equal(scoreAt(0), 1)
assert.equal(scoreAt(30), 0.5)
assert.equal(scoreAt(180), 0)
assert.equal(scoreAfterOrdinaryRead, 0)
```

```sh
tmp=$(mktemp -d)
DSH_HOME="$tmp" node --test test/recall-learning.test.js test/event-recall.test.js test/config.test.js test/architecture.test.js
```

- [x] 在已有边界实现最小变化。必须通过真实钩子完成一次唯一、本地、强证据的踩坑投递和同一操作重试成功。工具名相同、命令不同，只有路径提示，成功对象不同，范围切换或来源不唯一都不单篇记分。区分展示、查阅、无法区分的恢复和单篇可核验事件。统计不保存原始输入、路径或会话标识。同一会话和同一版本最多贡献一次。每范围 256 条，加成上限 3，半衰期 30 天，180 天到期。对正常检索和统一模式分别验证。在其他条件相等时才改变自动排序，保护手动结果、准确标题、来源、状态和版本。用假时钟验证。损坏、锁忙或禁用时主任务继续。

```js
const decay = elapsedDays >= 180 ? 0 : strength * 2 ** (-elapsedDays / 30)
const updated = confirmed && !duplicate ? Math.min(3, decay + 1) : decay
```

- [x] 同一命令复测应通过。运行 npm run types，涉及 Blood 时运行 npm run blood:build 与 npm run blood:check。按文件运行 ESLint 和 Prettier。确保任何新模块符合架构与打包要求。
- [x] 复查差异并交付报告。建议本地提交名 `feat(memory): learn from verified recovery and expire bounded local evidence`，主控负责提交。

### Task 5: 跨宿主验收与可重复的性能评估

用可重复运行的合成工作区验证各模块协作，测量正常请求、噪声、冷启动和权限变化的成本。

**涉及文件** — scripts/bench-memory-feedback.mjs（新增）, scripts/bench-context-semantic.mjs, scripts/bench-feedback-fixtures.mjs, test/fixtures/context-scope/feedback.json, scripts/check-blood-parity.mjs, test/memory-feedback.test.js（新增）, test/architecture.test.js（如检查清单需要）。验证文件为 test/memory-feedback.test.js test/context-hybrid.test.js test/event-recall.test.js test/recall-learning.test.js test/architecture.test.js.

**接口** — `node scripts/bench-memory-feedback.mjs` 输出包含检索、投递、隐私约束和耗时的 JSON。默认采用离线替身。本机 Qwen 验证只处理合成输入，必须显式选择并限定到 `127.0.0.1:8790`。

- [x] 初始红灯。把以下验收断言放入真实临时夹具，运行本任务命令，预期失败原因是缺少贯穿三个功能的合成验收和可复现测量。

```js
assert.equal(report.privacy.unexpected, 0)
assert.equal(report.noise.queries, 0)
assert.ok(report.repeated.queries <= 1)
assert.ok(report.repeated.extraChars <= 200)
```

```sh
tmp=$(mktemp -d)
DSH_HOME="$tmp" node --test test/memory-feedback.test.js test/context-hybrid.test.js test/event-recall.test.js test/recall-learning.test.js test/architecture.test.js
```

- [x] 在已有边界实现最小变化。从真实服务和宿主钩子取数。至少包含两个项目、得分更高的私密干扰笔记、改写、精确、冷暖查询和无答案案例。分别统计 P50、P95、样本数量、拒绝和未知结果。核验返回来源及实际提供商输入。回放 100 次普通读取和 100 次同类工具操作。不得依赖忽略目录里的脚本，不把合成指标当成通用能力排名。

```js
const started = performance.now()
const hits = await services.search({ query }, signal, exec)
samples.push(performance.now() - started)
```

- [x] 同一命令复测应通过。运行 npm run types，涉及 Blood 时运行 npm run blood:build 与 npm run blood:check。按文件运行 ESLint 和 Prettier。确保任何新模块符合架构与打包要求。
- [x] 复查差异并交付报告。建议本地提交名 `test(memory): measure scoped retrieval and event effectiveness on isolated fixtures`，主控负责提交。

- [x] 在与 V4 比较界面时，保留原有的文件、样式和交互对照。仅允许三项新增设置的路径、标签和说明。可选本机 Qwen 试验须显式开启，与默认离线命令分开。用原仓库的固定题集分别比较手动检索和自动召回。

- [x] 实测补项。修复 Node 开启环境代理时本机检索和直接 HTTP 蒸馏可能经代理转发的问题。涉及 lib/model-egress.js、lib/model-transport.js、lib/retrieval-provider.js 与相应测试。只对经端点校验的回环字面地址使用单次直连，保留非回环的远端设置。用临时接收端、拒绝转发的临时代理和合成数据复核，要求代理收到 0 个本机请求。

### 集成复审与兼容性

- [x] 普通项目和统一记忆共用同一版本的实际 Markdown。跨项目重号后，正文向量保留，旧分段需要证明构建版本。覆盖从 `ae9063e` 直接升级、重开和冲突的图关系。验证 `test/context-hybrid.test.js`、`test/embedding-store.test.js` 与 `test/scoped-warm.test.js`。
- [x] 先比较完整向量集合的最优两项，再截断供展示的列表。测试前 8 条与前 9 条的选择是否一致，确保不能仅由裁掉次强候选创造明显领先。
- [x] 用相同的 DSH 与 Antigravity 接口重放晚到消息、缺口、已撤销的非同分材料、矛盾重试，以及内容相同的真实新回合。把交替输入和工具步骤间隔纳入回归。延迟到达的记录只用于核对已见用户回合。明确取消或事件不全时不新增证据。
- [x] 以临时工作区替换本机项目登记、Git 目录或索引父目录许可。重新核对 `lib/context-identity.js`、`lib/context-map.js` 和 `lib/context-capture.js` 的授权条件。撤销等待中的记分，不改变 Markdown。

### Task 6: 默认启用可用能力，日常只显示三项

`cb42e09` 后续修订。无需增加配置键，无需为旧用户迁移配置文件。

- [x] 在标准 Schema 测试省略与显式关闭。移除检索、事件夹具和集成评测预填的新开关，并让词法参照显式关闭统一向量。确认原代码无法通过新增断言。
- [x] 更新 `lib/config.js`。沿用本机提供商、自动查找和采集许可的独立门槛。在 Codex 与 Antigravity 停止关闭自动召回后的按问题查找，保留主动工具和原有采集流程。
- [x] 共用表单保留记忆库路径、自动召回和自动采集，高级项按类别折叠。Codex 分开显示记忆范围与钩子状态。比对保存前后的完整值，复核无关选项、用户拒绝和只读模式。
- [x] 复测三宿主、离线和回环模型。用临时目录在 Chromium 检查两种语言、三种宽度、键盘、校验、保存和授权确认。更新双语说明及截图，保留设置区域以外的 V4 界面对照。

## 发布前检查

- [x] 主控更新 README.md 与 README.zh.md，运行 `git hash-object README.md README.zh.md` 并同步 README.i18n.yaml。补 CHANGELOG.md Unreleased、docs/p0-compatibility.md 的新增测试记录及 docs/unified-memory-feedback-validation.md，保留真实验证边界。
- [x] 核对 `npm run check`、`npm run blood:check`、`npm run blood:parity`、`git diff --check`、`npm pack --ignore-scripts --dry-run --json`、`node scripts/verify-tarball.mjs` 与 `npm run check:fast` 真实结果。记录剩余风险与回退方式。分支仅在本地保留，等待用户决定是否合入。
