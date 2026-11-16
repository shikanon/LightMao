import { createHash } from 'node:crypto';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, Project, Run, PlaytestJob } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { SubagentDispositionReceipt } from '../../packages/shared/subagent-disposition.ts';
import { assetPromptReviewVersion } from '../../packages/shared/generation-prompt-review.ts';
import { isGameAssetHandoffManifest } from './game-asset-handoff-format.ts';
import { gameAssetFidelityIndexVersion, readGameAssetRevision } from './game-asset-fidelity.ts';
import { isReportedGameArtTask } from './subagent-no-delivery.ts';

type ReadStore = Pick<Store, 'get' | 'db'>;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const identifier = (v: unknown): v is string => typeof v === 'string' && /^[\w:-]{1,160}$/u.test(v);
export interface AssetRemediationWork {
  protocol: 'asset-remediation-v1';
  workKey: string;
  phase: 'art-production';
  goalId: string;
  contractHash: string;
  sourceVersion: string;
  observation: { runId: string; sha256: string };
  referenceSources: { id: string; sha256: string }[];
  candidates: {
    assetId: string;
    assetSha256: string;
    jobId: string;
    reviewJobId: string;
    claimRef: string;
    receiptRef: string;
    receiptSha256: string;
    deviations: NonNullable<ReturnType<typeof readGameAssetRevision>>['deviations'];
    deviationCount: number;
    omittedDeviations: number;
    readReview: { tool: 'get_perception_result'; parameters: { jobId: string } };
  }[];
  candidateCount: number;
  omittedCandidates: number;
  deferredHandoff?: { taskId: string; receiptRef: string; count: number };
  savedPlaytest?: {
    id: string;
    sourceVersion: string;
    read: {
      tool: 'inspect_playtest_capture';
      parameters: { playtestId: string; captureKind: 'rendering'; renderingView: 'assets' };
    };
  };
  instruction: string;
  grantsPermissions: false;
  grantsCompletion: false;
  progressGranted: false;
  submitsMedia: false;
}

/** Material review facts are not code-score facts. An unchanged rejected image
 * remains actionable after a renderer edit. One stable scheduling cue uses the
 * real asset/reference identities; no Main UUID, clock or code SHA buys a retry.
 * The active Main re-observes the current index before loading the artist body.
 */
