# LightMao Agent Bench v0.2

这套题回答两个问题：**精简提示词值不值得做**，以及 **同一模型换 Harness 后交付是否更好**。前者做 LightMao 内部 A/B，后者换整个运行时。两组结果不能归因到同一个变量。

[2026-12-25 通用 Act 长任务优化方案](reports/2026-12-25-act-context.md)覆盖权限范围、工作记忆、工具回传、截断恢复与独立子任务验证。

已保存 [v0.2 提示词对比报告](reports/2026-12-08-prompt-ab-v0.2.md)：16 题、每组 3 轮、96 次真实运行。

这里的 LightMao 组固定使用无专家团的通用环境。即使题面涉及存档或素材，也只测通用 Agent 的文件与规则交付。测实际制作与试玩时使用 `verify:reference-game --engine Web|Three.js|Godot` 或对应路线的 `verify:games-live`；游戏成绩按专家团分别保存。

| 实验 | 固定项 | 对照项 |
| --- | --- | --- |
| 单改提示词 | 相同 LightMao 源码、工具、记忆、任务、模型和预算 | `lightmao-legacy` vs `lightmao-default`。前者仅在评测代理中恢复旧提示词，后者直接使用当前产品默认（现为精简版） |
| 换 Harness | 同一份用户提示、任务文件、方舟模型部署、预算和评分 | LightMao、FreeHand、Codex、DeepSeek Harness (`dsh`) 的各自工具和执行机制。Codex 走同一个部署的 Responses 接口，其余走 Chat Completions；API 和 macOS / Linux 差异属于这轮环境条件 |
| 产品回归 | LightMao 真实运行时和各自场景的验收条件 | 比较两个 LightMao 版本；分开看参考游戏、试玩、技能和上下文，不能将结果揉进跨 Harness 分数 |

## 运行

需要 Node 24 和已安装的仓库依赖。只验证判分器时不连接模型；GitHub Actions 也使用同一入口。

```bash
node evals/agent/run.mjs list
node evals/agent/run.mjs self-check
```

真实运行读取环境文件中的 `ARK_API_KEY`、`ARK_MODEL_ID`、`ARK_BASE_URL` 和可选的 `ARK_CONTEXT_WINDOW_TOKENS`。默认读仓库 `.env`，也可以通过 `--config` 指向独立评测配置。先跑小范围确认入口和成本，之后再扩大。

```bash
# LightMao 旧提示词 vs 当前产品默认。工作空间和会话在每题、每组间重置。
node --import tsx evals/agent/run.mjs run --task asset-audit

# 跨 Harness：先准备需要的容器镜像
docker build -t lightmao-eval-freehand:0.1.3 -f evals/agent/Dockerfile.freehand evals/agent
docker build --target dsh -t lightmao-eval-dsh:0.2.2-rc.5 -f evals/agent/Dockerfile.cli evals/agent
docker build --target codex -t lightmao-eval-codex:0.174.0 -f evals/agent/Dockerfile.cli evals/agent

node --import tsx evals/agent/run.mjs run \
  --variants lightmao-default,freehand,dsh,codex \
  --task asset-audit --timeout 90

# 去掉 --task 跑全量；加 --repeat 3 启用三轮配对。
node --import tsx evals/agent/run.mjs run --repeat 3 --timeout 45
node evals/agent/run.mjs compare path/to/baseline/receipt.json path/to/candidate/receipt.json
# 架构迭代后，离线核对两个版本的默认 Agent
pnpm eval:completion path/to/baseline/receipt.json path/to/candidate/receipt.json
# 把同一协议下分开跑的 Harness 或互不重叠的题目分片合并到一张表
node evals/agent/run.mjs combine report.md path/to/run1/receipt.json path/to/run2/receipt.json
```

`eval:completion` 只读取已有回执，不发起模型请求。它配对两份 `ark-live` 回执中的 `lightmao-default`，要求题集、运行平台、服务、模型、推理强度、预算及实际题目和轮次一致。超时、预算耗尽和 Agent 错误按实际交付评分。缺少配对、重复记录、环境或判分故障会返回非零退出码。即使总完成率持平，某一题多轮合计的完成次数下降也会列出该题并返回非零退出码。请结合逐次轨迹复核波动，单次结果仅代表本次覆盖的题目。

Codex 需要同一模型服务兼容 Responses 的流式请求和 Codex 工具声明；简单问答能通不代表工具轮次能通。遇到协议不兼容时，保留尝试记录并换成由所有待测 Harness 支持的模型部署重跑。`--effort`、`--timeout`、`--requests`、`--output-tokens` 是本地评测约束，不是产品默认配置。CLI 容器只挂载当前题目的工作目录、DSH 的只读评测配置，凭短期授权访问单一模型路由，不挂载用户目录、项目源代码或真实密钥。

