# 如何重放记忆检索与选段实验

在可信的仓库检出目录中运行。评测脚本会加载给定目录下的代码。下载公开文本、准备本机模型和离线检索是三个独立步骤。本文中的产品命令只需要第一个步骤里的数据和项目原有依赖。全程使用空的临时目录，勿指向自己的笔记库。

## 先固定比较的代码

| 名称 | 快照 | 用途 |
| --- | --- | --- |
| original | `c60095dd964c3acb82a0b96d39530059a5659dc7` | 3.3.0 对照 |
| ref | `37a5e821dde0e209402527c3c8f8e6ee0003bc91` | 第一轮的处理组，也是第二轮的对照 |
| ship | ref 加复验包里的 `out/f-to-safeE.patch` | 在第二轮保留集实验前封存的检索实现 |
| fixed | ship 的检索实现加极短摘录保护 | 审查后再测的默认检索 |

[第一轮复现说明](memory-evidence-reproduce-2026-12-26.md) 中命令末尾的点指当时的 ref。重现该表时请在 ref 中运行原脚本，或显式指定下面的 `"$lab/ref"`。在新版里直接用点会将新版当成第一轮的处理组。第一轮的 LoCoMo 自动命中数是 361，新一轮的冻结值是 387，分母相同。

先按前文准备五个公开输入，将 `DATA` 指向包含 `locomo10.json`、`longmemeval_s_cleaned.json` 等文件的绝对目录。下面的命令只导出两个历史提交，没有切换工作分支。以 Node 26.0.0 运行了主要计时，机器为 Apple M2。历史脚本在链接路径下可能静默跳过，示例用 `pwd -P` 固定物理路径。新入口同时支持文件链接和父目录链接。请先用 `npm ci` 安装本检出的依赖。三版的生产依赖相同。

```sh
set -eu
: "${DATA:?Set DATA to the absolute directory of the verified public inputs}"
current="$(pwd -P)"
lab="$(cd "$(mktemp -d)" && pwd -P)"
export HOME="$lab/home" TMPDIR="$lab/tmp" DSH_HOME="$lab/dsh"
mkdir -p "$HOME" "$TMPDIR" "$DSH_HOME" "$lab/original" "$lab/ref" "$lab/results"
git archive c60095dd964c3acb82a0b96d39530059a5659dc7 | tar -xf - -C "$lab/original"
git archive 37a5e821dde0e209402527c3c8f8e6ee0003bc91 | tar -xf - -C "$lab/ref"
ln -s "$current/node_modules" "$lab/node_modules"
node "$lab/ref/scripts/bench-evidence.mjs" locomo "$DATA/locomo10.json" test \
  "$lab/results/historical.json" "$lab/original" "$lab/ref"
node scripts/summarize-evidence.mjs "$lab/results/historical.json" 0 1
```

## 评测当前检出

```sh
run_evidence_comparison() {
  out="$lab/results/$1.json"
  node --max-old-space-size=3200 scripts/bench-evidence.mjs "$1" "$DATA/$2" "$3" \
    "$out" "$lab/original" "$lab/ref" "$current"
  node scripts/summarize-evidence.mjs "$out" 0 2 > "$lab/results/$1-vs-original.json"
  node scripts/summarize-evidence.mjs "$out" 1 2 > "$lab/results/$1-vs-ref.json"
}
run_evidence_comparison locomo locomo10.json test
run_evidence_comparison realtalk realtalk all
run_evidence_comparison longmem longmemeval_s_cleaned.json all
run_evidence_comparison cmrc cmrc2018_dev.json all
run_evidence_comparison ama ama.jsonl all
for mode in both user
do
  node scripts/bench-session-retrieval.mjs "$DATA/longmemeval_s_cleaned.json" \
    "$lab/results/session-$mode.json" "$current" "$mode"
done
printf '%s\n' "$lab/results"
```

两个程序都固定了输入字节的 SHA-256，且拒绝覆盖已有的主结果文件。新版输出的 `evaluatorSha256` 是执行脚本自身的字节摘要。`armLibSha256` 按命令中检出的顺序列出每一份库的摘要。计算方法是按文件名排序，对每个直属 `lib/*.js` 文件取文件名、一个 ASCII 空格、文件字节的十六进制小写 SHA-256、一个 LF，将各行拼接后取 SHA-256。它未覆盖依赖、系统环境、辅助脚本或运行中途的修改。封存实验保留原脚本和原输出，事后身份字段只出现在新运行中。

## 任务与计分

- 会话检索把每个问题的所有会话按原顺序写入独立临时项目。每个会话一份文件，标题采用中性顺序号。双角色输入保留发言人，单角色输入只保留用户文字。题目原文是唯一查询。答案、日期、问题类型和证据标识不参与排序。只在判分时合并同一来源的多个位置。前十项里取前五项计算 all@5，所有必需来源都出现才记一次成功。any@5 只需一项。不能达到五项的题也计入分母。
- [LongMemEval 的官方说明](https://github.com/xiaowu0162/LongMemEval) 给出了不同输入和排除方式。双角色剔除 30 道无答案题后剩 470 道。单角色还要剔除缺乏用户侧答案会话的题，剩 419 道。两者不能用同一个分母。独立复验包中还保留同题长历史 M 的流式输入、附日期的对照和第三方公开数值的配对方法。
- 开发集取双角色问题 ID 的 SHA-256 前八个十六进制字符转为非负整数后模 5 余 0 的项目。再按模 20 的余数 0、5、10、15 对应 200 至 203 四个分片。分别有 27 道预实验题和 66 道后续筛选题。其余 377 道用于保留集比较。LoCoMo 前三组 382 道题按原脚本分四片，之后七组 1,145 题用于验证。这是对本轮开发的留出，前一轮已经在这些公开集上做过测量。
- 摘录和标注的唯一定位、重叠长度、窗口及 CMRC 和 AMA 口径沿用[第一轮定义](memory-evidence-reproduce-2026-12-26.md#计分边界)。会话找齐、片段触及、完整呈现和模型答对分别计算。所有未触发的自动引用都计入分母。不要将同一个问题在五轮耗时采样中视为五个独立样本。