export function readAssetRemediationWork(o: {
  store: ReadStore;
  owner: string;
  goal: AgentGoal;
  runId?: string;
  taskSettled?: (task: SubAgentTask) => boolean;
  idleSourceDeferral?: (task: SubAgentTask) => SubagentDispositionReceipt | undefined;
}): AssetRemediationWork | undefined {
  const { store, owner, goal } = o;
  const current = store.get<AgentGoal>('agent-goal', goal.id, owner);
  if (
    !current ||
    current.contractHash !== goal.contractHash ||
    !hex(current.contractHash) ||
    current.projectId !== goal.projectId ||
    current.sessionId !== goal.sessionId ||
    !['active', 'reviewing'].includes(current.status) ||
    ['unknown', 'exhausted'].includes(current.creditState?.status ?? '') ||
    ['blocked', 'budget_limited'].includes(current.runtime?.action ?? '') ||
    !hex(current.runtime?.sourceVersion)
  )
    return;
  const project = store.get<Project>('project', current.projectId, owner);
  if (project?.access !== 'write' || project.status === 'archived') return;
  const mainId = o.runId ?? current.currentRunId ?? current.lastRunId;
  if (!mainId || (o.runId && o.runId !== current.currentRunId)) return;
  const run = store.get<Run>('run', mainId, owner);
  if (
    !run ||
    run.id !== mainId ||
    run.goalId !== current.id ||
    run.workMode !== 'goal' ||
    run.projectId !== current.projectId ||
    run.sessionId !== current.sessionId ||
    !['running', 'completed', 'failed'].includes(run.status) ||
    !Array.isArray(run.referenceIds) ||
    !run.referenceIds.length ||
    run.referenceIds.length > 12 ||
    !run.referenceIds.every(identifier)
  )
    return;
  const marker = store.get<any>('main-run-asset-fidelity', mainId, owner);
  if (
    !marker ||
    marker.id !== mainId ||
    marker.runId !== mainId ||
    marker.version !== 'main-run-asset-fidelity-v1' ||
    marker.goalId !== current.id ||
    marker.contractHash !== current.contractHash ||
    marker.projectId !== current.projectId ||
    marker.sessionId !== current.sessionId ||
    marker.sourceSha256 !== current.runtime.sourceVersion ||
    typeof marker.text !== 'string' ||
    Buffer.byteLength(marker.text) > 8192
  )
    return;
  const { id: _markerId, sha256, ...body } = marker;
  if (!hex(sha256) || hash(body) !== sha256) return;
  let index: any;
  try {
    index = JSON.parse(marker.text);
  } catch {
    return;
  }
  if (
    !index ||
    typeof index !== 'object' ||
    Array.isArray(index) ||
    index.version !== gameAssetFidelityIndexVersion ||
    index.reviewPolicyVersion !== assetPromptReviewVersion ||
    index.origin !== 'independent-vision-diagnostic' ||
    index.sourceSha256 !== marker.sourceSha256 ||
    index.presence !== 'snapshot-byte-match-only' ||
    index.grantsAcceptance !== false ||
    index.grantsPermissions !== false ||
    !Array.isArray(index.items) ||
    index.items.length > 64 ||
    index.items.some((v: unknown) => !v || typeof v !== 'object' || Array.isArray(v)) ||
    new Set(index.items.map((v: any) => v?.assetId)).size !== index.items.length
  )
    return;
  const referenceSources: { id: string; sha256: string }[] = [];
  for (const refId of [...new Set(run.referenceIds)].sort()) {
    const ref = store.get<ReferenceMedia>('reference-media', refId, owner);
    if (
      !ref ||
      ref.id !== refId ||
      ref.projectId !== current.projectId ||
      ref.status !== 'ready' ||
      !hex(ref.sha256)
    )
      return;
    referenceSources.push({ id: ref.id, sha256: ref.sha256 });
  }
  const scope = {
    ownerId: owner,
    projectId: current.projectId,
    sessionId: current.sessionId,
    goalId: current.id,
    contractHash: current.contractHash,
    referenceSources,
  };
  const candidates: AssetRemediationWork['candidates'] = [];
  for (const item of index.items) {
    if (item.decision !== 'revise') continue;
    if (
      !identifier(item.assetId) ||
      !hex(item.assetSha256) ||
      !identifier(item.jobId) ||
      !identifier(item.reviewJobId) ||
      item.reviewPolicyVersion !== assetPromptReviewVersion
    )
      return;
    const revision = readGameAssetRevision({
      store,
      scope,
      jobId: item.jobId,
      assetId: item.assetId,
      assetSha256: item.assetSha256,
      reviewJobId: item.reviewJobId,
    });
    if (!revision) return;
    candidates.push({
      assetId: item.assetId,
      assetSha256: item.assetSha256,
      jobId: item.jobId,
      reviewJobId: item.reviewJobId,
      claimRef: revision.claimRef,
      receiptRef: revision.receiptRef,
      receiptSha256: revision.receiptSha256,
      deviations: revision.deviations,
      deviationCount: revision.deviationCount,
      omittedDeviations: revision.deviationCount - revision.deviations.length,
      readReview: { tool: 'get_perception_result', parameters: { jobId: item.reviewJobId } },
    });
  }
  if (!candidates.length) return;
  const tasks = store.db
    .prepare(
      `SELECT data FROM records WHERE kind='subagent-task' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.status') IN('queued','running','reported','verified')`,
    )
    .all(owner, current.projectId, current.sessionId)
    .map((row) => JSON.parse(row.data as string) as SubAgentTask);
  let deferredHandoff: AssetRemediationWork['deferredHandoff'];
  for (const task of tasks) {
    if (!task || !task.role || typeof task.role !== 'object') return;
    if (
      task.role.id !== 'assets' &&
      !(task.role.kind === 'implementer' &&
        task.role.capabilities?.some(
          (capability) => capability === 'image' || capability === 'video',
        ))
    )
      continue;
    if (task.status === 'queued' || task.status === 'running') return;
    if (o.taskSettled?.(task)) continue;
    if (
      !o.idleSourceDeferral ||
      !isReportedGameArtTask(task) ||
      task.goalBinding?.goalId !== current.id ||
      task.goalBinding?.contractHash !== current.contractHash
    )
      return;
    const deferral = o.idleSourceDeferral(task);
    if (
      !deferral ||
      !deferral.witness.manifest.files.every(
        (file) => file.kind === 'added' && isGameAssetHandoffManifest(file.path),
      )
    )
      return;
    // Only Main's read-only cue can coexist with the historical manifest.
    // The receipt is diagnostic and never changes the stable work identity.
    deferredHandoff = deferredHandoff
      ? { ...deferredHandoff, count: deferredHandoff.count + 1 }
      : { taskId: task.id, receiptRef: deferral.id, count: 1 };
  }
  candidates.sort(
    (a, b) => a.assetSha256.localeCompare(b.assetSha256) || a.assetId.localeCompare(b.assetId),
  );
  const workKey = hash({
    protocol: 'asset-remediation-v1',
    owner,
    project: current.projectId,
    session: current.sessionId,
    goal: current.id,
    contract: current.contractHash,
    method: 'reference-art-production-v1',
    references: referenceSources,
    assets: [...new Set(candidates.map((c) => c.assetSha256))].sort(),
  });
  const playtest = store.db
    .prepare(
      `SELECT data FROM records WHERE kind='playtest' AND owner=? AND json_extract(data,'$.projectId')=? AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.sourceSha256')=? AND json_extract(data,'$.status') IN('passed','failed') ORDER BY rowid DESC LIMIT 1`,
    )
    .get(owner, current.projectId, current.sessionId, current.runtime.sourceVersion) as
    { data: string } | undefined;
  const saved = playtest && (JSON.parse(playtest.data) as PlaytestJob | undefined);
  const work: AssetRemediationWork = {
    protocol: 'asset-remediation-v1',
    workKey,
    phase: 'art-production',
    goalId: current.id,
    contractHash: current.contractHash,
    sourceVersion: current.runtime.sourceVersion,
    observation: { runId: mainId, sha256 },
    referenceSources,
    candidates: [],
    candidateCount: candidates.length,
    omittedCandidates: candidates.length,
    ...(deferredHandoff ? { deferredHandoff } : {}),
    ...(saved
      ? {
          savedPlaytest: {
            id: saved.id,
            sourceVersion: saved.sourceSha256!,
            read: {
              tool: 'inspect_playtest_capture' as const,
              parameters: {
                playtestId: saved.id,
                captureKind: 'rendering' as const,
                renderingView: 'assets' as const,
              },
            },
          },
        }
      : {}),
    instruction:
      (deferredHandoff
        ? '暂缓的素材清单仍需独立审阅。只推进本轮视觉候选，不把旧交付视为已完成，不重提其生成请求。'
        : '') +
      '以下候选是已与原参考核对、需要修订的素材本体，排序仅为稳定索引，不代表美术优先级。Main在本阶段顺序承担artist，原协作任务、权限和取消状态保持原样。选择一项影响当前画面的素材，按原帧可见的轮廓、配色、身体/坐骑/特效组件制作修订版并复检，不按角色名称虚构造型。优先复用清晰的原片部件和已验证合格的产物；未知付费请求只查询原ID。交付实际asset/SHA与原片对比，然后接入游戏检查比例、位置和遮挡。代码布局修复可以解决独立的装配问题，但不能消除同一旧素材的身份差距。每项deviations为有界摘录，omittedDeviations>0时用readReview读取已有完整评审，不重做同一评审。存在于工程不代表已被绘制，采样未观测也不等于未使用；重复读取、改计划或换渲染色值不能算素材修订已完成。',
    grantsPermissions: false,
    grantsCompletion: false,
    progressGranted: false,
    submitsMedia: false,
  };
  // Cover distinct assets before adding more detail to the first one. The old
  // projection showed two background deviations but erased all hero deviations.
  for (const candidate of candidates) {
    const item = {
      ...candidate,
      deviations: candidate.deviations.slice(0, 1),
      omittedDeviations: candidate.deviationCount - Math.min(1, candidate.deviations.length),
    };
    work.candidates.push(item);
    work.omittedCandidates--;
    if (Buffer.byteLength(JSON.stringify(work)) > 8000) {
      work.candidates.pop();
      work.omittedCandidates++;
    }
  }
  // A long first excerpt must not erase the only actionable identity. Preserve
  // its exact job/receipt and make the required read explicit instead.
  if (!work.candidates.length) {
    const first = candidates[0];
    work.candidates.push({ ...first, deviations: [], omittedDeviations: first.deviationCount });
    work.omittedCandidates--;
  }
  for (let depth = 1; depth < 3; depth++)
    for (const item of work.candidates) {
      const original = candidates.find((c) => c.assetId === item.assetId)!;
      if (item.deviations.length !== depth || !original.deviations[depth]) continue;
      item.deviations.push(original.deviations[depth]);
      item.omittedDeviations--;
      if (Buffer.byteLength(JSON.stringify(work)) > 8000) {
        item.deviations.pop();
        item.omittedDeviations++;
      }
    }
  return work;
}