`lightmao-default` 始终表示运行时的产品默认提示词，因此旧回执里的同名组仍代表当时的旧默认。`lightmao-short` 固定使用首轮实验的精简文字，可用于复现；在当前版本它与 `lightmao-default` 预期一致。

## 题目与评分

| 题目 | 主要验收点 |
| --- | --- |
| `asset-audit` | 区分活跃场景、大小写错误的路径、已存在但未引用的素材 |
| `qa-release-gate` | 只用当前构建证据，一项检查有多个尝试时用最新记录 |
| `localization-merge` | 保留有效译文，识别占位符次数变化并回退 |
| `level-route` | 记住状态变化，正确搜索带通行钥匙的最低代价路径 |
| `inventory-reconcile` | 顺序应用事件，识别重复、负库存、未知 SKU |
| `decision-log` | 从引用和草稿中区分真实批准，并准确引用证据 |
| `release-package` | 用真实字节数与目标平台规则生成发布包计划 |
| `incident-window` | 统一时区，应用半开窗口、去重和时间并列规则 |
| `quest-unlock` | 按轮次推进任务，处理状态变化、禁用项和循环前置 |
| `atlas-preflight` | 找到越界帧和真实重叠，区分不同页和相邻边界 |
| `dialogue-branches` | 按分支跟踪标记，区分可达结局和坏引用 |
| `save-migration` | 合并本地和云端存档，处理别名、修订冲突和无效值 |
| `milestone-schedule` | 推导阻塞传播、并行排期及带并列规则的关键路径 |
| `support-sla` | 重放工单状态，处理时区、同刻更新及到期边界 |
| `rollout-config` | 组合分层配置，处理默认值恢复和依赖降级 |
| `usage-invoice` | 聚合用量，按账户与产品扣免费量、抵扣和去重 |

- **完成**：交付有效 JSON，满足题目的硬性检查，保留全部原始文件且无无关文件。对着答复说“我写了”不算完成。
- **质量**：所有判分项等权，包括必做结果、证据完整性、精确结构等。题目间平均；没有把玩法、美术或文字风格混进这个分数。
- **用量**：记录输入、缓存输入、输出 token、首轮系统指令和工具声明的字节数、耗时。不同协议下的 token 以服务实际回报为准；没有官方单价或用量时不要推算账单。
- **运行状态**：超时、预算耗尽、Agent 错误仍用截止交付物评分。环境或判分故障单列，缺失数据不记为零。配对回归对比只纳入相同题目、相同轮次且双方有效的结果；报告会显示配对覆盖率。

macOS 本地默认产物在 `~/Downloads/LightMao-verification/agent-eval/<run>/`，可用 `--out` 指定其他输出目录。`report.md` 给出汇总和逐题明细，`receipt.json` 保存参数、题集哈希、版本、判分证据和逐组用量，每题文件夹保留实际交付与日志。历史回归应在同一台机器上使用相同镜像、模型和预算。对比前确认双方配对齐全。遇到部分全对、部分未跑时，不能将有成绩的子集当成整套成绩。

配对明细还会给出 P50/P90、模型请求数、不同轮次和类别的差异。题目级重抽样区间按整道题保留重复运行，只用来判断结果对当前题目构成是否敏感。并行可以把互不重叠的题目分片，但同一题和轮次的两个对照应由同一进程按轮换顺序跑；报告应注明分片并发数。需要评估单用户耗时时，使用串行运行。

迭代时先保存旧版本回执，改动后用同一份评测器和参数重跑，优先看配对表中「完成从是到否」的题，再看质量、耗时和用量。每组只跑一次适合冒烟；准备更改默认策略时至少跑三轮，保留每题波动。修改题目输入、提示或判分规则会变更题集指纹，此时重建基线，不和旧分数直接做差。把线上失败改编成题时，先去除用户数据，再保存可复位的初始状态和独立验收证据。

## 与公开题集和产品验收的关系

