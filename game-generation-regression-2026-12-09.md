# LightMao 公开游戏基准抽测与 Act 轮数评估

2026-12-09 · Godot 游戏制作专家团 `game-godot`

**建议保留执行预算，把统一的 12 轮硬停止改为第 12 轮检查点。** 本轮 6 个样本进入 Act 后，首轮都停在 12 次模型请求。续跑让弹丸和 IK 两题产生了改动，但仍未通过官方测试；两题 CEGame 与两题 GameAnything 各跑到 36 次请求，候选仍与原工程相同。12 轮会提前截断开发，只提高上限则可能把成本花在同一批读取和检索上。

## 1. 抽测结果

固定[三套上游版本和题号](evals/games/cases.json)，每套选两题。实际运行 LightMao 本地 Agent、方舟 `deepseek-v4-1-flash-261017` 和项目的 Godot 专家团。模型每次可发多个工具调用；表里的请求数是主模型请求数。24/36 次是**同一次试验中的多个原生 Act**，每个 Act 仍受 12 轮限制。CEGame 和 GameDevBench 还各跑了一次独立的单 Act 对照；GameAnything 在同一试验内记录了第一个 Act 的停点。开发耗时不含输入图预处理、独立判分或视觉审阅。

| 样本 | 单 Act / 续跑请求数 | 续跑开发耗时及变化 | 独立结果 |
| --- | --- | --- | --- |
| CEGame · `FourShot`：多关卡射击 | 12 / 36 | 75.8 秒；0 个文件变化 | 官方原生轨迹 `incomplete`，D1 为 8/10；无有效总分 |
| CEGame · `SpaceInvaders`：街机首关胜利循环 | 12 / 36 | 73.4 秒；0 个文件变化 | 官方原生轨迹 `incomplete`，D1 为 6/10；无有效总分 |
| GameDev · `task_0002`：弹丸碰撞和任务进度 | 12 / 24 | 44.5 秒；改了 `scripts/projectile.gd` | 原工程与候选均未通过：`Projectile must react to enemies inside _on_area_entered` |
| GameDev · `task_0017`：四肢 IK | 12 / 24 | 134.8 秒；改了主场景并新增自检脚本 | 原工程缺 `Hand_R_IK`；候选通过节点存在检查，停在 `Hand_R_IK must enable magnet` |
| GameAnything · `T-IO-83e0f0a96c`：台球厅 | 12 / 36 | 143.9 秒；0 个文件变化 | 本地原生探针可启动和移动；视觉 1/4，仅原工程画面，未见台球厅 |
| GameAnything · `T-IO-ba73f854d1`：可操作开合桥 | 12 / 36 | 277.1 秒；0 个文件变化 | 本地原生探针可启动和移动；视觉 1/4，仅原工程画面，未见目标桥或船 |

