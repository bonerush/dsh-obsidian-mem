# Realtime memory feedback implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** · 在 Codex 当前回合提供可核验提醒，跨平台记录有限的实际采用，优先复用当前会话模型。
**Architecture** · 宿主产生证据，共用层核验身份、授权、内容版本和持久状态。读取、记录和排序单独验证。
**Tech Stack** · ESM、Node >=22.22.2、Blood 0.0.27、node:test，无新增依赖。
**Spec** · [设计](../specs/2027-01-01-realtime-memory-feedback-design.md)

## Global Constraints

遵守 AGENTS.md、WORKFLOW.md 和设计，先读 docs/p0-compatibility.md 的相关宿主记录。所有测试用临时 HOME / DSH_HOME 和合成库。保留禁用、排除、采集和出站边界。只用本机工作分支，分工不重叠；提交由主集成者在完整门禁后统一组织。任务的失败证据和复核日志保存在本计划的 .superpowers/sdd 目录。禁止向真实服务发送会话内容、修改个人安装或真实配置。

### Task 1 · 会话文本模型与推理强度

负责 lib/config.js、lib/llm-stream.js、lib/model-transport.js、lib/distill.js、lib/curation-auto.js、lib/curation-runner.js、lib/route-state.js、lib/capture.js、lib/hooks.js、lib/index.js 中路由相关变更及 test/session-model.test.js 和对应老测试。若需其它文件先与主集成者协调。配置界面由任务 5 负责。

- [x] 在临时 home 运行 `node --test test/session-model.test.js`。先验证缺省路由与能力协商不满足 `assert.equal(call.reasoningEffort, 'low')`，测试当前与记忆路由冲突、显式覆盖和 provider 不支持低档的情况。
- [x] 实现 `distill.reasoningEffort` 的 auto（默认，仅 DSH 精确路由 resolveModel 已声明支持的低档）、inherit（省略）及支持手工覆盖，包含 low/medium/high。HTTP 仅显式推理覆盖才发 reasoning_effort。DSH 蒸馏、习惯整理、复查均检查当前会话路由，显式 provider/model 或 http 优先，不降低既有项目隔离、授权与出站限制。用实际流请求检查参数与总超时。确认无会话时保持合规回退。
- [x] 运行 `node --test test/session-model.test.js test/config.test.js test/distill.test.js test/model-transport.test.js` 及涉及的复查、捕获用例。声明最终字段和给界面使用的全部枚举。预期无回归。提交主题 `feat(models): prefer the active session for memory tasks`。

### Task 2 · 会话内主动采用凭证和六工具协议

