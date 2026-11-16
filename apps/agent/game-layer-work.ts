import { createHash } from 'node:crypto';
import { z } from 'zod';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import { attachmentLayerComparisonSchema } from './attachment-layer-comparison.ts';
import type { ScopedAttachmentLayerPair, ScopedAttachmentLayerReview } from './conversation-attachments.ts';

export interface GameLayerDiagnosticCandidate {
  jobId: string;
  assetId: string;
  assetSha256: string;
  path?: string;
  pair?: ScopedAttachmentLayerPair;
  review?: Omit<ScopedAttachmentLayerReview, 'assetId'>;
}
export interface GameLayerInvestigationWork {
  protocol: 'game-layer-investigation-v1';
  phase: 'art-production';
  workKey: string;
  goalId: string;
  contractHash: string;
  sourceVersion: string;
  coverage: 'scoped-layer-observations-only';
  referenceSources: { id: string; sha256: string }[];
  candidates: {
    assetId: string;
    assetSha256: string;
    path: string;
    presence: 'snapshot-byte-match-only';
    runtimeDisplayed: 'unknown';
    intendedGameUse: 'not-verified';
    layer: {
      generationJobId: string;
      zIndex: number;
      baseWidth: number;
      baseHeight: number;
      absoluteBBox: number[];
    };
    reference: { assetId: string; sha256: string };
    nativeObservation: { jobId: string; outputSha256: string; terminalUpdatedAt: string };
    observationExcerpt: string;
    readReview: { tool: 'get_perception_result'; parameters: { jobId: string } };
  }[];
  candidateCount: number;
  omittedCandidates: number;
  continue: { tool: 'list_game_asset_slots'; parameters: { view: 'layer_reviews' } };
  instruction: string;
  grantsPermissions: false;
  grantsCompletion: false;
  grantsAcceptance: false;
  grantsReplay: false;
  grantsSpending: false;
  progressGranted: false;
  submitsMedia: false;
}
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[\w:-]{1,160}$/u.test(v);
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const pathIsExact = (path: unknown): path is string =>
  typeof path === 'string' && path.length <= 768 && !/[\u0000-\u001f\u007f\\]/u.test(path) &&
  path.split('/').every((part) => part && part !== '.' && part !== '..') &&
  safeDiagnosticText(path, 768) === path;

/** Called only with the host's fresh fingerprint and authenticated cropped-layer
 * GET observations. This projects investigation data; it never classifies a
 * layer as aligned/revise or opens dispatch, spending, replay or acceptance.
 */
