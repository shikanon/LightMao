# LightMao Agent Bench v0.2

这套题回答两个问题：**精简提示词值不值得做**，以及 **同一模型换 Harness 后交付是否更好**。前者做 LightMao 内部 A/B，后者换整个运行时。两组结果不能归因到同一个变量。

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
# 把同一协议下分开跑的 Harness 或互不重叠的题目分片合并到一张表
node evals/agent/run.mjs combine report.md path/to/run1/receipt.json path/to/run2/receipt.json
```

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

## 跨会话记忆

```bash
pnpm eval:memory
pnpm eval:memory --repeat 1 --guided
```

默认只运行本机固定读取器，输出位于独立的 `cross-session-memory-*` 验证目录。每次重复按五组、每组八道题运行。每组保留项目并逐题新开会话，组间重建 SQLite。组别、判分和局限详见[跨会话对照](../../apps/agent/project-memory-reliability.md#跨会话对照)。

每题最多访问 9 条合成原件，构建 1 次启动索引并调用 1 次记忆检索工具。三个计数分别记录，原件计入被项目隔离拒绝的查询。每次成功的工具调用量仅统计 `project_memory`，按组内全部此类调用数除以通过题数。判分前还检查同名工程的合成标记有没有混入原件、索引或工具返回。离线断言覆盖各组现有的通过项，允许原先失败的题取得进步。固定读取器仅读取证据，`--guided` 主要用于对比在线模型收到不同启动提示后的表现。

可选的 `--live` 会发送合成题面和本次创建的合成证据到指定的 Chat Completions 地址。它只评估读取给定材料后的回答，检索步骤仍由评测器固定。显式提供 `LIGHTMAO_MEMORY_EVAL_URL` 与 `LIGHTMAO_MEMORY_EVAL_MODEL`，服务需要认证时通过环境变量 `LIGHTMAO_MEMORY_EVAL_KEY` 传入。仅支持 HTTPS 或本机回环 HTTP，禁止重定向。默认三轮最多 120 次模型请求，可能产生费用。仅比较同一模型和预算的结果。若返回模型名与指定值不一致则停止。报告单列输入字节、提供方返回的 token、按任务判分、旧值采纳、重复提示遗漏、P95 延时、每次成功所用的检索次数和事件候选量。无用量、账单和人工验收记录时不推算。
