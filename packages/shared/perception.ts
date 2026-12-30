import { visualBriefSchema, visualVerdictSchema, validVisualInputs } from './visual-review-protocol.ts';
import { z } from 'zod';
import { audioFrameOrderClockSchema, type AudioFrameOrderClock } from './audio-frame-order-clock.ts';
import { videoEvidenceSchema } from './video-evidence.ts';
import {
  assetPromptReviewContextSchema,
  assetPromptReviewResultSchema,
  type AssetPromptReviewBinding,
} from './generation-prompt-review.ts';
import {
  audioFidelityReviewContextSchema, audioFidelityReviewResultSchema,
  type AudioFidelityReviewBinding,
} from './audio-fidelity-review.ts';
import {
  videoMotionReviewContextSchema, videoMotionReviewResultSchema, type VideoMotionReviewBinding,
} from './video-motion-review.ts';
const data = z
  .string()
  .min(8)
  .max(5500000)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const perceptionInput = z
  .object({
    requestId: z.string().min(1).max(180),
    projectId: z.string().min(1).max(128),
    sessionId: z.string().max(128).optional(),
    runId: z.string().max(128).optional(),
    purpose: z.enum(['vision', 'audio', 'score']),
    question: z.string().trim().min(1).max(24000),
    frames: z
      .array(
        z
          .object({
            id: z.string().regex(/^[\w-]{1,80}$/),
            seconds: z.number().min(0).max(86400),
            mime: z.enum(['image/jpeg', 'image/png']),
            data,
          })
          .strict(),
      )
      .max(12)
      .default([]),
    audios: z
      .array(
        z
          .object({
            id: z.string().regex(/^[\w-]{1,80}$/),
            offsetSeconds: z.number().min(0).max(86400),
            durationSeconds: z.number().positive().max(90),
            format: z.enum(['wav', 'mp3', 'm4a', 'aac']),
            data,
            clock: audioFrameOrderClockSchema.optional(),
          })
          .strict(),
      )
      .max(2)
      .default([]),
    // Optional preserves every pre-video canonical input and recovery hash.
    videos: z.array(videoEvidenceSchema).min(1).max(2).optional(),
    sourceVersion: z.string().max(128).optional(),
    referenceVersion: z.string().max(128).optional(),
    traceId: z.string().max(128).optional(),
    spanId: z.string().max(128).optional(),
    assetPromptReview: assetPromptReviewContextSchema.optional(),
    audioFidelityReview: audioFidelityReviewContextSchema.optional(),
    videoMotionReview: videoMotionReviewContextSchema.optional(),
    visualReview: visualBriefSchema.optional(),
  })
  .strict()
  .refine(v => v.question.length <= 6000 || !!v.visualReview, '普通感知问题上限为 6000 字')
  .refine(v => !v.visualReview || (v.purpose === 'vision' && !!v.sourceVersion && !v.videos &&
    !v.videoMotionReview && !v.assetPromptReview && !v.audioFidelityReview &&
    validVisualInputs(v.visualReview, v.frames.map(f=>f.id))), '独立评审要求单版或对齐的匿名作品截图')
  .refine(v => v.audios.every(a => !a.clock ||
    (a.format === 'wav' && a.offsetSeconds === 0 && a.durationSeconds === a.clock.frameCount / 24000)),
  '帧序音频须用实际24kHz WAV计数和零起点，不能声明原PTS连续覆盖')
  .refine(
    (v) =>
      v.purpose === 'audio'
        ? v.audios.length > 0 && !v.frames.length && !v.videos
        : (v.frames.length > 0 || !!v.videos?.length) && !v.audios.length,
    '视觉和声音分别请求，不能由画面推测听到了声音',
  )
  .refine(
    (v) =>
      v.purpose !== 'score' ||
      (!v.videos && v.frames.some((f) => f.id.startsWith('reference-')) &&
        v.frames.some((f) => f.id.startsWith('actual-')) &&
        !!v.sourceVersion &&
        !!v.referenceVersion),
    '视觉评分需要参考帧、实际作品帧及双方版本',
  )
  .refine(
    (v) =>
      !v.assetPromptReview ||
      (v.purpose === 'vision' &&
        !v.videos &&
        v.frames.some((frame) => frame.id.startsWith('reference-')) &&
        !!v.referenceVersion?.trim()),
    '生成提示词保真审阅必须是vision任务，包含reference参考帧和明确参考版本',
  )
  .refine(
    (v) => !v.audioFidelityReview ||
      (v.purpose === 'audio' && !v.assetPromptReview && v.audios.length === 2 &&
        v.audios.every((clip) => clip.format === 'wav') &&
        v.audios.some((clip) => clip.id === 'actual-audio') &&
        v.audios.some((clip) => clip.id === 'reference-audio') &&
        !!v.sourceVersion && !!v.referenceVersion),
    '音频保真审阅须独立提交两段实际音轨及双方版本',
  )
  .refine(
    v => !v.videoMotionReview || (v.purpose === 'vision' && !v.assetPromptReview &&
      !v.audioFidelityReview && !v.frames.length && v.videos?.length === 2 &&
      v.videos.some(c => c.id === 'actual-video') && v.videos.some(c => c.id === 'reference-video') &&
      !!v.sourceVersion && !!v.referenceVersion),
    '动作审阅须独立提交双视频及双方版本',
  );
