# 专家团 → 工作台：改名 + 能力严格隔离 实施计划

## 背景与目标

参考豆包「工作台」形态，把 LightMao 现有的「专家团」产品概念更名为「工作台」，并落实工作台的核心隔离价值：

- 进入/绑定工作台后，项目内 Agent 只能发现**该工作台收录的技能 / MCP** 以及**明确安装到当前项目**的技能 / MCP；
- 用户全局安装、但不属于该工作台的大量技能 / MCP **不再进入模型请求**，避免干扰注意力；
- 读写文件、编辑、计划等**内置核心工具保持不变**；内置能力插件（含游戏工具）维持现有团队路由；
- 工作台专属 system prompt 本期**不做**（用户明确选择「本次不做」，仅保留现有 `gameTeamPrompt`，后续单独立项）。

已确认的边界（用户选择）：

1. 范围 = **界面改名 + 严格隔离**（不做通用工作台/模板市场/新建工作台）。
2. 隔离边界 = **工作台收录项 + 当前项目级**；全局技能/MCP 在工作台运行时隐藏。
3. system prompt = **本次不改**。
4. 命名 = **仅改用户可见中文文案**；内部标识 `expertTeamId` / `expert-team` / `ExpertTeamId` / 文件名 / 错误码 / 存储键**全部保留**，零数据迁移。

## 仓库调研结论

