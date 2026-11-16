import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { GoalEvidence, PlaytestJob } from '../../packages/shared/types.ts';
import type { PerceptionJob, ReferenceMedia } from '../../packages/shared/perception.ts';
import { goalDigest } from './long-horizon.ts';
import { isVisualAssessmentRequestId, visualScoreCoversReferenceStages } from './assessment-sampling.ts';
import { referenceScoreStages } from './reference-score-stages.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
type Record = {
  id: string; jobId: string; projectId: string; referenceId: string; playtestId: string;
  sourceSha256: string; referenceSha256: string; samplingVersion: string;
  coverage: { id: string; seconds: number }[];
  imageProvenance: {
    id: string; seconds: number;
    original: { sha256: string; bytes: number; mime: string };
    encoded: { sha256: string; bytes: number; mime: string };
  }[];
  referenceStages?: { overviewJobId?: string; selected: { frameId?: string; stage: string }[] };
};
type Intent = {
  id: string; projectId?: string; sessionId: string; runId?: string;
  sourceVersion?: string; referenceVersion?: string; inputSha256?: string;
  coverage: Record['coverage']; imageProvenance: Record['imageProvenance'];
  referenceStages?: Record['referenceStages'];
};
export interface VisualWorkflowEvidenceHost {
  store: Pick<Store, 'get' | 'list'>;
  ownerId: string; projectId: string; sessionId: string;
  phaseOnly: boolean; eligibleRunIds: ReadonlySet<string>;
  goalId?: string;
  runGoal: (id: string) => string | undefined;
  reference: (id: string) => ReferenceMedia;
  playtest: (id: string) => PlaytestJob;
  perception: (id: string) => Promise<PerceptionJob>;
  verifyVersion: (playtestId: string) => Promise<void>;
  producedAfterAmendment: (at: string | undefined) => void;
  /** Global goal threshold; phase gates are evaluated by structured-plan.ts. */
  minScore?: number;
}
const fail = (message: string): never => {
  throw Object.assign(Error(message), { statusCode: 409 });
};

/** Read an existing authenticated original task. Phase-only comparison never
 * dispatches, supplies a score or grants global acceptance. */