export type PerceptionInput = z.infer<typeof perceptionInput>;
export const visualCriteria = [
  { id: 'reference', label: '参考还原与题材', weight: 30 },
  { id: 'hierarchy', label: '构图、层级与可读性', weight: 25 },
  { id: 'feedback', label: '战斗与技能视觉反馈', weight: 25 },
  { id: 'coherence', label: '阶段一致性与完成度', weight: 20 },
] as const;
export const perceptionProtocolVersion = 'perception-v2-reason-first-bands';
export const visualRubricVersion = 'game-visual-v3';
// These are calibration ranges, not replacement scores. The model must supply
// its own evidence, band and integer; the host only rejects contradictions.
export const visualScoreBands = {
  absent: [0, 0],
  minimal: [1, 24],
  partial: [25, 49],
  recognizable: [50, 69],
  close: [70, 84],
  faithful: [85, 100],
} as const;
export type VisualScoreBand = keyof typeof visualScoreBands;
export const visualRubricGuidance = `四项分数各自独立，不把一张空白开场当作所有实际图像为空白。0仅用于该维度在全部实际画面中完全缺失、无法显示或完全相反；缺采样列unknowns，不能伪造看到了。
reference：0-24为仅抽象形状或几乎没有参考视觉特征；25-49为部分题材/配色/布局相似但人物与场景差距大；50-69为主要内容对应而风格/细节仍有明显差距；70-84为多数角色、场景和主要视觉匹配；85-100为高度还原且细节完整。
hierarchy：0-24为大部分内容不可见或不可读；25-49为能读但重点和布局混乱；50-69为主要HUD/卡牌/弹窗清晰但层级或主体弱；70-84为层次清晰、比例和对比合理；85-100为精细且一致的高质量呈现。
feedback：0-24为没有可见战斗或只有文字计数；25-49为已有简单弹道/命中/伤害表现；50-69为多种技能、敌人和Boss反馈可辨但密度/强度不足；70-84为接近参考的密集且清楚的技能反馈；85-100为高度还原的强视觉演出。
coherence：0-24为没有连贯可见场景；25-49为少量孤立界面；50-69为多个主要阶段一致但有空白或明显断层；70-84为所见主要阶段衔接完整且一致；85-100为细节和风格持续完整。只评价实际可见证据，功能、随机性和音频另列未知。
整数分数必须与对应理由和这些区间一致；不能默认填写0或把百分制误作0-1。`;
export const perceptionResult = z
  .object({
    summary: z.string().min(1).max(3000),
    observations: z
      .array(
        z
          .object({
            evidenceId: z.string().max(80),
            text: z.string().min(1).max(1400),
            confidence: z.number().min(0).max(1),
            startSeconds: z.number().min(0).optional(),
            endSeconds: z.number().min(0).optional(),
            // Video models explicitly choose a clip or original time basis.
            // The API normalizes a declared clip-relative time with its attested offset.
            timeBasis: z.enum(['clip-relative', 'source-absolute']).optional(),
            // Audio models may attach speech to its timed evidence observation.
            // The API additionally checks that this is an actual audio input.
            transcript: z.string().max(10000).optional(),
          })
          .strict(),
      )
      .max(32),
    unknowns: z.array(z.string().max(600)).max(16),
    transcript: z.string().max(10000).optional(),
    assetPromptReview: assetPromptReviewResultSchema.optional(),
    audioFidelityReview: audioFidelityReviewResultSchema.optional(),
    videoMotionReview: videoMotionReviewResultSchema.optional(),
    visualReview: visualVerdictSchema.optional(),
    scores: z
      .array(
        z
          .object({
            criterion: z.enum(['reference', 'hierarchy', 'feedback', 'coherence']),
            score: z.number().int().min(0).max(100),
            evidenceIds: z.array(z.string().max(80)).min(1).max(12),
            reason: z.string().min(1).max(1200),
            motionGap: z.boolean().optional(),
            band: z
              .enum(['absent', 'minimal', 'partial', 'recognizable', 'close', 'faithful'])
              .optional(),
            // Seed-Evolving sometimes states the existing 100-point denominator explicitly.
            // Accept that exact annotation; other scales and unknown fields still fail.
            score_denominator: z.literal(100).optional(),
          })
          .strict(),
      )
      .max(4)
      .optional(),
  })
  .strict();
