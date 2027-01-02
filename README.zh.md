<h1 align="center">dsh-obsidian-mem</h1>

<p align="center">
  <strong>把项目决策、开发约定和踩过的坑写成 Markdown，下一次对话可以直接查原文。</strong><br>
  DeepSeek Harness · Codex · Antigravity
</p>

<p align="center">
  <a href="https://github.com/bonerush/dsh-obsidian-mem/releases/latest"><img alt="最新稳定版" src="https://img.shields.io/github/v/release/bonerush/dsh-obsidian-mem?label=stable&amp;color=26735b"></a>
  <a href="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml?query=branch%3Amain"><img alt="main CI" src="https://github.com/bonerush/dsh-obsidian-mem/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="#requirements"><img alt="Node.js ≥22.22.2" src="https://img.shields.io/badge/Node.js-%3E%3D22.22.2-417e38?logo=nodedotjs&amp;logoColor=white"></a>
  <a href="LICENSE"><img alt="MITNC-1.0 (MIT + No Claude)" src="https://img.shields.io/badge/license-MITNC--1.0-b4473c"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>　|　
  <a href="#quick-start">快速开始</a> · <a href="#first-note">写入第一条记忆</a> · <a href="#privacy">隐私</a> · <a href="#how-it-works">原理</a> · <a href="#configuration">配置</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

**“上次为什么把上传上限定在 24 MiB？”** 换了会话，甚至换了编程助手，你也可以让它找出当时的决定、理由和笔记路径。三个入口可以共用一个本地记忆库。你可以在 Obsidian 里打开笔记，用 Git 比较修订，也可以直接用文本编辑器阅读。

<p align="center">
  <a href="assets/memory-overview-zh.png"><img width="38%" src="assets/memory-overview-zh.png" alt="统一记忆概览，按类型和来源浏览笔记"></a>
  <a href="assets/memory-graph-zh.png"><img width="57.4%" src="assets/memory-graph-zh.png" alt="图谱高亮选中笔记和相邻笔记"></a>
</p>

*示例数据。点击图片放大，或查看[搜索](assets/memory-search-zh.png)、[健康](assets/memory-health-zh.png)、[设置](assets/memory-settings-zh.png)和[项目概览](assets/memory-project-zh.png)。*

<a id="quick-start"></a>

## 快速开始

<a id="requirements"></a>

