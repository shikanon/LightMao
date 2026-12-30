import { taskDetails } from './tool-feedback.ts';
import { createHash } from 'node:crypto';
import { referenceScopeError } from './reference-scope-recovery.ts';
import { referenceFramePage, referenceFrameIndexEntrySchema, type referenceFramePageOptions } from './reference-frame-page.ts';
import { Type } from 'typebox';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  RECORD_CONTEXT_JSON,
  REFERENCE_FRAME_REFERENCE_ID,
  type Store,
} from '../../packages/shared/store.ts';
import type { Asset } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import { decodePng, encodePng } from '../../packages/shared/rgba-png.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { ReferenceMediaService } from './reference-media.ts';
import { referenceForeground, referenceForegroundVersion } from './reference-foreground.ts';
import {
  readReferenceWindowFrame,
  referenceFrameFromEvidence,
} from './reference-window-contract.ts';

const grantKind = 'reference-derived-asset-grant',
  intentKind = 'reference-frame-export-intent';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const locks = new WeakMap<Store, Map<string, Promise<unknown>>>();
type Crop = { x: number; y: number; width: number; height: number };
type LegacyManifest = {
  version: 'reference-frame-png-v1';
  referenceId: string;
  sourceSha256: string;
  frameId: string;
  frameSha256: string;
  seconds: number;
  sourceFrameDimensions: { width: number; height: number };
  crop: Crop | null;
  outputSha256: string;
  outputBytes: number;
  width: number;
  height: number;
  ffmpegSha256: string;
};
type DecodedManifest = Omit<LegacyManifest, 'version'> & {
  resolution: 'sample' | 'native';
  encoding: 'sample-keyframe-jpeg-rgba-png' | 'native-video-frame-rgba-png';
  sampleFrameDimensions: { width: number; height: number };
  nativeFrame?: {
    requestedSeconds: number;
    observedSeconds: number;
    width: number;
    height: number;
    decodedPngSha256: string;
    sourceVideoSha256: string;
  };
};
type ReferenceWindow = NonNullable<ReturnType<typeof readReferenceWindowFrame>>['window'];
type NativeManifest = DecodedManifest & (
  { version: 'reference-frame-png-v2' } | { version: 'reference-frame-png-v3'; window: ReferenceWindow }
);
type SourceReceipt = { assetId: string; manifestSha256: string; sha256: string };
type ForegroundManifest = Omit<DecodedManifest, 'resolution' | 'encoding'> & {
  version: 'reference-foreground-png-v1';
  resolution: 'native';
  encoding: 'native-reference-foreground-rgba-png';
  window?: ReferenceWindow;
  foreground: {
    algorithm: typeof referenceForegroundVersion;
    subject: SourceReceipt;
    background: SourceReceipt;
    qa: ReturnType<typeof referenceForeground>['qa'];
  };
};
type Manifest = LegacyManifest | NativeManifest | ForegroundManifest;
const windowOf = (manifest: Manifest) =>
  'window' in manifest ? manifest.window : undefined;
const resolutionOf = (manifest: Manifest) =>
  manifest.version === 'reference-frame-png-v1' ? 'sample' : manifest.resolution;
const encodingOf = (manifest: Manifest) =>
  manifest.version === 'reference-frame-png-v1'
    ? 'sample-keyframe-jpeg-rgba-png'
    : manifest.encoding;
export interface ReferenceDerivedAssetGrant {
  id: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  scope: 'model-reference-only';
  manifest: Manifest;
  manifestSha256: string;
  createdAt: string;
}
type Intent = {
  id: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  manifest: Manifest;
  status: 'prepared' | 'uploading' | 'unknown' | 'completed';
  createdAt: string;
};
const selected = (ids: ReadonlySet<string> | readonly string[], id: string) =>
  Array.isArray(ids) ? ids.includes(id) : (ids as ReadonlySet<string>).has(id);
type NativeCropManifest = NativeManifest & {
  resolution: 'native'; crop: Crop; nativeFrame: NonNullable<DecodedManifest['nativeFrame']>;
};
const nativeCrop = (manifest: Manifest): manifest is NativeCropManifest =>
  (manifest.version === 'reference-frame-png-v2' || manifest.version === 'reference-frame-png-v3') &&
  manifest.resolution === 'native' && !!manifest.crop && !!manifest.nativeFrame;
const sourceReceipt = (grant: ReferenceDerivedAssetGrant): SourceReceipt => ({
  assetId: grant.id, manifestSha256: grant.manifestSha256, sha256: grant.manifest.outputSha256,
});
const compatibleForegroundPair = (subject: NativeCropManifest, background: NativeCropManifest) => {
  const gap = Math.abs(subject.nativeFrame.observedSeconds - background.nativeFrame.observedSeconds);
  return subject.referenceId === background.referenceId && subject.sourceSha256 === background.sourceSha256 &&
    subject.ffmpegSha256 === background.ffmpegSha256 && hash(subject.crop) === hash(background.crop) &&
    gap > 0 && gap <= 2;
};