export type PerceptionResult = z.infer<typeof perceptionResult>;
export interface VisualScoreDiagnostic {
  status: 'invalid_score';
  outputSha256: string;
  findings: Pick<
    NonNullable<PerceptionResult['scores']>[number],
    'criterion' | 'reason' | 'evidenceIds'
  >[];
  observations: Pick<PerceptionResult['observations'][number], 'evidenceId' | 'text'>[];
  unknowns: string[];
}
export interface PerceptionJob {
  id: string;
  projectId: string;
  sessionId?: string;
  runId?: string;
  requestId: string;
  purpose: 'vision' | 'audio' | 'score';
  model: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'unknown' | 'interrupted';
  createdAt: string;
  updatedAt: string;
  inputSha256: string;
  sourceVersion?: string;
  referenceVersion?: string;
  traceId?: string;
  spanId?: string;
  inputManifest: {
    id: string;
    kind: 'image' | 'audio' | 'video';
    sha256: string;
    bytes: number;
    seconds: number;
    durationSeconds?: number;
    video?: {
      codec: 'h264'; width: number; height: number; frameCount: number;
      modelSamplingFps: number; timelineSha256: string; audioCaptured: false;
    };
    clock?: AudioFrameOrderClock;
  }[];
  result?: PerceptionResult;
  visualScore?: number;
  /** Qualitative observations from a complete archived reply. Never a score or acceptance. */
  scoreDiagnostic?: VisualScoreDiagnostic;
  rubricVersion?: string;
  error?: string;
  usageId?: string;
  outputSha256?: string;
  normalizationNotes?: string[];
  /** Binding only; the original candidate prompt/Goal context remains private in perception-input. */
  assetPromptReview?: AssetPromptReviewBinding;
  /** Native audio comparison context binding; a bounded verdict never grants whole-game acceptance. */
  audioFidelityReview?: AudioFidelityReviewBinding;
  /** Independent bounded motion review; never whole-action or whole-game acceptance. */
  videoMotionReview?: VideoMotionReviewBinding;
  visualReview?: { version: 'visual-review-v1'; mode: 'single' | 'pair'; count: number; contextSha256: string };
}
export interface ReferenceMedia {
  durationEvidence?: {
    version: 'media-container-duration-v1'; sourceSha256: string; decoderSha256: string;
    clock: 'original-container-pts'; observation: 'decoded-to-eof';
    bound: 'maximum-observed-pts-or-known-exclusive-end'; durationSeconds: number;
    video?: { timeBase: '1/1000000'; frameCount: number; firstPts: number; endPts: number;
      unknownFrameDurations: number; framesSha256: string };
    audio?: { sampleRate: number; channels: number; frameCount: number; sampleCount: number;
      firstPts: number; endPts: number; framesSha256: string };
    containerDuration: 'unknown'; continuousCoverage: false; semanticSynchronization: 'unverified';
  };
  id: string;
  projectId: string;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
  createdAt: string;
  status: 'preparing' | 'ready' | 'failed' | 'interrupted';
  durationSeconds?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  hasVideo?: boolean;
  frames: { id: string; seconds: number; sha256: string; bytes: number; sampling?: 'score-tail-v1' }[];
  audios: {
    id: string;
    offsetSeconds: number;
    durationSeconds: number;
    sha256: string;
    bytes: number;
  }[];
  error?: string;
  analyses?: { purpose: 'vision' | 'audio'; jobId: string; status: string; summary?: string }[];
}
