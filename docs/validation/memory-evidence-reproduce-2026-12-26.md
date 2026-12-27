# 离线证据评测的复现方法

这是对 3.3.0 项目内词法检索的配对比较。先在两个版本里分别用 `npm ci` 安装锁文件中的依赖。以下命令在包含两个评测脚本的新版本仓库根目录执行。使用可信的本地检出路径，因为脚本会导入其中的 JavaScript。每次执行会创建并清理临时笔记库，不需要设置向量服务。下载数据是单独的可选步骤，评测本身无需网络。各数据集遵循发布方许可。请勿将数据、工作目录或真人对话日志提交到本仓库。

## 基线与数据

保留当前检出，创建一个独立的只读比较副本。示例使用 POSIX shell，失败后不要沿用不完整的下载文件。

```sh
set -eu
work="$(mktemp -d)"
export DSH_HOME="$work/home"
mkdir -p "$DSH_HOME" "$work/data/realtalk"
git clone --local --no-hardlinks . "$work/baseline"
git -C "$work/baseline" switch --detach c60095dd964c3acb82a0b96d39530059a5659dc7
(cd "$work/baseline" && npm ci)
data="$work/data"
curl -fLSs --retry 2 https://raw.githubusercontent.com/snap-research/locomo/3eb6f2c585f5e1699204e3c3bdf7adc5c28cb376/data/locomo10.json -o "$data/locomo10.json"
curl -fLSs --retry 2 https://raw.githubusercontent.com/ymcui/cmrc2018/c0eb1b6ba219847457e6af3180da722bbeb656af/squad-style-data/cmrc2018_dev.json -o "$data/cmrc2018_dev.json"
curl -fLSs --retry 2 https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/98d7416c24c778c2fee6e6f3006e7a073259d48f/longmemeval_s_cleaned.json -o "$data/longmemeval_s_cleaned.json"
curl -fLSs --retry 2 https://huggingface.co/datasets/AMA-bench/AMA-bench/resolve/a5777378066f53229a94557a7b192435cd027909/test/open_end_qa_set.jsonl -o "$data/ama.jsonl"
repo=https://raw.githubusercontent.com/danny911kr/REALTALK/48b3ab884a34baf659243d3188df478dd401a70a/data
for name in Chat_10_Fahim_Muhhamed.json \
  Chat_1_Emi_Elise.json \
  Chat_2_Kevin_Elise.json \
  Chat_3_Kevin_Paola.json \
  Chat_4_Emi_Paola.json \
  Chat_5_Nicolas_Nebraas.json \
  Chat_6_Vanessa_Nicolas.json \
  Chat_7_Nebraas_Vanessa.json \
  Chat_8_Akib_Muhhamed.json \
  Chat_9_Fahim_Akib.json
do
  curl -fLSs --retry 2 "$repo/$name" -o "$data/realtalk/$name"
done
```

每组输入先比对脚本内固定的 SHA-256。REALTALK 使用十个原始 JSON 按文件名字典序直接拼接后的字节。只处理预处理文本，不取图片、视频或其他附件。脚本不会解释或执行语料中的动作和命令。

## 运行与汇总

```sh
compare_memory_evidence() {
  dataset="$1"
  file="$2"
  split="$3"
  output="$work/$dataset-$split.json"
  node scripts/bench-evidence.mjs "$dataset" "$data/$file" "$split" "$output" "$work/baseline" .
  node scripts/summarize-evidence.mjs "$output" 0 1 > "$work/$dataset-$split-summary.json"
}
compare_memory_evidence locomo locomo10.json dev
compare_memory_evidence locomo locomo10.json test
compare_memory_evidence realtalk realtalk all
compare_memory_evidence longmem longmemeval_s_cleaned.json all
compare_memory_evidence cmrc cmrc2018_dev.json all
compare_memory_evidence ama ama.jsonl all
printf '%s\n' "$work"
```

保留输出目录可供复核。脚本拒绝覆盖已有结果。要反向比较已有记录，使用 `node scripts/summarize-evidence.mjs 结果文件 1 0`。保留目录下的对照检出与数据即可在新的输出路径上重复实验。LoCoMo 的 0、1、2、3 只对应前三组会话的四个互斥问题分片，与工作流编号 100、101、102、103 一一对应。不同分片可共享对话。不要把它们当作四次独立训练。

## 计分边界

