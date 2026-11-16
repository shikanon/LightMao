import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, GenerationJob } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  perceptionInput,
  perceptionResult,
  type PerceptionJob,
  type ReferenceMedia,
} from '../../packages/shared/perception.ts';
import {
  assetPromptReviewVersion,
  assetPromptReviewLegacyVersion,
  assetPromptReviewContextSchema,
  assetPromptReviewBindingSchema,
  assetPromptReviewResultSchema,
  type AssetPromptReviewContext,
  type AssetPromptReviewResult,
  type AssetPromptReviewPolicyVersion,
} from '../../packages/shared/generation-prompt-review.ts';
import {
  additionalImageReferenceIds,
  maxImageReferenceBatchBytes,
  maxImageReferenceBytes,
} from '../../packages/shared/generation-references.ts';
import type { ReferenceMediaService } from './reference-media.ts';
import type { IsolatedExecutor } from './isolation.ts';
import type { TraceService } from './trace.ts';
import { GAME_ASSET_FIDELITY_RECEIPT } from './game-asset-fidelity.ts';
import { fitPerceptionImage, type PerceptionImageProvenance } from './perception-image.ts';
import {
  isReferenceDerivedAsset,
  readReferenceForegroundAnchor,
  type ReferenceDerivedAssetGrant,
} from './reference-frame-tools.ts';
import {
  prepareVideoAlphaAnchor,
  type VideoAnchorRatio,
} from '../../packages/shared/video-alpha-anchor.ts';

const INTENT = 'generation-prompt-review-intent';
const RECEIPT = 'generation-prompt-review-receipt';
const NOT_STARTED = 'generation-prompt-review-not-started';
const HEAD = 'generation-prompt-review-head';
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const now = () => new Date().toISOString();
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const scopeText = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\u0000-\u001f\u007f]+$/u);
const maxReviewFrames = 5;
const maxReviewLongPolls = 3;
const manifestSchema = z
  .array(
    z
      .object({
        id: z.string().regex(/^[\w-]{1,80}$/u),
        kind: z.literal('image'),
        sha256: sha,
        bytes: z.number().int().positive().max(768000),
        seconds: z.number().min(0).max(86400),
      })
      .strict(),
  )
  .min(1)
  .max(maxReviewFrames);
const jobSchema = z
  .object({
    id: z.uuid(),
    projectId: scopeText,
    sessionId: scopeText,
    runId: scopeText,
    requestId: z.string().min(1).max(180),
    purpose: z.literal('vision'),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']),
    inputSha256: sha,
    sourceVersion: sha,
    referenceVersion: sha,
    inputManifest: manifestSchema,
    assetPromptReview: assetPromptReviewBindingSchema,
    result: z.unknown().optional(),
    usageId: z.string().max(128).optional(),
    outputSha256: sha.optional(),
    model: z.string().max(200).optional(),
  })
  .strip();
type Job = z.infer<typeof jobSchema>;
export interface GenerationPromptReviewInput {
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalSessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  referenceIds: ReadonlySet<string>;
  kind: 'image' | 'video';
  prompt: string;
  referenceAssetId?: string;
  additionalReferenceAssetIds?: string[];
  lastFrameAssetId?: string;
  alphaAnchorCanvas?: VideoAnchorRatio;
  alphaAnchorPaddingPercent?: number;
  readGeneratedAnchor?: (assetId: string) => GenerationJob | undefined;
  token: string;
  /** Host closure verifies current plugins and the optional candidate asset grant. */
  authorize: () => Promise<void>;
  signal?: AbortSignal;
}
interface ReferenceProof {
  referenceId: string;
  sourceSha256: string;
  sourceBytes: number;
  totalFrames: number;
  selected: {
    frameId: string;
    evidenceId: string;
    seconds: number;
    transport: PerceptionImageProvenance;
    lineage?: {
      generationJobId?: string;
      foregroundAnchorId?: string;
      referenceAssetId: string;
      referenceAssetSha256: string;
      grantSha256: string;
      windowIntentId?: string;
      nativeCrop?: NonNullable<ReferenceDerivedAssetGrant['manifest']['crop']>;
    };
  }[];
  omittedFrames: number;
}
type AnchorLabel = 'anchor' | 'tail-anchor' | `extra-anchor-${number}`;
interface AnchorProof {
  assetId: string;
  transport: PerceptionImageProvenance;
  alphaCanvas?: ReturnType<typeof prepareVideoAlphaAnchor>['proof'];
  /** Only a host-attested crop of a selected original reference is canonical.
   * Generated assets remain input-anchor candidates, regardless of their names. */
  canonical?: {
    evidenceId: `reference-${AnchorLabel}`;
    grantId: string;
    manifestSha256: string;
    manifest: ReferenceDerivedAssetGrant['manifest'];
  };
}
interface Intent {
  id: string;
  identity: string;
  attempt: number;
  backend: string;
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalSessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  requestId: string;
  context: AssetPromptReviewContext;
  contextSha256: string;
  referenceVersion: string;
  inputSha256: string;
  manifest: z.infer<typeof manifestSchema>;
  refs: ReferenceProof[];
  anchor?: AnchorProof;
  additionalAnchors?: AnchorProof[];
  tailAnchor?: AnchorProof;
  createdAt: string;
}
interface Head {
  id: string;
  jobId?: string;
  receiptRef?: string;
}
export interface GenerationPromptReviewResult {
  /** Missing only on immutable historical v1 diagnostic receipts. */
  policyVersion?: AssetPromptReviewPolicyVersion;
  decision:
    'aligned' | 'revise' | 'uncertain' | 'pending' | 'unknown' | 'unavailable' | 'not_started';
  requestId?: string;
  jobId?: string;
  jobStatus?: PerceptionJob['status'];
  review?: AssetPromptReviewResult;
  sourceVersion: string;
  referenceVersion?: string;
  refs?: ReferenceProof[];
  reason?: string;
  proof?: {
    intentId: string;
    intentSha256: string;
    inputSha256: string;
    contextSha256: string;
    referenceVersion: string;
    receiptRef?: string;
    anchor?: AnchorProof;
    additionalAnchors?: AnchorProof[];
    tailAnchor?: AnchorProof;
  };
  noImageGeneration: true;
  grantsAcceptance: false;
}
export interface GenerationPromptReviewPending {
  policyVersion: AssetPromptReviewPolicyVersion;
  id: string;
  requestId: string;
  jobId?: string;
  status: 'queued' | 'running' | 'unknown' | 'interrupted';
  source: 'generation-prompt-review';
  intentId: string;
  origin: { kind: 'generation-prompt-review-intent'; id: string };
  goalId: string;
  contractHash: string;
}
export interface GenerationPromptReviewInboxScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
}
type Options = {
  store: Store;
  apiUrl: string;
      references: Pick<ReferenceMediaService, 'get' | 'bytes' | 'verifyFrameSource' | 'selectedFrame' | 'selectedFrameBytes'>;
  executor: IsolatedExecutor;
  trace?: Pick<TraceService, 'observation'>;
};
type Sealed<T> = { id: string; sha256: string; value: T };
function fail(code: string): never {
  throw Object.assign(Error(code), { code });
}
const terminal = (job: Job) => ['completed', 'failed'].includes(job.status);
const generationImage = (job: GenerationJob | undefined, id: string) =>
  job?.kind === 'image' && job.status === 'completed'
    ? job.asset?.id === id
      ? job.asset
      : job.layers?.find((layer) => layer.asset.id === id)?.asset
    : undefined;