需要 **Node.js ≥22.22.2** 和独立的本地目录，默认使用 `~/Documents/dsh-memory`。请避开 iCloud 等同步目录。Obsidian 和向量服务均可选。启用前先看[数据会发到哪里](#privacy)。

### DeepSeek Harness

使用 DSH ≥0.1.5-rc.2 时，把 `web` 换成实际使用的配置名，然后运行

```sh
dsh plugin --profile web add github:bonerush/dsh-obsidian-mem
```

完全退出并重启 DSH，在插件列表中找到 `obsidian-mem`，再[试写第一条记忆](#first-note)。需要固定版本时，可以在 [Releases](https://github.com/bonerush/dsh-obsidian-mem/releases/latest) 下载稳定版附件。

### Codex 或 Antigravity

这两个入口需要源码。已有检出目录时，直接在其根目录运行 `npm ci`。

```sh
git clone https://github.com/bonerush/dsh-obsidian-mem.git
cd dsh-obsidian-mem
npm ci
```

| 入口 | 安装命令 | 安装后 |
| --- | --- | --- |
| [Codex CLI](codex/README.md) | `node codex/install.mjs` | 新建会话，在 Codex 中检查并信任所需的钩子。 |
| [Antigravity](antigravity/README.md) | `node antigravity/prepare.mjs --install` | 加载插件，打开 **Memory** 面板，核对当前工作区。 |

Codex 安装器默认向全局 `$CODEX_HOME/AGENTS.md`（通常是 `~/.codex/AGENTS.md`）添加一段托管说明。若不希望修改全局说明，安装时加 `--no-guide`。独立面板可用 `node codex/panel.mjs /工作目录的绝对路径` 启动。终端打印的本机地址含临时凭据，请勿转发。

<a id="first-note"></a>

## 写入第一条记忆

在临时 Git 仓库里试一次。先用 `mem_admin(action="bind", mode="show")` 核对目录和绑定。默认项目模式下，首次明确要求的 `mem_write` 或 `mem_log` 可以在仓库根目录创建 `.obsidian-mem` 指针。只读查询不会创建指针。普通目录可用 `mem_admin(action="bind", mode="local")` 手动绑定，或开启[统一记忆](#unified-memory-preview)。

**会话一，保存决定**

> 请把这条测试决策写进项目记忆。单个附件上限为 24 MiB，原因是要给 25 MiB 的网关请求上限留出表单开销。写完告诉我笔记路径。

**会话二，在同一项目新开对话**

> 查一下项目记忆。单个附件最多多大？为什么？请引用原文并给出路径。

**验证结果**　两次给出的路径应指向 `Decisions/` 下的同一份 Markdown 笔记。打开笔记，核对 **24 MiB 是附件限制，25 MiB 是整个请求的限制**。找不到时，让助手先用 `mem_search` 搜标题或关键词，再用 `mem_read` 读取命中的路径。

<a id="privacy"></a>

## 隐私与写入控制

**笔记保存在本地。** 引用、简报和提醒进入对话后，可能随请求发送给会话模型。

- `autoCapture=false` 可关闭新的后台采集，仍可明确要求工具读写。DSH 可使用宿主模型进行蒸馏，Codex 和 Antigravity 需要单独配置 HTTP 模型。Codex 还需要启用并信任 `Stop` 钩子。
- 向量服务默认关闭。普通项目模式下，启用该服务可能发送查询和笔记片段。统一记忆预览使用本机词法检索。

后台采集会先在本机队列保存筛选过的用户消息、最终回复、工具名、成败和有限的路径信息。原始工具输出、参数和推理内容不进入这份记录。疑似含凭据的消息会跳过，检测仍可能漏掉秘密。请勿把凭据写进对话。直接使用 HTTP 蒸馏或向量服务时，`egress: loopback` 只接受字面地址 `127.0.0.1` 或 `::1`。确认允许向远端发送这些数据后再选 `remote`。直接使用 HTTP 蒸馏或向量服务时，`egress: loopback` 只接受字面地址 `127.0.0.1` 或 `::1`。确认允许向远端发送这些数据后再选 `remote`。

<a id="unified-memory-preview"></a>

## 统一记忆预览

多个目录可以共用一个库，各自保留进度。在 Codex 独立面板选择 **设置 → 统一记忆**。已有安装默认关闭。三个入口使用相同本机账户、数据目录和记忆库时共用这项设置。

**跨项目联想和新目录自动采集需要分别授权。** 允许联想后，其他项目符合条件的踩坑和已采纳决定可能作为带来源的参考进入当前对话。私密笔记、约定、待办和原始日志不参与这种联想。只有插件按范围过滤，有文件访问权限的人仍可直接读取 Markdown。

旧客户端和旧模式可能忽略项目排除和私密范围。依赖这些设置时请勿混用。降级前先停写，保留库、私有数据目录、队列和回执。

<details>
<summary>目录归属、命令行设置和回退步骤</summary>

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
- 预览路径采用本机词法检索并核对原文，不调用可选向量服务，不运行全库报告和自动整理。维护工具支持查看身份、列出项目、提升为方法和管理热记忆。范围简报按偏移量翻页。Codex 提示钩子可用会话、轮次和目录身份的本机摘要核对工具位置。钩子未执行时，Codex 桌面端可以用[本机会话元数据](codex/README.md)核验同一启动目录的主动读取。自动钩子仍需在 Codex 中受信任。其他仅通过 MCP 接入且不提供根目录的宿主，可能需要为普通文件夹显式指定 `OBSIDIAN_MEM_CWD`。目录缺失或多个根无法区分时可能暂停访问。

```sh
node lib/context-cli.js --vault "/记忆库的绝对路径" enable
node lib/context-cli.js --vault "/记忆库的绝对路径" status
```

决定共享后，在面板确认，或将第二条命令的 `status` 换成 `enable-history --confirm-history`。要停止新联想，使用 `disable-history`，这会保留范围和排除检查。已经发出的摘录无法撤回。加上 `--help` 运行命令可以查看采集和项目排除选项。

**回退前**先停止写入，保留库、队列、收据和本机设置。使用 `disable` 清除三个开关并恢复旧行为，笔记和指针原样保留。旧客户端和旧模式可以直接读取私密笔记，也不执行项目排除。依赖这些限制时请避免混用。中断的范围任务须留给兼容的工作进程处理，降级前请核对任务状态。

</details>

<a id="how-it-works"></a>

## 记忆如何读写

三个入口共用六个工具和一套[记忆协议](skills/obsidian-mem/references/protocol.md)。

```mermaid
flowchart TB
  D["DeepSeek Harness"] --> M["共享记忆工具"]
  C["Codex · MCP"] --> M
  A["Antigravity · MCP"] --> M
  M -->|搜索| I["本地 SQLite 索引"]
  M -->|保存| T["事务写入"]
  T -->|先保留旧版本| V["Markdown 记忆库"]
  V -->|重建| I
  V -->|核对原文| M
```

| 你的操作 | 插件如何处理 |
| --- | --- |
| 接着上次的工作 | `mem_brief` 提供项目导航。默认简报预算为 6,000 个 Unicode 码点，每轮自动召回另有 900 个码点，最多 3 条。 |
| 核对依据 | `mem_search` 查找候选，`mem_read` 按路径、章节或唯一引文读取。摘要可能省略单位和例外，执行前请核对原文。 |
| 保存决定或日志 | `mem_write` 写结构化笔记，`mem_log` 追加日志。修改前保留旧版本，发现手工编辑冲突时停止覆盖。 |
| 检查结果 | 用 `mem_admin` 查看绑定，在项目模式下还可检查索引和任务。面板可查看来源、关联笔记和待审提案。投递回执只说明内容已送达。 |

笔记保存在记忆库的 `Projects/<slug>--<id8>/` 下。SQLite 索引可由笔记重建。`$DSH_HOME/data/obsidian-mem/` 还保存目录映射、队列、回执和锁，请勿整目录删除。

<details>
<summary>一轮 DSH 对话中，简报、引用和后台写入怎样衔接</summary>

```mermaid
sequenceDiagram
  participant H as DSH
  participant R as 记忆插件
  participant V as 本地记忆库
  participant M as 蒸馏模型
  H->>R: 会话开始或用户提问
  R->>V: 核对范围内的原文
  R-->>H: 返回简报或相关摘录
  opt 已启用采集且允许记录
    H->>R: 回合结束
    R->>R: 筛选内容并写入本机队列
    opt 存在可用模型路由
      R->>M: 请求提取候选笔记
      M-->>R: 返回候选和依据
      R->>V: 事务写入通过校验的笔记
      R->>R: 刷新索引并保留回执
    end
  end
```

</details>

<details>
<summary>检索评测与复现方法</summary>

在[冻结的 200 条查询](docs/validation/retrieval-hybrid-2026-11-02.md)中，使用相同的新筛选规则，混合检索提高了 P@3，也增加了延迟和无答案问题的误报。下表是当时的离线实验，使用 1,361 篇笔记和本机 multilingual-e5-small 模型。

| 检索方式 | P@3 | 无答案误报率 | 延迟中位数 |
| --- | ---: | ---: | ---: |
| 关键词 | 44.4% | 2.5% | 307.7 ms |
| 混合 | 61.25% | 5.0% | 444.6 ms |

另一项[摘录评测](docs/validation/memory-evidence-2026-12-26.md)固定笔记排序和长度预算，在 1,145 道 LoCoMo 问题上比较选段方法。改进后，显式搜索摘录覆盖标注话轮的题数从 84 增至 408。这些实验只测检索和摘录，无法预测当前版本在你的项目中的回答准确率。[复现步骤](docs/validation/memory-evidence-reproduce-2026-12-26.md)

</details>

<a id="configuration"></a>

## 配置

在 DSH 插件详情页的配置区核对记忆库路径、采集和上下文预算。`bindHint` 控制未绑定提示，`autoCurate` 控制自动整理触发。项目模式下，可在 **健康 → 待审阅** 或通过 `dsh-obsidian-mem-review --vault <path> <id>` 审批提案。

<details>
<summary>高级设置、配置文件和默认值</summary>

DSH 插件详情页保存到 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，约 1–2 秒重载。插件启用状态 `enabled` 由宿主页面管理。

- 由 home 层 `$DSH_HOME/cordis.patch.yml` 提供的行会覆盖 profile 行，此时页面只读。
- 补丁层**不深合并**：内联 `config:` 必须写全对象（包括 `distill`）。
- 含未知字段的配置无法加载。

| 字段 | 默认 | 说明 |
|---|---|---|
| `vaultPath` | `~/Documents/dsh-memory` | 必须是本地磁盘 |
| `initGitOnCreate` | `true` | 只在本插件刚创建的 vault 目录 `git init`，从不提交 |
| `injectBrief` / `bindHint` | `true` | 简报注入；未绑定会话的一次性提示（`bindHint`） |
| `briefBudgetChars` / `recallBudgetChars` | `6000` / `900` | 两个独立预算；每轮召回不占简报额度 |
| `briefConventionMode` | `summary` | `summary` 给可寻址预览；`flat` 列全部名字（更贵） |
| `hotCapacityChars` / `hotArchiveRatio` | `9000` / `0.67` | hot 层存储上限；超限折叠 `已完成` 为指针行 |
| `autoCapture` / `autoCurate` / `autoReview` | `true` | `autoCurate` 只控制自动整理触发；面板/CLI 仍可用 |
| `captureIdleMs` | `90000` | 空闲窗口内合并连续回合为一个 distill job |
| `retrievalEngine` | `hybrid` | `lexical` / `sparse` / `hybrid`；`hybrid` 在 provider 未配置时自动退回词法并记录原因 |
| `retrievalProvider` | `enabled:false`、`egress:loopback` | `enabled` 后按 `egress`（loopback / remote）、`apiStyle`（embed / openai）、`endpoint`、`model`、`dimensions`、`timeoutMs`、`rerank` 配置 |
| `retrievalProvider.apiKeyEnv` | `""` | **环境变量名**，不是密钥；请求前才读取，缺失 → `provider-credential` 且不打开 socket |
| `distill.transport` | `host` | `host` 用宿主 llm（endpoint 必须为空）；`http` 由插件直接调 OpenAI 兼容 `/chat/completions`（Codex / Antigravity / TUI / CLI 也能蒸馏） |
| `distill.egress` / `endpoint` / `apiStyle` / `apiKeyEnv` | `loopback` / `""` / `openai-chat` / `""` | 与检索同一套 egress 规则；`http` 必须给 endpoint，`host` 禁止给 |
| `distill.maxItems` / `minConfidence` | `12` / `0.75` | 超过上限整批拒绝；低于置信度进 Inbox |
| `distill.maxInputChars` / `maxOutputTokens` / `timeoutMs` / `maxRetries` | `24000` / `4000` / `60000` / `3` | 失败是终态并保留原始输出，可显式重试 |
| `distill.dryRun` | `false` | 只写 run 回执，不写 vault；第一次接远端建议先用它 |
| `indexBackend` | `auto` | `auto` 在 FTS5 不可用时退回 scan 并报告；`sqlite` 会显式失败 |
| `ignoreGlobs` | `[]` | 只支持 `*` / `**` / `?` 与路径字符；绝对路径、`..`、否定、花括号/字符类会被拒绝 |

</details>

<a id="troubleshooting"></a>

## 常见问题

| 现象 | 先检查 |
| --- | --- |
| 新会话没有简报 | 检查当前目录、绑定和钩子设置。Codex 在 `gpt-6.3-astra` 下默认按需查阅，自动钩子需要信任。 |
| 搜不到笔记 | 核对搜索范围和 **健康** 页的索引状态。确认索引就绪后再试。 |
| 写入停了 | 检查手工修改冲突。在项目模式下用 `mem_admin(action="jobs")` 查看队列。缺少模型路由的后台任务会推迟。请保留队列。 |
| `vault-cloud-managed` | 把专用记忆库放在本地磁盘，确认文件已完整下载。 |

<a id="honest-limits"></a>

此插件面向单用户本机环境。文件检查与打开之间仍有时间差，硬链接和绑定挂载可能无法识别。自动召回可能漏掉同义说法或指代不明的问题。更多已知限制和未验证项见[更新日志](CHANGELOG.md)。

<a id="development"></a>

## 开发

在源码目录安装依赖后，运行 `npm test` 执行隔离测试，或用 `npm run check` 做完整检查，包含实际打包验证。

## 许可证

本项目自有内容采用 [MITNC-1.0（MIT + No Claude）](LICENSE)。第 2 条将 Anthropic 及条款列明的关联方、代表和系统排除在授权范围之外。独立用户为自身且与 Anthropic 无关的目的使用本项目时，可自行选择工具，也可按条款商用。再分发时须保留声明并传递排除条款。

[上游协议原文](https://github.com/the-shop/mitnc/blob/v1.0/LICENSE) · [Lucide 与 Feather 声明](LICENSE) · [D3 声明](lib/graph-worker.LICENSE) · [报告问题](https://github.com/bonerush/dsh-obsidian-mem/issues)