1. 先构造笔记，再根据标注计算指标。查询、参考答案、证据标签不会作为索引提示。每个问题的自动引用从独立会话开始。每条只评空白归一化后的前 120 个 Unicode 码点，最多 3 条。自动引用另检查 900 码点总上限。结果保存中性路径、问题 ID、计数、命中与时间，不含对话正文。短文本本身可能不够回答问题。
2. [LoCoMo](https://github.com/snap-research/locomo) 每个会话一篇笔记，用说话者及文本。排除第 5 类对抗题，要求支持话轮非空且每个标识都能直接解析。前三组 382 题开发，其余七组 1,145 题保留。[REALTALK](https://github.com/danny911kr/REALTALK) 采用相同话轮计分，摘录由 `clean_text` 构造，728 题中 624 题有可直接使用的完整标注。其余 104 题含空标注、合并编号或范围，未猜测修复。
3. [LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) 每个问题一个隔离库，原样保留会话顺序及重复的来源标识。用 `answer_session_ids` 检查文件，用 `has_answer` 检查话轮，二者可能不完全对应。470 题有答案。另 30 题以 `_abs` 结尾，只报告是否自动展示过资料。展示相关资料不等于作出错误回答。
4. 对以上三组，`path` 表示前三项有任意正确来源。`span` 还要求摘录去掉边缘省略号后能在该来源中唯一定位，并与任一标注内容重叠至少 `min(32, ceil(该话轮长度/2))`。定位和重叠按 JS 的 UTF-16 偏移计数。短的泛化话轮同样可能计分。`coverage` 是每题命中标注话轮占比的均值。`full` 要求触及所有标注话轮，不代表完整呈现每个话轮。
5. [CMRC 2018](https://github.com/ymcui/cmrc2018) 使用 SQuAD 格式开发集。848 篇中文段落共享一个项目，3,219 个问题全部计入。`span` 要求在正确笔记覆盖至少一个标注答案的完整位置。`literal` 只要求在正确笔记的摘录里出现答案字符串。报告采用更严格的位置指标。
6. [AMA-Bench](https://huggingface.co/datasets/AMA-bench/AMA-bench) 的 208 条智能体轨迹没有逐段证据位置。按动作与观察建笔记，跳过空步，过长内容按 16 万码点分片。2,496 题保留全分母。从参考答案中选出长度至少三字符、出现在轨迹且不在问题中的不同字母数字词。统计它们在三个可见片段中的占比并逐题平均，目标词为空的题计 0。该项会奖励模板词和复述，不能和话轮或中文位置命中率混排。
7. `p95` 计时包含本地检索或一次完整 `promptRecall`，不计库构建、模型阅读和回答。两版本交替先后次序。超过 4 题的批次在记录前各预热 3 题，LongMemEval 的单题库不预热。原文位置误差和代码点裁剪分别计量。Bootstrap 按整组有放回抽样 10,000 次，在每次抽样内按题汇总差值，报告 2.5% 和 97.5% 分位。LoCoMo 只有 7 个保留组，REALTALK 的参与者还可能跨组重复，区间只描述这些组，不能代替真实用户验证。

## 工程复测与可选的阅读器验证

为保留原有五个输入适配器和计分脚本的字节，额外的 [SQuAD 2.0](https://rajpurkar.github.io/SQuAD-explorer/) 验证放在随本次报告交付的本地复验包。检索脚本的 SHA-256 为 `24782dbd7bc3e369ab9f0c58e86a81248d0af9919bd5d2de3fa5324660c6dbb6`。补充适配器只在临时目录的副本里注册第六种输入。它按原文章编号分组，每个段落独立建库，标题固定为 Session 1。题目按原顺序运行，标为 `is_impossible` 的题不参与位置命中分母，只统计自动展示次数。正题仍要求在原文中覆盖一处标注答案的完整位置。

若已有复验包，将 `KIT` 设为解压后的根目录，在上述工作目录和输入仍然可用时运行以下命令。这里比较原版和当前工作树，随包脚本另可重建初次冻结版作第三组。

```sh
current="$(pwd -P)"
curl -fLSs --retry 2 https://rajpurkar.github.io/SQuAD-explorer/dataset/dev-v2.0.json -o "$data/squad.json"
(
  cd "$work"
  python3 "$KIT/delivery/tools/build-squad.py" "$current/scripts/bench-evidence.mjs"
  node evaluate-squad.mjs squad "$data/squad.json" all squad.json "$work/baseline" "$current"
  node "$current/scripts/summarize-evidence.mjs" squad.json > squad-summary.json
)
```

原始开发集文件的 SHA-256 为 `80a5225e94905956a6446d296ca1093975c4d3b3260f1d6c8f68bc2ab77182d8`。在复验包根目录运行 `python3 verify.py` 可离线复算两版的记录。额外的抽取式与生成式阅读器使用独立的本机模型环境，具体的模型版本、提示模板、已知限制和运行命令见包内说明。主检索评测和插件运行均不需要这些权重。
