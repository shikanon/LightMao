# 公开游戏回归样本

这个小样本用项目打包的 Godot 游戏制作专家团和真实 LightMao Act 路径，覆盖三种任务。每套两题，适合在改提示词、工具或循环策略后复跑；不能据此推断完整基准排名。版本和题号见 [`cases.json`](cases.json)。

| 来源                                                                     | 固定题目                                           | 判定                                                                                                                                |
| ------------------------------------------------------------------------ | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| [CEGame-Bench](https://github.com/ZexDong/CEGame)                        | `FourShot`、`SpaceInvaders`                        | 原版公开轨迹、D1–D6 和 `validate_score --check-evidence`。`evaluation_valid=false` 或 `final_score=null` 表示没有可比总分。         |
| [GameDevBench](https://github.com/waynchi/gamedevbench)                  | `task_0002` 弹丸、`task_0017` IK                   | 上游测试场景和输出解析器，使用 Godot **4.4.1**。只有明确的 `VALIDATION_PASSED` 算通过，进程退出码不等于游戏功能通过。               |
| [GameAnything-Bench](https://github.com/AetherLabsAI/GameAnything-Bench) | `T-IO-83e0f0a96c` 台球厅、`T-IO-ba73f854d1` 开合桥 | 上游有 Claude Code / Linux 环境和任务 rubric。本地脚本提供 macOS Godot 实景操作探针和独立视觉审阅，单列为替代诊断，不发布官方得分。 |

### 单题流程

安装项目依赖，配置 `ARK_API_KEY`（可用 `.env`，也可设 `ARK_BASE_URL`、`ARK_MODEL_ID`、`ARK_VISION_MODEL_ID`）。准备与 `cases.json` 对应的上游版本，放在项目之外。CEGame 只需稀疏检出 `godot/samples/FourShot`、`godot/samples/SpaceInvaders`；GameAnything 还需固定版本的 [`godotengine/tps-demo`](https://github.com/godotengine/tps-demo)，参考图按 Hugging Face 版本下载并校验 SHA-256；GameDevBench 按题下载自带夹具。各命令的输出目录必须不存在。运行带图形的判定需要可用的 macOS 桌面会话。

```bash
pnpm verify:games-bench list
case_dir="$(node scripts/verification-output.mjs games-bench)"
godot="/path/to/Godot-4.4.1.app"

python3.12 -B evals/games/prepare.py task_0002 --output "$case_dir/prepared"
# CEGame 用 FourShot --cegame /path/to/CEGame；GameAnything 增加
# --gameanything /path/to/GameAnything-Bench --tps /path/to/tps-demo。
# 本次这两套选用 Godot 4.7.2；对照时应固定相同引擎版本。
pnpm verify:games-bench run --case task_0002 \
  --prepared "$case_dir/prepared" --output "$case_dir/run" \
  --godot "$godot" --seconds 300 --chat 48
python3.12 -B evals/games/grade.py --prepared "$case_dir/prepared" \
  --project "$case_dir/run/candidate" --output "$case_dir/grade" --godot "$godot"
```

上面的 `case_dir` 在 macOS 本地默认建在 `~/Downloads/LightMao-verification/`，本次验证的源码、素材、评分和截图集中在这里。没有 pnpm 时可直接用 `node --import tsx evals/games/run.mjs list` 或将 `list` 换成相同的 `run` 参数。把 `--project` 改为 `$case_dir/prepared/project` 可单独判分原始工程，用来识别已有玩法、启动异常或评测器问题。CEGame `--trajectory` 可指定单条上游轨迹，`--headless` 只用于行为诊断。GameAnything 的窗口探针尝试点击 `Play` 后输入 `W`、`E`，并记录实景和玩家位置；如果题目入口不同，需要按候选的真实入口补看。调用独立视觉审阅：

```bash
node --import tsx evals/games/review.mjs --prepared "$case_dir/prepared" \
  --grade "$case_dir/grade" --output "$case_dir/visual-review.json"
```

每次运行使用新账号、新工程和单次普通 Act。`--seconds`、`--chat` 是评测外层预算；Act 单独按 `LIGHTMAO_ACT_LOOP_CHECK_INTERVAL`（默认 30）检查无进展。回执会区分宿主循环暂停、模型错误和评测预算停点。公开参考图先转成带不确定项的文字观察供 Act 使用，评审另读候选实景，区分题目参考图与实际截图。测试隔离了项目和评测器，并关闭生成媒体请求；这组样本只比较当前启用能力。

`receipt.json` 保存模型请求、原生运行状态、文件变化和源码哈希；`candidate/` 是封存候选；`grade.json` 保存独立结果；视觉审阅记录实际发送图像的哈希。模型运行、引擎运行、官方测试和视觉审阅的成功状态分别解读。原题、模型串流和 `trace.private.json` 留在运行目录，不提交到仓库。

六题实测：[Act 循环检查回归报告](reports/game-generation-watchdog-regression-2026-12-09.md) · [旧 12 轮基线](reports/game-generation-regression-2026-12-09.md)。

## 桌面端任务回归

2026-12-22 · [《逐光》网页小游戏复盘](reports/2026-12-22-lumen-run.md) · [18 条用例](reports/2026-12-22-lumen-run-cases.csv) · [40 条失败明细](reports/2026-12-22-lumen-run-failures.csv)。覆盖 Windows 视觉核验、动作回放、停滞检测和交付。
