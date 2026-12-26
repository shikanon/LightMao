import { contentCreationTeam, contentMedia } from '../../packages/shared/content-creation.ts';
import { taskDetails } from './tool-feedback.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { AgentGoal, GenerationJob, GenerationKind } from '../../packages/shared/types.ts';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { IsolatedExecutor } from './isolation.ts';
import { projectAssetImportMaxBytes } from './sandbox.ts';
import type { GenerationPromptReviewResult } from './generation-prompt-review.ts';
import type { readNativeReferenceCrop } from './reference-frame-tools.ts';
import { imageSize, layerImageSize } from '../../packages/shared/image-size.ts';
import {
  additionalImageReferenceIds,
  maxAdditionalImageReferences,
} from '../../packages/shared/generation-references.ts';
import { allGenerationHistory, readGenerationHistoryPage } from './generation-history.ts';
import { generationLayerLayout, layerPlacementViewport } from './generation-layer-layout.ts';
import {
  GenerationBudget,
  GenerationBudgetExceeded,
  GenerationIntentRecorded,
  type GenerationNotStartedReceipt,
} from './generation-budget.ts';
import {
  defaultVideoAnchorPaddingPercent,
  maxVideoAnchorPaddingPercent,
  videoAlphaAnchorVersion,
  videoAlphaAnchorsSchema,
  videoAnchorPaddingPercent,
  videoAnchorRatio,
  type VideoAnchorRatio,
} from '../../packages/shared/video-alpha-anchor.ts';