- 概念与作用域核心在 [expert-teams.ts](file:///Users/bytedance/Documents/LightMao/packages/shared/expert-teams.ts)：
  - 4 个固定游戏工作台：`game-development`（旧版兼容）、`game-canvas-2d`、`game-threejs-3d`、`game-godot`；展示名含「游戏制作专家团」。
  - `CapabilityScope = global | project | expert-team`。
  - `capabilityInScope()` 对 `global` 永远返回 `true`（即使带 team）——这是全局能力泄漏进工作台运行的根因。
  - `skillInScope()` → 非内置游戏技能回退到 `capabilityInScope()`；`skillAvailable()` 在此基础上叠加 `enabled` 与暂停。
- 运行时装配在 [server.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/server.ts)：
  - `startScopedRun` 解析 `expertTeamId`（约 3052-3058）。
  - 技能过滤 `enabledSkills`（约 3469-3471）与手动 `skillIds` 校验（3071、3472）都走 `skillAvailable`。
  - MCP 工具唯一运行时入口 `mcp.tools(...)`（3490），实现在 [mcp.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/mcp.ts#L620-L637)，用 `capabilityInScope` 过滤（631），执行时再校验（667）。
  - 历史上下文隐藏 MCP 前缀用 `capabilityInScope`（server.ts 3573-3576）。
  - 子 Agent 技能过滤同样走 `skillAvailable`（server.ts 2173）；MCP 仅主运行时一处入口。
  - system prompt：游戏工作台用硬编码 `gameTeamPrompt`（[game-team-prompt.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/game-team-prompt.ts)），通用用内置中文短提示（server.ts 3956-3960）。本期不动。
- 「不使用工作台 / `none` / team=null」是逃生通道：必须维持现状（global + project 可见）。现有集成测试明确覆盖该路径。
- 管理界面 [ProjectCapabilities.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/ProjectCapabilities.tsx) 用 `skillInScope` / `capabilityInScope` 列出可暂停项；这是配置面，应保持「能看到全部可配置项」，**不**套用运行时硬隔离，避免设置页回归。
- 关键测试 [expert-team-scope-agent.test.ts](file:///Users/bytedance/Documents/LightMao/tests/expert-team-scope-agent.test.ts) 目前**断言旧语义**：工作台运行时全局技能 `skills[0]` 与全局 MCP `connections[0]` 仍可见（202-205 行）。本次需按新语义改写。
- 测试可单文件运行：`node --import tsx --test tests/<file>.test.ts`（Node 26 + tsx 已就绪）。

## 设计方案

新增一个「运行时准入」判定，与纯作用域匹配解耦：

```ts
// packages/shared/expert-teams.ts
export function runCapabilityInScope(scope, projectId, team) {
  // 未启用工作台：保持历史行为（global + 当前 project）。
  if (!team) return capabilityInScope(scope, projectId, null);
  // 启用工作台：全局（用户级）能力不进入工作台运行。
  if (scope.kind === 'global') return false;
  return capabilityInScope(scope, projectId, team);
}
```

- **技能**：在 `skillAvailable()` 内增加隔离条件（team 非空且 `skillScope(skill).kind === 'global'` 时不可用）。`skillInScope()` 保持纯作用域语义不变，供配置/名册 UI 使用。这样运行时发现、手动 `skillIds` 校验、子 Agent、前端选择器（Workbench/BoardComposer）全部一致收敛。
- **MCP**：`mcp.ts` 两处 `capabilityInScope` 与 server.ts 历史隐藏过滤改用 `runCapabilityInScope`。
- **内置插件/核心工具**：不动 `pluginsInExpertScope` 与 `allowed` 工具白名单，保证读写文件等核心能力与既有游戏工具路由不变。
- 效果矩阵：

| 运行选择 | global 技能/MCP | project(当前项目) | expert-team(本工作台) |
|---|---|---|---|
| 无工作台 / `none`（team=null） | 可见（现状） | 可见 | 不可见 |
| 绑定工作台（team=X） | **隐藏（新）** | 可见 | 仅 X 可见 |

## 涉及文件与改动

### 核心逻辑
- [packages/shared/expert-teams.ts](file:///Users/bytedance/Documents/LightMao/packages/shared/expert-teams.ts)
  - 新增 `runCapabilityInScope`。
  - `skillAvailable` 增加工作台隔离条件。
  - 4 个工作台展示名 `游戏制作专家团 · …` → `游戏制作工作台 · …`（仅 `name` 文案，id 不变）。
- [apps/agent/mcp.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/mcp.ts)：导入并在 631、667 使用 `runCapabilityInScope`。
- [apps/agent/server.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/server.ts)：
  - 3574 历史 MCP 隐藏判定改用 `runCapabilityInScope`。
  - 5 处用户可见报错文案「专家团」→「工作台」（3057、3073、3085、3198、3473）；错误码 `EXPERT_TEAM_ENGINE_MISMATCH` 保留。
- [apps/agent/projects.ts](file:///Users/bytedance/Documents/LightMao/apps/agent/projects.ts#L20)：引擎不匹配报错文案改名。
- [apps/api/server.ts](file:///Users/bytedance/Documents/LightMao/apps/api/server.ts#L1241)：内置技能范围固定报错文案改名。

### 前端文案（仅文案，组件名/路由 id 不变）
- [toolNavigation.ts](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/toolNavigation.ts#L6)：Tab 标签 `专家团`→`工作台`。
- [CommandPalette.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/components/CommandPalette.tsx#L235-L239)：命令名/提示/关键词（保留 `专家团` 作为搜索别名）。
- [ProjectSettings.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/ProjectSettings.tsx#L58-L66)：`默认工作台`、`不使用工作台`、`暂无适配的工作台`。
- [CapabilityScopeDisplay.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/CapabilityScopeDisplay.tsx#L14-L19)：作用域标签与 `工作台：…`。
- [CapabilityScopeFields.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/CapabilityScopeFields.tsx#L49-L118)：提示语与 `安装到工作台`。
- [Plugins.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/Plugins.tsx#L82-L229)：搜索词与提示。
- [McpPlugins.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/McpPlugins.tsx#L643)：提示语。
- [ExpertTeams.tsx](file:///Users/bytedance/Documents/LightMao/apps/web/src/features/ExpertTeams.tsx)：`管理团内技能/插件/MCP`、`团内工具/连接` 等改为「工作台…」。

### 测试与 QA 脚本（同步断言/选择器）
- [tests/expert-team-scope-agent.test.ts](file:///Users/bytedance/Documents/LightMao/tests/expert-team-scope-agent.test.ts)：
  - 315 行错误正则改「工作台」。
  - 改写 199-208 的 `inherited`/`override` 断言：工作台运行时全局 skill[0]/conn[0] **消失**；切到 `none` 后全局恢复（锁定逃生通道）。
- [tests/skills.test.ts](file:///Users/bytedance/Documents/LightMao/tests/skills.test.ts#L527)：错误正则改「工作台」。
- QA 脚本中硬编码旧文案/选择器同步更新（保证自有 QA 可用）：
  - [scripts/qa-skills-ui.mjs](file:///Users/bytedance/Documents/LightMao/scripts/qa-skills-ui.mjs)、[qa-desktop-workbench.mjs](file:///Users/bytedance/Documents/LightMao/scripts/qa-desktop-workbench.mjs)、[qa-background-runtime.mjs](file:///Users/bytedance/Documents/LightMao/scripts/qa-background-runtime.mjs)、[verify-installed-system-live.mjs](file:///Users/bytedance/Documents/LightMao/scripts/verify-installed-system-live.mjs)。

> 文档（README / Agent.md / *.md）本期不改；代码标识符、CSS 类名（如 `expert-team-card`）、路由 `expert-teams`、错误码与存储键保持不变。

## 实施步骤（依赖顺序）

1. 改 `packages/shared/expert-teams.ts`：新增 `runCapabilityInScope`、收紧 `skillAvailable`、改 4 个展示名。
2. 改后端准入：`mcp.ts`（2 处）、`server.ts`（历史过滤 + 文案）、`projects.ts`、`api/server.ts` 文案。
3. 更新 `expert-team-scope-agent.test.ts` 与 `skills.test.ts` 断言，先跑这两个文件验证核心语义。
4. 全量替换前端用户可见文案（含 CommandPalette 搜索别名保留）。
5. 同步 4 个 QA 脚本的选择器/团队名。
6. 类型检查 + 针对性测试 + 相关回归测试。

## 验证

- `node --import tsx --test tests/expert-team-scope-agent.test.ts tests/expert-team-history.test.ts tests/skills.test.ts tests/mcp.test.ts tests/task-board.test.ts tests/integration.test.ts`（按需增补 game-* 作用域相关）。
- `pnpm typecheck`（`tsc --noEmit`）。
- 视情况跑 `node scripts/test-suite.mjs --tier fast` 或受影响分片，确认无其它依赖「团队运行仍含 global」旧语义的用例。
- 全局复查 `apps/`、`packages/` 内已无面向用户的「专家团」残留（内部标识符除外）。

## 风险与应对

- **大量游戏测试可能依赖 global 技能**：隔离是有意的语义变更；通过跑相关 game/skills/mcp 测试定位，凡断言旧泄漏行为的按新语义更新，真正依赖的内置游戏技能本身是 `expert-team` 作用域不受影响。
- **前端设置页误隐藏可暂停项**：配置面继续用纯 `skillInScope/capabilityInScope`，仅运行时 `skillAvailable`/mcp 准入收紧，规避回归。
- **误伤核心能力**：隔离只作用于 skill 与 MCP；内置工具白名单与插件路由不动，`none` 路径完全保留旧行为作为回退。
- **文案改名漏改导致 QA 选择器失效**：同步更新 QA 脚本与测试正则，并做一次全仓「专家团」字符串清点（文档除外）。