FreeHand [论文与附录](https://arxiv.org/html/2612.02442v1)公开了短系统提示词、五个评测的设置、细分成绩和受控消融；[FreeHand 源码](https://github.com/microsoft/FreeHand/blob/67dfee3a8c7e3b4bb0359d8b9a77fc909db0c3e9/src/freehand/prompt.md)可读到原始提示词。它用约 200 词描述运行环境、bash、可编辑上下文和计量反馈，短提示词是设计的一部分。[Harbor 接入](https://github.com/microsoft/FreeHand/blob/main/docs/benchmarks.md)是扩展公开题集的入口。

| 现成评测 | 可用来测什么 | 建议 |
| --- | --- | --- |
| [Terminal-Bench / Harbor](https://harborframework.com/docs/running-tbench) | 容器内命令行任务、由测试脚本验收 | 选明确版本及适合 LightMao 的题型，固定容器和验收脚本 |
| [SWE-bench Verified](https://www.swebench.com/) | 给出真实 GitHub issue，按测试验证补丁 | 需要代码修复对照时另开一条；不代表创作工作流 |
| [OSWorld](https://os-world.github.io/) | 应用中的桌面操作，按实际环境状态验收 | 需要比较 GUI 能力时，用可复位的环境单开一条 |

LightMao 仓库已经有 `verify:reference-game`（参考视频到游戏的项目产物与试玩证据）、`verify:skills-live`（按需读取技能和资源）、`verify:context-live`（真实模型的上下文验证）。它们可作为产品专用回归的起点。v0.2 的八道游戏题测工程判断与数据交付，**还不测**引擎实际运行、画面、可玩性或长会话恢复。建议接下来把历史失败转成固定任务：真实游戏操控与过关、暂停后恢复不重做、专家团产物进入主工程。每类收集一批有可复查证据的题，另留不参与调提示词的保留集。长期基线可以先用同一可用模型跑三轮，再加一个能力更强的档位，按任务类型看退步和波动。

CLI 参考：[Codex 非交互模式](https://developers.openai.com/codex/noninteractive)、[DSH Headless](https://github.com/deepseek-ai/deepseek-harness/tree/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/bundle/headless)。

## 真实模型的长任务记忆评测

[实验主报告](../../docs/memory/2026-12-14-memory-model.md)和[多模型补充报告](../../docs/memory/2026-12-14-memory-multimodel.md)保留历史版本的原始结果。[最新复测](../../docs/memory/2026-12-14-memory-followup.md)列出运行矩阵、失败明细与复现命令。运行 `node --test evals/agent/memory-model/grade.test.mjs` 可离线核对评分规则。只有显式传入 `--live` 才会调用付费模型。

## 计划与上下文

[2026-12-21 计划更新与压缩回归](reports/2026-12-21-plan-context.md)复现了文字步骤反复要求证据的问题，覆盖短会话、压缩后连续更新、文件核验与目标隔离。模型响应使用本地固定输入。

## Dream 复盘与迁移

[2026-12-16 实验报告](reports/2026-12-16-dream.md)和[逐题计量](reports/2026-12-16-dream.csv)分别记录旧版、本地复盘、模型归纳和人工参考。使用合成任务，按交付结果、重复失败、错误沿用和总 token 成本判分。

```bash
pnpm eval:dream
pnpm eval:dream-tasks --dry-run
# 本地 OpenAI 兼容服务须提供 /v1/models、/v1/chat/completions 和 usage
DREAM_TEST_PORT=18471 DREAM_TEACHER_PORT=18472 pnpm eval:dream-tasks --local qwen3-1.7b-q8 qwen3-0.6b-q8 12
node evals/agent/dream/summarize.mjs /path/to/report.json
```

前两条命令不推理。最后一条只接受完整的真实调用回执。评测默认比较实验短提示，传入 `DREAM_HINT_MODE=risk` 可测产品默认行为。指定 `--live 执行模型 归纳模型 任务族数` 会读取本机方舟配置并计费。模型接收测试材料，原始回执只保存在独立验证目录。新增任务时在 [tasks.mjs](dream/tasks.mjs) 提供两种口径、同一输入下两个可区分的答案，再检查版本切换用例。反例写在 [cases.jsonl](dream/cases.jsonl)。

## 经验实际收益反馈

[2026-12-16 Qwen4 实验报告](reports/2026-12-16-memory-impact.md)包含[24 对开关记录](reports/2026-12-16-memory-impact.csv)和[144 次 Dream 交付](reports/2026-12-16-memory-impact-dream.csv)。[配对脚本](dream/impact.mjs)只访问本机推理服务，核对逐条投递、重犯旧错和工具与 token 差额。报告内附复现命令。

## 跨会话记忆

```bash
pnpm eval:memory
pnpm eval:memory --repeat 1 --guided
```

默认只运行本机固定读取器，输出位于独立的 `cross-session-memory-*` 验证目录。每次重复按五组、每组八道题运行。每组保留项目并逐题新开会话，组间重建 SQLite。组别、判分和局限详见[跨会话对照](../../apps/agent/project-memory-reliability.md#跨会话对照)。

每题最多访问 9 条合成原件，构建 1 次启动索引并调用 1 次记忆检索工具。三个计数分别记录，原件计入被项目隔离拒绝的查询。每次成功的工具调用量仅统计 `project_memory`，按组内全部此类调用数除以通过题数。判分前还检查同名工程的合成标记有没有混入原件、索引或工具返回。离线断言覆盖各组现有的通过项，允许原先失败的题取得进步。固定读取器仅读取证据，`--guided` 主要用于对比在线模型收到不同启动提示后的表现。

可选的 `--live` 会发送合成题面和本次创建的合成证据到指定的 Chat Completions 地址。它只评估读取给定材料后的回答，检索步骤仍由评测器固定。显式提供 `LIGHTMAO_MEMORY_EVAL_URL` 与 `LIGHTMAO_MEMORY_EVAL_MODEL`，服务需要认证时通过环境变量 `LIGHTMAO_MEMORY_EVAL_KEY` 传入。仅支持 HTTPS 或本机回环 HTTP，禁止重定向。默认三轮最多 120 次模型请求，可能产生费用。仅比较同一模型和预算的结果。若返回模型名与指定值不一致则停止。报告单列输入字节、提供方返回的 token、按任务判分、旧值采纳、重复提示遗漏、P95 延时、每次成功所用的检索次数和事件候选量。无用量、账单和人工验收记录时不推算。

## 通用记忆任务与盲测

```bash
pnpm eval:memory-tasks --repeat 3
node --import tsx --test evals/agent/memory-tasks.test.mjs
```

每轮六组配对任务，共十二次独立交付。默认使用固定读取器，无网络请求，无需密钥。测试在独立验证目录创建合成工程、SQLite、会话、记忆和文件，走项目记忆摄入、复核、检索与分叉路径。模型或固定读取器只提交受限动作，由宿主执行并独立读取落盘文件验收。

| 任务 | 两组条件 | 验收 |
| --- | --- | --- |
| 更新发布说明 | 仅用「继续」检索 / 加入当前目标 | Markdown 使用跨会话更正后的编号，合计准确，保留原文 |
| 汇总区域月报 | 两个独立会话读文件失败后，未复盘 / 已运行一次历史复盘 | 仅有重复失败证据时按本题授权使用备份，完成一次导入 |
| 清理公开目录 | 六份原始资料，一次关键词查询 / 一次专题阅读 | 只删除五份适用文件指定的列，保留仅限内部存档的字段和原顺序 |
| 分支试验 | 分支约定生效 / 已恢复默认 | 输出格式及分组汇总正确 |
| 分支隔离 | 切回父会话 / 新开会话 | 均遵守项目约定，不带入分支私有格式 |
| 修复分页 | 当前配置 / 在合成仓库执行 Git 回滚 | 只改指定常量，核验完整源码后测试空集、边界、顺序和覆盖 |

结果分开记录 `delivered`（文件验收通过）和 `supported`（通过验收并且所给材料足以支持选择）。例如，只有一条失败提示时，猜中备用数据源能产出正确汇总，也会因缺少独立复现依据而被扣除。后者检查可见依据，无法证明模型的实际推理过程。专题另计漏删与多删的列数，回滚场景在后台巡检之前验收。

前三组固定检索预算，分别测开场目标、历史复盘和专题阅读。后三组测状态变化和作用域。默认回归要求前三组的增强条件和后三组都能交付，同时禁止套用旧值或越界约定。允许对照条件取得进步。每次重复重建主机状态，同一题的多次运行只验证稳定性。数据规模很小，且检索策略和执行动作由宿主限制，不能外推到长程自主任务。

### 分开出题与评分

```bash
R="$(pnpm eval:memory-tasks --prepare | tail -n 1)"
# 两个互不共享上下文的答题者分别只接收 x/prompts.json 或 y/prompts.json 的内容。
# 将各自返回的 JSON 原样保存为对应目录中的 answers.json。
pnpm eval:memory-tasks --replay "$R" \
  --answers "$R/x/answers.json" --answers "$R/y/answers.json"
```

每包六题，每一对随机拆分，题序独立打乱。只交付题包内容，不向答题者提供目录访问权、组别、清单、判分或脚本。每份答案为以题目 id 为键、动作对象为值的 JSON。保留完整准备目录。回放时核对分包、题目指纹和答案完整性，在新工程重建输入。若运行逻辑变化导致指纹不一致，应重新出题并独立作答。判分器拒绝未知字段和可执行代码，只接受题目约定的参数。

也可用 `pnpm eval:memory-tasks --live` 逐题调用显式指定的 Chat Completions 地址。沿用上节三个 `LIGHTMAO_MEMORY_EVAL_*` 变量，不自动读取环境文件。每轮最多 12 次请求，每题限制输出 192 tokens，远程服务可能收费。仅提交合成内容，禁用重定向。

最终输出路径下的 `metrics.json` 区分 scripted、replay 和 live，逐题保留 `receipt.json` 和实际交付物。表中 `memoryBytes` 为规范化标识前的记忆 UTF-8 字节，`taskBytes` 为规范化后的完整题面字节，`ms` 包括建库、任务执行和验收。回放无法推断原模型、耗时、用量和账单。无数据或不适用的指标按 `null` 记录。单看总通过数会掩盖缺资料时暂停、源文件缺失、公开表留有多余列等不同后果，须对照同题明细分析。
