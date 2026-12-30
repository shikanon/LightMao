import { contentCreationTeam, contentMedia } from '../../packages/shared/content-creation.ts';
import type { FastifyInstance } from 'fastify';
import { randomUUID, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readFile, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { setTimeout as delay } from 'node:timers/promises';
import type { Store } from '../../packages/shared/store.ts';
import {
  now,
  type Asset,
  type GenerationJob,
  type GenerationKind,
  type User,
  type Usage,
} from '../../packages/shared/types.ts';
import type { AssetService } from './assets.ts';
import { safeAsset } from './assets.ts';
import { boundedJson } from './decisions.ts';
import { decodePng, encodePng } from '../../packages/shared/rgba-png.ts';
import {
  prepareVideoAlphaAnchor,
  videoAlphaAnchorsSchema,
} from '../../packages/shared/video-alpha-anchor.ts';
import { imageSize, layerImageSize } from '../../packages/shared/image-size.ts';
import type { GenerationHistoryPage } from '../../packages/shared/generation-history.ts';
import { providerFailureSummary } from '../../packages/shared/provider-error.ts';
import { inspectPcm16Wav } from '../../packages/shared/wav.ts';
import {
  seedAudioModel,
  seedAudioMaxBytes,
  seedAudioReferenceLimit,
  submitSeedAudio,
} from './seed-audio.ts';
import {
  layerModels,
  layerResponseSchema,
  generationImageDimensions,
  validateGenerationLayer,
  isLayerBackgroundMetadataFailure,
} from '../../packages/shared/generation-layers.ts';
import {
  additionalImageReferenceIds,
  maxAdditionalImageReferences,
  maxImageReferenceBatchBytes,
  maxImageReferenceBytes,
} from '../../packages/shared/generation-references.ts';

const fail = (statusCode: number, message: string): never => {
  throw Object.assign(new Error(message), { statusCode });
};
/** Only raised before a generation row or upstream submission exists. */
export class GenerationNotStarted extends Error {
  readonly statusCode = 429;
  readonly submission = 'not_started' as const;
  constructor(
    readonly code: 'MEDIA_CAPACITY_WAIT' | 'MEDIA_RATE_WAIT',
    readonly requestId: string,
    readonly retryAfterMs: number,
    message: string,
  ) {
    super(message);
  }
}
export const generationInput = z
  .object({
    requestId: z.string().regex(/^[\w:-]{1,160}$/),
    kind: z.enum(['image', 'video', 'audio']),
    profile: z.literal(contentCreationTeam.id).optional(),
    generateAudio: z.boolean().optional(),
    projectId: z.uuid(),
    sessionId: z.uuid(),
    name: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(6000),
    referenceAssetId: z.uuid().optional(),
    additionalReferenceAssetIds: additionalImageReferenceIds.optional(),
    referenceImageHashes: z
      .array(z.string().regex(/^[a-f0-9]{64}$/u))
      .min(2)
      .max(1 + maxAdditionalImageReferences)
      .optional(),
    lastFrameAssetId: z.uuid().optional(),
    videoAlphaAnchors: videoAlphaAnchorsSchema.optional(),
    layerDecomposition: z.boolean().optional(),
    background: z.enum(['transparent', 'opaque']).optional(),
    // Parse both formats before looking up existing request receipts. New jobs validate by mode.
    size: imageSize.or(layerImageSize).optional(),
    duration: z.number().int().min(4).max(30).optional(),
    ratio: z.enum(['16:9', '9:16', '1:1']).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    const content = input.profile === contentCreationTeam.id;
    if (input.duration && input.duration > 12 && (!content || input.kind !== 'video'))
      ctx.addIssue({ code: 'custom', message: '仅内容创作视频支持超过12秒的镜头' });
    if (input.generateAudio !== undefined && (!content || input.kind !== 'video'))
      ctx.addIssue({ code: 'custom', message: '同步声音仅用于内容创作视频' });
    if (content && (input.layerDecomposition || input.videoAlphaAnchors))
      ctx.addIssue({ code: 'custom', message: '内容创作不接受分层与透明动画锚图' });
    const extras = input.additionalReferenceAssetIds;
    if (
      extras &&
      (input.kind !== 'image' ||
        !input.referenceAssetId ||
        extras.includes(input.referenceAssetId) ||
        input.layerDecomposition ||
        (!content && input.background === 'transparent'))
    )
      ctx.addIssue({ code: 'custom', message: '多图参考需要不同的首图和附加图片，仅用于常规生图' });
    if (
      input.referenceImageHashes &&
      (!extras || input.referenceImageHashes.length !== 1 + extras.length)
    )
      ctx.addIssue({ code: 'custom', message: '评审图片哈希须按输入顺序覆盖每张参考图' });
    if (input.lastFrameAssetId && (input.kind !== 'video' || !input.referenceAssetId))
      ctx.addIssue({ code: 'custom', message: '视频尾帧需要同时提供已选首帧' });
    if (input.videoAlphaAnchors) {
      const { frames, ratio } = input.videoAlphaAnchors;
      const [first, last] = frames;
      if (input.kind !== 'video' || !first || first.assetId !== input.referenceAssetId ||
        last?.assetId !== input.lastFrameAssetId || (input.ratio && input.ratio !== ratio) ||
        (last && (last.sourceWidth !== first.sourceWidth || last.sourceHeight !== first.sourceHeight)))
        ctx.addIssue({ code: 'custom', message: '透明锚图证据须绑定本次视频首尾帧与同一源画布' });
    }
    if (input.kind !== 'image' && (input.background !== undefined || input.size !== undefined))
      ctx.addIssue({ code: 'custom', message: 'background/size仅用于图片生成' });
    if (input.kind === 'audio') {
      if (input.prompt.length > 3000 || input.duration !== undefined || input.ratio !== undefined)
        ctx.addIssue({ code: 'custom', message: '音频提示词最多3000字符，用自然语言描述声音时长' });
      if (input.referenceAssetId && !input.prompt.includes('@音频1'))
        ctx.addIssue({ code: 'custom', message: '使用参考WAV时请在提示词中引用@音频1' });
    }
    if (input.layerDecomposition !== undefined && input.kind !== 'image')
      ctx.addIssue({ code: 'custom', message: '图层拆分仅用于图片' });
    if (input.layerDecomposition && (!input.referenceAssetId || input.background !== undefined))
      ctx.addIssue({
        code: 'custom',
        message: '图层拆分需要单张参考图片，不能搭配background或透明模板',
      });
  })
  // Preserve the normalized legacy input and its idempotency hash.
  .transform(({ duration, ratio, ...input }) => ({
    ...input,
    duration: duration ?? 4,
    ratio: ratio ?? ('16:9' as const),
  }));
type GenerationInput = z.infer<typeof generationInput>;
function generationSizeError(input: Pick<GenerationInput, 'size' | 'layerDecomposition'>) {
  if (input.size === undefined) return;
  const size = (input.layerDecomposition ? layerImageSize : imageSize).safeParse(input.size);
  if (!size.success) return size.error.issues[0].message;
}
type CachedLayer = {
  zIndex: number;
  assetId: string;
  resultPath?: string;
  resultSha256?: string;
  resultMime?: string;
  bytes?: number;
  uploadAttempted?: boolean;
};
type Job = GenerationJob & {
  ownerId: string;
  input: GenerationInput;
  inputHash: string;
  assetId: string;
  resultPath?: string;
  resultSha256?: string;
  resultMime?: string;
  sourceUrl?: string;
  arkAudio?: { originalDurationSeconds: number; finalDurationMs?: number };
  pollAfter?: number;
  layerResponse?: unknown;
  layerResponseSha256?: string;
  layerResults?: CachedLayer[];
  firstProviderError?: string;
  layerRecoveryIntentId?: string;
};
type LayerRecoveryIntent = {
  id: string;
  ownerId: string;
  jobId: string;
  projectId: string;
  sessionId: string;
  requestId: string;
  kind: 'layer-background-metadata-v1';
  original: Job;
  originalErrorSha256: string;
  responseSha256: string;
  originalUsage: string;
  originalUsageSha256: string;
  at: string;
  sha256: string;
};
type LayerRecoveryResult = {
  id: string;
  intentId: string;
  intentSha256: string;
  jobId: string;
  responseSha256: string;
  sequence: number;
  state: 'completed' | 'unknown' | 'failed';
  error?: string;
  at: string;
  sha256: string;
};
const layerRecoveryIntentKind = 'generation-layer-recovery-intent',
  layerRecoveryResultKind = 'generation-layer-recovery-result';
export interface GenerationOptions {
  accounting?: import('./billing.ts').BillingService;
  arkKey?: string;
  generationKey?: (kind: GenerationKind) => string | undefined;
  arkBase?: string;
  voiceKey?: string;
  voiceEndpoint?: string;
  imageModelId?: string;
  videoModelId?: string;
  dataDir: string;
  pollMs?: number;
  authorize?: (owner: string, kind: GenerationKind) => void;
}
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const view = ({
  ownerId: _,
  input: __,
  inputHash: ___,
  assetId: ____,
  resultPath: _p,
  resultSha256: _h,
  resultMime: _m,
  sourceUrl: _s,
  arkAudio: _audio,
  pollAfter: _a,
  layerResponse: _r,
  layerResponseSha256: _rs,
  layerResults: _lr,
  firstProviderError: _pe,
  layerRecoveryIntentId: _ri,
  recovery: _recovery,
  promptSha256: _prompt,
  ...job
}: Job): GenerationJob => ({
  ...job,
  ...(typeof __?.prompt === 'string' ? { promptSha256: hash(__.prompt) } : {}),
  ...(__?.videoAlphaAnchors ? { videoAlphaAnchors: __.videoAlphaAnchors } : {}),
});
const pending = new Set<GenerationJob['status']>([
  'created',
  'submitting',
  'queued',
  'running',
  'ingesting',
]);
const arkWavMaxBytes = 360 * 24000 * 4 + 65536;
function mediaType(data: Buffer, kind: GenerationKind, model: string) {
  if (kind === 'audio') {
    const ark = model === contentMedia.audio.modelId;
    inspectPcm16Wav(data, ark ? arkWavMaxBytes : seedAudioMaxBytes, ark ? 360.25 : 120.25);
    return 'audio/wav';
  }
  if (
    kind === 'image' &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return 'image/png';
  if (kind === 'image' && data[0] === 255 && data[1] === 216 && data[2] === 255)
    return 'image/jpeg';
  if (kind === 'video' && data.length > 12 && data.toString('ascii', 4, 8) === 'ftyp')
    return 'video/mp4';
  throw Error('生成产物的媒体类型与请求不符');
}
async function boundedBytes(response: Response, limit: number) {
  if (!response.ok || !response.body) throw Error('产物下载未完成');
  if (Number(response.headers.get('content-length')) > limit)
    throw Error('产物超过资料空间单文件限制');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > limit) throw Error('产物超过资料空间单文件限制');
      chunks.push(next.value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export class GenerationService {
  private active = new Map<string, Promise<void>>();
  private controllers = new Set<AbortController>();
  private closing = false;
  private timer: ReturnType<typeof setInterval>;
  private readonly historyKey: Buffer;
  constructor(
    private store: Store,
    private assets: AssetService,
    private options: GenerationOptions,
  ) {
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS immutable_generation_layer_recovery_update
      BEFORE UPDATE ON records WHEN OLD.kind IN ('generation-layer-recovery-intent','generation-layer-recovery-result')
      BEGIN SELECT RAISE(ABORT,'immutable generation layer recovery'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_generation_layer_recovery_delete
      BEFORE DELETE ON records WHEN OLD.kind IN ('generation-layer-recovery-intent','generation-layer-recovery-result')
      BEGIN SELECT RAISE(ABORT,'immutable generation layer recovery'); END;
      CREATE INDEX IF NOT EXISTS generation_layer_source
      ON records(owner, json_extract(data,'$.projectId'), json_extract(data,'$.sourceReferenceSha256'))
      WHERE kind='generation' AND json_extract(data,'$.input.layerDecomposition')=1;
    `);
    // Initialized once, never by a history GET. Stable across restarts and kept
    // out of public config/job responses; callers cannot forge rowid ceilings.
    const historyKeyPath = join(options.dataDir, 'generation-history-cursor.key');
    try {
      writeFileSync(historyKeyPath, randomBytes(32), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    // Windows uses the data directory's ACL and does not support O_NOFOLLOW.
    const windows = process.platform === 'win32';
    if (windows && !lstatSync(historyKeyPath).isFile()) fail(503, '媒体历史游标密钥文件无效');
    const historyKeyFile = openSync(historyKeyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(historyKeyFile);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 32 || (!windows && stat.mode & 0o077))
        fail(503, '媒体历史游标密钥文件无效');
      this.historyKey = readFileSync(historyKeyFile);
      if (this.historyKey.length !== 32) fail(503, '媒体历史游标密钥文件不完整');
    } finally {
      closeSync(historyKeyFile);
    }
    for (const kind of ['image', 'video'] as const)
      if (!store.get('config', kind + '-model'))
        store.put('config', 'system', {
          id: kind + '-model',
          enabled: true,
          modelId:
            kind === 'image'
              ? options.imageModelId || 'doubao-seedream-5-0-pro-260628'
              : options.videoModelId || 'doubao-seedance-2-5-260628',
        });
    for (const job of store.list<Job>('generation')) {
      if (job.status === 'submitting')
        this.save({
          ...job,
          status: 'unknown',
          error: '服务在提交期间中断，未自动重新创建收费任务。',
        });
      if (job.status === 'ingesting')
        this.save({ ...job, status: 'unknown', error: '产物入库期间中断，请核对同一上传意图。' });
    }
    this.timer = setInterval(() => this.tick(), options.pollMs ?? 2500);
    this.timer.unref();
  }
  private save(job: Job) {
    return this.store.put('generation', job.ownerId, { ...job, updatedAt: now() });
  }
  private completedUsage(job: Job) {
    const row = this.store.db
      .prepare("SELECT data FROM records WHERE kind='usage' AND id=? AND owner='system'")
      .get(job.id) as { data: string } | undefined;
    if (!row) throw Error('原分层用量记录缺失');
    const usage = JSON.parse(row.data) as Usage;
    if (
      usage.id !== job.id ||
      usage.userId !== job.ownerId ||
      usage.model !== job.model ||
      usage.capability !== 'image' ||
      usage.status !== 'completed'
    )
      throw Error('原分层付费用量尚未完整确认');
    return row.data;
  }
  private compatibleLayerFailure(job: Job) {
    if (
      job.kind !== 'image' ||
      !job.input?.layerDecomposition ||
      !layerModels.has(job.model) ||
      job.status !== 'failed' ||
      hash(JSON.stringify(job.input)) !== job.inputHash ||
      typeof job.error !== 'string' ||
      job.layerResults?.length ||
      !job.layerResponseSha256 ||
      hash(JSON.stringify(job.layerResponse)) !== job.layerResponseSha256 ||
      !isLayerBackgroundMetadataFailure(job.layerResponse, job.error)
    )
      return false;
    try {
      const parsed = layerResponseSchema.parse(job.layerResponse);
      if (parsed.model && parsed.model !== job.model) return false;
      this.completedUsage(job);
      for (const layer of parsed.data) {
        if (layer.url) this.checkedDownloadUrl(layer.url);
        else {
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(layer.b64_json!)) return false;
          const bytes = Buffer.from(layer.b64_json!, 'base64');
          if (bytes.length > this.assets.fileLimitBytes) return false;
          validateGenerationLayer(bytes, layer);
        }
      }
      return true;
    } catch {
      return false;
    }
  }
  private recoveryIntent(job: Job) {
    const id = job.layerRecoveryIntentId || `${job.id}:layer-background-v1`,
      intent = this.store.get<LayerRecoveryIntent>(layerRecoveryIntentKind, id, job.ownerId);
    if (!intent) {
      if (job.layerRecoveryIntentId) throw Error('原分层恢复意图缺失');
      return;
    }
    const { sha256, ...body } = intent;
    if (
      hash(JSON.stringify(body)) !== sha256 ||
      intent.kind !== 'layer-background-metadata-v1' ||
      intent.id !== `${job.id}:layer-background-v1` ||
      intent.ownerId !== job.ownerId ||
      intent.jobId !== job.id ||
      intent.projectId !== job.projectId ||
      intent.sessionId !== job.sessionId ||
      intent.requestId !== job.requestId ||
      intent.original.id !== job.id ||
      intent.original.ownerId !== job.ownerId ||
      intent.original.projectId !== job.projectId ||
      intent.original.sessionId !== job.sessionId ||
      intent.original.requestId !== job.requestId ||
      hash(JSON.stringify(job.input)) !== job.inputHash ||
      intent.original.inputHash !== job.inputHash ||
      intent.original.sourceReferenceAssetId !== job.sourceReferenceAssetId ||
      intent.original.sourceReferenceSha256 !== job.sourceReferenceSha256 ||
      intent.responseSha256 !== job.layerResponseSha256 ||
      hash(JSON.stringify(job.layerResponse)) !== intent.responseSha256 ||
      hash(intent.original.error || '') !== intent.originalErrorSha256 ||
      hash(intent.originalUsage) !== intent.originalUsageSha256 ||
      hash(this.completedUsage(job)) !== intent.originalUsageSha256 ||
      !this.compatibleLayerFailure(intent.original)
    )
      throw Error('原分层恢复意图、响应或用量哈希不符');
    return intent;
  }
  private recoveryResults(job: Job, intent: LayerRecoveryIntent) {
    const results = this.store
      .list<LayerRecoveryResult>(layerRecoveryResultKind, job.ownerId)
      .filter((r) => r.intentId === intent.id)
      .sort((a, b) => a.sequence - b.sequence);
    for (const [index, result] of results.entries()) {
      const { sha256, ...body } = result;
      if (
        hash(JSON.stringify(body)) !== sha256 ||
        result.intentSha256 !== intent.sha256 ||
        result.jobId !== job.id ||
        result.responseSha256 !== intent.responseSha256 ||
        result.sequence !== index + 1 ||
        result.id !== `${intent.id}:result:${result.sequence}`
      )
        throw Error('原分层恢复结果链不完整');
    }
    return results;
  }
  private present(job: Job): GenerationJob {
    const publicJob = view(job);
    try {
      const intent = this.recoveryIntent(job);
      if (intent) {
        const result = this.recoveryResults(job, intent).at(-1),
          state =
            job.status === 'completed'
              ? 'completed'
              : job.status === 'ingesting'
                ? 'ingesting'
                : job.status === 'unknown'
                  ? 'unknown'
                  : 'failed';
        return {
          ...publicJob,
          recovery: {
            kind: intent.kind,
            state,
            available:
              (job.status === 'unknown' && result?.state !== 'failed') ||
              (job.status === 'failed' && !result && this.compatibleLayerFailure(job)),
            responseSha256: intent.responseSha256,
            originalErrorSha256: intent.originalErrorSha256,
            intentId: intent.id,
            ...(result ? { resultId: result.id } : {}),
            noNewGeneration: true,
          },
        };
      }
      if (this.compatibleLayerFailure(job))
        return {
          ...publicJob,
          recovery: {
            kind: 'layer-background-metadata-v1',
            state: 'available',
            available: true,
            responseSha256: job.layerResponseSha256!,
            originalErrorSha256: hash(job.error!),
            noNewGeneration: true,
          },
        };
    } catch {
      // A damaged recovery proof never grants a retry; the original record remains inspectable.
    }
    return publicJob;
  }
  private startLayerRecovery(job: Job) {
    const existing = this.recoveryIntent(job);
    if (existing) return existing;
    if (!this.compatibleLayerFailure(job))
      throw Error('原失败不是可核验的background元数据兼容问题');
    const originalUsage = this.completedUsage(job),
      body = {
        id: `${job.id}:layer-background-v1`,
        ownerId: job.ownerId,
        jobId: job.id,
        projectId: job.projectId,
        sessionId: job.sessionId,
        requestId: job.requestId,
        kind: 'layer-background-metadata-v1' as const,
        original: job,
        originalErrorSha256: hash(job.error!),
        responseSha256: job.layerResponseSha256!,
        originalUsage,
        originalUsageSha256: hash(originalUsage),
        at: now(),
      };
    return this.store.put(layerRecoveryIntentKind, job.ownerId, {
      ...body,
      sha256: hash(JSON.stringify(body)),
    });
  }
  /** Ingest an already paid response. This path never calls work/create/provider POST
   * or writes the original completed usage, including its duration and billing. */
  private async recoverLayerIngest(initial: Job) {
    const intent = this.recoveryIntent(initial);
    if (!intent) throw Error('原分层恢复意图缺失');
    const prior = this.recoveryResults(initial, intent);
    if (prior.at(-1)?.state === 'failed') throw Error('原图层已确认无效，不自动恢复');
    const controller = new AbortController(),
      timeout = setTimeout(() => controller.abort(), 180000);
    timeout.unref();
    this.controllers.add(controller);
    let state: LayerRecoveryResult['state'] = 'unknown',
      error: string | undefined;
    try {
      await this.layered(this.owned(initial.ownerId, initial.id), controller);
      state = 'completed';
    } catch (e) {
      state = (e as { knownOutput?: boolean }).knownOutput ? 'failed' : 'unknown';
      error = e instanceof Error ? e.message.slice(0, 1600) : '原分层入库未确认';
      const job = this.owned(initial.ownerId, initial.id);
      this.save({ ...job, status: state, error });
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(controller);
      const body = {
        id: `${intent.id}:result:${prior.length + 1}`,
        intentId: intent.id,
        intentSha256: intent.sha256,
        jobId: initial.id,
        responseSha256: intent.responseSha256,
        sequence: prior.length + 1,
        state,
        ...(error ? { error } : {}),
        at: now(),
      };
      this.store.put(layerRecoveryResultKind, initial.ownerId, {
        ...body,
        sha256: hash(JSON.stringify(body)),
      });
    }
  }
  info() {
    return Object.fromEntries(
      (['image', 'video', 'audio'] as const).map((kind) => {
        const config = this.route(kind);
        return [
          kind,
          {
            alias: kind,
            modelId: config.modelId,
            enabled: config.enabled,
            configured: kind === 'audio' ? !!this.options.voiceKey : !!this.generationKey(kind),
          },
        ];
      }),
    );
  }
  contentAvailability() {
    const available = (kind: GenerationKind) =>
      this.route(kind, contentCreationTeam.id).enabled && !!this.generationKey(kind);
    return { video: available('video'), image: available('image'), audio: available('audio') };
  }
  private route(kind: GenerationKind, profile?: GenerationInput['profile']): {modelId: string; enabled: boolean} {
    if (profile === contentCreationTeam.id) {
      // The audio-model config controls understanding, not speech synthesis.
      return { modelId: contentMedia[kind].modelId, enabled: kind === 'audio' || this.route(kind).enabled };
    }
    if (kind === 'audio') return { modelId: seedAudioModel, enabled: !!this.options.voiceKey };
    return this.store.get<{ id: string; modelId: string; enabled: boolean }>(
      'config',
      kind + '-model',
    )!;
  }
  supportsMultipleImageReferences() {
    const config = this.route('image');
    // Both provisioned Seedream 5 Pro and Flash routes accept ordered image inputs.
    return config.enabled && layerModels.has(config.modelId);
  }
  get(owner: string, id: string) {
    return this.present(this.owned(owner, id));
  }
  private owned(owner: string, id: string) {
    return this.store.get<Job>('generation', id, owner) || fail(404, '生成任务不存在');
  }
  list(owner: string, session?: string) {
    return this.store
      .list<Job>('generation', owner)
      .filter((j) => !session || j.sessionId === session)
      .filter((j, i, all) => i >= all.length - 50 || !['completed', 'failed'].includes(j.status))
      .reverse()
      .map((job) => this.present(job));
  }
  /** Complete owner-scoped history, independently of the UI's recent list.
   * Pagination does not poll a provider, resubmit a request or infer acceptance. */
  history(owner: string, raw: unknown): GenerationHistoryPage {
    const input = z
      .object({
        projectId: z.uuid(),
        sessionId: z.uuid().optional(),
        kind: z.enum(['image', 'video', 'audio']).optional(),
        layerSourceSha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
        cursor: z.string().min(1).max(1024).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(40),
      })
      .strict()
      .parse(raw);
    const scope = hash(
      JSON.stringify([
        owner,
        input.projectId,
        input.sessionId || null,
        input.kind || null,
        ...(input.layerSourceSha256 ? [input.layerSourceSha256] : []),
      ]),
    );
    let snapshot = 0,
      before = Number.MAX_SAFE_INTEGER;
    if (input.cursor) {
      let parsed: unknown;
      try {
        const [body, signature, ...extra] = input.cursor.split('.');
        if (
          extra.length ||
          !/^[A-Za-z0-9_-]+$/u.test(body) ||
          !/^[a-f0-9]{64}$/u.test(signature || '') ||
          !timingSafeEqual(
            Buffer.from(signature, 'hex'),
            createHmac('sha256', this.historyKey).update(body).digest(),
          )
        )
          return fail(400, '媒体历史游标签名无效');
        parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      } catch {
        return fail(400, '媒体历史游标无效');
      }
      const cursor = z
        .object({
          version: z.literal(1),
          scope: z.string().regex(/^[a-f0-9]{64}$/),
          snapshot: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        })
        .strict()
        .safeParse(parsed);
      if (
        !cursor.success ||
        cursor.data.scope !== scope ||
        cursor.data.before > cursor.data.snapshot
      )
        return fail(400, '媒体历史游标不属于当前账号、项目或筛选条件');
      snapshot = cursor.data.snapshot;
      before = cursor.data.before;
    } else {
      snapshot = Number(
        (
          this.store.db
            .prepare(
              "SELECT COALESCE(MAX(rowid),0) AS n FROM records WHERE kind='generation' AND owner=?",
            )
            .get(owner) as { n: number }
        ).n,
      );
    }
    const where = [
      "kind='generation'",
      'owner=?',
      'rowid<=?',
      'rowid<?',
      "json_extract(data,'$.projectId')=?",
    ];
    const values: (string | number)[] = [owner, snapshot, before, input.projectId];
    if (input.sessionId) {
      where.push("json_extract(data,'$.sessionId')=?");
      values.push(input.sessionId);
    }
    if (input.kind) {
      where.push("json_extract(data,'$.kind')=?");
      values.push(input.kind);
    }
    if (input.layerSourceSha256) {
      where.push(
        "json_extract(data,'$.input.layerDecomposition')=1",
        "json_extract(data,'$.sourceReferenceSha256')=?",
      );
      values.push(input.layerSourceSha256);
    }
    const rows = this.store.db
      .prepare(
        'SELECT rowid,id,data FROM records WHERE ' +
          where.join(' AND ') +
          ' ORDER BY rowid DESC LIMIT ?',
      )
      .all(...values, input.limit + 1) as { rowid: number; id: string; data: string }[];
    const visible = rows.slice(0, input.limit),
      hasMore = rows.length > input.limit;
    const items = visible.map((row) => {
      const job = JSON.parse(row.data) as Job;
      if (job.id !== row.id || job.ownerId !== owner)
        return fail(409, '媒体历史任务身份与所属记录不一致');
      return this.present(job);
    });
    const cursorBody = hasMore
      ? Buffer.from(
          JSON.stringify({ version: 1, scope, snapshot, before: visible.at(-1)!.rowid }),
        ).toString('base64url')
      : null;
    return {
      protocol: 'generation-history-v1',
      items,
      nextCursor: cursorBody
        ? cursorBody + '.' + createHmac('sha256', this.historyKey).update(cursorBody).digest('hex')
        : null,
      complete: !hasMore,
      snapshotRowid: snapshot,
      observedAt: now(),
    };
  }
  byRequest(owner: string, requestId: string) {
    z.string()
      .regex(/^[\w:-]{1,160}$/)
      .parse(requestId);
    const row = this.store.db
      .prepare(
        "SELECT id,data FROM records WHERE kind='generation' AND owner=? AND json_extract(data,'$.requestId')=? LIMIT 2",
      )
      .all(owner, requestId) as { id: string; data: string }[];
    if (row.length !== 1)
      return fail(
        row.length ? 409 : 404,
        row.length ? '原媒体请求回执存在冲突' : '原媒体请求不存在',
      );
    const job = JSON.parse(row[0].data) as Job;
    if (job.id !== row[0].id || job.ownerId !== owner || job.requestId !== requestId)
      return fail(409, '原媒体请求回执身份不一致');
    return this.present(job);
  }
  create(owner: string, raw: unknown) {
    const input = generationInput.parse(raw),
      inputHash = hash(JSON.stringify(input));
    const existing = this.store
      .list<Job>('generation', owner)
      .find((j) => j.requestId === input.requestId);
    if (existing) {
      if (existing.inputHash !== inputHash) fail(409, '同一生成请求 ID 的内容已变化');
      return this.present(existing);
    }
    const sizeError = generationSizeError(input);
    if (sizeError) fail(400, sizeError);
    const uncertain = this.store
      .list<Job>('generation', owner)
      .find(
        (j) =>
          j.status === 'unknown' &&
          j.sessionId === input.sessionId &&
          j.kind === input.kind &&
          j.input.profile === input.profile &&
          (j.input.generateAudio ?? true) === (input.generateAudio ?? true) &&
          j.input.prompt === input.prompt &&
          j.input.referenceAssetId === input.referenceAssetId &&
          JSON.stringify(j.input.additionalReferenceAssetIds) ===
            JSON.stringify(input.additionalReferenceAssetIds) &&
          j.input.lastFrameAssetId === input.lastFrameAssetId &&
          JSON.stringify(j.input.videoAlphaAnchors) === JSON.stringify(input.videoAlphaAnchors) &&
          j.input.duration === input.duration &&
          j.input.ratio === input.ratio &&
          j.input.layerDecomposition === input.layerDecomposition,
      );
    if (uncertain) return this.present(uncertain);
    if (this.closing) fail(503, '生成服务正在退出');
    this.options.authorize?.(owner, input.kind);
    const config = this.route(input.kind, input.profile);
    if (!config.enabled || (input.kind === 'audio' && !input.profile ? !this.options.voiceKey : !this.generationKey(input.kind)))
      fail(503, '对应生成模型尚未配置或已停用');
    this.options.accounting?.begin(owner, config.modelId);
    if (input.layerDecomposition && !layerModels.has(config.modelId))
      fail(400, '当前配置的图片模型不支持Seedream图层拆分，未提交付费请求');
    if (input.additionalReferenceAssetIds && !input.profile && !this.supportsMultipleImageReferences())
      fail(400, '当前配置的图片模型不支持多图参考，未提交付费请求');
    const jobs = this.store.list<Job>('generation', owner);
    if (jobs.filter((j) => pending.has(j.status)).length >= 2)
      throw new GenerationNotStarted(
        'MEDIA_CAPACITY_WAIT',
        input.requestId,
        1000,
        '最多同时运行两个媒体生成任务；等待空闲席位，本请求尚未创建任务',
      );
    const recent = jobs.filter((j) => Date.now() - Date.parse(j.createdAt) < 60000);
    if (recent.length >= 10)
      throw new GenerationNotStarted(
        'MEDIA_RATE_WAIT',
        input.requestId,
        Math.min(
          60000,
          Math.max(
            50,
            60050 - (Date.now() - Math.min(...recent.map((j) => Date.parse(j.createdAt)))),
          ),
        ),
        '媒体生成请求正在等待下一时隙，本请求尚未创建任务',
      );
    const { usedBytes, reservedBytes } = this.assets.usage(owner);
    if (usedBytes + reservedBytes >= this.assets.quotaBytes)
      fail(413, reservedBytes ? '资料空间已满，请先核对待确认的上传或整理空间' : '资料空间已满，请先整理空间');
    let layerSourceSha256: string | undefined;
    if (input.referenceAssetId) {
      const asset = this.assets.get(owner, input.referenceAssetId);
      if (input.kind === 'audio') {
        if (
          asset.mime !== 'audio/wav' ||
          asset.size > seedAudioReferenceLimit ||
          (asset.projectId && asset.projectId !== input.projectId)
        )
          fail(400, '音频参考须为当前项目选定的10MB内WAV');
      } else if (
        !['image/png', 'image/jpeg', 'image/webp'].includes(asset.mime) ||
        asset.size > (input.layerDecomposition ? 20 : 8) * 1024 * 1024 ||
        (input.layerDecomposition && !['image/png', 'image/jpeg'].includes(asset.mime))
      )
        fail(400, '参考资料必须是8MB内PNG/JPEG/WebP图片');
      if (input.layerDecomposition) layerSourceSha256 = asset.sha256;
    }
    if (input.videoAlphaAnchors) {
      for (const frame of input.videoAlphaAnchors.frames) {
        const asset = this.assets.get(owner, frame.assetId);
        if (asset.mime !== 'image/png' || asset.size > 8 * 1024 * 1024 ||
          asset.sha256 !== frame.sourceSha256 || (asset.projectId && asset.projectId !== input.projectId))
          fail(409, '透明锚图与送审PNG的来源或哈希不符');
      }
    }
    if (input.lastFrameAssetId)
      for (const id of [input.referenceAssetId!, input.lastFrameAssetId]) {
        const frame = this.assets.get(owner, id);
        if (
          !['image/png', 'image/jpeg'].includes(frame.mime) ||
          frame.size > 8 * 1024 * 1024 ||
          (frame.projectId && frame.projectId !== input.projectId)
        )
          fail(400, '首尾帧须为当前项目已选的8MB内PNG或JPEG');
      }
    const imageReferences =
      input.additionalReferenceAssetIds &&
      [input.referenceAssetId!, ...input.additionalReferenceAssetIds].map((id, index) => {
        const asset = this.assets.get(owner, id);
        if (
          !['image/png', 'image/jpeg'].includes(asset.mime) ||
          asset.size > maxImageReferenceBytes ||
          (asset.projectId && asset.projectId !== input.projectId)
        )
          fail(400, '多图参考须为当前项目已选的8MiB内PNG或JPEG');
        if (input.referenceImageHashes && input.referenceImageHashes[index] !== asset.sha256)
          fail(409, '参考图与生成前评审的字节哈希不符');
        return asset;
      });
    if (
      imageReferences &&
      imageReferences.reduce((bytes, asset) => bytes + asset.size, 0) > maxImageReferenceBatchBytes
    )
      fail(413, '多图参考原始字节总量超过16MiB');
    if (
      imageReferences &&
      new Set(imageReferences.map((asset) => asset.sha256)).size !== imageReferences.length
    )
      fail(400, '多图参考须使用不同的图像内容');
    const job = this.save({
      id: randomUUID(),
      ownerId: owner,
      projectId: input.projectId,
      sessionId: input.sessionId,
      kind: input.kind,
      name: input.name,
      model: config.modelId,
      status: 'created',
      createdAt: now(),
      updatedAt: now(),
      requestId: input.requestId,
      input,
      inputHash,
      assetId: randomUUID(),
      ...(input.referenceAssetId ? { sourceReferenceAssetId: input.referenceAssetId } : {}),
      ...(layerSourceSha256 ? { sourceReferenceSha256: layerSourceSha256 } : {}),
      ...(imageReferences
        ? {
            sourceReferenceSha256: imageReferences[0].sha256,
            additionalReferences: imageReferences
              .slice(1)
              .map(({ id, sha256 }) => ({ assetId: id, sha256 })),
          }
        : {}),
      ...(input.lastFrameAssetId ? { lastFrameAssetId: input.lastFrameAssetId } : {}),
    });
    queueMicrotask(() => this.tick());
    return this.present(job);
  }
  private generationKey(kind: GenerationKind) {
    return this.options.generationKey ? this.options.generationKey(kind) : this.options.arkKey;
  }
  private endpoint(path: string) {
    return `${(this.options.arkBase || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '')}/${path}`;
  }
  private async request(kind: GenerationKind, path: string, body: unknown, controller: AbortController) {
    const key = this.generationKey(kind);
    if (!key) throw Error('官方生成服务密钥尚未配置');
    const response = await fetch(this.endpoint(path), {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      let payload: unknown,
        omitted = false;
      try {
        payload = await boundedJson(response, 16 * 1024);
      } catch {
        omitted = true; // Includes truncated, non-JSON and cancelled bodies; never echo raw bytes.
      }
      const providerError = providerFailureSummary(
        response.status,
        payload,
        response.headers,
        [key],
        omitted,
      );
      throw Object.assign(Error('方舟生成请求被拒绝：' + providerError), {
        upstreamStatus: response.status,
        providerError,
        submissionUncertain:
          body !== undefined && (response.status >= 500 || response.status === 408),
      });
    }
    return boundedJson(response, 30 * 1024 * 1024);
  }
  private async readReference(owner: string, id: string) {
    const asset = this.assets.get(owner, id);
    const bytes = await this.assets.read(asset);
    if (hash(bytes) !== asset.sha256 || bytes.length !== asset.size)
      throw Error('参考资料哈希或长度不符');
    return { asset, bytes };
  }
  // A reference may be trashed or replaced while other frames are loading.
  // Check the complete set synchronously immediately before the provider POST.
  private checkReferences(job: Job) {
    const check = (id?: string, expectedHash?: string) => {
      if (!id) return;
      const current = this.store.get<Asset>('asset', id, job.ownerId);
      if (!current || current.deletedAt || current.sha256 !== expectedHash)
        throw Object.assign(Error('云端参考附件已移除或版本已变化，请恢复或重新选择，未提交生成'), {
          preSubmit: true,
        });
    };
    check(job.input.referenceAssetId, job.sourceReferenceSha256);
    check(job.input.lastFrameAssetId, job.lastFrameSha256);
    for (const ref of job.additionalReferences ?? []) check(ref.assetId, ref.sha256);
  }
  private async multipleImageReferences(job: Job) {
    const frames: string[] = [];
    try {
      const ids = [job.input.referenceAssetId!, ...job.input.additionalReferenceAssetIds!];
      const hashes = [
        job.sourceReferenceSha256,
        ...(job.additionalReferences || []).map((entry) => entry.sha256),
      ];
      if (
        hashes.length !== ids.length ||
        job.additionalReferences?.some((entry, index) => entry.assetId !== ids[index + 1])
      )
        throw Error('多图参考任务缺少原始字节绑定');
      for (const [index, id] of ids.entries()) {
        const { asset, bytes } = await this.readReference(job.ownerId, id);
        const { width, height, mime } = generationImageDimensions(bytes);
        if (
          asset.sha256 !== hashes[index] ||
          (asset.projectId && asset.projectId !== job.projectId) ||
          mime !== asset.mime ||
          Math.min(width, height) <= 14 ||
          width * height > 6000 * 6000 ||
          width / height < 1 / 16 ||
          width / height > 16
        )
          throw Error('多图参考实际字节、格式或尺寸与任务绑定不符');
        frames.push(`data:${mime};base64,${bytes.toString('base64')}`);
      }
      return frames;
    } catch (error) {
      throw Object.assign(
        Error(error instanceof Error ? error.message : '多图参考未通过实际字节核验'),
        { preSubmit: true },
      );
    }
  }
  private async reference(job: Job, last = false) {
    const id = last ? job.input.lastFrameAssetId : job.input.referenceAssetId;
    if (!id) {
      // Ark transparent mode requires image-to-image with an alpha PNG. This is a
      // deterministic blank template, not an upload of any unselected project file.
      if (!job.input.profile && job.kind === 'image' && job.input.background === 'transparent')
        return (
          'data:image/png;base64,' +
          encodePng({ width: 1024, height: 1024, data: new Uint8Array(1024 * 1024 * 4) }).toString(
            'base64',
          )
        );
      return undefined;
    }
    let asset: ReturnType<AssetService['get']>;
    let bytes: Buffer;
    try {
      ({ asset, bytes } = await this.readReference(job.ownerId, id));
      if (job.kind === 'audio') {
        const wav = inspectPcm16Wav(bytes, seedAudioReferenceLimit, 30);
        if (job.input.profile && wav.durationSeconds < 2) throw Error('方舟参考语音至少需要2秒');
      }
      const alpha = job.input.videoAlphaAnchors;
      if (alpha) {
        const attested = alpha.frames[last ? 1 : 0];
        if (!attested || attested.assetId !== id || asset.mime !== 'image/png' ||
          asset.sha256 !== attested.sourceSha256 || (asset.projectId && asset.projectId !== job.projectId))
          throw Error('透明锚图来源已变化');
        const composed = prepareVideoAlphaAnchor(bytes, alpha.ratio, alpha.paddingPercent);
        const { sourceWidth, sourceHeight, conditioningPixelSha256 } = composed.proof;
        if (sourceWidth !== attested.sourceWidth || sourceHeight !== attested.sourceHeight ||
          conditioningPixelSha256 !== attested.conditioningPixelSha256)
          throw Error('透明锚图合成像素与评审不符，未提交付费请求');
        bytes = composed.bytes;
      } else if (job.input.lastFrameAssetId) {
        const { width, height, mime } = generationImageDimensions(bytes);
        if (
          mime !== asset.mime ||
          Math.min(width, height) < 300 ||
          Math.max(width, height) > 6000 ||
          width / height < 0.4 ||
          width / height > 2.5
        )
          throw Error('视频首尾帧实际边长须300至6000像素，宽高比0.4至2.5');
      }
      this.save({
        ...job,
        ...(last
          ? { lastFrameAssetId: asset.id, lastFrameSha256: asset.sha256 }
          : { sourceReferenceAssetId: asset.id, sourceReferenceSha256: asset.sha256 }),
      });
    } catch (error) {
      throw Object.assign(
        Error(error instanceof Error ? error.message : '参考资料未通过实际字节核验'),
        { preSubmit: true },
      );
    }
    if (job.input.layerDecomposition) {
      try {
        const actual = generationImageDimensions(bytes),
          pixels = actual.width * actual.height;
        if (
          hash(bytes) !== asset.sha256 ||
          bytes.length !== asset.size ||
          actual.mime !== asset.mime ||
          pixels < 512 * 512 ||
          pixels > 6000 * 6000 ||
          actual.width / actual.height < 1 / 16 ||
          actual.width / actual.height > 16
        )
          throw Error('invalid reference');
        this.save({ ...job, sourceReferenceSha256: asset.sha256 });
      } catch {
        throw Object.assign(
          Error(
            '分层参考图必须是实际像素262144..36000000、宽高比1/16..16且哈希一致的PNG/JPEG，未提交付费请求',
          ),
          { preSubmit: true },
        );
      }
    }
    if (!job.input.profile && job.kind === 'image' && job.input.background === 'transparent') {
      if (asset.mime !== 'image/png')
        throw Object.assign(
          Error(
            '方舟透明模式参考图须为带真实Alpha的PNG，未提交付费生成。不透明源可先按参考提取/分层，或生成纯色绿幕再抠图；取得真实Alpha后再用透明模式，不要重复同一不透明输入。',
          ),
          { preSubmit: true },
        );
      let image;
      try {
        image = decodePng(bytes);
      } catch {
        throw Object.assign(Error('透明参考PNG无法安全解码，未提交付费生成'), { preSubmit: true });
      }
      let transparent = false;
      for (let i = 3; i < image.data.length; i += 4)
        if (image.data[i] < 255) {
          transparent = true;
          break;
        }
      if (!transparent)
        throw Object.assign(
          Error(
            '参考PNG没有透明像素，未提交付费生成。不透明源可先按参考提取/分层，或生成纯色绿幕再抠图；取得真实Alpha后再用透明模式，不要重复同一不透明输入。',
          ),
          {
            preSubmit: true,
          },
        );
    }
    return job.kind === 'audio'
      ? bytes.toString('base64')
      : `data:${asset.mime};base64,${bytes.toString('base64')}`;
  }
  private async cache(job: Job, bytes: Buffer) {
    if (!bytes.length || bytes.length > this.assets.fileLimitBytes)
      throw Error('生成产物大小不符合资料限制');
    if (job.kind === 'image' && job.input.background === 'transparent') {
      try {
        const image = decodePng(bytes);
        let clear = 0,
          solid = 0;
        for (let i = 3; i < image.data.length; i += 4) {
          if (image.data[i] < 255) clear++;
          if (image.data[i] > 0) solid++;
        }
        if (!clear || !solid) throw Error('透明输出未包含有效的前景与透明像素');
      } catch {
        throw Object.assign(Error('方舟返回图片未通过真实Alpha检查，未将其标为透明素材'), {
          knownOutput: true,
        });
      }
    }
    const mime = mediaType(bytes, job.kind, job.model),
      dir = join(this.options.dataDir, 'generation-cache');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, job.id + '.bin'),
      temp = path + '.' + randomUUID() + '.tmp';
    job = this.save({
      ...job,
      resultPath: path,
      resultMime: mime,
      resultSha256: hash(bytes),
      status: 'ingesting',
    });
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(bytes);
      await file.sync();
      await file.close();
      await rename(temp, path);
    } finally {
      await file.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
    return job;
  }
  private async ingest(job: Job) {
    const bytes = await readFile(job.resultPath!);
    if (hash(bytes) !== job.resultSha256) throw Error('生成产物缓存哈希不一致');
    const ext = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'video/mp4': 'mp4',
      'audio/wav': 'wav',
    }[job.resultMime || ''];
    if (!ext) throw Error('生成产物类型不受支持');
    const name = job.name.replace(/\.(png|jpg|jpeg|mp4|wav)$/i, '') + '.' + ext;
    const asset = await this.assets.upload(
      job.ownerId,
      name,
      job.resultMime!,
      bytes,
      undefined,
      job.assetId,
    );
    this.save({
      ...job,
      status: 'completed',
      asset,
      error: undefined,
      delivery: undefined,
      sourceUrl: undefined,
    });
  }
  private ingestFailure(job: Job, error: unknown, definiteLocalFailure = false) {
    const failure = error as {
        code?: string;
        notStarted?: boolean;
        requiredBytes?: number;
        availableBytes?: number;
      },
      capacity =
        failure.notStarted &&
        ['ASSET_QUOTA_EXCEEDED', 'ASSET_FILE_TOO_LARGE'].includes(failure.code || '') &&
        !!job.resultSha256;
    return this.save({
      ...job,
      status: definiteLocalFailure ? 'failed' : 'unknown',
      ...(capacity
        ? {
            delivery: {
              stage: 'storage' as const,
              code: failure.code as 'ASSET_QUOTA_EXCEEDED' | 'ASSET_FILE_TOO_LARGE',
              cachedOutputSha256: job.resultSha256!,
              ...(failure.requiredBytes !== undefined
                ? { requiredBytes: failure.requiredBytes }
                : {}),
              ...(failure.availableBytes !== undefined
                ? { availableBytes: failure.availableBytes }
                : {}),
              noNewGeneration: true as const,
            },
          }
        : { delivery: undefined }),
      error: capacity
        ? failure.code === 'ASSET_QUOTA_EXCEEDED'
          ? '生成产物已缓存，资料空间容量不足，上传尚未开始。扩容后用同一jobId和reconcile:true恢复原缓存入库，不重新生成。'
          : '生成产物已缓存，但超过单文件存储限制；入库未开始，不要重复生成。'
        : definiteLocalFailure
          ? (error as Error).message.slice(0, 1600)
          : '产物尚未完成入库；请核对同一任务，不要重新生成。',
    });
  }
  private checkedDownloadUrl(source: string) {
    let url: URL;
    try {
      url = new URL(source);
    } catch {
      throw Object.assign(Error('图层产物URL无效'), { knownOutput: true });
    }
    const fixture =
      this.options.arkBase &&
      url.origin === new URL(this.options.arkBase).origin &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      (!fixture &&
        (url.protocol !== 'https:' ||
          !['volces.com', 'byteimg.com', 'doubaocdn.com', 'volccdn.com', 'ibytedtos.com'].some(
            (h) => url.hostname === h || url.hostname.endsWith('.' + h),
          )))
    )
      throw Object.assign(Error('产物下载地址不属于已支持的方舟来源'), { knownOutput: true });
    return url;
  }
  private async download(job: Job, controller: AbortController, source = job.sourceUrl!) {
    const url = this.checkedDownloadUrl(source);
    return boundedBytes(
      await fetch(url, { redirect: 'error', signal: controller.signal, headers: {} }),
      this.assets.fileLimitBytes,
    );
  }
  private async layered(job: Job, controller: AbortController) {
    let response: ReturnType<typeof layerResponseSchema.parse>;
    try {
      if (hash(JSON.stringify(job.layerResponse)) !== job.layerResponseSha256)
        throw Error('分层上游响应哈希不符');
      response = layerResponseSchema.parse(job.layerResponse);
      if (response.model && response.model !== job.model) throw Error('分层响应模型与本次请求不符');
      for (const layer of response.data) if (layer.url) this.checkedDownloadUrl(layer.url);
    } catch (error) {
      throw Object.assign(Error(error instanceof Error ? error.message : '分层上游元数据无效'), {
        knownOutput: true,
      });
    }
    const layers = [...response.data].sort((a, b) => a.z_index - b.z_index);
    if (!job.layerResults)
      job = this.save({
        ...job,
        layerResults: layers.map((layer) => ({
          zIndex: layer.z_index,
          assetId: layer.z_index === 0 ? job.assetId : randomUUID(),
        })),
      });
    let cachedBytes = job.layerResults!.reduce((sum, result) => sum + (result.bytes || 0), 0);
    for (const layer of layers) {
      controller.signal.throwIfAborted();
      const result = job.layerResults!.find((result) => result.zIndex === layer.z_index)!;
      let bytes: Buffer;
      if (result.resultPath) {
        bytes = await readFile(result.resultPath);
        if (bytes.length !== result.bytes || hash(bytes) !== result.resultSha256)
          throw Object.assign(Error('不可变图层缓存哈希不符'), { knownOutput: true });
      } else {
        if (layer.url) bytes = await this.download(job, controller, layer.url);
        else {
          if (!/^[A-Za-z0-9+/]+={0,2}$/.test(layer.b64_json!))
            throw Object.assign(Error('图层Base64无效'), { knownOutput: true });
          bytes = Buffer.from(layer.b64_json!, 'base64');
        }
        if (
          !bytes.length ||
          bytes.length > this.assets.fileLimitBytes ||
          cachedBytes + bytes.length > 100 * 1024 * 1024
        )
          throw Object.assign(Error('图层单文件或合计缓存超过预算'), { knownOutput: true });
        try {
          validateGenerationLayer(bytes, layer);
        } catch (error) {
          throw Object.assign(Error(error instanceof Error ? error.message : '图层像素检查失败'), {
            knownOutput: true,
          });
        }
        const dir = join(this.options.dataDir, 'generation-cache');
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const path = join(dir, job.id + '-layer-' + layer.z_index + '.bin'),
          temp = path + '.' + randomUUID() + '.tmp';
        const file = await open(temp, 'wx', 0o600);
        try {
          await file.writeFile(bytes);
          await file.sync();
          await file.close();
          await rename(temp, path);
        } finally {
          await file.close().catch(() => {});
          await unlink(temp).catch(() => {});
        }
        Object.assign(result, {
          resultPath: path,
          resultSha256: hash(bytes),
          resultMime: `image/${layer.output_format}`,
          bytes: bytes.length,
        });
        cachedBytes += bytes.length;
        job = this.save({ ...job, layerResults: job.layerResults });
      }
      try {
        validateGenerationLayer(bytes, layer);
      } catch (error) {
        throw Object.assign(error instanceof Error ? error : Error('图层像素检查失败'), {
          knownOutput: true,
        });
      }
    }
    // No layer is published before every provider layer has valid metadata and actual pixels.
    const published: NonNullable<GenerationJob['layers']> = [];
    for (const layer of layers) {
      controller.signal.throwIfAborted();
      const result = job.layerResults!.find((result) => result.zIndex === layer.z_index)!;
      await this.assets.reconcile(job.ownerId, result.assetId);
      let asset = this.store.get<{
        id: string;
        sha256: string;
        size: number;
        mime: string;
        deletedAt?: string;
      }>('asset', result.assetId, job.ownerId);
      if (!asset) {
        const transfer = this.store.get<{ status: string }>('asset-transfer', result.assetId, job.ownerId);
        if ((result.uploadAttempted || transfer) && transfer?.status !== 'failed')
          throw Error('图层上传意图仍待核对，未重复写入');
        result.uploadAttempted = true;
        job = this.save({ ...job, layerResults: job.layerResults });
        const bytes = await readFile(result.resultPath!);
        if (hash(bytes) !== result.resultSha256)
          throw Object.assign(Error('图层入库前缓存哈希变化'), { knownOutput: true });
        try {
          asset = await this.assets.upload(
            job.ownerId,
            job.name.replace(/\.(png|jpg|jpeg)$/i, '') +
              '-layer-' +
              layer.z_index +
              (result.resultMime === 'image/png' ? '.png' : '.jpg'),
            result.resultMime!,
            bytes,
            undefined,
            result.assetId,
          );
        } catch (error) {
          // A definite local quota/validation rejection occurred before any object PUT.
          // Unknown transport outcomes retain uploadAttempted and their existing transfer receipt.
          if (
            (error as { statusCode?: number }).statusCode &&
            !this.store.get('asset-transfer', result.assetId, job.ownerId) &&
            !this.store.get('asset', result.assetId, job.ownerId)
          ) {
            result.uploadAttempted = false;
            job = this.save({ ...job, layerResults: job.layerResults });
          }
          throw error;
        }
      }
      if (
        asset.deletedAt ||
        asset.sha256 !== result.resultSha256 ||
        asset.size !== result.bytes ||
        asset.mime !== result.resultMime
      )
        throw Object.assign(Error('云盘图层与实际图层哈希、大小或类型不符'), { knownOutput: true });
      const actual = this.assets.get(job.ownerId, result.assetId),
        cloudBytes = await this.assets.read(actual);
      if (hash(cloudBytes) !== result.resultSha256 || cloudBytes.length !== result.bytes)
        throw Object.assign(Error('云盘图层回读哈希不符'), { knownOutput: true });
      published.push({
        zIndex: layer.z_index,
        name: layer.name,
        description: layer.description,
        size: layer.size,
        boundingBox: layer.bounding_box,
        asset: safeAsset(actual),
      });
    }
    return this.save({
      ...job,
      status: 'completed',
      asset: published[0].asset,
      layers: published,
      error: undefined,
    });
  }
  private async work(initial: Job) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = setTimeout(
      () => controller.abort(),
      initial.kind === 'audio' ? 300000 : 180000,
    );
    timeout.unref();
    let job = this.owned(initial.ownerId, initial.id),
      usage: Usage | undefined;
    try {
      if (job.status === 'created') {
        const sizeError = generationSizeError(job.input);
        if (sizeError) {
          this.save({ ...job, status: 'failed', error: sizeError });
          return;
        }
        const priceRevision = this.options.accounting?.begin(job.ownerId, job.model);
        // Persist before any provider POST. Unknown submissions never re-enter this branch.
        job = this.save({ ...job, status: 'submitting' });
        usage = {
          id: job.id,
          userId: job.ownerId,
          model: job.model,
          priceRevision,
          capability: job.kind === 'audio' ? 'audio-generation' : job.kind,
          status: 'running',
          durationMs: 0,
          at: now(),
        };
        this.store.put('usage', 'system', usage);
        const reference = job.input.additionalReferenceAssetIds
          ? await this.multipleImageReferences(job)
          : await this.reference(job);
        job = this.owned(job.ownerId, job.id);
        const last = job.input.lastFrameAssetId ? await this.reference(job, true) : undefined;
        if (last) job = this.owned(job.ownerId, job.id);
        this.checkReferences(job);
        if (job.kind === 'image') {
          const raw = await this.request(
            'image',
            'images/generations',
            {
              model: job.model,
              prompt: job.input.prompt,
              size: job.input.size || '2K',
              output_format: 'png',
              ...(job.input.layerDecomposition
                ? { layer_decomposition: true }
                : job.input.background
                  ? { background: job.input.background }
                  : {}),
              response_format: job.input.layerDecomposition ? 'url' : 'b64_json',
              watermark: false,
              ...(reference ? { image: reference } : {}),
            },
            controller,
          );
          if (job.input.layerDecomposition) {
            // This durable receipt is written before any image download or asset upload.
            job = this.save({
              ...job,
              status: 'ingesting',
              layerResponse: raw,
              layerResponseSha256: hash(JSON.stringify(raw)),
            });
            const measured = z
              .object({
                usage: z
                  .object({
                    total_tokens: z.number().int().nonnegative().optional(),
                    output_tokens: z.number().int().nonnegative().optional(),
                  })
                  .optional(),
              })
              .safeParse(raw);
            usage.status = 'completed';
            if (measured.success) {
              usage.totalTokens = measured.data.usage?.total_tokens;
              usage.completionTokens = measured.data.usage?.output_tokens;
            }
          } else {
            const result = z
              .object({
                data: z
                  .array(
                    z.object({
                      b64_json: z
                        .string()
                        .min(8)
                        .max(28 * 1024 * 1024),
                    }),
                  )
                  .length(1),
                usage: z
                  .object({ total_tokens: z.number().int().nonnegative().optional() })
                  .optional(),
              })
              .parse(raw);
            const encoded = result.data[0].b64_json;
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw Error('图片响应不是有效Base64');
            usage.status = 'completed';
            usage.totalTokens = result.usage?.total_tokens;
            const bytes = Buffer.from(encoded, 'base64');
            const { width, height } = generationImageDimensions(bytes);
            usage.imagePixels = [width * height];
            usage.referenceCount = Array.isArray(reference) ? reference.length : reference ? 1 : 0;
            job = await this.cache(job, bytes);
          }
        } else if (job.kind === 'audio' && job.input.profile === contentCreationTeam.id) {
          const raw = await this.request('audio', 'contents/generations', {
            model: job.model,
            content: [
              { type: 'text', text: job.input.prompt },
              ...(reference ? [{ type: 'audio_url', role: 'reference_audio',
                audio_url: { url: 'data:audio/wav;base64,' + reference } }] : []),
            ],
            output_format: 'wav',
            audio_config: { sample_rate: 24000 },
          }, controller);
          const result = z.object({
            model: z.literal(job.model).optional(),
            content: z.object({ audios: z.array(z.object({ url: z.string().url() })).length(1) }),
            usage: z.object({
              duration_ms: z.number().int().positive().max(360000),
              final_duration_ms: z.number().int().positive().optional(),
            }),
          }).parse(raw);
          // Settle the original duration once, even if downloading the signed URL fails.
          usage.status = 'completed';
          usage.audioSeconds = result.usage.duration_ms / 1000;
          if (this.options.accounting) this.options.accounting.recordUsage(usage);
          else this.store.put('usage', 'system', usage);
          job = this.save({
            ...job,
            status: 'ingesting',
            sourceUrl: result.content.audios[0].url,
            arkAudio: {
              originalDurationSeconds: usage.audioSeconds,
              finalDurationMs: result.usage.final_duration_ms,
            },
          });
        } else if (job.kind === 'audio') {
          if (!this.options.voiceKey)
            throw Object.assign(Error('音频模型尚未配置，未提交请求'), { preSubmit: true });
          const sound = await submitSeedAudio({
            key: this.options.voiceKey,
            endpoint: this.options.voiceEndpoint,
            requestId: job.id,
            prompt: job.input.prompt,
            referenceBase64: typeof reference === 'string' ? reference : undefined,
            signal: controller.signal,
          });
          usage.status = 'completed';
          usage.upstreamStatus = sound.upstreamStatus;
          usage.audioSeconds = sound.metadata.originalDurationSeconds;
          if (this.options.accounting) this.options.accounting.recordUsage(usage);
          else this.store.put('usage', 'system', usage);
          job = await this.cache({ ...job, audioOutput: sound.metadata }, sound.bytes);
        } else {
          const content: unknown[] = [{ type: 'text', text: job.input.prompt }];
          if (reference)
            content.push({ type: 'image_url', image_url: { url: reference }, role: 'first_frame' });
          if (last) {
            content.push({ type: 'image_url', image_url: { url: last }, role: 'last_frame' });
          }
          const raw = await this.request(
            'video',
            'contents/generations/tasks',
            {
              model: job.model,
              content,
              duration: job.input.duration,
              resolution: '720p',
              ratio: reference ? 'adaptive' : job.input.ratio,
              watermark: false,
              generate_audio: job.input.profile ? (job.input.generateAudio ?? true) : false,
            },
            controller,
          );
          const { id } = z.object({ id: z.string().regex(/^[\w-]{1,160}$/) }).parse(raw);
          job = this.save({
            ...job,
            upstreamTaskId: id,
            status: 'queued',
            pollAfter: Date.now() + (this.options.pollMs ?? 2500),
          });
          usage.status = 'submitted';
        }
      } else if (job.upstreamTaskId && ['queued', 'running'].includes(job.status)) {
        const raw = await this.request(
          'video',
          'contents/generations/tasks/' + encodeURIComponent(job.upstreamTaskId),
          undefined,
          controller,
        );
        const result = z
          .object({
            id: z.string(),
            status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired']),
            content: z.object({ video_url: z.string().optional() }).optional(),
            usage: z
              .object({
                completion_tokens: z.number().int().nonnegative().optional(),
                total_tokens: z.number().int().nonnegative().optional(),
              })
              .optional(),
          })
          .parse(raw);
        if (result.id !== job.upstreamTaskId) throw Error('上游返回了不同任务ID');
        usage = this.store.get<Usage>('usage', job.id);
        if (['failed', 'cancelled', 'expired'].includes(result.status)) {
          this.save({
            ...job,
            status: 'failed',
            error:
              '方舟视频任务终止（' +
              result.status +
              '）' +
              (job.firstProviderError ? '；首次上游诊断：' + job.firstProviderError : ''),
          });
          if (usage) usage.status = 'failed';
          return;
        }
        if (result.status === 'succeeded') {
          if (usage) {
            usage.status = 'completed';
            usage.completionTokens = result.usage?.completion_tokens;
            usage.totalTokens = result.usage?.total_tokens ?? usage.completionTokens;
          }
          if (!result.content?.video_url) throw Error('视频完成但未返回产物地址');
          if (job.input.profile && usage) {
            if (this.options.accounting) this.options.accounting.recordUsage(usage);
            else this.store.put('usage', 'system', usage);
          }
          job = this.save({ ...job, sourceUrl: result.content.video_url, status: 'ingesting' });
        } else
          job = this.save({
            ...job,
            status: result.status as 'queued' | 'running',
            pollAfter: Date.now() + (this.options.pollMs ?? 2500),
            error: job.firstProviderError
              ? '已查询原任务；保留首次上游诊断：' + job.firstProviderError
              : job.error,
          });
        if (usage && result.usage?.total_tokens !== undefined)
          usage.totalTokens = result.usage.total_tokens;
      }
      if (job.status === 'ingesting') {
        // A signed URL can be fetched again after a transient failure without
        // repeating a paid submission. Validate the same receipt on recovery.
        if (job.sourceUrl && !job.resultPath) {
          const bytes = await this.download(job, controller);
          if (job.arkAudio) {
            const audio = inspectPcm16Wav(bytes, arkWavMaxBytes, 360.25);
            const { originalDurationSeconds, finalDurationMs } = job.arkAudio;
            if (audio.sampleRate !== 24000 ||
                (finalDurationMs && Math.abs(audio.durationSeconds * 1000 - finalDurationMs) > 250))
              throw Object.assign(Error('音频采样与方舟回执不一致'), { knownOutput: true });
            job.audioOutput = {
              durationSeconds: audio.durationSeconds, originalDurationSeconds,
              sampleRate: audio.sampleRate, channels: audio.channels, rms: audio.rms, peak: audio.peak,
            };
          }
          job = await this.cache(job, bytes);
        }
        if (job.input.layerDecomposition) {
          // Rehydrate billing from the durable provider receipt after an interrupted download/ingest.
          usage ||= this.store.get<Usage>('usage', job.id);
          const measured = z
            .object({
              usage: z
                .object({
                  total_tokens: z.number().int().nonnegative().optional(),
                  output_tokens: z.number().int().nonnegative().optional(),
                })
                .optional(),
            })
            .safeParse(job.layerResponse);
          if (usage && measured.success) {
            usage.status = 'completed';
            usage.totalTokens = measured.data.usage?.total_tokens;
            usage.completionTokens = measured.data.usage?.output_tokens;
          }
          await this.layered(job, controller);
        } else await this.ingest(job);
      }
      const current = this.owned(job.ownerId, job.id);
      usage ||= this.store.get<Usage>('usage', job.id);
      if (usage && current.status === 'completed') {
        usage.status = 'completed';
        if (current.layers?.length) {
          usage.layered = true;
          usage.referenceCount = current.input.referenceAssetId
            ? 1 + (current.input.additionalReferenceAssetIds?.length ?? 0)
            : 0;
          usage.imagePixels = current.layers.map((l) => {
            const [w, h] = (l.size ?? '').split('x').map(Number);
            return w * h;
          });
        }
      }
    } catch (error) {
      const status = (error as { upstreamStatus?: number }).upstreamStatus;
      const rejected = status && !(error as { submissionUncertain?: boolean }).submissionUncertain;
      const definiteLocalFailure =
        (error as { preSubmit?: boolean; knownOutput?: boolean }).preSubmit ||
        (error as { knownOutput?: boolean }).knownOutput;
      const current = this.owned(job.ownerId, job.id);
      const providerError = (error as { providerError?: string }).providerError;
      const firstProviderError = current.firstProviderError || providerError;
      if (current.status === 'created') {
        this.save({ ...current, status: 'failed', error: (error as Error).message.slice(0, 1600) });
      } else if (current.status === 'submitting')
        this.save({
          ...current,
          ...(firstProviderError ? { firstProviderError } : {}),
          status: rejected || definiteLocalFailure ? 'failed' : 'unknown',
          error: definiteLocalFailure
            ? (error as Error).message.slice(0, 1600)
            : rejected
              ? (current.kind === 'audio' ? 'Seed-Audio' : '方舟') +
                '生成提交被拒绝：' +
                (firstProviderError || `HTTP ${status}`)
              : '生成提交结果未确认，未自动重复收费提交。',
        });
      else if (current.status === 'ingesting')
        this.ingestFailure(current, error, !!definiteLocalFailure);
      else if (current.upstreamTaskId)
        this.save({
          ...current,
          ...(firstProviderError ? { firstProviderError } : {}),
          pollAfter: Date.now() + 10000,
          error:
            '本次查询未完成，将只查询已有任务ID，不重新创建。' +
            (firstProviderError ? '首次上游诊断：' + firstProviderError : ''),
        });
      usage ||= this.store.get<Usage>('usage', job.id);
      if (
        usage &&
        usage.status !== 'completed' &&
        ['failed', 'unknown'].includes(this.owned(job.ownerId, job.id).status)
      )
        usage.status = this.owned(job.ownerId, job.id).status;
      if (usage && status) {
        usage.upstreamStatus = status;
        usage.failureReason = 'upstream_error';
      }
    } finally {
      clearTimeout(timeout);
      this.controllers.delete(controller);
      if (usage) {
        usage.durationMs = Date.now() - Date.parse(usage.at);
        if (
          this.options.accounting &&
          usage.status === 'completed' &&
          !(job.input.layerDecomposition && !usage.imagePixels)
        )
          this.options.accounting.recordUsage(usage);
        else if (!usage.charge) this.store.put('usage', 'system', usage);
      }
    }
  }
  tick() {
    if (this.closing) return;
    for (const job of this.store.list<Job>('generation'))
      if (
        this.active.size < 4 &&
        ['created', 'queued', 'running', 'ingesting'].includes(job.status) &&
        !this.active.has(job.id) &&
        (!job.pollAfter || job.pollAfter <= Date.now())
      ) {
        const promise = (
          job.layerRecoveryIntentId
            ? this.recoverLayerIngest(job).catch(() => {
                const current = this.owned(job.ownerId, job.id);
                this.save({
                  ...current,
                  status: 'failed',
                  error: '原分层恢复凭据未通过，未重新生成。',
                });
              })
            : this.work(job)
        ).finally(() => this.active.delete(job.id));
        this.active.set(job.id, promise);
      }
  }
  async reconcile(owner: string, id: string) {
    let job = this.owned(owner, id);
    if (this.closing) return this.present(job);
    const running = this.active.get(id);
    if (running) {
      await running.catch(() => {});
      return this.get(owner, id);
    }
    const recorded = this.store.get<LayerRecoveryIntent>(
      layerRecoveryIntentKind,
      `${id}:layer-background-v1`,
      owner,
    );
    if (job.layerRecoveryIntentId || recorded || this.compatibleLayerFailure(job)) {
      let intent: LayerRecoveryIntent;
      try {
        intent = this.startLayerRecovery(job);
      } catch {
        return fail(409, '原分层恢复凭据不完整，未重试或重新生成');
      }
      const results = this.recoveryResults(job, intent);
      if (job.status === 'completed' || results.at(-1)?.state === 'failed')
        return this.present(job);
      if (!['failed', 'unknown', 'ingesting'].includes(job.status))
        return fail(409, '原分层恢复状态不允许入库');
      job = this.save({
        ...job,
        status: 'ingesting',
        error: undefined,
        layerRecoveryIntentId: intent.id,
      });
      const promise = this.recoverLayerIngest(job).finally(() => {
        if (this.active.get(id) === promise) this.active.delete(id);
      });
      this.active.set(id, promise);
      await promise;
      return this.get(owner, id);
    }
    const resumeDownload = job.input.profile === contentCreationTeam.id &&
      !!job.sourceUrl && !job.resultPath &&
      (job.kind === 'video' || (job.kind === 'audio' && !!job.arkAudio));
    const resumeLayers = job.input.layerDecomposition && job.layerResponse !== undefined;
    if (job.status === 'unknown' && (resumeLayers || resumeDownload) && !this.closing) {
      await this.active.get(id)?.catch(() => {});
      job = this.owned(owner, id);
      if (job.status !== 'unknown') return this.present(job);
      job = this.save({ ...job, status: 'ingesting', error: undefined });
      const promise = this.work(job).finally(() => {
        if (this.active.get(id) === promise) this.active.delete(id);
      });
      this.active.set(id, promise);
      await promise;
      return this.get(owner, id);
    }
    if (job.status !== 'unknown' || !job.resultPath) return this.present(job);
    await this.assets.reconcile(owner, job.assetId);
    const concurrent = this.active.get(id);
    if (concurrent) {
      await concurrent.catch(() => {});
      return this.get(owner, id);
    }
    job = this.owned(owner, id);
    if (job.status !== 'unknown') return this.present(job);
    const asset = this.store.get<{ id: string; sha256: string }>('asset', job.assetId, owner);
    if (asset && asset.sha256 === job.resultSha256)
      job = this.save({
        ...job,
        status: 'completed',
        asset: safeAsset(this.assets.get(owner, job.assetId)),
        error: undefined,
        delivery: undefined,
      });
    else if (
      !asset &&
      !this.store.get('asset', job.assetId) &&
      (!this.store.get('asset-transfer', job.assetId) ||
        this.store.get<{ status: string }>('asset-transfer', job.assetId, owner)?.status === 'failed')
    ) {
      // The provider already returned immutable cached bytes. Resume only their
      // original asset upload; never call work()/the provider to recreate them.
      // An unresolved PUT keeps its transfer receipt and is deliberately excluded.
      const cached = job;
      const promise = (async () => {
        try {
          if (!cached.resultSha256 || !cached.resultMime) throw Error('原缓存元数据不完整');
          const bytes = await readFile(cached.resultPath!);
          if (
            hash(bytes) !== cached.resultSha256 ||
            mediaType(bytes, cached.kind, cached.model) !== cached.resultMime
          )
            throw Error('原生成缓存的类型或哈希不一致');
          this.save({ ...cached, status: 'ingesting' });
          await this.ingest(cached);
        } catch (error) {
          this.ingestFailure(this.owned(owner, id), error);
        }
      })().finally(() => {
        if (this.active.get(id) === promise) this.active.delete(id);
      });
      this.active.set(id, promise);
      await promise;
      return this.get(owner, id);
    }
    return this.present(job);
  }
  async wait(owner: string, id: string, ms: number) {
    const deadline = Date.now() + Math.min(ms, 25000);
    do {
      const job = this.get(owner, id);
      if (!pending.has(job.status) || Date.now() >= deadline) return job;
      await delay(200);
    } while (!this.closing);
    return this.get(owner, id);
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    for (const controller of this.controllers) controller.abort();
    await Promise.allSettled([...this.active.values()]);
  }
}
export function registerGenerationRoutes(
  app: FastifyInstance,
  service: GenerationService,
  actor: (req: object) => User,
) {
  app.post('/api/generations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store').code(202);
    try {
      return service.create(actor(req).id, req.body);
    } catch (error) {
      if (!(error instanceof GenerationNotStarted)) throw error;
      return reply
        .code(429)
        .header('Retry-After', Math.ceil(error.retryAfterMs / 1000))
        .send({
          error: error.message,
          code: error.code,
          submission: error.submission,
          requestId: error.requestId,
          retryAfterMs: error.retryAfterMs,
        });
    }
  });
  app.get<{ Querystring: { sessionId?: string } }>('/api/generations', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const q = z.object({ sessionId: z.uuid().optional() }).parse(req.query);
    return service.list(actor(req).id, q.sessionId);
  });
  app.get('/api/generations/history', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return service.history(actor(req).id, req.query);
  });
  app.get<{ Params: { request: string } }>(
    '/api/generations/by-request/:request',
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return service.byRequest(actor(req).id, req.params.request);
    },
  );
  app.get<{ Params: { id: string }; Querystring: { wait?: string } }>(
    '/api/generations/:id',
    async (req, reply) => {
      reply.header('Cache-Control', 'no-store');
      const q = z
        .object({ wait: z.coerce.number().int().min(0).max(25000).default(0) })
        .parse(req.query);
      return q.wait
        ? service.wait(actor(req).id, req.params.id, q.wait)
        : service.get(actor(req).id, req.params.id);
    },
  );
  app.post<{ Params: { id: string } }>('/api/generations/:id/reconcile', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return service.reconcile(actor(req).id, req.params.id);
  });
  app.addHook('preClose', async () => service.close());
}
