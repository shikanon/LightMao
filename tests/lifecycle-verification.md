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
| 11. 命令回执  | 两个进程分别核对。漏读的终态由宿主回收并交给模型复核。未交付草稿可以查看，不能替代正式结果                  | lifecycle-model.test.ts、shell-host.test.ts、operation-journal.test.ts         |
| 12. 报告复验  | 验收开始和正式交付必须读取相同版本、相同内容的工作文件。上次未通过的内容、原因和回执可追溯，接续任务不会改写原记录 | session-workspace.test.ts、shell-host.test.ts、archive-retention.test.ts |
| 13. 会话工作区 | 归档与恢复保持原版。早期分叉不继承后续手工修改，存活分支和回执保护来源。彻底删除后拒绝迟到的写入，仅回收无引用的托管文件 | lifecycle-model.test.ts、archive-retention.test.ts、sessions.test.ts |

## 检查范围和失败处理

- [遍历器](./helpers/lifecycle.ts) 按广度优先访问可达状态，检查每条边，包括回环。状态须可序列化、字段顺序稳定。触及每个模型 10,000 个状态的预算会报 `Incomplete exploration` 并失败。超时或中断也不能算作通过。
- [六组模型](./lifecycle-model.test.ts) 分别检查上传、任务绑定、队列、媒体、配额和命令回执。深度模式把单队列累计接收上限从 2 提高到 8，插件槽位从 2 提高到 3。每组包含合法路径和故意破坏关键保护的负例。负例未被检测到时，测试同样失败。
- 双进程模型检查 50 个可达状态和 170 条转换，针对全部 50 个停止时机回放实际的普通任务收尾逻辑。进程状态由测试提供，覆盖运行、退出、失败、超时和已读。独立的本地服务测试运行真实子进程，Chromium 测试确认页面重载后仍能查看未核验草稿。
- 会话文件按用户、项目、会话和正文摘要保存在应用数据目录的 `workspaces/` 下。SQLite 记录不可变版本、依赖、检查与交付状态，续跑引用同一份成果。模型通过 `report_draft` 分页读取、修订并提交复验。测试检查跨页中文与表情、过期版本、工作文件被修改、重启与接续、缺失交付文件和会话清理。原始工具输出和附件沿用各自的本地存储与保留策略。
- [上传回放](./lifecycle-upload-replay.test.ts) 自动取每条模型转换的最短前缀，在独立 SQLite 和真实 Fastify 上传接口逐步执行，控制模拟对象存储的写入、回执与核对时序。其余场景通过特定反例、边界和对照组验证实现。浏览器行为见 [Chromium 用例](../scripts/qa-lifecycle.mjs)。
- 出现 `Counterexample` 时，先按输出的最短事件序列检查转换前后状态。为实现补上可复现该顺序的服务或界面用例，确认它在修复前失败，修复后重跑对应检查。变更产品规则时同步更新模型、合法路径、故障负例及实际回放。
- 结论限于声明的状态、事件和环境。队列进展以绑定有效、用户未暂停、有容量且持续得到调度为前提。单次上传模型假定相同内容、一个目标目录和无外部并发写入。检查不证明无限执行、多实例并发或真实云服务的一致性。

- 会话工作区模型包含父会话的两版内容、一个历史分支、归档与恢复、删除和迟到写入。每条转换按最短路径在独立的 SQLite 会话中回放。故意放行旧写入、回收被依赖的会话或让未来内容进入分支都会触发反例。多级分叉、压缩历史、删除事务失败和重启后回收另有真实存储测试。
- 报告交付模型枚举开始验收、验收通过和交付前的内容或要求变化，包含修订号相同但约束刚刚更新的情形。在真实文件和数据库上回放每个验收或交付边界，并检查原文和交付记录。跳过文件核对、跳过需求核对或只在验收时检查都会产生反例。

## 会话文件专项检查

| 命令 | 核对内容 |
| --- | --- |
| `pnpm test:formal` | 会话分叉、归档、删除和验收的有限状态枚举，含真实存储回放与故意破坏不变量的对照组 |
| `node --import tsx --test tests/session-workspace*.test.ts tests/report-draft.test.ts tests/workspace-exchange.test.ts` | 长正文、增量写入中断、重启恢复、压缩、依赖变化、多人冲突、成组交付、临时目录收集及模型实际请求 |
| `pnpm build:desktop` 后运行 `node --import tsx scripts/qa-sessions-ui.mjs` | 隔离账号和目录，核对显示回执、存储设置、版本差异、历史搜索、另存、删除与小屏布局。加 `--electron` 可检查桌面端 |
| `pnpm test:formal:ui` | 通过真实页面回放草稿未通过、刷新、损坏文件、回执、附件恢复和定时任务 |

工作目录只管理会话私有内容。项目导出、原始附件及已在外部执行的操作有各自的生命周期。测试不得使用日常客户端的数据目录。显示回执仅表示可见客户端渲染过内容，不能推断用户读完。脚本交换目录只收集清单中的 UTF-8 文本，二进制结果走附件或资产服务。关闭自动保存会减少断流恢复能力，显式保存、验收和聊天记录仍会保留。新格式不读取旧的按运行草稿目录，也不迁移旧版本。

## 持续集成

- [面向 main 的 PR 和 main 推送](../.github/workflows/pull-request.yml) 运行核心测试及 Chromium 回放。另有 Windows 文件与 PowerShell 专项。依赖 macOS 沙箱的完整恢复与媒体导入测试由本机 macOS 核心套件执行。
- [其他分支推送](../.github/workflows/lifecycle.yml) 运行常规形式化检查。每周一 03:23 UTC 和手动触发时运行深度检查及 Chromium 回放。
