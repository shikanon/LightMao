# 参与 LightMao 开发

所有改动通过 Pull Request 合并到 `main`。有仓库写入权限时，从最新的 `origin/main` 切出分支；外部贡献者请先 Fork，再从自己的分支向 `shikanon/LightMao:main` 提 PR。

```bash
git fetch origin
git switch -c fix/short-description origin/main
# 修改、验证并提交后：
git push -u origin fix/short-description
```

提交 PR 前先运行 `pnpm install --frozen-lockfile` 和 `pnpm build`。日常用 `pnpm test` 验证 Agent 与对话功能。GitHub Actions 的 `Build and core tests` 在构建后运行 `pnpm test:core`，同时覆盖认证、计费和模型协议等回归。新增关键行为测试时，将文件加入 [默认清单](scripts/test-suite.mjs) 的 `unitTests`。涉及 Electron、引擎或真实模型的改动还需要按 [README](README.md) 跑对应的专项验证，在 PR 中说明结果和未验证的范围。

合并前请确保必需检查通过、所有评审讨论已解决，并将分支同步到最新的 `main`。维护者也通过 PR 合并。不要提交 `.env`、服务密钥、真实运行日志或打包产物。