三套都有上游评测器。[CEGame 的 Godot 样本](https://github.com/ZexDong/CEGame/tree/03732acf0e4716348aa5d5f0ed268737bafb23dd/godot/samples)在本机完成公开轨迹采集，证据格式通过校验，主判定仍有未解决检查点；D1 来自与 starter 逐字相同的候选。采集适配器为每次引擎启动使用独立临时目录，跨进程持久化的检查不能从本次记录确认。[GameDevBench 官方测试](https://github.com/waynchi/gamedevbench/tree/54589a477d6c1a15255707a861db6b01126797aa)在要求的 Godot 4.4.1 上产生了明确失败标记。IK 的旧回执导出曾在收集引擎附件时出错；导出逻辑已改为读取完整引擎任务并允许无附件，正式判分取原工作区的准确哈希快照，没有把导出故障当成测试失败。

[GameAnything 官方流程](https://github.com/AetherLabsAI/GameAnything-Bench/blob/dbabd54f77bf09f5ccd7c5c5478c159498c95fe6/README.md)需要它的容器和 Claude 判官，本机未具备该环境。替代检查在 Godot 4.7.2 复制候选、启动窗口、点击 `Play`、输入 `W` 和 `E`，采集四个时间点的实景和角色坐标，再交给独立视觉模型 `doubao-seed-evolving`。参考图只作对照。哈希证明两题没有新增实现；角色位移证明原版 TPS 可以操作，不能证明台球厅、桥梁或交通循环。台球题第一次在输入图理解阶段超时、没有进入 Act；表内是重试后完成的开发运行。

附件：[逐题 JSON 回执](game-generation-regression-evidence-2026-12-09/results.json)、[台球厅候选实景](game-generation-regression-evidence-2026-12-09/billiards-after-forward.png)、[开合桥候选实景](game-generation-regression-evidence-2026-12-09/bridge-after-forward.png)。两张图都是输入 `W` 后从候选引擎保存的原帧，都显示了原版 TPS 场景。

## 2. Agent 在开发中出了什么问题

- **探索没有过渡到交付。** FourShot 续跑成功调用 `read_file` 55 次；SpaceInvaders 成功调用 `read_file` 48 次、`read_tool_result` 11 次。两者都没有调用写入或 Godot 验证。把上游 `sp/` 工程铺平到根目录后，题面仍有原目录提示，SpaceInvaders 曾读取不存在的 `sp`；两题还出现了 `limit=6000`，而工具上限是 4000。夹具路径、工具参数和过多读取都有可复跑的证据，尚不能单独归因于模型、提示词或框架。
- **改动没有覆盖验收。** 弹丸题新增了 `area_entered` 信号连接，但测试使用的 `_on_area_entered` 仍不存在；公开测试还检查更新击杀进度以及释放弹丸。本次没有本地引擎自检。IK 题加了四个 `SkeletonIK3D` 节点，但写入 `magnet = true`；Godot 的有效开关是 `use_magnet`，场景运行后的属性为假。Agent 自己跑了两次脚本，两次都未成功。官方测试在首个失败项停下，其他 IK 属性不能视为已通过。
- **在大工程里仍以扫描为主。** 台球题 17 次成功读取文件、9 次展开工具归档，`update_plan` 因缺少必要结构失败；开合桥题 29 次成功读取文件、13 次列目录、11 次搜索。两题没有写文件、没有执行引擎任务，也没有新增 `ACCESS.md`。输入图识别成功仅说明素材进入了模型，不能替代实现和试玩。

这份结果可作为今后回归的基线。样本数量、引擎路线和运行重复次数都有限；它无法证明相较旧版本已经退化，也不能用来解释上一轮通用任务里不同框架的平均耗时。

## 3. FreeHand、Codex、Pi 怎么限制执行

这里的「轮」指一次模型响应，加上该响应触发的那批工具。一个用户回合可以有很多这样的循环。每条命令的超时、上下文窗口、重试次数、整项任务花费，属于另外几种预算。

| 框架、核对范围 | 是否有同类的固定轮数设置 | 如何收口 |
| --- | --- | --- |
| **LightMao 当前 Act** | [主 Agent `finishTurn`](apps/agent/server.ts#L7289) 在没有持久 Goal 时计数。第 12 轮已执行当轮工具；若回复仍要求工具，宿主不再请求下一轮并[标记失败](apps/agent/server.ts#L8456)。正好第 12 轮已给出最终回答则可正常完成。连续两次输出截断也有单独停点。 | 有持久 Goal 的运行走独立进度和验收策略，不能按 12 轮解释；本次测的是普通 Act。 |
| **Microsoft FreeHand 0.1.3** | 有 `max_turns`。此前对测用的 `-p` 无界面模式走运行时默认 **1000** 轮；交互会话显式设 `None`，不设实际固定轮数。 | 还可设 `max_cost_usd`，默认未设。无工具的最终回复、取消、工具超时与重试是分开的退出或恢复机制。[版本包](https://pypi.org/project/freehand-ai/0.1.3/)内核对了 `freehand/runtime/agent.py` 的 `DEFAULT_CONFIG`、`run_turn`，以及 `freehand/session.py` 的 `new_config` 和 `cli.py` 的 `-p` 入口。 |
| **OpenAI Codex CLI 0.174.0** | 核对[这版公开主循环](https://github.com/openai/codex/blob/2d42293d1d32079068f1e4ed8aa70fdbf146ec01/codex-rs/core/src/session/turn.rs#L558)与[配置参考](https://developers.openai.com/codex/config-reference/)，未发现普通 `exec` 与 LightMao 类似的默认低轮数硬上限。 | 根据是否有后续工具或输入推进，可取消，处理预算耗尽、上下文压缩及停止钩子。OpenAI 的[工程说明](https://openai.com/index/unrolling-the-codex-agent-loop/)也区分用户回合和内部循环；公开 CLI 结论不外推到托管端限制。 |
| **Pi Agent Core 1.4.0** | [Pi 原生循环](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/agent/src/agent-loop.ts#L175-L331)没有默认 `maxTurns`。这是 LightMao 当前实际依赖的版本。 | 有工具结果、排队输入或宿主要求时继续；无后续则自然结束。宿主可用 `finishTurn` 结束、用 `prepareNextTurn` 更新上下文，并接受取消。Pi CLI 的[自动压缩](https://github.com/earendil-works/pi/blob/4a080252f06caf63a525d7873c5d94d3c23887e0/packages/coding-agent/docs/compaction.md)是上下文管理。LightMao 的 12 来自宿主策略。 |

此前通用对测另有外层墙钟和模型请求上限；FreeHand 的 1000 是包内默认，它在对测里并没有得到 1000 次请求。以上比较的是停止策略，不是速度因果结论。

## 4. 建议如何调整和验证

1. **12 轮做检查点。** 运行有新增证据时就续同一 Act：例如找到之前未核对的入口、提交有效源码差异、或获得新的引擎结果。没有进展时，结合文件哈希、路径和读取区间识别同版本反复读同一页、同一错误参数、同一无效验证；先给一次具体纠偏，再停为「未完成，可继续」。发现需要权限或真实外部结果未知时，按各自原因暂停。小任务答完自然结束；整游戏的持久目标仍走 Goal。
2. **批量运行保留显式预算。** 预算按模型请求、累计费用或 token、单工具与整体墙钟分别计量；昂贵的图像和视频另计。运行状态区分 `已完成`、`预算耗尽/可续`、`无进展`、`工具或模型故障`。默认值以本地 A/B 校准；直接改成 36 或取消所有上限都缺少本轮数据支持。
3. **固定题目做三组对照。** A：现有 12 硬停；B：只把单 Act 的轮数放宽；C：第 12 轮做进展检查。B、C 在同一外层请求、花费与时间预算内跑，三组固定模型、提示、专家团、工具和原工程，并记录多次独立试验。留意首个有意义改动和第一次独立引擎验证发生在第几轮，同时比较官方通过率、零改动率、重复工具次数、每个通过任务的成本及小任务 P50/P95 延迟。24/36 次人工续跑给出了候选基线，不能代替这项单 Act 对照。
4. **把失败点做成回归门槛。** CEGame 候选至少有实质改动并能跑关键轨迹，再用有效 D1–D6 总分比较；弹丸和 IK 必须得到真实 `VALIDATION_PASSED`；开放题需要 `ACCESS.md`、可到达的题目场景及相应玩法证据。桥题至少实际执行两次「升桥—船通过—落桥」并记录状态。视觉审阅辅助观察呈现，单帧不替代行为测试。

复跑入口见[公开游戏回归样本使用说明](evals/games/README.md)。本次新增入口的六题枚举、脚本语法和项目 TypeScript 检查通过，专家团作用域、现有基准中继及 Godot 启动证据相关的 12 项自动测试通过。产品的 Act 上限保持现状，本报告给出的是变更建议和验证标准。
