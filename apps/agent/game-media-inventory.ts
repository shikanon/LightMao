import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type {
  AgentGoal,
  Asset,
  GenerationJob,
  GenerationKind,
  PlaytestJob,
  Project,
  Run,
  Session,
  ToolDetail,
} from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import type { GoalAssetReview } from './goal-asset-reviews.ts';
import {
  gameAssetQaCounts,
  isStaticTileSheet,
  type GameAssetQaCounts,
} from './game-asset-qa-summary.ts';
import {
  isPlaytestImageResource,
  isPlaytestMediaResource,
  playtestImageDrawGap,
  playtestMediaRequestGap,
} from './playtest-resources.ts';
import { readGameAssetGridInspection } from './game-asset-tools.ts';
import { ToolContextArchive } from './tool-context.ts';
import { canvasAnimationInput, canvasAnimationOutput } from './game-animation-runtime.ts';
import { threeMediaInput } from './game-three-media-runtime.ts';
import { godotAnimationSource } from './game-godot-animation.ts';
import { maxAdditionalImageReferences } from '../../packages/shared/generation-references.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import {
  isReferenceDerivedAsset,
  type ReferenceDerivedAssetGrant,
} from './reference-frame-tools.ts';
import {
  recoveryDigest,
  SUBAGENT_ATTEMPT_KIND,
  type SubagentExecutionAttempt,
} from './subagent-recovery.ts';

export interface GameMediaInventoryOptions {
  store: Store;
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  runIds: Set<string>;
  referenceIds?: ReadonlySet<string> | readonly string[];
  /** A fresh host fingerprint, never a model-produced manifest. */
  source: EngineSnapshot;
  /** Complete authenticated backend history; never model arguments or a UI recent list. */
  jobs: GenerationJob[];
  assetReviews?: readonly GoalAssetReview[];
  maxChars?: number;
}
type PartialTileInventory = {
  passed: number;
  failed: number;
  verifiedCurrent: number;
  byteMatchedResponses?: number;
  sample?: z.infer<typeof passingTile>;
};
export interface GameMediaInventoryItem {
  jobId: string;
  assetId?: string;
  sha256?: string;
  name: string;
  kind: GenerationKind;
  layerZIndex?: number;
  layerLabel?: string;
  backendStatus: GenerationJob['status'];
  recovery?: Pick<
    NonNullable<GenerationJob['recovery']>,
    'kind' | 'state' | 'available' | 'responseSha256' | 'noNewGeneration'
  >;
  generated: boolean;
  referenceReview?: Omit<GoalAssetReview, 'assetId' | 'assetSha256' | 'generationJobId'>;
  imported: {
    current: boolean;
    status: 'current' | 'historical_only' | 'not_recorded';
    path?: string;
    ref?: string;
  };
  prepared: {
    receiptVerified: boolean;
    technicalPassed: boolean | 'unknown';
    manifestCurrent: boolean | 'unknown';
    sourceCurrent: boolean | 'unknown';
    committedFilesCurrent: boolean | 'unknown';
    outputDir?: string;
    manifestPath?: string;
    ref?: string;
    variants?: number;
    currentQaFailures?: number;
    qaIssueCounts?: GameAssetQaCounts;
    partialTiles?: PartialTileInventory;
    /** Show the newest attempt alongside an older outstanding failure. It
     * does not implicitly supersede any other bundle or prove game assembly. */
    latestAttempt?: {
      outputDir: string;
      ref: string;
      technicalPassed: boolean;
      sourceCurrent: boolean;
      manifestCurrent: boolean;
      committedFilesCurrent: boolean | 'unknown';
      qaIssueCounts?: GameAssetQaCounts;
      partialTiles?: PartialTileInventory;
    };
  };
  /** Matching local HTTP responses for proven paths during one immutable playtest window. */
  localResponses?: { knownPaths: number; requestedPaths: number; byteMatchedPaths: number };
  staticCodeReference: 'unknown';
  runtimeDisplayed: 'unknown';
}
export interface GameMediaImportReceipt {
  path: string;
  sha256: string;
  jobId: string;
  layerZIndex?: number;
  ref: string;
}
export interface GameMediaPreparedMotionReceipt {
  jobId: string;
  ref: string;
  sourcePath: string;
  sourceSha256: string;
  manifestPath: string;
  manifestSha256: string;
  fps: number;
  frameCount: number;
  firstVisibleFrame: z.infer<typeof motionFrame>;
  atlasPaths: string[];
}
export interface GameMediaGodotMotionReceipt extends GameMediaPreparedMotionReceipt {
  helper: { path: string; sha256: string };
  eventClock: boolean;
}
export interface GameMediaInventoryDiagnostics {
  totalJobs: number;
  eligibleJobs: number;
  excludedJobScopes: number;
  unresolvedRuns: number;
  scannedToolDetails: number;
  rejectedArchiveScopes: number;
  damagedArchives: number;
  invalidImports: number;
  invalidPreparations: number;
  privateReceipts: number;
  totalCandidates: number;
  completedUnimported: number;
  currentQaFailures: number;
  staleImported: number;
  legacyPreparationFilesUnknown: number;
  included: number;
  omitted: number;
}
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const path = z
  .string()
  .min(1)
  .max(400)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !/[\\\u0000-\u001f\u007f]/u.test(p) &&
      p
        .split('/')
        .every(
          (part) =>
            part &&
            part !== '.' &&
            part !== '..' &&
            !part.startsWith('.') &&
            !/^(password|secrets?)(\.|$)/iu.test(part),
        ),
  );
const fileSchema = z.object({ path, bytes: z.number().int().nonnegative(), sha256: sha }).strict();
const snapshotFileSchema = fileSchema.extend({
  path: z
    .string()
    .min(1)
    .max(400)
    .refine(
      (p) =>
        !p.startsWith('/') &&
        !/[\\\u0000-\u001f\u007f]/u.test(p) &&
        p.split('/').every((part) => part && part !== '.' && part !== '..'),
    ),
});
const importArgs = z
  .object({
    jobId: id,
    path,
    layerZIndex: z.number().int().min(0).max(16).optional(),
    expectedSha256: sha.optional(),
  })
  .strict();
const importResult = z
  .object({
    jobId: id,
    assetId: id,
    path,
    sha256: sha,
    bytes: z.number().int().positive(),
    layer: z
      .object({ zIndex: z.number().int().min(0).max(16) })
      .passthrough()
      .optional(),
  })
  .passthrough();
const prepareArgs = z
  .object({
    sourcePath: path,
    expectedSourceSha256: sha.optional(),
    outputDir: path,
    replaces: path.optional(),
    inspectionRef: sha.optional(),
    kind: z.string().optional(),
    usage: z.string().optional(),
  })
  .passthrough();
const tileIndex = z.number().int().min(0).max(127);
const motionSize = z.number().int().min(1).max(512);
const motionFrame = z.object({
  index: tileIndex,
  sha256: sha,
  canvas: z.object({ width: motionSize, height: motionSize }),
  bounds: z.object({ x: z.number().int().min(0).max(511), y: z.number().int().min(0).max(511),
    width: motionSize, height: motionSize }),
}).refine(({ canvas, bounds }) =>
  bounds.x + bounds.width <= canvas.width && bounds.y + bounds.height <= canvas.height);