export async function verifyVisualWorkflowEvidence(
  host: VisualWorkflowEvidenceHost, ref: string,
): Promise<GoalEvidence> {
  const { store, ownerId } = host;
  const candidates = ['visual-assessment', ...(host.phaseOnly ? ['visual-comparison'] : [])].flatMap(kind =>
    store.list<Record>(kind, ownerId).filter(row => row.jobId === ref && row.projectId === host.projectId)
      .map(record => ({ kind, record })));
  if (candidates.length !== 1) fail('缺少唯一的本项目原始画面对照或评分记录');
  const { kind, record } = candidates[0];
  const comparison = kind === 'visual-comparison', intentKind = kind + '-intent';
  const intent = store.get<Intent>(intentKind, record.id, ownerId) ||
    fail('缺少原画面提交意图，不能校验阶段证据');
  const snapshot = () => goalDigest({
    record: store.get(kind, record.id, ownerId),
    intent: store.get(intentKind, record.id, ownerId),
  });
  const baseline = snapshot();
  const result = await host.perception(ref);
  const actual = host.playtest(record.playtestId), reference = host.reference(record.referenceId);
  host.producedAfterAmendment(actual.startedAt);
  host.producedAfterAmendment(result.createdAt);
  if (!intent || intent.id !== record.id || record.jobId !== ref ||
    (comparison ? !/^comparison:game-comparison-v1:[a-f0-9]{64}$/u.test(record.id)
      : !isVisualAssessmentRequestId(record.id)) ||
    result.id !== ref || result.requestId !== record.id || result.projectId !== host.projectId ||
    result.sessionId !== host.sessionId || result.sessionId !== intent.sessionId ||
    (intent.projectId !== undefined && intent.projectId !== host.projectId) ||
    (intent.runId !== undefined && intent.runId !== result.runId) ||
    (intent.sourceVersion !== undefined && intent.sourceVersion !== record.sourceSha256) ||
    (intent.referenceVersion !== undefined && intent.referenceVersion !== record.referenceSha256) ||
    (intent.inputSha256 !== undefined && intent.inputSha256 !== result.inputSha256) ||
    result.purpose !== (comparison ? 'vision' : 'score') || result.status !== 'completed' ||
    !result.result || !sha.safeParse(result.inputSha256).success || !sha.safeParse(result.outputSha256).success ||
    (!comparison && (!Number.isInteger(result.visualScore) || result.visualScore! < 0 || result.visualScore! > 100)) ||
    result.sourceVersion !== record.sourceSha256 || actual.sourceSha256 !== record.sourceSha256 ||
    result.referenceVersion !== record.referenceSha256 || reference.sha256 !== record.referenceSha256 ||
    reference.projectId !== host.projectId || actual.projectId !== host.projectId ||
    actual.sessionId !== host.sessionId || !actual.runId || !result.runId ||
    !host.eligibleRunIds.has(actual.runId) || !host.eligibleRunIds.has(result.runId) ||
    (host.goalId && (host.runGoal(actual.runId) !== host.goalId || host.runGoal(result.runId) !== host.goalId)))
    fail('画面对照或评分未完成、原任务/会话/参考或版本不符');
  if (!Array.isArray(record.coverage) || !Array.isArray(record.imageProvenance) ||
    !Array.isArray(result.inputManifest) || record.coverage.length < 2 || record.coverage.length > 12 ||
    record.coverage.length !== record.imageProvenance.length ||
    record.coverage.length !== result.inputManifest.length ||
    new Set(record.coverage.map(image => image.id)).size !== record.coverage.length ||
    new Set(record.imageProvenance.map(image => image.id)).size !== record.coverage.length ||
    new Set(result.inputManifest.map(image => image.id)).size !== record.coverage.length ||
    goalDigest(record.coverage) !== goalDigest(intent.coverage) ||
    goalDigest(record.imageProvenance) !== goalDigest(intent.imageProvenance) ||
    goalDigest({ stages: record.referenceStages }) !== goalDigest({ stages: intent.referenceStages }) ||
    !record.coverage.some(image => image.id.startsWith('reference-')) ||
    !record.coverage.some(image => image.id.startsWith('actual-')) ||
    record.coverage.some(image => {
      const encoded = record.imageProvenance.find(entry => entry.id === image.id);
      const submitted = result.inputManifest.find(entry => entry.id === image.id);
      return !encoded || !submitted || submitted.kind !== 'image' ||
        !sha.safeParse(encoded.original?.sha256).success || !sha.safeParse(encoded.encoded?.sha256).success ||
        submitted.sha256 !== encoded.encoded.sha256 || submitted.bytes !== encoded.encoded.bytes ||
        image.seconds !== submitted.seconds || image.seconds !== encoded.seconds;
    }))
    fail('原画面提交意图、输入清单或图像来源不符，不能把其他任务当成阶段证据');
  const recognizedStages = new Set(record.referenceStages?.selected.map(item => item.stage)
    .filter(stage => ['lineup', 'draft', 'combat', 'combat-choice', 'result'].includes(stage)) || []);
  // The selected stage list must not hide a stage identified by the original
  // authenticated overview. Empty or narrowed local lists do not widen proof.
  const overviewId = !comparison && record.referenceStages?.overviewJobId;
  const overviewStages = overviewId
    ? referenceScoreStages(reference, overviewId, await host.perception(overviewId)) : [];
  const requiredStages = overviewStages.filter(item => item.stage !== 'outside');
  const referenceImages = new Set(result.inputManifest.map(image => image.id));
  if (overviewId && (requiredStages.length === 0 ||
    requiredStages.some(item => !record.referenceStages!.selected.some(selected =>
      selected.stage === item.stage && referenceImages.has('reference-' + selected.frameId))) ||
    record.referenceStages!.selected.some(selected => !overviewStages.some(item =>
      item.frameId === selected.frameId && item.stage === selected.stage))))
    fail('原参考阶段依据缺失或已被局部选择缩小，须回读原概要和实际提交帧重新校准');
  const stageCoverage = !comparison && recognizedStages.size > 0 &&
    requiredStages.length > 0 &&
    visualScoreCoversReferenceStages(store, ownerId, result, { selected: requiredStages });
  if (!comparison && recognizedStages.size > 0 && !stageCoverage)
    fail('评分输入尚未覆盖参考已识别的全部游戏阶段。请核对同源码实际帧并补齐缺失观测；高分或结算帧不能替代其他阶段。');
  if (!host.phaseOnly && host.minScore !== undefined && !stageCoverage)
    fail('默认评分缺少可核对的参考阶段覆盖依据；抽样帧或空阶段集合不能证明完整游戏验收');
  if (!host.phaseOnly && host.minScore !== undefined && result.visualScore! < host.minScore)
    fail(`视觉评分 ${result.visualScore}/100 尚未达到目标门槛 ${host.minScore}，请按评审修复并复验当前版本；目标未完成。`);
  await host.verifyVersion(actual.id);
  if (snapshot() !== baseline) fail('阶段校验期间原画面记录或提交意图变化，请回读原任务重新校准');
  return {
    kind: 'visual-assessment', ref: result.id, sha256: record.sourceSha256,
    summary: comparison ? '原指定帧对照已核对；仅对应提交画面，无全局分数'
      : `视觉 ${result.visualScore}/100；模型 ${result.model}，不替代玩法、动画、音频或同步验收`,
    assessment: {
      scope: stageCoverage ? 'sampled-reference-stages' : 'sampled-frames',
      referenceId: reference.id, referenceVersion: reference.sha256,
      receiptSha256: goalDigest({ baseline, inputSha256: result.inputSha256,
        outputSha256: result.outputSha256, result: result.result, inputManifest: result.inputManifest }),
      ...(!comparison ? { score: result.visualScore } : {}),
      wholeGameVerified: false,
    },
  };
}