export function prepareGameLayerInvestigationWork(input: {
  ownerId: string;
  goalId: string;
  contractHash: string;
  sourceVersion: string;
  referenceSources: { id: string; sha256: string }[];
  layers: readonly GameLayerDiagnosticCandidate[];
}): GameLayerInvestigationWork | undefined {
  if (!id(input.ownerId) || !id(input.goalId) || !hex(input.contractHash) || !hex(input.sourceVersion) ||
      !input.referenceSources.length || input.referenceSources.length > 16 ||
      input.referenceSources.some((ref) => !id(ref.id) || !hex(ref.sha256)) ||
      new Set(input.referenceSources.map((ref) => ref.id)).size !== input.referenceSources.length) return;
  const candidates: GameLayerInvestigationWork['candidates'] = [];
  const seen = new Set<string>();
  for (const entry of input.layers) {
    const { pair, review } = entry;
    const parsed = attachmentLayerComparisonSchema.safeParse(pair?.layerComparison);
    if (!pair || !review || !parsed.success || !pathIsExact(entry.path) ||
        !z.uuid().safeParse(entry.assetId).success || pair.assetId !== entry.assetId ||
        !z.uuid().safeParse(pair.referenceAssetId).success ||
        entry.jobId !== parsed.data.generationJobId || entry.assetSha256 !== parsed.data.assetSha256 ||
        review.status !== 'completed' || review.purpose !== 'vision' ||
        review.exactReferenceCrop !== true || review.coordinateMapping !== 'aspect-matched-scale' ||
        review.referenceAssetId !== pair.referenceAssetId ||
        review.sourceSha256 !== entry.assetSha256 || review.referenceSha256 !== parsed.data.referenceSha256 ||
        !z.uuid().safeParse(review.jobId).success || !hex(review.outputSha256) ||
        !z.iso.datetime().safeParse(review.terminalUpdatedAt).success) continue;
    // Multiple conflicting observations for one asset are not a work cue.
    if (seen.has(entry.assetId)) return;
    seen.add(entry.assetId);
    const { generationJobId, zIndex, baseWidth, baseHeight, absoluteBBox } = parsed.data;
    candidates.push({
      assetId: entry.assetId,
      assetSha256: entry.assetSha256,
      path: entry.path,
      presence: 'snapshot-byte-match-only',
      runtimeDisplayed: 'unknown',
      intendedGameUse: 'not-verified',
      layer: { generationJobId, zIndex, baseWidth, baseHeight, absoluteBBox },
      reference: { assetId: pair.referenceAssetId, sha256: parsed.data.referenceSha256 },
      nativeObservation: {
        jobId: review.jobId!,
        outputSha256: review.outputSha256,
        terminalUpdatedAt: review.terminalUpdatedAt!,
      },
      observationExcerpt: safeDiagnosticText(review.observationExcerpt ?? '', 240) ?? '',
      readReview: { tool: 'get_perception_result', parameters: { jobId: review.jobId! } },
    });
  }
  if (!candidates.length) return;
  candidates.sort((a, b) => a.assetSha256.localeCompare(b.assetSha256) || a.assetId.localeCompare(b.assetId));
  const referenceSources = [...input.referenceSources].sort((a, b) => a.id.localeCompare(b.id));
  const work: GameLayerInvestigationWork = {
    protocol: 'game-layer-investigation-v1',
    phase: 'art-production',
    workKey: digest({
      protocol: 'game-layer-investigation-v1', ownerId: input.ownerId, goalId: input.goalId,
      contractHash: input.contractHash, referenceSources,
      evidence: candidates.map(({ assetId, assetSha256, layer, reference, nativeObservation }) =>
        ({ assetId, assetSha256, layer, reference,
          jobId: nativeObservation.jobId, outputSha256: nativeObservation.outputSha256 })),
    }),
    goalId: input.goalId,
    contractHash: input.contractHash,
    sourceVersion: input.sourceVersion,
    coverage: 'scoped-layer-observations-only',
    referenceSources,
    candidates: [],
    candidateCount: candidates.length,
    omittedCandidates: candidates.length,
    continue: { tool: 'list_game_asset_slots', parameters: { view: 'layer_reviews' } },
    instruction:
      '本阶段由Main按现有权限顺序承担artist。以下是已完成的原帧区域与实际分层素材观察，不预设任何图层必须返工，也不是普通图片的revise/aligned判定。' +
      '先用readReview读取原任务的具体观察与未知，结合当前游戏截图选择复用、修订或装配；身份和轮廓偏差修素材，正确但遮挡或未绘制的素材修装配。' +
      '有omittedCandidates时用continue分页发现其余当前图层的原始评审；也可传assetPath精确查当前消费文件的别名。按next原参数续读，源码或候选变化时重读首页。' +
      '分页的origin给出核验的原视频/帧SHA、采样或解码时间和crop，declaredSlots给出当前合同精确路径的用途声明；没有映射时先核对实际消费路径和合同，不能按素材名补映射。' +
      '先核对目标阶段/用途、来源原帧/crop与实际像素形态。原裁图相符、图层名或原坐标都不证明适合当前槽位；原坐标只用于还原来源画面。头像卡、半身像和完整身体分别核验，卡牌被当站立角色时要找同角色完整身体参考并补素材，移动、缩放、改名或抠图不能补出缺失身体。' +
      '裁剪主体周围的背景、其他角色和UI缺失本身不是缺陷；原片遮挡的武器、肢体和动作仍未知，不能按名字虚构。' +
      '原路径只证明同一素材字节在本次工程快照中，未证明显示。完成后回传实际asset/SHA、原片对照及游戏内显示证据。' +
      '此上下文本身不提交媒体或授予额度；后续生成仍按当前Goal既有权限与额度由宿主校验。已有任务只读原ID，未知计费状态保持原样，不重发原请求。换源码、重读、改计划不能算素材修订完成。',
    grantsPermissions: false, grantsCompletion: false, grantsAcceptance: false,
    grantsReplay: false, grantsSpending: false, progressGranted: false, submitsMedia: false,
  };
  for (const candidate of candidates) {
    work.candidates.push(candidate);
    work.omittedCandidates--;
    if (Buffer.byteLength(JSON.stringify(work)) > 8000) {
      work.candidates.pop();
      work.omittedCandidates++;
    }
  }
  return work.candidates.length ? work : undefined;
}
