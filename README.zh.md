# dsh-obsidian-mem

> 把每个项目的长期记忆写成 Obsidian 里的纯 Markdown：人可读、可 git、可被任何工具读取。AI 只是写入和维护它的一个适配器。

**Blood 并行预览版 · `V4-blood`**　在 [GitHub Releases](https://github.com/bonerush/dsh-obsidian-mem/releases) 里选择带 `-blood.N` 后缀的 **Pre-release**。DSH 使用附件 `.tgz`，Codex 和 Antigravity 使用附件 `-source.tar.gz`。两个渠道共用插件 ID，请勿同时安装。[最新正式版](https://github.com/bonerush/dsh-obsidian-mem/releases/latest)和插件市场仍指向稳定渠道。

基础版本 `4.1.0` · MIT · Node `>=22.22.2` · DSH `>=0.1.5-rc.2` · 两个运行时依赖（`@deepseek-ai/schemastery`、`yaml`）· Obsidian 可选

**4.0 新功能**　多个目录可以共用一个库，无需逐个创建指针。每个库只要[开启一次统一记忆](#unified-memory-preview)，原项目指针仍然有效。跨项目历史联想单独确认后才会开启。

---

## 它是什么

大多数 "AI 记忆" 是一个你打不开、搬不走、也审不了的存储：上下文被截断、摘要被覆盖、检索结果只有一个分数。这个项目反着做：**记忆的载体是一份普通 Markdown 仓库**。

默认模式使用仓库根目录的 `.obsidian-mem` 指针保存稳定的项目 ID、名称与格式版本，不含本机路径。[统一记忆预览](#unified-memory-preview)支持无指针的新目录。插件把该项目的决定、约定、踩坑、文档、日志与热层写成 vault 里的笔记；DSH 会话自动注入一份带预算的导航简报和少量相关片段，把"记了什么、为什么这样记"放在模型和用户都能读到的地方。关掉插件，vault 仍然可读、可 git、可搜索；换一个 harness，记忆仍然在。

三条链路构成全部行为：

| 链路 | 时机 | 输出 |
|---|---|---|
| 读 | 会话开始与每一轮 | 简报（上限 6,000 码点）+ 每轮召回（≤3 条 / 900 码点）+ 六个显式工具 |
| 写 | 回合结束或工具调用 | 一次无工具调用的蒸馏 → 严格 JSON 校验 → 事务写入 vault → 刷新索引 |
| 审计 | 随时 | 侧边栏面板（概览 / 图谱 / 健康）、诊断事件、可重放的回执 |

它**不是**：一个向量数据库、一个 SaaS、或一个接管你个人知识库的工具。它是"记忆协议 + 三个适配器"（DSH 宿主插件、Codex CLI 的 MCP + hooks 适配器、以及 Antigravity 的多工作区 MCP + 全生命周期 hooks + aux-pane UI sidecar 适配器），三个入口复用同一套 `lib/` 实现。

---

## 和典型记忆方案的区别：六处机制

| 典型做法 | 这个项目怎么做 | 为什么 |
|---|---|---|
| 记忆存在云端或某个黑盒库里 | **vault 是唯一权威**，索引只是 vault 之外的可重建缓存；指针提交进仓库 | 记忆能被人直接读、被 git 版本化、被 grep，也能在插件消失后继续存在 |
| 新信息覆盖/重写旧记忆 | **生命周期**：`supersedes` 链、`contested` 双向挂证据、`assertion: stated/inferred/observed` + `confidence` + `review_after` | 记忆的价值在于可追溯：不删除历史、不悄悄选赢家 |
| 把整个 vault 或摘要塞进上下文 | **导航 + 约束**的预算化注入：简报 6,000 码点、hot 层 9,000、每轮召回 900、摘要 ≤200 | 预算不是事后优化；装不下时给分页入口，让"省略"可审计 |
| 绑定某个聊天工具/插件 API | **协议层 + 适配层**：vault 布局、frontmatter 词表、蒸馏契约跨 harness 稳定 | 换 harness 不丢记忆；DSH 与 Codex 之外还能长出第三个适配器 |
| 直接 `fs.writeFile` 写 Markdown | **事务引擎**：整库锁 → 清单 → 暂存 + fsync → 发布 → 收据；旧版本先入 `_meta/.history` | 崩溃可恢复、并发可检测、人类编辑永不被覆盖 |
| 接一个向量库就宣称"语义记忆" | **三档召回**（强匹配 / 弱匹配 / 弃权）+ 校准门 + 失败回退；融合前先量词法上限 | 弱匹配不静音、不编造；每个阈值都有冻结语料上的测量 |

---

## 这些优势是怎么造出来的

这一节是项目的"做法记录"：每条优势都对应一次测量、一个被否的方案和一个留下的代价。

### 1. 先承认"装不下"，再把注入改成可审计的导航

真实 vault 快照（877 文件 / 1,009,768 B）上，旧版简报把 6,000 码点花到 **5,960**，却只发出 181 个导航单元中的 **37 个（20.4%）**，144 条被省略且无 id、无分页；把所有约定名字列全约 **23,800 码点，是预算的 4 倍**。

改法不是"把预算调大"（12,000/24,000 的方案被否：缓存经济性与 lost-in-the-middle），而是：

- 预算内只放**导航单元**（项目身份、约定预览、最近决策/踩坑、hot 层强约束/进行中）；
- 索引提供 `statusesForPaths` 批量状态，2,000 条约定时 `buildBrief` 必须 <1 s，否则预览不发布；
- 覆盖率记账 `{sections, considered, shown, omitted}` 必须满足恒等式，每页 ≤8,000 码点。

实测结果：简报从 5,960 → **2,135 / 6,000** 码点；内联约定 37/176 → **5/176**（46 条 superseded、31 条 provisional 被排除）；最近 5 条决策/踩坑从 0/5 → **5/5**；分页 176/176 精确；warm 中位 **175.2 → 156.7 ms**。这些是单机描述性数字，不是跨机保证。

### 2. 召回：先量词法天花板，再只加"可测增益"的通道

冻结 200 查询语料（5 类 × 40，Cohen κ=0.893）上，词法基线 pooled P@3 **44.4%（71/160）**，in-gate 精度 20.1%，no-answer FPR 50.0%；失败模式是"候选集为空或错"。

于是加入稠密通道，但融合前先立验收条件：P@3 ≥60%、exact 类不降、没有单类损失 >3pp、provider 关闭时与词法**逐字节一致**。加权 RRF（lexical 1.0 / dense 2.0 / k=60）+ 自适应词法守卫（top1 标题精确命中或 tokenHits ≥8 时保词法序）的结果：

- pooled P@3 **44.4% → 61.25%（98/160）**；exact **96.9 保持**（去掉守卫会掉到 87.5，所以守卫是设计的一部分）；
- paraphrase 53.1 → 84.4，concept 37.5 → 59.4，deictic 18.8 → 43.8，cross-lingual 15.6 → 21.9；
- 生产模型 Qwen3-Embedding-0.6B 上 pooled P@3 **70.6%**，旧门只放行 23.3% → 召回门必须按数据重调，token 下限取 **6**（in-gate 39.8% / FPR 5.0%），弱匹配档落在 **cosine 0.55 + margin 0.02**（真实 promptRecall 重放覆盖率 **142/200 = 71%**）。

被否决的方案也都留了记录：用稠密替换词法（exact P@1 0.531 vs 0.906）；无守卫 RRF；只看混合 rank 过门；线性混合（<53%）；sqlite-vec（1k 向量暴力 <1 ms）。后来还发现两个真实的工程问题：长提示被截断（86/200，P@3 70.6→61.9）→ 稠密查询改用完整文本并限 800 码点；词法查询计划全表扫 bm25（p50 202.5 ms）→ 一元 `+` 前缀 + 固定权重把词法 p50 打到 **22.3 ms**，混合 p50 降到 **121.2 ms**（残余约 99 ms 是一次 loopback embedding 往返）。

明确没测的：线上触发率、900 码点注入预算的真实效果、cross-lingual/deictic 受候选召回限制的部分（gold 不在词法并集中的比例分别是 44% 与 37.5%）。

**追问时怎么接上前文。** 提问里点明笔记标题，且自动召回只引用这一篇时，会话可以在多次追问之间保留来源。例如，切换话题后说“回到第一个问题”可以找回暂时搁置的来源。系统最多保留三个主题，回看距离不超过八个召回轮次。新增状态只保存摘要指纹、标题长度和轮次。定向查找只在本机当前绑定项目内进行，会重新核对来源并检查同名冲突。磁盘上的修订可以替换原摘录。对话中的更正可以中断续接，不会替你修改笔记。短笔记可用足每条 140 个字符的摘录额度。指代含糊、隐式换题或中断较久仍可能漏引或误引。需要明确区分时，请说出完整标题或用 `mem_search`。

**怎样复核。** 说“把原文再贴一遍”能重新获取摘录，说“复盘刚才两条笔记”能把两份来源放在一起。两份摘录必须都通过复核，且能一起放进长度限额。原样重发的问题通常会被去重。明确指出“刚才那条记忆是错的”后，本次会话可以暂时停用有争议的正文及本项目内的同文副本，最多保留八份。正文变化后会重新检查。长期纠错仍需更新原笔记。开启混合检索后，指定返回某个主题时，如果某个近期来源的相似度明显领先，系统会用这个线索帮助识别同义说法。相似的内容也可能指向另一件事，执行前请核对原文。

**自动召回如何取舍。** 当问题中出现可辨认的完整标题时，插件可以直接给出核实过来源的摘录。上轮只给过路径，下轮问得更具体时仍能补上正文。自动候选里，同项目、同类型、同标题且正文一致的副本只占一个位置。正文不同就提示对照原文，先给另一主题留出位置，再补充同名版本。过了 `review_after` 会提醒复查。候选接近且缺少词面支持，或重排结果反对弱匹配时，插件可以保持安静。用 `mem_search` 仍能主动查找，使用 `mem_read` 可核实原文。

**整理如何跟上变化。** 旧向量不能为已修改的文件背书。整理器按日期重算到期提醒，分批检查文件时间与大小，在原有预算内重读变化的文件。启用自动审核时，待审项轮流获得检查机会。缺少用户事件支持的“用户明确要求替换”会降为推断，需要人工判断。免去目录页和自动摘要占用的候选位置，手动搜索仍可查到这些页面。原配置保持不变。向量服务返回 HTTP 504 时，插件会像处理本地超时一样拆小批次重试。单条超时就停止，冷启动可能需要更久。

**默认模式怎样找到相关段落。** 一篇发布笔记可能在开头提到灰度发布，后面才写回滚镜像的保留期限。使用词法引擎搜索当前项目时，如果后面的段落覆盖了提问中更多不同的词，插件可以直接展示这一段。选段范围是已核验正文的前 16,384 个 UTF-16 代码单元。若多个优于原摘录的段落并列第一，在这部分正文中出现次数较少的查询词权重更高。新摘录来自一段连续原文，合并多余空白，最多 120 个码点，且不长于原摘录。采用新摘录前，插件会去掉两端被截断的非中日韩词，再检查一次匹配情况。完整短语命中与定向追问沿用原来的处理方式。摘录可能漏掉限制、例外或数值末尾，执行前请用 `mem_read` 核对原文。

**统一记忆怎样补全自动摘录。** 问“批量上传附件的单个文件大小限制是多少”时，原先的摘录可能在“24”后截断。如果只有一条合格来源，且它就在当前目录，插件可以从同一句补回单位，显示“24 MiB”。插件先按原摘录长度确定入选来源和顺序。补全保留原文，只使用本轮剩余空间，单条补完后最多 120 个码点。原文定位不唯一、检测到冲突值或参数不符、跨目录、跨轮引用或需要警告时沿用原摘录。检查范围限于已核验的短正文，最多 16,384 个 UTF-16 代码单元。这一步在本机运行，无需模型。插件会检查标题与全文中的更正和冲突配置。即使是不相关的否定词或第二个数字，也可能让它放弃补全。重要数值请再对照原文。

**按引文读上下文。** 摘录只说到“松针实验的盲测采用整批留出”，但你还需要下一句的阈值时，可以再调用一次 `mem_read(path=命中路径, view="excerpt", around="松针实验的盲测采用整批留出", maxLines=5, maxChars=1600)`。这一步会多花一次读取的上下文。只需要开头时，直接用 `fromLine=1`。

复制一处唯一的正文，去掉展示时添加的标题和省略号。原始参数最多 512 个码点，去首尾空白并合并连续空白后为 8 至 160 个。大小写和标点要一致。不要同时给 `section` 或 `fromLine`。定位不到、出现多次、笔记解析失败或装不下完整引文时会拒绝。检查返回的哈希、状态和适用范围。旧记录本身不能授权现在的操作。首尾可能是部分行，目录为空，无续页提示。`maxChars` 限制紧凑 JSON，客户端的缩进和协议另计。

**检索会保留什么。** 默认配置下向量服务关闭，项目搜索使用词法引擎。插件先核验候选文件，再为最终返回的结果生成展示文本。对于长笔记，插件可以只保留一小段内部备用摘录，避免结果一直占用整篇正文的内存。自动引用仍按原摘录判断资格和预留空间。若携带备用摘录的结果被改动了来源信息，插件会暂停展示这一批结果。重新搜索即可获取当前版本。

**普通项目模式什么时候会调用向量服务。** 被拒绝的搜索不会启动向量预热。有效搜索即使直接命中标题，也可能在后台准备后续查询所需的片段。搜索范围、笔记类型和历史筛选条件共同决定哪些片段可用。选择所有项目或包含历史会扩大范围。发送新片段和提交重排候选前，插件会再次核验来源。缓存尚未就绪时，首次弱匹配查询仍可能返回词法结果。

离线验证可运行 `node scripts/bench-recall.mjs --lexical`。仅在希望把内置合成文本发给本机 8790 端口的 Qwen 服务时运行 `node scripts/bench-recall.mjs --embed sample.json`。随后用 `node scripts/bench-recall.mjs --replay sample.json [代码目录]` 在不同版本间重放同一批向量。

在源码目录中，用 [LongMemEval-S 原始数据](https://github.com/xiaowu0162/LongMemEval)和一个未占用的输出路径运行 `node scripts/bench-session-retrieval.mjs longmemeval_s_cleaned.json results.json . both`，可以分别检查前五或前十条结果中找到至少一个、找齐全部所需会话的比例。把 `both` 换成 `user` 可以只用用户发言检索。要检查摘录里实际展示了哪些证据，可用 `scripts/bench-evidence.mjs`。这两项检查都不评价模型生成的答案。

### 3. 失败记忆：只从"同轮 3 次硬失败 + 后来的成功/解释"里生长

失败也会被记成记忆，但来源被卡得很死：同一轮里同一工具 **3 次硬失败**才进入候选；归档必须同时引用硬失败、之后同工具的已验证成功、以及用户/最终解释；`assertion: inferred`、`status: provisional`，根因**永不**标 `observed`。不复制工具输出、命令、路径或凭证。

实测：同轮 3 次硬失败后，第 39 个 seq 注入了 **230 码点**的失败召回（<900 上限），8 条验收断言通过；候选停在收件箱（没有用户解释），根因保持未知。工具成功只证明"重试成功"，不被当成根因。

### 4. 习惯学习：把不可靠的信号测死，把"不学"也当成结论

这是仓库里最反直觉的一次证伪。第一版设计从 137 份真实会话日志（40 个根会话、107 个可用轮、178 条用户消息、6 个项目、67.9 天）里提取"工具偏好"，重放后发现 **294 次工具选择中 291 次（99.0%）没有出现在该轮用户消息里**——测到的是 agent 的默认行为；且 205/341（60%）信号只出现在一个项目，是项目属性而非用户习惯。衰减也救不了：67.9 天只有 2.26 个半衰期，而 9 条 `习惯：` 笔记里 **0 条 `observed`**。

修正后的口径：只采信**跨会话复现的用户原话**。12 词持久指令词表里 ≥3 会话的 6 个候选，覆盖了全部 3 条真实跨项目习惯。噪声压测显示一次性提及的误提升率达到 **67%**，而把阈值提到 9 能清零噪声却会丢掉真实的习惯——所以防御从"调阈值"改成**隔离**：候选是 provisional + observed、不进简报，错了只多一条待审阅；75% 误提升上界被写进测试。语义分类器在 24 个标注样本上两次运行检出 7/8、5/8、误报 0/16——只证明方差，不是生产准确率。

### 5. 写安全：事务引擎，而不是直接写文件

所有写路径（六个工具、自动蒸馏、整理提案）共用同一套事务：

1. 按 vault realpath 取整库锁（锁文件在 data root，不在 vault 内），未完成事务清单可恢复；
2. 先写清单，再暂存全部字节并 fsync；
3. 新文件用排他 `link()` 发布，旧文件同目录 rename 替换；改旧文件前把旧字节复制进 `_meta/.history/<txId>/`；
4. 收据记录 txId、session/seq、动作、路径、前后 hash；同一 txId 重放幂等。

边界：人类文件（`trust: owner`、没有插件所有权记录、或上次写入后又被编辑过）**永不被改写**，建议只能进 `收件箱/`；失败回滚只在"当前 hash == 本事务写入的 hash"时允许；崩溃后启动先恢复未完成事务。SIGKILL 探针实测：重启后回执恰好 1 条、无重复笔记 id、dry-run 零 vault 变更；一次性生命周期窗口与"进程退出后 job 仍 pending"等残余边界写进了 CHANGELOG 而不是 README 的"已完成"里。

### 6. 工程门禁：让"没做过"无法写成"已完成"

- 第一次跑 ESLint 就抓到已发布缺陷：`lib/vault.js:504` 引用了一个只被 re-export、从未 import 的 `TransactionError`，短路逻辑让一条注册表事务失败路径抛 `ReferenceError`（自 8c988dd 起、无测试覆盖）。
- `engines.node >=22.22.2` 是实测结论：22.13.0 的 SQLite 3.47.2 **没有 FTS5**；22.22.2 / 25.9.0 有；22.14–22.21 未测。
- `test/architecture.test.js` 检查实际导入图，要求无环且只允许向下层导入，同时检查各模块和整体的行数上限。
- dogfood 真的会证伪 README：12 项清单 10 PASS，其中 F1 证伪了"首次写入自动绑定"的断言 → 新增自动绑定路径与 15 个用例，全套 558/558。
- 每次发布都运行 `npm run check`（lint → format:check → types → prepack → 真实 tarball）。本次 `npm run pack:check` 实测归档包共有 147 个条目，其中 134 个是 `lib/` 下的 JavaScript 模块。

---

## 查看和管理记忆

在 **记忆** 面板里可以核对当前目录、搜索原文和检查索引。**设置** 里可以查看使用的库和插件配置。界面支持中英切换、浅色和深色主题。打开方式见[统一记忆预览](#unified-memory-preview)。

### 统一记忆

- **概览** 显示当前目录和历史联想状态。点数字可查看全部可见笔记、近 7 天更新或继承笔记。可以切换“类型”和“来源”，也可以点“记忆流向”中的色带同时筛选这两项。继承内容包括上级目录的笔记和项目共享规则。近 16 周的更新日历按每条笔记最后更新的日期计数，每条只计一次。点选日期会同步筛选列表和“逐条探索”中的圆点。悬停或用键盘聚焦圆点可预览标题，也可以点“换一条”随机浏览。点击圆点或标题会在当前范围检索。点“查看子目录进展”才会读取已核验的子目录。
- **健康** 显示索引是否就绪、目录识别结果、历史联想状态，以及本次可见笔记中有有效更新日期的比例。点击日期分类可查看对应记录。两页统计都从最近至多 100 个候选中核对权限和原文，可能受响应大小限制。目录或授权变化后，请返回概览刷新。统一模式暂停整项目维护。
- **检索** 默认在当前范围查找，先按状态筛选再分页，包括已采纳的决策和本地提案。选择“全部可见”可以扩大这次查询，仍遵守项目排除和私密规则。展开“匹配依据”可查看标题、词语和原文核验等可用信息。手动检索和自动召回各有用途，手动命中不能预测下一轮是否自动引用。
- **设置** 按功能分组。Codex 独立面板另外提供记忆范围与钩子选项。第一次允许历史联想时全库确认一次。已有指针照常可用。统一模式下 Antigravity 内嵌设置为只读，请在本地设置面板修改。其他操作取决于宿主。

### 旧项目模式和图谱

旧项目模式保留项目级统计、最近 371 天的活动热图、增量与构成图、标签和时间轴。聚焦热图后可用方向键或 Home、End 读数，也可轻点日期。健康页的重新排队、整理热层、发布摘要、批准或拒绝提案仍须先预览再确认。项目未绑定时，手动输入的项目检索仍可回退到全部项目。

图谱与其他页面共用标签和搜索框。中性节点、细连线、焦点颜色和初始缩放参照 [Obsidian 关系图谱](https://obsidian.md/help/plugins/graph)，已在桌面版 1.16.2 核对。拖动画布或按方向键平移，按住 Shift 可加速平移。滚轮或 `+` 和 `-` 可缩放，双击或按 `0` 查看全图。颜色组为空时，点 **颜色组 → 按记忆类型配色** 可恢复五组可编辑的预设。已有的自定义颜色组会保留。

图谱用 D3 布局，Canvas 2D 绘制。窄侧栏里设置面板初始收起，只显示图标。统一模式下核验最近至多 200 个候选，显示可见笔记之间的链接，以及项目索引和目录索引中核验过的链接。目录节点只用通用名称，隐藏目标不会出现在图中。没有可核验链接的笔记仍会单独显示。

### 演化：每一轮都由测量驱动

- 2026-10-27 第一版视觉 "vault ledger" 第二天就被废除：衬线字体强加、Chrome 式 tab、重复的 idle 文案、假时间、自相矛盾的计数；随后是 2026-10-28 的现代重设计（42px 标签条、roving tabIndex、单一状态机、Windows CI + `.gitattributes`）。
- 图表轮次都有像素/字节证据：树图标签预测低估字宽 32–52% → 修复后 659px 下 24/24 个标签有名字（修前 16）；`rx:2` 在拉伸坐标里切出零线缺口；KPI 四格中心从贴左修到 x=93.63；热图固定 53×371 格后 371 天 payload 13,910 B；round5 的 53/53 栅栏检查与 14,138 B 预算余量。
- 图谱先修碰撞：1,236 节点/1,417 边时最小邻居距离中位数 51.85 → 恢复碰撞后 112.07；当晚整体替换为 Obsidian 同款模拟（偏差 0.000），代价是放弃 wasm/SAB 快路径。

### 一次被实测否掉的实验：语义地图

2026-11-03 尝试把 embedding 点云做成 PCA 二维投影，让用户"直观看到混合检索为什么变好"。真实 1,400+ 笔记上的测量：首次 semantic 调用 **1,315 ms**（预算 300 ms）、payload **174,915 B**（预算 48 KB）、PCA `explained` **0.0913**、渲染进程 RSS **1.3 GB / ~50% CPU**。用户在真实桌面试用后要求回退："加入语义本身让记忆搜索的效果变好了，但是可视化我实验了一下没啥必要。"

回退只删可视化（`lib/semantic-map.js`、`lib/recall-trace.js`、`lib/graph-semantic.js` 及对应动作/客户端），**保留**混合检索与同一个提交里的通用标签密度护栏。这是"我们试过、量过、否掉"的例子，不是"没做过的想法"。

### 截图

概览实拍自使用临时示例库的 DSH 侧边栏，图谱使用示例笔记展示共用面板。独立面板使用同一套组件。深色健康页展示可见笔记的日期覆盖情况。

![统一记忆概览，按笔记类型或来源筛选](assets/memory-overview-zh.png)

![统一记忆的健康页与日期覆盖](assets/memory-health-zh.png)

<details>
<summary>展开查看项目模式、检索、设置和图谱</summary>

![项目模式的活动热图和构成图](assets/memory-project-zh.png)

![检索结果与匹配依据](assets/memory-search-zh.png)

![默认设置页只展开记忆库路径、自动召回和自动采集](assets/memory-settings-zh.png)

![示例图谱中高亮的笔记及相邻节点](assets/memory-graph-zh.png)

</details>

---

## 架构：一个协议，三个适配器，一套事务引擎

```mermaid
flowchart TB
  subgraph hosts["宿主：只负责接线"]
    direction LR
    dsh["DSH 宿主<br/>六个 mem_* 工具<br/>会话钩子：简报 / 召回<br/>插件页：面板、图谱、设置"]
    codex["Codex<br/>MCP server、会话钩子、本地面板<br/>复用同一套 lib/ 与 vault"]
    antigravity["Antigravity 插件<br/>多工作区 MCP server<br/>SessionStart / PreInvocation / PostToolUse / Stop<br/>aux-pane Memory sidecar + worker"]
  end

  subgraph libs["lib/：记忆协议的实现（依赖只能向下）"]
    direction TB
    entry["L8-L12 入口与装配<br/>lib/index.js apply：校验配置 -> 建服务 -> 注册工具 / 钩子 / 路由"]
    orch["L5-L7 编排：读链、写链、整理<br/>brief · prompt-recall · capture · distill · curation · hot"]
    domain["L2-L4 领域与策略（与宿主无关）<br/>memory · vault · transaction · pending · search · hybrid-recall · config · index-db"]
    leaf["L0-L1 叶子与单域<br/>fs-atomic · pointer · frontmatter · paths · model-egress · model-transport"]
  end

  vault["Obsidian vault（唯一权威）<br/>Projects/&lt;项目目录&gt;/<br/>Decisions · Conventions · Pitfalls · Docs · Daily · Inbox<br/>_meta/hot.md · user.md<br/>纯 Markdown：人可读、可 git、可搜索"]
  index["索引 / 运行态<br/>$DSH_HOME/data/obsidian-mem/<br/>index 数据库 · pending 队列 · locks · receipts<br/>可重建、可删除（pending 队列除外）"]
  model["模型端点（默认关闭）<br/>distill.transport=http -> OpenAI 兼容 /chat/completions<br/>retrievalProvider + egress=remote<br/>凭据只配环境变量名；缺失不打开 socket；非 2xx 只报状态码"]

  dsh --> entry
  codex --> entry
  antigravity --> entry
  entry --> orch
  orch --> domain
  domain --> leaf
  orch -->|事务写| vault
  domain -->|读缓存| index
  vault -.->|重建| index
  leaf -.->|只有显式配置才出网| model

  classDef authority fill:#fff7ed,stroke:#f59e0b,stroke-width:1.5px
  classDef off fill:#f8fafc,stroke:#cbd5e1,stroke-dasharray:6 5
  classDef band fill:#eef2ff,stroke:#b8c4f0
  class vault authority
  class model off
  class entry,orch,domain,leaf band
```

三句话：

1. **产品是 vault**，不是这个插件：`lib/` 只是把会话、模型与时序翻译成 Markdown 的适配器；索引和缓存都能重建，vault 是唯一权威。
2. **两条可靠链路**：读链在会话开始与每一轮注入预算化导航与少量片段；写链把提交回合放进持久队列，用一次无工具调用的模型调用抽取决策/踩坑/约定，再经事务引擎落盘。
3. **一套实现服务三个入口**：DSH 宿主插件（工具 + 钩子 + 可选 web 路由）、Codex（MCP server、`SessionStart` / `UserPromptSubmit` / `PostToolUse` / `Stop` 钩子与本地回环面板）与 Antigravity（多工作区 MCP + 全生命周期钩子 + 原生 sidecar/应用面板 + 配置继承），没有第二套记忆实现。

### 一次会话里的三次读、一条写链

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant H as DSH 宿主
  participant R as lib 读链
  participant V as Obsidian vault
  participant W as lib 写链
  participant M as 模型端点（默认关闭）
  participant T as 事务引擎

  Note over U,M: 读：会话开始与每一轮
  H->>R: agent/session-start、agent/pre-step
  R->>R: buildBrief 等索引就绪，最多 5 秒
  R->>V: 读 _meta/user.md、hot 层、hub、约定预览、最近 5 条
  R-->>H: 简报 <= 6,000 码点，装不下给 mem_brief 分页
  R->>V: 每轮提示召回，<= 3 条 / 900 码点
  R-->>H: 引用数据 + 来源标记 + 简短片段
  H-->>U: 回合继续（注入失败 fail-open）

  Note over U,M: 写：回合结束之后
  H->>W: session/event -> turn/end
  W->>W: 白名单投影 + 凭证扫描 + 合并空闲窗口
  W->>W: pending 队列：job 先落盘（0600）再推水位
  W->>M: 一次无工具调用（蒸馏，严格 JSON + evidence seq）
  M-->>W: 候选 -> 校验与分流
  W->>T: accepted 需用户确认，否则 provisional
  T->>T: 整库锁 -> 清单 -> 暂存 fsync -> 发布 -> 收据
  T->>V: 写入 Markdown，改旧文件前先存 _meta/.history
  W->>V: index.refresh，索引只是缓存
  Note over W,M: 无路由 / 无绑定 -> deferred；失败 -> 终态保留原始输出
```

| 路径 | 何时 | 预算 / 约束 | 失败方式 |
|---|---|---|---|
| 会话简报 | 会话开始，hot 变化时最多一次 delta | 6,000 码点上限（Tier-2 默认紧凑目标 1,800）；装不下给 `mem_brief` 分页 | fail-open，不阻塞回合 |
| 每轮提示召回 | 每次 `agent/pre-step`，查询取真实用户消息 | ≤3 条、900 码点、摘要 ≤140；ACT-R/FSRS 会话衰减与哈希变更重激活 | 无内容 → 每会话最多一条弃权提示 |
| 六个工具 | 模型主动调用 | 封闭契约：`mem_search / mem_read（view="full"\|"excerpt"） / mem_write / mem_log / mem_brief / mem_admin` | 返回结构化错误，不抛给宿主 |
| 自动蒸馏 | `turn/end` 后进入队列 | 一次无工具调用；strict JSON + evidence seq；maxItems 12 | 无路由 → deferred；失败 → 终态保留原始输出 |
| 事务写入 | 候选通过校验后 | 整库锁、暂存 + fsync、发布、收据 | 冲突 → 保留现状并停止自动写 |

### 硬不变量（节选）

| 不变量 | 为什么 |
|---|---|
| vault 是唯一权威，索引可重建 | 插件消失、索引损坏都不损坏记忆 |
| 所有 vault 写入走事务引擎 | 崩溃可恢复、并发可检测、不覆盖人类编辑 |
| 人类文件零修改 | 插件只能写自己的机器域；建议进 `收件箱/` |
| 只写机器域（决策/约定/踩坑/任务态/文档），不写"关于用户"的洞察 | `_meta/user.md` 归用户；外部材料只链接，不摘要进记忆 |
| 注入是带预算、带来源标记的**引用数据** | 防止 vault 内容被当成指令；超预算给分页而不是截断 |
| turn/end 先落盘再调模型；成功后收据先写再删 job | 至少一次投递；重启不重复调用模型 |
| 网络默认关闭；`egress: remote` 是显式决定 | 端点可以是本机或远端；默认不出网，凭据只以环境变量名出现 |
| 六个工具是模型唯一接口，契约封闭 | 换 harness 不失语义；Codex 与 Antigravity 从同一份 `TOOL_PARAMETERS` 派生 |
| 诊断内容无关、永不抛错 | 可分享给 issue，且不泄露正文/路径/查询/密钥 |
| 架构与文件大小是测试，不是口头约定 | 无环、只向下、同层不互引；变胖要显式决定 |

### 分层

`lib/` 有 134 个 JavaScript 模块。WebAssembly 适配层位于 L0 之下，其余模块按 L0–L12 分层，依赖只能向下。入口与装配（L8–L12）→ 编排与后台任务（L5–L7）→ 领域与策略（L2–L4：memory、vault、transaction、pending、search、hybrid-recall、config、index-db）→ 叶子与单域（L0–L1：fs-atomic、pointer、frontmatter、paths、model-egress、model-transport）。层号与行数预算都由测试读取真实 import 图强制。

### 三个入口

| | DSH 宿主插件 | Codex CLI 适配器 | Antigravity 适配器 |
|---|---|---|---|
| 入口 | Cordis `apply`：工具、会话钩子、web 路由、客户端 bundle | MCP stdio server 与 `SessionStart`、`UserPromptSubmit`、`PostToolUse`、`Stop` 钩子 | 多工作区 MCP server + `hooks.json`（`SessionStart` / `PreInvocation` / `PostToolUse` / `Stop`）+ 原生 UI sidecar |
| 读 | 会话开始/每轮注入简报与召回 | Astra 默认按需查询 MCP，可在工具返回时收到同轮提醒 | 同一 brief、`bindHint`、hot 增量/续页、`weeklyLintHint`、`promptRecall`、`FailureStreak` 与压缩后恢复 |
| 写 | 当前 Agent 主动保存，`turn/end` 后可由会话模型蒸馏 | 当前 Agent 可写入，配置 HTTP 后 `Stop` 可另行采集 | 当前 Agent 可写入，`Stop`（`NO_TOOL_CALL`）可把回合交给已配置的 HTTP 模型 |
| 面板 | 概览 / 图谱 / 健康 / 设置页 | 共用页面组件，通过本地浏览器打开 | Antigravity 面板承载概览 / 图谱 / 检索 / 健康 / 整理审阅与设置（写 `<dataRoot>/antigravity-config.json`，只读继承 DSH YAML） |
| 共享 | vault 协议、事务与锁、检索策略、六个工具 schema、数据根、skill、frontmatter 词表 | 同左 | 同左 |

新装或更新 Codex 插件时，在源码目录依次运行 `npm ci` 和 `node codex/install.mjs`。安装成功后默认在全局 `$CODEX_HOME/AGENTS.md`（通常为 `~/.codex/AGENTS.md`）中维护一段规程。传入 `--no-guide` 可跳过此次写入，`--remove-guide` 可移除未经编辑的规程块。直接执行 `codex plugin add` 只安装插件。新建会话后，`gpt-6.3-astra` 按需使用 MCP。已绑定项目缺少规程时，受信任的启动钩子可补充一次提示。

运行 `node codex/panel.mjs`，在 **设置 → Codex 钩子** 中暂停全部处理程序，或分别控制 SessionStart、UserPromptSubmit、PostToolUse 和 Stop。更新插件后需在宿主中信任新增钩子。开关不影响 MCP、全局指令或宿主信任。后台蒸馏需要启用并信任 Stop、开启采集和配置 HTTP 模型。主动保存与使用反馈无需额外模型。

通过宿主环境变量 `OBSIDIAN_MEM_RECALL_MODE` 可选择 `auto`（默认）、`autonomous`（不自动提供历史）、`assisted`（按宿主支持情况提供提示或失败辅助，无启动简报）或 `automatic`（完整兼容）。其他模型与宿主默认保留原有行为。智能体仍可调用获准的工具。切换这些模式不会修改写入权限和模型配置。独立的固定读取版本和可选的 Codex 预检见源码仓库的[适配器说明](codex/README.md)。

### 存储位置

| 位置 | 内容 | 是否权威 |
|---|---|---|
| 仓库根 `.obsidian-mem` | 四字段指针：`projectId` / `slug` / `displayName` / `schema` | 是（身份） |
| vault（默认 `~/Documents/dsh-memory`） | `Projects/<slug>--<id8>/` 下的 Docs / Decisions / Conventions / Pitfalls / Daily / Inbox，`_meta/`、`Methods/` | **唯一权威** |
| `$DSH_HOME/data/obsidian-mem/` | index、pending、locks、transactions、receipts、diagnostics、会话/路由状态 | 缓存与运行态，可删（pending 队列除外） |
| DSH 会话持久状态 | 已注入/已展示路径、hot 版本 | 不存正文与 prompt |

---

## 快速开始

<a id="requirements"></a>

### 环境要求

| 依赖 | 要求 | 依据 |
|---|---|---|
| Node | `>=22.22.2` | 22.13.0 有 `node:sqlite` 但无 FTS5；22.22.2 与 25.9.0 实测通过；22.14–22.21 未测 |
| DSH | `>=0.1.5-rc.2`（声明在 `engines.dsh`） | 本插件在 0.1.5-rc.2 ~ 0.2.1-rc.5 上验证；已安装的宿主不读该字段，它只是声明 |
| Obsidian | 可选 | vault 是普通目录；不装 Obsidian 也能读写 |
| 系统 | Windows / macOS / Linux | CI 覆盖 Ubuntu 与 Windows；macOS 走同一套便携路径。整理审批的 `O_NOFOLLOW` 保护仅 macOS/Linux，读写不受影响 |

### 五分钟安装

1. **选一个专用 vault 目录**：本地磁盘（iCloud / 云盘路径会被拒绝），不要混入个人知识库。
2. **先在一次性 profile 上验证**：

   ```sh
   export DSH_HOME=$(mktemp -d)
   dsh plugin --profile memcheck add github:bonerush/dsh-obsidian-mem
   dsh --profile memcheck --dump-config | grep -n obsidian-mem
   ```

   期望输出包含 `- id: obsidian-mem` 与 `name: dsh-obsidian-mem`。生产环境建议按 commit 锁定：`...add github:bonerush/dsh-obsidian-mem#<commit>`。

3. **装进实际使用的 profile**：

   ```sh
   dsh plugin --profile web add github:bonerush/dsh-obsidian-mem
   ```

   本地仓库用 `"link:$PWD"` 作为依赖。

4. **完全重启 DSH**（插件只在进程启动时加载），并新建一个会话。
5. **在 Obsidian 中打开 vault 目录**为仓库。插件第一次写入时才创建项目目录；不会改已有笔记或类型注册表，只在自己刚创建的目录里 `git init`（从不提交）。

### 验证是否生效

| 检查 | 期望 |
|---|---|
| 插件已挂载 | 插件列表有 `obsidian-mem` 行 |
| 默认模式下项目已绑定 | 第一次 `mem_write` / `mem_log` 会绑定一个无指针的 Git 仓库；读永远不会自动绑定；非 Git 目录在显式 `mem_admin` 绑定前只读 |
| 简报已注入 | 每会话一次，≤`briefBudgetChars` |
| 默认模式的热层续页 | ≤2 次自动续页，不改变会话生成 |
| 默认模式的约定预览 | 按持久锚点轮换；176 条约定的 vault 能在多次会话里看全 |
| 召回 | 每轮最多 3 条匹配笔记，≤900 码点 |
| 中文检索 | 单字与多字 CJK 查询都能命中 |
| vault 文件 | 是真实可打开的 Markdown，不是数据库导出 |

---

<a id="unified-memory-preview"></a>

## 统一记忆预览

在 Codex 独立面板（`node codex/panel.mjs /工作目录的绝对路径`）的**设置 → 记忆范围 → 统一记忆**中，为已存在的库开启一次即可。现有安装默认关闭。下方的本机命令可管理同一设置。DSH、Codex 和 Antigravity 使用同一用户、数据目录和记忆库时共用选择，无需按目录配置。

| 打开的目录 | 新笔记写到哪里 | 继续工作时能看到什么 |
|---|---|---|
| 已有指针的仓库 | 原项目 ID 和目录 | 原项目资料和当前目录的进度 |
| 新 Git 仓库，包括嵌套在其他项目内的仓库 | 首次获准写入时建立自己的本机项目映射 | 本仓库的进度 |
| 同一仓库的两个目录 | 一个项目，两个独立范围 | 各自的进度和明确适用的项目或上级规则 |
| Git 外且没有继承绑定的普通文件夹 | 同一库的 `Library/Notes/<id>.md` | 本目录进度和适用的上级规则 |

原有 Markdown、链接、收据和指针原地保留。插件不在工作目录新建指针。新 Git 映射依赖本机目录身份，升级时请保留私有数据目录。移动、复制或重新克隆可能需要重新核验，旧指针仍能帮助跨设备识别。如果原本独立的目录后来进入 Git 项目，`mem_admin(action="bind", mode="show")` 可以用 `previousProjectId` 显示核验过的旧 ID。旧笔记留在原处，不按目录名合并身份。

日常检索省略搜索范围。统一模式在本机查找与当前工作相关的依据和共享方法。**历史跨项目联想**按库确认一次，之后可引用已有和未来符合条件的踩坑及已采纳决策，并标明来源。约定、原始日志、私密笔记和待办不进入这类建议。引用的摘录可能随对话发给当前模型。确认联想不会授予新的记录或索引权限。新目录自动记录有独立开关，还要满足宿主的采集设置。原绑定项目保留符合条件的采集。

**已有队列怎样处理**　升级前的会话任务仍认原项目 ID。统一模式只处理原任务的证据，不附带其他范围的新习惯，暂停全项目整理。单独开关联想不影响已获准的记录。更改统一模式、采集许可或项目排除列表，可能让已排队的新版任务保留在本机，并停止自动处理。重新开启采集不会追补已撤回的回合。

- 用户询问子目录进度时使用 `mem_brief(section="workspace")`，只列出已知且能核验的子目录。查看其他项目需要开启跨项目联想。打开父目录不会递归扫描子目录。
- `mem_write` 的 `memoryScope` 可选 `here`（新建默认）、`subtree` 或 `project`（限同一项目）。统一模式下 `memoryShare="private"` 仅本范围可见，`auto` 跟随库设置。
- 关闭联想后仍可按明确请求使用 `project`、`global`、`all` 或直接按路径读取。排除某项目可在统一模式内阻止跨边界读取。这些限制只控制插件的可见性，有文件访问权限的人可以直接阅读 Markdown。
- 统一模式会核对原文。已启用本机向量服务时，默认的混合引擎会沿用它做[语义检索](#optional-local-search-and-feedback)，否则按关键词查询。全库报告和自动整理仍不在这个范围内。维护工具支持查看身份、列出项目、提升为方法和管理热记忆。范围简报按偏移量翻页。Codex 提示钩子可用会话、轮次和目录身份的本机摘要核对工具位置。钩子未执行时，Codex 桌面端可以用[本机会话元数据](codex/README.md)核验同一启动目录的主动读取。当桌面端将该目录指定为唯一工作区根目录，且项目已登记、项目首页核验通过时，也可以写入笔记和日志。自动钩子仍需在 Codex 中受信任。其他仅通过 MCP 接入且不提供根目录的宿主，可能需要为普通文件夹显式指定 `OBSIDIAN_MEM_CWD`。目录缺失或多个根无法区分时可能暂停访问。

```sh
node lib/context-cli.js --vault "/记忆库的绝对路径" enable
node lib/context-cli.js --vault "/记忆库的绝对路径" status
```

决定共享后，在面板确认，或将第二条命令的 `status` 换成 `enable-history --confirm-history`。要停止新联想，使用 `disable-history`，这会保留范围和排除检查。已经发出的摘录无法撤回。加上 `--help` 运行命令可以查看采集和项目排除选项。

**回退前**先停止写入，保留库、队列、收据和本机设置。使用 `disable` 清除统一模式、历史联想和新区域采集许可，笔记和指针原样保留。切换到不认识新配置的旧版本前，从配置中移除 `contextSemantic`、`eventRecall` 和 `recallLearning`，即使值为 `false`。旧客户端和旧模式可以直接读取私密笔记，也不执行项目排除。依赖这些限制时请避免混用。中断的范围任务须留给兼容的工作进程处理，降级前请核对任务状态。

## Agent 主动记忆

Agent 可以自行判断哪些已确认的决策、验证过的踩坑和你明确表达的长期偏好值得保存。无需每次另说“记住这件事”。它会先检查是否已有相同记录。你可以要求本次不使用记忆或不保存。猜测、凭据和临时要求都应跳过。

主动记忆由当前 Agent 调用 `mem_write`，使用 `agent:v1:` 开头的幂等键。该路径不能修改或取代旧笔记，也不会自动绑定旧模式项目。在统一记忆模式下，笔记仅当前区域可见。重试时只有事实和原记录一致才会返回原回执。已排除的项目不会主动保存。设 `autoCapture` 为 `false` 可同时关闭主动保存和后台采集，仍可明确要求工具写入。设 `distill.learnHabits` 为 `false` 可关闭主动保存偏好。实际效果取决于会话模型是否遵循[写入说明](skills/obsidian-mem/references/protocol.md#32-agent-initiated-memory)。无需额外模型服务。

## 配置

### 在插件页修改

**一般不需要改设置。** 使用现有记忆库时，只要核对路径。选择默认目录时，不用填写任何字段。常用设置只显示三项。

| 设置 | 什么时候需要改 |
|---|---|
| 记忆库路径 | 想把笔记放到其他本机文件夹时修改。 |
| 自动召回 | 只想手动查阅时关闭。三个宿主都会停止自动提供简报、按问题查找和工具事件提醒。 |
| 自动采集 | 关闭后，三个宿主都停止主动保存、新的后台采集和使用反馈，仍可明确要求手动写入。 |

修改后点**保存**。模型、检索、预算和单项开关在**高级设置**里。恢复默认会重置整份草稿，保存前不会生效。Codex 的**记忆范围**和 **Codex 钩子**分别管理授权与宿主事件，单独保存。历史跨项目联想、新区域的采集许可和钩子信任都不会自动开启。

<details>
<summary>高级设置、配置文件与默认值</summary>

DSH 插件详情页保存到 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，约 1–2 秒重载。插件启用状态 `enabled` 由宿主页面管理。

- 由 home 层 `$DSH_HOME/cordis.patch.yml` 提供的行会覆盖 profile 行，此时页面只读。
- 补丁层**不深合并**：内联 `config:` 必须写全对象（包括 `distill`）。
- 未知键是加载错误，不是 no-op。

### 关键字段

| 字段 | 默认 | 说明 |
|---|---|---|
| `vaultPath` | `~/Documents/dsh-memory` | 必须是本地磁盘 |
| `initGitOnCreate` | `true` | 只在本插件刚创建的 vault 目录 `git init`，从不提交 |
| `injectBrief` / `bindHint` | `true` | 自动召回总开关与未绑定会话的一次性提示 |
| `briefBudgetChars` / `recallBudgetChars` | `6000` / `900` | 两个独立预算；每轮召回不占简报额度 |
| `failureRecall` | `true` | 允许工具持续失败后查找踩坑经验 |
| `contextSemantic` | `true` | 统一模式下使用已启用的本机向量服务 |
| `eventRecall` | `true` | 用有界的本机事件检索提示文件约定和持续故障 |
| `recallLearning` | `true` | 在有采集许可的当前范围中，记录恢复关联和 Agent 采用声明，排序仅用于打破自动召回的平局 |
| `briefConventionMode` | `summary` | `summary` 给可寻址预览；`flat` 列全部名字（更贵） |
| `hotCapacityChars` / `hotArchiveRatio` | `9000` / `0.67` | hot 层存储上限；超限折叠 `已完成` 为指针行 |
| `autoCapture` / `autoCurate` / `autoReview` | `true` | `autoCurate` 只控制自动整理触发；面板/CLI 仍可用 |
| `captureIdleMs` | `90000` | 空闲窗口内合并连续回合为一个 distill job |
| `retrievalEngine` | `hybrid` | `lexical` / `sparse` / `hybrid`；`hybrid` 在 provider 未配置时自动退回词法并记录原因 |
| `retrievalProvider` | `enabled:false`、`egress:loopback` | `enabled` 后按 `egress`（loopback / remote）、`apiStyle`（embed / openai）、`endpoint`、`model`、`dimensions`、`timeoutMs`、`rerank` 配置 |
| `retrievalProvider.apiKeyEnv` | `""` | **环境变量名**，不是密钥；请求前才读取，缺失 → `provider-credential` 且不打开 socket |
| `distill.transport` | `host` | `host` 用宿主 llm（endpoint 必须为空）；`http` 由插件直接调 OpenAI 兼容 `/chat/completions`（Codex / Antigravity / TUI / CLI 也能蒸馏） |
| `distill.provider` / `distill.model` | 均留空 | DSH 优先沿用发起任务的当前会话模型。成对指定可覆盖默认选择，HTTP 必须指定两项 |
| `distill.reasoningEffort` | `auto` | DSH 确认模型支持后使用 `low`，能力未知时沿用服务默认值。`inherit` 不传参数。可手动指定 `low`、`medium` 或 `high`，HTTP 仅对手动档发送 `reasoning_effort` |
| `distill.egress` / `endpoint` / `apiStyle` / `apiKeyEnv` | `loopback` / `""` / `openai-chat` / `""` | 与检索同一套 egress 规则；`http` 必须给 endpoint，`host` 禁止给 |
| `distill.maxItems` / `minConfidence` | `12` / `0.75` | 超过上限整批拒绝；低于置信度进 Inbox |
| `distill.maxInputChars` / `maxOutputTokens` / `timeoutMs` / `maxRetries` | `24000` / `4000` / `60000` / `3` | 失败是终态并保留原始输出，可显式重试 |
| `distill.dryRun` | `false` | 只写 run 回执，不写 vault；第一次接远端建议先用它 |
| `indexBackend` | `auto` | `auto` 在 FTS5 不可用时退回 scan 并报告；`sqlite` 会显式失败 |
| `ignoreGlobs` | `[]` | 只支持 `*` / `**` / `?` 与路径字符；绝对路径、`..`、否定、花括号/字符类会被拒绝 |

整理提案的批准路径：面板"健康 → 待审阅"、终端 `dsh-obsidian-mem-review --vault <path> <id>`、或有界自动复核。自动整理**不得**静默合并/归档/supersede/删除源笔记。

</details>

<a id="optional-local-search-and-feedback"></a>

### 自动检索与反馈

事件提醒、本机语义检索和 使用反馈在条件满足时自动生效。已有配置写明的 `false` 会保留，包括旧版曾保存的默认值。可以在**高级设置 → 召回与上下文**或**检索**中单独调整。没有向量或蒸馏服务时，关键词检索、事件提醒和获准的反馈仍能工作。

**升级提示。** 如果已经启用了本机向量服务并使用混合检索，统一模式也会开始使用该服务，可能发送当前区域的私密片段。若只想在普通项目中使用向量，请将 `contextSemantic` 设为 `false`。没有启用服务时，插件不会探测或启动模型。

**哪些内容会进入向量服务。** 统一模式还需要 `retrievalEngine=hybrid`，提供商已启用且出站方式为 `loopback`。服务将收到查询和获准的本区、个人区域或同项目上级片段，可能包括本区私密笔记。向量请求和插件直接发送的 HTTP 蒸馏请求访问 `127.0.0.1` 或 `[::1]` 时绕过 Node 的环境代理。请使用可信服务。插件无法控制该服务怎样保存请求。共享方法、跨项目参考及明确指定的 `global` 和 `all` 仍走词法检索。统一模式跳过图扩展和重排。任何进入对话的引用或提示也可能随聊天内容发给会话模型。

先核对当前 Markdown，再复用相符的整篇和分段向量。升级后的首次完整扫描会刷新派生链接和标签。旧章节向量若无法确认输入来源，会按需重算，有效的整篇向量仍可复用。统一模式每次检索最多准备 16 个不同的缺失片段，超时拆批可能重试。首次使用大库时可能需要多次查询。在可见范围内的对照还不完整或服务不可用时，只返回同范围的词法结果。进程内每个检索实例可短暂复用最多 32 个查询向量，60 秒过期，不把查询缓存写入磁盘。

**什么时候提醒。** `eventRecall` 需要开启插件和 `injectBrief`，且宿主允许自动查找。确认单文件改动后，可以按有辨识度的文件名寻找本地约定。不会从 shell 文本猜测修改。故障提示还需要 `failureRecall`，限同一工具、目标和已识别故障连续失败三次。普通读取不查询。每个用户回合的事件最多查三次，空结果也计入。最多追加一条 200 个 Unicode 码点以内的提醒，与用户问题共用三条和默认 900 码点的预算。简报另计。用户禁查、证据不足或显式强制 `autonomous` 时不提醒。关闭 `eventRecall` 恢复原有的失败提示路径。

- DSH 在下一个允许的步骤投递。恢复会话时，最多在最近 256 个事件内检查上一完整回合里本插件的同文提醒。快照缺失或已压缩时仍可能重复。
- Antigravity 在 `PostToolUse` 仅保留短期线索，已校验的文件名可能暂存在其中。`PreInvocation` 再核对范围和来源。
- Codex 需要启用并信任 `UserPromptSubmit` 和 `PostToolUse`。在已核实的根回合里，Bash 或单文件 `apply_patch` 可在当前回合追加提醒。Astra 默认按需查阅，仍支持这条事件路径。在允许按问题自动检索的模式下，明确说“继续”也可接续同一目录上一完整回合的未解决故障。

**两种证据分开统计。** 开启插件、自动召回、`autoCapture` 和 `recallLearning`，且当前范围允许采集时，健康页可显示本地反馈。只检索、读到或看到路径不会提高权重。反馈无需再调用模型。

- **故障恢复。** DSH 和 Codex 需要事件与故障提醒。唯一适用的本地踩坑摘录已送达，之后同一操作重试成功，回合正常结束，才有机会计入关联。Codex 还需要可信的 `Stop` 和宿主完成记录。缺少完整内层参数的嵌套命令、可能有多项来源的恢复只记入歧义统计，不参与排序。Antigravity 暂无等价的完成证据。时间先后不能证明提醒导致了成功。
- **实际采用。** 当前 Agent 可在本轮用 `mem_admin(action="feedback", used=[useRef])` 一次报告 1 到 8 个确实影响执行的依据。`mem_read` 可为有效本地决策、约定或用户明确自述的习惯返回 `useRef`。手写 `_meta/user.md` 的 `useRefs` 按正文行号对应完整可见列表项，只计数，不改变顺序。关闭 `distill.learnHabits` 后不学习偏好。声明只代表 Agent 自述，不能替用户审批或确认。宿主身份不明、凭证超时、原文变更或权限撤回均跳过。

恢复关联的权重为 1，采用声明为 0.5。只有当前范围内、同类型、状态和证据分数相同的自动候选可以调整顺序。同一会话对同一版本最多加一次。加成最高 3，每 30 天减半，180 天后失效。修订后的内容不继承旧加成。显式搜索顺序和原文不变。每个范围最多保留 256 个版本的私有摘要。防重记录大小固定，碰撞或写锁繁忙可能漏计。只关闭事件提示时，已有的同分加成仍可用。关闭学习或采集即停止自动读写。

在插件目录使用相同的本地账户和 `DSH_HOME` 查看统计。第二条命令清除指定范围的统计，不删除笔记。两个路径均用绝对路径，省略工作目录时默认使用当前目录。

```sh
node lib/recall-learning-cli.js status "/记忆库路径" "/工作目录"
node lib/recall-learning-cli.js clear "/记忆库路径" "/工作目录"
```

`authorized` 表示命令能否核验当前范围和采集许可。`exposures` 统计符合条件的投递，`ambiguousRecoveries` 统计有歧义的恢复，`associations` 统计已计入的恢复关联。`declarations` 是 `decisions`、`conventions`、`preferences` 三项采用次数之和。`versions` 统计未过期的排序记录。清除保留空记录，防止旧结果补写。

源码检出目录中可运行 `node scripts/bench-memory-feedback.mjs` 做离线合成验证。安装 Codex CLI 后，`node scripts/check-codex-feedback.mjs` 可在临时配置中用本机脚本响应核验实际事件和 MCP 反馈。详见[方案](docs/superpowers/specs/2027-01-01-realtime-memory-feedback-design.md)、[实施计划](docs/superpowers/plans/2027-01-01-realtime-memory-feedback-implementation.md)和[验证记录](docs/realtime-feedback-validation.md)。

---

## 隐私边界

前四项描述后台采集和蒸馏。宿主放入对话的提示可随请求进入会话模型。向量服务的单独数据边界见[自动检索与反馈](#optional-local-search-and-feedback)。

- **发送前先落盘**：whitelist 投影（真实用户消息、最终回复、工具名 + 成败、有界文件路径）先在 `$DSH_HOME/data/obsidian-mem/pending/` 以 0700/0600 落盘，再调用模型；原始会话记录不进 vault。
- **不发送**：插件注入、推理块、原始工具输出、工具参数、子 agent 转录、凭证文件、环境变量。
- **凭证擦洗**：确定性扫描会**整条跳过**看起来像凭证的消息并记录；不是穷举，未识别的秘密仍可能到达模型。
- **模型选择**。DSH 记录发起回合的模型，供后台蒸馏使用。整理与复查优先用当前会话，仅在没有会话时才可能使用同项目保存的有效路由。显式配置始终优先。缺少可用路由时推迟处理。Codex 和 Antigravity 默认由当前 Agent 通过工具保存和反馈，后台蒸馏需单独配置 HTTP。不会用模型名称冒充对话权限。向量和可选重排仍按独立检索配置运行。
- **出网**：`egress: loopback` 只接受字面 `127.0.0.1` / `::1`；`remote` 是显式决定，会在检索诊断里记录。端点拒绝内嵌凭证、query、fragment；从不跟随重定向；非 2xx 只报状态码，不回显上游正文；密钥经 `redactSecret` 从错误/诊断/日志中清除。
- **面板**：只读基线；只有五个 preview → confirm 写操作能写；loopback / same-origin 栅栏（含 `dsh-app://` 代理）。

---

<a id="honest-limits"></a>

## 诚实边界

以下边界都是设计的一部分，写出来是为了让启用写入前能判断：

- 索引只是缓存，vault 才是事实来源；索引可删、可重建，但 data root 里的 pending 队列不能随便删。
- vault 必须在本地磁盘：iCloud / CloudStorage 会被拒绝（无数据占位符读取不安全，同步客户端可能把占位符误读成删除）；已知边界只声明 macOS 的两个根，未知 provider 会暂停并报告。
- Obsidian 的 `.obsidian/types.json` 属性注册表**无法离线读取**：预检只能看到笔记字节里的类型，最多读前 64 KiB，并报告上限。
- 日期永远不来自 mtime/ctime/birthtime；索引只用 mtime+size 作为过期提示。
- 硬链接/bind mount 不可见，`lstat` 与 `open` 之间存在 TOCTOU 窗口；事务用排他创建、替换前校验 hash、修改前快照、冲突时停止来自动兜底。威胁模型是单用户本地，不是多租户沙箱。
- 语义检索受候选召回限制：cross-lingual 与 deictic 类别的 gold 不一定在词法并集里；`sparse` 找不到索引从未匹配到的同义词；900 码点注入路径尚未在真实会话中测量。混合召回的线上触发率、near-miss 频率、弱匹配阈值在其他模型上的适用性都未验证。
- 回执是"已投递"的观察，不等同于"模型已注意"；面板写操作是 preview-confirmed，不是两阶段提交（60 秒内重放可用）；跨进程锁是全仓库最少测试的部分。
- 未验证清单的唯一权威位置是 `CHANGELOG.md`（1.0.0 的 *Known limitations and remaining risks* + 每个 Unreleased 条目）。README 不重复、也不穷尽它们。

---

## 故障恢复

| 症状 | 先看 / 处理 |
|---|---|
| `vault-cloud-managed` | vault 在云盘路径；换到本地磁盘 |
| 文件被系统 offload | 该文件的更新暂停，不会被写成空；恢复到本地后重试 |
| bootstrap 时报属性类型冲突 | 插件不会改笔记 frontmatter；按提示修属性或换目录 |
| 写入冲突 / generated block hash 冲突 | 保留现状、停止自动写；手工合并后重试 |
| 检索 not-ready | `mem_admin` 的 index status / rebuild；vault 不动 |
| job failed | `mem_admin` jobs + retry；`too-many-items` 是终态但保留原始输出，提高 `maxItems` 后重试不会重新调模型 |
| job deferred | 无路由 / 无绑定 / 校验拒绝；每个空闲窗口重试 |
| 崩溃后 | 启动时先恢复未完成事务；锁文件损坏可手删单个锁；死锁持有者按 pid 自动回收 |
| hot-over-capacity | `mem_admin` hot status → hot compact；仍满则提高 `hotCapacityChars` |
| 仓库拒绝写入 | remote 不匹配 / projectId 冲突 / worktree 兄弟目录：`mem_admin` bind show / retain / fork；插件从不自动改指针 |
| 普通目录只读 | `mem_admin` bind local |
| 记忆静默缺失 | 用 `mem_admin` 的 bind show 查看当前目录和原因。默认模式的首次写入可绑定 Git 仓库。统一模式请检查范围和库设置 |
| 整理提案一直待审 | 设计如此；`dsh-obsidian-mem-review --vault <path> <id>` 或面板"健康 → 待审阅" |
| 简报像是旧的 | 客户端缓存；下一次完整扫描重建 |

---

## 开发与发布

`V4-blood` 分支通过 WebAssembly 在进程内运行 [Blood](https://github.com/anomalyco/blood) 核心，负责六个工具的调用计划、主动写入校验、笔记路由和链接、Markdown 分节、摘录、排序、证据筛选、追问定位、热记忆、简报组装、采集判断、记忆整理和投递回执。JavaScript 连接宿主、文件事务、SQLite、模型服务和原有侧栏。安装时直接使用随包模块，无需编译器、额外进程或新的运行时依赖。

修改核心时安装 Blood 0.0.27 和 `wasm-ld`，也可以用 `BLOOD_WASM_LD` 指定链接器。运行 `npm run blood:build` 和 `npm run blood:check`。本地历史包含 V4 的 `803c401` 和 `b9242db` 时，可用 `npm run blood:parity` 对照 4.1.0 的行为与新版 V4 的共用图谱界面。源码中的 `blood/README.md` 提供开发指南。源码、`blood/build.json` 与 `lib/blood.wasm` 一起提交。常规打包检查只核对模块与源码摘要，不重新构建。Blood 编译器尚处于早期预览阶段，升级工具链时需要重新验证兼容性。

```sh
npm ci                  # 按 lockfile 安装
npm test                # 临时 DSH_HOME + node --test test/*.test.js
npm run check           # lint → format:check → types → prepack（套件 + pack 契约）→ pack:check（真实 tarball）
npm run prepack         # 只读：套件 + 包契约，不构建、不启动 Obsidian
```

- `npm run types` 是**逐文件棘轮**：只有 `tsconfig.json` 登记且带 `// @ts-check` 的文件被检查，`test/repo-hygiene.test.js` 保证两个列表一致。
- 导入关系须遵守 `test/architecture.test.js` 中的 L0–L12 分层约束。变更单文件或整体行数上限时需复核。
- 发布 Blood 预览版需要在 `origin/V4-blood` 最新提交上新建并推送 `v4.次版本.修订号-blood.序号` 格式的标签。例如 `v4.2.0-blood.1` 表示 4.2.0 的第一个预览版。普通分支推送只运行检查。检查通过后，CI 将预览版本号写入临时副本的清单，发布两份归档和 SHA-256 校验值。GitHub 自动生成的源码下载保留基础版本号。发版步骤见仓库里的 `blood/README.md`。
- 正式版从 `main` 发布，使用 Git 标签和 GitHub Release，无需 `npm publish`。`release.yml` 先跑 `npm run check`，问远端"这个版本是否已有 tag"；没有就 bootstrap 打 tag、发 Release（tarball `dsh-obsidian-mem-<version>.tgz`）；有则拒绝没有真实 Unreleased 条目的 lib/ 变更，自动 bump 补丁并移动 CHANGELOG。自 1.0.0 起，六个工具名/参数、vault 协议与配置键是 SemVer 兼容承诺。
- README 双语对等：`README.md` 与 `README.zh.md` 同一次改动一起改，然后 `git hash-object README.md README.zh.md` 回填 `README.i18n.yaml`。

---

## 许可证

MIT。图谱 worker 内打包的 D3 模块（`d3-force` / `d3-quadtree` / `d3-dispatch` / `d3-timer`）为 ISC，许可声明收集在 `lib/graph-worker.LICENSE`；力导向参数移植自 Obsidian 1.14.4 的 D3 fallback，出处与测量见 `docs/obsidian-graph-source.md`。

## 更多文档

- [`docs/guide/`](docs/guide/README.md)：一小时项目指南（概念、架构、会话、存储、可靠性、排障、Codex）
- [`antigravity/README.md`](antigravity/README.md)：Antigravity 适配器总览、DSH 配置继承与本地安装（`node antigravity/prepare.mjs --install`）
- [`docs/p0-compatibility.md`](docs/p0-compatibility.md)：宿主事实测量（会话、事件、`ctx.llm`、注入时序）
- [`CHANGELOG.md`](CHANGELOG.md)：每个版本的能力与未验证清单
- [`docs/dogfood-results.md`](docs/dogfood-results.md)、[`docs/smoke-results.md`](docs/smoke-results.md)：端到端运行记录
