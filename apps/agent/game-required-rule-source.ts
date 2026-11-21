import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentGoal } from '../../packages/shared/types.ts';
import type { Store } from '../../packages/shared/store.ts';
import {
  snapshotGameReferenceReviewEvidence, type GameReferenceReviewInput,
} from './game-contract-review.ts';
import type { GameContractSource } from './game-contract-review-protocol.ts';
import type { RequiredRuleReferenceEvidence } from './game-required-rule-reference.ts';

export const REQUIRED_RULE_SOURCE_PROTOCOL = 'lightmao-required-rule-source-v1';
export function requiredRuleCanonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(requiredRuleCanonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => JSON.stringify(key) + ':' + requiredRuleCanonical(item)).join(',') + '}';
  return JSON.stringify(value);
}
export const requiredRuleDigest = (text: string) => createHash('sha256').update(text).digest('hex');
export const requiredRuleHash = (value: unknown) => requiredRuleDigest(requiredRuleCanonical(value));
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export type RequiredRuleSourceInput = GameReferenceReviewInput & {
  sessionId: string;
  /** The caller supplies the host's canonical Goal, not arguments from Main. */
  goal: AgentGoal;
  hostReferenceEvidence?: RequiredRuleReferenceEvidence;
};
export interface RequiredRuleSourceUnit {
  id: string;
  kind: 'user-requirement' | 'reference-observation' | 'reference-unknown';
  text: string;
  sourceRefs: GameContractSource[];
  originIndex?: number;
  span?: {
    referenceId: string; sourceVersion: string; modality: 'visual' | 'audio';
    basis: 'sample-point' | 'source-absolute' | 'submitted-clip-bounds' | 'unmapped';
    startSeconds?: number; endSeconds?: number;
  };
  /** Preserve model uncertainty and the actual original observation verbatim. */
  original?: unknown;
}
type Interval = { startSeconds: number; endSeconds: number };
function missingSpans(duration: number | undefined, intervals: Interval[]): Interval[] | undefined {
  if (duration === undefined) return;
  let end = 0;
  const gaps: Interval[] = [];
  for (const interval of [...intervals].sort((a, b) =>
    a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds)) {
    if (interval.startSeconds > end)
      gaps.push({ startSeconds: end, endSeconds: Math.min(duration, interval.startSeconds) });
    end = Math.max(end, Math.min(duration, interval.endSeconds));
    if (end === duration) break;
  }
  if (end < duration) gaps.push({ startSeconds: end, endSeconds: duration });
  return gaps.filter(span => span.endSeconds > span.startSeconds);
}

/** No implementation contract, functionalSlices, plan or Main-reported rules
 * enter this packet. Submitted-window coverage is explicitly not semantic
 * completeness; gaps and all original unknowns survive the extraction. */
