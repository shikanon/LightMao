import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, GenerationJob, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  findCompletedConversationAsset,
  type ConversationAttachmentService,
} from './conversation-attachments.ts';
import {
  isReferenceDerivedAsset,
  type ReferenceDerivedAssetGrant,
} from './reference-frame-tools.ts';
import { subagentExecutionRuns } from './subagent-recovery.ts';

export interface GoalAssetReview {
  generationJobId: string;
  assetId: string;
  assetSha256: string;
  producerTaskId: string;
  reviewJobId: string;
  referenceAssetId: string;
  referenceSha256: string;
  outputSha256: string;
  observationExcerpt: string;
}

/** Read durable model observations from the current Goal while its roles
 * continue working. This never reads a child's prose or private worktree. */
export async function readGoalAssetReviews(o: {
  store: Store;
  service: Pick<ConversationAttachmentService, 'readRecentReviews'>;
  owner: string;
  goal: Pick<AgentGoal, 'id' | 'projectId' | 'sessionId' | 'contractHash'>;
  taskIds: readonly string[];
  runIds: ReadonlySet<string>;
  jobs: GenerationJob[];
  referenceIds: ReadonlySet<string>;
  token: string;
  signal?: AbortSignal;
}) {
  const { goal, owner, store } = o;
  const currentGoal = () => store.get<AgentGoal>('agent-goal', goal.id, owner);
  const currentContract = () => {
    const saved = currentGoal();
    return (
      saved &&
      saved.projectId === goal.projectId &&
      saved.sessionId === goal.sessionId &&
      saved.contractHash === goal.contractHash
    );
  };
  if (!goal.contractHash || !o.referenceIds.size || !currentContract()) return [];
  const reviews: GoalAssetReview[] = [];
  const reviewedAssets = new Set<string>();
  let remaining = 4;
  const tasks = o.taskIds.flatMap((id) => {
    const task = store.get<SubAgentTask>('subagent-task', id, owner);
    return task?.id === id ? [task] : [];
  });
  for (const task of tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    if (!remaining) break;
    o.signal?.throwIfAborted();
    if (
      task.projectId !== goal.projectId ||
      task.sessionId !== goal.sessionId ||
      task.goalBinding?.goalId !== goal.id ||
      task.goalBinding.contractHash !== goal.contractHash
    )
      continue;
    const parent = store.get<Run>('run', task.parentRunId, owner);
    if (
      !parent ||
      parent.id !== task.parentRunId ||
      parent.goalId !== goal.id ||
      parent.projectId !== goal.projectId ||
      parent.sessionId !== goal.sessionId
    )
      continue;
    let executionRuns: Set<string>;
    try {
      executionRuns = subagentExecutionRuns(store, owner, task);
    } catch {
      continue;
    }
    const selected = new Map<
      string,
      Omit<GoalAssetReview, 'outputSha256' | 'observationExcerpt'>
    >();
    const receipt = await o.service.readRecentReviews(
      { ownerId: owner, projectId: goal.projectId, sessionId: task.id, token: o.token },
      o.signal,
      {
        limit: remaining,
        includes: (intent) => {
          const actualId = 'actual-attachment-' + intent.assetId;
          if (
            !executionRuns.has(intent.runId) ||
            !o.runIds.has(intent.runId) ||
            !intent.jobId ||
            !intent.referenceAssetId ||
            !intent.referenceSha256 ||
            reviewedAssets.has(intent.assetId) ||
            !intent.sampledFrames?.some(
              (frame) => frame.id === 'reference-attachment-' + intent.referenceAssetId,
            ) ||
            !intent.sampledFrames.some(
              (frame) => frame.id === actualId || frame.id.startsWith(actualId + '-frame-'),
            )
          )
            return false;
          const generated = findCompletedConversationAsset(
            o.jobs,
            goal.projectId,
            o.runIds,
            intent.assetId,
          );
          const asset =
            generated?.layers?.find((layer) => layer.asset.id === intent.assetId)?.asset ??
            generated?.asset;
          if (!generated || asset?.sha256 !== intent.sourceSha256) return false;
          if (
            !isReferenceDerivedAsset(
              store,
              owner,
              goal.projectId,
              o.referenceIds,
              intent.referenceAssetId,
            )
          )
            return false;
          const grant = store.get<ReferenceDerivedAssetGrant>(
            'reference-derived-asset-grant',
            intent.referenceAssetId,
            owner,
          );
          if (grant?.manifest.outputSha256 !== intent.referenceSha256) return false;
          selected.set(intent.jobId, {
            generationJobId: generated.id,
            assetId: intent.assetId,
            assetSha256: intent.sourceSha256,
            producerTaskId: task.id,
            reviewJobId: intent.jobId,
            referenceAssetId: intent.referenceAssetId,
            referenceSha256: intent.referenceSha256,
          });
          return true;
        },
      },
    );
    remaining -= receipt.items.length;
    for (const item of receipt.items) {
      const original = item.jobId && selected.get(item.jobId);
      if (
        !original ||
        item.status !== 'completed' ||
        item.assetId !== original.assetId ||
        item.sourceSha256 !== original.assetSha256 ||
        item.referenceAssetId !== original.referenceAssetId ||
        item.referenceSha256 !== original.referenceSha256 ||
        !item.outputSha256 ||
        !/^[a-f0-9]{64}$/.test(item.outputSha256) ||
        !item.observationExcerpt
      )
        continue;
      reviewedAssets.add(original.assetId);
      reviews.push({
        ...original,
        outputSha256: item.outputSha256,
        observationExcerpt: item.observationExcerpt,
      });
    }
  }
  o.signal?.throwIfAborted();
  return currentContract() ? reviews : [];
}
