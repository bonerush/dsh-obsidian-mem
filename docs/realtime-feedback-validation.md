# 实时记忆反馈与会话模型验收

2027-01-01 UTC · macOS arm64 · 从 V4-blood 的 `00e998f` 开始。本文记录在隔离工作区完成的验证。所有输入、笔记、进程环境与模型响应均为测试数据。真实 CLI 向本机回环端点请求预定的工具调用和响应。未使用个人笔记、真实模型凭据或用户配置。

## 设计依据

DSH 能在同一进程里接收投递和完成事件。Codex 的每次钩子调用都启动新的进程。[Codex 的钩子契约](https://developers.openai.com/codex/hooks/)允许在 `PostToolUse` 返回附加上下文。输出文本的形状会变化，转录路径可能缺失，`Stop` 之后仍有机会继续执行。测试中，同一输出对应过不同的退出码，`task_complete` 也晚于 `Stop`。因此在工具完成时提示，在宿主提交成功后才学习。

[MCP sampling](https://modelcontextprotocol.io/specification/2025-11-25/client/sampling)需要客户端声明能力。实测 Codex CLI 0.177.4 的握手没有声明 sampling。调用元数据中的会话、回合和模型字段可用于核对身份，不能提供一个可直接调用的会话模型。[Antigravity 事件](https://antigravity.google/docs/hooks/?tab=ide)允许在不同阶段观察工具和提供下一步上下文。没有同等强度的完成证明时，适配器保留显式反馈，不自动推断恢复。

[位置偏差研究](https://arxiv.org/abs/1608.04468)说明被展示会影响后续行为。[ContextCite](https://arxiv.org/abs/2409.00729)通过扰动上下文、重复生成来估计影响。这里没有增加裁判或对照推理，分别记录送达、歧义恢复、同操作恢复和 Agent 声明。任何计数都不能证明心理因果或用户批准。

开发时先记录宿主事实和反例，再固定[方案](superpowers/specs/2027-01-01-realtime-memory-feedback-design.md)与[计划](superpowers/plans/2027-01-01-realtime-memory-feedback-implementation.md)，以失败用例驱动改动，并按 [WORKFLOW.md](../WORKFLOW.md) 分开实现、复核和验证。真实 CLI 对照脚本使用[契约测试](https://martinfowler.com/bliki/ContractTest.html)核验模拟输入与宿主实际行为的差异。

## Codex 原生验收

在可信开发检出目录运行以下命令。脚本建立独立的 `HOME`、`CODEX_HOME`、`DSH_HOME`、Git 工作区和 vault，在一次性 CLI 进程中只对本检出的钩子略过交互式信任。文件改动用例只写该临时目录，运行后自动删除。安装过程不使用这个信任选项。

```sh
node scripts/check-codex-feedback.mjs
CODEX_BIN='/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex' node scripts/check-codex-feedback.mjs
```

独立 CLI 0.177.4 与 ChatGPT 附带的 CLI 0.180.0-alpha.5.1 各通过 **17/17**。下表的 0 和 1 表示每次发给本机响应端点的请求中，带有该摘录标记的开发者消息数。末尾连续的 1 表示上下文继续可见。每个请求里只有一份标记。

| 场景 | 标记序列 | 本地统计 |
| --- | --- | --- |
| 普通项目、统一记忆、Astra 的单条可还原命令 | `00011` | 各投递 1，恢复 1 |
| 先有多命令代码块，再执行三个独立失败命令和一次成功重试 | `000011` | 投递 1，歧义 1，权重不变 |
| 普通项目、统一记忆、Astra 中的三次读取及一次批量报告 | `00000` | 各 3 条自述，含决策 1、项目偏好 1、手写偏好 1 |
| 直接和 Astra 嵌套的单文件补丁 | `011` | 实际验证新增和更新后的文件内容。约定提醒不计作故障恢复 |
| 动态代码块里的命令重试 | `00011` | 投递 1，歧义 1，权重不变 |
| 去掉工具钩子、用户明确禁止查询 | `00000` | 均为零 |
| 关闭自动采集、关闭学习、用户只拒绝本轮保存 | `00011` | 均为零 |
| 不相关命令成功 | `00011` | 投递 1，恢复 0 |
| 提醒后修改笔记原文 | `00011` | 旧版本不获信用 |

早期用例把 Astra 的 `additional_tools` 清单当成了工具执行。CLI 也曾接受未声明的直接调用。按真实工具清单重放后，`functions.exec` 的命名空间令同轮提示全部丢失，补丁和嵌套 MCP 调用必须单独验证。当前用例要求宿主实际提供所用的入口。它验证调用链和本机统计，不衡量模型自主选择工具的频率。

嵌套命令只在宿主 argv 可还原整个单调用代码块、调用与结构化完成对应、同一操作在提醒后才被采样且整轮正常完成时，才有资格获得权重。适配器从已核验的命令和登录参数生成有限种字面量进行全串比较，不执行、解析或记录任意脚本。动态参数、混合操作或无法确认投递顺序均不能提高权重。嵌套补丁还要求工具钩子 ID、原始补丁目标和已完成的 `FileChange` 一致。

## 权限、偏好与模型

- `mem_read` 的正文或摘录可携带 128 位随机 `useRef`。每个服务最多保留 128 项，15 分钟到期，关闭即丢弃。`mem_admin(action="feedback", used=[...])` 接受 1 至 8 个引用。常规同会话同版本最多计一次。回合、根目录、物理目录、权限、实际文件版本和清除时间均在对应边界复核。
- `_meta/user.md` 只为实际返回的完整可见列表行发放 `useRefs`。标题、注释、代码、截断以及过期或无效记录都不能冒充偏好。每条手写偏好仅影响当前范围的汇总，不会挤占排序名额。手工文件内容和顺序不变。
- 有效本地决策、约定和用户自述习惯可由当前 Agent 声明确实采用。声明权重 0.5，同操作恢复权重 1，最高 3，30 日半衰期，180 日过期。只调整同区域同类型、状态和证据分数相同的自动候选。显式搜索、精确标题与普通阅读不受益。去重过滤器冲突或锁竞争可以导致漏记。
- DSH 对话发起的蒸馏、整理和复查优先使用发起会话的路由。显式 provider/model 成对覆盖。用 Cordis 4.0.4 和 `@deepseek-ai/dsh-llm` 0.2.0-rc.1 配合本地测试适配器，依次观察到 `low`、`high`、`medium`、`high`，分别对应自动低档、沿用、手动中档和自动模式下不支持低档。HTTP 只有显式强度才发 `reasoning_effort`。向量检索和可选重排保持独立。
- Codex 和 Antigravity 使用对话内的主动保存与反馈。独立后台蒸馏需用户配置 HTTP。缺少匹配的宿主元数据时不签发报告凭证。Antigravity 的普通与统一模式通过了独立钩子和 MCP 进程测试，未用原生编辑器核验其实际元数据。

## DSH 与工作区验收

```sh
export DSH_BIN='/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
node scripts/check-context-dsh.mjs --feedback
node scripts/check-context-dsh.mjs
node scripts/check-context-codex.mjs
```

DSH 0.4.0-rc.2 使用临时 profile 和真实工具注册，普通和统一模式各核对 5 个请求，含三次读取和一次反馈。两次均返回 `{"action":"feedback","result":{"recorded":3}}`。关闭学习后 3 次读取仍有正文，引用数与新增记录数均为 0。另用本机 DSH 回放夹具验证 21/21 个故障、编辑、拒绝和权限场景。只有普通和统一模式的单一来源成功重试各获得一次关联，改换命令、未解决和修订原文均未获信用。

工作区检查各覆盖 6 个目录和 5 个历史共享阶段。两端的结果均为 `pointers: 0`。Codex 的回环测试只在临时配置中信任该检出目录。DSH 的插件链接也只存在于临时目录。

## 性能与界面

在本机以合成工作区分别测试短记录和含额外 1 MiB 输出的记录。每组预热 3 次，正式测量 25 次，合计 250 个独立 `PostToolUse` 进程通过预期结果检查。计时包括 Node 启动，不含项目和语料准备。此为研发期一次测量，没有承诺线上延迟。

| 场景 | 短记录中位 / p95，毫秒 | 1 MiB 中位 / p95，毫秒 |
| --- | --- | --- |
| 普通成功 | 42 / 51 | 42 / 86 |
| 首次失败 | 75 / 106 | 74 / 107 |
| 第二次失败 | 73 / 125 | 75 / 136 |
| 第三次命中 | 173 / 313 | 177 / 283 |
| 同一次钩子重放 | 66 / 82 | 68 / 86 |

`node scripts/bench-memory-feedback.mjs` 的离线事件组中，100 次无关操作产生 0 次查询，100 次重复故障只查 1 次、投递 1 次。两组均未调用模型。独立的检索基准使用本机模拟的向量提供方。

Chrome 159.0.8154.113 无头浏览器覆盖 Codex 与 Antigravity 两个实际本机面板，分别核对普通、统一和排除模式、中英文、375 和 1440 像素宽度，共 24/24。核验了八项统计、无授权提示、保存与刷新、单项开关保留、未知配置保留和不完整模型路由的报错。没有启动原生编辑器或测量生产模型质量。

## 从失败到通过

- 模型组最初 6 项中 5 项失败，包含已有路由覆盖当前会话和自动强度缺失。新增测试还覆盖切换会话、取消、超时和能力查询期间的撤权。
- 旧实现缺少实时钩子、转录读取与使用凭证。早期重放出现重复投递、等长改写仍得分、拒绝后旧凭证可用、Astra 多轮后一直抑制相同提醒。修复后并发只送达一次，允许再次提示的四轮序列为 `1010`。
- 手写偏好最初 3 项失败。拒绝保存与主动写入组最初 11 项失败。新增覆盖首轮拒绝、异步写入期间撤回、后续授权、禁存时的图谱活动、同一会话重放、别的区域、注释和截断。编辑器文件保存指令与记忆禁存分别处理。
- `npm run blood:check` 和 `blood test --release` 分别通过 66 项原生测试，lint 为 0，Wasm 逐字节复现。V4 对照脚本核验 17,216 组结果与输入。250 个偏好样本另用 V4 自身的 Markdown 可见性规则复核，67 个样本涉及原格式化器与新规则的差异。界面仅允许已核验并固定摘要的设置区域和健康页两处纯插入。其他面板字节、图谱和样式继续与不可变版本对照。

## 最终复核

- 初次关闭自动召回后，DSH 仍可执行主动写入。现在先处理用户对保存的选择，再决定是否投递简报。DSH 与 Antigravity 中，禁存回合的文件读取与提醒不会进入图谱活动。
- 普通模式下曾可把拒绝回合的延迟写入带到下次许可。现在即使关闭学习也核对当前回合摘要。重新授权只适用于新的回合。显式工具写入保留原契约。
- 直接命令的实际 shell 已纳入操作身份。仅当宿主提供投递顺序，且重试的采样覆盖该投递时，恢复才可以增加权重。旧格式缺乏顺序时不提高权重。用户说“继续”时，已实时投递的提醒不会重复，关闭工具钩子后仍可续接未解决故障。
- 有活动会话但暂时无法取得模型时，复查不借用同项目旧路由，习惯整理也不借用队列中其他任务的服务商。真实队列测试验证了等待中不调用旧模型，补上显式覆盖后原任务可以完成。
- 复核修复涉及的 14 个测试文件通过 619 项，独立复审抽查的 12 项也全部通过。数字有重叠，不累计为总数。原生 Codex 和 DSH 验收均在修复后重跑。

## 仓库检查

- 变更前 `npm run check` 为 2,917 项，2,916 通过，1 项跳过。最终完整运行共 3,050 项，3,049 通过，0 失败，1 项跳过。跳过的是需要 `MARKETPLACE_PROBE_LIVE=1` 的线上发布写入测试。
- Node 22.22.2 的 SQLite FTS5 探针成功。最终版本以双并发复测 25 个测试文件，共 1,089 项，全部通过。与主套件存在重叠，不相加。
- Node 25.9.0 和 npm 11.12.1 的 `npm pack --ignore-scripts --dry-run --json` 与 `node scripts/verify-tarball.mjs` 均得到 148 个条目、135 个运行模块。`node codex/prepare.mjs --check` 报告 6 个工具和 4 个钩子。`node antigravity/prepare.mjs --check` 通过。

低版本复测在独立的临时主目录、`DSH_HOME` 和 `CODEX_HOME` 中执行，移除已有库路径和工作区覆盖。以下命令使用 Bash 或 Zsh 的花括号展开。

```sh
node --test --test-concurrency=2 test/{agent-memory,antigravity-hooks,architecture,auto-capture,capture,codex-install,codex-hooks,codex-mcp,codex-tool-transcript,config,context-capture,context-roots,curation-auto,event-recall,hooks,habit-semantic,memory-usage,model-transport,panel-client,panel-route,panel-ui,realtime-feedback,recall-learning,session-model,tools}.test.js
```
