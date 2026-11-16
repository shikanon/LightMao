import { z } from 'zod';
import { playtestAudioWindowBindingSchema } from './playtest-audio-window.ts';
import { audioFrameOrderClockSchema, audioFrameOrderGuidance } from './audio-frame-order-clock.ts';

export const audioFidelityReviewVersion = 'game-audio-fidelity-v1' as const;
export const audioFidelityFrameOrderReviewVersion = 'game-audio-fidelity-v2-frame-order' as const;
const version = z.enum([audioFidelityReviewVersion, audioFidelityFrameOrderReviewVersion]);
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const text = z.string().trim().min(1).max(600);
const clip = z.object({
  evidenceId: z.enum(['actual-audio', 'reference-audio']),
  sha256: sha,
  bytes: z.number().int().positive().max(4 * 1024 * 1024),
  offsetSeconds: z.number().finite().min(0).max(86400),
  durationSeconds: z.number().finite().positive().max(12.25),
  clock: audioFrameOrderClockSchema.optional(),
}).strict();
export const audioFidelityReviewContextSchema = z.object({
  version,
  projectId: z.uuid(),
  sessionId: z.uuid(),
  referenceId: z.uuid(),
  playtestId: z.uuid(),
  clipId: z.string().regex(/^audio-[0-2]$/u),
  sourceVersion: sha,
  referenceVersion: sha,
  manifestSha256: sha,
  actualWindow: playtestAudioWindowBindingSchema.optional(),
  actual: clip.extend({ evidenceId: z.literal('actual-audio') }),
  reference: clip.extend({ evidenceId: z.literal('reference-audio') }),
}).strict().superRefine((context, ctx) => {
  if ((context.version === audioFidelityFrameOrderReviewVersion) !== !!context.reference.clock ||
      (context.reference.clock && (context.reference.offsetSeconds !== 0 ||
        context.reference.clock.sourceSha256 !== context.referenceVersion ||
        context.reference.durationSeconds !== context.reference.clock.frameCount / 24000)) ||
      context.actual.clock !== undefined)
    ctx.addIssue({ code: 'custom', message: '音频保真版本、模型帧序时钟或来源不符' });
  const selected = context.actualWindow;
  if (selected && (
    selected.parent.projectId !== context.projectId ||
    selected.parent.sessionId !== context.sessionId ||
    selected.parent.playtestId !== context.playtestId ||
    selected.parent.clipId !== context.clipId ||
    selected.parent.sourceSha256 !== context.sourceVersion ||
    selected.parent.manifestSha256 !== context.manifestSha256 ||
    selected.actual.sha256 !== context.actual.sha256 ||
    selected.actual.bytes !== context.actual.bytes ||
    selected.actual.offsetSeconds !== context.actual.offsetSeconds ||
    selected.actual.durationSeconds !== context.actual.durationSeconds
  )) ctx.addIssue({ code: 'custom', message: '音频保真上下文的实际窗口与父录音不符' });
});
export type AudioFidelityReviewContext = z.infer<typeof audioFidelityReviewContextSchema>;
export const audioFidelityReviewBindingSchema = z.object({
  version,
  contextSha256: sha,
}).strict();
export type AudioFidelityReviewBinding = z.infer<typeof audioFidelityReviewBindingSchema>;
const observedSpan = z.object({
  evidenceId: z.enum(['actual-audio', 'reference-audio']),
  description: text,
  startSeconds: z.number().finite().nonnegative(),
  endSeconds: z.number().finite().nonnegative(),
}).strict().refine((value) => value.endSeconds > value.startSeconds, '音频观测区间须连续且非空');
export const audioFidelityCriteria = ['music', 'effects', 'speech', 'mix', 'timing'] as const;
export const audioFidelityReviewResultSchema = z.object({
  version,
  decision: z.enum(['faithful', 'revise', 'uncertain']),
  criteria: z.array(z.object({
    criterion: z.enum(audioFidelityCriteria),
    status: z.enum(['matched', 'different', 'uncertain']),
    confidence: z.number().min(0).max(1),
    actual: observedSpan,
    reference: observedSpan,
  }).strict()).length(5),
  uncertainties: z.array(text).max(8),
}).strict().superRefine((value, context) => {
  if (new Set(value.criteria.map((item) => item.criterion)).size !== 5)
    context.addIssue({ code: 'custom', message: '五项音频维度须各出现一次' });
  if (value.criteria.some((item) =>
    item.actual.evidenceId !== 'actual-audio' || item.reference.evidenceId !== 'reference-audio'))
    context.addIssue({ code: 'custom', message: '音频维度须分别绑定实际和参考输入' });
  const different = value.criteria.some((item) => item.status === 'different');
  const uncertain = value.criteria.some((item) => item.status === 'uncertain');
  if (value.decision === 'faithful' && (different || uncertain || value.uncertainties.length ||
    value.criteria.some((item) => item.confidence < 0.85)))
    context.addIssue({ code: 'custom', message: 'faithful不能带偏离、不确定或低置信度维度' });
  if (value.decision === 'revise' && !different)
    context.addIssue({ code: 'custom', message: 'revise须指出实际听到的偏离' });
  if (value.decision === 'uncertain' && !uncertain && !value.uncertainties.length)
    context.addIssue({ code: 'custom', message: 'uncertain须保留无法确认的音频事项' });
});
export type AudioFidelityReviewResult = z.infer<typeof audioFidelityReviewResultSchema>;
type Manifest = readonly {
  id: string; kind: string; sha256: string; bytes: number; seconds: number; durationSeconds?: number;
  clock?: z.infer<typeof audioFrameOrderClockSchema>;
}[];

