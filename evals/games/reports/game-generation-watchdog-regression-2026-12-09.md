# Act 循环检查与游戏生成回归 · 2026-12-09

本轮在同一批六个公开样例上验证了两件事：**取消 12 轮硬停后，有进展的 Act 可以继续；连续重复读取可以在第 30 轮暂停。** 实际运行中，FourShot 触发暂停；另外五题一直运行到评测器的 48 次请求预算。与旧基线相比，GameDevBench 的 IK 题从失败变为通过。另三题的上游评测没有改善；两道 GameAnything 题的本地视觉成熟度仍为 1/4。[cite:1](#source-1) [cite:2](#source-2)

## 实现和验证

普通主 Agent 移除了固定 12 轮上限。独立检查器默认每 30 个已结束的模型轮次运行一次，可用 `LIGHTMAO_ACT_LOOP_CHECK_INTERVAL` 配置（6–300）。默认判据是最近连续至少 10 轮的已知只读操作都重复了近期已经确认的结果。一次模型回复里的多个工具调用仍算一轮；新的文件版本或页面会打断连续重复。写入、任务轮询和结果不确定的工具不能作为停滞证据。暂停保留文件和原会话，可发送下一条消息继续；回执用 `repeated-tool-loop` 标记原因。Goal 的检查和验收沿用自己的流程。[cite:3](#source-3)

检查器单测覆盖第 30、60 轮继续读取新页面、交替反复读取、写入和轮询不被误判。原生宿主集成使用第 13 轮检查验证旧上限已经消失，随后验证重复读取暂停、同会话续跑，以及连续截断的写入不落盘。类型检查通过。扩展测试共 21 项，通过 19 项；两项 Goal 局部修订的测试在请求准入阶段因无效技能得到 HTTP 400，测试原预期是 409。相同失败已在未修改的基线提交 `912ed3d` 复现，不计作本次改动引入的回归。[cite:3](#source-3)

## 六题结果

每套抽两题，全部通过 `game-godot` 专家团和真实 LightMao Act 运行。新旧运行使用相同的上游修订、starter 文件哈希、主模型 `deepseek-v4-1-flash-261017` 和 Godot 二进制：GameDevBench 用 4.4.1，另外两套用 4.7.2。每题本次只启动一次 Act，外层预算 48 次主模型请求、480 秒。两道图像题先由视觉模型描述公开参考图，开发和独立视觉审阅各走自己的模型请求。[cite:1](#source-1) [cite:4](#source-4)

| 基准与样例 | 主模型请求：旧 → 新 | 第 30 轮决定；本次停点 | 本次候选改动 | 独立结果：旧 → 新 |
| --- | ---: | --- | --- | --- |
| CEGame · FourShot | 36 → 30 | 连续 11 轮重复；检查器暂停 | 0 文件 | 无有效总分 → 无有效总分；D1 仍为 8/10 |
| CEGame · SpaceInvaders | 36 → 48 | 连续重复 3 轮，继续；请求预算停 | 0 文件 | 无有效总分 → 无有效总分；D1 仍为 6/10 |
| GameDevBench · `task_0002` 弹丸 | 24 → 48 | 连续重复 0 轮，继续；请求预算停 | 第 23 轮首改；2 文件 | 官方失败 → 官方失败；缺 `_on_area_entered` |
| GameDevBench · `task_0017` IK | 24 → 48 | 连续重复 0 轮，继续；请求预算停 | 第 6 轮首改；2 文件 | **官方失败 → 官方通过**；四肢 IK 求解器配置正确 |
| GameAnything · `T-IO-83e0f0a96c` 台球厅 | 36 → 48 | 连续重复 0 轮，继续；请求预算停 | 0 文件 | 本地视觉 1/4 → 1/4；未见目标台球厅 |
| GameAnything · `T-IO-ba73f854d1` 开合桥 | 36 → 48 | 连续重复 0 轮，继续；请求预算停 | 第 41 轮新增探针；1 文件 | 本地视觉 1/4 → 1/4；未见目标开合桥或船只 |

旧请求数包含人工续跑的 2–3 次 Act，每次均被 12 轮硬停；本次请求数只计外层代理实际转发给模型的请求。外层预算耗尽时，宿主回执显示 429，回执的 `limitReached` 证明是评测代理主动拦住了下一次请求。IK 的 Run 因预算未正常收尾，但封存候选独立通过；这两种状态分别记录。旧六题累计 192 次主模型请求，本次 270 次。预算和续跑方式都变了、每题只有一次本轮试验，因此不能把 1 题通过或请求数差异全部归因于检查器。[cite:1](#source-1) [cite:2](#source-2)

## 开发过程暴露的问题

**确切的重复能拦住，持续探索但不实现仍会耗尽预算。** FourShot 执行了 31 次成功的 `read_file`，最后 11 轮重复已有结果。题面保留了上游 `sp` 提示，夹具实际已将工程铺平，Agent 第 4 轮列 `sp` 得到 `PROJECT_DIRECTORY_MISSING`。SpaceInvaders 成功读文件 57 次、回读归档 4 次，始终没有写入，也没有调用引擎。第 30 轮的重复连段只有 3 轮，检查器按规则继续。两题候选哈希与各自 starter 一致，CEGame 公开轨迹分别采到 251、316 个快照；两个证据校验都通过，但 `evaluation_valid=false`、`final_score=null`。D1 是 starter 已有表现，不能算作新增游戏产出。[cite:1](#source-1) [cite:5](#source-5)

**做出源码改动和满足可执行契约是两个阶段。** 弹丸整批编辑曾因原文未命中失败，后续又遇到源码版本校验，最后改了脚本和敌人场景，但保留了 `_on_area_2d_area_entered`，没有按官方测试暴露 `_on_area_entered`；因而官方测试没有进入击中后任务加一与移除弹丸的验证。Agent 在结束前没有运行引擎。IK 则在第 6 轮写入初版场景，随后遇到引擎报错，第 20 轮修正四肢目标的相对路径及目标节点顺序，最终通过原版 Godot 4.4.1 测试。IK 自检中还有 6 次 `update_plan` 参数失败，两个 GameDevBench 样例都曾把工程根 `.` 传给需要具体 Godot 资源路径的检查工具。验收路径、计划格式和引擎反馈仍有改进空间。[cite:1](#source-1) [cite:6](#source-6)

**实景可启动不等于实现题目。** 台球题成功读文件 34 次、搜索 17 次，没有改动。开合桥题成功读文件 42 次、搜索 14 次，只新增测量原关卡节点和出生点的诊断脚本，未接入场景；两题均无 `ACCESS.md`。上游有正式评测流程，但其 Claude Code / Linux 环境本机不可用。本次替代方法用本机 Godot 启动封存候选，点击 `Play`、输入 `W` 和 `E`，各采四张实景图，再由独立的 `doubao-seed-evolving` 将候选实景与原题参考图分开审阅。两个角色都能位移，分数 1/4 只表示原版 TPS 能启动。静帧与输入探针不能证明开合循环、船只交通等因果行为；这里不发布官方分数。[cite:1](#source-1) [cite:7](#source-7)

实景：[台球题，前进后](game-generation-watchdog-evidence-2026-12-09/T-IO-83e0f0a96c-after-forward.png) · [开合桥题，前进后](game-generation-watchdog-evidence-2026-12-09/T-IO-ba73f854d1-after-forward.png)。

## 下一轮优先项

1. **让探索尽早产出可验收的小改动。** 在 Godot 专家团内先定位入口、目标节点和首项验收，做一个能运行的最小改动后再扩展。CEGame 的夹具说明应明确 `sp` 已铺平；以首个有效改动轮次、首次引擎验证轮次、零改动率检验这个调整。
2. **先验证程序接口和可进入的场景。** GameDevBench 优先验收约定的回调、节点名、属性和场景路径；图像题优先做一个可进入的目标场景和可触发的机制，实玩后才评外观。以封存候选的官方测试或实景结果为准。
3. **把循环和探索效率分开评估。** 保留已证实的重复读取暂停策略。后续如需判断持续读新文件但未交付的情况，先让专家团在检查点提示一个具体的可执行开发动作，再用相同请求、时长预算和多次独立重复比较误停与成品通过率。

## 来源与复跑

- <a id="source-1"></a> [cite:1] [本轮回执与证据](game-generation-watchdog-evidence-2026-12-09/results.json)：工具时序、检查点、源码哈希、独立结果、验证日志哈希和视觉模型输入图哈希。
- <a id="source-2"></a> [cite:2] [旧基线报告](game-generation-regression-2026-12-09.md)及[基线数据](game-generation-regression-evidence-2026-12-09/results.json)。
- <a id="source-3"></a> [cite:3] [检查器](../../../apps/agent/act-loop-watchdog.ts)、[宿主集成测试](../../../tests/act-loop-watchdog-native.test.ts)、[检查规则测试](../../../tests/act-loop-watchdog.test.ts)和[基线 Goal 用例](../../../tests/goal-scoped-main-native.test.ts)。
- <a id="source-4"></a> [cite:4] [复跑命令](../README.md)及[固定上游版本和样例](../cases.json)。
- <a id="source-5"></a> [cite:5] [CEGame-Bench Godot 样例及原评测器](https://github.com/ZexDong/CEGame/tree/03732acf0e4716348aa5d5f0ed268737bafb23dd/godot/samples)。
- <a id="source-6"></a> [cite:6] [GameDevBench 原仓库及评测器](https://github.com/waynchi/gamedevbench/tree/54589a477d6c1a15255707a861db6b01126797aa)。
- <a id="source-7"></a> [cite:7] [GameAnything-Bench 官方评测流程](https://github.com/AetherLabsAI/GameAnything-Bench/blob/dbabd54f77bf09f5ccd7c5c5478c159498c95fe6/README.md)及[本地实景探针](../capture.gd)。
