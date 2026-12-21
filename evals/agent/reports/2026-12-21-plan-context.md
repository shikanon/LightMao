# 实施计划与上下文压缩

## 为什么同一个 s1 会反复失败

旧的通用 `update_plan` 允许非文件步骤省略结构化字段，保存时却对每个 `completed` 步骤要求证据。下面的请求能通过旧工具的参数校验，随后在检查第一步时失败。每次更新都提交整个数组，所以即使只想推进第二步，也会重复遇到第一步的错误。复现不需要历史消息或压缩。

```json
{
  "objective": "分析需求",
  "steps": [
    { "id": "s1", "text": "梳理问题", "acceptance": "归纳原因", "status": "completed" },
    { "id": "s2", "text": "对比方案", "acceptance": "给出建议", "status": "in_progress" }
  ]
}
```

[计划工具](../../../apps/agent/workflows.ts)在执行阶段通过[进度适配](../../../apps/agent/plan-progress.ts)处理旧调用。上例保存为 `s1=reported`、`s2=in_progress`。只读 Plan 模式仅接受 `pending` 和 `in_progress`。

| 提交内容 | 保存结果与约束 |
| --- | --- |
| 无动作、目标、依赖和证据的文字步骤 | 推荐使用 `reported`。旧调用的 `completed` 也记作已汇报，不能解锁依赖或作为 Goal 验收证据 |
| 原有结构化步骤重发相同 ID、文字、验收条件，仅更新状态 | 从当前计划恢复动作、目标、依赖和预期证据。完成前重新回读核验，旧回执不能充当新证明 |
| 新的通用文件步骤 | 指定 `action` 和 `target.path` 后可自动补齐预期文件地址。宿主仍须查验文件 |
| 动作字段不全、文件校验失败、前置步骤仅为汇报 | 拒绝整次写入，保留上一个有效版本。依赖未达成时让后续步骤保持 `pending` |

普通执行只引用本轮保存或本次明确批准的计划。持续目标按会话、项目、目标和约束版本匹配，并检查当前运行。每次构建请求时重新读取计划，在预算计算前加入修订号、步骤 ID、状态和动作。提醒不复制自由文本、文件内容和证据。计划状态本身不触发 Goal 完成。

## 模型预算与保留策略

[模型预算](../../../packages/shared/model-budget.ts)取配置窗口、已知模型物理窗口和 258,000 token 三者的最小值。[会话整理](../../../apps/agent/conversation-context.ts)预留 4,096 token 及最多 8,192 token 的回复空间。以 258,000 的工作窗口、回复上限至少 8,192 为例，输入预算为 245,712 token，80% 的软阈值为 196,569 token。工具声明、图片、请求字节和消息条数还受各自的限制，可能更早触发整理。

常规软压缩需要至少三轮已结束的历史。整理时保留完整轮次和当前工具调用组。在输入与传输预算允许时，近期原文可由两轮扩展到最多八轮。扩展时把近期历史的保守字节估计限制在输入和传输预算数值较小者的 16% 以内，并为摘要和当前请求留足空间。空间不足时仍依次尝试两轮、一轮、零轮。整理仅改变发给模型的内容，保留原始历史。

- [Codex 的计划接口](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/core/src/tools/handlers/plan_spec.rs)把每一步简化成文字和状态。[自动压缩阈值](https://github.com/openai/codex/blob/c97bbfb31ff9580524d3d2f6441fe7e51f94825f/codex-rs/protocol/src/openai_models.rs#L627-L639)在已知窗口时取窗口的 90% 与显式配置的较小值。
- [DeepSeek Harness 的压缩配置](https://github.com/deepseek-ai/deepseek-harness/blob/9e7a0955611d0ce6ad198b8b750cbb90ee1d120b/packages/compaction/compaction-basic/src/config.ts)按提供方和模型解析策略。默认触发比例为 80%，还要满足回复和额外余量的约束。默认原文保留比例为消息预算的 16%。LightMao 借用这个比例，同时检查传输和完整轮次，八轮是本项目的上限。

## 验证结果

基线版本 `fea9a18` 在空历史会话中复现了第一步缺少证据字段的错误。修改后，同一请求通过[通用 Agent 的本地网关测试](../../../tests/general-conversation-native.test.ts)，下一轮请求的计划把第一步标为已汇报。

[长对话测试](../../../tests/conversation-context.test.ts)使用本地模拟模型与实际网关，在八轮长消息触发压缩后，连续两次提交整份计划。第二次再次提交第一步，并把第二步也标为完成。工具成功两次，错误为零。最后一次模型请求包含第二版计划的两个 `reported` 状态，系统提醒没有复制步骤正文。另一个 155 轮短消息用例保留最近八轮原文。

[结构化计划测试](../../../tests/structured-plan.test.ts)还验证了两种拒绝场景。文件变化后，按旧哈希提交的完成声明失败，上一版计划保持不变。依赖已汇报步骤的文件任务也无法进入执行状态。Goal 离线评测通过 27 条任务链、169 个检查点。

## 复测

- `node --import tsx --test tests/structured-plan.test.ts` 检查文字汇报、文件回读、依赖约束、目标隔离和失败回滚。
- `pnpm test:core` 在 macOS 上还覆盖本地模拟模型、实际网关和压缩后的消息。155 轮短对话应保留最近八轮原文，大消息场景不能以扩展轮数为由超出预算。
- `pnpm eval:goal --check` 检查固定场景下的目标追踪与验收边界。上述用例不衡量线上重试率或模型成本变化。