const preparedMotion = z.object({
  kind: z.literal('ultimate_video'),
  frameCount: z.number().int().min(1).max(128),
  fps: z.number().int().min(1).max(30),
  qaSummary: z.object({ firstVisibleFrame: motionFrame }),
}).refine(({ frameCount, qaSummary }) => qaSummary.firstVisibleFrame.index < frameCount);
const installedCanvasMotion = z.object({
  protocol: z.literal('lightmao-canvas-animation-v1'),
  path,
  sha256: sha,
  manifestPath: path,
  manifestSha256: sha,
  atlasPages: z.number().int().min(1).max(128),
  frameCount: z.number().int().min(2).max(128),
  sourceDurationMs: z.number().finite().positive().max(128 * 10000),
});
const installedThreeAtlas = z.object({
  protocol: z.literal('lightmao-three-atlas-v1'),
  path, sha256: sha, manifestPath: path, manifestSha256: sha,
  usage: z.enum(['tiles', 'animation']),
  atlasPages: z.number().int().min(1).max(128),
  frameCount: z.number().int().min(1).max(128),
  sourceDurationMs: z.number().finite().positive().max(128 * 10000).nullable(),
  atlasFiles: z.array(z.object({ path, sha256: sha, bytes: z.number().int().positive() })).min(1).max(128),
  grantsAcceptance: z.literal(false),
}).refine(value => value.atlasFiles.length === value.atlasPages &&
  new Set(value.atlasFiles.map(file => file.path)).size === value.atlasPages &&
  (value.usage === 'animation' ? value.frameCount >= 2 && value.sourceDurationMs !== null : value.sourceDurationMs === null));
const tileName = z.string().regex(/^[A-Za-z0-9_-]{1,60}$/u);
const passingTile = z
  .object({
    index: tileIndex,
    name: tileName,
    path,
    sha256: sha,
  })
  .strict();
const partialTiles = z
  .object({
    passing: z.array(passingTile).min(1).max(127),
    failed: z.array(tileIndex).min(1).max(127),
  })
  .strict();
const inspectionBinding = z
  .object({
    inspectionRef: sha,
    inspectionArchiveSha256: sha,
    names: z.array(tileName).min(1).max(128),
  })
  .strict();
const prepareResult = z
  .object({
    outputDir: path,
    files: z.number().int().min(3).max(270),
    bytes: z.number().int().positive(),
    manifestPath: path,
    manifestSha256: sha,
    sourceSha256: sha,
    technicalPassed: z.boolean(),
    committedFiles: z.array(fileSchema).min(3).max(270).optional(),
    supersedes: path.optional(),
    partialTiles: partialTiles.optional(),
    tileBinding: inspectionBinding.extend({ readyCount: z.number().int().min(0).max(128) }).optional(),
    frameBinding: inspectionBinding.optional(),
  })
  .passthrough();
const opaqueVideoFrames = z.object({
  frameCount: z.number().int().min(1).max(128),
  opaqueFrames: z.array(tileIndex).max(128),
}).refine(({ frameCount, opaqueFrames }) =>
  opaqueFrames.length === frameCount && opaqueFrames.every((index, i) => index === i));
type Binding = { projectId: string; sessionId: string; main: boolean };
type Imported = {
  args: z.infer<typeof importArgs>;
  result: z.infer<typeof importResult>;
  ref: string;
  at: number;
  main: boolean;
};
type Prepared = {
  args: z.infer<typeof prepareArgs>;
  result: z.infer<typeof prepareResult>;
  ref: string;
  at: number;
  main: boolean;
};
type Candidate = {
  item: GameMediaInventoryItem;
  asset?: Asset;
  isDefault: boolean;
  layerIndexes: Set<number>;
  priority: number;
  at: string;
};
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function fail(message: string): never {
  throw Object.assign(Error(message), { code: 'GAME_MEDIA_INVENTORY_INVALID', statusCode: 409 });
}
function sourceIndex(source: EngineSnapshot) {
  if (
    !Array.isArray(source.files) ||
    source.files.length > 4096 ||
    !sha.safeParse(source.sha256).success
  )
    fail('素材交接索引缺少真实源码版本。');
  const files = source.files.map((file) => snapshotFileSchema.parse(file));
  if (
    files.some((file, index) => index && files[index - 1].path >= file.path) ||
    hash(JSON.stringify(files)) !== source.sha256 ||
    files.reduce((n, file) => n + file.bytes, 0) !== source.totalBytes
  )
    fail('素材交接源码清单哈希或长度不匹配。');
  return new Map(files.map((file) => [file.path, file]));
}

/** Read-only, owner-scoped provenance index. It never reads code/manifest text,
 * grants authority, submits media, imports files or proves rendering/quality. */