const frameSelector = z.object({
  referenceId: z.uuid(),
  frameId: z
    .string()
    .regex(/^[\w-]{1,80}$/u)
    .optional(),
  windowIntentId: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  observation: z
    .object({
      jobId: z.uuid(),
      evidenceId: z.string().regex(/^[\w-]{1,80}$/u),
    })
    .strict()
    .optional(),
});
const frameSelectorParameters = {
  referenceId: Type.String(),
  frameId: Type.Optional(Type.String()),
  windowIntentId: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
  observation: Type.Optional(
    Type.Object(
      { jobId: Type.String(), evidenceId: Type.String() },
      { additionalProperties: false },
    ),
  ),
};

function currentReferenceGrant(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  assetId: string,
  allowForeground = true,
): ReferenceDerivedAssetGrant | undefined {
  const grant = store.get<ReferenceDerivedAssetGrant>(grantKind, assetId, owner);
  if (
    !grant ||
    grant.id !== assetId ||
    grant.ownerId !== owner ||
    grant.projectId !== project ||
    grant.scope !== 'model-reference-only' ||
    !grant.manifest ||
    grant.manifestSha256 !== hash(grant.manifest) ||
    !selected(referenceIds, grant.manifest.referenceId)
  )
    return;
  if (grant.manifest.version === 'reference-foreground-png-v1' &&
    (!allowForeground || !foregroundLineageCurrent(store, owner, project, referenceIds, grant.manifest))) return;
  const reference = store.get<ReferenceMedia>('reference-media', grant.manifest.referenceId, owner);
  const window = windowOf(grant.manifest),
    selection =
      reference && window
        ? readReferenceWindowFrame(store, owner, reference, window.intentId, grant.manifest.frameId)
        : undefined,
    frame = window
      ? selection?.frame
      : reference?.frames.find((frame) => frame.id === grant.manifest.frameId);
  if (grant.manifest.version === 'reference-frame-png-v3' && !window) return;
  if (window && (!selection || hash(selection.window) !== hash(window))) return;
  return !!reference &&
    reference.projectId === project &&
    reference.status === 'ready' &&
    reference.sha256 === grant.manifest.sourceSha256 &&
    !!frame &&
    frame.sha256 === grant.manifest.frameSha256 &&
    frame.seconds === grant.manifest.seconds
    ? grant
    : undefined;
}

function foregroundLineageCurrent(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  manifest: ForegroundManifest,
) {
  if (!manifest.foreground?.subject || !manifest.foreground?.background) return false;
  const { subject, background, qa, algorithm } = manifest.foreground;
  const a = currentReferenceGrant(store, owner, project, referenceIds, subject.assetId, false);
  const b = currentReferenceGrant(store, owner, project, referenceIds, background.assetId, false);
  return !!a && !!b && nativeCrop(a.manifest) && nativeCrop(b.manifest) &&
    compatibleForegroundPair(a.manifest, b.manifest) &&
    algorithm === referenceForegroundVersion && qa?.technicalPassed === true &&
    hash(sourceReceipt(a)) === hash(subject) && hash(sourceReceipt(b)) === hash(background) &&
    manifest.referenceId === a.manifest.referenceId && manifest.frameId === a.manifest.frameId &&
    manifest.frameSha256 === a.manifest.frameSha256 && manifest.seconds === a.manifest.seconds &&
    hash(manifest.crop) === hash(a.manifest.crop) &&
    hash(windowOf(manifest) || null) === hash(windowOf(a.manifest) || null);
}

/** Local immutable provenance grant authorizes model-reference use only, never file writes. */
export function isReferenceDerivedAsset(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  assetId: string,
): boolean {
  return !!currentReferenceGrant(store, owner, project, referenceIds, assetId);
}

const originDimension = z.number().int().min(1).max(32768);
const originSha = z.string().regex(/^[a-f0-9]{64}$/u);
const referenceOriginSchema = z.object({
  referenceAssetId: z.uuid(), referenceAssetSha256: originSha, manifestSha256: originSha,
  referenceId: z.uuid(), sourceSha256: originSha, frameId: z.string().regex(/^[\w-]{1,48}$/u),
  frameSha256: originSha, sampledSeconds: z.number().finite().nonnegative(),
  decodedSeconds: z.number().finite().nonnegative().optional(),
  resolution: z.enum(['sample', 'native']),
  crop: z.object({
    x: z.number().int().min(0).max(32768), y: z.number().int().min(0).max(32768),
    width: originDimension, height: originDimension,
  }).strict().nullable(),
  sourceFrameDimensions: z.object({ width: originDimension, height: originDimension }).strict(),
  outputDimensions: z.object({ width: originDimension, height: originDimension }).strict(),
  windowIntentId: originSha.optional(),
}).strict();

/** Authenticated origin for sample and native reference exports. This is a
 * source locator, not a claim that a generated subject fits a game stage. */