负责 lib/usage-receipts.js、lib/services.js、lib/tool-schema.js、lib/tool-registry.js、lib/context-runtime.js、blood/dispatch.blood、blood/*dispatch*tests.blood、lib/blood.wasm、blood/build.json、adapters/context-mcp.mjs、adapters/mcp-server.mjs、codex/server.mjs、antigravity/server.mjs、test/memory-usage.test.js、test/tools.test.js、相关工具测试及脚本。不要改核心反馈存储。任务 4 提供 `prepareUsage({config,home,dataRoot,cwd,selection,binding,sessionId,live,path,hash})`，异步返回 null 或 `{record: async(live)=>boolean}`。使用静态导入 ../lib/recall-learning.js（同目录为 ./recall-learning.js）。从真实宿主调用信息取得 sessionId，不能把 codex:mcp 等共享后备 ID 当成真实会话；确认同一工作区、会话、真实原文版本，支持显式执行会话的测试。

- [x] `node --test test/memory-usage.test.js` 先断言取到 `assert.ok(note.useRef)`，旧版无凭据。覆盖真实工具调用、重放、跨会话、撤权、更新和非法输入。
- [x] 为有正文的 full/excerpt mem_read 生成短期会话内引用，不能破坏摘录上限。实现 `mem_admin({action:'feedback',used:[ref]})`，返回 `{action:'feedback',result:{recorded:1}}`。1..8 个不透明短码，内存有界、过期和防重，不从用户参数接受身份或版本。支持普通和统一模式，复核写入权限和根目录。工具短描述引导 Agent 只在确实采用时反馈，声明不代表用户判断。不得修改审批语义。更新 Blood 分派与相关契约，执行 `npm run blood:build`。
- [x] `node --test test/memory-usage.test.js test/tools.test.js test/codex-mcp.test.js` 通过，测试不授权时无副作用。提交主题 `feat(tools): accept scoped use receipts from the active agent`。

### Task 3 · Codex 当前回合结构化记录

负责 codex/rollout.mjs、codex/tool-transcript.mjs 和 test/codex-tool-transcript.test.js。复用当前文件读逻辑或公用安全读取函数，保留旧 readRootTurns 行为。提供 `readToolTurn(input)` 异步函数。无证据返回 null，成功返回 `{user, seq, events, completed, unchanged:async()=>boolean}`，seq 为当前 task_started 的偏移。input 含绝对 cwd、session_id、turn_id、transcript_path，必须为最新且唯一当前用户根，核对绝对目录、身份和真实用户消息。events 有序数组（仅内存），每项含 seq。工具为 `{type:'tool', seq, callSeq, callId, name:'exec_command'|'edit'|'write', args, error:string|null, success:boolean}`，args 为已解析原始对象，文件只返回 file_path。上下文为 `{type:'developer',seq,text}`，最终助手为 `{type:'assistant',seq,text}`，MCP 或不支持的操作为 `{type:'other',seq}`，阻断有歧义的恢复信用。只保留有用事件，分清开始、结束和是否仍在飞。

- [x] `node --test test/codex-tool-transcript.test.js` 先断言 `assert.equal(typeof module.readToolTurn,'function')` 并覆盖同输出异状态、拒绝、早期投递、并发、重复和截断。
- [x] 有界读取最近日志，拒绝异常文件、分叉、取消、换区、未知状态和命令错配，含 file URL；仅凭 CommandExecution 或 FileChange 确认效果，不从输出推断。严格关联调用与完成，排除重复记录和歧义。工具 hook 可能先于 function_call_output。仅能确认同轮、同一绝对目录下单个 add/update 文件，排除移动、删除和隐私内容。提供 unchanged 防止延迟投递。以工作区 shape.log、catalog.log 为格式参考。
- [x] `node --test test/codex-tool-transcript.test.js test/codex-hooks.test.js` 通过。提交主题 `feat(codex): verify structured root-turn tool observations`。

### Task 4 · 实时投递、可验证采用与可撤销统计

主集成者负责 lib/recall-learning.js、lib/recall-feedback.js、lib/event-recall.js、lib/prompt-recall.js、codex/prompt-submit.mjs、codex/post-tool-use.mjs、codex/stop.mjs、codex/*feedback*.mjs、codex/prepare.mjs、codex/settings.mjs、scripts/check-codex-recall.mjs、test/realtime-feedback.test.js、test/recall-learning.test.js、test/codex-install.test.js、test/architecture.test.js、tsconfig.json。消费任务 3 的结构化观察，为任务 2 提供 prepareUsage。

- [x] `node --test test/realtime-feedback.test.js test/recall-learning.test.js` 先验证 `assert.ok(hooks.PostToolUse)` 及提示、统计的实际缺口。按阶段覆盖双重投递、同版本与异版本、拒绝、清除、并发、无 HTTP 及上下文。
- [x] 实现精确授权与版本复核、保守同分调整、聚合统计。引入受控的同轮提醒，复用 eventRecall、已见摘要和预算；Stop 时不阻塞宿主，持有完成记录后才更新。增加可独立控制的钩子和旧配置读取，保留续接。刷新仓库生成物。
- [x] 上述用例和 `node --test test/event-recall.test.js test/codex-install.test.js` 通过。提交主题 `feat(codex): deliver live hints and reconcile completed retries`。

### Task 5 · 各宿主显示与维护

负责 lib/client.js、lib/memory-panel.js、lib/panel-route.js、lib/panel-copy.js、codex/panel-browser.mjs、面板相关模块与对应 test/panel-*.test.js。使用任务 1 的枚举和任务 4 的聚合统计。服务适配由主集成者协调。

- [x] `node --test test/panel-client.test.js` 先验证当前没有强度选项和反馈说明。补充实际渲染、保存回读与未知字段保留，如 `assert.equal(saved.distill.reasoningEffort,'low')`。
- [x] 复用高级设置和既有概览或健康页，清晰标出弱关联、采用和来源区别。不得新增首页决策。新钩子跟随总开关，独立选择保留。无权限不显示虚假的零记录。两种语言同等覆盖。提交主题 `feat(panel): show scoped feedback and advanced model choices`。
- [x] 相关测试、真实浏览器检查普通、统一模式与中英文窄屏，检查禁用、修改和刷新。

### Task 6 · 真实宿主验收和成套说明

主集成者负责 scripts/check-codex-feedback.mjs、README.md、README.zh.md、README.i18n.yaml、codex/README.md、antigravity/README.md、skills/obsidian-mem/references/protocol.md、CHANGELOG.md、docs/p0-compatibility.md、docs/realtime-feedback-validation.md。

- [x] 在隔离本机服务运行 `node scripts/check-codex-feedback.mjs`，对照旧版本缺少同轮投递。检查 `assert.deepEqual(requests,[0,0,0,1,1])` 和私有目录计数。增加相同响应但结果不同、手动钩子关闭、拒绝、源码修改与并发。
- [x] 核对真实宿主模型请求和主动采用，记录可验证范围与失败条件。关联说明、用户控制和计数口径一致，运行 `git hash-object README.md README.zh.md` 和包计数命令。
- [x] 运行 `npm run check`、`npm run blood:check`、`git diff --check`，复核并修复发现，提交主题 `docs(memory): record host validation and usage boundaries`。

## 实施记录

在同一受控工作分支合并验证各任务。实现、独立验收和整体验收分工，机械检查由仓库脚本执行。六个任务在共享协议和打包边界一起交付，任务中的提交主题作为工作项说明。临时验收脚本和日志保留在本地运行目录。实测场景和命令见[验收记录](../../realtime-feedback-validation.md)。未修改真实安装，未向远端发布。