export function gameMediaInventory(o: GameMediaInventoryOptions) {
  const { store } = o;
  for (const value of [o.ownerId, o.projectId, o.sessionId, o.goalId]) id.parse(value);
  if (!(o.runIds instanceof Set)) fail('素材索引运行集合必须由宿主提供。');
  const maxChars = o.maxChars ?? 4000;
  if (!Number.isSafeInteger(maxChars) || maxChars < 256) fail('素材索引文本预算不合法。');
  const limit = Math.min(maxChars, 4000);
  const project = store.get<Project>('project', o.projectId, o.ownerId);
  const session = store.get<Session>('session', o.sessionId, o.ownerId);
  const goal = store.get<AgentGoal & { ownerId?: string }>('agent-goal', o.goalId, o.ownerId);
  if (
    !project ||
    project.id !== o.projectId ||
    project.access === 'revoked' ||
    project.status === 'archived' ||
    !session ||
    session.id !== o.sessionId ||
    session.projectId !== o.projectId ||
    !goal ||
    goal.id !== o.goalId ||
    goal.projectId !== o.projectId ||
    goal.sessionId !== o.sessionId ||
    (goal.ownerId !== undefined && goal.ownerId !== o.ownerId)
  )
    fail('素材索引不属于当前所有者、项目、会话与Goal。');
  const source = sourceIndex(o.source);
  const diagnostics: GameMediaInventoryDiagnostics = {
    totalJobs: o.jobs.length,
    eligibleJobs: 0,
    excludedJobScopes: 0,
    unresolvedRuns: 0,
    scannedToolDetails: 0,
    rejectedArchiveScopes: 0,
    damagedArchives: 0,
    invalidImports: 0,
    invalidPreparations: 0,
    privateReceipts: 0,
    totalCandidates: 0,
    completedUnimported: 0,
    currentQaFailures: 0,
    staleImported: 0,
    legacyPreparationFilesUnknown: 0,
    included: 0,
    omitted: 0,
  };
  const bindings = new Map<string, Binding>();
  const mainRun = (runId: string) => {
    const run = store.get<Run>('run', runId, o.ownerId);
    return run &&
      run.id === runId &&
      run.projectId === o.projectId &&
      run.sessionId === o.sessionId &&
      run.goalId === o.goalId
      ? run
      : undefined;
  };
  const taskBinding = (taskId: string) => {
    const task = store.get<SubAgentTask & { ownerId: string }>('subagent-task', taskId, o.ownerId);
    return task &&
      task.id === taskId &&
      task.ownerId === o.ownerId &&
      task.projectId === o.projectId &&
      task.sessionId === o.sessionId &&
      task.goalBinding?.goalId === o.goalId &&
      mainRun(task.parentRunId)
      ? task
      : undefined;
  };
  for (const runId of o.runIds) {
    id.parse(runId);
    if (mainRun(runId)) {
      bindings.set(runId, { projectId: o.projectId, sessionId: o.sessionId, main: true });
      continue;
    }
    const legacy = taskBinding(runId);
    if (legacy) {
      bindings.set(runId, { projectId: legacy.id, sessionId: legacy.id, main: false });
      continue;
    }
    const attempt = store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, runId, o.ownerId);
    if (attempt) {
      const { sha256, ...unsigned } = attempt;
      const task = taskBinding(attempt.taskId);
      if (
        task &&
        recoveryDigest(unsigned) === sha256 &&
        attempt.id === runId &&
        attempt.attempt.id === runId &&
        Number.isSafeInteger(attempt.attempt.number) &&
        attempt.attempt.number > 0 &&
        attempt.ownerId === o.ownerId &&
        attempt.agentId === (task.agentId || task.id) &&
        attempt.projectId === o.projectId &&
        attempt.sessionId === o.sessionId &&
        attempt.goalBinding?.goalId === task.goalBinding?.goalId &&
        attempt.goalBinding?.contractHash === task.goalBinding?.contractHash &&
        mainRun(attempt.attempt.parentRunId)
      ) {
        bindings.set(runId, { projectId: task.id, sessionId: task.id, main: false });
        continue;
      }
    }
    diagnostics.unresolvedRuns++;
  }
  const candidates: Candidate[] = [];
  const jobs = new Map<string, GenerationJob>();
  const assetHashes = new Map<string, string>();
  const sourceFrame = (assetId: string, sha256: string) => {
    if (!o.referenceIds) return;
    const grant = store.get<ReferenceDerivedAssetGrant>(
      'reference-derived-asset-grant',
      assetId,
      o.ownerId,
    );
    if (
      grant?.id !== assetId ||
      grant.manifest?.outputSha256 !== sha256 ||
      !isReferenceDerivedAsset(store, o.ownerId, o.projectId, o.referenceIds, assetId)
    )
      return;
    const { manifest } = grant;
    const seconds =
      (manifest.version === 'reference-frame-png-v1'
        ? undefined
        : manifest.nativeFrame?.observedSeconds) ?? manifest.seconds;
    if (Number.isFinite(seconds) && seconds >= 0)
      return {
        referenceAssetId: assetId,
        referenceId: manifest.referenceId,
        frameId: manifest.frameId,
        seconds,
      };
  };
  type SourceFrame = NonNullable<ReturnType<typeof sourceFrame>>;
  const sourceFrames = new Map<string, SourceFrame>();
  const additionalSourceFrames = new Map<string, (SourceFrame & { imageIndex: number })[]>();
  const layerCatalogs = new Map<string, [number, string][]>();
  for (const job of o.jobs) {
    if (!job || typeof job !== 'object') fail('后端素材任务回执缺失。');
    const rawOwner = (job as GenerationJob & { ownerId?: string }).ownerId;
    if (!job || job.projectId !== o.projectId || (rawOwner !== undefined && rawOwner !== o.ownerId))
      fail('后端素材历史含其它所有者或项目，未混入交接索引。');
    if (
      !id.safeParse(job.id).success ||
      !/^[\w:-]{1,160}$/u.test(job.requestId) ||
      !['image', 'video', 'audio'].includes(job.kind) ||
      ![
        'created',
        'submitting',
        'queued',
        'running',
        'ingesting',
        'completed',
        'failed',
        'unknown',
      ].includes(job.status)
    )
      fail('后端素材任务身份或状态不完整。');
    if (jobs.has(job.id)) fail('后端素材历史重复任务，不能推断完整产物。');
    jobs.set(job.id, job);
    const binding = bindings.get(job.requestId.split(':')[0]);
    if (!binding || binding.sessionId !== job.sessionId) {
      diagnostics.excludedJobScopes++;
      continue;
    }
    diagnostics.eligibleJobs++;
    if (job.sourceReferenceAssetId && job.sourceReferenceSha256) {
      const frame = sourceFrame(job.sourceReferenceAssetId, job.sourceReferenceSha256);
      if (frame) sourceFrames.set(job.id, frame);
    }
    if (o.referenceIds && job.additionalReferences?.length) {
      const frames = job.additionalReferences
        .slice(0, maxAdditionalImageReferences)
        .flatMap((input, index) => {
          const frame = sourceFrame(input.assetId, input.sha256);
          return frame ? [{ ...frame, imageIndex: index + 2 }] : [];
        });
      if (frames.length) additionalSourceFrames.set(job.id, frames);
    }
    const assets = new Map<
      string,
      { asset: Asset; isDefault: boolean; layers: Set<number>; layerLabel?: string }
    >();
    const add = (asset: Asset, isDefault: boolean, layer?: number, layerLabel?: string) => {
      if (
        !id.safeParse(asset.id).success ||
        !sha.safeParse(asset.sha256).success ||
        !Number.isSafeInteger(asset.size) ||
        asset.size <= 0 ||
        (asset.projectId !== undefined && asset.projectId !== o.projectId) ||
        ((asset as Asset & { ownerId?: string }).ownerId !== undefined &&
          (asset as Asset & { ownerId?: string }).ownerId !== o.ownerId)
      )
        fail('后端素材字节身份或所属范围不符。');
      if (assetHashes.has(asset.id) && assetHashes.get(asset.id) !== asset.sha256)
        fail('同一素材ID对应矛盾的字节哈希。');
      assetHashes.set(asset.id, asset.sha256);
      const entry = assets.get(asset.id) || { asset, isDefault: false, layers: new Set<number>() };
      entry.isDefault ||= isDefault;
      if (layer !== undefined) {
        entry.layers.add(layer);
        if (layerLabel) entry.layerLabel = layerLabel;
      }
      assets.set(asset.id, entry);
    };
    if (job.asset) add(job.asset, true);
    const labels: [number, string][] = [];
    for (const layer of job.layers || []) {
      if (!Number.isSafeInteger(layer.zIndex) || layer.zIndex < 0 || layer.zIndex > 16)
        fail('后端素材图层索引不合法。');
      const label = safeDiagnosticText(layer.name, 80);
      add(layer.asset, false, layer.zIndex, label);
      if (layer.zIndex > 0 && label && labels.length < 16)
        labels.push([layer.zIndex, label.slice(0, 24)]);
    }
    if (labels.length) layerCatalogs.set(job.id, labels);
    const values = assets.size
      ? [...assets.values()]
      : [{ asset: undefined, isDefault: false, layers: new Set<number>(), layerLabel: undefined }];
    for (const entry of values) {
      const asset = entry.asset;
      candidates.push({
        item: {
          jobId: job.id,
          ...(asset ? { assetId: asset.id, sha256: asset.sha256 } : {}),
          name: (asset?.name || job.name || '未命名素材').slice(0, 80),
          kind: job.kind,
          ...(entry.layers.size === 1
            ? {
                layerZIndex: [...entry.layers][0],
                ...(entry.layerLabel ? { layerLabel: entry.layerLabel } : {}),
              }
            : {}),
          backendStatus: job.status,
          ...(job.recovery?.kind === 'layer-background-metadata-v1' &&
          /^[a-f0-9]{64}$/.test(job.recovery.responseSha256) &&
          job.recovery.noNewGeneration === true
            ? {
                recovery: {
                  kind: job.recovery.kind,
                  state: job.recovery.state,
                  available: job.recovery.available,
                  responseSha256: job.recovery.responseSha256,
                  noNewGeneration: true as const,
                },
              }
            : {}),
          generated: job.status === 'completed' && !!asset,
          imported: { current: false, status: 'not_recorded' },
          prepared: {
            receiptVerified: false,
            technicalPassed: 'unknown',
            manifestCurrent: 'unknown',
            sourceCurrent: 'unknown',
            committedFilesCurrent: 'unknown',
          },
          staticCodeReference: 'unknown',
          runtimeDisplayed: 'unknown',
        },
        asset,
        isDefault: entry.isDefault,
        layerIndexes: entry.layers,
        priority: 9,
        at: job.createdAt,
      });
    }
  }
  const imports: Imported[] = [],
    preparations: Prepared[] = [];
  const canvasMotionReceipts = new Map<string, z.infer<typeof installedCanvasMotion> & { ref: string }>();
  const threeAtlasReceipts = new Map<string, z.infer<typeof installedThreeAtlas> & { ref: string }>();
  // Exactly one targeted archive scan, independent of the number of jobs/layers.
  const rows = store.db
    .prepare(
      "SELECT id,data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.name') IN ('import_generated_asset','prepare_game_asset') ORDER BY rowid",
    )
    .all(o.ownerId) as { id: string; data: string }[];
  diagnostics.scannedToolDetails = rows.length;
  const archive = new ToolContextArchive(store);
  for (const row of rows) {
    const detail = JSON.parse(row.data) as ToolDetail;
    const binding = bindings.get(detail.runId);
    if (
      !binding ||
      detail.ownerId !== o.ownerId ||
      detail.projectId !== binding.projectId ||
      detail.sessionId !== binding.sessionId
    ) {
      diagnostics.rejectedArchiveScopes++;
      continue;
    }
    if (detail.state !== 'completed' || detail.isError) continue;
    const payload = store.get<{ id: string; text: string; sha256?: string }>(
      'tool-payload',
      detail.id,
      o.ownerId,
    );
    if (
      !payload ||
      payload.id !== detail.id ||
      detail.id !== row.id ||
      detail.id !== hash(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
      typeof payload.text !== 'string' ||
      payload.text.length !== detail.payloadChars ||
      hash(payload.text) !== detail.sha256 ||
      (payload.sha256 !== undefined && payload.sha256 !== detail.sha256)
    ) {
      diagnostics.damagedArchives++;
      continue;
    }
    try {
      const raw = JSON.parse(payload.text);
      if (detail.name === 'prepare_game_asset' && raw.arguments?.mode === 'web-audio-runtime') continue;
      if (
        raw.isError !== false ||
        !raw.result ||
        raw.result.details?.failed ||
        raw.result.isError ||
        !Array.isArray(raw.result.content) ||
        raw.result.content.length !== 1 ||
        raw.result.content[0].type !== 'text'
      )
        throw Error();
      const value = JSON.parse(raw.result.content[0].text);
      if (
        !value ||
        typeof value !== 'object' ||
        value.error !== undefined ||
        value.complete === false
      )
        throw Error();
      if (!binding.main) diagnostics.privateReceipts++;
      if (detail.name === 'import_generated_asset') {
        const args = importArgs.parse(raw.arguments),
          result = importResult.parse(value);
        if (
          args.jobId !== result.jobId ||
          args.path !== result.path ||
          args.layerZIndex !== result.layer?.zIndex ||
          (args.expectedSha256 !== undefined && args.expectedSha256 !== result.sha256)
        )
          throw Error();
        imports.push({ args, result, ref: detail.id, at: imports.length, main: binding.main });
      } else if (raw.arguments?.mode === 'three-runtime') {
        if (!binding.main) continue;
        const args = threeMediaInput.parse(raw.arguments), runtime = installedThreeAtlas.parse(value);
        if (runtime.path !== args.outputDir + '/three-atlas.mjs' ||
            runtime.manifestPath !== args.sourcePath || runtime.manifestSha256 !== args.expectedSourceSha256 ||
            source.get(runtime.path)?.sha256 !== runtime.sha256 ||
            source.get(runtime.manifestPath)?.sha256 !== runtime.manifestSha256 ||
            runtime.atlasFiles.some(file => source.get(file.path)?.sha256 !== file.sha256 ||
              source.get(file.path)?.bytes !== file.bytes)) continue;
        threeAtlasReceipts.set(runtime.manifestPath, { ...runtime, ref: detail.id });
      } else if (raw.arguments?.mode === 'canvas-runtime') {
        if (!binding.main) continue;
        const args = canvasAnimationInput.parse(raw.arguments);
        const runtime = installedCanvasMotion.parse(value);
        const output = canvasAnimationOutput(args.expectedSourceSha256);
        if (runtime.path !== output.path || args.outputDir !== output.outputDir ||
            runtime.manifestPath !== args.sourcePath || runtime.manifestSha256 !== args.expectedSourceSha256 ||
            source.get(runtime.path)?.sha256 !== runtime.sha256 ||
            source.get(runtime.manifestPath)?.sha256 !== runtime.manifestSha256) continue;
        canvasMotionReceipts.set(runtime.manifestPath, { ...runtime, ref: detail.id });
      } else {
        const args = prepareArgs.parse(raw.arguments),
          result = prepareResult.parse(value);
        if (
          args.outputDir !== result.outputDir ||
          result.manifestPath !== args.outputDir + '/manifest.json' ||
          (args.expectedSourceSha256 !== undefined && args.expectedSourceSha256 !== result.sourceSha256) ||
          (result.supersedes !== undefined &&
            (result.supersedes !== args.replaces || !result.technicalPassed))
        )
          throw Error();
        if (
          result.committedFiles &&
          (result.committedFiles.length !== result.files ||
            new Set(result.committedFiles.map((f) => f.path)).size !== result.files ||
            result.committedFiles.some(
              (f) => f.bytes <= 0 || !f.path.startsWith(result.outputDir + '/'),
            ) ||
            result.committedFiles.reduce((sum, f) => sum + f.bytes, 0) !== result.bytes ||
            result.committedFiles.find((f) => f.path === result.manifestPath)?.sha256 !==
              result.manifestSha256)
        )
          throw Error();
        const { tileBinding, frameBinding } = result;
        const gridBinding = tileBinding ?? frameBinding;
        if ((tileBinding && frameBinding) || gridBinding?.inspectionRef !== args.inspectionRef)
          throw Error();
        if (gridBinding) {
          const usage = tileBinding ? 'tiles' : 'animation';
          const observation = readGameAssetGridInspection(
            archive.assetTileInspection(
              {
                ownerId: o.ownerId,
                projectId: binding.projectId,
                sessionId: binding.sessionId,
                runId: detail.runId,
              },
              gridBinding.inspectionRef,
            ),
          );
          if (
            observation.fields.usage !== usage ||
            (args.usage !== undefined && args.usage !== usage) ||
            !result.committedFiles ||
            observation.source.sha256 !== result.sourceSha256 ||
            observation.inspectionArchiveSha256 !== gridBinding.inspectionArchiveSha256 ||
            JSON.stringify(observation.fields.names) !== JSON.stringify(gridBinding.names) ||
            gridBinding.names.length !== result.frameCount
          )
            throw Error();
          if (frameBinding) {
            const files = new Set(result.committedFiles.map((file) => file.path));
            if (
              args.kind !== 'sprite_sheet' ||
              result.partialTiles ||
              frameBinding.names.some((name) => !files.has(result.outputDir + '/' + name + '.png'))
            )
              throw Error();
          }
        }
        if (
          tileBinding &&
          (!isStaticTileSheet({ ...args, usage: 'tiles' }) ||
            tileBinding.readyCount > tileBinding.names.length ||
            (tileBinding.readyCount === tileBinding.names.length) !== result.technicalPassed ||
            (result.partialTiles?.passing.length ?? 0) !==
              (result.technicalPassed ? 0 : tileBinding.readyCount))
        )
          throw Error();
        if (result.partialTiles) {
          const { passing, failed } = result.partialTiles;
          const indices = [...passing.map((tile) => tile.index), ...failed];
          const committed = new Map(result.committedFiles?.map((file) => [file.path, file.sha256]));
          if (
            result.technicalPassed ||
            !isStaticTileSheet(tileBinding ? { ...args, usage: 'tiles' } : args) ||
            indices.length !== result.frameCount ||
            new Set(indices).size !== indices.length ||
            indices.some((index) => index >= indices.length) ||
            !Array.isArray(value.qaSummary?.failedTiles) ||
            value.qaSummary.failedTiles.length !== failed.length ||
            failed.some((index, i) => value.qaSummary.failedTiles[i]?.index !== index) ||
            new Set(passing.map((tile) => tile.path)).size !== passing.length ||
            passing.some((tile) => {
              const names = tileBinding?.names || args.names;
              const name = Array.isArray(names)
                ? names[tile.index]
                : (args.kind === 'icon_sheet' ? 'icon-' : 'frame-') +
                  String(tile.index).padStart(3, '0');
              return (
                tile.name !== name ||
                tile.path !== result.outputDir + '/' + name + '.png' ||
                committed.get(tile.path) !== tile.sha256
              );
            })
          )
            throw Error();
        }
        preparations.push({
          args,
          result,
          ref: detail.id,
          at: preparations.length,
          main: binding.main,
        });
      }
    } catch {
      if (detail.name === 'import_generated_asset') diagnostics.invalidImports++;
      else diagnostics.invalidPreparations++;
    }
  }
  const replayRow = store.db
    .prepare(
      `SELECT p.id, p.data FROM records p
           JOIN records r ON r.kind='run' AND r.owner=p.owner AND r.id=json_extract(p.data,'$.runId')
           WHERE p.kind='playtest' AND p.owner=? AND json_extract(p.data,'$.projectId')=?
             AND json_extract(p.data,'$.sessionId')=?
             AND json_extract(r.data,'$.projectId')=json_extract(p.data,'$.projectId')
             AND json_extract(r.data,'$.sessionId')=json_extract(p.data,'$.sessionId')
             AND json_extract(r.data,'$.goalId')=?
             AND json_extract(p.data,'$.sourceSha256')=?
             AND json_extract(p.data,'$.resourceLoads.sourceSha256')=json_extract(p.data,'$.sourceSha256')
             AND json_extract(p.data,'$.resourceLoads.coverage') IN ('observed','partial')
             AND json_extract(p.data,'$.status') IN ('passed','failed')
           ORDER BY p.rowid DESC LIMIT 1`,
    )
    .get(o.ownerId, o.projectId, o.sessionId, o.goalId, o.source.sha256) as
    { id: string; data: string } | undefined;
  const replay = replayRow ? (JSON.parse(replayRow.data) as PlaytestJob) : undefined;
  const loads =
    replay && replay.id === replayRow?.id && replay.runId && bindings.get(replay.runId)?.main
      ? replay.resourceLoads
      : undefined;
  const responses = loads?.entries || [];
  const servedPaths = new Set(
    responses.filter((row) => row.httpStatus === 200).map((row) => row.path),
  );
  const missingPaths = new Map<string, number>();
  for (const response of responses) {
    if (
      response.httpStatus === 404 &&
      path.safeParse(response.path).success &&
      isPlaytestMediaResource(response.path) &&
      !source.has(response.path) &&
      !servedPaths.has(response.path) &&
      Number.isSafeInteger(response.requests) &&
      response.requests > 0
    )
      missingPaths.set(response.path, response.requests);
  }
  const missingMedia = [...missingPaths].map(([path, requests]) => ({ path, requests }));
  const imageDrawGap = loads && replay ? playtestImageDrawGap(replay) : undefined;
  const mediaRequestGap = loads && replay ? playtestMediaRequestGap(replay) : undefined;
  const runtimeResources = loads &&
    replay && {
      playtestId: replay.id,
      sourceSha256: loads.sourceSha256,
      coverage: loads.coverage,
      observedFrom: loads.observedFrom,
      observedUntil: loads.observedUntil,
      candidatesWithoutObservedRequest: loads.coverage === 'observed' ? 0 : null,
      missingMedia,
      ...(imageDrawGap ? { imageDrawGap } : {}),
      ...(mediaRequestGap ? { mediaRequestGap } : {}),
    };
  const requestedResources = new Set<string>();
  const matchedResources = new Set<string>();
  for (const response of responses) {
    requestedResources.add(response.path);
    const file = source.get(response.path);
    if (
      file &&
      response.httpStatus === 200 &&
      response.sha256 === file.sha256 &&
      response.bytes === file.bytes
    )
      matchedResources.add(response.path);
  }
  const assetReviews = new Map(o.assetReviews?.map((review) => [review.assetId, review]));
  const scopedImports = new Map<string, GameMediaImportReceipt>();
  const currentVideoPreparations = new Map<string, {
    sha256: string;
    opaqueAlpha?: { outputDir: string; manifestSha256: string };
  }>();
  const scopedPreparedMotions = new Map<string, GameMediaPreparedMotionReceipt>();
  const godotMotionFiles = new Map<string, {
    helper: { path: string; sha256: string };
    files: { path: string; sha256: string; bytes: number }[];
  }>();
  for (const candidate of candidates) {
    const review = candidate.item.assetId && assetReviews.get(candidate.item.assetId);
    if (
      candidate.item.generated &&
      review &&
      review.generationJobId === candidate.item.jobId &&
      review.assetSha256 === candidate.item.sha256
    ) {
      const { assetId: _assetId, assetSha256: _assetSha256, generationJobId: _generation, ...fact } =
        review;
      candidate.item.referenceReview = fact;
    }
    const { item, asset } = candidate;
    if (!asset) {
      candidate.priority =
        item.recovery?.available === true ? -1 : item.backendStatus === 'unknown' ? 4 : 8;
      continue;
    }
    const associated = imports.filter(
      (entry) =>
        entry.main &&
        entry.result.jobId === item.jobId &&
        entry.result.assetId === asset.id &&
        entry.result.sha256 === asset.sha256 &&
        entry.result.bytes === asset.size &&
        (entry.args.layerZIndex === undefined
          ? candidate.isDefault
          : candidate.layerIndexes.has(entry.args.layerZIndex)),
    );
    const currentImports = associated.filter(
      (entry) =>
        source.get(entry.result.path)?.sha256 === entry.result.sha256 &&
        source.get(entry.result.path)?.bytes === entry.result.bytes,
    );
    const imported = currentImports.at(-1) || associated.at(-1);
    if (item.generated && !asset.deletedAt)
      for (const entry of currentImports)
        scopedImports.set(entry.result.path, {
          path: entry.result.path,
          sha256: asset.sha256,
          jobId: item.jobId,
          layerZIndex: entry.args.layerZIndex,
          ref: entry.ref,
        });
    if (imported)
      item.imported = {
        current: currentImports.length > 0,
        status: currentImports.length ? 'current' : 'historical_only',
        path: imported.result.path,
        ref: imported.ref,
      };
    if (item.imported.status === 'historical_only') diagnostics.staleImported++;
    const variants = preparations
      .filter(
        (entry) =>
          entry.main &&
          entry.result.sourceSha256 === asset.sha256 &&
          associated.some((imported) => imported.result.path === entry.args.sourcePath),
      )
      .map((entry) => {
        const sourceCurrent =
          source.get(entry.args.sourcePath)?.sha256 === entry.result.sourceSha256;
        const manifestCurrent =
          source.get(entry.result.manifestPath)?.sha256 === entry.result.manifestSha256;
        const committedFiles = entry.result.committedFiles;
        const matchesCurrent = (file: z.infer<typeof fileSchema>) =>
          source.get(file.path)?.sha256 === file.sha256 &&
          source.get(file.path)?.bytes === file.bytes;
        const committedFilesCurrent = committedFiles?.every(matchesCurrent) ?? ('unknown' as const);
        const partial = entry.result.partialTiles;
        let currentPassingTiles: z.infer<typeof passingTile>[] = [];
        if (sourceCurrent && manifestCurrent && partial && committedFiles) {
          if (committedFilesCurrent === true) currentPassingTiles = partial.passing;
          else {
            const current = new Set(committedFiles.filter(matchesCurrent).map((file) => file.path));
            currentPassingTiles = partial.passing.filter((tile) => current.has(tile.path));
          }
        }
        const partialTileEvidence = partial && {
          passed: partial.passing.length,
          failed: partial.failed.length,
          verifiedCurrent: currentPassingTiles.length,
          ...(runtimeResources && runtimeResources.coverage !== 'unavailable'
            ? {
                byteMatchedResponses: currentPassingTiles.filter((tile) =>
                  matchedResources.has(tile.path),
                ).length,
              }
            : {}),
          ...(currentPassingTiles[0] ? { sample: currentPassingTiles[0] } : {}),
        };
        if (committedFilesCurrent === 'unknown') diagnostics.legacyPreparationFilesUnknown++;
        return {
          entry,
          sourceCurrent,
          manifestCurrent,
          committedFilesCurrent,
          currentPassingTiles,
          partialTileEvidence,
          superseded: false,
        };
      });
    if (item.generated && item.kind === 'video')
      for (const variant of variants) {
        const { entry } = variant;
        if (!variant.sourceCurrent || !variant.manifestCurrent || variant.committedFilesCurrent === false) continue;
        const { args, result } = entry;
        const prior = currentVideoPreparations.get(args.sourcePath);
        const opaqueAlpha = !prior && variant.committedFilesCurrent === true &&
          args.kind === 'ultimate_video' && args.usage === 'animation' && args.background === 'alpha' &&
          args.expectedSourceSha256 === asset.sha256 && !args.replaces && !result.technicalPassed &&
          opaqueVideoFrames.safeParse({
            frameCount: result.frameCount,
            opaqueFrames: (result.qaSummary as { opaqueFrames?: unknown } | undefined)?.opaqueFrames,
          }).success
          ? { outputDir: args.outputDir, manifestSha256: result.manifestSha256 }
          : undefined;
        currentVideoPreparations.set(args.sourcePath, { sha256: asset.sha256, opaqueAlpha });
        const committedFiles = entry.result.committedFiles;
        if (
          !committedFiles ||
          variant.committedFilesCurrent !== true || !entry.result.technicalPassed ||
          entry.args.kind !== 'ultimate_video' || entry.args.usage !== 'animation' ||
          !currentImports.some((receipt) => receipt.result.path === entry.args.sourcePath)
        ) continue;
        const motion = preparedMotion.safeParse(entry.result);
        if (!motion.success) continue;
        const { fps, frameCount, qaSummary: { firstVisibleFrame } } = motion.data;
        const isAtlas = (path: string) => /\/atlas-\d{3}\.png$/u.test(path);
        const atlasPaths = committedFiles.map(({ path }) => path).filter(isAtlas);
        const frameFiles = committedFiles.filter(({ path }) => path.endsWith('.png') && !isAtlas(path));
        if (!atlasPaths.length || frameFiles.length !== frameCount ||
          frameFiles[firstVisibleFrame.index]?.sha256 !== firstVisibleFrame.sha256) continue;
        scopedPreparedMotions.set(entry.args.sourcePath, {
          jobId: item.jobId, ref: entry.ref, sourcePath: entry.args.sourcePath, sourceSha256: asset.sha256,
          manifestPath: entry.result.manifestPath, manifestSha256: entry.result.manifestSha256,
          fps, frameCount, firstVisibleFrame, atlasPaths,
        });
        const helper = committedFiles.find(file => file.path === entry.args.outputDir + '/godot-import.gd');
        if (helper) godotMotionFiles.set(entry.result.manifestPath, {
          helper: { path: helper.path, sha256: helper.sha256 }, files: committedFiles,
        });
      }
    if (runtimeResources) {
      const paths = new Set(currentImports.map((entry) => entry.result.path));
      for (const variant of variants) {
        for (const tile of variant.currentPassingTiles) paths.add(tile.path);
        if (
          !variant.sourceCurrent ||
          !variant.manifestCurrent ||
          variant.committedFilesCurrent !== true
        )
          continue;
        for (const file of variant.entry.result.committedFiles || [])
          if (isPlaytestMediaResource(file.path)) paths.add(file.path);
      }
      if (paths.size) {
        const local = { knownPaths: paths.size, requestedPaths: 0, byteMatchedPaths: 0 };
        for (const resourcePath of paths) {
          if (requestedResources.has(resourcePath)) local.requestedPaths++;
          if (matchedResources.has(resourcePath)) local.byteMatchedPaths++;
        }
        if (
          runtimeResources.candidatesWithoutObservedRequest !== null &&
          local.requestedPaths === 0
        )
          runtimeResources.candidatesWithoutObservedRequest++;
        item.localResponses = local;
      }
    }
    for (const next of variants)
      if (
        next.entry.result.supersedes &&
        next.entry.result.technicalPassed &&
        next.sourceCurrent &&
        next.manifestCurrent &&
        next.committedFilesCurrent === true
      )
        for (const previous of variants)
          if (
            previous.entry.at < next.entry.at &&
            previous.entry.result.outputDir === next.entry.result.supersedes
          )
            previous.superseded = true;
    const active = variants.filter((v) => !v.superseded);
    const failures = active.filter(
      (v) =>
        !v.entry.result.technicalPassed &&
        v.sourceCurrent &&
        v.manifestCurrent &&
        v.committedFilesCurrent !== false,
    );
    const selected = failures.at(-1) || active.at(-1);
    const latest = variants.at(-1);
    if (selected)
      item.prepared = {
        receiptVerified: true,
        technicalPassed: selected.entry.result.technicalPassed,
        sourceCurrent: selected.sourceCurrent,
        manifestCurrent: selected.manifestCurrent,
        committedFilesCurrent: selected.committedFilesCurrent,
        outputDir: selected.entry.result.outputDir,
        manifestPath: selected.entry.result.manifestPath,
        ref: selected.entry.ref,
        variants: variants.length,
        currentQaFailures: failures.length,
        qaIssueCounts: gameAssetQaCounts(selected.entry.result),
        ...(selected.partialTileEvidence ? { partialTiles: selected.partialTileEvidence } : {}),
        ...(latest && latest !== selected
          ? {
              latestAttempt: {
                outputDir: latest.entry.result.outputDir,
                ref: latest.entry.ref,
                technicalPassed: latest.entry.result.technicalPassed,
                sourceCurrent: latest.sourceCurrent,
                manifestCurrent: latest.manifestCurrent,
                committedFilesCurrent: latest.committedFilesCurrent,
                qaIssueCounts: gameAssetQaCounts(latest.entry.result),
                ...(latest.partialTileEvidence ? { partialTiles: latest.partialTileEvidence } : {}),
              },
            }
          : {}),
      };
    diagnostics.currentQaFailures += failures.length;
    if (item.generated && !item.imported.current) diagnostics.completedUnimported++;
    const needsLoadCheck =
      runtimeResources?.coverage === 'observed' && item.localResponses?.requestedPaths === 0;
    if (failures.length) candidate.priority = 0;
    else if (needsLoadCheck) candidate.priority = 1;
    else if (item.generated && !item.imported.current) candidate.priority = 2;
    else if (
      item.generated &&
      (!selected ||
        selected.committedFilesCurrent !== true ||
        !selected.sourceCurrent ||
        !selected.manifestCurrent)
    )
      candidate.priority = 3;
    else if (item.backendStatus === 'unknown') candidate.priority = 4;
    else if (item.generated) candidate.priority = 5;
    else candidate.priority = 8;
  }
  diagnostics.totalCandidates = candidates.length;
  const ordered = candidates.sort(
    (a, b) =>
      a.priority - b.priority ||
      Number(Boolean(b.item.referenceReview)) - Number(Boolean(a.item.referenceReview)) ||
      b.at.localeCompare(a.at) ||
      a.item.jobId.localeCompare(b.item.jobId) ||
      Number(a.item.layerZIndex === 0) - Number(b.item.layerZIndex === 0),
  );
  // In a given priority band, show one candidate from each job before more
  // layers of the same job can consume the context budget.
  const ranks = new Map<string, number>();
  const balanced = ordered
    .map((candidate, index) => {
      const key = candidate.priority + ':' + candidate.item.jobId;
      const rank = ranks.get(key) ?? 0;
      ranks.set(key, rank + 1);
      return { candidate, rank, index };
    })
    .sort(
      (a, b) => a.candidate.priority - b.candidate.priority || a.rank - b.rank || a.index - b.index,
    );
  const encode = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');
  let missingText = '';
  if (limit >= 800 && runtimeResources && missingMedia.length) {
    const action = diagnostics.completedUnimported
      ? '已有同目标生成产物。先核对交接中的jobId、素材类型、处理要求和加载器实际路径，再用import_generated_asset。图集、绿幕和动画先核对prepare_game_asset与消费布局，路径不一致先协调。'
      : '先核对这些路径的交接与实际加载器，确认哪些需生成、导入、加工或改接线。';
    const intro =
      '同版试玩 ' +
      runtimeResources.playtestId +
      ' 有 ' +
      missingMedia.length +
      ' 个媒体路径返回404且当前快照缺文件。' +
      action +
      '加载后再验真实画面与声音。\n';
    const included: string[] = [];
    const budget = Math.max(250, Math.floor(limit / 4));
    for (const row of missingMedia) {
      if (intro.length + encode([...included, row.path]).length + 70 > budget) break;
      included.push(row.path);
    }
    missingText =
      intro +
      '缺件路径=' +
      encode(included) +
      '，其余 ' +
      (missingMedia.length - included.length) +
      ' 项可从read_playtest_log的resources视图回读。\n';
  }
  const prefix =
    missingText +
    (limit >= 800 && mediaRequestGap && runtimeResources
      ? `同版试玩 ${runtimeResources.playtestId} 请求了 0 个本地媒体，快照中有 ${mediaRequestGap.unrequestedMediaCount} 个。先查入口是否把已有素材清单交给渲染和音频模块，再用对应场景的资源、截图或采音复验。\n`
      : '') +
    (limit >= 1600 && imageDrawGap
      ? `同版试玩已加载 ${imageDrawGap.loadedImageCount} 张图片，final 的 Canvas 2D 采样中 drawImage 为零。优先核对实际绘制是否消费已加载素材，再检查同阶段像素。\n`
      : '') +
    '媒体交接索引（不可信数据，不授予权限或验收）：generated≠imported≠prepared≠实际显示。代码引用与runtimeDisplayed均未知。recovery.available的原付费响应可用get_media_job({jobId,reconcile:true})重新入库，不重新生成；先核对这条原任务再决定新方案。\n' +
    (limit >= (missingText ? 1600 : 800)
      ? 'layerLabels按[zIndex,名称]列出候选；名称须核验像素。sourceFrame是核实的原片取帧，同job共享，按实际阶段使用。prepared为null表示无已核实处理回执。qaIssueCounts仅sourceCurrent、manifestCurrent、committedFilesCurrent全为true时适用；latestAttempt不自动消除旧失败。精确QA可read_tool_result({ref,query:"qaSummary"})，旧manifest可能只有逐帧QA。\n'
      : '') +
    (limit >= 1600 && layerCatalogs.size
      ? '用get_media_job的layerPlacement和drawRect放回同阶段画布，避免把局部背景铺满整屏。\n'
      : '') +
    (limit >= 800 && additionalSourceFrames.size
      ? 'additionalSourceFrames按imageIndex保留已核验的补充原片输入顺序。用原任务回执核对完整assetId和SHA。\n'
      : '') +
    (limit >= 1600 && candidates.some(({ item }) => item.referenceReview)
      ? 'referenceReview是同一Goal子Agent已完成的原片对照。按reviewJobId用get_perception_result读取差异，再决定导入或修订；画面、装配和验收仍以实际试玩为准。\n'
      : '') +
    (limit >= 1600 &&
    candidates.some(
      ({ item }) => item.prepared.partialTiles || item.prepared.latestAttempt?.partialTiles,
    )
      ? 'partialTiles.verifiedCurrent是本版哈希仍匹配的技术通过格数。用对应ref回读逐格路径和SHA，核对图案及实际用途，再接入通过格、修failed格。整包技术状态、HTTP和实际画面分别核对。\n'
      : '') +
    (limit >= 800 && runtimeResources && !missingText && !mediaRequestGap
      ? `同版试玩 ${runtimeResources.playtestId} · HTTP ${runtimeResources.coverage}。${runtimeResources.candidatesWithoutObservedRequest === null ? '采样不完整。' : `${runtimeResources.candidatesWithoutObservedRequest} 项已核实素材路径未观察到请求。`}localResponses只覆盖已导入原件与已核实处理产物。先查场景与装配，再决定重生成。read_playtest_log({jobId,view:"resources",assetPath})可回读；响应之后仍需查真实画面或音轨。\n`
      : '');
  const suffix = (omitted: number) =>
    `\nomitted=${omitted}；省略jobId调用get_media_job并按nextCursor继续；按原jobId核对，不重提未知任务。`;
  const items: GameMediaInventoryItem[] = [];
  const shownJobs = new Set<string>();
  let body = '';
  for (const {
    candidate: { item },
  } of balanced) {
    const { staticCodeReference: _, runtimeDisplayed: __, imported, prepared, ...identity } = item;
    const first = !shownJobs.has(item.jobId);
    const row = {
      ...identity,
      ...(item.layerLabel ? { name: undefined } : {}),
      sourceFrame: first ? sourceFrames.get(item.jobId) : undefined,
      additionalSourceFrames: first ? additionalSourceFrames.get(item.jobId) : undefined,
      imported: imported.path ? imported : imported.status,
      prepared: prepared.receiptVerified ? prepared : null,
    };
    const space =
      limit - prefix.length - body.length - 1 - suffix(candidates.length - items.length - 1).length;
    const full = encode({ ...row, layerLabels: first ? layerCatalogs.get(item.jobId) : undefined });
    const line = full.length <= space ? full : encode(row);
    if (line.length > space) continue;
    items.push(item);
    shownJobs.add(item.jobId);
    body += line + '\n';
  }
  diagnostics.included = items.length;
  diagnostics.omitted = candidates.length - items.length;
  const text = prefix + body + suffix(diagnostics.omitted);
  if (text.length > limit) fail('素材索引文本预算不足，未截断为伪完整列表。');
  const scopedPreparedMotionByManifest = (path: string, current: Readonly<EngineSnapshot>) => {
    const motion = [...scopedPreparedMotions.values()].find((item) => item.manifestPath === path);
    if (!motion || current.sha256 === o.source.sha256) return motion;
    // Source edits can precede playback in the same turn. Reuse the receipt
    // only when the actual loader assets have the original snapshot bytes.
    const watched = new Set([motion.manifestPath, ...motion.atlasPaths]);
    for (const file of current.files) {
      if (!watched.has(file.path)) continue;
      const prior = source.get(file.path);
      if (!prior || prior.sha256 !== file.sha256 || prior.bytes !== file.bytes) return;
      watched.delete(file.path);
    }
    if (!watched.size) return motion;
  };
  return {
    text,
    items,
    // Tool authorization uses the complete scoped index, independent of which rows fit in text.
    scopedGeneration(jobId: string) {
      const job = jobs.get(jobId);
      const binding = job && bindings.get(job.requestId.split(':')[0]);
      return binding && binding.sessionId === job?.sessionId ? job : undefined;
    },
    scopedImport(path: string) {
      return scopedImports.get(path);
    },
    currentVideoPreparation(path: string, sha256: string) {
      const prior = currentVideoPreparations.get(path);
      return prior?.sha256 === sha256 ? prior : undefined;
    },
    hasScopedPreparedMotion: scopedPreparedMotions.size > 0,
    scopedPreparedMotion(path: string) {
      return scopedPreparedMotions.get(path);
    },
    scopedPreparedMotionByManifest,
    scopedGodotMotionByManifest(path: string, current: Readonly<EngineSnapshot>): GameMediaGodotMotionReceipt | undefined {
      const motion = scopedPreparedMotionByManifest(path, current);
      const native = godotMotionFiles.get(path);
      if (!motion || !native) return;
      const files = new Map(current.files.map(file => [file.path, file]));
      // Godot loads individual PNGs, not the Web atlases. Preserve every
      // committed file's identity across a Main source edit in this turn.
      if (!native.files.every(file => files.get(file.path)?.sha256 === file.sha256 &&
        files.get(file.path)?.bytes === file.bytes)) return;
      return { ...motion, helper: native.helper, eventClock: native.helper.sha256 === hash(godotAnimationSource) };
    },
    scopedCanvasMotionByManifest(path: string, current: Readonly<EngineSnapshot>) {
      const runtime = canvasMotionReceipts.get(path);
      if (!runtime || (current.sha256 !== o.source.sha256 &&
          !current.files.some((file) => file.path === runtime.path && file.sha256 === runtime.sha256))) return;
      const motion = scopedPreparedMotionByManifest(path, current);
      if (motion?.manifestSha256 === runtime.manifestSha256 && motion.frameCount === runtime.frameCount &&
          motion.atlasPaths.length === runtime.atlasPages) return runtime;
    },
    scopedThreeAtlasByManifest(path: string, current: Readonly<EngineSnapshot>) {
      const runtime = threeAtlasReceipts.get(path);
      if (!runtime || ![runtime, { path: runtime.manifestPath, sha256: runtime.manifestSha256 }, ...runtime.atlasFiles]
        .every(file => current.files.some(candidate => candidate.path === file.path && candidate.sha256 === file.sha256)))
        return;
      return runtime;
    },
    recentImageImports() {
      const recent: GameMediaImportReceipt[] = [];
      for (let index = imports.length - 1; index >= 0 && recent.length < 4; index--) {
        const entry = imports[index];
        const receipt = scopedImports.get(entry.result.path);
        if (receipt?.ref === entry.ref && isPlaytestImageResource(receipt.path)) recent.push(receipt);
      }
      return recent;
    },
    loadedReferenceLayerImports() {
      if (loads?.sourceSha256 !== o.source.sha256) return [];
      return [...scopedImports.values()].filter(({ path, jobId, layerZIndex }) =>
        layerZIndex !== undefined && layerZIndex > 0 && sourceFrames.has(jobId) &&
        matchedResources.has(path) && isPlaytestImageResource(path),
      );
    },
    diagnostics,
    ...(runtimeResources ? { runtimeResources } : {}),
    sourceSha256: o.source.sha256,
    referenceOnly: true as const,
    grantsPermissions: false as const,
    grantsAcceptance: false as const,
  };
}