const fidelityReviewRequestIdSql =
  "CASE WHEN json_valid(data) THEN json_extract(data,'$.value.result.requestId') END";

/** Independent vision review, never image/video generation. Uncertain transport
 * is reconciled only against its original authenticated request identity. */
export class GenerationPromptReviewService {
  private readonly backend: string;
  private readonly active = new Map<string, Promise<GenerationPromptReviewResult>>();
  private readonly preparing = new Map<string, Promise<GenerationPromptReviewResult>>();
  constructor(private readonly o: Options) {
    const url = new URL(o.apiUrl);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      fail('PROMPT_REVIEW_BACKEND_INVALID');
    this.backend = url.href.replace(/\/$/u, '');
    this.o.store.db.exec(`CREATE INDEX IF NOT EXISTS records_fidelity_review_request_v1
      ON records(owner,${fidelityReviewRequestIdSql}) WHERE kind='${GAME_ASSET_FIDELITY_RECEIPT}';`);
  }
  private put<T>(kind: string, owner: string, id: string, value: T) {
    const text = JSON.stringify({ id, sha256: digest(value), value });
    this.o.store.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      )
      .run(kind, id, owner, text);
    const row = this.o.store.db
      .prepare('SELECT owner,data FROM records WHERE kind=? AND id=?')
      .get(kind, id) as { owner: string; data: string } | undefined;
    if (!row || row.owner !== owner || row.data !== text) fail('PROMPT_REVIEW_IMMUTABLE_CONFLICT');
  }
  private sealed<T>(kind: string, owner: string, id: string): T | undefined {
    const row = this.o.store.get<Sealed<T>>(kind, id, owner);
    if (!row) return;
    if (row.id !== id || digest(row.value) !== row.sha256) fail('PROMPT_REVIEW_ARCHIVE_INVALID');
    return row.value;
  }
  private notStarted(intent: Intent) {
    const value = this.sealed(NOT_STARTED, intent.ownerId, intent.id);
    if (!value) return false;
    const parsed = z
      .object({
        intentId: z.literal(intent.id),
        requestId: z.literal(intent.requestId),
        status: z.number().int().min(400).max(599),
        code: z.literal('ASSET_PROMPT_REVIEW_NOT_STARTED'),
        outcome: z.literal('not_started'),
      })
      .strict()
      .safeParse(value);
    if (!parsed.success) fail('PROMPT_REVIEW_ARCHIVE_INVALID');
    return true;
  }
  private goal(input: GenerationPromptReviewInput) {
    input.signal?.throwIfAborted();
    const goal = this.o.store.get<AgentGoal>('agent-goal', input.goalId, input.ownerId);
    if (
      !goal ||
      goal.id !== input.goalId ||
      goal.projectId !== input.projectId ||
      goal.sessionId !== input.goalSessionId ||
      goal.contractHash !== input.contractHash ||
      !['active', 'reviewing'].includes(goal.status)
    )
      fail('PROMPT_REVIEW_GOAL_CHANGED');
    if (input.sessionId !== input.goalSessionId) {
      const actor = this.o.store.get<SubAgentTask>('subagent-task', input.sessionId, input.ownerId);
      if (
        !actor ||
        actor.id !== input.sessionId ||
        actor.projectId !== input.projectId ||
        actor.sessionId !== input.goalSessionId ||
        actor.goalBinding?.goalId !== goal.id ||
        actor.goalBinding.contractHash !== goal.contractHash ||
        actor.status !== 'running' ||
        actor.userStop ||
        this.o.store.get('subagent-user-stop', actor.id, input.ownerId) ||
        (actor.cancellation && ['user', 'unknown'].includes(actor.cancellation.origin))
      )
        fail('PROMPT_REVIEW_ACTOR_CHANGED');
    }
    return assetPromptReviewContextSchema.parse({
      version: assetPromptReviewVersion,
      stage: 'asset_production',
      goalId: goal.id,
      contractHash: goal.contractHash,
      objective: goal.objective,
      userConstraints: (goal.userConstraints || []).map((entry) => entry.text),
      kind: input.kind,
      prompt: input.prompt,
      promptSha256: hash(input.prompt),
    });
  }
  private async authorized(input: GenerationPromptReviewInput, context?: AssetPromptReviewContext) {
    await input.authorize();
    const current = this.goal(input);
    if (context && digest(current) !== digest(context)) fail('PROMPT_REVIEW_GOAL_CHANGED');
    return current;
  }
  private trace(intent: Intent, name: string, payload: unknown) {
    // Trace availability cannot cause a charged request to be retried.
    try {
      this.o.trace?.observation(intent.ownerId, intent.runId, name, payload);
    } catch {
      /* receipt remains primary */
    }
  }
  private async bytes(response: Response, maximum: number, signal?: AbortSignal) {
    if (Number(response.headers.get('content-length')) > maximum) {
      await response.body?.cancel();
      fail('PROMPT_REVIEW_RESPONSE_TOO_LARGE');
    }
    const reader = response.body?.getReader();
    if (!reader) return Buffer.alloc(0);
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        signal?.throwIfAborted();
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > maximum) fail('PROMPT_REVIEW_RESPONSE_TOO_LARGE');
        parts.push(part.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(parts);
  }
  private async fetch(path: string, token: string, signal?: AbortSignal, body?: unknown) {
    signal?.throwIfAborted();
    return fetch(this.backend + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(35000)]),
    });
  }
  private async prepare(input: GenerationPromptReviewInput, context: AssetPromptReviewContext) {
    if (input.lastFrameAssetId && (input.kind !== 'video' || !input.referenceAssetId))
      fail('PROMPT_REVIEW_INVALID_FRAME_PAIR');
    const extras = input.additionalReferenceAssetIds
      ? additionalImageReferenceIds.parse(input.additionalReferenceAssetIds)
      : [];
    if (
      extras.length &&
      (input.kind !== 'image' || !input.referenceAssetId || extras.includes(input.referenceAssetId))
    )
      fail('PROMPT_REVIEW_INVALID_IMAGE_REFERENCES');
    if (input.referenceIds.size > 16 || !input.referenceIds.size)
      fail('PROMPT_REVIEW_REFERENCE_UNAVAILABLE');
    const originals: ReferenceMedia[] = [...input.referenceIds].sort().map((id) => {
      z.uuid().parse(id);
      const item = this.o.references.get(input.ownerId, id);
      if (
        item.id !== id ||
        item.projectId !== input.projectId ||
        item.status !== 'ready' ||
        !item.frames.length ||
        !sha.safeParse(item.sha256).success
      )
        fail('PROMPT_REVIEW_REFERENCE_UNAVAILABLE');
      return item;
    });
    const binding = (ref: ReferenceMedia) => ({
      id: ref.id,
      projectId: ref.projectId,
      status: ref.status,
      bytes: ref.bytes,
      sha256: ref.sha256,
      width: ref.width,
      height: ref.height,
      frames: ref.frames,
    });
    const metadataHash = digest(originals.map(binding));
    type SourceFrame = {
      ref: ReferenceMedia;
      frame: ReferenceMedia['frames'][number];
      cropGrant?: ReferenceDerivedAssetGrant;
    } &
      Pick<ReferenceProof['selected'][number], 'lineage'>;
    const generatedAnchor = input.kind === 'video' && input.referenceAssetId
      ? input.readGeneratedAnchor?.(input.referenceAssetId)
      : undefined;
    const generatedImage = input.referenceAssetId
      ? generationImage(generatedAnchor, input.referenceAssetId)
      : undefined;
    const grantFor = (assetId: string) => this.o.store.get<ReferenceDerivedAssetGrant>(
      'reference-derived-asset-grant', assetId, input.ownerId,
    );
    const foregroundFor = (assetId: string) => readReferenceForegroundAnchor(
      this.o.store, input.ownerId, input.projectId, input.referenceIds, assetId,
    );
    type ForegroundAnchor = NonNullable<ReturnType<typeof foregroundFor>>;
    const foregroundAnchors = new Map<string, ForegroundAnchor>();
    const rememberForeground = (assetId: string) => {
      if (grantFor(assetId)?.manifest?.version !== 'reference-foreground-png-v1') return;
      const anchor = foregroundFor(assetId);
      if (!anchor) fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
      foregroundAnchors.set(assetId, anchor);
      return anchor;
    };
    const sources: {
      assetId: string;
      sha256?: string;
      generationJobId?: string;
      foregroundAnchorId?: string;
    }[] = [];
    for (const assetId of [input.referenceAssetId, input.lastFrameAssetId, ...extras]) {
      const matte = assetId ? rememberForeground(assetId) : undefined;
      if (matte) sources.push({ ...matte.manifest.foreground.subject, foregroundAnchorId: matte.id });
    }
    const linked: (SourceFrame & { lineage: NonNullable<SourceFrame['lineage']> })[] = [];
    const linkedKeys = new Set<string>();
    const sourceLimit = Math.min(3, maxReviewFrames - extras.length - 1);
    if (
      generatedImage && !generatedImage.deletedAt &&
      generatedAnchor?.projectId === input.projectId && generatedAnchor.sourceReferenceAssetId
    ) {
      const generatedSources = [
        { assetId: generatedAnchor.sourceReferenceAssetId, sha256: generatedAnchor.sourceReferenceSha256 },
        ...(generatedAnchor.additionalReferences ?? []),
      ];
      for (const source of generatedSources) {
        const grant = grantFor(source.assetId);
        if (!grant?.manifest || !input.referenceIds.has(grant.manifest.referenceId)) continue;
        const matte = rememberForeground(source.assetId);
        if (matte && matte.manifest.outputSha256 !== source.sha256)
          fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
        sources.push({
          ...(matte ? { ...matte.manifest.foreground.subject, foregroundAnchorId: matte.id } : source),
          generationJobId: generatedAnchor.id,
        });
      }
    }
    for (const source of sources) {
      if (linked.length >= sourceLimit) break;
      const grant = grantFor(source.assetId);
      if (
        !grant ||
        !isReferenceDerivedAsset(this.o.store, input.ownerId, input.projectId, input.referenceIds, source.assetId) ||
        grant.manifest.outputSha256 !== source.sha256
      ) fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
      const windowIntentId = 'window' in grant.manifest ? grant.manifest.window?.intentId : undefined;
      const { reference: ref, frame } = this.o.references.selectedFrame(
        input.ownerId, grant.manifest.referenceId, grant.manifest.frameId, windowIntentId,
      );
      const nativeCrop = (grant.manifest.version === 'reference-frame-png-v2' ||
        grant.manifest.version === 'reference-frame-png-v3') && grant.manifest.resolution === 'native'
        ? grant.manifest.crop : null;
      const key = nativeCrop
        ? `${ref.id}:crop:${grant.manifest.outputSha256}`
        : `${ref.id}:frame:${frame.sha256}`;
      if (linkedKeys.has(key)) continue;
      linkedKeys.add(key);
      linked.push({ ref, frame, ...(nativeCrop ? { cropGrant: grant } : {}), lineage: {
        ...(source.generationJobId ? { generationJobId: source.generationJobId } : {}),
        ...(source.foregroundAnchorId ? { foregroundAnchorId: source.foregroundAnchorId } : {}),
        referenceAssetId: grant.id,
        referenceAssetSha256: grant.manifest.outputSha256, grantSha256: grant.manifestSha256,
        ...(windowIntentId ? { windowIntentId } : {}),
        ...(nativeCrop ? { nativeCrop } : {}),
      } });
    }
    const covered = new Set(linked.map(({ ref }) => ref.id));
    const all: SourceFrame[] = originals.flatMap((ref) => covered.has(ref.id) ? [] :
      [...ref.frames].sort((a, b) => a.seconds - b.seconds).map((frame) => ({ ref, frame })),
    );
    const middle = Math.floor(all.length / 2);
    const overviewCount = sourceLimit - linked.length;
    const indices =
      !all.length || overviewCount <= 0
        ? []
        : overviewCount === 1
        ? [middle]
        : overviewCount === 2
          ? [0, all.length - 1]
          : [0, middle, all.length - 1];
    const selected = [...linked, ...[...new Set(indices)].map((index) => all[index])];
    const refs: ReferenceProof[] = originals.map((ref) => ({
      referenceId: ref.id,
      sourceSha256: ref.sha256,
      sourceBytes: ref.bytes,
      totalFrames: ref.frames.length,
      selected: [],
      omittedFrames: ref.frames.length,
    }));
    const frames: z.infer<typeof perceptionInput>['frames'] = [];
    const verifiedFrames = new Set<string>();
    for (const [index, { ref, frame, lineage, cropGrant }] of selected.entries()) {
      await this.authorized(input, context);
      const frameKey = `${ref.id}:${lineage?.windowIntentId ?? 'overview'}:${frame.id}`;
      if (!verifiedFrames.has(frameKey)) {
        await this.o.references.verifyFrameSource(input.ownerId, ref.id, frame.id, input.signal, lineage?.windowIntentId);
        verifiedFrames.add(frameKey);
        if (!lineage?.windowIntentId)
          refs.find((item) => item.referenceId === ref.id)!.omittedFrames--;
      }
      let bytes: Buffer;
      if (cropGrant) {
        const response = await this.fetch('/api/assets/' + encodeURIComponent(cropGrant.id) + '/content', input.token, input.signal);
        if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/png') {
          await response.body?.cancel();
          fail('PROMPT_REVIEW_REFERENCE_CROP_UNAVAILABLE');
        }
        bytes = await this.bytes(response, 20 * 1024 * 1024, input.signal);
        if (bytes.length !== cropGrant.manifest.outputBytes || hash(bytes) !== cropGrant.manifest.outputSha256)
          fail('PROMPT_REVIEW_REFERENCE_CROP_HASH');
      } else {
        bytes = lineage?.windowIntentId
          ? await this.o.references.selectedFrameBytes(input.ownerId, ref.id, frame.id, lineage.windowIntentId)
          : await this.o.references.bytes(input.ownerId, ref.id, 'frame', frame.id);
        if (bytes.length !== frame.bytes || hash(bytes) !== frame.sha256)
          fail('PROMPT_REVIEW_REFERENCE_HASH');
      }
      const mime =
        bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'image/png' : 'image/jpeg';
      const fitted = await fitPerceptionImage({
        bytes,
        mime,
        executor: this.o.executor,
        signal: input.signal,
      });
      const id = 'reference-' + index;
      frames.push({
        id,
        seconds: frame.seconds,
        mime: fitted.mime,
        data: fitted.bytes.toString('base64'),
      });
      const proof = refs.find((item) => item.referenceId === ref.id)!;
      proof.selected.push({
        frameId: frame.id,
        evidenceId: id,
        seconds: frame.seconds,
        transport: fitted.provenance,
        ...(lineage ? { lineage } : {}),
      });
    }
    let anchor: AnchorProof | undefined, tailAnchor: AnchorProof | undefined;
    const additionalAnchors: AnchorProof[] = [];
    const inputs: [string | undefined, AnchorLabel][] = [
      [input.referenceAssetId, 'anchor'],
      [input.lastFrameAssetId, 'tail-anchor'],
      ...extras.map((id, index): [string, AnchorLabel] => [id, `extra-anchor-${index + 1}`]),
    ];
    const imageHashes = new Set<string>();
    let imageBytes = 0;
    for (const [assetId, label] of inputs) {
      if (!assetId) continue;
      z.uuid().parse(assetId);
      await this.authorized(input, context);
      const response = await this.fetch(
        '/api/assets/' + encodeURIComponent(assetId) + '/content',
        input.token,
        input.signal,
      );
      if (!response.ok) {
        await response.body?.cancel();
        fail('PROMPT_REVIEW_ANCHOR_UNAVAILABLE');
      }
      const bytes = await this.bytes(
        response,
        extras.length ? maxImageReferenceBytes : 20 * 1024 * 1024,
        input.signal,
      );
      imageBytes += bytes.length;
      if (extras.length && imageBytes > maxImageReferenceBatchBytes)
        fail('PROMPT_REVIEW_IMAGE_REFERENCE_BUDGET');
      const mime = response.headers.get('content-type')?.split(';')[0];
      if (mime !== 'image/png' && mime !== 'image/jpeg') fail('PROMPT_REVIEW_ANCHOR_FORMAT');
      if (label === 'anchor' && generatedImage &&
        (generatedImage.deletedAt || hash(bytes) !== generatedImage.sha256))
        fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
      const grant = grantFor(assetId);
      const matte = foregroundAnchors.get(assetId);
      let composed: ReturnType<typeof prepareVideoAlphaAnchor> | undefined;
      if (input.alphaAnchorCanvas) {
        if ((grant && !matte) || input.kind !== 'video' || mime !== 'image/png')
          fail('PROMPT_REVIEW_ALPHA_ANCHOR_INVALID');
        try {
          composed = prepareVideoAlphaAnchor(bytes, input.alphaAnchorCanvas, input.alphaAnchorPaddingPercent);
        } catch {
          fail('PROMPT_REVIEW_ALPHA_ANCHOR_INVALID');
        }
      }
      const fitted = await fitPerceptionImage({
        bytes: composed?.bytes ?? bytes,
        mime,
        executor: this.o.executor,
        signal: input.signal,
      });
      const image: AnchorProof = {
        assetId,
        transport: fitted.provenance,
        ...(composed ? { alphaCanvas: composed.proof } : {}),
      };
      if (extras.length) {
        if (imageHashes.has(image.transport.original.sha256))
          fail('PROMPT_REVIEW_DUPLICATE_IMAGE_REFERENCE');
        imageHashes.add(image.transport.original.sha256);
      }
      if (grant) {
        if (
          grant.id !== assetId ||
          !isReferenceDerivedAsset(
            this.o.store,
            input.ownerId,
            input.projectId,
            input.referenceIds,
            assetId,
          )
        )
          fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
        if (
          mime !== 'image/png' ||
          bytes.length !== grant.manifest.outputBytes ||
          hash(bytes) !== grant.manifest.outputSha256
        )
          fail('PROMPT_REVIEW_ANCHOR_HASH');
        if (!matte) image.canonical = {
          evidenceId: `reference-${label}`,
          grantId: grant.id,
          manifestSha256: grant.manifestSha256,
          manifest: structuredClone(grant.manifest),
        };
      }
      if (label === 'anchor') anchor = image;
      else if (label === 'tail-anchor') tailAnchor = image;
      else additionalAnchors.push(image);
      frames.push({
        id: image.canonical?.evidenceId ?? `input-${label}`,
        seconds: image.canonical?.manifest.seconds ?? 0,
        mime: fitted.mime,
        data: fitted.bytes.toString('base64'),
      });
    }
    if (anchor?.alphaCanvas && tailAnchor?.alphaCanvas &&
      (anchor.alphaCanvas.sourceWidth !== tailAnchor.alphaCanvas.sourceWidth ||
        anchor.alphaCanvas.sourceHeight !== tailAnchor.alphaCanvas.sourceHeight))
      fail('PROMPT_REVIEW_ALPHA_ANCHOR_GEOMETRY');
    if (
      metadataHash !==
      digest(originals.map((ref) => binding(this.o.references.get(input.ownerId, ref.id))))
    )
      fail('PROMPT_REVIEW_REFERENCE_CHANGED');
    await this.authorized(input, context);
    if (generatedAnchor && sources.some(({ generationJobId }) => generationJobId)) {
      const current = input.readGeneratedAnchor?.(input.referenceAssetId!);
      if (
        !current || digest(current) !== digest(generatedAnchor) ||
        (anchor?.alphaCanvas?.sourceSha256 ?? anchor?.transport.original.sha256) !== generatedImage?.sha256
      ) fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
    }
    if (linked.some(({ lineage }) =>
      grantFor(lineage.referenceAssetId)?.manifestSha256 !== lineage.grantSha256 ||
      !isReferenceDerivedAsset(
        this.o.store, input.ownerId, input.projectId, input.referenceIds, lineage.referenceAssetId,
      ),
    ) || [...foregroundAnchors].some(([id, matte]) =>
      foregroundFor(id)?.manifestSha256 !== matte.manifestSha256,
    )) fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
    for (const image of [anchor, tailAnchor, ...additionalAnchors]) {
      if (!image?.canonical) continue;
      const current = this.o.store.get<ReferenceDerivedAssetGrant>(
        'reference-derived-asset-grant',
        image.assetId,
        input.ownerId,
      );
      if (
        !current ||
        current.id !== image.canonical.grantId ||
        current.manifestSha256 !== image.canonical.manifestSha256 ||
        digest(current.manifest) !== image.canonical.manifestSha256 ||
        !isReferenceDerivedAsset(
          this.o.store,
          input.ownerId,
          input.projectId,
          input.referenceIds,
          image.assetId,
        )
      )
        fail('PROMPT_REVIEW_ANCHOR_PROVENANCE');
    }
    return {
      refs,
      anchor,
      additionalAnchors,
      tailAnchor,
      frames,
      referenceVersion: digest({
        version: assetPromptReviewVersion,
        refs,
        ...(anchor ? { anchor } : {}),
        ...(additionalAnchors.length ? { additionalAnchors } : {}),
        ...(tailAnchor ? { tailAnchor } : {}),
      }),
    };
  }
  private output(
    intent: Intent,
    decision: GenerationPromptReviewResult['decision'],
    head?: Head,
    extra: Partial<GenerationPromptReviewResult> = {},
  ): GenerationPromptReviewResult {
    return {
      decision,
      policyVersion: intent.context.version,
      requestId: intent.requestId,
      ...(head?.jobId ? { jobId: head.jobId } : {}),
      sourceVersion: intent.context.promptSha256,
      referenceVersion: intent.referenceVersion,
      refs: intent.refs,
      proof: {
        intentId: intent.id,
        intentSha256: digest(intent),
        inputSha256: intent.inputSha256,
        contextSha256: intent.contextSha256,
        referenceVersion: intent.referenceVersion,
        ...(head?.receiptRef ? { receiptRef: head.receiptRef } : {}),
        ...(intent.anchor ? { anchor: intent.anchor } : {}),
        ...(intent.additionalAnchors?.length
          ? { additionalAnchors: intent.additionalAnchors }
          : {}),
        ...(intent.tailAnchor ? { tailAnchor: intent.tailAnchor } : {}),
      },
      ...extra,
      noImageGeneration: true,
      grantsAcceptance: false,
    };
  }
  private valid(intent: Intent, raw: unknown) {
    const job = jobSchema.parse(raw);
    const binding = assetPromptReviewBindingSchema.parse({
      version: intent.context.version,
      goalId: intent.goalId,
      contractHash: intent.contractHash,
      promptSha256: intent.context.promptSha256,
      contextSha256: intent.contextSha256,
    });
    if (
      job.projectId !== intent.projectId ||
      job.sessionId !== intent.sessionId ||
      job.runId !== intent.runId ||
      job.requestId !== intent.requestId ||
      job.inputSha256 !== intent.inputSha256 ||
      job.sourceVersion !== intent.context.promptSha256 ||
      job.referenceVersion !== intent.referenceVersion ||
      digest(job.inputManifest) !== digest(intent.manifest) ||
      digest(job.assetPromptReview) !== digest(binding)
    )
      fail('PROMPT_REVIEW_RECEIPT_MISMATCH');
    return job;
  }
  private accept(intent: Intent, raw: unknown) {
    const job = this.valid(intent, raw),
      id = digest({ intentId: intent.id, job });
    this.put(RECEIPT, intent.ownerId, id, { intentId: intent.id, job });
    const head: Head = { id: intent.id, jobId: job.id, receiptRef: id };
    const old = this.o.store.get<Head>(HEAD, intent.id, intent.ownerId);
    if (old?.jobId && old.jobId !== job.id) fail('PROMPT_REVIEW_RECEIPT_MISMATCH');
    this.o.store.put(HEAD, intent.ownerId, head);
    return { job, head };
  }
  private result(intent: Intent, job: Job, head: Head) {
    if (['queued', 'running'].includes(job.status))
      return this.output(intent, 'pending', head, { jobStatus: job.status });
    if (job.status !== 'completed')
      return this.output(intent, 'unknown', head, {
        reason: 'perception_' + job.status,
        jobStatus: job.status,
      });
    const result = perceptionResult.safeParse(job.result);
    if (!result.success || result.data.scores !== undefined)
      return this.output(intent, 'unknown', head, {
        reason: 'invalid_review',
        jobStatus: job.status,
      });
    const review = assetPromptReviewResultSchema.safeParse(result.data.assetPromptReview);
    const evidence = new Set(intent.manifest.map((frame) => frame.id));
    if (
      !review.success ||
      [
        ...(review.success ? review.data.preserved : []),
        ...(review.success ? review.data.deviations : []),
        ...(review.success ? review.data.candidateChecks ?? [] : []),
      ].some((item) => item.evidenceIds.some((id) => !evidence.has(id)))
    )
      return this.output(intent, 'unknown', head, {
        reason: 'invalid_review_evidence',
        jobStatus: job.status,
      });
    if (result.data.observations.some((item) => !evidence.has(item.evidenceId)))
      return this.output(intent, 'unknown', head, {
        reason: 'invalid_review_evidence',
        jobStatus: job.status,
      });
    const extraAnchors = intent.additionalAnchors || [];
    const anchors = [intent.anchor, intent.tailAnchor, ...extraAnchors];
    const omittedReference = intent.refs.some(
      (ref) =>
        !ref.selected.length &&
        !anchors.some((anchor) => anchor?.canonical?.manifest.referenceId === ref.referenceId),
    );
    const missingFrameEvidence =
      review.data.decision === 'aligned' &&
      (!!intent.tailAnchor || extraAnchors.length > 0) &&
      ![
        intent.anchor?.canonical?.evidenceId ?? 'input-anchor',
        ...(intent.tailAnchor
          ? [intent.tailAnchor.canonical?.evidenceId ?? 'input-tail-anchor']
          : []),
        ...extraAnchors.map(
          (anchor, index) => anchor.canonical?.evidenceId ?? `input-extra-anchor-${index + 1}`,
        ),
      ].every((id) => review.data.preserved.some((entry) => entry.evidenceIds.includes(id)));
    return this.output(
      intent,
      omittedReference || missingFrameEvidence ? 'uncertain' : review.data.decision,
      head,
      {
        review: review.data,
        jobStatus: job.status,
        ...(omittedReference ? { reason: 'reference_scope_omitted' } : {}),
        ...(missingFrameEvidence
          ? {
              reason: extraAnchors.length
                ? 'multi_image_evidence_missing'
                : 'paired_frame_evidence_missing',
            }
          : {}),
      },
    );
  }
  private cached(intent: Intent): { job: Job; head: Head } | undefined {
    const head = this.o.store.get<Head>(HEAD, intent.id, intent.ownerId);
    if (!head) return;
    if (head.id !== intent.id || !head.receiptRef) fail('PROMPT_REVIEW_ARCHIVE_INVALID');
    const saved = this.sealed<{ intentId: string; job: Job }>(
      RECEIPT,
      intent.ownerId,
      head.receiptRef,
    );
    if (!saved || saved.intentId !== intent.id) fail('PROMPT_REVIEW_ARCHIVE_INVALID');
    const job = this.valid(intent, saved.job);
    if (job.id !== head.jobId) fail('PROMPT_REVIEW_RECEIPT_MISMATCH');
    return { job, head };
  }
  private async lookup(
    intent: Intent,
    token: string,
    signal?: AbortSignal,
    wait = false,
  ): Promise<{ job: Job; head: Head } | undefined> {
    let current = this.cached(intent);
    let remaining = wait ? maxReviewLongPolls : 0;
    // Only the original in-flight tool waits. Reconciliation stays a single
    // read, and immutable receipts alone never authorize media submission.
    for (;;) {
      const jobId = current?.head.jobId;
      const longPoll = !!current && !!jobId && remaining > 0 && !terminal(current.job);
      const path = jobId
        ? '/api/perception/' + encodeURIComponent(jobId) + (longPoll ? '?wait=25' : '')
        : '/api/perception/by-request?' +
          new URLSearchParams({
            projectId: intent.projectId,
            sessionId: intent.sessionId,
            runId: intent.runId,
            requestId: intent.requestId,
          });
      const response = await this.fetch(path, token, signal);
      if (!response.ok) {
        await response.body?.cancel();
        return;
      }
      const raw = JSON.parse((await this.bytes(response, 1024 * 1024, signal)).toString('utf8'));
      current = this.accept(intent, raw);
      if (longPoll) remaining--;
      if (remaining === 0 || !['queued', 'running'].includes(current.job.status)) return current;
    }
  }
  async review(input: GenerationPromptReviewInput): Promise<GenerationPromptReviewResult> {
    const unavailable = (reason: string): GenerationPromptReviewResult => ({
      decision: 'unavailable',
      policyVersion: assetPromptReviewVersion,
      sourceVersion: hash(input.prompt),
      reason,
      noImageGeneration: true,
      grantsAcceptance: false,
    });
    try {
      const context = await this.authorized(input);
      const preparationKey = digest({
        backend: this.backend,
        ownerId: input.ownerId,
        projectId: input.projectId,
        sessionId: input.sessionId,
        goalSessionId: input.goalSessionId,
        context,
        referenceIds: [...input.referenceIds].sort(),
        referenceAssetId: input.referenceAssetId,
        additionalReferenceAssetIds: input.additionalReferenceAssetIds,
        lastFrameAssetId: input.lastFrameAssetId,
        alphaAnchorCanvas: input.alphaAnchorCanvas,
        alphaAnchorPaddingPercent: input.alphaAnchorPaddingPercent,
      });
      const preparing = this.preparing.get(preparationKey);
      if (preparing) {
        const result = await preparing;
        await this.authorized(input, context);
        return result;
      }
      const prepare = (async () => {
        const prepared = await this.prepare(input, context);
        const identity = digest({
          version: assetPromptReviewVersion,
          backend: this.backend,
          ownerId: input.ownerId,
          projectId: input.projectId,
          sessionId: input.sessionId,
          goalSessionId: input.goalSessionId,
          goalId: input.goalId,
          contractHash: input.contractHash,
          contextSha256: digest(context),
          referenceVersion: prepared.referenceVersion,
          kind: input.kind,
          promptSha256: context.promptSha256,
        });
        const existing = this.active.get(identity);
        if (existing) {
          const result = await existing;
          await this.authorized(input, context);
          return result;
        }
        const work = this.perform(input, context, prepared, identity).finally(() =>
          this.active.delete(identity),
        );
        this.active.set(identity, work);
        return await work;
      })().finally(() => this.preparing.delete(preparationKey));
      this.preparing.set(preparationKey, prepare);
      return await prepare;
    } catch (error) {
      input.signal?.throwIfAborted();
      const code = (error as { code?: unknown })?.code;
      return unavailable(
        typeof code === 'string' && /^PROMPT_REVIEW_[A-Z_]+$/u.test(code)
          ? code.toLowerCase()
          : error instanceof z.ZodError
            ? 'invalid_review_input'
            : 'review_unavailable_or_permission_changed',
      );
    }
  }
  private async perform(
    input: GenerationPromptReviewInput,
    context: AssetPromptReviewContext,
    prepared: Awaited<ReturnType<GenerationPromptReviewService['prepare']>>,
    identity: string,
  ) {
    const attempts = this.o.store
      .list<Sealed<Intent>>(INTENT, input.ownerId)
      .filter((row) => row.value?.identity === identity)
      .map((row) => this.sealed<Intent>(INTENT, input.ownerId, row.id)!)
      .sort((a, b) => b.attempt - a.attempt);
    const old = attempts[0];
    if (
      old &&
      (old.backend !== this.backend ||
        old.ownerId !== input.ownerId ||
        old.projectId !== input.projectId ||
        old.sessionId !== input.sessionId ||
        old.goalSessionId !== input.goalSessionId ||
        old.goalId !== input.goalId ||
        old.contractHash !== input.contractHash ||
        old.contextSha256 !== digest(context) ||
        digest(old.context) !== digest(context) ||
        old.referenceVersion !== prepared.referenceVersion)
    )
      fail('PROMPT_REVIEW_ARCHIVE_INVALID');
    if (old && !this.notStarted(old)) {
      try {
        const found = await this.lookup(old, input.token, input.signal, true);
        await this.authorized(input, context);
        return found
          ? this.result(old, found.job, found.head)
          : this.output(old, 'unknown', this.cached(old)?.head, {
              reason: 'original_receipt_unresolved',
            });
      } catch {
        input.signal?.throwIfAborted();
        return this.output(old, 'unknown', this.cached(old)?.head, {
          reason: 'original_receipt_unresolved',
        });
      }
    }
    // A policy upgrade is not permission to bypass an unresolved original
    // submission. Only authenticated GETs can close earlier v1 fee receipts.
    const legacy = (
      await this.reconcilePending(input.ownerId, input.goalId, input.token, input.signal)
    ).find((item) => item.policyVersion === assetPromptReviewLegacyVersion);
    if (legacy)
      return {
        decision:
          legacy.status === 'unknown' || legacy.status === 'interrupted' ? 'unknown' : 'pending',
        policyVersion: legacy.policyVersion,
        requestId: legacy.requestId,
        jobId: legacy.jobId,
        sourceVersion: context.promptSha256,
        reason: 'legacy_policy_receipt_unresolved',
        noImageGeneration: true,
        grantsAcceptance: false,
      } satisfies GenerationPromptReviewResult;
    const attempt = old ? old.attempt + 1 : 1,
      id = digest({ identity, attempt });
    const body = perceptionInput.parse({
      requestId: 'asset-prompt-review:' + id,
      projectId: input.projectId,
      sessionId: input.sessionId,
      runId: input.runId,
      purpose: 'vision',
      question:
        'Review this single intermediate asset-production request against the supplied reference frames and original Goal constraints. Identify the declared unit and role first. Compare visible identity, intrinsic proportions, costume, mounts, effects and scene structure where applicable. Treat atlas, chroma, alpha, extraction and removal of scene or HUD as production transforms. Report actual deviations or critical unknowns at this pre-generation stage.' +
        (prepared.refs.some((ref) => ref.selected.some((frame) => frame.lineage))
          ? ' The canonical source frames linked to a generated input anchor show its original subject. Compare the candidate anchor to those actual frames. Occluded anatomy, exact weapon motion and unsampled action remain unknown.'
          : '') +
        (prepared.anchor?.alphaCanvas
          ? ' The supplied video candidate anchors were composited from transparent PNGs onto a fixed green canvas before review. Their visible foreground is the actual candidate. Green fill and proportional padding are production transforms. A source touching its original frame edge may still have missing pixels.'
          : '') +
        (prepared.tailAnchor
          ? ' This video request locks both the first frame and the last frame. Check both actual anchor images for the same intended actor/effect, stable camera and placement, and compatibility with the requested action stages. Cite both anchor IDs in preserved before aligned.'
          : '') +
        (prepared.additionalAnchors.length
          ? ' These ordered image inputs are views for one output. Confirm that the same subject and parts can be tracked across the views, and identify what each contributes. Keep occluded parts uncertain and do not attribute UI, damage text or independent effects to the subject. Cite the main and every additional anchor in preserved before aligned.'
          : ''),
      frames: prepared.frames,
      audios: [],
      sourceVersion: context.promptSha256,
      referenceVersion: prepared.referenceVersion,
      traceId: input.runId,
      spanId: 'asset-prompt-review:' + id,
      assetPromptReview: context,
    });
    const intent: Intent = {
      id,
      identity,
      attempt,
      backend: this.backend,
      ownerId: input.ownerId,
      projectId: input.projectId,
      sessionId: input.sessionId,
      goalSessionId: input.goalSessionId,
      runId: input.runId,
      goalId: input.goalId,
      contractHash: input.contractHash,
      requestId: body.requestId,
      context,
      contextSha256: digest(context),
      referenceVersion: prepared.referenceVersion,
      inputSha256: digest({ ...body, requestId: undefined }),
      manifest: body.frames.map((frame) => ({
        id: frame.id,
        kind: 'image' as const,
        sha256: hash(Buffer.from(frame.data, 'base64')),
        bytes: Buffer.from(frame.data, 'base64').length,
        seconds: frame.seconds,
      })),
      refs: prepared.refs,
      ...(prepared.anchor ? { anchor: prepared.anchor } : {}),
      ...(prepared.additionalAnchors.length
        ? { additionalAnchors: prepared.additionalAnchors }
        : {}),
      ...(prepared.tailAnchor ? { tailAnchor: prepared.tailAnchor } : {}),
      createdAt: now(),
    };
    await this.authorized(input, context);
    input.signal?.throwIfAborted();
    // A second service/process that already sealed this exact attempt may only
    // look up the original receipt. No await separates claim and first POST.
    const prior = this.sealed<Intent>(INTENT, input.ownerId, id);
    if (prior) {
      const found = await this.lookup(prior, input.token, input.signal, true);
      await this.authorized(input, context);
      return found
        ? this.result(prior, found.job, found.head)
        : this.output(prior, 'unknown', this.cached(prior)?.head);
    }
    this.put(INTENT, input.ownerId, id, intent);
    let response: Response;
    try {
      response = await this.fetch('/api/perception', input.token, input.signal, body);
    } catch {
      input.signal?.throwIfAborted();
      return this.output(intent, 'unknown', undefined, { reason: 'submit_receipt_unknown' });
    }
    this.trace(intent, '生成提示词参考审阅请求回执', {
      requestId: intent.requestId,
      intentId: intent.id,
      promptSha256: context.promptSha256,
      contextSha256: intent.contextSha256,
      referenceVersion: intent.referenceVersion,
      refs: intent.refs,
      anchor: intent.anchor,
      ...(intent.additionalAnchors?.length ? { additionalAnchors: intent.additionalAnchors } : {}),
      tailAnchor: intent.tailAnchor,
      inputSha256: intent.inputSha256,
      httpStatus: response.status,
    });
    let raw: unknown;
    try {
      raw = JSON.parse((await this.bytes(response, 1024 * 1024, input.signal)).toString('utf8'));
    } catch {
      input.signal?.throwIfAborted();
      return this.output(intent, 'unknown', undefined, { reason: 'submit_receipt_unknown' });
    }
    if (!response.ok) {
      const notStarted = z
        .object({
          outcome: z.literal('not_started'),
          code: z.literal('ASSET_PROMPT_REVIEW_NOT_STARTED'),
          requestId: z.literal(intent.requestId),
        })
        .passthrough()
        .safeParse(raw);
      if (notStarted.success) {
        this.put(NOT_STARTED, input.ownerId, intent.id, {
          intentId: intent.id,
          requestId: intent.requestId,
          status: response.status,
          code: notStarted.data.code,
          outcome: notStarted.data.outcome,
        });
        return this.output(intent, 'not_started', undefined, {
          reason: 'backend_confirmed_not_started',
        });
      }
      return this.output(intent, 'unknown', undefined, { reason: 'submit_receipt_unknown' });
    }
    try {
      let found = this.accept(intent, raw);
      if (['queued', 'running'].includes(found.job.status))
        found = (await this.lookup(intent, input.token, input.signal, true)) || found;
      await this.authorized(input, context);
      const result = this.result(intent, found.job, found.head);
      this.trace(intent, '生成提示词参考审阅回执', {
        requestId: intent.requestId,
        jobId: found.job.id,
        status: found.job.status,
        decision: result.decision,
        receiptRef: found.head.receiptRef,
        inputSha256: intent.inputSha256,
        noImageGeneration: true,
        grantsAcceptance: false,
      });
      return result;
    } catch {
      input.signal?.throwIfAborted();
      return this.output(intent, 'unknown', this.cached(intent)?.head, {
        reason: 'receipt_unresolved_or_permission_changed',
      });
    }
  }
  async reconcilePending(
    ownerId: string,
    goalId: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<GenerationPromptReviewPending[]> {
    const pending: GenerationPromptReviewPending[] = [];
    const rows = this.o.store
      .list<Sealed<Intent>>(INTENT, ownerId)
      .filter((row) => row.value?.goalId === goalId);
    for (const row of rows) {
      signal?.throwIfAborted();
      const intent = this.sealed<Intent>(INTENT, ownerId, row.id)!;
      if (intent.ownerId !== ownerId || intent.goalId !== goalId || intent.backend !== this.backend)
        fail('PROMPT_REVIEW_ARCHIVE_INVALID');
      if (this.notStarted(intent)) continue;
      const cached = this.cached(intent);
      // Fee-closure only, never an aligned decision. Revalidated completed and
      // failed are both terminal; review still GETs the fresh original job.
      if (cached && terminal(cached.job)) continue;
      let found: Awaited<ReturnType<GenerationPromptReviewService['lookup']>>;
      try {
        found = await this.lookup(intent, token, signal);
      } catch {
        signal?.throwIfAborted();
      }
      if (found && terminal(found.job)) continue;
      const head = found?.head || this.o.store.get<Head>(HEAD, intent.id, ownerId);
      const status =
        found && ['queued', 'running', 'interrupted'].includes(found.job.status)
          ? (found.job.status as 'queued' | 'running' | 'interrupted')
          : 'unknown';
      pending.push({
        policyVersion: intent.context.version,
        id: head?.jobId || intent.id,
        requestId: intent.requestId,
        ...(head?.jobId ? { jobId: head.jobId } : {}),
        status,
        source: 'generation-prompt-review',
        intentId: intent.id,
        origin: { kind: 'generation-prompt-review-intent', id: intent.id },
        goalId: intent.goalId,
        contractHash: intent.contractHash,
      });
    }
    return pending;
  }
  /** Read the latest authenticated state of an exact original policy request.
   * This never constructs a prompt, grants generation, or submits a POST. */
  async readOriginal(input: {
    ownerId: string;
    goalId: string;
    requestId: string;
    jobId?: string;
    policyVersion?: AssetPromptReviewPolicyVersion;
    token: string;
    signal?: AbortSignal;
  }): Promise<GenerationPromptReviewResult> {
    input.signal?.throwIfAborted();
    const id = /^asset-prompt-review:([a-f0-9]{64})$/u.exec(input.requestId)?.[1];
    const intent = id && this.sealed<Intent>(INTENT, input.ownerId, id);
    if (!intent) fail('PROMPT_REVIEW_ORIGINAL_UNAVAILABLE');
    const goal = this.o.store.get<AgentGoal>('agent-goal', input.goalId, input.ownerId);
    if (
      intent.id !== id ||
      intent.requestId !== input.requestId ||
      intent.ownerId !== input.ownerId ||
      intent.goalId !== input.goalId ||
      intent.backend !== this.backend ||
      !goal ||
      goal.projectId !== intent.projectId ||
      goal.sessionId !== intent.goalSessionId ||
      (input.policyVersion && input.policyVersion !== intent.context.version) ||
      digest(assetPromptReviewContextSchema.parse(intent.context)) !== intent.contextSha256
    )
      fail('PROMPT_REVIEW_ORIGINAL_UNAVAILABLE');
    const previous = this.cached(intent);
    if (input.jobId && previous && input.jobId !== previous.job.id)
      fail('PROMPT_REVIEW_RECEIPT_MISMATCH');
    let found: Awaited<ReturnType<GenerationPromptReviewService['lookup']>>;
    try {
      found = await this.lookup(intent, input.token, input.signal);
    } catch {
      input.signal?.throwIfAborted();
    }
    input.signal?.throwIfAborted();
    if (found && input.jobId && input.jobId !== found.job.id)
      fail('PROMPT_REVIEW_RECEIPT_MISMATCH');
    if (found) return this.result(intent, found.job, found.head);
    return {
      ...this.output(intent, 'unknown', previous?.head, { reason: 'original_receipt_unresolved' }),
      ...(input.jobId ? { jobId: input.jobId } : {}),
    };
  }
  /** Bounded, authenticated readback for the next Main decision. Terminal jobs
   * are intentionally included: fee closure alone must not swallow feedback.
   * The returned decisions describe old candidate bytes, never authorization. */
  async recentOriginals(
    scope: GenerationPromptReviewInboxScope,
    token: string,
    signal?: AbortSignal,
    /** Host-only child handoff: select Main's matching sources before LIMIT. */
    parentReferenceIds?: ReadonlySet<string>,
  ) {
    const check = () => {
      signal?.throwIfAborted();
      const goal = this.o.store.get<AgentGoal>('agent-goal', scope.goalId, scope.ownerId);
      if (
        !goal ||
        goal.projectId !== scope.projectId ||
        goal.sessionId !== scope.sessionId ||
        goal.contractHash !== scope.contractHash ||
        goal.currentRunId !== scope.runId ||
        !['active', 'reviewing'].includes(goal.status)
      )
        fail('PROMPT_REVIEW_GOAL_CHANGED');
    };
    check();
    // Existing-output audits have their own evidence channel and may have used
    // a layer batch prompt. Do not turn their verdicts into generation guidance.
    const rows = this.o.store.db
      .prepare(
        `
      SELECT id FROM records AS original WHERE kind=? AND owner=? AND json_valid(data)
        AND json_extract(data,'$.value.goalId')=?
        AND json_extract(data,'$.value.projectId')=?
        AND json_extract(data,'$.value.goalSessionId')=?
        AND json_extract(data,'$.value.contractHash')=?
        AND json_extract(data,'$.value.backend')=?
        AND (? IS NULL OR (
          json_extract(data,'$.value.sessionId')=?
          AND json_type(data,'$.value.refs')='array'
          AND json_array_length(data,'$.value.refs')>0
          AND NOT EXISTS (
            SELECT 1 FROM json_each(original.data,'$.value.refs') AS ref
            WHERE CASE WHEN ref.type='object'
              THEN COALESCE(json_extract(ref.value,'$.referenceId') IN
                (SELECT value FROM json_each(?)),0) ELSE 0 END = 0
          )
        ))
        AND NOT EXISTS (
          SELECT 1 FROM records AS fidelity WHERE fidelity.kind='${GAME_ASSET_FIDELITY_RECEIPT}'
            AND fidelity.owner=original.owner
            AND (${fidelityReviewRequestIdSql})=json_extract(original.data,'$.value.requestId')
        )
      ORDER BY rowid DESC LIMIT 4
    `,
      )
      .all(
        INTENT,
        scope.ownerId,
        scope.goalId,
        scope.projectId,
        scope.sessionId,
        scope.contractHash,
        this.backend,
        parentReferenceIds ? JSON.stringify([...parentReferenceIds]) : null,
        scope.sessionId,
        JSON.stringify([...(parentReferenceIds ?? [])]),
      ) as { id: string }[];
    const items = await Promise.all(
      rows.slice(0, 3).map(async ({ id }) => {
        const intent = this.sealed<Intent>(INTENT, scope.ownerId, id)!;
        if (
          !intent ||
          intent.id !== id ||
          intent.goalId !== scope.goalId ||
          intent.contractHash !== scope.contractHash ||
          intent.projectId !== scope.projectId ||
          intent.goalSessionId !== scope.sessionId ||
          intent.ownerId !== scope.ownerId ||
          intent.backend !== this.backend ||
          (parentReferenceIds && (intent.sessionId !== scope.sessionId ||
            !intent.refs.length || !intent.refs.every(ref => parentReferenceIds.has(ref.referenceId))))
        )
          fail('PROMPT_REVIEW_ARCHIVE_INVALID');
        const result = this.notStarted(intent)
          ? this.output(intent, 'not_started', undefined, { reason: 'original_not_started' })
          : await this.readOriginal({
              ownerId: scope.ownerId,
              goalId: scope.goalId,
              requestId: intent.requestId,
              token,
              signal,
            });
        check();
        // A previously valid review remains historical if the authorized
        // reference changed; never silently transplant it onto new pixels.
        const currentReference = intent.refs.every((ref) => {
          try {
            const current = this.o.references.get(scope.ownerId, ref.referenceId);
            return (
              current.projectId === scope.projectId &&
              current.status === 'ready' &&
              current.sha256 === ref.sourceSha256 &&
              current.bytes === ref.sourceBytes
            );
          } catch {
            return false;
          }
        });
        return {
          intentId: id,
          originalRunId: intent.runId,
          actorSessionId: intent.sessionId,
          kind: intent.context.kind,
          prompt: intent.context.prompt,
          referenceRelation: currentReference
            ? ('matches_current_reference' as const)
            : ('changed_or_unavailable' as const),
          result,
        };
      }),
    );
    check();
    return { items, moreAvailable: rows.length > 3 };
  }
}