export function snapshotRequiredRuleSources(input: RequiredRuleSourceInput, store: Pick<Store, 'list'>) {
  if (!input.owner || !input.sessionId || input.goal.sessionId !== input.sessionId ||
    input.goal.projectId !== input.projectId || !sha.safeParse(input.goal.contractHash).success ||
    !input.goal.id || !input.goal.objective?.trim())
    throw Error('必需规则提取缺少规范Goal和同owner/project/session宿主范围');
  const selectedReferenceIds = [...new Set(input.selectedReferenceIds)].sort();
  const references = snapshotGameReferenceReviewEvidence(input, store);
  const goalSource: GameContractSource = {
    kind: 'goal', id: input.goal.id, sha256: input.goal.contractHash!,
  };
  const userConstraints = (input.goal.userConstraints || []).map((value, index) => ({
    text: value.text, sourceRef: {
      kind: 'constraint' as const, id: `${input.goal.id}/constraint/${index}`,
      sha256: requiredRuleDigest(value.text),
    },
  }));
  const units: RequiredRuleSourceUnit[] = [];
  const add = (unit: Omit<RequiredRuleSourceUnit, 'id'>) => {
    units.push({ id: requiredRuleHash(unit), ...unit });
  };
  add({ kind: 'user-requirement', text: input.goal.objective, sourceRefs: [goalSource] });
  for (const constraint of userConstraints)
    add({ kind: 'user-requirement', text: constraint.text, sourceRefs: [constraint.sourceRef] });
  const gaps = references.missing.map(reason => ({ code: 'reference-evidence-missing', reason }));
  if (input.hostReferenceEvidence) {
    const original = input.hostReferenceEvidence;
    if (original.protocol !== 'lightmao-required-rule-reference-originals-v1' ||
      !sha.safeParse(original.backendSha256).success ||
      !['not-archived', 'not-authenticated', 'complete-native-response-authenticated']
        .includes(original.responseEnvelopeValidation) ||
      (original.responseEnvelopeValidation === 'complete-native-response-authenticated' &&
        (original.providerArchiveValidation !== 'recorded-archives-authenticated' ||
          original.candidates.some(row =>
            row.providerArchive?.originals?.responseEnvelopeValidation !== 'complete-native-response-authenticated'))) ||
      (original.providerArchiveValidation === 'recorded-archives-authenticated' &&
        (!original.candidates.length || original.sources.some(row => row.status !== 'authenticated') ||
          original.candidates.some(row => row.status !== 'authenticated' ||
            row.providerArchive?.status !== 'recorded-archives-authenticated'))) ||
      requiredRuleHash(original.sources.map(row => row.referenceId).sort()) !== requiredRuleHash(selectedReferenceIds) ||
      original.candidates.some(row => !selectedReferenceIds.includes(row.referenceId)))
      throw Error('必需规则宿主原参考全集不符');
    if (original.providerArchiveValidation !== 'recorded-archives-authenticated')
      gaps.push({ code: 'provider-original-archive-unverified',
        reason: '原模型保存档案未全部独立认证；保留原GET和不可用项。' });
    if (original.responseEnvelopeValidation !== 'complete-native-response-authenticated')
      gaps.push(original.responseEnvelopeValidation === 'not-archived'
        ? { code: 'provider-response-envelope-unarchived',
          reason: '历史档案只保存响应元数据与输出正文，没有完整HTTP响应，不能证明完整回复结构或据此认证规则穷尽。' }
        : { code: 'provider-response-envelope-unverified',
          reason: '完整响应档案未全部独立认证；原字节、未知字段或失败仍保留，不能认证规则穷尽。' });
    for (const [index, row] of [...original.sources, ...original.candidates].entries()) {
      const reason = row.status === 'unavailable' ? row.reason || '原参考或观察来源不可用' : undefined;
      if (!reason) continue;
      gaps.push({ code: 'original-reference-unavailable', reason: `${row.referenceId}: ${reason}` });
      const reference = references.availableSources.find(source =>
        source.kind === 'reference' && source.id === row.referenceId);
      add({ kind: 'reference-unknown', text: reason, originIndex: index,
        sourceRefs: reference ? [reference] : [], original: row });
    }
    const used = new Set(references.references.flatMap(reference => [
      ...reference.analyses, ...(reference.videoAnalyses || []), ...(reference.audioAnalyses || []),
    ].map(analysis => analysis.sourceRef.id)));
    for (const [index, row] of original.candidates.entries()) {
      if (row.providerArchive?.status === 'unavailable') {
        const reason = row.providerArchive.reason || '原模型保存档案无法独立认证';
        gaps.push({ code: 'original-provider-archive-unavailable', reason: `${row.referenceId}/${row.jobId}: ${reason}` });
        const reference = references.availableSources.find(source =>
          source.kind === 'reference' && source.id === row.referenceId);
        add({ kind: 'reference-unknown', text: reason, originIndex: index,
          sourceRefs: reference ? [reference] : [], original: row });
      }
      if (row.status !== 'authenticated' || !row.jobId || used.has(row.jobId)) continue;
      const reason = '已保存原后端任务未形成可绑定的参考观察；保留全部原回复及未知，不能跳过。';
      gaps.push({ code: 'original-analysis-unusable', reason: `${row.referenceId}/${row.jobId}: ${reason}` });
      const reference = references.availableSources.find(source =>
        source.kind === 'reference' && source.id === row.referenceId);
      add({ kind: 'reference-unknown', text: reason, originIndex: index,
        sourceRefs: reference ? [reference] : [], original: row });
    }
  }
  if (!selectedReferenceIds.length)
    gaps.push({ code: 'selected-reference-missing', reason: '没有选定原始参考；不能认证录屏规则覆盖。' });
  const sourceCoverage = references.references.map(reference => {
    const media = input.references.find(row => row.ownerId === input.owner &&
      row.media.id === reference.sourceRef.id && row.media.projectId === input.projectId)!.media;
    const duration = z.number().finite().positive().max(86400).safeParse(media.durationSeconds);
    const durationSeconds = duration.success ? duration.data : undefined;
    const visualWindows: Array<Interval & { sourceRefs: GameContractSource[]; fps: number }> = [];
    const visualSamples: Array<{ seconds: number; sourceRefs: GameContractSource[] }> = [];
    const audioWindows: Array<Interval & { sourceRefs: GameContractSource[]; timeBasis: string }> = [];
    const spanBase = { referenceId: media.id, sourceVersion: media.sha256 };
    for (const analysis of reference.analyses) {
      if (!analysis.backendOutputSha256)
        gaps.push({ code: 'original-vision-output-unbound', reason: `视觉结果${analysis.sourceRef.id}缺少原输出SHA。` });
      for (const frame of analysis.frames)
        visualSamples.push({ seconds: frame.seconds, sourceRefs: [analysis.sourceRef, frame.sourceRef] });
      for (const [originIndex, observation] of analysis.result.observations.entries()) {
        const frame = analysis.frames.find(frame => frame.sourceRef.id.endsWith('/' + observation.evidenceId));
        if (!frame) throw Error('必需规则视觉观察缺少唯一原采样帧');
        add({ kind: 'reference-observation', text: observation.text, originIndex,
          sourceRefs: [reference.sourceRef, analysis.sourceRef, frame.sourceRef],
          span: { ...spanBase, modality: 'visual', basis: 'sample-point',
            startSeconds: frame.seconds, endSeconds: frame.seconds }, original: observation });
      }
      for (const [originIndex, text] of analysis.result.unknowns.entries()) add({
        kind: 'reference-unknown', text, originIndex, sourceRefs: [reference.sourceRef, analysis.sourceRef],
        span: { ...spanBase, modality: 'visual', basis: 'unmapped' },
      });
    }
    for (const analysis of reference.videoAnalyses || []) {
      const clip = analysis.clip;
      visualWindows.push({ startSeconds: clip.seconds, endSeconds: clip.seconds + clip.durationSeconds,
        fps: clip.video.modelSamplingFps, sourceRefs: [analysis.sourceRef, clip.sourceRef] });
      for (const [originIndex, observation] of analysis.result.observations.entries()) add({
        kind: 'reference-observation', text: observation.text, originIndex,
        sourceRefs: [reference.sourceRef, analysis.sourceRef, clip.sourceRef],
        span: { ...spanBase, modality: 'visual', basis: 'source-absolute',
          startSeconds: observation.startSeconds!, endSeconds: observation.endSeconds! }, original: observation,
      });
      for (const [originIndex, text] of analysis.result.unknowns.entries()) add({
        kind: 'reference-unknown', text, originIndex, sourceRefs: [reference.sourceRef, analysis.sourceRef, clip.sourceRef],
        span: { ...spanBase, modality: 'visual', basis: 'submitted-clip-bounds',
          startSeconds: clip.seconds, endSeconds: clip.seconds + clip.durationSeconds },
      });
    }
    for (const analysis of reference.audioAnalyses || []) {
      for (const clip of analysis.clips) {
        // A frame-order clock does not attest a continuous original-PTS span.
        audioWindows.push({ startSeconds: clip.offsetSeconds,
          endSeconds: clip.offsetSeconds + clip.durationSeconds,
          sourceRefs: [analysis.sourceRef, clip.sourceRef],
          timeBasis: clip.clock ? 'frame-order-not-continuous-source-pts' : 'submitted-source-offset' });
      }
      for (const [originIndex, observation] of analysis.result.observations.entries()) {
        const clip = analysis.clips.find(clip => clip.evidenceId === observation.evidenceId)!;
        const timed = !clip.clock && observation.timeBasis === 'source-absolute' &&
          typeof observation.startSeconds === 'number' && typeof observation.endSeconds === 'number' &&
          observation.startSeconds >= clip.offsetSeconds && observation.endSeconds >= observation.startSeconds &&
          observation.endSeconds <= clip.offsetSeconds + clip.durationSeconds;
        add({ kind: 'reference-observation', text: observation.text, originIndex,
          sourceRefs: [reference.sourceRef, analysis.sourceRef, clip.sourceRef],
          span: { ...spanBase, modality: 'audio', basis: clip.clock ? 'unmapped' :
            timed ? 'source-absolute' : 'submitted-clip-bounds',
          ...(!clip.clock ? { startSeconds: timed ? observation.startSeconds! : clip.offsetSeconds,
            endSeconds: timed ? observation.endSeconds! : clip.offsetSeconds + clip.durationSeconds } : {}) },
          original: observation });
      }
      for (const [originIndex, text] of analysis.result.unknowns.entries()) add({
        kind: 'reference-unknown', text, originIndex, sourceRefs: [reference.sourceRef, analysis.sourceRef],
        span: { ...spanBase, modality: 'audio', basis: 'unmapped' },
      });
    }
    const visualUnsubmittedSpans = missingSpans(durationSeconds, visualWindows);
    const audioUnsubmittedSpans = missingSpans(durationSeconds,
      audioWindows.filter(window => window.timeBasis === 'submitted-source-offset'));
    if (durationSeconds !== undefined && [...visualWindows, ...audioWindows].some(window =>
      window.startSeconds < 0 || window.endSeconds > durationSeconds || window.endSeconds <= window.startSeconds) ||
      durationSeconds !== undefined && visualSamples.some(sample =>
        sample.seconds < 0 || sample.seconds > durationSeconds))
      gaps.push({ code: 'source-observation-out-of-bounds',
        reason: `参考${media.id}的原观察范围与报告时长矛盾，不能据此认证时段覆盖。` });
    if (media.hasVideo === undefined || media.hasAudio === undefined)
      gaps.push({ code: 'source-modality-unknown', reason: `参考${media.id}未证实音/视频流有无。` });
    if (media.hasVideo || media.hasAudio) {
      if (durationSeconds === undefined)
        gaps.push({ code: 'source-duration-unknown', reason: `参考${media.id}缺少有效原片时长，未省略未知时段。` });
      if (media.hasVideo && visualUnsubmittedSpans?.length)
        gaps.push({ code: 'visual-source-spans-unsubmitted', reason: `参考${media.id}仍有未提交视频时段；静图不能填满动作时段。` });
      if (media.hasAudio && audioUnsubmittedSpans?.length)
        gaps.push({ code: 'audio-source-spans-unsubmitted', reason: `参考${media.id}仍有未提交原PTS音频时段。` });
    }
    return {
      sourceRef: reference.sourceRef,
      metadata: { mime: media.mime, bytes: media.bytes, width: media.width, height: media.height,
        durationSeconds, hasVideo: media.hasVideo, hasAudio: media.hasAudio,
        ...(media.durationEvidence ? { durationEvidence: structuredClone(media.durationEvidence) } : {}) },
      visualWindows, visualSamples, audioWindows,
      visualUnsubmittedSpans: visualUnsubmittedSpans ?? 'unknown-source-duration',
      audioUnsubmittedSpans: audioUnsubmittedSpans ?? 'unknown-source-duration',
      semanticCoverage: 'not-certified' as const,
      limitations: ['submitted-windows-do-not-prove-exhaustive-observation',
        'video-model-sampling-is-not-every-source-frame', 'unseen-mechanics-not-invented'],
    };
  });
  if (new Set(units.map(unit => unit.id)).size !== units.length)
    throw Error('必需规则原始证据单元重复；不能合并或丢弃原观察');
  const packet = {
    protocol: REQUIRED_RULE_SOURCE_PROTOCOL, ownerId: input.owner, projectId: input.projectId,
    sessionId: input.sessionId,
    goal: { id: input.goal.id, contractHash: input.goal.contractHash!, objective: input.goal.objective,
      userConstraints },
    scope: 'selected-reference-and-explicit-user-requirements' as const,
    selectedReferenceIds, references: references.references, sourceCoverage, units, gaps,
    ...(input.hostReferenceEvidence ? { hostReferenceEvidence: input.hostReferenceEvidence } : {}),
    availableSources: [goalSource, ...userConstraints.map(value => value.sourceRef), ...references.availableSources],
    wholeGameVerified: false as const, grantsAcceptance: false as const, grantsPermissions: false as const,
  };
  if (Buffer.byteLength(requiredRuleCanonical(packet)) > 480000)
    throw Error('必需规则完整原始证据超过提取边界；未截断参考、约束或未知项');
  return packet;
}
export type RequiredRuleSourcePacket = ReturnType<typeof snapshotRequiredRuleSources>;
