# 参与 LightMao 开发

所有改动通过 Pull Request 合并到 `main`。有仓库写入权限时，从最新的 `origin/main` 切出分支；外部贡献者请先 Fork，再从自己的分支向 `shikanon/LightMao:main` 提 PR。

```bash
git fetch origin
git switch -c fix/short-description origin/main
# 修改、验证并提交后：
git push -u origin fix/short-description
```

提交 PR 前先运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。日常用 `pnpm test` 验证 Agent 与对话功能。GitHub Actions 的 `Build and core tests` 在构建后运行 `pnpm test:core`，额外覆盖认证、计费、调度、任务恢复和评审等行为。新增关键逻辑测试时，按范围加入[测试清单](scripts/test-suite.mjs)的 `unitTests` 或 `coreTests`。

界面变更按需选择 [README](README.md#验证) 中的静默专项，优先断言用户操作的结果，避免为每个按钮和布局细节增加回归。引擎、原生交互和真实模型按改动范围专项验证。Agent 架构调整请说明任务完成率的对比范围、退步项和未验证部分，已有可比回执可用[离线对比](evals/agent/README.md)复核。

修改工具、权限或错误处理时，请对照[权限与任务恢复的设计原则](Agent.md#权限与任务恢复的设计原则)和[验收清单](apps/agent/general-agent-quality.md#权限与任务恢复验收)。在 PR 中说明哪些失败可由 Agent 自行恢复、哪些仍需用户介入，以及在哪些平台实际验证过。

合并前请确保必需检查通过、所有评审讨论已解决，并将分支同步到最新的 `main`。维护者也通过 PR 合并。不要提交 `.env`、服务密钥、真实运行日志或打包产物。