export function readReferenceFrameOrigin(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  assetId: string,
) {
  const grant = currentReferenceGrant(store, owner, project, referenceIds, assetId);
  if (!grant) return;
  const m = grant.manifest, window = windowOf(m);
  const parsed = referenceOriginSchema.safeParse({
    referenceAssetId: assetId,
    referenceAssetSha256: m.outputSha256,
    manifestSha256: grant.manifestSha256,
    referenceId: m.referenceId,
    sourceSha256: m.sourceSha256,
    frameId: m.frameId,
    frameSha256: m.frameSha256,
    sampledSeconds: m.seconds,
    ...('nativeFrame' in m && m.nativeFrame
      ? { decodedSeconds: m.nativeFrame.observedSeconds } : {}),
    resolution: resolutionOf(m),
    crop: m.crop,
    sourceFrameDimensions: m.sourceFrameDimensions,
    outputDimensions: { width: m.width, height: m.height },
    ...(window ? { windowIntentId: window.intentId } : {}),
  });
  if (!parsed.success) return;
  return {
    ...parsed.data,
    frameSelection: {
      referenceId: parsed.data.referenceId,
      frameId: parsed.data.frameId,
      ...(window ? { windowIntentId: window.intentId } : {}),
    },
    scope: 'verified-origin-only' as const,
    stageFit: 'not-verified' as const,
  };
}

export function readReferenceForegroundAnchor(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  assetId: string,
) {
  const grant = currentReferenceGrant(store, owner, project, referenceIds, assetId);
  return grant?.manifest.version === 'reference-foreground-png-v1'
    ? { id: grant.id, manifestSha256: grant.manifestSha256, manifest: grant.manifest }
    : undefined;
}

type NativeReferenceCrop = Pick<LegacyManifest, 'referenceId' | 'frameId' | 'seconds' | 'crop'> & {
  assetId: string;
  sha256: string;
  referenceFrameSha256?: string;
  windowIntentId?: string;
  frameSize?: LegacyManifest['sourceFrameDimensions'];
};

export function readNativeReferenceCrop(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  assetId: string,
): NativeReferenceCrop | undefined {
  const manifest = currentReferenceGrant(store, owner, project, referenceIds, assetId)?.manifest;
  if (!manifest || manifest.version === 'reference-frame-png-v1' ||
    manifest.version === 'reference-foreground-png-v1' || manifest.resolution !== 'native')
    return;
  return {
    assetId,
    sha256: manifest.outputSha256,
    referenceId: manifest.referenceId,
    frameId: manifest.frameId,
    referenceFrameSha256: manifest.frameSha256,
    ...(manifest.version === 'reference-frame-png-v3' ? { windowIntentId: manifest.window.intentId } : {}),
    seconds: manifest.nativeFrame?.observedSeconds ?? manifest.seconds,
    crop: manifest.crop,
    frameSize: manifest.sourceFrameDimensions,
  };
}

/** Discover previously verified exports within the already selected source set. */
function exportedFrame(grant: ReferenceDerivedAssetGrant) {
  const m = grant.manifest;
  return {
    assetId: grant.id,
    sha256: m.outputSha256,
    referenceId: m.referenceId,
    frameId: m.frameId,
    seconds: m.seconds,
    crop: m.crop,
    width: m.width,
    height: m.height,
    resolution: resolutionOf(m),
    ...(m.version === 'reference-foreground-png-v1'
      ? { assetKind: 'foreground-anchor' as const, sourceAssetId: m.foreground.subject.assetId }
      : {}),
  };
}

/** The small internal preview retains its historical shape and eight-entry
 * budget. Public discovery uses the separately authenticated paged reader. */
export function listExportedReferenceFrames(
  store: Store,
  owner: string,
  project: string,
  referenceIds: ReadonlySet<string> | readonly string[],
  referenceId?: string,
) {
  if (referenceId !== undefined && !selected(referenceIds, referenceId))
    throw referenceScopeError('该原片不在当前任务选定的参考范围', referenceIds);
  const ids = referenceId === undefined ? [...new Set(referenceIds)] : [referenceId];
  const limit = 8;
  const rows = ids.length
    ? store.db
        .prepare(
          `SELECT id FROM records WHERE kind='${grantKind}' AND owner=?
          AND ${RECORD_CONTEXT_JSON.projectId}=?
          AND ${REFERENCE_FRAME_REFERENCE_ID} IN (${ids.map(() => '?').join(',')})
          ORDER BY rowid DESC LIMIT ?`,
        )
        .all(owner, project, ...ids, limit + 1)
    : [];
  const frames = rows.slice(0, limit).flatMap(({ id }) => {
    if (typeof id !== 'string') return [];
    const grant = currentReferenceGrant(store, owner, project, ids, id);
    if (!grant) return [];
    return [exportedFrame(grant)];
  });
  return {
    protocol: 'lightmao-exported-reference-frames-v1' as const,
    scope: 'model-reference-only' as const,
    frames,
    moreAvailable: rows.length > limit,
  };
}

/** Complete valid metadata index only; the returned/model-visible page keeps
 * the existing sixteen-row limit. Invalid grants never count as read rows. */
