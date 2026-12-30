# LightMao 资源生命周期验证

这些检查只在测试中运行。用有限模型枚举可能的操作顺序，再用真实服务和界面验证实现。它们不参与 Agent 的运行时决策。

## 本地复现

在仓库根目录使用 Node 24 和项目指定的 pnpm。首次运行先执行 `pnpm install --frozen-lockfile`。运行时构建和浏览器安装可以复用。

```bash
node scripts/build-runtime.mjs
pnpm test:formal
LIGHTMAO_LIFECYCLE_DEEP=1 pnpm test:formal
pnpm exec vite build
pnpm exec playwright install --only-shell chromium
pnpm test:formal:ui
pnpm test:core
```

`test:formal` 包含模型检查和服务回放，已纳入 `test:core`。浏览器回放使用构建好的 `dist/web`，也可用 `LIGHTMAO_QA_WEB_ROOT` 指定构建目录。它在临时账号和目录中通过桌面代理访问本地服务，模拟媒体故障，检查表单实际发出的请求和持久化结果。改动页面后须重新构建。

## 需要一直成立的规则

| 场景          | 系统必须保证                                                                                                | 主要测试文件（位于 tests/）                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1. 定时任务   | 修改名称不换项目。主动改绑要校验版本和目标，旧表单不能覆盖新绑定。暂停任务保持暂停                          | lifecycle-replay.test.ts                                                      |
| 2. 项目再利用 | 归档或断开的历史记录不妨碍新任务选择可用项目。旧 ID 不迁移到重建项目。有效只读目录仍计入冲突                | lifecycle-replay.test.ts、projects.test.ts、personal-agent.test.ts            |
| 3. 任务看板   | 失效绑定停止接收和派发。恢复后保留未开始的任务和用户暂停选择，已开始且结果未知的工作不自动重放              | lifecycle-replay.test.ts、task-recovery.test.ts                               |
| 4. 参考媒体   | 在途上传预留容量，无原件的失败记录释放名额。有原件时核对后重新处理，缺失时允许重传                          | reference-lifecycle.test.ts                                                   |
| 5. 上传目录   | 正常回执和延迟核对都在入库时复核目录。目录已删除时，将文件放到同账号资料空间根目录                          | lifecycle-upload-replay.test.ts、assets.test.ts                               |
| 6. 重试和空间 | 结果未知先核对，普通 404 不能证明没写入。确认未写入且内容、目标一致才可复用请求。可用空间扣除已用和在途预留 | lifecycle-upload-replay.test.ts、assets.test.ts                               |
| 7. 云端引用   | 本地回执不能替代当前可用性。失效引用不能触发新的付费请求，已生成的结果单独恢复入库                          | local-attachments.test.ts、generations.test.ts、reference-frame-tools.test.ts |
| 8. 设备授权   | 到期或撤销释放名额，续期不重复计数                                                                          | capability-lifecycle.test.ts                                                  |
| 9. MCP 安装   | 全局、每个项目和每个工作台各有 20 个安装名额。并发安装及迁移按目标范围校验                                  | capability-lifecycle.test.ts、mcp.test.ts                                     |
| 10. 停用记录  | 永久卸载清除失效的本地安装 ID。停用、暂时不可见或云端离线保留偏好                                           | capability-lifecycle.test.ts                                                  |

## 检查范围和失败处理

- [遍历器](./helpers/lifecycle.ts) 按广度优先访问可达状态，检查每条边，包括回环。状态须可序列化、字段顺序稳定。触及每个模型 10,000 个状态的预算会报 `Incomplete exploration` 并失败。超时或中断也不能算作通过。
- [五组模型](./lifecycle-model.test.ts) 分别检查上传、任务绑定、队列、媒体和配额。深度模式把单队列累计接收上限从 2 提高到 8，插件槽位从 2 提高到 3。每组包含合法路径和故意破坏关键保护的负例。负例未被检测到时，测试同样失败。
- [上传回放](./lifecycle-upload-replay.test.ts) 自动取每条模型转换的最短前缀，在独立 SQLite 和真实 Fastify 上传接口逐步执行，控制模拟对象存储的写入、回执与核对时序。其余场景通过特定反例、边界和对照组验证实现。浏览器行为见 [Chromium 用例](../scripts/qa-lifecycle.mjs)。
- 出现 `Counterexample` 时，先按输出的最短事件序列检查转换前后状态。为实现补上可复现该顺序的服务或界面用例，确认它在修复前失败，修复后重跑对应检查。变更产品规则时同步更新模型、合法路径、故障负例及实际回放。
- 结论限于声明的状态、事件和环境。队列进展以绑定有效、用户未暂停、有容量且持续得到调度为前提。单次上传模型假定相同内容、一个目标目录和无外部并发写入。检查不证明无限执行、多实例并发或真实云服务的一致性。

## 持续集成

- [面向 main 的 PR 和 main 推送](../.github/workflows/pull-request.yml) 运行核心测试及 Chromium 回放。另有 Windows 文件与 PowerShell 专项。依赖 macOS 沙箱的完整恢复与媒体导入测试由本机 macOS 核心套件执行。
- [其他分支推送](../.github/workflows/lifecycle.yml) 运行常规形式化检查。每周一 03:23 UTC 和手动触发时运行深度检查及 Chromium 回放。
