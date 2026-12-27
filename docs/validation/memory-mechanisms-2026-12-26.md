# 智能体如何从长期记忆里找到可核对的原文

2026-12-26 · dsh-obsidian-mem 3.3.0 · 筛选记录与工程判断

最值得先做的是缩小“已找到文件”和“看得到证据”之间的差距。原版在 LoCoMo 前三组对话 382 个可计分问题中，显式搜索前三条里有 297 题命中正确笔记，按每条前 120 码点检查，只有 30 题摘录触及标注话轮。自动引用触及 18 题。这里的分母包括没有触发的查询。开发集用于选方向，和盲留验收分开。

## 文献如何改变设计

| 观察 | 对这个插件的判断 | 如何推翻 |
| --- | --- | --- |
| 人的记忆提取依赖线索的辨别性。[关联记忆实验](https://pubmed.ncbi.nlm.nih.gov/27831714/)和[重叠事件研究](https://www.nature.com/articles/s41467-026-68473-6)提示，多个相似事件需要保留细节。 | 在已验证笔记内部找一个连续区间。先比较不同查询词的覆盖，再问靠得近是否有额外帮助。 | 相同语料、相同路径和等长摘录下，若第二项对第一项没有稳定增益，就不为邻近性增加复杂度。 |
| [互补学习系统](https://doi.org/10.1016/j.tics.2016.05.004)区分快速保留经历和整合结构。[事件边界研究](https://doi.org/10.1038/s41593-022-01020-w)也观察到错误记忆中的重现。 | 保留 Markdown 与现有审核流程。把检索结果放回原文核对，避免用重写的摘要代替原始证据。 | 若改写只提高表面匹配却引入无来源陈述，就不应自动发布。这里没有测试脑机制。 |
| [EviCover](https://arxiv.org/abs/2611.10170)追踪支持话轮在流水线中的流失。[针对查询生成片段的反证](https://arxiv.org/abs/2612.33889)指出替代整页可能丢失回答依据。 | 测量路径、触及一处、覆盖整组、中文完整答案与原文位置。仍保留打开源笔记的路径。 | 如果只见片段指标上升，而完整证据丢失更多，不能把它归结为理解能力提高。 |
| [SodaMem](https://arxiv.org/abs/2608.08055)、[LEDGER](https://arxiv.org/abs/2611.20927)强调时间与来源。[MemoryArena](https://arxiv.org/abs/2602.16313)检验有依赖的任务。 | 继续排除已失效、冲突和用户质疑过的来源，不借改摘录之机放宽触发。 | 如果误引、冲突、隐私边界或真实任务表现退化，即使检索指标提高也要停下来检查。 |

## 代码与已有能力

以版本分支 `c60095d` 为准。显式搜索通过 `lib/search.js:294` 进入 `lib/index-db.js:1152`。索引先从 FTS5 取候选，再由 `verifyCandidate` 在 `lib/index-db.js:1494` 对源文件及变更重新核验。原版 `buildSnippet` 在 `lib/index-db.js:1621` 依次尝试整句及查询词，首次出现就截取附近字符，常被开场白吸走。`lib/search.js:341` 和 `lib/recall-cues.js:182` 已有部分追问的密集窗口机制，但初次提问没有普遍使用。`lib/prompt-recall.js:64` 与 `lib/recall-evidence.js` 还会检查门槛、最近引用、冲突、撤回与字符预算。只改摘录必须连这些依赖一起验证。

`lib/hybrid-search.js:138`、`lib/hybrid-recall.js:235` 和 `lib/graph-ppr.js:80` 已支持混合召回和图传播。可考虑的后续实验包括跨来源最小证据集合、有效时间和过期版本、具备删除传播语义的整理、对误触发的单独校准。每一项都改变候选或写入路径。它们不宜与本轮的同路径选段混在一个因果解释里。

## 检索范围与证据强度

于 2026-12-26 搜索 arXiv、ACL Anthology、PMLR、PubMed 和 Europe PMC，结合论文原页、数据仓库及官方文档核对。检索词覆盖 agent memory、long-term conversational memory、memory consolidation、cue overload、event segmentation、pattern separation、evidence loss、query-biased snippet、passage proximity、abstention 和 coding agents。优先采用有明确对照、公开数据或可复核机制的工作，同时保留否定结果。以下是定向综述，未按系统评价协议穷尽所有结果。标为 arXiv 的行按预印本证据使用，未假定同行评审状态。阅读范围以摘要、实验设计与相关段落为主。末列是对本项目的解读，工程推断还需要单独实验。

| 年份 | 论文与来源 | 与此处有关的发现或限制 |
| --- | --- | --- |
| 1998 | [Advantages of Query Biased Summaries in Information Retrieval](https://marksanderson.org/publication/1998-01-01-Advantages-of-Query-Biased-Summaries-in-Information-Retrieval) · SIGIR | 给查询制作相关摘要的经典先例。阅读者判断相关性的收益不直接等于智能体完成任务的收益。 |
| 2000 | [Relevance ranking for one to three term queries](https://www.sciencedirect.com/science/article/abs/pii/S0306457399000175) · Information Processing & Management | 不同词覆盖加覆盖密度是已有检索思路。短查询的实验结果无法直接迁移到长对话。 |
| 2007 | [An exploration of proximity measures in information retrieval](https://experts.illinois.edu/en/publications/an-exploration-of-proximity-measures-in-information-retrieval/) · SIGIR | 词距是可测试的排序信号。这里限定为同一笔记内部选段。 |
| 2024 | [Evaluating Very Long-Term Conversational Memory of LLM Agents](https://aclanthology.org/2024.acl-long.747/) · ACL | 长对话、多轮和跨事件问题，提供话轮证据标注。对话由人机协作构建，不能当成真实用户日志。 |
| 2025 | [LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory](https://arxiv.org/abs/2410.10813) · ICLR | 区分索引、检索、阅读，覆盖跨会话、更新、时序和拒答。可测试从命中文件到可读证据的落差。 |
| 2026 | [LazyMem: Retrieve Broadly, Construct Selectively for Efficient Long-Term Agent Memory](https://arxiv.org/abs/2607.22690) · arXiv | 先宽检索再有选择地构造上下文，依赖受训模型。借鉴分阶段思路，避免新增模型调用。 |
| 2026 | [When Does Selection Replace Extraction? A Pre-Registered Test of Agent Memory with a Typed Decision Model](https://arxiv.org/abs/2609.34227) · arXiv | 预注册比较发现预算会改变选取和抽取的相对优势，重排也可能伤及拒答。等预算并单列负例。 |
| 2026 | [Where Did the Evidence Go? Diagnosing Proof-Set Loss in Long-Term Conversational Memory](https://arxiv.org/abs/2611.10170) · arXiv | 跟踪支持话轮从召回到最终上下文的流失。更多支持话轮尚未证实可提高最终答案正确率。 |
| 2026 | [SodaMem: Evidence-Grounded Temporal Graph Memory for LLM Agents](https://arxiv.org/abs/2608.08055) · arXiv | 区分提及时间、事件发生时间、有效期和来源。应在真实变更回放与删除测试后再考虑自动更新事实。 |
| 2026 | [FluctlightDB: A Memory Model of Data for AI Agents](https://arxiv.org/abs/2608.12365) · arXiv | 把线索、写入和来源视作一个系统。关注候选池很大时的口径差异。 |
| 2016 | [Aging and memory as discrimination: Influences of encoding specificity, cue overload, and prior knowledge](https://pubmed.ncbi.nlm.nih.gov/27831714/) · Psychology and Aging | 人类关联记忆实验区分匹配和辨别。重复线索会造成竞争，因此需测试密集但无关的干扰段。 |
| 2008 | [Pattern separation in the human hippocampal CA3 and dentate gyrus](https://pubmed.ncbi.nlm.nih.gov/18356518/) · Science | 高分辨率 fMRI 中 CA3/齿状回的反应符合模式分离倾向。成像结果不足以指定字符距离公式。 |
| 2026 | [Episodic events are flexibly encoded in both integrated and separated neural representations](https://www.nature.com/articles/s41467-026-68473-6) · Nature Communications | 重叠事件的表征相似性和差异性分别对应推理与细节回忆。分开评估触及一处和覆盖整组证据。 |
| 2025 | [From RAG to Memory: Non-Parametric Continual Learning for Large Language Models](https://proceedings.mlr.press/v267/gutierrez25a.html) · ICML | 图与段落协同支持非参数记忆。已有个性化 PageRank，新增跨笔记边需另测错误传播。 |
| 2025 | [RAGGED: Towards Informed Design of Scalable and Stable RAG Systems](https://proceedings.mlr.press/v267/hsia25a.html) · ICML | 检索器与读者的组合会改变结果。分别报告路径、片段和最终任务。 |
| 2025 | [LaRA: Benchmarking Retrieval-Augmented Generation and Long-Context LLMs – No Silver Bullet for LC or RAG Routing](https://proceedings.mlr.press/v267/li25dv.html) · ICML | 长上下文与检索各有适用条件。保持相同窗口，杜绝直接比对不同预算榜单。 |
| 2024 | [Repoformer: Selective Retrieval for Repository-Level Code Completion](https://proceedings.mlr.press/v235/wu24a.html) · ICML | 代码检索需要判断何时有帮助。区分原本正确却被改坏的实例和新救回的实例。 |
| 2022 | [Neurons detect cognitive boundaries to structure episodic memories in humans](https://doi.org/10.1038/s41593-022-01020-w) · Nature neuroscience | 人类颞叶神经元对认知边界有反应。边界后的状态也会在错误记忆中重现，来源核验必须独立保留。 |
| 2016 | [What Learning Systems do Intelligent Agents Need? Complementary Learning Systems Theory Updated](https://doi.org/10.1016/j.tics.2016.05.004) · Trends in cognitive sciences | 互补学习系统的理论更新强调快速情节存储与整合、重放。保留原文并单独审核派生摘要有工程价值，自动改写需另做实验。 |
| 2017 | [Using Self-Generated Cues to Facilitate Recall: A Narrative Review](https://doi.org/10.3389/fpsyg.2017.01830) · Frontiers in psychology | 自生成线索综述强调重建上下文并考虑线索特异性。支持复用用户措辞，不能把模型转述当成用户确认。 |
| 2023 | [Neural temporal context reinstatement of event structure during memory recall](https://doi.org/10.1037/xge0001354) · Journal of experimental psychology. General | 事件结构影响提取顺序，时间上下文可再现。后续问题应检查指称和话题切换。 |
| 2026 | [Cortical reinstatement of causally related events sparks narrative insights by updating neural representation patterns](https://doi.org/10.1038/s41467-026-73914-3) · Nature communications | 人类在叙事理解中会重现因果相关经历。值得研究如何选取有因果依据的多个来源，不能凭同词出现虚构因果。 |
| 2026 | [Do RAG pipelines benefit from query-biased snippets?](https://arxiv.org/abs/2612.33889) · arXiv | 在两个开放域问答任务上，查询相关片段没有持续胜过整页。窄预算下的收益不能解释为压缩优于全文。 |
| 2026 | [LeanMem: Simple and Efficient Long-Term Memory for LLM Agents](https://arxiv.org/abs/2608.03463) · arXiv | 分开处理档案、事件与原始记录，按需要组织证据。插件已有多类记忆，暂不改变其写入语义。 |
| 2026 | [LEDGER: Auditable Agent Memory Under Change](https://arxiv.org/abs/2611.20927) · arXiv | 以显式规则裁决来源和有效期，并测试删除。应把删除后仍能检索到的残留独立列为失败。 |
| 2026 | [MEMOIR: A Training-Free Memory Lifecycle for Long-Horizon LLM Agents](https://arxiv.org/abs/2611.07631) · arXiv | 合并前核验证据、使用后回估重要性。若把曝光次数直接当效用，容易自我强化。 |
| 2026 | [VibeMemBench: Evaluating Memory Systems for Coding Agents on Real Repository Coding Tasks](https://arxiv.org/abs/2609.23570) · arXiv | 在仓库任务上，有帮助的历史经验与系统真正能提供的经验之间仍有差距。必须区分检索和代码通过率。 |
| 2026 | [MemoryArena: Benchmarking Agent Memory in Interdependent Multi-Session Agentic Tasks](https://arxiv.org/abs/2602.16313) · arXiv | 跨会话任务要求以前的动作影响后续决策。常规长对话高分并不能保证迁移。 |
| 2026 | [AMA-Bench: Evaluating Long-Horizon Memory for Agentic Applications](https://arxiv.org/abs/2602.22769) · arXiv | 强调智能体与环境交互轨迹及因果信息。后续测量可把构建失败、修复、验证串成任务。 |
| 2026 | [LongMemEval-V2: Evaluating Long-Term Agent Memory Toward Experienced Colleagues](https://arxiv.org/abs/2605.12493) · arXiv | 把工作流、动态状态和错误前提纳入评测。可作为开发者工具的后续任务设计依据。 |
| 2026 | [Long-Term Agent Memory through Complementary Curation and Consolidation](https://arxiv.org/abs/2610.39790) · arXiv | 情节记录和关系记忆互补的方案。成本、误合并与可回滚性需要独立测量。 |
| 2026 | [When Stored Evidence Stops Being Usable: Scale-Conditioned Evaluation of Agent Memory](https://arxiv.org/abs/2605.07313) · arXiv | 在增加无关历史时固定证据，观察系统随规模变化的失效。避免只在少量短笔记上验收。 |
| 2025 | [A-MEM: Agentic Memory for LLM Agents](https://arxiv.org/abs/2502.12110) · arXiv | 动态建联与记忆演化。自动链接影响面大，不把该功能混入摘录实验。 |
| 2025 | [Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory](https://arxiv.org/abs/2504.19413) · arXiv | 抽取、合并、检索和图扩展等不同环节应分别验证。不同回答模型或评审协议下的数字不直接可比。 |

另见 [SQLite FTS5 的 snippet 文档](https://sqlite.org/fts5.html#the_snippet_function) 和[中文抽取式阅读理解 CMRC 2018](https://aclanthology.org/D19-1600/)。FTS5 也会优先覆盖不同查询词，其单位是词元。本项目按可见码点比较，保留原文和项目约束。

## 补充阅读与其他可检验方向

以下材料在 2026-12-26 补充核对。它们帮助界定工程边界，不计入前述首轮 34 篇，也没有作为改变保留集的理由。

- [人类睡眠时的概念再激活](https://www.nature.com/articles/s41467-026-79544-z)研究了故事学习后的神经活动。[小鼠程序记忆研究](https://www.nature.com/articles/s41593-026-02362-5)发现，在其特定任务下，背侧纹状体重放可以独立于海马进行。不能把“回放”简化成按时间把所有日志再喂给模型。插件可以分别评估事实再核验和流程重演，衡量事件顺序错误与遗漏前置条件。
- [遗忘的神经生物机制综述](https://pubmed.ncbi.nlm.nih.gov/39892316/)区分多时间尺度的可访问性变化。工程上需要区分暂时降低提示优先级、标为过期、移除缓存与按用户要求彻底删除。它们的可逆性和风险各不相同，不能从类比推导出自动删笔记的规则。
- [MERIT](https://arxiv.org/abs/2609.05441)用工具执行后的状态评估更新事实。[ChronoMem](https://arxiv.org/abs/2607.27773)把版本回退后的行为列为测量对象。适合后续单独测量“检索到新旧两条相反决定后是否采用有效版本”，并把已废弃事实的再曝光记为独立错误。
- [EvoMemBench](https://arxiv.org/abs/2605.18421)把同次经历和跨次经历分开。[智能体记忆的系统测量](https://arxiv.org/abs/2606.06448)提醒研究者分摊构建与查询的成本。这里分别验证分词等价、查询延迟和召回结果，未把索引构建、网络模型、UI 或首次冷启动算进查询时间。
- [REALTALK](https://arxiv.org/abs/2502.13270)提供真人对话，和 LoCoMo 的人机协作对话互补。只读取发布者提供的预处理文本和可直接解析的标注。报告与结果包不含私人消息、图片或模型响应。[AMA-Bench](https://proceedings.mlr.press/v306/zhao26bs.html)面向智能体与环境交互，适合检验知识是否能迁移到工具轨迹。本地只做词项保留诊断，没有调用其问答模型。
