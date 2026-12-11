import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, ChatMessage, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { hasUnresolvedConversationMemoryRisk } from './conversation-recomposition.ts';
import type { StoredConversationMemoryItem } from './conversation-summary-lineage.ts';
import { readIntegratedDelivery } from './subagent-dependency-delivery.ts';

type Scope = { ownerId: string; projectId: string; sessionId: string; runId: string };

const mergeObligation =
  /^(?:(?:待合并(?:到主工作区)?|等待合并)\s*|(?:Pending merge of|Awaiting merge of)\s+)(?:子任务\s*|child task\s+|subagent task\s+)[\x60'"]?([a-z\d][a-z\d_-]{5,95})[\x60'"]?\s*(?:[（(](?:变更范围|范围|交付路径|scope)\s*[：:]\s*[^）)，。；;\r\n]{1,240}[）)])?\s*[。.]?$/iu;

function containsIdentifier(text: string, id: string) {
  return new RegExp('(?:^|[^A-Za-z0-9_-])' + id + '(?=$|[^A-Za-z0-9_-])', 'u').test(text);
}

/** Shorten a local merge obligation from another closed Goal when an
 * authenticated receipt proves the exact cited child was merged. History and
 * citation references stay at their original item indexes. */
export function projectClosedGoalTasks(options: {
  store: Store;
  scope: Scope;
  items: StoredConversationMemoryItem[];
  sources: readonly ChatMessage[];
  sourceIds: (item: StoredConversationMemoryItem) => readonly string[];
}) {
  const { store, scope, items } = options;
  if (!items.some(pendingMergeTask)) return items;
  const current = store.get<Run>('run', scope.runId, scope.ownerId);
  if (
    !current ||
    current.workMode !== 'goal' ||
    !current.goalId ||
    current.projectId !== scope.projectId ||
    current.sessionId !== scope.sessionId
  )
    return items;
  const sources = new Map(options.sources.map((message) => [message.id, message]));
  return items.map((item) => {
    const id = pendingMergeTask(item);
    if (!id) return item;
    const task = store.get<SubAgentTask>('subagent-task', id, scope.ownerId);
    const oldGoalId = task?.goalBinding?.goalId;
    if (
      !task ||
      task.id !== id ||
      !oldGoalId ||
      oldGoalId === current.goalId ||
      task.projectId !== scope.projectId ||
      task.sessionId !== scope.sessionId ||
      task.status !== 'merged' ||
      !task.integratedDelivery
    )
      return item;
    const oldGoal = store.get<AgentGoal>('agent-goal', oldGoalId, scope.ownerId);
    const parent = store.get<Run>('run', task.parentRunId, scope.ownerId);
    if (
      !oldGoal ||
      oldGoal.status !== 'completed' ||
      oldGoal.projectId !== scope.projectId ||
      oldGoal.sessionId !== scope.sessionId ||
      !oldGoal.completion ||
      oldGoal.contractHash !== task.goalBinding?.contractHash ||
      oldGoal.completion.contractHash !== oldGoal.contractHash ||
      !parent ||
      parent.id !== task.parentRunId ||
      parent.goalId !== oldGoal.id ||
      parent.projectId !== scope.projectId ||
      parent.sessionId !== scope.sessionId ||
      parent.workMode !== 'goal' ||
      parent.status !== 'completed' ||
      !parent.endedAt
    )
      return item;
    // All original citations must belong to this exact old run. An item with
    // mixed/new context may still apply even if the old child has merged.
    const ids = options.sourceIds(item);
    if (!ids.length) return item;
    for (const sourceId of ids) {
      const source = sources.get(sourceId);
      if (!source || source.runId !== parent.id || source.sample || source.origin) return item;
    }
    const anchored = ids.find((sourceId) => containsIdentifier(sources.get(sourceId)!.text, id));
    if (!anchored) return item;
    try {
      const receipt = readIntegratedDelivery(store, scope.ownerId, task);
      const text = '历史子任务 ' + id + ' 已合并（原消息 ' + anchored + '）。';
      if (receipt.taskId === id && text.length < item.text.length)
        return { ...item, kind: 'reported' as const, text };
    } catch {
      // An unavailable or invalid durable receipt leaves the active projection intact.
    }
    return item;
  });
}

function pendingMergeTask(item: StoredConversationMemoryItem) {
  // A merge receipt cannot settle user constraints, follow-ups or side effects.
  if (item.kind !== 'pending' || hasUnresolvedConversationMemoryRisk(item.text)) return;
  return mergeObligation.exec(item.text)?.[1];
}
