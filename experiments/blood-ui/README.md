# 用 Blood 浏览记忆图谱

这是 `try` 分支的可选 Codex 面板。原本的 Codex、DSH 和 Antigravity 面板保持原样。图谱通过已有的面板会话读取当前范围内的笔记、关联和搜索摘录。这里不提供写入工具和设置入口，管理操作仍在原版面板内完成。

## 试用

在已有依赖的源码目录中运行。第一条命令创建一个本地示例文件，第二条只在需要浏览真实项目时运行。把项目路径换成平时使用的工作区。不要选择笔记库目录。

```sh
node experiments/blood-ui/open.mjs --demo ./memory-graph.html
node experiments/blood-ui/open.mjs /path/to/project
```

- 示例文件自带 55 篇示例笔记和 100 条关联。文件已存在时不覆盖。离线页面禁止网络连接。
- 在线入口仅监听本机。打开终端打印的临时地址。此地址包含会话凭据，请勿分享。用 Ctrl+C 关闭服务。普通入口 `node codex/panel.mjs` 不提供这两个额外的资源。
- 输入标题、标签或路径查找笔记。连接项目时还会用当前范围的检索结果匹配正文，只展示图谱中已获准显示的节点。同名笔记按路径区分。大库可能只返回部分节点。图上将双向引用合并为一条无向关联。
- 选中节点，查看摘录和关联笔记。可复制相对路径。用“直接关联”聚焦一个节点，或用“重置视图”清除筛选。滚轮或双指缩放，拖动画布平移。⌘K 或 Ctrl+K 进入搜索，方向键在画布上导航，Enter 查看详情，Esc 关闭浮层。
- 刷新时重新验证工作区。切换页面隐藏时清空旧数据，再次显示时重新请求。检测到区域变化就停止展示旧结果。没有可用的摘录时只展示可核验的元数据，连接失败不会退回到示例笔记。
- WebGPU 可用时，Blood 的浏览器宿主优先用它画控件。没有 WebGPU 时使用官方 Canvas 2D 路径。浏览器无法加载 Wasm 控件时会切到简洁按钮。图谱本身由 Canvas 2D 绘制。可切换中英文。

## 实现与复现

[Blood 0.0.27](https://github.com/anomalyco/blood/tree/v0.0.27) 的 `ui.kit` 提供按钮、开关、布局、状态和动画。控件的 `draw` 与 `on` 见 [view.blood](controls/view.blood)。[ui.web](https://github.com/anomalyco/blood/tree/v0.0.27/pkg/ui/web) 处理事件、渲染和辅助功能。笔记内容不进入控件模块。宿主只向图谱传递显示选项。标题、标签、路径和摘录作为文本展示。

- [frame.blood](controls/frame.blood) 改自 [官方示例](https://github.com/anomalyco/blood/blob/v0.0.27/tools/ui-preview/frame.blood)，增加语言参数和状态读取。官方依赖锁在 [package.lock](controls/package.lock)。
- [build.mjs](build.mjs) 从已锁定的 Blood 包读取官方浏览器宿主和着色器，仅在临时目录中替换资源加载、语言和每帧选项通知。控件的 Wasm 保持零导入，以 gzip 压缩后内联。浏览器需要 WebAssembly 和 DecompressionStream 来使用官方控件。
- [notes.mjs](notes.mjs) 在已授权可见的笔记中筛选。[graph.mjs](graph.mjs) 实现布局、连线、标题避让和交互。[client.mjs](client.mjs) 处理搜索、详情、快捷键与现有面板协议。
- 图标来自与原版面板相同的 Lucide 图形，保留 24 × 24 坐标和 1.7 描边。相关许可见 [LUCIDE.LICENSE](LUCIDE.LICENSE)、[BLOOD.LICENSE](BLOOD.LICENSE) 与 [Blood 附带声明](../../lib/blood.LICENSE)。它们也随生成的浏览器资源提供。

正常启动需要 Node 和仓库依赖。只有重建控件才需要 Blood 0.0.27、wasm-ld 与 Bun。本次使用 Bun 1.3.14、Node 25.9.0、LLD 22.1.2。使用 `--opt s`。在这套工具链下 `--opt z` 构建 UI 遇到未定义的 `memcmp`，核心模块可以单独用该选项构建。

```sh
cd experiments/blood-ui/controls
blood pkg fetch
blood --frozen check
blood --frozen test
blood --frozen lint
cd ..
node build.mjs --check
```

编辑后运行 `node build.mjs`，同步更新 `view.bundle.gz` 和 `build.json`。在仓库根目录运行 `npm run check`。生成的入口与实验源码不进入 DSH 的 npm 包。预打包验证不下载或构建 Blood。
