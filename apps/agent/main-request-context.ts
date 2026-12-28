import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { CloudBootstrap } from '../../packages/shared/types.ts';
import { refreshSystemSections, durableGoalSection } from './request-context.ts';
import { preparationRecord } from './main-request-preparation.ts';

/** Recompose the SDK system message once; source normalization remains host owned. */
export function prepareMainRequestContext(messages: AgentMessage[], backend: Pick<CloudBootstrap, 'plugins'>) {
  const collaborationEnabled = backend.plugins.some(p => p.id === 'collaboration' && p.installed && p.enabled);
  const dispositionEnabled = backend.plugins.some(p => p.id === 'collaboration' && p.installed && p.enabled &&
    p.tools.includes('record_subagent_disposition'));
  return {
    messages: refreshSystemSections(messages),
    collaborationEnabled,
    dispositionEnabled,
    record: preparationRecord('context', 'ready', [], {
      collaborationEnabled,
      dispositionEnabled,
    }),
  };
}
export function refreshMainGoalContext(messages: AgentMessage[], input: {
  policy: unknown; nextDirective: unknown; needsPlanRefresh: boolean; progressReport: boolean;
}) {
  // The durable contract survives compaction. Clear legacy sections on refresh,
  // retaining a standalone directive only for a missing or different recovery.
  const recovery = (input.policy as { recovery?: unknown } | undefined)?.recovery;
  const standalone = input.nextDirective != null && recovery !== input.nextDirective &&
    JSON.stringify(recovery) !== JSON.stringify(input.nextDirective);
  return refreshSystemSections(messages, {
    rollingPlanCheckpoint: input.needsPlanRefresh && !input.progressReport
      ? '当前进入新的滚动计划窗口，下一决策先用update_plan保存3–4步具体尝试，沿用规范用户目标、全局验收大纲与当前角色分工。此时暂只提供规划工具，保存后同一主循环立即恢复正常授权工具。这是计划衔接，绝非步骤上限或写入故障；不要反复试写、结束目标或请求用户放行。计划标记不能代替运行实证。'
      : '',
    durableGoal: durableGoalSection(input.policy),
    goalNextDirective: standalone ? JSON.stringify(input.nextDirective).replace(/</g, '\\u003c') : '',
  });
}
