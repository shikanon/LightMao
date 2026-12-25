import { taskDetails } from './tool-feedback.ts';
import { createHash } from 'node:crypto';
import { continuousVideoWindowSchema } from '../../packages/shared/video-evidence.ts';
import { playtestAudioWindowSchema } from '../../packages/shared/playtest-audio-window.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ReferenceMediaService } from './reference-media.ts';
import type { PlaytestService } from './playtests.ts';
import type { GenerationJob } from '../../packages/shared/types.ts';
import {
  actualCaptureSelectorPattern,
  gameVisualSelectionSchema,
  normalizeVisualAssessmentSelection,
  numericStageFields,
} from './assessment-sampling.ts';
import { playtestRenderingPage } from './playtest-rendering-context.ts';
import { comparePlaytestLayerPlacement } from './playtest-layer-placement.ts';
import { registerPerceptionPreparation } from './perception-effect-boundary.ts';
import { videoObservationWindowSchema } from './attachment-video.ts';
import {
  audioReferenceWindowSchema,
  playtestAudioReferenceSelectionSchema,
} from '../../packages/shared/reference-audio-selection.ts';
import type { ConversationAttachmentService } from './conversation-attachments.ts';
import type { listExportedReferenceFrames, listExportedReferenceFramePage, readNativeReferenceCrop } from './reference-frame-tools.ts';
import { directImageReadResult } from './direct-image-read.ts';
import { playtestCaptureKinds, playtestPixelReadDescription, referencePixelReadDescription } from './model-image-tools.ts';
import { referenceFramePixelSelector } from './reference-frame-pixels.ts';
import { referenceScopeError } from './reference-scope-recovery.ts';
import { nativeAudiovisualBlocks } from './godot-audiovisual-timeline.ts';
import { audiovisualEventOffset } from './audiovisual-event-offset.ts';
import { audioSignalSelectionSchema } from './audiovisual-audio-signal.ts';
import { referenceAudioSignalSelectionSchema } from './reference-original-audio.ts';
import { playtestFieldPattern } from './playtest-conditions.ts';
import { pairedEventSelectionSchema } from './paired-event-evidence.ts';
import { bindRequiredRuleToolResult } from './game-required-rule-read.ts';
import type { RequiredRuleImplementationAccess } from './game-required-rule-implementation-access.ts';
import { requiredRuleMappingInput } from './game-required-rule-mapping.ts';
import { requiredRuleReviewSelection } from './game-required-rule-review.ts';