export function listExportedReferenceFramePage(
  store: Store, owner: string, project: string,
  referenceIds: ReadonlySet<string> | readonly string[], referenceId: string | undefined,
  page: z.input<typeof referenceFramePageOptions>,
) {
  if (referenceId !== undefined && !selected(referenceIds, referenceId))
    throw referenceScopeError('该原片不在当前任务选定的参考范围', referenceIds);
  const ids = referenceId === undefined ? [...new Set(referenceIds)] : [referenceId];
  const rows = ids.length ? store.db.prepare(
    `SELECT id FROM records WHERE kind='${grantKind}' AND owner=?
     AND ${RECORD_CONTEXT_JSON.projectId}=?
     AND ${REFERENCE_FRAME_REFERENCE_ID} IN (${ids.map(() => '?').join(',')})
     ORDER BY rowid DESC`,
  ).all(owner, project, ...ids) : [];
  const frames = rows.flatMap(({ id }) => {
    const grant = typeof id === 'string' ? currentReferenceGrant(store, owner, project, ids, id) : undefined;
    if (!grant) return [];
    const parsed = referenceFrameIndexEntrySchema.safeParse({
      ...exportedFrame(grant), sourceSha256: grant.manifest.sourceSha256, manifestSha256: grant.manifestSha256,
    });
    return parsed.success ? [parsed.data] : [];
  });
  return referenceFramePage(ids, frames, page);
}

