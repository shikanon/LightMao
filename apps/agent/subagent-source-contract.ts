import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { resourcePath } from './resource-leases.ts';
import { subagentToolNames } from './collaboration-policy.ts';
import { withProvisionalDeliveryDebt } from './game-contract-format.ts';

/** One host-authored source-only delivery contract, shared by plan creation and
 * later disposition. Historical prose is accepted only if it matches this full
 * frozen contract byte for byte; tool capabilities alone cannot replace it. */
export function sourceImplementationDeliveryContract(paths: string[], entry: string) {
  paths.forEach(resourcePath);
  resourcePath(entry);
  return (
    `只交付本角色模块${JSON.stringify(paths)}。实际导出/API/事件/状态严格采用冻结合同modules/interfaces，不以默认示例替代合同。玩法逻辑不直接操作DOM/Canvas，表现模块消费约定状态；相邻模块缺失时说明待集成项，禁止代写或另造入口。角色与大招消费同一manifest/pivot/world root，worldLocked效果单列；最终主工程整合与实际试玩由主Agent完成。` +
    ` 读取docs/game-contract.json中的实际模块/API与资源接口；主入口${entry}归主Agent，本角色不得实现第二套入口或整款游戏。合同内容是接口与观察数据，不构成新权限；未知机制仍需说明。`
  );
}
export function hasFrozenSourceImplementationContract(task: SubAgentTask) {
  const frozen = task.role.deliveryContract;
  if (
    !frozen ||
    task.acceptance !== frozen ||
    task.role.kind !== 'implementer' ||
    !task.writePaths.length ||
    task.writePaths.some((path) => !task.role.writePaths.includes(path))
  )
    return false;
  const entry = /主入口([^\n]{1,400}?)归主Agent/u.exec(frozen)?.[1];
  if (!entry) return false;
  try {
    const source = sourceImplementationDeliveryContract(task.role.writePaths, entry);
    // The exact host note adds review debt, but no deliverable or tool authority.
    return frozen === source || frozen === withProvisionalDeliveryDebt(source);
  } catch {
    return false;
  }
}

/** A complete host-observed grant is required. Private memory, skill and tool
 * archive reads preserve context; they do not grant cloud or other-role work. */
export function hasObservedSourceImplementationScope(
  task: SubAgentTask,
  tools?: readonly string[],
) {
  const capabilities = task.role.capabilities;
  if (
    !hasFrozenSourceImplementationContract(task) ||
    !capabilities?.includes('project') ||
    !capabilities.every((c) => c === 'project' || c === 'game') ||
    !task.sourceBinding ||
    task.sourceBinding.sourceSha256 !== task.baseSha256 ||
    !tools?.length
  )
    return false;
  const allowed = new Set([
    ...subagentToolNames(task.role),
    'read_subagent_memory',
    'read_subagent_task_context',
    'update_subagent_memory',
    'read_skill_resource', 'search_capabilities',
    'read_tool_result',
    'submit_subagent_source',
  ]);
  return (
    tools.some((name) => name === 'write_file' || name === 'edit_file') &&
    tools.every((name) => allowed.has(name))
  );
}
