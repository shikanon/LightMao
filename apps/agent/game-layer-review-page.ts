import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GameAssetFidelityContext } from './game-asset-fidelity.ts';
import { readCurrentGameLayerCandidates } from './game-asset-fidelity.ts';
import type { ConversationAttachmentService, ScopedAttachmentLayerReview } from './conversation-attachments.ts';
import { attachmentLayerReferenceCrop } from './attachment-layer-comparison.ts';
import { readReferenceFrameOrigin, type ReferenceDerivedAssetGrant } from './reference-frame-tools.ts';
import { parseGameAssetDeclarations } from './game-asset-coverage.ts';

const protocol = 'game-layer-review-page-v1';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const path = z.string().min(1).max(400).refine((value) =>
  !/[\\:\u0000-\u001f\u007f?#]/u.test(value) &&
  value.split('/').every((part) => part && part !== '.' && part !== '..'));
export const gameLayerReviewPageInput = z.object({
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.number().int().min(1).max(2).default(1),
  snapshot: sha.optional(),
  assetPath: path.optional(),
}).strict().refine((value) => value.offset === 0 || !!value.snapshot,
  '图层评审续页必须使用首页返回的snapshot');
export type GameLayerReviewPageQuery = z.input<typeof gameLayerReviewPageInput>;
type Candidate = ReturnType<typeof readCurrentGameLayerCandidates>['candidates'][number];
type Origin = NonNullable<ReturnType<typeof readReferenceFrameOrigin>>;
type OptionalOriginDetails = 'sourceFrameDimensions' | 'outputDimensions' |
  'referenceAssetId' | 'referenceAssetSha256' | 'frameSelection' | 'manifestSha256' | 'scope';
type PageOrigin = Omit<Origin, OptionalOriginDetails> & Partial<Pick<Origin, OptionalOriginDetails>>;
type Declarations = {
  status: 'observed' | 'unavailable';
  reason?: string;
  contract?: { path: 'docs/game-contract.json'; sha256: string };
  slots: NonNullable<ReturnType<typeof parseGameAssetDeclarations>>;
};
type LayerContext = GameAssetFidelityContext & { contractText?: string };
type Item = {
  generationJobId: string;
  assetId: string;
  assetSha256: string;
  path: string;
  paths: string[];
  omittedPaths: number;
  presence: 'snapshot-byte-match-only';
  runtimeDisplayed: 'unknown';
  intendedGameUse: 'not-verified';
  origin?: PageOrigin;
  originDetailsOmitted?: true;
  layerDetailsOmitted?: true;
  declaredSlots: {
    slot: string;
    path: string;
    matchedPath: string;
    mapping: 'declared-path' | 'explicit-runtime-path';
    useExcerpt?: string;
    requirement: 'required' | 'optional' | 'unspecified';
    fit: 'not-verified';
  }[];
  omittedDeclaredSlots: number;
  layer?: {
    zIndex: number;
    baseWidth: number;
    baseHeight: number;
    absoluteBBox: number[];
  };
  review: Omit<ScopedAttachmentLayerReview, 'assetId'>;
  readReview?: { tool: 'get_perception_result'; parameters: { jobId: string } };
};
export interface GameLayerReviewPage {
  protocol: typeof protocol;
  status: 'observed' | 'unavailable';
  reason?: string;
  sourceSha256?: string;
  goalId?: string;
  contractHash?: string;
  snapshot?: string;
  offset: number;
  limit: number;
  assetPath?: string;
  candidateCount: number;
  items: Item[];
  declarations?: Omit<Declarations, 'slots'>;
  instruction?: string;
  next?: { tool: 'list_game_asset_slots'; parameters: GameLayerReviewPageQuery & { view: 'layer_reviews' } };
  grantsAcceptance: false;
  grantsPermissions: false;
  submitsMedia: false;
  progressGranted: false;
}

/** Every page recomputes authenticated current candidates. Only existing native
 * GETs occur; a pending/unknown job never enters the advancement/recovery path. */
export async function readGameLayerReviewPage(options: {
  currentContext: () => Promise<LayerContext>;
  service: Pick<ConversationAttachmentService, 'readExistingLayerReviews'>;
  token: string;
  query: GameLayerReviewPageQuery;
  signal?: AbortSignal;
}): Promise<GameLayerReviewPage> {
  const query = gameLayerReviewPageInput.parse(options.query);
  const unavailable = (reason: string): GameLayerReviewPage => ({
    protocol, status: 'unavailable', reason, offset: query.offset, limit: query.limit,
    ...(query.assetPath ? { assetPath: query.assetPath } : {}),
    candidateCount: 0, items: [], grantsAcceptance: false, grantsPermissions: false,
    submitsMedia: false, progressGranted: false,
  });
  const collect = async () => {
    options.signal?.throwIfAborted();
    const context = await options.currentContext();
    const current = readCurrentGameLayerCandidates(context);
    const references = new Set(context.referenceSources.map((ref) => ref.id));
    const origin = (entry: Candidate) => {
      const pair = entry.pair;
      if (!pair) return;
      const grant = context.store.get<ReferenceDerivedAssetGrant>(
        'reference-derived-asset-grant', pair.referenceAssetId, context.ownerId);
      if (grant?.manifest.outputSha256 !== pair.layerComparison.referenceSha256 ||
        !attachmentLayerReferenceCrop(pair.layerComparison, grant.manifest)) return;
      const verified = readReferenceFrameOrigin(context.store, context.ownerId, context.projectId,
        references, pair.referenceAssetId);
      if (verified && context.referenceSources.some((ref) =>
        ref.id === verified.referenceId && ref.sha256 === verified.sourceSha256)) return verified;
    };
    const contractPath = 'docs/game-contract.json' as const;
    const contractFile = context.source.files.find((file) => file.path === contractPath);
    let declarations: Declarations = { status: 'unavailable', reason: 'contract_missing', slots: [] };
    if (contractFile) {
      declarations = { status: 'unavailable', reason: 'contract_bytes_unavailable',
        contract: { path: contractPath, sha256: contractFile.sha256 }, slots: [] };
      if (typeof context.contractText === 'string' && Buffer.byteLength(context.contractText) <= 128000 &&
        Buffer.byteLength(context.contractText) === contractFile.bytes &&
        createHash('sha256').update(context.contractText).digest('hex') === contractFile.sha256) {
        let slots: Declarations['slots'] | undefined;
        try { slots = parseGameAssetDeclarations(context.contractText); } catch { /* Unavailable declarations. */ }
        declarations = { ...declarations, ...(slots
          ? { status: 'observed', reason: undefined, slots }
          : { reason: 'asset_declarations_not_supported' }) };
      }
    }
    const candidates = current.candidates.filter((entry) => entry.paths.length &&
      (!query.assetPath || entry.paths.includes(query.assetPath)))
      .map((entry) => ({ ...entry, origin: origin(entry) }));
    const snapshot = digest({
      ...current, candidates, declarations,
      runIds: [...context.runIds].sort(),
      assetPath: query.assetPath ?? null,
    });
    return { context, current, candidates, declarations, snapshot };
  };
  let first: Awaited<ReturnType<typeof collect>>;
  try { first = await collect(); } catch {
    options.signal?.throwIfAborted();
    return unavailable('current_layer_scope_unavailable');
  }
  if (query.snapshot && query.snapshot !== first.snapshot)
    return unavailable('layer_snapshot_changed');
  const selected = first.candidates.slice(query.offset, query.offset + query.limit);
  const reviews = await options.service.readExistingLayerReviews({
    ownerId: first.context.ownerId, projectId: first.context.projectId,
    sessionId: first.context.sessionId, runId: first.context.runId, token: options.token,
  }, selected.flatMap((entry) => entry.origin && entry.pair ? [entry.pair] : []),
  new Set(first.context.runIds), options.signal, first.current.reviewScopes);
  let after: Awaited<ReturnType<typeof collect>>;
  try { after = await collect(); } catch {
    options.signal?.throwIfAborted();
    return unavailable('current_layer_scope_changed');
  }
  if (after.snapshot !== first.snapshot) return unavailable('layer_snapshot_changed_during_read');
  const items: Item[] = selected.map((entry) => {
    const original = reviews.find((review) => review.assetId === entry.assetId);
    const { assetId: _id, ...review } = original ?? {
      assetId: entry.assetId, referenceAssetId: entry.pair?.referenceAssetId ?? '',
      status: 'unavailable' as const, exactReferenceCrop: false,
    };
    const layer = entry.origin ? entry.pair?.layerComparison : undefined;
    const paths = query.assetPath
      ? [query.assetPath, ...entry.paths.filter((alias) => alias !== query.assetPath)]
      : entry.paths;
    // Match only the requested consumer alias when present. Identical bytes at
    // another path do not authorize a declaration to describe this consumer.
    const targetPaths = query.assetPath ? [query.assetPath] : paths;
    const declaredSlots = first.declarations.slots.flatMap((slot) => {
      const matchedPath = targetPaths.find((path) =>
        path === slot.path || slot.runtimePaths.includes(path));
      return matchedPath ? [{
        slot: slot.slot, path: slot.path, matchedPath,
        mapping: matchedPath === slot.path ? 'declared-path' as const : 'explicit-runtime-path' as const,
        ...(slot.use ? { useExcerpt: slot.use } : {}),
        requirement: slot.requirement, fit: 'not-verified' as const,
      }] : [];
    });
    return {
      generationJobId: entry.jobId, assetId: entry.assetId, assetSha256: entry.assetSha256,
      path: paths[0], paths: paths.slice(0, 2), omittedPaths: Math.max(0, paths.length - 2),
      presence: 'snapshot-byte-match-only', runtimeDisplayed: 'unknown', intendedGameUse: 'not-verified',
      ...(entry.origin ? { origin: entry.origin } : {}),
      declaredSlots: declaredSlots.slice(0, 2), omittedDeclaredSlots: Math.max(0, declaredSlots.length - 2),
      ...(layer ? { layer: { zIndex: layer.zIndex, baseWidth: layer.baseWidth,
        baseHeight: layer.baseHeight, absoluteBBox: layer.absoluteBBox } } : {}),
      review,
      ...(review.jobId ? { readReview: {
        tool: 'get_perception_result' as const, parameters: { jobId: review.jobId },
      } } : {}),
    };
  });
  const nextOffset = query.offset + items.length;
  const { slots: _slots, ...declarations } = first.declarations;
  return {
    protocol, status: 'observed', sourceSha256: first.current.sourceSha256,
    goalId: first.context.goalId, contractHash: first.context.contractHash,
    snapshot: first.snapshot, offset: query.offset, limit: query.limit,
    ...(query.assetPath ? { assetPath: query.assetPath } : {}),
    candidateCount: first.candidates.length, items, declarations,
    instruction: 'origin是已核验原视频、帧、时间和裁剪来源。sampledSeconds是观察采样时间，decodedSeconds如有则是原片实际解码时间。declaredSlots仅为当前合同的精确路径声明；别名同字节不证明用途相同，声明也不证明适配。用readReview核对主体与未知，按origin.frameSelection回读原片对应帧，结合当前同阶段试玩再决定复用或修订。没有精确声明时保留未映射，不能按文件名猜角色。原图裁剪相符不证明目标槽位、完整身体、动作或游戏内显示。',
    ...(nextOffset < first.candidates.length ? { next: {
      tool: 'list_game_asset_slots' as const, parameters: {
        view: 'layer_reviews' as const, ...query, offset: nextOffset, snapshot: first.snapshot,
      },
    } } : {}),
    grantsAcceptance: false, grantsPermissions: false, submitsMedia: false, progressGranted: false,
  };
}

/** Compact excerpts/aliases first. If records still exceed the context budget,
 * advance only past the whole records actually shown, preserving the cursor. */
export function gameLayerReviewPageContext(value: unknown, limit: number): string | undefined {
  if (!value || typeof value !== 'object' ||
      (value as GameLayerReviewPage).protocol !== protocol ||
      !Array.isArray((value as GameLayerReviewPage).items)) return;
  const page = structuredClone(value as GameLayerReviewPage);
  const render = () => JSON.stringify(page);
  if (render().length <= limit) return render();
  for (const item of page.items) {
    delete item.review.observationExcerpt;
    item.omittedPaths += Math.max(0, item.paths.length - 1);
    item.paths = [item.path];
  }
  delete page.instruction;
  if (render().length > limit) for (const item of page.items) {
    if (!item.origin) continue;
    delete item.origin.sourceFrameDimensions;
    delete item.origin.outputDimensions;
    // The paired review retains the same exported asset identity. Keep video,
    // frame, time, crop and grant SHA in place; full details stay in the archive.
    delete item.origin.referenceAssetId;
    delete item.origin.referenceAssetSha256;
    item.originDetailsOmitted = true;
  }
  if (render().length > limit) for (const item of page.items) {
    // The item already carries this source SHA. Native job/output identity and
    // exported reference SHA remain intact for an exact original-result read.
    delete item.review.sourceSha256;
    delete item.review.purpose;
    delete item.review.terminalUpdatedAt;
  }
  if (render().length > limit) for (const item of page.items) {
    if (!item.origin) continue;
    delete item.origin.frameSelection;
    delete item.origin.manifestSha256;
    delete item.origin.scope;
    item.originDetailsOmitted = true;
  }
  if (render().length > limit) for (const item of page.items) {
    if (!item.layer) continue;
    delete item.layer;
    item.layerDetailsOmitted = true;
  }
  while (render().length > limit && page.items.length) {
    page.items.pop();
    page.next = {
      tool: 'list_game_asset_slots', parameters: {
        view: 'layer_reviews', offset: page.offset + page.items.length,
        limit: 1, snapshot: page.snapshot, ...(page.assetPath ? { assetPath: page.assetPath } : {}),
      },
    };
  }
  return render().length <= limit ? render() : undefined;
}