const assetSchema = z.object({
  id: z.uuid(),
  name: z.string().max(180),
  mime: z.literal('image/png'),
  size: z
    .number()
    .int()
    .positive()
    .max(20 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.string(),
});
function intentId(identity: unknown) {
  const bytes = Buffer.from(hash(identity).slice(0, 32), 'hex');
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const value = bytes.toString('hex');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
export function createReferenceFrameTools(options: {
  references: ReferenceMediaService;
  store: Store;
  executor: IsolatedExecutor;
  apiUrl: string;
  owner: string;
  project: string;
  session: string;
  run: string;
  /** Main project only; host policy independently authorizes this write. */
  root?: string;
  token: string;
  referenceIds: ReadonlySet<string> | readonly string[];
}): AgentTool[] {
  const result = (value: unknown, failed = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    details: taskDetails(value, failed),
  });
  async function resolveSelection(input: z.infer<typeof frameSelector>, signal?: AbortSignal) {
    const { referenceId, observation } = input;
    if (!selected(options.referenceIds, referenceId))
      throw referenceScopeError('参考视频未在当前会话明确引用', options.referenceIds);
    let reference = options.references.get(options.owner, referenceId);
    if (reference.projectId !== options.project) throw Error('参考视频不属于当前会话的授权项目');
    let { frameId, windowIntentId } = input;
    if (observation) {
      if (frameId !== undefined || windowIntentId !== undefined)
        throw Error('用observation取帧时请省略frameId和windowIntentId');
      const job = await options.references.perception(
        options.owner,
        options.project,
        observation.jobId,
        options.token,
        0,
        signal,
      );
      signal?.throwIfAborted();
      reference = options.references.get(options.owner, referenceId);
      const selection =
        job.id === observation.jobId && reference.projectId === options.project
          ? referenceFrameFromEvidence(
              options.store,
              options.owner,
              reference,
              job,
              observation.evidenceId,
            )
          : undefined;
      if (!selection) throw Error(
        '感知任务没有当前原片的这条可导出静帧证据。observation只接受已保存的图像证据；videoWindow任务的reference-video是连续片段，不能作为静帧选择器。请用list_references中的实际frameId，或analyze_reference的window获取静帧后使用真实frameSelection；不能从片段ID或时间猜一个frameId或windowIntentId。',
      );
      ({ frameId, windowIntentId } = selection);
    }
    if (!frameId) throw Error('需要frameId或感知observation');
    return {
      ...options.references.selectedFrame(options.owner, referenceId, frameId, windowIntentId),
      windowIntentId,
    };
  }
  async function call(path: string, signal?: AbortSignal, init?: RequestInit) {
    const response = await fetch(options.apiUrl + path, {
      ...init,
      headers: { authorization: 'Bearer ' + options.token, ...init?.headers },
      redirect: 'error',
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(35000)]),
    });
    return { response, data: await response.json() };
  }
  async function cloudAsset(id: string, signal?: AbortSignal) {
    const { response, data } = await call('/api/assets/' + id + '/preview', signal);
    if (response.status === 404) return undefined;
    if (!response.ok) throw Error('无法核对云盘产物，未重复上传');
    return assetSchema.parse(data.asset);
  }
  function matchAsset(asset: Asset, intent: Intent) {
    if (
      asset.id !== intent.id ||
      asset.sha256 !== intent.manifest.outputSha256 ||
      asset.size !== intent.manifest.outputBytes ||
      asset.mime !== 'image/png'
    )
      throw Error('云盘产物与派生参考图哈希或类型不符，未授予模型参考权限');
  }
  async function readVerifiedPng(assetId: string, manifest: Manifest, signal?: AbortSignal, collect = false) {
    const response = await fetch(options.apiUrl + '/api/assets/' + assetId + '/download', {
      headers: { authorization: 'Bearer ' + options.token },
      redirect: 'error',
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(35000)]),
    });
    if (!response.ok || !response.body) throw Error('云盘原图回读未确认，未授予模型参考权限');
    const checksum = createHash('sha256');
    let received = 0;
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        received += part.value.length;
        if (received > manifest.outputBytes) throw Error('云盘原图大小与派生输出不符');
        checksum.update(part.value);
        if (collect) chunks.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (
      received !== manifest.outputBytes || checksum.digest('hex') !== manifest.outputSha256
    )
      throw Error('云盘原图回读哈希不符，未授予模型参考权限');
    return collect ? Buffer.concat(chunks, received) : undefined;
  }
  async function complete(asset: Asset, intent: Intent, signal?: AbortSignal) {
    matchAsset(asset, intent);
    await readVerifiedPng(asset.id, intent.manifest, signal);
    if (intent.manifest.version === 'reference-foreground-png-v1' &&
      !foregroundLineageCurrent(options.store, options.owner, options.project, options.referenceIds, intent.manifest))
      throw Error('同机位原片裁剪的来源已变化，未授予前景参考权限');
    const old = options.store.get<ReferenceDerivedAssetGrant>(grantKind, asset.id, options.owner);
    if (old) {
      if (
        old.ownerId !== options.owner ||
        old.projectId !== options.project ||
        old.manifestSha256 !== hash(intent.manifest) ||
        hash(old.manifest) !== old.manifestSha256
      )
        throw Error('已存在的不可变参考图授权与本次派生不符');
    } else
      options.store.put<ReferenceDerivedAssetGrant>(grantKind, options.owner, {
        id: asset.id,
        ownerId: options.owner,
        projectId: options.project,
        sessionId: options.session,
        runId: options.run,
        scope: 'model-reference-only',
        manifest: intent.manifest,
        manifestSha256: hash(intent.manifest),
        createdAt: new Date().toISOString(),
      });
    options.store.put<Intent>(intentKind, options.owner, { ...intent, status: 'completed' });
    return result({
      status: 'completed',
      asset,
      grantId: asset.id,
      scope: 'model-reference-only',
      manifest: intent.manifest,
      resolution: resolutionOf(intent.manifest),
      encoding: encodingOf(intent.manifest),
      coverage:
        intent.manifest.version === 'reference-foreground-png-v1'
          ? 'Transparent foreground derived from two verified opaque native crops. Recomposition is technical evidence only. Inspect the extracted silhouette, color and occlusion before using it as a video anchor.'
          : resolutionOf(intent.manifest) === 'native'
          ? 'PNG decoded without scaling from a verified snapshot of the original video at this selected frame PTS. Crop uses the full native video dimensions, even if the observation window was cropped. Occluded details and animation remain unverified; this is not a project-write grant.'
          : 'PNG decoded from the recorded sampled JPEG; it does not recover native-video detail. Crop uses sample dimensions; window.sampleCrop records any prior original-video crop. This is not a project-write grant.',
    });
  }
  const pending = (intent: Intent, transfers?: unknown) =>
    result(
      {
        status: 'unknown',
        uploadIntentId: intent.id,
        manifest: intent.manifest,
        transfers,
        error: '上传结果待核对。再次调用时先核对原意图，确认未写入后才重试。',
      },
      true,
    );
  async function resume(intent: Intent, signal?: AbortSignal) {
    const existing = await cloudAsset(intent.id, signal);
    if (existing) return complete(existing, intent, signal);
    if (intent.status === 'completed')
      throw Error('云端参考图已被移除，请从回收站恢复或重新选择，未自动上传');
    const transferResponse = await call('/api/assets/transfers', signal);
    if (!transferResponse.response.ok || !Array.isArray(transferResponse.data))
      throw Error('无法核对上传意图，未开始上传');
    const transfer = transferResponse.data.find(
      (transfer: { id?: string }) => transfer.id === intent.id,
    );
    if ((intent.status === 'prepared' && !transfer) || transfer?.status === 'failed')
      return undefined;
    options.store.put(intentKind, options.owner, { ...intent, status: 'unknown' });
    const reconciled = await call('/api/assets/reconcile', signal, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: intent.id }),
    });
    if (reconciled.response.ok) {
      if (reconciled.data.status === 'failed') return undefined;
      if (reconciled.data.status === 'trashed')
        throw Error('云端参考图已在回收站，请恢复或重新选择，未自动上传');
      const asset = await cloudAsset(intent.id, signal);
      if (asset) return complete(asset, intent, signal);
    }
    return pending(intent, transfer);
  }
  async function upload(intent: Intent, bytes: Uint8Array, filename: string, signal?: AbortSignal) {
    const recovered = await resume(intent, signal);
    if (recovered) return recovered;
    signal?.throwIfAborted();
    options.store.put(intentKind, options.owner, { ...intent, status: 'uploading' });
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename);
    try {
      const uploaded = await call('/api/assets', signal, {
        method: 'POST', headers: { 'x-lightmao-upload-intent': intent.id }, body: form,
      });
      if (!uploaded.response.ok) throw Error('Upload result unconfirmed');
      matchAsset(assetSchema.parse(uploaded.data), intent);
      const verified = await cloudAsset(intent.id, signal);
      if (!verified) throw Error('Upload readback missing');
      return await complete(verified, intent, signal);
    } catch {
      options.store.put(intentKind, options.owner, { ...intent, status: 'unknown' });
      return pending(intent);
    }
  }
  async function serializeExport<T>(id: string, work: () => Promise<T>) {
    let queue = locks.get(options.store);
    if (!queue) {
      queue = new Map();
      locks.set(options.store, queue);
    }
    const result = (queue.get(id) || Promise.resolve()).catch(() => {}).then(work);
    queue.set(id, result);
    try {
      return await result;
    } finally {
      if (queue.get(id) === result) queue.delete(id);
    }
  }
  const tools: AgentTool[] = [
    {
      name: 'export_reference_frame',
      label: '导出实际参考帧或裁剪参考图',
      executionMode: 'sequential',
      description:
        'Export a selected original-video frame as PNG for media-model references. observation:{jobId,evidenceId} only selects saved image evidence from a vision overview or still-image window. videoWindow jobs and reference-video are continuous clips, not exportable still-frame IDs. Use an actual overview frameId from list_references, or analyze_reference with window to obtain saved still frames and their frameSelection. Pass its frameId/windowIntentId, or the actual image observation IDs. Never guess a frame selector from a clip ID or time, and do not use a video windowIntentId as a still-image window selector. resolution defaults to sample. native decodes the full original video at the selected saved frame time and uses original-video crop coordinates. Source, frame and output hashes are retained. Identical exports reuse their intent. Unknown uploads reconcile by original ID. Use the returned assetId for media generation or comparison.',
      parameters: Type.Object({
        ...frameSelectorParameters,
        resolution: Type.Optional(Type.Union([Type.Literal('sample'), Type.Literal('native')])),
        crop: Type.Optional(
          Type.Object({
            x: Type.Integer({ minimum: 0, maximum: 4095 }),
            y: Type.Integer({ minimum: 0, maximum: 4095 }),
            width: Type.Integer({ minimum: 1, maximum: 4096 }),
            height: Type.Integer({ minimum: 1, maximum: 4096 }),
          }),
        ),
      }),
      execute: async (_id, raw, signal) => {
        try {
          signal?.throwIfAborted();
          const input = frameSelector
            .extend({
              resolution: z.enum(['sample', 'native']).default('sample'),
              crop: z
                .object({
                  x: z.number().int().min(0).max(4095),
                  y: z.number().int().min(0).max(4095),
                  width: z.number().int().min(1).max(4096),
                  height: z.number().int().min(1).max(4096),
                })
                .strict()
                .optional(),
            })
            .strict()
            .parse(raw);
          const { reference, frame, window, windowIntentId } = await resolveSelection(
            input,
            signal,
          );
          const id = intentId({
            version: window
              ? 'reference-frame-png-v3'
              : input.resolution === 'sample'
                ? 'reference-frame-png-v1'
                : 'reference-frame-png-v2',
            ...(window ? { window } : {}),
            ...(input.resolution === 'native' ? { resolution: 'native' } : {}),
            owner: options.owner,
            project: options.project,
            referenceId: reference.id,
            sourceSha256: reference.sha256,
            frameId: frame.id,
            frameSha256: frame.sha256,
            crop: input.crop || null,
          });
          return await serializeExport(id, async () => {
            signal?.throwIfAborted();
            let intent = options.store.get<Intent>(intentKind, id, options.owner);
            if (intent) {
              if (
                intent.ownerId !== options.owner ||
                intent.projectId !== options.project ||
                intent.manifest.referenceId !== reference.id ||
                intent.manifest.sourceSha256 !== reference.sha256 ||
                intent.manifest.frameId !== frame.id ||
                intent.manifest.frameSha256 !== frame.sha256 ||
                hash(windowOf(intent.manifest) || null) !== hash(window || null) ||
                resolutionOf(intent.manifest) !== input.resolution ||
                hash(intent.manifest.crop) !== hash(input.crop || null)
              )
                throw Error('已保存导出意图的参考范围或分辨率不符');
              await options.references.verifyFrameSource(
                options.owner,
                reference.id,
                frame.id,
                signal,
                windowIntentId,
              );
              const recovered = await resume(intent, signal);
              if (recovered) return recovered;
            }
            const exported = await options.references.exportFramePng(
              options.owner,
              reference.id,
              frame.id,
              input.crop,
              signal,
              input.resolution,
              windowIntentId,
            );
            const common: Omit<LegacyManifest, 'version'> = {
              referenceId: reference.id,
              sourceSha256: exported.sourceSha256,
              frameId: frame.id,
              frameSha256: exported.frameSha256,
              seconds: exported.seconds,
              sourceFrameDimensions: exported.sourceFrameDimensions,
              crop: exported.crop,
              outputSha256: exported.outputSha256,
              outputBytes: exported.bytes.length,
              width: exported.width,
              height: exported.height,
              ffmpegSha256: exported.ffmpegSha256,
            };
            const manifest: Manifest =
              intent?.manifest.version === 'reference-frame-png-v1'
                ? { version: 'reference-frame-png-v1', ...common }
                : {
                    ...(exported.window
                      ? { version: 'reference-frame-png-v3' as const, window: exported.window }
                      : { version: 'reference-frame-png-v2' as const }),
                    ...common,
                    resolution: exported.resolution,
                    encoding: exported.encoding,
                    sampleFrameDimensions: exported.sampleFrameDimensions,
                    ...(exported.nativeFrame ? { nativeFrame: exported.nativeFrame } : {}),
                  };
            if (
              intent &&
              (intent.projectId !== options.project || hash(intent.manifest) !== hash(manifest))
            )
              throw Error('同一导出意图的源帧、裁剪或解码结果已变化，未重复上传');
            if (!intent) {
              intent = {
                id,
                ownerId: options.owner,
                projectId: options.project,
                sessionId: options.session,
                manifest,
                status: 'prepared',
                createdAt: new Date().toISOString(),
              };
              options.store.put(intentKind, options.owner, intent);
            }
            return upload(intent, exported.bytes,
              `reference-${reference.id.slice(0, 8)}-${frame.id}-${input.resolution === 'native' ? 'native-' : ''}${id.slice(0, 8)}.png`,
              signal,
            );
          });
        } catch (error) {
          return result(
            { error: error instanceof Error ? error.message : '参考帧导出未完成' },
            true,
          );
        }
      },
    },
    {
      name: 'export_reference_foreground',
      label: '从同机位两帧提取透明前景',
      executionMode: 'sequential',
      description:
        '同一参考视频中有干净背景时，先用export_reference_frame以相同的native crop导出含目标和仅背景的两帧，再传它们的assetId。间隔最多2秒，镜头、ROI和背景要稳定。neutral只用于原片已确认的低色度白/银/灰特效。宿主检查透明通道、裁边、背景变化并留真实双帧哈希；失败返回诊断，改真实取帧或裁剪后再试。技术通过后先看主体是否独立和形态是否匹配；返回asset.id可作已授权视频首帧，alphaAnchorCanvas合成绿幕后仍需原片视觉评审。本工具不调用生成模型。',
      parameters: Type.Object({
        subjectAssetId: Type.String({ format: 'uuid' }),
        backgroundAssetId: Type.String({ format: 'uuid' }),
        profile: Type.Optional(Type.Union([Type.Literal('minimum-alpha'), Type.Literal('neutral')])),
        noiseThreshold: Type.Optional(Type.Integer({ minimum: 4, maximum: 32 })),
      }),
      execute: async (_id, raw, signal) => {
        try {
          const input = z.object({
            subjectAssetId: z.uuid(), backgroundAssetId: z.uuid(),
            profile: z.enum(['minimum-alpha', 'neutral']).default('minimum-alpha'),
            noiseThreshold: z.number().int().min(4).max(32).default(10),
          }).strict().parse(raw);
          const { store, owner, project, referenceIds } = options;
          const subject = currentReferenceGrant(store, owner, project, referenceIds, input.subjectAssetId, false);
          const background = currentReferenceGrant(store, owner, project, referenceIds, input.backgroundAssetId, false);
          if (
            !subject || !background || !nativeCrop(subject.manifest) || !nativeCrop(background.manifest) ||
            !compatibleForegroundPair(subject.manifest, background.manifest) ||
            [subject, background].some(({ manifest }) => manifest.outputBytes > 8 * 1024 * 1024 ||
              manifest.width * manifest.height > 1024 * 1024)
          ) throw Error('需要同一原片、同一native裁剪、相隔不超过2秒的两张已授权原始PNG');
          const sourceManifest = subject.manifest;
          const identity = { subject: sourceReceipt(subject), background: sourceReceipt(background) };
          const id = intentId({
            algorithm: referenceForegroundVersion, owner, project, ...identity,
            profile: input.profile, noiseThreshold: input.noiseThreshold,
          });
          return await serializeExport(id, async () => {
            signal?.throwIfAborted();
            const [a, b] = await Promise.all([subject, background].map(async (source) => {
              const bytes = await readVerifiedPng(source.id, source.manifest, signal, true);
              if (!bytes) throw Error('没有读到原始PNG');
              const image = decodePng(bytes);
              if (image.width !== source.manifest.width || image.height !== source.manifest.height)
                throw Error('原始裁剪像素尺寸与回执不符');
              return image;
            }));
            const { image, qa } = referenceForeground(a, b, input.noiseThreshold, input.profile);
            if (!qa.technicalPassed) return result({
              status: 'needs_new_pair', qa, error: '双帧未通过前景检查，请核对静止背景和目标裁剪',
            }, true);
            const bytes = encodePng(image);
            const manifest: ForegroundManifest = {
              ...sourceManifest, version: 'reference-foreground-png-v1', encoding: 'native-reference-foreground-rgba-png',
              outputSha256: createHash('sha256').update(bytes).digest('hex'), outputBytes: bytes.length,
              foreground: { algorithm: referenceForegroundVersion, ...identity, qa },
            };
            if (!foregroundLineageCurrent(store, owner, project, referenceIds, manifest))
              throw Error('原片或裁剪来源已变化');
            const old = store.get<Intent>(intentKind, id, owner);
            if (old && (old.ownerId !== owner || old.projectId !== project || hash(old.manifest) !== hash(manifest)))
              throw Error('前景导出意图已变化，未重复上传');
            const intent: Intent = old || {
              id, ownerId: owner, projectId: project, sessionId: options.session,
              manifest, status: 'prepared', createdAt: new Date().toISOString(),
            };
            if (!old) store.put(intentKind, owner, intent);
            return upload(intent, bytes, `reference-foreground-${id.slice(0, 8)}.png`, signal);
          });
        } catch (error) {
          return result({ error: error instanceof Error ? error.message : '前景提取未完成' }, true);
        }
      },
    },
  ];
  if (options.root)
    tools.push({
      name: 'import_reference_frame',
      label: '将原视频参考帧导入项目',
      executionMode: 'sequential',
      description:
        '将已引用原视频帧写入项目相对路径，供逐帧并排对比。observation:{jobId,evidenceId}只接受概览或静帧window中的真实图像证据；videoWindow的reference-video是连续片段，不能用于取静帧。可用list_references中的实际frameId，或先通过analyze_reference的window取得静帧，再使用实际图像observation或frameSelection中的frameId及windowIntentId。不能由片段ID或时间猜帧选择器，也不能把连续视频的windowIntentId用于静帧。默认native解码完整原片，crop使用原视频坐标。sample使用实际采样图坐标。保留原片、窗口、帧、输出SHA和解码时间。直接读已保存证据，需要项目写权限。',
      parameters: Type.Object({
        ...frameSelectorParameters,
        path: Type.String({ maxLength: 400 }),
        resolution: Type.Optional(Type.Union([Type.Literal('sample'), Type.Literal('native')])),
        crop: Type.Optional(
          Type.Object({
            x: Type.Integer({ minimum: 0, maximum: 4095 }),
            y: Type.Integer({ minimum: 0, maximum: 4095 }),
            width: Type.Integer({ minimum: 1, maximum: 4096 }),
            height: Type.Integer({ minimum: 1, maximum: 4096 }),
          }),
        ),
      }),
      execute: async (_id, raw, signal) => {
        try {
          const input = frameSelector
            .extend({
              path: z.string().min(1).max(400),
              resolution: z.enum(['sample', 'native']).default('native'),
              crop: z
                .object({
                  x: z.number().int().min(0).max(4095),
                  y: z.number().int().min(0).max(4095),
                  width: z.number().int().min(1).max(4096),
                  height: z.number().int().min(1).max(4096),
                })
                .strict()
                .optional(),
            })
            .strict()
            .parse(raw);
          signal?.throwIfAborted();
          const { reference, frame, windowIntentId } = await resolveSelection(input, signal);
          const output = await options.references.exportFramePng(
            options.owner,
            reference.id,
            frame.id,
            input.crop,
            signal,
            input.resolution,
            windowIntentId,
          );
          const checksum = createHash('sha256').update(output.bytes).digest('hex');
          if (
            output.sourceSha256 !== reference.sha256 ||
            output.frameSha256 !== frame.sha256 ||
            output.seconds !== frame.seconds ||
            output.outputSha256 !== checksum ||
            output.resolution !== input.resolution ||
            output.bytes.length > 20 * 1024 * 1024
          )
            throw Error('实际解码来源或输出字节不符，未导入');
          signal?.throwIfAborted();
          const imported = await options.executor.file<Record<string, unknown>>(
            options.root!,
            true,
            'import_asset',
            {
              path: input.path,
              base64: output.bytes.toString('base64'),
              mime: 'image/png',
              sha256: checksum,
            },
            signal,
          );
          return result({
            ...imported,
            reference: {
              kind: 'original-video-frame',
              referenceId: reference.id,
              frameId: frame.id,
              sourceSha256: output.sourceSha256,
              frameSha256: output.frameSha256,
              seconds: output.seconds,
              resolution: output.resolution,
              encoding: output.encoding,
              crop: output.crop,
              outputSha256: checksum,
              width: output.width,
              height: output.height,
              ffmpegSha256: output.ffmpegSha256,
              ...(output.nativeFrame ? { nativeFrame: output.nativeFrame } : {}),
              ...(output.window ? { window: output.window } : {}),
              generated: false,
              coverage: 'one-selected-frame',
              grantsAcceptance: false,
            },
          });
        } catch (error) {
          return result(
            { error: error instanceof Error ? error.message : '原参考帧导入未完成' },
            true,
          );
        }
      },
    });
  return tools;
}