export function createPerceptionTools(o: {
  references: ReferenceMediaService;
  playtests: PlaytestService;
  owner: string;
  project: string;
  referenceProject?: string;
  session: string;
  run: string;
  token: string;
  allowed: string[];
  runs: Set<string>;
  referenceIds?: Set<string>;
  canReadPixels?: () => boolean | Promise<boolean>;
  samplePixels?: (bytes: Buffer, signal?: AbortSignal) =>
    ReturnType<ConversationAttachmentService['samplePixels']>;
  exportedReferenceFrames?: (
    referenceId?: string,
    page?: { offset: number; limit: number; inventorySha256?: string },
  ) => ReturnType<typeof listExportedReferenceFrames> | ReturnType<typeof listExportedReferenceFramePage>;
  recentAttachmentReviews?: (
    signal?: AbortSignal,
  ) => ReturnType<ConversationAttachmentService['readRecentReviews']>;
  readReferenceLayerJob?: (
    id: string,
    signal?: AbortSignal,
  ) => Promise<{ job: GenerationJob; reference: ReturnType<typeof readNativeReferenceCrop> }>;
  audioFidelityCoverage?: (
    referenceId: string, offset: number | undefined, limit: number | undefined, signal?: AbortSignal,
  ) => Promise<unknown>;
  requiredRuleInventory?: {
    extract: (signal?: AbortSignal) => Promise<unknown>;
    page: (ref: string, offset: number, snapshot: string | undefined, signal?: AbortSignal) => Promise<unknown>;
    implementation?: RequiredRuleImplementationAccess;
  };
}): AgentTool[] {
  const referenceProject = o.referenceProject || o.project;
  const pixelCaptureSelectorPattern = `(?:^final$|${actualCaptureSelectorPattern})`;
  const videoWindowParameter = Type.Object({
    startSeconds: Type.Number({ minimum: 0, maximum: 1800, multipleOf: 0.001 }),
    durationSeconds: Type.Number({ minimum: 0.1, maximum: 12, multipleOf: 0.001 }),
    fps: Type.Optional(Type.Number({ minimum: 0.2, maximum: 5 })),
    focus: Type.Optional(Type.String({ minLength: 1, maxLength: 1200 })),
  }, { additionalProperties: false });
  const audioWindowParameter = (withFocus: boolean) => Type.Union([
    Type.Object({
      startSeconds: Type.Number({ minimum: 0, maximum: 1800, multipleOf: 0.001 }),
      durationSeconds: Type.Number({ minimum: 0.1, maximum: 12, multipleOf: 0.001 }),
      ...(withFocus ? { focus: Type.Optional(Type.String({ minLength: 1, maxLength: 1200 })) } : {}),
    }, { additionalProperties: false }),
    Type.Object({
      native: Type.Object({
        timelineReceiptId: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        timelineReceiptSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
        sampleRate: Type.Integer({ minimum: 8000, maximum: 384000 }),
        startPtsSample: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        endPtsSample: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        firstSample: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      }, { additionalProperties: false }),
      ...(withFocus ? { focus: Type.Optional(Type.String({ minLength: 1, maxLength: 1200 })) } : {}),
    }, { additionalProperties: false }),
  ]);
  const result = (value: unknown, details: Record<string, unknown> = {}) => {
    const output = {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: {...details,...taskDetails(value)},
    };
    bindRequiredRuleToolResult(value, output);
    return output;
  };
  const owned = (id: string) => {
    const job = o.playtests.get(o.owner, id);
    if (
      job.projectId !== o.project ||
      (job.sessionId !== o.session && (!job.runId || !o.runs.has(job.runId)))
    )
      throw Error('试玩不属于当前会话可追溯范围');
    return job;
  };
  const tools: AgentTool[] = [
    {
      name: 'list_references',
      label: '列出项目参考资料',
      description:
        (o.requiredRuleInventory?.implementation ? 'view:required_rule_mapping加mappingRef或view:required_rule_review加reviewRef回读完整冻结映射／逐规则审阅。只传对应view/ref/offset/snapshot；从0开始，续页复制snapshot及实际nextOffset。文字采用与清单相同的display-v2完整JSON表示，逐项还原全部原规则／未知／决定及原证据。结构映射和有界审阅均不批准规则穷尽、coreLoop或全游戏验收。\n' : '') +
        (o.requiredRuleInventory ? 'view:required_rules加requiredRuleRef回读独立必需规则清单原链；offset从0开始，续页复制snapshot和实际nextOffset。所有规则页文字拼接后为display-v2自含JSON：root是原值树，{"$lmRef":n}递归引用dictionary[n]，{"$lmLiteral":[[键,值],...]}保留原字面键，普通数组／对象／字符串原样保留。还原后核对originalJsonSha256/originalChars/originalUtf8Bytes；snapshot绑定具体展示字节，版本变化须从0重读。清单保留全部用户要求、选定原参考、来源缺口与未知；结构提取不授予完整规则、运行语义或验收。只传view/requiredRuleRef/offset/snapshot，不混传referenceId或其它窗口。\n' : '') +
        'view:av_event_coordinates加已选referenceId与videoObservation/audioObservation:{jobId,observationIndex}，只GET两个已保存原片任务各一次，核三封存及原容器PTS，返回视频帧→音频分支分页和坐标差外界。只传view/referenceId/两个观察/offset/limit/inventorySha256；续页带原inventory和实际nextOffset。不能把外界解释为同事件、起点、延迟或同步。音频行audioSignal可复制到audio_signal（摘要合并signalParent），显式补blockSamples/rmsThreshold。缺封存不解码/补提；长原观察/未知先读归档，游标不推进。' +
        'view:audio_observation_signal加已选referenceId、audioObservation:{jobId,observationIndex}只GET原观察，核已封存模型父与独立原音轨父的原片/解码器/格式/完整帧SHA，返回近似原帧序采样地址。只传view/referenceId/audioObservation/offset/limit。复制行audioSignal到view:audio_signal；摘要合并signalParent和行audioSignal，再显式补blockSamples/rmsThreshold。缺父不解码，旧/不同证据/无时间/模糊分支不给地址；点一采样、末端排他，间隙/重叠不合并。事件/精确起点/同步未知，不验收；超长完整观察见归档，沿实际nextOffset续读。' +
        'view:audio_signal_parent+已选referenceId首次本地封存完整原音轨PCM16/原PTS/原声道，不重采样或下混，8–48kHz/1–2声道；已有父只读，无需解码器。view:audio_signal+audioSignal:{parentReceiptId:parent.id,parentReceiptSha256:parent.manifestSha256,startSample,endSample,blockSamples,rmsThreshold}只读原能量；原采样率帧序窗口≤12秒，块≤48000，阈值(0,1]线性RMS，总≤3600行，每页≤16，沿展示nextOffset续读。仅view/referenceId/audioSignal/offset/limit，父视图不传audioSignal。核原片/父前后字节，不HTTP/感知/补录。rising仅连续块过阈；开窗已响/间隙/重叠不能定起点；事件/同步未知、不验收。' +
        'view:still_observations加已选referenceId与stillObservation:{jobId}，从still_frames.observationRead找原任务，分页读完完整观察、unknown与归一化。核对原片、后端身份及全部保存图片后只GET原任务；frame按原evidenceId给准确frameSelection及图片时间/SHA，不按模型时间猜帧。无需当前解码器，不重发。续页复制inventorySha256及实际nextOffset；超长行从原工具归档回读，游标不推进，不验收。' +
        'view:audio_windows加已选referenceId，跨会话只读发现已有音频窗口及原job地址，不HTTP/解码/提交。复制read到view:audio_observations，只传audioObservation:{jobId}，GET原任务分页读全原观测索引/时间及unknown/归一化。v1只核原片及保存清单，临时WAV已删，无原PTS映射；v2/v3核封存PCM，可用audio_timeline+audioObservation:{jobId,observationIndex}定位原PTS。两页最多16行，续页复用inventorySha256及实际nextOffset；变化从offset:0重读，不重新分析或验收。' +
        'view:video_windows加已选referenceId，跨会话只读发现已有连续原片窗口、原job地址、MP4/清单SHA和PTS范围，不HTTP/解码/提交。复制每行read到view:video_observations，GET原job分页读取全部观测索引/原时间及后续unknown/归一化行；不重发。videoObservation在该视图只传jobId。两种视图续页复用inventorySha256及实际nextOffset，变化从offset:0重读。' +
        '列出项目参考视频和音频。view:still_frames加已选referenceId，只读已有静帧窗口，跨会话找回完整frameSelection、窗口/原片/采样/图片SHA、裁剪和请求/解码时间。核对保存字节，不解码、不提交、不导出；不需要旧任务ID。每页offset/limit最多16行，续页复制inventorySha256及实际nextOffset；变化重读offset:0。observationRead只是原任务地址，不保证观察完成。view:video_observation加已选referenceId与videoObservation:{jobId,observationIndex}，只GET该原片已有连续视频job，沿封存MP4帧PTS定位回原片帧PTS；offset/limit分页至多16行。点不选最近帧、区间末端排他，模型精度及帧间动作未知，不解码新窗口或提交模型。view:audio_timeline加referenceId完整解码已选原片，封存原PTS、帧序PCM和源SHA，不调用模型；间隙/重叠不修正。默认timelineView:intervals返回真实覆盖区间和建议听觉窗口；timelineView:frames读取原采样率的逐帧PTS与帧序采样位置。timelineView:segments返回单个连续映射段的精确selections，可直接复制到analyze_reference.audioWindow' +
        (o.allowed.includes('inspect_playtest_capture') ? '或inspect_playtest_capture.referenceAudio.window' : '') +
        '；可以短于0.1秒，不扩张到其它段。offset/limit分页，最多16行；建议不是覆盖证明。audioObservation:{jobId,observationIndex}在同视图读取原参考音频窗口job，映射其模型WAV观测到分段原PTS；只GET且未知任务不补零/重发。不能与timelineView混用。view:audio_fidelity核验本会话当前源码的独立音轨审阅，返回missingIntervals、frameOrderCoverage和真实jobId；所有父PCM及原帧序样本也必须听取，重叠时间覆盖不能替代漏听帧。完整覆盖返回audioAssessmentRef，跨间隙的帧序结果不能批准原片时序。view:exported_frames分页读取已选原片的有效PNG，含assetId、源/输出/清单SHA、时间及裁剪；offset/limit至多16行。沿实际nextOffset续页并复用inventorySha256；索引变化重读offset:0，不重导出。省略行见归档，不授予写权限或验收。',
      parameters: Type.Object({
        view: Type.Optional(Type.Union([...(o.requiredRuleInventory ? [Type.Literal('required_rules')] : []),
          ...(o.requiredRuleInventory?.implementation ? [Type.Literal('required_rule_mapping'), Type.Literal('required_rule_review')] : []),
          Type.Literal('av_event_coordinates'), Type.Literal('audio_observation_signal'), Type.Literal('audio_signal_parent'), Type.Literal('audio_signal'), Type.Literal('exported_frames'), Type.Literal('still_frames'), Type.Literal('still_observations'), Type.Literal('video_windows'), Type.Literal('video_observations'), Type.Literal('audio_windows'), Type.Literal('audio_observations'), Type.Literal('audio_timeline'), Type.Literal('audio_fidelity'), Type.Literal('video_observation')])),
        ...(o.requiredRuleInventory?.implementation ? {
          mappingRef: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
          reviewRef: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        } : {}),
        ...(o.requiredRuleInventory ? {
          requiredRuleRef: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
          snapshot: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        } : {}),
        referenceId: Type.Optional(Type.String()),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 1_000_000 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 16 })),
        inventorySha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        audioSignal: Type.Optional(Type.Object({
          parentReceiptId: Type.String({ pattern: '^[a-f0-9]{64}$' }),
          parentReceiptSha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
          startSample: Type.Integer({ minimum: 0, maximum: 1801 * 48000 }),
          endSample: Type.Integer({ minimum: 1, maximum: 1801 * 48000 }),
          blockSamples: Type.Integer({ minimum: 1, maximum: 48000 }),
          rmsThreshold: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
        }, { additionalProperties: false })),
        stillObservation: Type.Optional(Type.Object({
          jobId: Type.String({ format: 'uuid' }),
        }, { additionalProperties: false })),
        timelineView: Type.Optional(Type.Union([Type.Literal('intervals'), Type.Literal('frames'), Type.Literal('segments')])),
        audioObservation: Type.Optional(Type.Object({
          jobId: Type.String({ format: 'uuid' }), observationIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 31 })),
        }, { additionalProperties: false })),
        videoObservation: Type.Optional(Type.Object({
          jobId: Type.String({ format: 'uuid' }), observationIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 31 })),
        }, { additionalProperties: false })),
      }),
      executionMode: 'parallel',
      execute: async (_, raw, signal) => {
        try {
          signal?.throwIfAborted();
          if (raw && typeof raw === 'object' && 'view' in raw &&
            (raw.view === 'required_rule_mapping' || raw.view === 'required_rule_review')) {
            const sha = z.string().regex(/^[a-f0-9]{64}$/u);
            const fields = { offset: z.number().int().min(0).max(1_000_000).default(0), snapshot: sha.optional() };
            const a = z.union([
              z.object({ ...fields, view: z.literal('required_rule_mapping'), mappingRef: sha }).strict(),
              z.object({ ...fields, view: z.literal('required_rule_review'), reviewRef: sha }).strict(),
            ]).parse(raw);
            const access = o.requiredRuleInventory?.implementation;
            if (!access) throw Error('当前宿主未授权逐规则映射和审阅回读');
            return result(a.view === 'required_rule_mapping'
              ? await access.mappingPage(a.mappingRef, a.offset, a.snapshot, signal)
              : await access.reviewPage(a.reviewRef, a.offset, a.snapshot, signal));
          }
          if (raw && typeof raw === 'object' && 'view' in raw && raw.view === 'required_rules') {
            const a = z.object({
              view: z.literal('required_rules'), requiredRuleRef: z.string().regex(/^[a-f0-9]{64}$/u),
              offset: z.number().int().min(0).max(1_000_000).default(0),
              snapshot: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
            }).strict().parse(raw);
            if (!o.requiredRuleInventory) throw Error('当前宿主未授权独立规则清单回读');
            return result(await o.requiredRuleInventory.page(a.requiredRuleRef, a.offset, a.snapshot, signal));
          }
          const args = z
            .object({
              view: z.enum(['av_event_coordinates', 'audio_observation_signal', 'audio_signal_parent', 'audio_signal', 'exported_frames', 'still_frames', 'still_observations', 'video_windows', 'video_observations', 'audio_windows', 'audio_observations', 'audio_timeline', 'audio_fidelity', 'video_observation']).optional(),
              referenceId: z.uuid().optional(),
              offset: z.number().int().min(0).max(1_000_000).optional(),
              limit: z.number().int().min(1).max(16).optional(),
              inventorySha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
              audioSignal: referenceAudioSignalSelectionSchema.optional(),
              stillObservation: z.object({ jobId: z.uuid() }).strict().optional(),
              timelineView: z.enum(['intervals', 'frames', 'segments']).optional(),
              audioObservation: z.object({ jobId: z.uuid(), observationIndex: z.number().int().min(0).max(31).optional() })
                .strict().optional(),
              videoObservation: z.object({ jobId: z.uuid(), observationIndex: z.number().int().min(0).max(31).optional() })
                .strict().optional(),
            })
            .strict()
            .parse(raw ?? {});
          if (args.view === 'av_event_coordinates') {
            if (args.audioSignal || args.timelineView || args.stillObservation ||
              args.videoObservation?.observationIndex === undefined || args.audioObservation?.observationIndex === undefined)
              throw Error('原音视频坐标仅传view/referenceId/两个原观察:{jobId,observationIndex}/offset/limit/inventorySha256');
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('原音视频坐标需要本会话明确选定的referenceId', o.referenceIds);
            return result(await o.references.referenceEventCoordinates(o.owner, referenceProject, args.referenceId,
              o.token, {
                videoObservation: { jobId: args.videoObservation.jobId, observationIndex: args.videoObservation.observationIndex },
                audioObservation: { jobId: args.audioObservation.jobId, observationIndex: args.audioObservation.observationIndex },
              }, { offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256 }, signal));
          }
          if (args.view === 'audio_observation_signal') {
            if (args.audioSignal || args.timelineView || args.inventorySha256 || args.stillObservation ||
              args.videoObservation || args.audioObservation?.observationIndex === undefined)
              throw Error('原观察信号地址仅传view/referenceId/audioObservation:{jobId,observationIndex}/offset/limit');
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('原观察信号地址需要本会话明确选定的referenceId', o.referenceIds);
            return result(await o.references.referenceAudioObservationSignal(o.owner, referenceProject, args.referenceId,
              o.token, { jobId: args.audioObservation.jobId, observationIndex: args.audioObservation.observationIndex },
              args.offset, args.limit, signal));
          }
          if (args.view === 'audio_signal_parent' || args.view === 'audio_signal') {
            if (args.inventorySha256 || args.timelineView || args.stillObservation || args.audioObservation || args.videoObservation ||
              (args.view === 'audio_signal_parent' ? args.audioSignal !== undefined : args.audioSignal === undefined))
              throw Error('原信号视图仅传view/referenceId/offset/limit；audio_signal另须audioSignal，不混传观察或索引');
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('原信号需要本会话明确选定的referenceId', o.referenceIds);
            return result(await o.references.originalAudioPage(o.owner, referenceProject, args.referenceId,
              args.audioSignal, args.offset, args.limit, signal));
          }
          if (args.audioSignal) throw Error('audioSignal仅用于view:audio_signal');
          if (args.inventorySha256 && !['exported_frames', 'still_frames', 'still_observations', 'video_windows', 'video_observations', 'audio_windows', 'audio_observations'].includes(args.view ?? ''))
            throw Error('inventorySha256仅用于原片分页索引视图');
          if (args.view === 'still_observations') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('原片静帧观测需要本会话明确选定的referenceId', o.referenceIds);
            if (!args.stillObservation || args.timelineView || args.audioObservation || args.videoObservation)
              throw Error('原片静帧观测仅传stillObservation:{jobId}，不混用音频或连续视频参数');
            return result(await o.references.stillObservationPage(o.owner, referenceProject, args.referenceId,
              args.stillObservation.jobId, o.token, {
                offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256,
              }, signal));
          }
          if (args.stillObservation) throw Error('stillObservation仅用于view:still_observations');
          if (args.view === 'audio_windows' || args.view === 'audio_observations') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('音频发现需要本会话明确选定的referenceId', o.referenceIds);
            if (args.timelineView || args.videoObservation ||
              (args.view === 'audio_windows' ? args.audioObservation !== undefined
                : !args.audioObservation || args.audioObservation.observationIndex !== undefined))
              throw Error('音频窗口发现不接受观测选择；观测分页只传jobId，不混用视频或音轨参数');
            const page = { offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256 };
            return result(args.view === 'audio_windows'
              ? await o.references.audioWindowPage(o.owner, referenceProject, args.referenceId, page, signal)
              : await o.references.audioObservationPage(o.owner, referenceProject, args.referenceId,
                args.audioObservation!.jobId, o.token, page, signal));
          }
          if (args.view === 'video_windows' || args.view === 'video_observations') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('视频发现需要本会话明确选定的referenceId', o.referenceIds);
            if (args.timelineView || args.audioObservation ||
              (args.view === 'video_windows' ? args.videoObservation !== undefined
                : !args.videoObservation || args.videoObservation.observationIndex !== undefined))
              throw Error('视频窗口发现不接受观测选择；观测分页只传jobId，不混用音轨参数');
            const page = { offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256 };
            return result(args.view === 'video_windows'
              ? await o.references.videoWindowPage(o.owner, referenceProject, args.referenceId, page, signal)
              : await o.references.videoObservationPage(o.owner, referenceProject, args.referenceId,
                args.videoObservation!.jobId, o.token, page, signal));
          }
          if (args.view === 'still_frames') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('原片静帧读取需要本会话明确选定的referenceId', o.referenceIds);
            if (args.timelineView || args.audioObservation || args.videoObservation)
              throw Error('原片静帧视图不混用音频或连续视频观测参数');
            return result(await o.references.stillFramePage(o.owner, referenceProject, args.referenceId, {
              offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256,
            }, signal));
          }
          if (args.view === 'video_observation') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('视频观测回读需要本会话明确选定的referenceId', o.referenceIds);
            if (args.videoObservation?.observationIndex === undefined || args.audioObservation || args.timelineView || (args.offset ?? 0) > 3600)
              throw Error('视频观测视图需要videoObservation且不混用音轨参数');
            return result(await o.references.referenceVideoObservationTimes(o.owner, referenceProject, args.referenceId,
              o.token, o.session, o.runs, { jobId: args.videoObservation.jobId, observationIndex: args.videoObservation.observationIndex },
              args.offset ?? 0, args.limit ?? 16, signal));
          }
          if (args.videoObservation) throw Error('videoObservation仅用于view:video_observation或video_observations');
          if (args.view === 'audio_timeline' || args.view === 'audio_fidelity') {
            if (!args.referenceId || !o.referenceIds?.has(args.referenceId))
              throw referenceScopeError('完整音轨需要在本会话明确选定的referenceId', o.referenceIds);
            if (args.view === 'audio_fidelity') {
              if (args.timelineView || args.audioObservation || (args.offset || 0) > 150)
                throw Error('音轨覆盖视图不接受逐帧或观测映射参数');
              if (referenceProject !== o.project)
                throw Error('完整音轨覆盖核验需要当前主项目');
              if (!o.audioFidelityCoverage) throw Error('当前任务没有主会话音轨覆盖核验权限');
              return result(await o.audioFidelityCoverage(args.referenceId, args.offset, args.limit, signal));
            }
            if (args.audioObservation) {
              if (args.timelineView || args.audioObservation.observationIndex === undefined)
                throw Error('原观测映射需要observationIndex，且不能与逐帧视图混用');
              return result(await o.references.referenceAudioObservationTimes(o.owner, referenceProject, args.referenceId,
                o.token, { jobId: args.audioObservation.jobId, observationIndex: args.audioObservation.observationIndex },
                args.offset, args.limit, signal));
            }
            return result(await o.references.audioTimelinePage(o.owner, referenceProject, args.referenceId,
              args.offset, args.limit, signal, args.timelineView));
          }
          if (args.timelineView || args.audioObservation) throw Error('音轨谱系参数仅用于audio_timeline视图');
          if (args.view === 'exported_frames') {
            if (!o.exportedReferenceFrames) throw Error('当前会话没有已授权的导出索引');
            return result(o.exportedReferenceFrames(args.referenceId, {
              offset: args.offset ?? 0, limit: args.limit ?? 16, inventorySha256: args.inventorySha256,
            }));
          }
          if (args.offset !== undefined || args.limit !== undefined)
            throw Error('offset/limit需要明确的分页view');
          if (args.referenceId !== undefined)
            throw referenceScopeError('referenceId 筛选需要 view:exported_frames', o.referenceIds);
          return result(
            o.references.list(o.owner, referenceProject).map((r) => ({
              ...(o.referenceIds?.has(r.id) ? { savedVideoWindows: {
                tool: 'list_references', parameters: { view: 'video_windows', referenceId: r.id },
              }, savedStillFrames: {
                tool: 'list_references', parameters: { view: 'still_frames', referenceId: r.id },
              }, savedAudioWindows: {
                tool: 'list_references', parameters: { view: 'audio_windows', referenceId: r.id },
              } } : {}),
              ...r,
              selectedForConversation: o.referenceIds ? o.referenceIds.has(r.id) : true,
              ...(o.referenceIds && !o.referenceIds.has(r.id)
                ? {
                    analyses: undefined,
                    note: '此资料未在当前会话引用；请用户明确选择后再用于本任务。',
                  }
                : {}),
            })),
          );
        } catch (error) {
          return result(
            { error: error instanceof Error ? error.message : '参考读取失败' },
            { failed: true },
          );
        }
      },
    },
    {
      name: 'inspect_reference_frame',
      label: '查看保存参考帧像素',
      description: referencePixelReadDescription +
        'Original dimensions, saved JPEG dimensions, crop, recorded/requested times and SHA remain separate. ' +
        'Use list_references view:still_frames or still_observations for saved window selectors. ' +
        'Text-only models use independent observations. A missing JPEG normalizer fails without export fallback.',
      parameters: Type.Object({
        referenceId: Type.String({ format: 'uuid' }),
        frameId: Type.String({ pattern: '^frame-(?:[0-9]|1[01])$' }),
        windowIntentId: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
      }, { additionalProperties: false }),
      executionMode: 'parallel',
      execute: async (_, raw, signal) => {
        try {
          signal?.throwIfAborted();
          const a = referenceFramePixelSelector.parse(raw);
          const selected = () => {
            if (!o.referenceIds?.has(a.referenceId))
              throw referenceScopeError('查看原片像素需要本会话明确选定的referenceId', o.referenceIds);
          };
          const capable = async () => {
            if (!o.samplePixels || !(await o.canReadPixels?.()))
              throw Error('当前Agent模型未声明图像输入；请读取原参考的独立观察。此次未交付图像或提交感知。');
          };
          selected(); await capable();
          const before = await o.references.framePixels(o.owner, referenceProject, a, signal);
          selected(); await capable();
          const sample = await o.samplePixels!(before.bytes, signal);
          signal?.throwIfAborted();
          selected(); await capable();
          const after = await o.references.framePixels(o.owner, referenceProject, a, signal);
          if (JSON.stringify(after.source) !== JSON.stringify(before.source) || !after.bytes.equals(before.bytes))
            throw Error('保存参考帧或来源在归一化期间变化；未交付图像');
          selected(); await capable(); signal?.throwIfAborted();
          return directImageReadResult(before.source, sample.sample, sample.bytes);
        } catch (error) {
          return result({ error: error instanceof Error ? error.message : '原片像素读取失败' }, { failed: true });
        }
      },
    },
    {
      name: 'analyze_reference',
      label: '理解实际录屏或声音',
      description:
        'Understand an explicitly selected original recording. videoWindow:{startSeconds,durationSeconds,fps?:0.2~5,focus?} with purpose:vision sends a continuous saved H264 video window, retaining every source decoded PTS and delivered frame. The model samples at most5fps; video has no sound and cannot certify every animation frame. Default vision is a sparse overview. For 2–12 still frames use window; sound uses audioWindow. Copy an exact audioWindow:{native:{timelineReceiptId,timelineReceiptSha256,sampleRate,startPtsSample,endPtsSample,firstSample},focus?} from list_references timelineView:segments to hear a short continuous branch without rounding to milliseconds or including overlapping frames. Legacy time windows remain available. These selections are mutually exclusive. Saved requests reuse their original durable job; poll get_perception_result.' +
        (o.requiredRuleInventory ? ' Use {purpose:"required-rules"} alone to independently extract required rules from the host canonical Goal and ALL selected original-reference observations. Do not provide referenceId, windows, implementation rules or a plan. This uses the existing authorized review model gateway, preserves original requests and unknown attempts, and returns the first inspection page. Continue with list_references view:required_rules using ref/snapshot/nextOffset. It does not certify rule completeness or semantic coverage.' : '') +
        (o.requiredRuleInventory?.implementation ? ' Use purpose:"required-rule-mapping" with requiredRuleRef, originalContract:{ref,sha256} from the authenticated original dispatch, and mappings:[{ruleId,reason,checks:[{sliceId,checkId}]}]. Every inventory rule stays present, including unmapped rows; this freezes structure only. Use purpose:"required-rule-review" with mappingRef and all selected original playtestIds to review whole authenticated source/input/state/images/audio with the same authorized gateway. Do not supply runtime packets, reference windows or evidence filters. Both actions return first pages; read all pages through list_references view:required_rule_mapping/mappingRef or required_rule_review/reviewRef. Unknown submissions are preserved without retry. Reviews do not certify completeness, coreLoop or acceptance.' : ''),
      parameters: Type.Object({
        referenceId: o.requiredRuleInventory ? Type.Optional(Type.String()) : Type.String(),
        purpose: Type.Union([Type.Literal('vision'), Type.Literal('audio'),
          ...(o.requiredRuleInventory ? [Type.Literal('required-rules')] : []),
          ...(o.requiredRuleInventory?.implementation
            ? [Type.Literal('required-rule-mapping'), Type.Literal('required-rule-review')] : [])]),
        ...(o.requiredRuleInventory?.implementation ? {
          requiredRuleRef: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
          originalContract: Type.Optional(Type.Object({
            ref: Type.String({ pattern: '^[a-f0-9]{64}$' }), sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
          }, { additionalProperties: false })),
          mappings: Type.Optional(Type.Array(Type.Object({
            ruleId: Type.String({ pattern: '^[a-f0-9]{64}$' }),
            reason: Type.String({ minLength: 1, maxLength: 1600 }),
            checks: Type.Array(Type.Object({
              sliceId: Type.String({ pattern: '^[A-Za-z][\\w:-]{0,119}$' }),
              checkId: Type.String({ pattern: '^[A-Za-z][\\w:-]{0,119}$' }),
            }, { additionalProperties: false }), { maxItems: 1152 }),
          }, { additionalProperties: false }), { maxItems: 128 })),
          mappingRef: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
          playtestIds: Type.Optional(Type.Array(Type.String({ format: 'uuid' }), { minItems: 1, maxItems: 128 })),
        } : {}),
        videoWindow: Type.Optional(videoWindowParameter),
        window: Type.Optional(
          Type.Object({
            startSeconds: Type.Number({ minimum: 0, maximum: 1800 }),
            durationSeconds: Type.Number({ minimum: 0.1, maximum: 12 }),
            frameCount: Type.Optional(Type.Integer({ minimum: 2, maximum: 12 })),
            crop: Type.Optional(
              Type.Object({
                x: Type.Integer({ minimum: 0 }),
                y: Type.Integer({ minimum: 0 }),
                width: Type.Integer({ minimum: 1 }),
                height: Type.Integer({ minimum: 1 }),
              }),
            ),
            focus: Type.Optional(Type.String({ maxLength: 1200 })),
          }),
        ),
        audioWindow: Type.Optional(audioWindowParameter(true)),
      }),
      executionMode: 'parallel',
      execute: async (_, raw, signal) => {
        if (raw && typeof raw === 'object' && 'purpose' in raw &&
          (raw.purpose === 'required-rule-mapping' || raw.purpose === 'required-rule-review')) {
          const access = o.requiredRuleInventory?.implementation;
          if (!access) throw Error('当前宿主未授权逐规则映射和审阅');
          if (raw.purpose === 'required-rule-mapping') {
            const sha = z.string().regex(/^[a-f0-9]{64}$/u);
            const a = z.object({ purpose: z.literal('required-rule-mapping'), requiredRuleRef: sha,
              originalContract: z.object({ ref: sha, sha256: sha }).strict(),
              mappings: requiredRuleMappingInput }).strict().parse(raw);
            return result(await access.map(a.requiredRuleRef, a.originalContract, a.mappings, signal));
          }
          const a = requiredRuleReviewSelection.extend({ purpose: z.literal('required-rule-review') }).strict().parse(raw);
          return result(await access.review({ mappingRef: a.mappingRef, playtestIds: a.playtestIds }, signal));
        }
        if (raw && typeof raw === 'object' && 'purpose' in raw && raw.purpose === 'required-rules') {
          z.object({ purpose: z.literal('required-rules') }).strict().parse(raw);
          if (!o.requiredRuleInventory) throw Error('当前宿主未授权独立规则提取');
          return result(await o.requiredRuleInventory.extract(signal));
        }
        const a = z
          .object({
            referenceId: z.uuid(),
            purpose: z.enum(['vision', 'audio']),
            window: videoObservationWindowSchema.optional(),
            audioWindow: audioReferenceWindowSchema.optional(),
            videoWindow: continuousVideoWindowSchema.optional(),
          })
          .strict()
          .parse(raw);
        if (o.referenceIds && !o.referenceIds.has(a.referenceId))
          throw referenceScopeError('请先在消息中引用本参考资料，避免混入同项目旧录屏。', o.referenceIds);
        if (a.videoWindow) {
          if (a.purpose !== 'vision' || a.window || a.audioWindow)
            throw Error('连续视频窗口必须是独立vision请求，不能混用图像或音频窗口');
          return result(await o.references.observeVideo(o.owner, referenceProject, o.token, o.session, o.run,
            { referenceId: a.referenceId, window: a.videoWindow }, signal));
        }
        return result(
          await o.references.analyze(
            o.owner,
            referenceProject,
            a.referenceId,
            a.purpose,
            o.token,
            o.session,
            o.run,
            signal,
            a.window,
            a.audioWindow,
          ),
        );
      },
    },
    {
      name: 'get_perception_result',
      label: '读取感知与评分结果',
      description:
        'Read existing vision, audio or visual-score job; wait at most 25 seconds. Original motion jobs expose motionPlanAddress with action/target/expectedEvidence and exact context/source/reference pins. Copy those fields to the phase plan; this is a diagnostic address, not acceptance. A failed score may include scoreDiagnostic with model observations tied to the archived screenshots. Use those observations to locate visual differences; they do not establish a score or acceptance. For a failed output validation, revalidate:true checks the already received original response locally against the current validator; it never submits a model request or changes scores. Unknown or unfinished requests cannot be revalidated. Returns evidence, actual model and source versions; completion is not user acceptance.' +
        (o.recentAttachmentReviews
          ? ' After analyze_attachment, use {recentAttachmentReviews:true} by itself to check this child task’s four most recent original receipts. It takes no job ID and never submits work. Use jobId for a specific result or full details.'
          : ''),
      parameters: Type.Object(
        {
          ...(o.recentAttachmentReviews
            ? {
                jobId: Type.Optional(Type.String()),
                recentAttachmentReviews: Type.Optional(Type.Literal(true)),
              }
            : { jobId: Type.String() }),
          waitSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 25 })),
          revalidate: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      executionMode: 'parallel',
      execute: async (_, raw, signal) => {
        if (
          o.recentAttachmentReviews &&
          raw &&
          typeof raw === 'object' &&
          'recentAttachmentReviews' in raw
        ) {
          z.object({ recentAttachmentReviews: z.literal(true) })
            .strict()
            .parse(raw);
          return result(await o.recentAttachmentReviews(signal));
        }
        const a = z
          .object({
            jobId: z.uuid(),
            waitSeconds: z.number().int().min(0).max(25).default(0),
            revalidate: z.boolean().default(false),
          })
          .strict()
          .parse(raw);
        const job = a.revalidate
          ? await o.references.revalidate(o.owner, referenceProject, a.jobId, o.token, signal)
          : await o.references.perception(
              o.owner,
              referenceProject,
              a.jobId,
              o.token,
              a.waitSeconds,
              signal,
            );
        return result({
          ...job,
          ...(job.videoMotionReview ? o.references.motionPlanReadMetadata(
            o.owner, referenceProject, o.session, o.runs, o.referenceIds || new Set(), job,
          ) : {}),
          ...(job.status === 'failed' && job.usageId && !job.scoreDiagnostic
            ? {
                originalResponseValidation: {
                  tool: 'get_perception_result',
                  parameters: { jobId: job.id, revalidate: true },
                  note: '仅复核原始响应；后端须确认原请求已完成。不重发模型、不补造分数或引用；原始失败与用量保留。',
                },
              }
            : {}),
        });
      },
    },
    {
      name: 'evaluate_game_visuals',
      label: '对比实际作品与参考评分',
      description:
        'Compare genuine saved playtest frames with genuine reference frames using the vision model. Default samples the full saved run for a weighted visual score. For short-event still frames, pass windowIntentId from analyze_reference window frameSelection together with explicit referenceFrameIds, pairs or stagePairs. The window ID scopes frame-N; omitted means overview. Continuous videoWindow IDs and reference-video cannot select still frames; never guess a frame from a time. Each call uses one saved window and at most5 selected reference frames. Keeps original/sample SHA, crop and requested/decoded times; independent reference/playtest clocks do not prove synchronization. Fixed markers: stagePairs:[{referenceFrameId:"frame-9",actualStage:{phase:"battle",wave:5}}]. Other observed events: stagePairs:[{referenceFrameId:"frame-4",actualWhen:{all:[{field:"phase",op:"eq",value:"battle"},{field:"cardOpen",op:"eq",value:1}]}}]. Use either actualStage or actualWhen per pair. Read saved actions first to discover actual scalar fields; dotted own-property paths include units.0.animation. actualWhen binds the same source, observation and saved capture; missing or conflicting records fail before model submission. Conditions only locate pictures, never prove their visual stage. Inspect pixels; screenshots are collected after observations. For a known frame use pairs with capture-N, target:<id>, or stop. Selected frames are vision diagnosis only. Default score and selected diagnosis have bounded coverage. Rejects stale sources and tampered bytes. Reuses the exact resolved capture pairs, including an uncertain original request; no fallback to other pictures.',
      parameters: Type.Object({
        referenceId: Type.String(),
        playtestId: Type.String(),
        windowIntentId: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        referenceFrameIds: Type.Optional(
          Type.Array(Type.String({ pattern: '^frame-\\d+$' }), {
            minItems: 1,
            maxItems: 5,
            uniqueItems: true,
          }),
        ),
        actualCaptureIds: Type.Optional(
          Type.Array(Type.String({ pattern: actualCaptureSelectorPattern }), {
            minItems: 1,
            maxItems: 6,
            uniqueItems: true,
          }),
        ),
        pairs: Type.Optional(
          Type.Array(
            Type.Object({
              referenceFrameId: Type.String({ pattern: '^frame-\\d+$' }),
              actualCaptureId: Type.String({ pattern: actualCaptureSelectorPattern }),
            }),
            { minItems: 1, maxItems: 5 },
          ),
        ),
        stagePairs: Type.Optional(
          Type.Array(
            Type.Union([Type.Object(
              {
                referenceFrameId: Type.String({ pattern: '^frame-\\d+$' }),
                actualStage: Type.Object(
                  {
                    phase: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
                    ...Object.fromEntries(
                      numericStageFields.map((field) => [
                        field,
                        Type.Optional(Type.Integer({ minimum: 0, maximum: 1024 })),
                      ]),
                    ),
                    battlePending: Type.Optional(
                      Type.Union([Type.Boolean(), Type.Literal(0), Type.Literal(1)]),
                    ),
                  },
                  { minProperties: 1, additionalProperties: false },
                ),
              },
              { additionalProperties: false },
            ), Type.Object({
              referenceFrameId: Type.String({ pattern: '^frame-\\d+$' }),
              actualWhen: Type.Object({
                all: Type.Array(Type.Union([
                  Type.Object({
                    field: Type.String({ pattern: playtestFieldPattern, maxLength: 160 }),
                    op: Type.Union([Type.Literal('eq'), Type.Literal('ne')]),
                    value: Type.Union([Type.String({ maxLength: 300 }), Type.Number(), Type.Boolean(), Type.Null()]),
                  }, { additionalProperties: false }),
                  Type.Object({
                    field: Type.String({ pattern: playtestFieldPattern, maxLength: 160 }),
                    op: Type.Union([Type.Literal('gte'), Type.Literal('lte')]),
                    value: Type.Number(),
                  }, { additionalProperties: false }),
                  Type.Object({
                    field: Type.String({ pattern: playtestFieldPattern, maxLength: 160 }),
                    op: Type.Literal('truthy'),
                    value: Type.Optional(Type.Union([
                      Type.String({ maxLength: 300 }), Type.Number(), Type.Boolean(), Type.Null(),
                    ])),
                  }, { additionalProperties: false }),
                ]), { minItems: 1, maxItems: 12 }),
              }, { additionalProperties: false }),
            }, { additionalProperties: false })]),
            { minItems: 1, maxItems: 5 },
          ),
        ),
        includeFinal: Type.Optional(Type.Boolean()),
      }),
      executionMode: 'sequential',
      execute: async (_, raw, signal) => {
        const { referenceId, playtestId, ...rest } = z
          .object({ referenceId: z.uuid(), playtestId: z.uuid() })
          .passthrough()
          .parse(raw);
        const selection = gameVisualSelectionSchema.parse(rest);
        const a = { referenceId, playtestId };
        if (o.referenceIds && !o.referenceIds.has(a.referenceId))
          throw referenceScopeError('评分参考未在当前会话明确引用。', o.referenceIds);
        owned(a.playtestId);
        const assessment = await o.references.evaluate(
          o.owner,
          o.project,
          a.referenceId,
          a.playtestId,
          o.token,
          o.session,
          o.run,
          o.playtests,
          signal,
          selection,
        );
        return result({
          ...assessment,
          ...('stagePairs' in selection || normalizeVisualAssessmentSelection(selection).explicit
            ? {
                assessmentScope: 'selected-frames-diagnostic-only',
                wholeGameAcceptance: false,
              }
            : {}),
        });
      },
    },
    {
      name: 'inspect_playtest_capture',
      label: '核对真实试玩视听',
      description:
        playtestPixelReadDescription +
        'Browser videoSample.includeAudio:true records owned game pixels and audio in one original WebM. captureKind:audiovisual is a local read of that sealed parent (videoClipId optional/latest, timelineView:video or audio, offset/limit up to32 rows). It returns original video PTS, original audio-frame PTS/sample counts and their quantized 24kHz model sample ranges. It verifies parent container/PCM/manifest and makes no perception request; gaps/overlaps remain explicit, semantic synchronization is unverified. Then use the returned videoClipId/audioClipId with the existing separate video/audio observations. ' +
        'To map an existing audio observation to original container PTS, add audioObservation:{jobId,observationIndex} with timelineView:audio. actual-audio maps to the original playtest; reference-audio in a paired job maps to its still-selected original reference, preserving both source identities and independent clocks. This only GETs the original durable job and rechecks its sealed parent/window. Intervals are half-open; single/equal actual timestamps are points, and exclusive ends have no sample. Missing times, other evidence and unknown jobs remain unmapped without historical facts. Frame gaps/overlaps remain; event identity, model timing precision and synchronization are unknown. Follow displayed nextOffset. ' +
        'Godot visible playtests expose nativeMedia: videoClipId:"native-video" selects the original MovieWriter AVI with all decoded fixed-engine PTS. captureKind:audiovisual rechecks the original indexed JPEG/PCM blocks, unresampled stereo mix and completed native input/draw observations; video/audio pages cover the full original, offset up to3600, limit up to32. audioClips lists the two possible30s model parents; audio rows give global model sample ranges and clip-relative modelRanges. With audioObservation and timelineView:audio, select audioClipId from that list (default latest) to GET an existing current-session job and map its verified WAV window to original block byte offsets and raw samples. No recapture or new perception. Native movie/container/exact-PCM lineage is retained without browser identifiers; old drivers without renderedFrame cannot establish stage pixels. The original contains both modalities; submitted vision MP4 has no audio, audio derivative is separate, fixed-engine time is not wall-clock capture, and semantic synchronization remains unverified. ' +
        'With captureKind:audiovisual, timelineView:video and videoObservation:{jobId,observationIndex}, read an existing current-session video job and map its transmitted MP4 frame PTS to original parent PTS. Godot rows also retain original AVI JPEG block offsets/SHA. Paired reference-video observations use the still-selected original and its independent clock. Point timestamps require a real transmitted PTS, never a nearest frame; interval ends are exclusive. Follow displayed nextOffset. No new decoding/submission, motion verdict or synchronization claim; model timing accuracy and unsampled frames remain unknown. Do not mix audioObservation/audioClipId. ' +
        'For two actual observations in the same original recording, eventPair:{video:{jobId,observationIndex},audio:{jobId,observationIndex},audioClipId} reads all saved mappings and returns mappedDeltaRangeSeconds (audio PTS minus delivered video PTS). Choose indices from the original jobs. Keep original descriptions, gaps/overlaps and uncertainty; bounds are not measured latency or proof of event identity/onset/synchronization. Positive means selected audio coordinates occur later. It only GETs existing jobs, checks current source and parent before/after, never recaptures/submits. Reference observations cannot be paired here. Do not mix eventPair with timelineView, audioObservation, videoObservation, audioClipId, offset or limit. Read full mappingPages from the result archive before repairing the responsible event schedule, then replay original inputs and reobserve the current source. ' +
        'eventEvidence:{referenceId,video:{jobId,actualObservationIndex,referenceObservationIndex},audio:{jobId,actualObservationIndex,referenceObservationIndex},audioClipId?} creates a read-only four-side evidence snapshot from two already saved paired video/audio jobs. Select all indices from original descriptions/evidenceId, not their array order. Only playtestId,captureKind:audiovisual,videoClipId?,eventEvidence are allowed. It GETs each original job once, verifies the same current-source recording and still-selected original reference before/after, and archives every original observation, unknown, normalization and mapping page. mapped means all four selected coordinates are available; it proves no event correspondence, onset, clock alignment or synchronization and grants no acceptance. Read the entire archive before deciding correspondence and calibrating an event schedule; keep discrete frames and original audio PTS gaps/overlaps. Never directly subtract independent reference/actual clocks. Missing seals/times/unknown jobs never recapture, decode, resubmit or fill missing evidence. ' +
        'captureKind:audiovisual with audioSignal:{startSample,endSample,blockSamples,rmsThreshold} reads original PCM block RMS/peak for each channel and all channels, preserving frame boundaries and original integer PTS. Samples use the raw parent rate from timelineView:audio (not model24kHz), end exclusive, window<=12s, block<=48000 samples; rmsThreshold is explicit linear full-scale RMS (0,1]. Only playtestId,videoClipId,audioSignal,offset,limit are allowed. Follow nextOffset, limit<=32, total<=3600; pageIdentitySha256 binds parent/selection/all rows. Read all archived rows and their original event source before repair/replay. rising means threshold crossing between contiguous blocks; already-above, gaps/overlaps cannot establish onset. Music/noise may cross too. No decoding/network/model/input, measured latency, event identity, semantic sync or acceptance. Current source and sealed parent are checked before/after. ' +
        'captureKind:video requires videoWindow and optionally videoClipId from videoCapture.samples (latest by default). It reads the saved native video, preserving parent WebM/source/manifest and each source-to-MP4 frame time. Optional referenceVideo:{referenceId,window} compares the selected original in the same durable vision job. Add videoReview:"motion" with referenceVideo for an independent same-session current-source review of identity/body/weapon/vfx/root-motion/timing. It returns separate visible phases, corrections and uncertainty, preserving both independent clocks and its own durable context identity. Read the original job with get_perception_result; ordinary observations are never promoted. Its scope is sampled-visible-phases-only, not complete motion or synchronization. No recapture, sound inference or whole-game acceptance; model observes at most5fps. ' +
        'Inspect attested saved game output. Default captureKind:image uses a screenshot and the vision model (captureId omitted means final). captureId:"stop" resolves the saved stopWhen match frame; target:<id> selects a named capture. Missing stage evidence never falls back to final. captureKind:rendering is a local read with renderingView:summary (default), assets, draws or canvases; pages preserve recorded source SHA/count/geometry, optionally filter assets/draws by exact assetPath. Optional script in draws / asset representative gives a sampled sanitized stack position matched to frozen script bytes: read that path/SHA/line to inspect the consumer. At most16 positions are retained, with stack work limited to16 calls per100ms; absence is unknown. Stack text is game-influenceable; positions do not prove semantic roles or trusted execution provenance. Assets and draws can report nonUniformScale for a sampled image draw whose axes scale differently; check its sequence, phase, and intended crop before fixing. Continue with nextCursor offset/renderingSnapshot. Only the last128 successful drawImage calls are recorded: unobserved does not mean unused, calls/rectangles do not prove final pixels or acceptance. Old unrecorded captures return unavailable; no new playtest or model call. Stage labels/state are game-declared. captureKind:audio reads audioClipId from audioCapture.samples (omitted means latest) and submits actual WAV; muted speakers/counters are not audio evidence. Supply referenceAudio with the selected original and its corresponding stage window to compare both clips in one audio job. Add audioReview:"fidelity" for a separate independent verdict comparing music, effects, speech, mix and timing across both complete clips. It preserves mismatches/uncertainty and its own durable identity; ordinary observations are not promoted. Poll durable jobs with get_perception_result. Bounded samples are not whole-game acceptance.' +
        ' For a continuous saved audio capture, audioWindow:{startSample,endSample} selects exact PCM samples relative to its parent (24kHz, end exclusive, at most288000 samples/12 seconds). Adjacent windows share the same parent recording, retain its WAV/WebM/manifest lineage and reuse known jobs. The returned audio is the unchanged parent; audioWindow.actual and audioBytes describe the submitted selection. No recapture or mixing. For cross-phase recording, run_browser_playtest may use audioSampleWhen:[{field:"phase",op:"truthy"}] to keep one window active while that condition remains true; each capture is still bounded to30 seconds.' +
        ' largeFillRegions adds sampled Canvas fillRect bounds and possible source locations for that exact screenshot. Use read_file around a reported path/line, then compare actual pixels on a new same-stage playtest. Bounds alone cannot prove the region was visible.' +
        ' PNG blob image draws may retain blobBytes observed from the native immutable Blob. The host binds only a unique snapshot PNG with matching SHA/size and decoded dimensions; unavailable or ambiguous identity stays unknown. This proves byte identity of the sampled source, not final visibility or role semantics.' +
        (o.readReferenceLayerJob
          ? ' For same-stage layer assembly, set captureKind:rendering and referenceLayerJobId to the actual decomposition job. Compare expected/actual rectangles for the same asset SHA; offset and sizeRatio diagnose placement before you regenerate. Use layerZIndex for an omitted layer. This read cannot prove art quality, timing or final visibility.'
          : ''),
      parameters: Type.Object({
        playtestId: Type.String(),
        captureId: Type.Optional(Type.String({ pattern: pixelCaptureSelectorPattern })),
        captureKind: Type.Optional(
          Type.Union(playtestCaptureKinds.map(kind => Type.Literal(kind))),
        ),
        timelineView: Type.Optional(Type.Union([Type.Literal('video'), Type.Literal('audio')])),
        audioSignal: Type.Optional(Type.Object({
          startSample: Type.Integer({ minimum: 0, maximum: 60 * 48000 }),
          endSample: Type.Integer({ minimum: 1, maximum: 60 * 48000 }),
          blockSamples: Type.Integer({ minimum: 1, maximum: 48000 }),
          rmsThreshold: Type.Number({ exclusiveMinimum: 0, maximum: 1 }),
        }, { additionalProperties: false })),
        audioObservation: Type.Optional(Type.Object({
          jobId: Type.String({ format: 'uuid' }),
          observationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
        }, { additionalProperties: false })),
        videoObservation: Type.Optional(Type.Object({
          jobId: Type.String({ format: 'uuid' }), observationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
        }, { additionalProperties: false })),
        eventPair: Type.Optional(Type.Object({
          video: Type.Object({ jobId: Type.String({ format: 'uuid' }), observationIndex: Type.Integer({ minimum: 0, maximum: 31 }) }, { additionalProperties: false }),
          audio: Type.Object({ jobId: Type.String({ format: 'uuid' }), observationIndex: Type.Integer({ minimum: 0, maximum: 31 }) }, { additionalProperties: false }),
          audioClipId: Type.Optional(Type.String({ pattern: '^audio-[0-2]$' })),
        }, { additionalProperties: false })),
        eventEvidence: Type.Optional(Type.Object({
          referenceId: Type.String({ format: 'uuid' }),
          video: Type.Object({
            jobId: Type.String({ format: 'uuid' }), actualObservationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
            referenceObservationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
          }, { additionalProperties: false }),
          audio: Type.Object({
            jobId: Type.String({ format: 'uuid' }), actualObservationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
            referenceObservationIndex: Type.Integer({ minimum: 0, maximum: 31 }),
          }, { additionalProperties: false }),
          audioClipId: Type.Optional(Type.String({ pattern: '^audio-[0-2]$' })),
        }, { additionalProperties: false })),
        videoClipId: Type.Optional(Type.String({ pattern: '^(?:video-[0-2]|native-video)$' })),
        videoWindow: Type.Optional(videoWindowParameter),
        videoReview: Type.Optional(Type.Literal('motion')),
        referenceVideo: Type.Optional(Type.Object({
          referenceId: Type.String({ format: 'uuid' }), window: videoWindowParameter,
        }, { additionalProperties: false })),
        audioClipId: Type.Optional(Type.String({ pattern: '^audio-[0-2]$' })),
        audioReview: Type.Optional(Type.Literal('fidelity')),
        audioWindow: Type.Optional(Type.Object({
          startSample: Type.Integer({ minimum: 0, maximum: 31 * 24000 }),
          endSample: Type.Integer({ minimum: 1, maximum: 31 * 24000 }),
        }, { additionalProperties: false })),
        referenceAudio: Type.Optional(
          Type.Object(
            {
              referenceId: Type.String({ format: 'uuid' }),
              window: audioWindowParameter(false),
            },
            { additionalProperties: false },
          ),
        ),
        renderingView: Type.Optional(
          Type.Union([
            Type.Literal('summary'),
            Type.Literal('assets'),
            Type.Literal('draws'),
            Type.Literal('canvases'),
          ]),
        ),
        assetPath: Type.Optional(Type.String({ minLength: 1, maxLength: 400 })),
        offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32 })),
        renderingSnapshot: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        ...(o.readReferenceLayerJob
          ? {
              referenceLayerJobId: Type.Optional(Type.String({ format: 'uuid' })),
              layerZIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
            }
          : {}),
      }),
      executionMode: 'parallel',
      execute: async (_, raw, signal) => {
        if (raw && typeof raw === 'object' && 'captureKind' in raw && raw.captureKind === 'audiovisual') {
          if ('eventEvidence' in raw) {
            const a = z.object({
              playtestId: z.uuid(), captureKind: z.literal('audiovisual'),
              videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/u).optional(),
              eventEvidence: pairedEventSelectionSchema,
            }).strict().parse(raw);
            const before = owned(a.playtestId); signal?.throwIfAborted();
            const check = { requireCurrentSource: true, signal };
            const native = before.engineJobId
              ? await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, a.videoClipId, signal) : undefined;
            const actual = native?.video ??
              await o.playtests.capturedVideoSample(o.owner, a.playtestId, a.videoClipId, check);
            const audioClipId = a.eventEvidence.audioClipId ??
              (native ? native.audio.at(-1)?.metadata.id
                : actual.metadata.provenance === 'host-webcontents-video-capture' ? actual.metadata.audio?.clipId : undefined);
            if (!audioClipId) throw Error('四侧证据缺少所选原父音轨，未补录');
            const audio = native ? native.audio.find(s => s.metadata.id === audioClipId) :
              await o.playtests.audioSample(o.owner, a.playtestId, audioClipId);
            if (!audio) throw Error('四侧证据的原音轨不属于所选父录制');
            const report = await o.references.playtestEventEvidence(o.owner, o.project,
              { actual, audio, native }, o.token, o.session, o.runs, o.referenceIds ?? new Set(), a.eventEvidence, signal);
            if (JSON.stringify(owned(a.playtestId)) !== JSON.stringify(before))
              throw Error('四侧证据GET期间原试玩记录变化');
            const verified = native
              ? await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, actual.metadata.id, signal) : undefined;
            const after = verified?.video ??
              await o.playtests.capturedVideoSample(o.owner, a.playtestId, actual.metadata.id, check);
            const audioAfter = verified ? verified.audio.find(s => s.metadata.id === audioClipId) :
              await o.playtests.audioSample(o.owner, a.playtestId, audioClipId);
            if (!after.bytes.equals(actual.bytes) || JSON.stringify(after.metadata) !== JSON.stringify(actual.metadata) ||
              !audioAfter?.bytes.equals(audio.bytes) || JSON.stringify(audioAfter.metadata) !== JSON.stringify(audio.metadata) ||
              (native && verified && (JSON.stringify(native.movie.metadata) !== JSON.stringify(verified.movie.metadata) ||
                JSON.stringify(native.inputs) !== JSON.stringify(verified.inputs))))
              throw Error('四侧证据GET期间当前源码、原父音画或原生输入变化');
            signal?.throwIfAborted(); return result(report);
          }
          if ('audioSignal' in raw) {
            const a = z.object({
              playtestId: z.uuid(), captureKind: z.literal('audiovisual'),
              videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/u).optional(),
              audioSignal: audioSignalSelectionSchema,
              offset: z.number().int().min(0).max(3600).default(0),
              limit: z.number().int().min(1).max(32).default(32),
            }).strict().parse(raw);
            owned(a.playtestId);
            return result(await o.playtests.audioSignal(o.owner, a.playtestId, a.videoClipId,
              a.audioSignal, a.offset, a.limit, signal));
          }
          if ('eventPair' in raw) {
            const selection = z.object({ jobId: z.uuid(), observationIndex: z.number().int().min(0).max(31) }).strict();
            const pair = z.object({
              playtestId: z.uuid(), captureKind: z.literal('audiovisual'),
              videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/).optional(),
              eventPair: z.object({ video: selection, audio: selection,
                audioClipId: z.string().regex(/^audio-[0-2]$/).optional() }).strict(),
            }).strict().parse(raw);
            const playtestBefore = owned(pair.playtestId); signal?.throwIfAborted();
            const sourceCheck = { requireCurrentSource: true, signal };
            const parent = await o.playtests.capturedVideoSample(o.owner, pair.playtestId, pair.videoClipId, sourceCheck);
            const native = parent.metadata.provenance === 'godot-movie-writer';
            const containerSha256 = parent.metadata.provenance === 'godot-movie-writer'
              ? parent.metadata.container.sha256 : parent.metadata.webm.sha256;
            const nativeBefore = native
              ? await o.playtests.nativeAudiovisualEvidence(o.owner, pair.playtestId, parent.metadata.id, signal) : undefined;
            const reader = tools.find(t => t.name === 'inspect_playtest_capture')!;
            const report = await audiovisualEventOffset({
              parent: { playtestId: pair.playtestId, videoClipId: parent.metadata.id,
                sourceSha256: parent.metadata.sourceSha256, containerSha256,
                parentManifestSha256: nativeBefore?.movie.metadata.manifestSha256 ?? parent.metadata.manifestSha256,
                clock: native ? 'fixed-engine-time' : 'source-pts' },
              read: async (kind, offset) => {
                signal?.throwIfAborted();
                const output = await reader.execute(_, {
                  playtestId: pair.playtestId, captureKind: 'audiovisual', videoClipId: parent.metadata.id,
                  timelineView: kind, offset, limit: 32,
                  ...(kind === 'video' ? { videoObservation: pair.eventPair.video }
                    : { audioObservation: pair.eventPair.audio, audioClipId: pair.eventPair.audioClipId }),
                }, signal);
                const text = output.content.filter(p => p.type === 'text').map(p => p.text).join('\n');
                if (output.isError) throw Error(text);
                return JSON.parse(text);
              },
            });
            if (JSON.stringify(owned(pair.playtestId)) !== JSON.stringify(playtestBefore))
              throw Error('事件关联GET期间原试玩记录变化');
            const after = await o.playtests.capturedVideoSample(o.owner, pair.playtestId, parent.metadata.id, sourceCheck);
            if (!after.bytes.equals(parent.bytes) || JSON.stringify(after.metadata) !== JSON.stringify(parent.metadata))
              throw Error('事件关联GET期间当前源码或原父影片变化');
            if (nativeBefore) {
              const nativeAfter = await o.playtests.nativeAudiovisualEvidence(o.owner, pair.playtestId, parent.metadata.id, signal);
              if (JSON.stringify(nativeBefore.movie.metadata) !== JSON.stringify(nativeAfter.movie.metadata) ||
                JSON.stringify(nativeBefore.inputs) !== JSON.stringify(nativeAfter.inputs))
                throw Error('事件关联GET期间原生输入或音画谱系变化');
            }
            signal?.throwIfAborted(); return result(report);
          }
          const a = z.object({
            playtestId: z.uuid(), captureKind: z.literal('audiovisual'),
            videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/).optional(),
            audioClipId: z.string().regex(/^audio-[0-2]$/).optional(),
            timelineView: z.enum(['video', 'audio']).default('video'),
            audioObservation: z.object({
              jobId: z.uuid(), observationIndex: z.number().int().min(0).max(31),
            }).strict().optional(),
            videoObservation: z.object({
              jobId: z.uuid(), observationIndex: z.number().int().min(0).max(31),
            }).strict().optional(),
            offset: z.number().int().min(0).max(3600).default(0),
            limit: z.number().int().min(1).max(32).default(16),
          }).strict().refine(a => !a.audioObservation || a.timelineView === 'audio',
            '音频观测时间映射需要timelineView:audio').refine(a => !a.audioClipId || !!a.audioObservation,
            'audioClipId仅用于已归档音频观测映射；时间轴列出所有父音轨')
            .refine(a => !a.videoObservation || (a.timelineView === 'video' && !a.audioObservation && !a.audioClipId),
              '视频观测映射需要timelineView:video且不混用音轨参数').parse(raw);
          const playtest = owned(a.playtestId); signal?.throwIfAborted();
          if (a.videoObservation) {
            const sourceCheck = { requireCurrentSource: true, signal };
            const native = playtest.engineJobId
              ? await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, a.videoClipId, signal) : undefined;
            // The native reader already authenticates the video, original
            // movie, input and audio, with current-source checks on both sides.
            // Reading that same video separately would repeat four isolated
            // fingerprints per page without adding an integrity boundary.
            const actual = native?.video ??
              await o.playtests.capturedVideoSample(o.owner, a.playtestId, a.videoClipId, sourceCheck);
            const page = await o.references.playtestVideoObservationTimes(o.owner, o.project, actual,
              o.token, o.session, o.runs, o.referenceIds ?? new Set(), a.videoObservation, a.offset, a.limit,
              native ? nativeAudiovisualBlocks(native.movie).frames : undefined, signal);
            owned(a.playtestId);
            const verified = native
              ? await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, a.videoClipId, signal) : undefined;
            const after = verified?.video ??
              await o.playtests.capturedVideoSample(o.owner, a.playtestId, a.videoClipId, sourceCheck);
            if (!after.bytes.equals(actual.bytes) || JSON.stringify(after.metadata) !== JSON.stringify(actual.metadata))
              throw Error('视频观测GET期间当前源码或父影片变化');
            if (native && verified) {
              if (JSON.stringify(verified.movie.metadata) !== JSON.stringify(native.movie.metadata) ||
                JSON.stringify(verified.inputs) !== JSON.stringify(native.inputs))
                throw Error('视频观测GET期间原生输入或音画谱系变化');
            }
            return result(page);
          }
          if (a.audioObservation) {
            if (playtest.engineJobId) {
              const native = await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, a.videoClipId, signal);
              const page = await o.references.nativeAudioObservationTimes(o.owner, o.project, native,
                a.audioClipId, a.audioObservation.jobId, a.audioObservation.observationIndex,
                a.offset, a.limit, o.token, o.session, o.runs, o.referenceIds ?? new Set(), signal);
              // Recheck current source, original bytes and completed input after
              // the GET, so mutations during transport cannot map stale media.
              const after = await o.playtests.nativeAudiovisualEvidence(o.owner, a.playtestId, a.videoClipId, signal);
              if (JSON.stringify(after.movie.metadata) !== JSON.stringify(native.movie.metadata) ||
                JSON.stringify(after.playtest) !== JSON.stringify(native.playtest))
                throw Error('原生观测回读期间父音画变化');
              return result(page);
            }
            const video = await o.playtests.videoSample(o.owner, a.playtestId, a.videoClipId);
            if (!video.metadata.audio) throw Error('原视频没有联合音轨，未映射观测');
            if (a.audioClipId && a.audioClipId !== video.metadata.audio.clipId)
              throw Error('观测音轨与原视频父谱系不符');
            const audio = await o.playtests.audioSample(o.owner, a.playtestId, video.metadata.audio.clipId);
            return result(await o.references.audioObservationTimes(o.owner, o.project,
              video.metadata, audio.metadata, audio.bytes, a.audioObservation.jobId,
              a.audioObservation.observationIndex, a.offset, a.limit, o.token,
              o.session, o.runs, o.referenceIds ?? new Set(), signal));
          }
          const page = await o.playtests.audiovisualTimeline(o.owner, a.playtestId, a.videoClipId,
            a.timelineView, a.offset, a.limit, signal);
          signal?.throwIfAborted();
          return result(page);
        }
        if (raw && typeof raw === 'object' && 'captureKind' in raw && raw.captureKind === 'pixels') {
          const a = z.object({
            playtestId: z.uuid(), captureKind: z.literal('pixels'),
            captureId: z.string().regex(new RegExp(pixelCaptureSelectorPattern)).optional(),
          }).strict().parse(raw);
          const job = owned(a.playtestId);
          if (!o.samplePixels || !(await o.canReadPixels?.()))
            throw Error('当前Agent模型未声明图像输入；请用captureKind:image读取独立视觉观察。此次未读取截图或提交感知。');
          const stage = a.captureId === 'stop'
            ? await o.playtests.stageCapture(o.owner, job.id)
            : a.captureId?.startsWith('target:')
              ? await o.playtests.targetCapture(o.owner, job.id, a.captureId.slice('target:'.length))
              : undefined;
          const bytes = stage ? stage.bytes
            : a.captureId && a.captureId !== 'final'
              ? (await o.playtests.capture(o.owner, job.id, a.captureId)).bytes
              : await o.playtests.screenshot(o.owner, job.id);
          const pixelsSha256 = createHash('sha256').update(bytes).digest('hex');
          const sample = await o.samplePixels(bytes, signal);
          signal?.throwIfAborted();
          return directImageReadResult({
            kind: 'playtest', playtestId: job.id, captureId: a.captureId ?? 'final',
            projectSourceSha256: job.sourceSha256!, pixelsSha256,
            stageProvenance: 'game-declared-untrusted',
          }, sample.sample, sample.bytes);
        }
        if (raw && typeof raw === 'object' && 'captureKind' in raw && raw.captureKind === 'video') {
          const a = z.object({
            playtestId: z.uuid(), captureKind: z.literal('video'),
            videoClipId: z.string().regex(/^(?:video-[0-2]|native-video)$/).optional(),
            videoWindow: continuousVideoWindowSchema,
            videoReview: z.literal('motion').optional(),
            referenceVideo: z.object({ referenceId: z.uuid(), window: continuousVideoWindowSchema }).strict().optional(),
          }).strict().refine(a => !a.videoReview || !!a.referenceVideo,
            '动作审阅需要明确原片的双视频窗口').parse(raw);
          const playtest = owned(a.playtestId);
          if (a.videoReview && playtest.sessionId !== o.session)
            throw Error('动作审阅需要本会话实际试玩');
          if (a.referenceVideo && (!o.referenceIds?.has(a.referenceVideo.referenceId) || referenceProject !== o.project))
            throw Error('连续视频对照需要本会话明确选定且属于当前项目的原片');
          const actual = await o.playtests.capturedVideoSample(o.owner, a.playtestId, a.videoClipId,
            a.videoReview ? { requireCurrentSource: true, signal } : undefined);
          const observation = await o.references.observeVideo(o.owner, o.project, o.token, o.session, o.run, {
            window: a.videoWindow, actual,
            ...(a.videoReview ? { videoReview: a.videoReview } : {}),
            ...(a.referenceVideo ? { referenceId: a.referenceVideo.referenceId,
              referenceWindow: a.referenceVideo.window } : {}),
          }, signal);
          if (a.videoReview) {
            owned(a.playtestId);
            const after = await o.playtests.capturedVideoSample(o.owner, a.playtestId, a.videoClipId,
              { requireCurrentSource: true, signal });
            if (!after.bytes.equals(actual.bytes) || JSON.stringify(after.metadata) !== JSON.stringify(actual.metadata))
              throw Error('动作审阅期间当前源码或父影片变化，原任务保留');
          }
          return result(observation);
        }
        const a = z
            .object({
              playtestId: z.uuid(),
              captureId: z.string().regex(new RegExp(actualCaptureSelectorPattern)).optional(),
              captureKind: z.enum(['image', 'audio', 'rendering']).default('image'),
              audioClipId: z
                .string()
                .regex(/^audio-[0-2]$/)
                .optional(),
              referenceAudio: playtestAudioReferenceSelectionSchema.optional(),
              audioReview: z.literal('fidelity').optional(),
              audioWindow: playtestAudioWindowSchema.optional(),
              renderingView: z.enum(['summary', 'assets', 'draws', 'canvases']).optional(),
              assetPath: z.string().min(1).max(400).optional(),
              offset: z.number().int().min(0).max(128).optional(),
              limit: z.number().int().min(1).max(32).optional(),
              renderingSnapshot: z
                .string()
                .regex(/^[a-f0-9]{64}$/)
                .optional(),
              referenceLayerJobId: z.uuid().optional(),
              layerZIndex: z.number().int().min(0).max(16).optional(),
            })
            .strict()
            .refine(
              (a) =>
                a.captureKind === 'audio'
                  ? a.captureId === undefined
                  : a.audioClipId === undefined && a.referenceAudio === undefined &&
                    a.audioReview === undefined && a.audioWindow === undefined,
              '图像帧与音轨编号不能混用',
            )
            .refine(
              (a) => !a.audioReview || (a.captureKind === 'audio' && !!a.referenceAudio),
              '音频保真审阅需要实际音轨与明确选定原片的对照窗口',
            )
            .refine(
              (a) =>
                a.captureKind === 'rendering' ||
                [a.renderingView, a.assetPath, a.offset, a.limit, a.renderingSnapshot].every(
                  (v) => v === undefined,
                ),
              'rendering分页参数只能用于captureKind:rendering',
            )
            .refine(
              (a) =>
                (a.renderingView && a.renderingView !== 'summary') ||
                [a.assetPath, a.offset, a.limit, a.renderingSnapshot].every((v) => v === undefined),
              '请选择assets/draws/canvases读取分页；summary不接受分页或资源筛选',
            )
            .refine(
              (a) =>
                a.referenceLayerJobId
                  ? a.captureKind === 'rendering' && a.renderingView === undefined
                  : a.layerZIndex === undefined,
              '原片图层位置对照需要captureKind:rendering和referenceLayerJobId，不接收renderingView',
            )
            .parse(raw),
          job = owned(a.playtestId);
        if (a.captureKind === 'rendering') {
          if (a.referenceLayerJobId && !o.readReferenceLayerJob)
            throw Error('当前会话没有原片图层对照权限');
          const fullEvidence = await o.playtests.renderingEvidence(o.owner, job.id, a.captureId);
          if (a.referenceLayerJobId) {
            const layer = await o.readReferenceLayerJob!(a.referenceLayerJobId, signal);
            return {
              content: [
                {
                  type: 'text' as const,
                  text: comparePlaytestLayerPlacement(
                    job.id,
                    fullEvidence,
                    layer.job,
                    layer.reference,
                    a.layerZIndex,
                  ),
                },
              ],
              details: {},
            };
          }
          if (
            fullEvidence.status === 'available' &&
            a.renderingView &&
            a.renderingView !== 'summary'
          ) {
            const page = playtestRenderingPage(job, fullEvidence, {
              renderingView: a.renderingView,
              ...(a.assetPath !== undefined ? { assetPath: a.assetPath } : {}),
              ...(a.offset !== undefined ? { offset: a.offset } : {}),
              ...(a.limit !== undefined ? { limit: a.limit } : {}),
              ...(a.renderingSnapshot !== undefined
                ? { renderingSnapshot: a.renderingSnapshot }
                : {}),
            });
            return { content: [{ type: 'text' as const, text: page.text }], details: page.details };
          }
          const evidence =
            fullEvidence.status === 'available'
              ? (({ canvases: _canvases, drawCalls: _drawCalls, ...rest }) => rest)(fullEvidence)
              : fullEvidence;
          return result({
            playtestId: job.id,
            captureKind: 'rendering',
            ...evidence,
            coverage:
              'Host-recorded bounded draw window around this saved capture. Presented compositor frame identity and final asset visibility are unknown. Full attested details remain in the private evidence archive; this is not whole-game acceptance.',
          });
        }
        if (a.captureKind === 'audio') {
          if (
            a.referenceAudio &&
            (!o.referenceIds?.has(a.referenceAudio.referenceId) ||
              referenceProject !== o.project ||
              job.sessionId !== o.session)
          )
            throw Error('音频对照需要当前会话的试玩和当前项目明确选定的原片');
          const { bytes, metadata } = await o.playtests.capturedAudioSample(o.owner, job.id, a.audioClipId);
          const observation = await o.references.understandPlaytestAudio(
            o.owner,
            o.project,
            metadata,
            bytes,
            o.token,
            o.session,
            o.run,
            signal,
            a.referenceAudio,
            a.audioReview === 'fidelity',
            a.audioWindow,
          );
          return result({
            playtestId: job.id,
            captureKind: 'audio',
            audio: metadata,
            ...(observation.actualAudioWindow ? { audioWindow: observation.actualAudioWindow } : {}),
            sourceVersion: job.sourceSha256,
            audioBytes: observation.actualAudioWindow?.actual.bytes ?? bytes.length,
            observation,
            ...(a.audioReview ? {
              audioAssessmentRef: observation.requestId,
              fidelityVerdict: observation.result?.audioFidelityReview,
              fidelityScope: 'both-complete-submitted-clips-only',
            } : {}),
            ...(a.referenceAudio
              ? {
                  referenceAudio: { ...a.referenceAudio, sourceVersion: observation.referenceVersion },
                  coverage:
                    'Two attested bounded audio samples. Phase labels are game-declared hints; this observation does not grant whole-game acceptance.',
                }
              : {
                  coverage:
                    'Only this attested bounded output-audio sample. Phase labels are game-declared hints; capture is not audio quality or whole-game acceptance.',
                }),
          });
        }
        const stage =
          a.captureId === 'stop'
            ? await o.playtests.stageCapture(o.owner, job.id)
            : a.captureId?.startsWith('target:')
              ? await o.playtests.targetCapture(o.owner, job.id, a.captureId.slice('target:'.length))
              : undefined;
        const captureId = stage ? stage.captureId : a.captureId;
        const sample = captureId !== undefined && captureId !== 'final';
        const bytes = stage
          ? stage.bytes
          : sample
            ? (await o.playtests.capture(o.owner, job.id, captureId!)).bytes
            : await o.playtests.screenshot(o.owner, job.id);
        const fillReceipt = job.renderingCaptures?.find((receipt) =>
          receipt.captureId === (captureId || 'final') &&
          receipt.summary.sourceSha256 === job.sourceSha256 &&
          receipt.largeFillRegions?.length,
        );
        const fillRegions = fillReceipt &&
          fillReceipt.pixelsSha256 === createHash('sha256').update(bytes).digest('hex')
          ? fillReceipt.largeFillRegions : undefined;
        const observation = await o.references.understandImage(
          o.owner,
          o.project,
          `playtest:${job.id}:${captureId || 'final'}`,
          job.sourceSha256!,
          bytes,
          sample ? 'image/jpeg' : 'image/png',
          o.token,
          o.session,
          o.run,
          signal,
        );
        return result(
          {
            playtestId: job.id,
            capture: job.captures?.find((c) => c.id === captureId),
            ...(stage
              ? {
                  stageEvidence: a.captureId === 'stop' ? job.stopEvidence : stage.evidence,
                  ...(a.captureId !== 'stop' ? { captureTarget: a.captureId } : {}),
                  stageProvenance: 'game-declared-untrusted',
                  selectedCaptureId: captureId,
                }
              : {}),
            sourceVersion: job.sourceSha256,
            ...(fillRegions ? {
              selectedCaptureId: captureId || 'final',
              largeFillRegions: fillRegions,
              renderingCoverage:
                'Sampled Canvas fillRect buffer bounds and candidate callsites for this screenshot. Script bytes match the frozen manifest. Verify occlusion against actual pixels.',
            } : {}),
            imageBytes: bytes.length,
            observation,
            coverage:
              'Actual screenshot at this instant; not a continuous video or audio recording.',
          },
          {},
        );
      },
    },
  ];
  return tools
    .filter((t) => o.allowed.includes(t.name))
    .map((tool) =>
      registerPerceptionPreparation(
        {
          ...tool,
          execute: async (id, args, signal, onUpdate) => {
            try {
              signal?.throwIfAborted();
              return await tool.execute(id, args, signal, onUpdate);
            } catch (e) {
              const hostRefusal =
                e &&
                typeof e === 'object' &&
                'code' in e &&
                e.code === 'GOAL_PERCEPTION_DRAFT_NOT_STARTED' &&
                'submission' in e &&
                e.submission === 'not_started';
              return result(
                {
                  error: e instanceof Error ? e.message : '感知工具未完成',
                  ...(hostRefusal
                    ? {
                        code: 'GOAL_PERCEPTION_DRAFT_NOT_STARTED',
                        submission: 'not_started',
                        notStarted: true,
                        note: '本次模型请求未发送；不代表旧未决请求已解除，也不是永久工具权限结论。按当前目标、积分和恢复状态核对原因。',
                      }
                    : {}),
                },
                { failed: true },
              );
            }
          },
        },
        o.references.perceptionEffectBoundary,
        { ownerId: o.owner, projectId: o.project, sessionId: o.session, runId: o.run },
      ),
    );
}