export function assertAudioFidelityManifest(
  context: AudioFidelityReviewContext,
  scope: { projectId: string; sessionId?: string; sourceVersion?: string; referenceVersion?: string },
  manifest: Manifest,
) {
  if (scope.projectId !== context.projectId || scope.sessionId !== context.sessionId ||
    scope.sourceVersion !== context.sourceVersion || scope.referenceVersion !== context.referenceVersion ||
    manifest.length !== 2) throw Error('音频保真审阅的范围或输入数量不符');
  for (const clip of [context.actual, context.reference]) {
    const input = manifest.find((item) => item.id === clip.evidenceId);
    if (!input || input.kind !== 'audio' || input.sha256 !== clip.sha256 ||
      input.bytes !== clip.bytes || input.seconds !== clip.offsetSeconds ||
      input.durationSeconds !== clip.durationSeconds || JSON.stringify(input.clock) !== JSON.stringify(clip.clock))
      throw Error('音频保真审阅须绑定两段实际提交音轨的原始字节和完整区间');
  }
}

export function assertAudioFidelityResult(result: AudioFidelityReviewResult, manifest: Manifest) {
  if (manifest.length !== 2 || manifest.some((item) => item.kind !== 'audio'))
    throw Error('音频保真结论缺少两段真实输入');
  for (const item of result.criteria) for (const span of [item.actual, item.reference]) {
    const input = manifest.find((clip) => clip.id === span.evidenceId);
    if (!input || input.durationSeconds === undefined ||
      Math.abs(span.startSeconds - input.seconds) > 1e-6 ||
      Math.abs(span.endSeconds - input.seconds - input.durationSeconds) > 1e-6)
      throw Error('音频保真维度必须覆盖完整提交区间，不能用短片段批准整个采样');
  }
}

export const audioFidelityReviewGuidance =
  '本次是独立音频保真审阅，只听两段实际输入。不得从问题、目标、阶段标签、代码、字幕或文件名猜测声音，也不能为达到目标把差异说成一致。' +
  '在公共字段外必须输出audioFidelityReview，version为game-audio-fidelity-v1，decision为faithful/revise/uncertain。criteria恰好五项：music、effects、speech、mix、timing，各出现一次。' +
  '每项写criterion、status(matched/different/uncertain)、confidence(0到1)，actual与reference各为{evidenceId,description,startSeconds,endSeconds}。actual只引用actual-audio，reference只引用reference-audio。' +
  '逐项比较配乐旋律/音色与节奏、可辨音效种类、实际语音原文、音量层次与削波/静音、声音事件顺序/间隔与对应关系。真实都缺少某类声音可以matched，不能凭原型有声推成保真。' +
  '每项明确描述各自听到的内容，并使用本次各自完整音轨的原始offset到offset+duration区间，不跳过不符的部分；不能确认事件对应或完整采样时给uncertain。' +
  'uncertainties是最多8个非空字符串的数组。faithful要求五项均matched、每项confidence至少0.85且uncertainties为空；存在偏离给revise并保留different项目；不能确认的事项保留uncertain。' +
  '不得输出视觉scores。这个结论只评价当前两段采样，不能声明完整游戏、未采样声音或用户目标已通过。';
export function audioFidelityGuidance(context: AudioFidelityReviewContext) {
  return context.version === audioFidelityFrameOrderReviewVersion
    ? audioFidelityReviewGuidance.replaceAll(audioFidelityReviewVersion, audioFidelityFrameOrderReviewVersion) +
      audioFrameOrderGuidance +
      'timing只评价输入帧序内的声音对应关系；跨映射段的原片间隔没有随WAV提交，不得批准原片连续时序。'
    : audioFidelityReviewGuidance;
}