export interface VisualGenerationReferences {
  kind: 'image' | 'video';
  referenceAssetId?: string;
  additionalReferenceAssetIds?: string[];
  lastFrameAssetId?: string;
  alphaAnchorCanvas?: VideoAnchorRatio;
  alphaAnchorPaddingPercent?: number;
}
/** Internal HTTP provenance, never inferred from an upstream error string. */
class MediaHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly getPath?: string,
  ) {
    super(message);
  }
}
export function createMediaTools(options: {
  apiUrl: string;
  token: string;
  projectId: string;
  cloudProjectId?: string;
  sessionId: string;
  runId: string;
  allowed: string[];
  /** Authenticated backend feature, never model-supplied. */
  generationHistory?: boolean;
  nativeLayerSource?: (assetId: string) => ReturnType<typeof readNativeReferenceCrop>;
  audioGeneration?: boolean;
  contentCreation?: boolean;
  /** Shared job tools must not expose specialist jobs after leaving a team. */
  audioOnly?: boolean;
  imageMultipleReferences?: boolean;
  videoLastFrame?: boolean;
  videoAlphaAnchors?: boolean;
  videoAlphaAnchorPadding?: boolean;
  requireLayerAnchorIdentity?: boolean;
  runIds: Set<string> | (() => Set<string>);
  generationBudget?: AgentGoal['mediaBudget'];
  budgetRunIds?: Set<string> | (() => Set<string>);
  budgetLedger?: GenerationBudget;
  requireReferenceAsset?: boolean;
  /** Host-only fidelity review against the selected original reference. It
   * neither grants permission nor replaces final in-game visual acceptance. */
  reviewPrompt?: (
    input: VisualGenerationReferences & { prompt: string; signal?: AbortSignal },
  ) => Promise<{
    decision: string;
    proof?: GenerationPromptReviewResult['proof'];
    review?: {
      deviations?: { observed?: string; requested?: string; reason?: string }[];
      candidateChecks?: NonNullable<GenerationPromptReviewResult['review']>['candidateChecks'];
    };
    [key: string]: unknown;
  }>;
  beforeSubmit?: (input: VisualGenerationReferences) => Promise<void>;
  /** Scope-checked grant for a raw export from the selected original footage. */
  authorizeReferenceAsset?: (id: string) => boolean | Promise<boolean>;
  /** Only a scope-checked two-frame matte may serve as a derived sprite anchor. */
  authorizeReferenceForeground?: (id: string) => boolean;
  assetIds: Set<string>;
  ensureCloudAsset?: (id:string, signal?:AbortSignal)=>Promise<void>;
  report: (job: GenerationJob) => void;
  root: string;
  executor: IsolatedExecutor;
}): AgentTool[] {
  const budget = options.budgetLedger || new GenerationBudget();
  const cloudProject = options.cloudProjectId || options.projectId;
  const runs = () => (typeof options.runIds === 'function' ? options.runIds() : options.runIds);
  const budgetRuns = () =>
    typeof options.budgetRunIds === 'function'
      ? options.budgetRunIds()
      : options.budgetRunIds || new Set([...runs(), options.runId]);
  const result = (value: unknown, failed = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: taskDetails(value,failed),
  });
  async function call<T>(
    path: string,
    signal: AbortSignal | undefined,
    body?: unknown,
    submission?: {
      requestId: string;
      before: () => void;
      notStarted: (receipt: GenerationNotStartedReceipt) => void;
    },
  ): Promise<T> {
    const endpoint = new URL(options.apiUrl.replace(/\/$/, '') + path);
    const trustedCreate =
      submission &&
      body &&
      path === '/api/generations' &&
      endpoint.pathname === '/api/generations' &&
      endpoint.href === new URL(options.apiUrl.replace(/\/$/, '') + '/api/generations').href;
    for (;;) {
      signal?.throwIfAborted();
      submission?.before();
      const response = await fetch(endpoint, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${options.token}`,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(35000)]),
        redirect: 'error',
      });
      const value = await response.json();
      if (
        !response.ok &&
        response.status === 429 &&
        trustedCreate &&
        response.url === endpoint.href &&
        value &&
        typeof value === 'object' &&
        value.upstreamStatus === undefined &&
        ['MEDIA_CAPACITY_WAIT', 'MEDIA_RATE_WAIT'].includes(value.code) &&
        value.submission === 'not_started' &&
        value.requestId === submission.requestId &&
        Number.isInteger(value.retryAfterMs) &&
        value.retryAfterMs >= 1 &&
        value.retryAfterMs <= 60000
      ) {
        const receipt: GenerationNotStartedReceipt = {
          code: value.code,
          submission: 'not_started',
          requestId: value.requestId,
          retryAfterMs: value.retryAfterMs,
        };
        submission.notStarted(receipt);
        await delay(receipt.retryAfterMs, undefined, { signal });
        continue;
      }
      if (!response.ok)
        throw new MediaHttpError(
          typeof value?.error === 'string' ? value.error : '媒体任务请求未完成',
          response.status,
          !body && response.url === endpoint.href && value && typeof value === 'object' &&
            !Array.isArray(value) && typeof value.error === 'string' && value.error.length > 0
            ? path : undefined,
        );
      return value;
    }
  }
  async function owned(id: string, signal?: AbortSignal) {
    const job = await call<GenerationJob>('/api/generations/' + encodeURIComponent(id), signal);
    if (
      job.id !== id ||
      (options.audioOnly && job.kind !== 'audio') ||
      job.projectId !== cloudProject ||
      (job.sessionId !== options.sessionId && !runs().has(job.requestId.split(':')[0]))
    )
      throw Error('媒体任务不属于当前会话可追溯范围');
    return job;
  }
  function layerLayout(job: GenerationJob, viewport?: unknown) {
    if (!job.layers || job.status !== 'completed') return;
    let reference: ReturnType<typeof readNativeReferenceCrop>;
    if (job.sourceReferenceAssetId) {
      try {
        reference = options.nativeLayerSource?.(job.sourceReferenceAssetId);
      } catch {
        // An unavailable local reference grant does not change the paid job's receipt.
      }
    }
    return generationLayerLayout(job, viewport, reference);
  }
  async function reserveGeneration(kind: GenerationKind, requestId: string, signal?: AbortSignal) {
    try {
      return await budget.reserve(kind, requestId, options.generationBudget?.[kind], async () => {
        const scope = budgetRuns();
        return (
          await (options.generationHistory
            ? allGenerationHistory({
                projectId: cloudProject,
                get: (path, s) => call(path, s),
                signal,
              })
            : call<GenerationJob[]>('/api/generations', signal))
        )
          .filter(
            (job) =>
              job.projectId === cloudProject &&
              job.kind === kind &&
              scope.has(job.requestId.split(':')[0]),
          )
          .map((job) => ({ requestId: job.requestId, status: job.status }));
      });
    } catch (error) {
      throw error;
    }
  }
  const content = !!options.contentCreation;
  const maxDuration = content ? 30 : 12;
  const tools: AgentTool[] = [];
  for (const operation of [
    'generate_image',
    'generate_video',
    'generate_audio',
    'decompose_reference_image',
  ] as const) {
    const kind =
      operation === 'generate_video' ? 'video' : operation === 'generate_audio' ? 'audio' : 'image';
    if (options.audioOnly && kind !== 'audio') continue;
    if (content && operation === 'decompose_reference_image') continue;
    if (kind === 'audio' && !options.audioGeneration) continue;
    const needsReference = kind !== 'audio' && options.requireReferenceAsset;
    const promptLimit = kind === 'audio' ? 3000 : 6000;
    const decomposing = operation === 'decompose_reference_image';
    const checkPriorLayers =
      decomposing && needsReference && options.generationHistory && options.nativeLayerSource;
    const multipleImages = operation === 'generate_image' && options.imageMultipleReferences;
    const composeAlpha = kind === 'video' && options.videoAlphaAnchors && !!options.reviewPrompt;
    const changeAlphaPadding = composeAlpha && options.videoAlphaAnchorPadding;
    tools.push({
      name: operation,
      label: content ? contentMedia[kind].name : decomposing
        ? '将实际参考图拆为透明素材图层'
        : kind === 'image'
          ? '生成角色或场景图片'
          : kind === 'video'
            ? '生成大招或过场视频'
            : '生成音乐或音效',
      executionMode: 'sequential',
      description: content
        ? contentMedia[kind].hint + ' 通过官方后台统一计费。只提交一次，用 wait_media_job 查询同一 jobId，完成后导入项目。'
        : (needsReference && !decomposing
          ? (kind === 'video'
              ? '当前参考复刻目标需要已授权的首图referenceAssetId或已完成的referenceLayer。'
              : '当前参考复刻目标必须传真实referenceAssetId。') +
            '用list_references({view:"exported_frames"})回查已导出的assetId，或用export_reference_frame以resolution:native导出。'
          : '') +
        (decomposing
          ? '用Seedream5Pro/Flash将一张实际参考PNG/JPEG拆为背景与最多16透明前景图层，保留原画面角色、图标及其位置。参考图实际像素须262144..36000000、宽高比1/16..16；小ROI不足时选较大原生区域或整帧，不靠放大伪造细节。先export_reference_frame取得合法参考assetId，必须referenceAssetId；这是一次付费图片请求。ASSET_PROMPT_REVIEW_REQUIRED表示尚未生成，promptReview.jobId须用get_perception_result查询；评审通过后按原参数继续本工具，revise先修订提示词。仅实际生成任务的jobId用wait/get_media_job读取layers/zIndex/assetId/boundingBox；unknown用reconcile:true核对原任务，禁止重复创建。用import_generated_asset的layerZIndex导入指定层，依bbox和zIndex复原；技术分层不代表美术或动作已验收。'
          : kind === 'image'
            ? '使用已启用的方舟图片插件创建一次付费生成任务，返回jobId。background:transparent要求真实Alpha参考PNG；不透明原片可先分层，或用background:opaque并在prompt要求纯色绿幕，完成后抠像；勿重复提交同一不透明输入的透明模式。支持size:1K/2K。参考图必须为用户选定资料或当前会话生成产物。结果进入资料空间；不把提交称为生成完成。' +
              (multipleImages
                ? '单帧被遮挡时，referenceAssetId传同一主体的主参考，additionalReferenceAssetIds按顺序传1至3张互补PNG/JPEG。用图1、图2等说明每张可见部位和目标视角。每张均需授权并参加复刻评审。多图使用常规不透明生图，需要透明素材时用纯色绿幕再抠像。'
                : '')
            : kind === 'video'
              ? '使用Seedance2.5创建一次付费视频任务，默认4秒720p，最长12秒；支持用户选定或本会话生成图片作为首帧。' +
                '使用已完成的透明前景图层时，传referenceLayer:{jobId,layerZIndex,assetId,sha256}。整组从交接回执的videoAnchors或同一个get_media_job图层复制。与referenceAssetId二选一。' +
                (options.videoLastFrame
                  ? 'lastFrameAssetId可锁定同一动作的尾帧，与referenceAssetId一起传入；首尾同构图、同角色中心轴，使用实际阶段锚图，两帧均授权并参与复刻评审。首尾帧自动沿用首帧宽高比。'
                  : '') +
                '制作可抠像的角色或特效时传videoPurpose:"chroma_sprite"。先准备纯色底、无场景和HUD的独立主体锚图；原片帧及其直接裁切用于取证。带锚图时实际画幅取自首帧，ratio不改变它。' +
                (composeAlpha
                  ? '已有真实透明PNG主体时，传alphaAnchorCanvas:"1:1"、"16:9"或"9:16"。宿主按原图整体等比留边并合成纯绿底后送审和生成。输入可用已核验图层或export_reference_foreground的透明候选assetId。两个锚图的源画布尺寸须相同。'
                  : '') +
                (changeAlphaPadding
                  ? '在源视频确认动作裁边后，可以alphaAnchorPaddingPercent设置每侧的留白（短边百分比，12到32）。按动作幅度增大留白后使用新候选，经同一视觉审查与全帧质检。'
                  : '') +
                '返回同一jobId，用wait_media_job等待；未知结果不可再次生成。视频是媒体素材，不是骨骼动画或战斗代码。'
              : '使用Seed-Audio生成可导入的PCM WAV。提示词描述音乐、旋律或单个事件音效、希望的时长、乐器与节奏；使用已选WAV作参考时在提示词引用@音频1。返回原jobId，wait_media_job等待、import_generated_asset写入.wav。unknown查原任务。如需接入游戏，实际触发并采音后再判断是否接入。') +
        (checkPriorLayers
          ? '同一原片裁切已有本Goal分层时先核对原任务。复刻新阶段选该阶段的实际原片帧。确有补层或修复差距时用refineLayerJobId引用原分层任务，并在新提示词写明要改的层。'
          : ''),
      parameters: Type.Object({
        prompt: Type.String({ maxLength: promptLimit }),
        name: Type.String({ maxLength: 120 }),
        referenceAssetId:
          decomposing || (needsReference && kind !== 'video') ? Type.String() : Type.Optional(Type.String()),
        ...(checkPriorLayers ? { refineLayerJobId: Type.Optional(Type.String()) } : {}),
        ...(multipleImages
          ? {
              additionalReferenceAssetIds: Type.Optional(
                Type.Array(Type.String(), { minItems: 1, maxItems: maxAdditionalImageReferences }),
              ),
            }
          : {}),
        ...(kind === 'video'
          ? {
              ...(content ? { generateAudio: Type.Optional(Type.Boolean()) } : {
              referenceLayer: Type.Optional(Type.Object({
                jobId: Type.String({ format: 'uuid' }),
                layerZIndex: Type.Integer({ minimum: 1, maximum: 16 }),
                assetId: options.requireLayerAnchorIdentity
                  ? Type.String({ format: 'uuid' }) : Type.Optional(Type.String({ format: 'uuid' })),
                sha256: options.requireLayerAnchorIdentity
                  ? Type.String({ pattern: '^[a-f0-9]{64}$' }) : Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
              }, { additionalProperties: false })),
              videoPurpose: Type.Optional(Type.Literal('chroma_sprite')),
              ...(composeAlpha
                ? { alphaAnchorCanvas: Type.Optional(Type.Union(videoAnchorRatio.options.map((ratio) => Type.Literal(ratio)))) }
                : {}),
              ...(changeAlphaPadding
                ? { alphaAnchorPaddingPercent: Type.Optional(Type.Integer({
                    minimum: defaultVideoAnchorPaddingPercent,
                    maximum: maxVideoAnchorPaddingPercent,
                  })) }
                : {}),
              }),
              ...(options.videoLastFrame ? { lastFrameAssetId: Type.Optional(Type.String()) } : {}),
              duration: Type.Optional(Type.Integer({ minimum: 4, maximum: maxDuration })),
              ratio: Type.Optional(
                Type.Union([Type.Literal('16:9'), Type.Literal('9:16'), Type.Literal('1:1')]),
              ),
            }
          : {}),
        ...(kind === 'image'
          ? {
              ...(!decomposing
                ? {
                    background: Type.Optional(
                      Type.Union([Type.Literal('transparent'), Type.Literal('opaque')]),
                    ),
                  }
                : {}),
              size: Type.Optional(
                decomposing
                  ? Type.Union(layerImageSize.options.map((size) => Type.Literal(size)), {
                      description: '图层拆分使用分辨率档位；auto按参考图尺寸和宽高比适配。省略用2K。',
                    })
                  : Type.String({
                      maxLength: 16,
                      description: content ? '1K、2K 或明确宽x高，如 1920x1080' :
                        '1K/2K或明确宽x高，例如4列2行方格用2048x1024；总像素921600~4624220',
                    }),
              ),
            }
          : {}),
      }),
      execute: async (id, raw, signal, onUpdate) => {
        let release = () => {};
        let releaseLayerSource: (() => void) | undefined;
        let attempted = false;
        let requestId: string | undefined;
        try {
          signal?.throwIfAborted();
          const { refineLayerJobId, referenceLayer, videoPurpose, alphaAnchorCanvas, alphaAnchorPaddingPercent, ...args } = z
            .object({
              prompt: z.string().trim().min(1).max(promptLimit),
              name: z.string().trim().min(1).max(120),
              referenceAssetId: z.uuid().optional(),
              referenceLayer: z.object({
                jobId: z.uuid(), layerZIndex: z.number().int().min(1).max(16),
                assetId: z.uuid().optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
              }).strict().optional(),
              ...(checkPriorLayers ? { refineLayerJobId: z.uuid().optional() } : {}),
              ...(kind === 'video' ? { videoPurpose: z.literal('chroma_sprite').optional() } : {}),
              alphaAnchorCanvas: videoAnchorRatio.optional(),
              alphaAnchorPaddingPercent: videoAnchorPaddingPercent.optional(),
              additionalReferenceAssetIds: additionalImageReferenceIds.optional(),
              lastFrameAssetId: z.uuid().optional(),
              background: z.enum(['transparent', 'opaque']).optional(),
              size: (decomposing ? layerImageSize : imageSize).optional(),
              duration: z.number().int().min(4).max(maxDuration).optional(),
              ...(content && kind === 'video' ? { generateAudio: z.boolean().optional() } : {}),
              ratio: z.enum(['16:9', '9:16', '1:1']).optional(),
            })
            .strict()
            .parse(raw);
          if (content && (referenceLayer || videoPurpose || alphaAnchorCanvas || alphaAnchorPaddingPercent))
            throw Error('请使用本工作台支持的首尾帧参数');
          let resolvedReferenceLayer: { jobId: string; layerZIndex: number; assetId: string; sha256: string } | undefined;
          if (referenceLayer) {
            if (kind !== 'video') throw Error('referenceLayer只用于视频首帧');
            if (args.referenceAssetId) throw Error('referenceLayer与referenceAssetId只能传一个首图来源');
            if (options.requireLayerAnchorIdentity && (!referenceLayer.assetId || !referenceLayer.sha256))
              throw Error('该动作任务需要同时核对锚图assetId与SHA。请从videoAnchors或同一图层回执复制完整referenceLayer。');
            const job = await owned(referenceLayer.jobId, signal);
            const layers = job.layers?.filter(({ zIndex }) => zIndex === referenceLayer.layerZIndex);
            const asset = layers?.[0]?.asset;
            if (
              job.kind !== 'image' || job.status !== 'completed' || layers?.length !== 1 ||
              !asset || asset.mime !== 'image/png' || asset.deletedAt ||
              (asset.projectId !== undefined && asset.projectId !== cloudProject) ||
              !z.uuid().safeParse(asset.id).success || !/^[a-f0-9]{64}$/u.test(asset.sha256)
            ) throw Error('请用get_media_job核对当前范围内已完成的图片任务及其唯一PNG前景图层');
            if ((referenceLayer.assetId && referenceLayer.assetId !== asset.id) ||
                (referenceLayer.sha256 && referenceLayer.sha256 !== asset.sha256))
              return result({
                code: 'MEDIA_REFERENCE_LAYER_IDENTITY_MISMATCH', outcome: 'not_submitted',
                error: '指定任务和层号的实际图层与锚图assetId或SHA不一致。请从同一个交接或生成回执复制referenceLayer。',
              }, true);
            resolvedReferenceLayer = { ...referenceLayer, assetId: asset.id, sha256: asset.sha256 };
            args.referenceAssetId = asset.id;
          }
          if (
            args.additionalReferenceAssetIds &&
            (!multipleImages ||
              !args.referenceAssetId ||
              args.additionalReferenceAssetIds.includes(args.referenceAssetId))
          )
            throw Error('多图参考需要受支持的常规图片生成、已选首图及互不重复的参考图');
          if (!content && args.additionalReferenceAssetIds && args.background === 'transparent')
            return result(
              {
                code: 'MEDIA_TRANSPARENT_MULTI_REFERENCE',
                outcome: 'not_submitted',
                error:
                  '直接透明生成只接受单张有真实Alpha的PNG。多图参考请用background:opaque并在提示词明确纯色幕，生成后再用prepare_game_asset抠像。',
              },
              true,
            );
          if (
            args.lastFrameAssetId &&
            (kind !== 'video' || !options.videoLastFrame || !args.referenceAssetId)
          )
            throw Error('视频尾帧需要受支持的后端及已选首帧');
          if (needsReference && !decomposing && !args.referenceAssetId)
            return result(
              {
                code: 'MEDIA_REFERENCE_REQUIRED',
                outcome: 'not_submitted',
                error:
                  '此参考复刻目标需要实际referenceAssetId；请先export_reference_frame使用resolution:native导出原始参考帧，或使用已完成且获授权的参考衍生素材，再生成图片/视频。未提交媒体任务。',
              },
              true,
            );
          if (
            decomposing &&
            (!args.referenceAssetId ||
              args.background !== undefined ||
              args.duration !== undefined ||
              args.ratio !== undefined)
          )
            throw Error('图层拆分仅接受一张实际referenceAssetId，不使用透明模板、背景或视频参数');
          if (kind === 'audio' && (args.background || args.size || args.duration || args.ratio))
            throw Error('音频仅接受声音描述与选定WAV，请在prompt中指定时长');
          if (kind === 'audio' && args.referenceAssetId && !args.prompt.includes('@音频1'))
            throw Error('使用参考WAV时请在提示词中引用@音频1');
          if (alphaAnchorCanvas) {
            if (!composeAlpha) throw Error('当前后端或复刻会话未启用透明锚图合成');
            if (!args.referenceAssetId || (args.ratio && args.ratio !== alphaAnchorCanvas))
              throw Error('透明锚图合成需要首图，若另传ratio须与alphaAnchorCanvas相同');
          }
          if (alphaAnchorPaddingPercent !== undefined && (!alphaAnchorCanvas || !changeAlphaPadding))
            throw Error('调整锚图留白需要alphaAnchorCanvas和支持此功能的后端');
          // A resumed goal can replay an older call with no typed purpose.
          const spriteVideo =
            kind === 'video' &&
            (videoPurpose === 'chroma_sprite' ||
              !!alphaAnchorCanvas ||
              (needsReference &&
                /(?:动作素材|透明素材|透明动画|\bsprite\b|isolated (?:character|effect))/iu.test(args.prompt) &&
                /(?:纯(?:色)?绿幕|纯绿色背景|#00ff00|solid green (?:screen|background)|chroma[- ]key)/iu.test(args.prompt)));
          const unchecked: string[] = [];
          const rawSpriteAnchors: string[] = [];
          const imageIds = [args.referenceAssetId, ...(args.additionalReferenceAssetIds || [])];
          for (const assetId of new Set([...imageIds, args.lastFrameAssetId])) {
            if (!assetId) continue;
            const attached = options.assetIds.has(assetId);
            const rawFrame =
              (spriteVideo || !attached) && (await options.authorizeReferenceAsset?.(assetId));
            if (spriteVideo && rawFrame && !options.authorizeReferenceForeground?.(assetId))
              rawSpriteAnchors.push(assetId);
            if (!attached && !rawFrame && assetId !== resolvedReferenceLayer?.assetId) unchecked.push(assetId);
          }
          if (rawSpriteAnchors.length)
            return result(
              {
                code: 'MEDIA_SPRITE_RAW_FRAME_ANCHOR',
                outcome: 'not_submitted',
                invalidReferenceAssetIds: rawSpriteAnchors,
                error: '独立绿幕素材的首尾帧会被视频模型直接锁定。原片直出帧或裁切用于取证。先按同一角色、中心轴和画幅制作纯色底主体锚图，核对无场景和HUD后再传其assetId。只改提示词或ratio无法替换首尾帧像素。',
              },
              true,
            );
          if (unchecked.length) {
            const jobs = options.generationHistory
              ? await allGenerationHistory({
                  projectId: cloudProject,
                  get: (path, s) => call(path, s),
                  signal,
                })
              : await call<GenerationJob[]>('/api/generations', signal);
            const unavailable = unchecked.filter(
              (assetId) =>
                !jobs.some(
                  (j) =>
                    j.projectId === cloudProject &&
                    (j.sessionId === options.sessionId || runs().has(j.requestId.split(':')[0])) &&
                    (j.asset?.id === assetId || j.layers?.some((l) => l.asset.id === assetId)) &&
                    j.status === 'completed',
                ),
            );
            if (unavailable.length)
              return result(
                {
                  code: 'MEDIA_REFERENCE_NOT_AVAILABLE',
                  outcome: 'not_submitted',
                  invalidReferenceAssetIds: unavailable,
                  error:
                    kind === 'audio'
                      ? '参考音频未由用户选择，也不是当前会话生成的产物'
                      : '参考图未由用户选择，也不是当前会话生成的产物。按宿主原片导出记录或生成任务回执回查完整assetId。',
                  ...(kind !== 'audio' && options.allowed.includes('list_references')
                    ? { read: { tool: 'list_references', parameters: { view: 'exported_frames' } } }
                    : {}),
                },
                true,
              );
          }
          const frame =
            args.referenceAssetId && checkPriorLayers
              ? checkPriorLayers(args.referenceAssetId)
              : undefined;
          if (refineLayerJobId && !frame)
            throw Error('修订分层需要当前选定原片的原生裁切与原任务回执');
          if (frame) {
            releaseLayerSource = budget.claimLayerSource(frame.sha256);
            if (!releaseLayerSource)
              return result(
                {
                  code: 'MEDIA_LAYER_SOURCE_IN_FLIGHT',
                  outcome: 'not_submitted',
                  error: '同一原片裁切正在核对或提交分层。请回读本Goal媒体任务。',
                  referenceFrame: frame,
                },
                true,
              );
            const scope = budgetRuns();
            const jobs = (
              await allGenerationHistory({
                projectId: cloudProject,
                kind: 'image',
                layerSourceSha256: frame.sha256,
                get: (path, s) => call(path, s),
                signal,
              })
            ).filter((job) => scope.has(job.requestId.split(':')[0]));
            const completed = jobs.filter((job) => job.status === 'completed' && job.layers?.length);
            const unsettled = jobs.find(
              (job) => job.status !== 'completed' && (job.status !== 'failed' || job.recovery?.available),
            );
            const existing = unsettled || (!refineLayerJobId ? completed[0] : undefined);
            if (existing)
              return result(
                {
                  code: 'MEDIA_LAYER_SOURCE_HAS_JOB',
                  outcome: 'not_submitted',
                  error: `本Goal原片 ${frame.seconds} 秒的同一裁切已有分层任务。先核对已有图层。需要新阶段时选对应原片帧。`,
                  jobId: existing.id,
                  status: existing.status,
                  referenceFrame: frame,
                  read: { tool: 'get_media_job', parameters: { jobId: existing.id } },
                },
                true,
              );
            if (refineLayerJobId) {
              const original = completed.find((job) => job.id === refineLayerJobId);
              if (
                !original?.promptSha256 ||
                original.promptSha256 === createHash('sha256').update(args.prompt).digest('hex')
              )
                throw Error('修订需要本Goal同一裁切的已完成分层任务和不同的具体分层提示词');
            }
          }
          const references = {
            referenceAssetId: args.referenceAssetId,
            ...(args.additionalReferenceAssetIds
              ? { additionalReferenceAssetIds: args.additionalReferenceAssetIds }
              : {}),
            ...(args.lastFrameAssetId ? { lastFrameAssetId: args.lastFrameAssetId } : {}),
            ...(alphaAnchorCanvas ? { alphaAnchorCanvas } : {}),
            ...(alphaAnchorPaddingPercent === undefined ? {} : { alphaAnchorPaddingPercent }),
          };
          for (const id of new Set([...imageIds,args.lastFrameAssetId])) {
            if (id && options.assetIds.has(id)) await options.ensureCloudAsset?.(id,signal);
          }
          let referenceImageHashes: string[] | undefined;
          let videoAlphaAnchors: z.infer<typeof videoAlphaAnchorsSchema> | undefined;
          if (kind !== 'audio' && options.reviewPrompt) {
            const review = await options.reviewPrompt({
              kind,
              prompt: args.prompt,
              ...references,
              signal,
            });
            signal?.throwIfAborted();
            if (review.decision !== 'aligned') {
              const differences = review.review?.deviations ?? [];
              const candidateIssue = review.review?.candidateChecks?.find((item) => item.requested);
              return result(
                {
                  code: 'ASSET_PROMPT_REVIEW_REQUIRED',
                  outcome: 'not_submitted',
                  error: differences.length
                    ? differences
                        .slice(0, 3)
                        .map(
                          (item) =>
                            `参考：${item.observed || '见原证据'}；候选：${item.requested || '见原提示词'}；${item.reason || '需要核对'}`,
                        )
                        .join('\n')
                        .slice(0, 900)
                    : candidateIssue
                      ? `实际候选：${candidateIssue.observed}。生成要求：${candidateIssue.requested}。`.slice(0, 900)
                      : review.reason === 'prompt_review_alpha_anchor_invalid'
                        ? '锚图须为授权的透明PNG且有可见主体与Alpha留白，先检查实际像素。'
                        : review.reason === 'prompt_review_alpha_anchor_geometry'
                          ? '首尾锚图的源画布尺寸不同，须统一画布和中心轴后再提交。'
                          : `参考一致性审查状态：${review.decision}；先核对原评审，不提交图像/视频生成。`,
                  promptReview: review,
                  ...(resolvedReferenceLayer ? { resolvedReferenceLayer } : {}),
                  note: '提示词或候选锚图不能擅自重设计规范参考；未知结果仅查询原评审ID。此处尚未创建媒体生成任务，评审也不代表游戏画面验收。',
                },
                true,
              );
            }
            if (resolvedReferenceLayer) {
              const anchor = review.proof?.anchor;
              if (
                anchor?.assetId !== resolvedReferenceLayer.assetId ||
                (anchor.alphaCanvas?.sourceSha256 ?? anchor.transport.original.sha256) !== resolvedReferenceLayer.sha256
              ) throw Error('评审首帧与已核对的PNG图层字节不一致，未提交生成');
            }
            if (args.additionalReferenceAssetIds) {
              const images = [review.proof?.anchor, ...(review.proof?.additionalAnchors || [])];
              if (
                images.length !== imageIds.length ||
                images.some(
                  (image, index) =>
                    !image ||
                    image.assetId !== imageIds[index] ||
                    !/^[a-f0-9]{64}$/u.test(image.transport.original.sha256),
                )
              )
                throw Error('评审缺少按顺序绑定的多图原始哈希，未提交生成');
              referenceImageHashes = images.map((image) => image!.transport.original.sha256);
            }
            if (alphaAnchorCanvas) {
              const prepared = [review.proof?.anchor, ...(args.lastFrameAssetId ? [review.proof?.tailAnchor] : [])];
              const expected = [args.referenceAssetId, ...(args.lastFrameAssetId ? [args.lastFrameAssetId] : [])];
              videoAlphaAnchors = videoAlphaAnchorsSchema.parse({
                version: videoAlphaAnchorVersion,
                ratio: alphaAnchorCanvas,
                ...(alphaAnchorPaddingPercent === undefined ? {} : { paddingPercent: alphaAnchorPaddingPercent }),
                frames: prepared.map((frame, index) => {
                  if (!frame?.alphaCanvas || frame.assetId !== expected[index])
                    throw Error('评审缺少与本次首尾帧绑定的透明图层合成证据');
                  if ((frame.alphaCanvas.paddingPercent ?? defaultVideoAnchorPaddingPercent) !==
                    (alphaAnchorPaddingPercent ?? defaultVideoAnchorPaddingPercent))
                    throw Error('锚图实际送审留白与本次参数不一致');
                  const { sourceSha256, conditioningPixelSha256, sourceWidth, sourceHeight } = frame.alphaCanvas;
                  return { assetId: frame.assetId, sourceSha256, conditioningPixelSha256, sourceWidth, sourceHeight };
                }),
              });
            }
          }
          if (kind !== 'audio') await options.beforeSubmit?.({ kind, ...references });
          signal?.throwIfAborted();
          requestId = options.runId + ':' + id;
          const reservation = await reserveGeneration(kind, requestId, signal);
          release = reservation.release;
          const job = await call<GenerationJob>(
            '/api/generations',
            signal,
            {
              ...args,
              ...(content ? { profile: contentCreationTeam.id } : {}),
              ...(referenceImageHashes ? { referenceImageHashes } : {}),
              ...(videoAlphaAnchors ? { videoAlphaAnchors } : {}),
              ...(decomposing ? { layerDecomposition: true } : {}),
              kind,
              projectId: cloudProject,
              sessionId: options.sessionId,
              requestId,
            },
            {
              requestId,
              before: () => {
                reservation.submitting();
                attempted = true;
              },
              notStarted: (receipt) => {
                reservation.notStarted(receipt);
                attempted = false;
                onUpdate?.(
                  result({
                    status: 'waiting_capacity',
                    ...receipt,
                    note: '后端明确尚未创建此任务；按同一requestId等待，不占用未知提交记录。',
                  }),
                );
              },
            },
          );
          if (typeof job.id === 'string' && job.requestId === requestId)
            budget.acknowledge(requestId);
          options.report(job);
          return result({
            jobId: job.id,
            ...(content ? { requestId: job.requestId, model: job.model } : {}),
            status: job.status,
            ...(resolvedReferenceLayer ? { resolvedReferenceLayer } : {}),
            ...(videoAlphaAnchors ? { videoAlphaAnchors } : {}),
            ...(frame ? { referenceFrame: frame } : {}),
            note: '后端已保存同一任务；使用wait_media_job等待或get_media_job查看，勿重复创建。',
          });
        } catch (e) {
          return result(
            {
              error: e instanceof Error ? e.message : '生成提交未完成',
              outcome:
                attempted || (e instanceof GenerationIntentRecorded && e.uncertain)
                  ? 'unknown'
                  : 'not_submitted',
              ...(requestId ? { requestId } : {}),
              ...(e instanceof GenerationBudgetExceeded ? { code: 'MEDIA_BUDGET_EXCEEDED' } : {}),
              ...(e instanceof GenerationIntentRecorded
                ? { code: 'MEDIA_INTENT_ALREADY_RECORDED', unresolvedRequestIds: e.requestIds }
                : {}),
            },
            true,
          );
        } finally {
          releaseLayerSource?.();
          release();
        }
      },
    });
  }
  for (const wait of [false, true])
    tools.push({
      name: wait ? 'wait_media_job' : 'get_media_job',
      label: wait ? '等待同一媒体任务' : '查看媒体任务',
      description: content
        ? (wait ? '按 jobId 等待原媒体任务，最长120秒。超时可继续查询，勿重新生成。'
          : '按 jobId 或原 requestId 查询，省略两者列本会话任务。结果未知时核对原任务，支持恢复时传 reconcile:true。')
        : options.audioOnly
        ? (wait ? '按 jobId 等待原音频任务，最多120秒。停止等待不会取消或退费。'
          : '按 jobId 或原 requestId 核对音频任务，省略两者分页列出本会话任务。结果未知时先核对原任务，不要重提。')
        : wait
        ? '有界等待已有任务，最多120秒，不调用创建接口；停止等待不会取消或退费上游任务。返回真实阶段、图层和drawRect。unknown且已有缓存产物时reconcile:true仅恢复原任务入库，不重提上游。'
        : '读取已有媒体任务和图层。用jobId或原requestId精确查询，可用kind核对任务类型，placementViewport:{width,height}可取得每层drawRect=[x,y,width,height]。space为native-reference-frame时按同一原片阶段直接使用坐标；generation-canvas仅表示生成画布范围。提示词评审的promptReview.jobId属于感知任务，用get_perception_result。省略jobId和requestId分页列本会话或Goal的任务，默认8项，按nextCursor继续。任务完成与坐标只证明生成和几何，导入、显示与验收须另验。unknown或failed且recovery.available时可用reconcile:true恢复原任务入库，不重复创建。',
      parameters: Type.Object({
        jobId: wait ? Type.String() : Type.Optional(Type.String()),
        reconcile: Type.Optional(Type.Boolean()),
        placementViewport: Type.Optional(
          Type.Object(
            {
              width: Type.Integer({ minimum: 1, maximum: 8192 }),
              height: Type.Integer({ minimum: 1, maximum: 8192 }),
            },
            { additionalProperties: false },
          ),
        ),
        ...(!wait
          ? {
              cursor: Type.Optional(Type.String({ maxLength: 1024, description: '仅列表分页' })),
              requestId: Type.Optional(Type.String({ maxLength: 160 })),
              limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: '仅列表分页' })),
              kind: Type.Optional(
                options.audioOnly ? Type.Literal('audio') : Type.Union([Type.Literal('image'), Type.Literal('video'), Type.Literal('audio')]),
              ),
            }
          : {}),
        ...(wait ? { seconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 120 })) } : {}),
      }),
      execute: async (_, raw, signal) => {
        let lookup: { jobId: string } | { requestId: string } | undefined;
        let lookupPath: string | undefined;
        try {
          const args = z
            .object({
              jobId: z.uuid().optional(),
              requestId: z
                .string()
                .regex(/^[\w:-]{1,160}$/u)
                .optional(),
              reconcile: z.boolean().optional(),
              placementViewport: layerPlacementViewport.optional(),
              seconds: z.number().int().min(1).max(120).optional(),
              cursor: z.string().min(1).max(1024).optional(),
              limit: z.number().int().min(1).max(100).optional(),
              kind: z.enum(['image', 'video', 'audio']).optional(),
            })
            .strict()
            .parse(raw);
          if (options.audioOnly && args.kind && args.kind !== 'audio') throw Error('当前仅可查询音频任务');
          if (wait && args.requestId) throw Error('等待任务需要jobId，不能通过requestId重建任务');
          if (args.jobId && args.requestId) throw Error('jobId与requestId只能提供一个精确任务标识');
          if (!args.jobId && !args.requestId) {
            if (wait) throw Error('等待任务需要明确的jobId；先使用get_media_job空参数查询任务列表');
            if (args.reconcile) throw Error('核对原任务需要明确jobId，不能对未知任务批量重试');
            if (args.placementViewport) throw Error('绘制坐标需要精确的jobId或原requestId');
            if (!options.generationHistory && args.cursor)
              throw Error('当前后端只支持近期列表，不能将它视为完整历史；已知jobId仍可精确查询');
            const page = options.generationHistory
              ? await readGenerationHistoryPage({
                  projectId: cloudProject,
                  cursor: args.cursor,
                  kind: options.audioOnly ? 'audio' : args.kind,
                  limit: args.limit ?? 8,
                  get: (path, s) => call(path, s),
                  signal,
                })
              : undefined;
            const jobs = (page?.items || (await call<GenerationJob[]>('/api/generations', signal)))
              .filter(
                (job) =>
                  job.projectId === cloudProject &&
                  (!options.audioOnly || job.kind === 'audio') &&
                  (!args.kind || job.kind === args.kind) &&
                  (job.sessionId === options.sessionId || runs().has(job.requestId.split(':')[0])),
              )
              .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
            return result({
              source: 'existing-ark-generation-tasks',
              total: jobs.length,
              totalMeaning: 'visible_jobs_on_this_page',
              coverage: page ? 'goal-filtered-project-history-page' : 'recent-only',
              complete: page?.complete ?? false,
              nextCursor: page?.nextCursor ?? null,
              ...(page ? { snapshotRowid: page.snapshotRowid, observedAt: page.observedAt } : {}),
              jobs: jobs.slice(0, page ? 100 : 40).map((job) => ({
                jobId: job.id,
                kind: job.kind,
                name: job.name,
                status: job.status,
                ...(job.asset
                  ? { assetId: job.asset.id, sha256: job.asset.sha256, mime: job.asset.mime }
                  : {}),
                ...(job.layers ? { layerCount: job.layers.length } : {}),
                ...(job.recovery ? { recovery: job.recovery } : {}),
                error: job.error,
              })),
              note: 'jobId用于查询、等待和导入；assetId是资料引用。历史产物可能尚未导入、QA或显示；按原ID核对，列表读取不重新提交。',
            });
          }
          if (args.cursor || args.limit !== undefined)
            throw Error('单任务查询不接受cursor或limit');
          let job: GenerationJob;
          if (args.requestId) {
            if (!options.generationHistory)
              throw Error('当前后端不支持原requestId精确回读；保留未知结果，不重提');
            lookup = { requestId: args.requestId };
            lookupPath = '/api/generations/by-request/' + encodeURIComponent(args.requestId);
            job = await call<GenerationJob>(lookupPath, signal);
            if (
              job.requestId !== args.requestId ||
              (options.audioOnly && job.kind !== 'audio') ||
              job.projectId !== cloudProject ||
              (job.sessionId !== options.sessionId && !runs().has(job.requestId.split(':')[0]))
            )
              throw Error('原requestId回执不属于当前会话可追溯范围');
          } else {
            lookup = { jobId: args.jobId! };
            lookupPath = '/api/generations/' + encodeURIComponent(args.jobId!);
            job = await owned(args.jobId!, signal);
          }
          // A later wait/reconcile 404 is not the initial exact lookup failing.
          lookupPath = undefined;
          if (args.kind && args.kind !== job.kind)
            return result({
              code: 'MEDIA_JOB_KIND_MISMATCH',
              outcome: 'not_reconciled',
              error: `原任务类型为${job.kind}，查询指定了${args.kind}。请按实际类型查询原任务。`,
            }, true);
          if (args.reconcile && (job.status === 'unknown' || job.recovery?.available === true))
            job = await call<GenerationJob>(`/api/generations/${job.id}/reconcile`, signal, {});
          options.report(job);
          const end = Date.now() + (wait ? (args.seconds ?? 90) * 1000 : 0);
          while (
            wait &&
            Date.now() < end &&
            ['created', 'submitting', 'queued', 'running', 'ingesting'].includes(job.status)
          ) {
            signal?.throwIfAborted();
            job = await call<GenerationJob>(
              `/api/generations/${job.id}?wait=${Math.min(25000, Math.max(0, end - Date.now()))}`,
              signal,
            );
            options.report(job);
          }
          const placement = layerLayout(job, args.placementViewport);
          return result(
            {
              jobId: job.id,
              kind: job.kind,
              status: job.status,
              asset: job.asset,
              layers: job.layers,
              ...(placement ? { layerPlacement: placement } : {}),
              sourceReferenceAssetId: job.sourceReferenceAssetId,
              sourceReferenceSha256: job.sourceReferenceSha256,
              additionalReferences: job.additionalReferences,
              lastFrameAssetId: job.lastFrameAssetId,
              lastFrameSha256: job.lastFrameSha256,
              videoAlphaAnchors: job.videoAlphaAnchors,
              recovery: job.recovery,
              audioOutput: job.audioOutput,
              promptSha256: job.promptSha256,
              error: job.error,
              source: job.kind === 'audio' ? 'seed-audio-generation-task' : 'ark-generation-task',
            },
            ['failed', 'unknown'].includes(job.status),
          );
        } catch (e) {
          const recovery = lookup && lookupPath && !signal?.aborted &&
            e instanceof MediaHttpError && e.status === 404 && e.getPath === lookupPath &&
            options.allowed.includes('get_media_job');
          return result(
            {
              error: e instanceof Error ? e.message : '任务查询未完成',
              outcome: 'unknown',
              ...(recovery ? {
                code: 'MEDIA_JOB_LOOKUP_NOT_FOUND',
                lookup: { ...lookup, httpStatus: 404 },
                recovery: {
                  protocol: 'media-job-lookup-recovery-v1',
                  originalReceipt: {
                    tool: 'get_media_job',
                    parametersFrom: options.generationHistory
                      ? 'original_jobId_or_requestId' : 'original_jobId',
                    source: 'original_submission_receipt_or_authenticated_submission_inbox',
                  },
                  history: { tool: 'get_media_job', parameters: {} },
                  historyCoverage: options.generationHistory
                    ? 'goal-filtered-project-history-page' : 'recent-only',
                  resubmit: false,
                  note: '本次精确标识查询返回404，原生成结果仍未知。先从原提交回执或已认证提交收件箱取原jobId' +
                    (options.generationHistory ? '或requestId' : '') +
                    '精确回读；没有原标识时读取本会话/Goal历史，按nextCursor继续。空页或近期列表不证明原任务未创建。不要猜ID、重提生成或对错误IDreconcile。',
                },
              } : {}),
            },
            true,
          );
        }
      },
    });
  tools.push({
    name: 'import_generated_asset',
    label: '将生成素材导入项目',
    executionMode: 'sequential',
    description: content
      ? '将本会话已完成的图片、视频或语音按哈希校验导入项目相对路径，需要写入权限，不覆盖不同内容。'
      : options.audioOnly
      ? '将本会话已完成的音频任务按字节校验导入项目相对路径，需写入权限，不覆盖不同内容。'
      : '把当前Goal已完成任务的素材按字节校验导入项目相对路径。分层用layerZIndex选指定层。layer.placement.drawRect给出实际目标画布的[x,y,width,height]，用同一素材路径和矩形接入同阶段场景。不同画布用get_media_job传placementViewport。layer.size仅是图层像素尺寸，局部图层不要拉伸铺满。角色动画共用固定pivot。需要目录写授权，不覆盖不同既有内容。',
    parameters: Type.Object({
      jobId: Type.String(),
      path: Type.String({ maxLength: 400 }),
      layerZIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
      expectedSha256: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
    }),
    execute: async (_, raw, signal) => {
      try {
        const args = z
          .object({
            jobId: z.uuid(),
            path: z.string().min(1).max(400),
            layerZIndex: z.number().int().min(0).max(16).optional(),
            expectedSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
          })
          .strict()
          .parse(raw);
        const job = await owned(args.jobId, signal);
        if (job.status !== 'completed' || !job.asset) throw Error('生成产物尚未完成');
        const layer =
          args.layerZIndex !== undefined
            ? job.layers?.find((l) => l.zIndex === args.layerZIndex)
            : undefined;
        if (args.layerZIndex !== undefined && !layer)
          throw Error('任务中不存在该zIndex图层；先回读实际layers列表');
        const asset = layer?.asset || job.asset;
        if (args.expectedSha256 && asset.sha256 !== args.expectedSha256)
          throw Error('素材回执与预期 SHA 不符，未下载或导入。');
        const layout = layer && layerLayout(job);
        const placement = layout && layout.rows.find((row) => row.zIndex === layer?.zIndex);
        const response = await fetch(options.apiUrl + `/api/assets/${asset.id}/download`, {
          headers: { authorization: `Bearer ${options.token}` },
          signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)]),
          redirect: 'error',
        });
        if (!response.ok || !response.body) throw Error('生成素材下载未完成');
        const reader = response.body.getReader();
        let length = 0;
        const chunks: Uint8Array[] = [];
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            length += next.value.byteLength;
            if (length > projectAssetImportMaxBytes) throw Error('生成素材超出20MB导入上限');
            chunks.push(next.value);
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const bytes = Buffer.concat(chunks);
        if (
          bytes.length !== asset.size ||
          createHash('sha256').update(bytes).digest('hex') !== asset.sha256
        )
          throw Error('生成素材与已记录字节不一致');
        const imported = await options.executor.file<Record<string, unknown>>(
          options.root,
          true,
          'import_asset',
          {
            path: args.path,
            base64: bytes.toString('base64'),
            mime: asset.mime,
            sha256: asset.sha256,
          },
          signal,
        );
        return result({
          ...imported,
          jobId: job.id,
          assetId: asset.id,
          sourceKind: layer ? 'model-generated-layer' : `model-generated-${job.kind}`,
          sourceReferenceAssetId: job.sourceReferenceAssetId,
          sourceReferenceSha256: job.sourceReferenceSha256,
          additionalReferences: job.additionalReferences,
          lastFrameAssetId: job.lastFrameAssetId,
          lastFrameSha256: job.lastFrameSha256,
          videoAlphaAnchors: job.videoAlphaAnchors,
          originalReference: false,
          referenceUse: content
            ? '核对导入素材的实际画面或声音及时长，再按分镜合成并验证成片。'
            : job.kind === 'audio'
              ? '这是生成音轨。用同阶段原录屏采样和当前试玩的实际音频核对。'
              : job.kind === 'video'
                ? '要做透明角色演出，用本次导入路径调用prepare_game_asset，kind为ultimate_video。检查实际Alpha、锚点及相邻动作帧后，再接入游戏并对照原片试玩。'
                : '生成结果不能替代原视频帧作为Ground Truth；对比页原片一侧用import_reference_frame直接导入已选原视频帧。',
          ...(job.audioOutput ? { audioOutput: job.audioOutput } : {}),
          ...(layer
            ? {
                layer: {
                  zIndex: layer.zIndex,
                  size: layer.size,
                  baseSize: job.layers?.find((candidate) => candidate.zIndex === 0)?.size,
                  boundingBox: layer.boundingBox,
                  name: layer.name,
                  ...(layout && placement
                    ? {
                        placement: {
                          space: layout.space,
                          viewport: layout.viewport,
                          drawRect: placement.drawRect,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        });
      } catch (e) {
        return result({ error: e instanceof Error ? e.message : '素材导入未完成' }, true);
      }
    },
  });
  return tools.filter((t) => options.allowed.includes(t.name));
}
