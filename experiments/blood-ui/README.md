# V4 面板

从仓库根目录运行 `node codex/panel.mjs .` 并打开终端打印的本机地址。地址含有临时凭据，请勿转发。原先的试用命令 `node experiments/blood-ui/open.mjs .` 也会打开同一个面板，包含原有的设置入口和管理功能。参数是项目目录。Ctrl+C 关闭本机服务。

运行 `node experiments/blood-ui/open.mjs --demo ./memory.html` 可以生成独立的离线示例。使用仓库内的 V4 组件、主题样式和图谱布局，带有 55 篇虚构笔记和 100 条关联。示例仅展示记忆面板，在浏览器内查找示例文本。设置、真实索引和写入仅在已连接宿主的完整面板中可用。输出文件已存在时不会覆盖。

Blood 在宿主侧处理图谱数据。浏览器复用 V4 的 React、Canvas 和布局线程，无需另外加载控件包。
