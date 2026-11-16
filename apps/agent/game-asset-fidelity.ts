import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type {
  AgentGoal,
  Asset,
  GenerationJob,
  Project,
  Run,
  Session,
  ToolDetail,
} from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  assetPromptReviewResultSchema,
  assetPromptReviewVersion,
  assetPromptReviewLegacyVersion,
  assetPromptReviewPolicySchema,
  type AssetPromptReviewPolicyVersion,
} from '../../packages/shared/generation-prompt-review.ts';
import type { GenerationPromptReviewResult } from './generation-prompt-review.ts';
import type { EngineSnapshot } from './engine-snapshot.ts';
import { attachmentLayerComparison } from './attachment-layer-comparison.ts';
import type { ScopedAttachmentLayerPair, ScopedAttachmentLayerReview } from './conversation-attachments.ts';
import { prepareGameLayerInvestigationWork, type GameLayerInvestigationWork } from './game-layer-work.ts';
import {
  recoveryDigest,
  SUBAGENT_ATTEMPT_KIND,
  type SubagentExecutionAttempt,
} from './subagent-recovery.ts';

export const GAME_ASSET_FIDELITY_CLAIM = 'game-asset-fidelity-claim';
export const GAME_ASSET_FIDELITY_RECEIPT = 'game-asset-fidelity-receipt';
export const gameAssetFidelityIndexVersion = 'game-asset-fidelity-v2';
const HEAD = 'game-asset-fidelity-head';
const version = 'game-asset-fidelity-v1' as const;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[\w:-]+$/u);
const file = z
  .object({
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
    bytes: z.number().int().nonnegative(),
    sha256: sha,
  })
  .strict();

export interface GameAssetFidelityCandidate {
  job: GenerationJob;
  asset: Asset;
  prompt: string;
  producerArchiveRef: string;
  producerPayloadSha256: string;
}
export interface GameAssetFidelityOptions {
  store: Store;
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  /** Fresh, trusted file-worker fingerprint, not a model's manifest. */
  source: EngineSnapshot;
  /** Authenticated, complete owner/project history. No provider calls are made here. */
  jobs: GenerationJob[];
  runIds: Set<string>;
  referenceSources: { id: string; sha256: string }[];
  /** Must reconcile the same service intent on pending/unknown, never resubmit it. */
  review: (candidate: GameAssetFidelityCandidate) => Promise<GenerationPromptReviewResult>;
  layerReviews?: (
    pairs: readonly ScopedAttachmentLayerPair[],
    mayStart: boolean,
  ) => Promise<ScopedAttachmentLayerReview[]>;
  /** Original policy receipt reconciliation only: no new prompt or POST. */
  reconcileLegacy?: (input: {
    requestId: string;
    jobId?: string;
    policyVersion: AssetPromptReviewPolicyVersion;
  }) => Promise<GenerationPromptReviewResult>;
  signal?: AbortSignal;
  /** Recheck after asynchronous review before publishing. Without it the caller
   * must compare returned sourceSha256 to its fresh fingerprint before use. */
  currentSource?: () => Promise<EngineSnapshot>;
}
export type GameAssetFidelityContext = Omit<GameAssetFidelityOptions,
  'review' | 'layerReviews' | 'reconcileLegacy' | 'currentSource'>;
export interface GameAssetFidelityObservation {
  text: string;
  publishable: boolean;
  sourceSha256: string;
  scope: { goalId: string; contractHash: string; runId: string };
  selectedIdentity?: string;
  receiptRef?: string;
  layerWork?: GameLayerInvestigationWork;
  diagnostics: {
    eligibleAssets: number;
    missingProducer: number;
    rejectedProducers: number;
    rejectedJobs: number;
    unscopedLayerAssets: number;
    pendingAbsent: number;
    reviewed: number;
    included: number;
    omitted: number;
    legacyReconciled?: boolean;
    reason?: 'scope_changed' | 'source_changed' | 'pending_asset_absent' | 'legacy_review_pending';
  };
}
type Binding = { projectId: string; sessionId: string };
type Candidate = GameAssetFidelityCandidate & { identity: string; paths: string[] };
type LayerComparison = {
  jobId: string;
  assetId: string;
  assetSha256: string;
  path?: string;
  paths: string[];
  pair?: ScopedAttachmentLayerPair;
  review?: Omit<ScopedAttachmentLayerReview, 'assetId'>;
  compare?: {
    tool: 'analyze_attachment';
    parameters: { assetId: string; referenceAssetId: string };
  };
};
type Scope = {
  ownerId: string;
  projectId: string;
  sessionId: string;
  goalId: string;
  contractHash: string;
  referenceSources: { id: string; sha256: string }[];
};
type Claim = Scope & {
  reviewPolicyVersion?: AssetPromptReviewPolicyVersion;
  id: string;
  version: typeof version;
  jobId: string;
  requestId: string;
  assetId: string;
  assetSha256: string;
  promptSha256: string;
  producerArchiveRef: string;
  producerPayloadSha256: string;
  sourceSha256: string;
  runId: string;
};
type Receipt = {
  id: string;
  claimRef: string;
  claimSha256: string;
  sequence: number;
  previous: { id: string; sha256: string } | null;
  runId: string;
  sourceSha256: string;
  at: string;
  result: GenerationPromptReviewResult;
  /** A malformed result is preserved privately, never interpreted as success. */
  outcome: 'terminal' | 'pending' | 'unknown' | 'refreshable';
  validated: boolean;
};
type Sealed<T> = { id: string; value: T; sha256: string };
type Head = {
  id: string;
  claimSha256: string;
  sequence: number;
  receiptRef?: string;
  receiptSha256?: string;
  sha256: string;
};
type State = { claim: Sealed<Claim>; head: Head; receipt?: Sealed<Receipt> };
const active = new WeakMap<Store, Map<string, Promise<GameAssetFidelityObservation>>>();
function fail(): never {
  throw Object.assign(Error('素材忠实性诊断的归属、字节或原始凭据未通过核验。'), {
    code: 'GAME_ASSET_FIDELITY_INVALID',
  });
}
function sourceFiles(source: EngineSnapshot) {
  if (
    !sha.safeParse(source.sha256).success ||
    !Array.isArray(source.files) ||
    source.files.length > 4096
  )
    fail();
  const files = source.files.map((value) => file.parse(value));
  if (
    files.some((f, index) => index > 0 && files[index - 1].path >= f.path) ||
    digest(files) !== source.sha256 ||
    files.reduce((sum, f) => sum + f.bytes, 0) !== source.totalBytes
  )
    fail();
  return files;
}
function seal<T extends { id: string }>(store: Store, kind: string, owner: string, value: T) {
  const row: Sealed<T> = { id: value.id, value, sha256: digest(value) };
  const text = JSON.stringify(row);
  store.db
    .prepare(
      'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
    )
    .run(kind, value.id, owner, text);
  const actual = store.db
    .prepare('SELECT owner,data FROM records WHERE kind=? AND id=?')
    .get(kind, value.id) as { owner: string; data: string } | undefined;
  if (!actual || actual.owner !== owner || actual.data !== text) fail();
  return row;
}
function readSealed<T extends { id: string }>(
  store: Pick<Store, 'get'>,
  kind: string,
  owner: string,
  ref: string,
) {
  const row = store.get<Sealed<T>>(kind, ref, owner);
  if (row && (row.id !== ref || row.value?.id !== ref || row.sha256 !== digest(row.value))) fail();
  return row;
}
function saveHead(store: Store, owner: string, body: Omit<Head, 'sha256'>) {
  const head = { ...body, sha256: digest(body) };
  store.put(HEAD, owner, head);
  return head;
}
function atomic<T>(store: Store, work: () => T): T {
  store.db.exec('SAVEPOINT game_asset_fidelity');
  try {
    const value = work();
    store.db.exec('RELEASE game_asset_fidelity');
    return value;
  } catch (error) {
    store.db.exec('ROLLBACK TO game_asset_fidelity; RELEASE game_asset_fidelity');
    throw error;
  }
}
function state(store: Pick<Store, 'get'>, scope: Scope, identity: string): State | undefined {
  const claim = readSealed<Claim>(store, GAME_ASSET_FIDELITY_CLAIM, scope.ownerId, identity);
  const head = store.get<Head>(HEAD, identity, scope.ownerId);
  if (!claim && !head) return;
  if (!claim || !head) fail();
  const { sha256, ...unsigned } = head;
  if (
    digest(unsigned) !== sha256 ||
    head.id !== identity ||
    head.claimSha256 !== claim.sha256 ||
    !Number.isSafeInteger(head.sequence) ||
    head.sequence < 0 ||
    digest(scope) !== digest(pickScope(claim.value)) ||
    claim.value.version !== version ||
    identityFor(
      claim.value,
      claim.value.jobId,
      claim.value.assetId,
      claim.value.assetSha256,
      claim.value.promptSha256,
      policyOf(claim.value),
    ) !== identity
  )
    fail();
  const receipt = head.receiptRef
    ? readSealed<Receipt>(store, GAME_ASSET_FIDELITY_RECEIPT, scope.ownerId, head.receiptRef)
    : undefined;
  if (
    (!receipt && (head.sequence !== 0 || head.receiptSha256 !== undefined)) ||
    (receipt &&
      (receipt.sha256 !== head.receiptSha256 ||
        receipt.value.claimRef !== identity ||
        receipt.value.claimSha256 !== claim.sha256 ||
        receipt.value.sequence !== head.sequence ||
        receipt.id !== identity + ':' + head.sequence ||
        (head.sequence === 1 ? receipt.value.previous !== null : !receipt.value.previous)))
  )
    fail();
  if (receipt?.value.previous) {
    const previous = readSealed<Receipt>(
      store,
      GAME_ASSET_FIDELITY_RECEIPT,
      scope.ownerId,
      receipt.value.previous.id,
    );
    if (
      !previous ||
      previous.sha256 !== receipt.value.previous.sha256 ||
      previous.value.claimRef !== identity ||
      previous.value.sequence !== head.sequence - 1
    )
      fail();
  }
  return { claim, head, receipt };
}

/** Read a current-policy intrinsic revision from its original sealed chain.
 * This is diagnostic data; file presence, runtime visibility, permission and
 * completion remain separate checks. No review or generation is submitted. */
export function readGameAssetRevision(o: {
  store: Pick<Store, 'get' | 'db'>;
  scope: Scope;
  jobId: string;
  assetId: string;
  assetSha256: string;
  reviewJobId: string;
}) {
  const rows = o.store.db
    .prepare(
      `SELECT id FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.value.goalId')=? AND json_extract(data,'$.value.contractHash')=? AND json_extract(data,'$.value.jobId')=? AND json_extract(data,'$.value.assetId')=? AND json_extract(data,'$.value.assetSha256')=? AND json_extract(data,'$.value.reviewPolicyVersion')=? LIMIT 2`,
    )
    .all(
      GAME_ASSET_FIDELITY_CLAIM,
      o.scope.ownerId,
      o.scope.goalId,
      o.scope.contractHash,
      o.jobId,
      o.assetId,
      o.assetSha256,
      assetPromptReviewVersion,
    );
  if (rows.length !== 1) return;
  const verified = state(o.store, o.scope, rows[0].id as string);
  const receipt = verified?.receipt,
    result = receipt?.value.result;
  const review = assetPromptReviewResultSchema.safeParse(result?.review);
  if (
    !verified ||
    !receipt ||
    !result ||
    receipt.value.outcome !== 'terminal' ||
    receipt.value.validated !== true ||
    result.decision !== 'revise' ||
    result.policyVersion !== assetPromptReviewVersion ||
    result.jobId !== o.reviewJobId ||
    !review.success ||
    review.data.decision !== 'revise' ||
    result.noImageGeneration !== true ||
    result.grantsAcceptance !== false ||
    result.sourceVersion !== verified.claim.value.promptSha256 ||
    result.proof?.anchor?.assetId !== o.assetId ||
    result.proof.anchor.transport.original.sha256 !== o.assetSha256
  )
    return;
  return {
    claimRef: verified.claim.id,
    claimSha256: verified.claim.sha256,
    receiptRef: receipt.id,
    receiptSha256: receipt.sha256,
    deviationCount: review.data.deviations.length,
    deviations: review.data.deviations.slice(0, 3).map((d) => ({
      aspect: d.aspect.slice(0, 100),
      observed: d.observed.slice(0, 180),
      requested: d.requested.slice(0, 180),
      evidenceIds: d.evidenceIds,
    })),
  };
}
function pickScope(o: Scope): Scope {
  return {
    ownerId: o.ownerId,
    projectId: o.projectId,
    sessionId: o.sessionId,
    goalId: o.goalId,
    contractHash: o.contractHash,
    referenceSources: o.referenceSources,
  };
}
function identityFor(
  scope: Scope,
  jobId: string,
  assetId: string,
  assetSha256: string,
  promptSha256: string,
  policyVersion: AssetPromptReviewPolicyVersion = assetPromptReviewVersion,
) {
  return digest({
    version,
    ...pickScope(scope),
    jobId,
    assetId,
    assetSha256,
    promptSha256,
    ...(policyVersion === assetPromptReviewLegacyVersion
      ? {}
      : { reviewPolicyVersion: policyVersion }),
  });
}
function policyOf(claim: Claim) {
  return assetPromptReviewPolicySchema.parse(
    claim.reviewPolicyVersion || assetPromptReviewLegacyVersion,
  );
}
function checkScope(o: GameAssetFidelityContext, scope: Scope) {
  const { store, ownerId } = o;
  const project = store.get<Project>('project', o.projectId, ownerId);
  const session = store.get<Session>('session', o.sessionId, ownerId);
  const goal = store.get<AgentGoal>('agent-goal', o.goalId, ownerId);
  const run = store.get<Run>('run', o.runId, ownerId);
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
    goal.contractHash !== o.contractHash ||
    !['active', 'reviewing'].includes(goal.status) ||
    goal.currentRunId !== o.runId ||
    !run ||
    run.id !== o.runId ||
    run.goalId !== o.goalId ||
    run.projectId !== o.projectId ||
    run.sessionId !== o.sessionId ||
    run.status !== 'running' ||
    (session.activeRunId !== undefined && session.activeRunId !== o.runId) ||
    !o.runIds.has(o.runId)
  )
    fail();
  for (const ref of scope.referenceSources) {
    const current = store.get<ReferenceMedia & { ownerId?: string }>(
      'reference-media',
      ref.id,
      ownerId,
    );
    if (
      !current ||
      current.id !== ref.id ||
      current.projectId !== o.projectId ||
      current.sha256 !== ref.sha256 ||
      current.status !== 'ready' ||
      (current.ownerId !== undefined && current.ownerId !== ownerId) ||
      !run.referenceIds?.includes(ref.id)
    )
      fail();
  }
  return digest({
    project: { id: project.id, root: project.root, access: project.access },
    objective: goal.objective,
    constraints: goal.userConstraints?.map((c) => c.text),
    scope,
  });
}
function bindings(o: GameAssetFidelityContext) {
  const result = new Map<string, Binding>();
  const main = (runId: string) => {
    const run = o.store.get<Run>('run', runId, o.ownerId);
    return (
      run &&
      run.id === runId &&
      run.projectId === o.projectId &&
      run.sessionId === o.sessionId &&
      run.goalId === o.goalId
    );
  };
  const task = (taskId: string) => {
    const t = o.store.get<SubAgentTask & { ownerId?: string; branchProjectId?: string }>(
      'subagent-task',
      taskId,
      o.ownerId,
    );
    return t &&
      t.id === taskId &&
      (t.ownerId === undefined || t.ownerId === o.ownerId) &&
      t.projectId === o.projectId &&
      t.sessionId === o.sessionId &&
      t.goalBinding?.goalId === o.goalId &&
      t.goalBinding.contractHash === o.contractHash &&
      main(t.parentRunId) &&
      (!t.branchProjectId || t.branchProjectId === t.id)
      ? t
      : undefined;
  };
  for (const runId of o.runIds) {
    id.parse(runId);
    if (main(runId)) {
      result.set(runId, { projectId: o.projectId, sessionId: o.sessionId });
      continue;
    }
    const legacy = task(runId);
    if (legacy) {
      result.set(runId, { projectId: legacy.id, sessionId: legacy.id });
      continue;
    }
    const attempt = o.store.get<SubagentExecutionAttempt>(SUBAGENT_ATTEMPT_KIND, runId, o.ownerId);
    if (!attempt) continue;
    const { sha256, ...body } = attempt;
    const t = task(attempt.taskId);
    if (
      t &&
      recoveryDigest(body) === sha256 &&
      attempt.id === runId &&
      attempt.attempt.id === runId &&
      Number.isSafeInteger(attempt.attempt.number) &&
      attempt.attempt.number > 0 &&
      attempt.ownerId === o.ownerId &&
      attempt.projectId === o.projectId &&
      attempt.sessionId === o.sessionId &&
      attempt.agentId === (t.agentId || t.id) &&
      attempt.goalBinding?.goalId === o.goalId &&
      attempt.goalBinding.contractHash === o.contractHash &&
      main(attempt.attempt.parentRunId)
    )
      result.set(runId, { projectId: t.id, sessionId: t.id });
  }
  return result;
}
function candidates(
  o: GameAssetFidelityContext,
  scope: Scope,
  diagnostics: GameAssetFidelityObservation['diagnostics'],
) {
  const files = sourceFiles(o.source),
    actors = bindings(o);
  const producers = new Map<string, { prompt: string; ref: string; sha256: string }>();
  const ambiguous = new Set<string>();
  const rows = o.store.db
    .prepare(
      "SELECT id,data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.name') IN ('generate_image','decompose_reference_image') ORDER BY rowid",
    )
    .all(o.ownerId) as { id: string; data: string }[];
  for (const row of rows) {
    const detail = JSON.parse(row.data) as ToolDetail,
      actor = actors.get(detail.runId);
    if (!actor) continue;
    try {
      const payload = o.store.get<{ id: string; text: string; sha256?: string }>(
        'tool-payload',
        row.id,
        o.ownerId,
      );
      if (
        detail.ownerId !== o.ownerId ||
        detail.projectId !== actor.projectId ||
        detail.sessionId !== actor.sessionId ||
        detail.id !== row.id ||
        detail.version !== 1 ||
        detail.state !== 'completed' ||
        detail.isError ||
        detail.id !== hash(`${detail.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
        !payload ||
        payload.id !== row.id ||
        typeof payload.text !== 'string' ||
        payload.text.length > 131072 ||
        payload.text.length !== detail.payloadChars ||
        hash(payload.text) !== detail.sha256 ||
        (payload.sha256 !== undefined && payload.sha256 !== detail.sha256)
      )
        throw Error();
      const raw = JSON.parse(payload.text);
      if (
        raw.isError !== false ||
        raw.result?.details?.failed ||
        raw.result?.details?.outcome === 'unknown' ||
        raw.result?.isError ||
        !Array.isArray(raw.result?.content) ||
        raw.result.content.length !== 1 ||
        raw.result.content[0].type !== 'text' ||
        typeof raw.arguments?.prompt !== 'string' ||
        raw.arguments.prompt.trim().length < 1 ||
        raw.arguments.prompt.trim().length > 6000
      )
        throw Error();
      const value = JSON.parse(raw.result.content[0].text);
      if (
        !value ||
        typeof value !== 'object' ||
        !id.safeParse(value.jobId).success ||
        value.error !== undefined ||
        !['created', 'submitting', 'queued', 'running', 'ingesting', 'completed'].includes(
          value.status,
        )
      )
        throw Error();
      const requestId = detail.runId + ':' + detail.toolCallId;
      const key = requestId + '\0' + value.jobId;
      if (producers.has(key)) ambiguous.add(key);
      producers.set(key, {
        prompt: raw.arguments.prompt.trim(),
        ref: detail.id,
        sha256: detail.sha256,
      });
    } catch {
      diagnostics.rejectedProducers++;
    }
  }
  const values: Candidate[] = [],
    layerComparisons: LayerComparison[] = [],
    seenJobs = new Set<string>();
  for (const job of o.jobs) {
    if (!job || seenJobs.has(job.id)) fail();
    seenJobs.add(job.id);
    const actor = actors.get(job.requestId?.split(':')[0]);
    if (job.kind !== 'image' || job.status !== 'completed') continue;
    if (
      !actor ||
      !id.safeParse(job.id).success ||
      !sha.safeParse(job.promptSha256).success ||
      job.sessionId !== actor.sessionId ||
      ![o.projectId, actor.projectId].includes(job.projectId) ||
      ((job as GenerationJob & { ownerId?: string }).ownerId !== undefined &&
        (job as GenerationJob & { ownerId?: string }).ownerId !== o.ownerId)
    ) {
      diagnostics.rejectedJobs++;
      continue;
    }
    const key = job.requestId + '\0' + job.id,
      producer = producers.get(key);
    if (!producer || ambiguous.has(key) || hash(producer.prompt) !== job.promptSha256) {
      diagnostics.missingProducer++;
      continue;
    }
    const assets = new Map<string, Asset>();
    for (const asset of [
      ...(job.asset ? [job.asset] : []),
      ...(job.layers || []).map((layer) => layer.asset),
    ]) {
      const previous = assets.get(asset.id);
      if (previous && digest(previous) !== digest(asset)) fail();
      assets.set(asset.id, asset);
    }
    for (const asset of assets.values()) {
      if (
        !id.safeParse(asset.id).success ||
        !sha.safeParse(asset.sha256).success ||
        !Number.isSafeInteger(asset.size) ||
        asset.size <= 0 ||
        !['image/png', 'image/jpeg'].includes(asset.mime) ||
        asset.deletedAt ||
        (asset.projectId !== undefined &&
          ![o.projectId, actor.projectId].includes(asset.projectId)) ||
        ((asset as Asset & { ownerId?: string }).ownerId !== undefined &&
          (asset as Asset & { ownerId?: string }).ownerId !== o.ownerId)
      ) {
        diagnostics.rejectedJobs++;
        continue;
      }
      const paths = files
        .filter((f) => f.sha256 === asset.sha256 && f.bytes === asset.size)
        .map((f) => f.path);
      if (!paths.length) continue;
      // A decomposition prompt can name one hero and still produce backgrounds,
      // other heroes and enemies. It is not the target contract for each layer.
      if (job.layers?.length) {
        const path = paths.find((p) => safeText(p, producer.prompt, 1600) === p);
        const referenceAssetId = job.sourceReferenceAssetId;
        const cropScope = attachmentLayerComparison(job, asset.id, referenceAssetId);
        layerComparisons.push({
          jobId: job.id,
          assetId: asset.id,
          assetSha256: asset.sha256,
          paths: paths.filter((p) => safeText(p, producer.prompt, 1600) === p),
          ...(path ? { path } : {}),
          ...(referenceAssetId && cropScope
            ? {
                pair: { assetId: asset.id, referenceAssetId, layerComparison: cropScope },
                compare: {
                  tool: 'analyze_attachment' as const,
                  parameters: { assetId: asset.id, referenceAssetId },
                },
              }
            : {}),
        });
        continue;
      }
      values.push({
        job: JSON.parse(JSON.stringify(job)),
        asset: JSON.parse(JSON.stringify(asset)),
        prompt: producer.prompt,
        producerArchiveRef: producer.ref,
        producerPayloadSha256: producer.sha256,
        paths,
        identity: identityFor(scope, job.id, asset.id, asset.sha256, job.promptSha256!),
      });
    }
  }
  values.sort(
    (a, b) =>
      a.job.createdAt.localeCompare(b.job.createdAt) || a.identity.localeCompare(b.identity),
  );
  diagnostics.eligibleAssets = values.length;
  diagnostics.unscopedLayerAssets = layerComparisons.length;
  return { values, layerComparisons };
}

/** Same authenticated producer and fresh-byte selection as the Main checkpoint,
 * without claims, receipts, model calls or mutations. All aliases remain exact. */
export function readCurrentGameLayerCandidates(o: GameAssetFidelityContext) {
  for (const value of [o.ownerId, o.projectId, o.sessionId, o.runId, o.goalId]) id.parse(value);
  sha.parse(o.contractHash);
  if (!(o.runIds instanceof Set) || !Array.isArray(o.jobs) ||
      !o.referenceSources.length || o.referenceSources.length > 16) fail();
  const referenceSources = o.referenceSources
    .map((ref) => ({ id: id.parse(ref.id), sha256: sha.parse(ref.sha256) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(referenceSources.map((ref) => ref.id)).size !== referenceSources.length) fail();
  const scope: Scope = {
    ownerId: o.ownerId, projectId: o.projectId, sessionId: o.sessionId, goalId: o.goalId,
    contractHash: o.contractHash, referenceSources,
  };
  const scopeSha256 = checkScope(o, scope);
  const diagnostics: GameAssetFidelityObservation['diagnostics'] = {
    eligibleAssets: 0, missingProducer: 0, rejectedProducers: 0, rejectedJobs: 0,
    unscopedLayerAssets: 0, pendingAbsent: 0, reviewed: 0, included: 0, omitted: 0,
  };
  const { layerComparisons } = candidates(o, scope, diagnostics);
  const reviewScopes = new Map<string, { projectId: string; sessionId: string; runIds: string[] }>();
  for (const [runId, actor] of bindings(o)) {
    for (const projectId of new Set([o.projectId, actor.projectId])) {
      const key = projectId + '\0' + actor.sessionId;
      const entry = reviewScopes.get(key) ?? { projectId, sessionId: actor.sessionId, runIds: [] };
      entry.runIds.push(runId);
      reviewScopes.set(key, entry);
    }
  }
  return {
    scopeSha256, sourceSha256: o.source.sha256,
    reviewScopes: [...reviewScopes.values()].map((entry) => ({ ...entry, runIds: entry.runIds.sort() }))
      .sort((a, b) => a.projectId.localeCompare(b.projectId) || a.sessionId.localeCompare(b.sessionId)),
    candidates: layerComparisons.map(({ jobId, assetId, assetSha256, paths, pair }) =>
      ({ jobId, assetId, assetSha256,
        paths, pair }))
      .sort((a, b) => a.assetId.localeCompare(b.assetId)),
  };
}
function reviewState(
  result: GenerationPromptReviewResult,
  candidate: Candidate,
  scope: Scope,
  policyVersion: AssetPromptReviewPolicyVersion = assetPromptReviewVersion,
): Pick<Receipt, 'outcome' | 'validated'> {
  if (
    !result ||
    result.noImageGeneration !== true ||
    result.grantsAcceptance !== false ||
    result.sourceVersion !== candidate.job.promptSha256
  )
    return { outcome: 'unknown', validated: false };
  if (['unavailable', 'not_started'].includes(result.decision))
    return { outcome: 'refreshable', validated: true };
  if (result.policyVersion !== policyVersion) return { outcome: 'unknown', validated: false };
  const proof = result.proof;
  const refs = result.refs
    ?.map((ref) => ({ id: ref.referenceId, sha256: ref.sourceSha256 }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (
    !proof ||
    !refs ||
    ![
      proof.intentId,
      proof.intentSha256,
      proof.inputSha256,
      proof.contextSha256,
      proof.referenceVersion,
    ].every((s) => sha.safeParse(s).success) ||
    result.referenceVersion !== proof.referenceVersion ||
    digest(refs) !== digest(scope.referenceSources) ||
    proof.anchor?.assetId !== candidate.asset.id ||
    proof.anchor.transport.original.sha256 !== candidate.asset.sha256 ||
    proof.anchor.transport.original.bytes !== candidate.asset.size ||
    proof.anchor.transport.original.mime !== candidate.asset.mime
  )
    return { outcome: 'unknown', validated: false };
  if (['pending', 'unknown'].includes(result.decision))
    return {
      outcome:
        ((policyVersion !== assetPromptReviewVersion &&
          ['completed', 'failed'].includes(result.jobStatus || '')) ||
          (result.decision === 'unknown' && result.reason === 'perception_failed')) &&
        !!proof.receiptRef
          ? 'refreshable'
          : (result.decision as 'pending' | 'unknown'),
      validated: true,
    };
  const review = assetPromptReviewResultSchema.safeParse(result.review);
  const evidence = new Set([
    'input-anchor',
    ...(result.refs || []).flatMap((r) => r.selected.map((f) => f.evidenceId)),
  ]);
  if (
    !['aligned', 'revise', 'uncertain'].includes(result.decision) ||
    !review.success ||
    (review.data.decision !== result.decision &&
      !(result.decision === 'uncertain' && result.reason === 'reference_scope_omitted')) ||
    !proof.receiptRef ||
    !result.jobId ||
    [...review.data.preserved, ...review.data.deviations].some((d) =>
      d.evidenceIds.some((e) => !evidence.has(e)),
    )
  )
    return { outcome: 'unknown', validated: false };
  return { outcome: 'terminal', validated: true };
}
/** Reclassify old diagnostic-only receipts without changing their original
 * outcome/raw bytes. Temporary refusal and a known failed review are not a
 * semantic decision about the asset, nor an unknown generation submission. */
function scheduling(value: State): 'cached' | 'pending' | 'refreshable' {
  const receipt = value.receipt?.value;
  if (!receipt || !receipt.validated) return 'pending';
  const { result } = receipt;
  if (receipt.outcome === 'refreshable') return 'refreshable';
  if (
    ['unavailable', 'not_started'].includes(result.decision) ||
    (result.decision === 'unknown' &&
      result.reason === 'perception_failed' &&
      result.proof?.receiptRef)
  )
    return 'refreshable';
  return receipt.outcome === 'terminal' &&
    ['aligned', 'revise', 'uncertain'].includes(result.decision)
    ? 'cached'
    : 'pending';
}
function observationOrder(store: Store, owner: string, value: State) {
  if (!value.receipt) return 0;
  const row = store.db
    .prepare('SELECT rowid FROM records WHERE kind=? AND id=? AND owner=?')
    .get(GAME_ASSET_FIDELITY_RECEIPT, value.receipt.id, owner) as { rowid: number } | undefined;
  if (!row || !Number.isSafeInteger(row.rowid)) fail();
  return row.rowid;
}
function commitReceipt(
  o: GameAssetFidelityOptions,
  previous: State,
  sourceSha256: string,
  result: GenerationPromptReviewResult,
  classification: Pick<Receipt, 'outcome' | 'validated'>,
): State & { receipt: Sealed<Receipt> } {
  return atomic(o.store, () => {
    if (digest(o.store.get(HEAD, previous.head.id, o.ownerId)) !== digest(previous.head)) fail();
    const sequence = previous.head.sequence + 1;
    const receipt = seal(o.store, GAME_ASSET_FIDELITY_RECEIPT, o.ownerId, {
      id: previous.head.id + ':' + sequence,
      claimRef: previous.head.id,
      claimSha256: previous.claim.sha256,
      sequence,
      previous: previous.receipt
        ? { id: previous.receipt.id, sha256: previous.receipt.sha256 }
        : null,
      runId: o.runId,
      sourceSha256,
      at: new Date().toISOString(),
      result,
      ...classification,
    });
    const head = saveHead(o.store, o.ownerId, {
      id: previous.head.id,
      claimSha256: previous.claim.sha256,
      sequence,
      receiptRef: receipt.id,
      receiptSha256: receipt.sha256,
    });
    return { claim: previous.claim, head, receipt };
  });
}
function legacyFeeClosed(result: GenerationPromptReviewResult, original: State, scope: Scope) {
  if (!Array.isArray(result.refs)) return false;
  const prior = original.receipt?.value.result,
    claim = original.claim.value,
    proof = result.proof;
  return !!(
    prior?.requestId &&
    result.requestId === prior.requestId &&
    (!prior.jobId || result.jobId === prior.jobId) &&
    id.safeParse(result.jobId).success &&
    result.policyVersion === policyOf(claim) &&
    result.noImageGeneration === true &&
    result.grantsAcceptance === false &&
    ['completed', 'failed'].includes(result.jobStatus || '') &&
    result.sourceVersion === claim.promptSha256 &&
    proof &&
    [
      proof.intentId,
      proof.intentSha256,
      proof.inputSha256,
      proof.contextSha256,
      proof.referenceVersion,
      proof.receiptRef,
    ].every((s) => sha.safeParse(s).success) &&
    result.referenceVersion === proof.referenceVersion &&
    proof.anchor?.assetId === claim.assetId &&
    proof.anchor.transport.original.sha256 === claim.assetSha256 &&
    digest(
      result.refs
        ?.map((ref) => ({ id: ref.referenceId, sha256: ref.sourceSha256 }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ) === digest(scope.referenceSources)
  );
}
function byteClip(value: string, bytes: number) {
  let output = '';
  for (const character of value) {
    if (Buffer.byteLength(output + character + '…') > bytes) return output + '…';
    output += character;
  }
  return output;
}
function safeText(text: string, prompt: string, maximum = 140) {
  return byteClip(
    text
      .replaceAll(prompt, '[原提示词已归档]')
      .replace(/https?:\/\/[^\s<>"']+/giu, '[URL]')
      .replace(/\bBearer\s+[^\s"']+/giu, '[凭据]')
      .replace(
        /\b(?:sk-[\w-]{10,}|(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;"']+)/giu,
        '[凭据]',
      ),
    maximum,
  );
}
function display(
  values: Candidate[],
  states: Map<string, State>,
  diagnostics: GameAssetFidelityObservation['diagnostics'],
  sourceSha256: string,
  layerComparisons: LayerComparison[],
) {
  const rows = values
    .map((candidate) => {
      const saved = states.get(candidate.identity),
        receipt = saved?.receipt,
        policy = saved ? policyOf(saved.claim.value) : null,
        trusted = receipt?.value.validated && policy === assetPromptReviewVersion,
        decision = trusted ? receipt.value.result.decision : saved ? 'unknown' : 'not_reviewed',
        parsed = trusted
          ? assetPromptReviewResultSchema.safeParse(receipt.value.result.review)
          : undefined;
      return {
        candidate,
        saved,
        receipt,
        policy,
        decision,
        review: parsed?.success ? parsed.data : undefined,
      };
    })
    .sort((a, b) => {
      const priority = (decision: string) =>
        decision === 'revise' ? 0 : decision === 'uncertain' ? 1 : decision === 'aligned' ? 3 : 2;
      return (
        priority(a.decision) - priority(b.decision) ||
        a.candidate.job.createdAt.localeCompare(b.candidate.job.createdAt) ||
        a.candidate.identity.localeCompare(b.candidate.identity)
      );
    });
  const items: Record<string, unknown>[] = [];
  const layerChecks: Omit<LayerComparison, 'paths' | 'pair'>[] = [];
  const details: {
    item: number;
    differences: { observed: string; requested: string; reason: string; evidenceIds: string[] }[];
    omittedDifferences: number;
    uncertainties: string[];
    omittedUncertainties: number;
    reason?: string;
  }[] = [];
  const render = () =>
    JSON.stringify({
      version: gameAssetFidelityIndexVersion,
      reviewPolicyVersion: assetPromptReviewVersion,
      legacyReconciled: diagnostics.legacyReconciled || false,
      origin: 'independent-vision-diagnostic',
      sourceSha256,
      presence: 'snapshot-byte-match-only',
      runtimeDisplayed: 'unknown',
      grantsAcceptance: false,
      grantsPermissions: false,
      index: 'current-candidates-within-budget',
      pathsMatchAssetSha256: true,
      items,
      details,
      omitted: rows.length - items.length,
      eligibleAssets: diagnostics.eligibleAssets,
      ...(layerComparisons.length
        ? {
            layerReview: {
              status: layerComparisons.some((layer) => layer.review?.status === 'completed')
                ? 'scoped-comparison-observed' : 'needs-scoped-comparison',
              count: layerComparisons.length,
              omitted: layerComparisons.length - layerChecks.length,
              candidates: layerChecks,
              continue: { tool: 'list_game_asset_slots', parameters: { view: 'layer_reviews' } },
              instruction:
                '按路径、SHA、用途和原帧区域确认槽位。此前把批次提示词套到单层的旧摘要不可作为返工依据。有review.jobId时只读同一感知任务；已完成的具体偏差按原结果核对，未完成继续其他工作。有compare的候选可用原图逐层比对。素材比对不证明游戏内展示。',
            },
          }
        : {}),
      readReview: { tool: 'get_perception_result', jobIdField: 'items[].reviewJobId' },
    }).replaceAll('<', '\\u003c');
  const included: { row: (typeof rows)[number]; item: Record<string, unknown> }[] = [];
  // Index identities before prose or paths: one verbose field must not hide
  // another current asset. Missing receipts never borrow an old-policy verdict.
  for (const row of rows) {
    const { candidate, saved, receipt, policy, decision } = row;
    const item = {
      jobId: candidate.job.id,
      assetId: candidate.asset.id,
      assetSha256: candidate.asset.sha256,
      paths: [] as string[],
      omittedPaths: candidate.paths.length,
      decision,
      reviewPolicyVersion: policy,
      status: saved
        ? scheduling(saved) === 'refreshable'
          ? 'refreshable'
          : receipt?.value.outcome || 'pending'
        : 'not_reviewed',
      reviewJobId:
        receipt?.value.result.jobId && id.safeParse(receipt.value.result.jobId).success
          ? receipt.value.result.jobId
          : null,
      diagnosticReceiptRef: receipt?.id || null,
    };
    items.push(item);
    if (Buffer.byteLength(render()) > 6000) {
      items.pop();
      continue;
    }
    included.push({ row, item });
  }
  // A path is an exact byte-matched relative path, never an elided or redacted
  // substitute. Reserve one path per asset before spending on additional aliases.
  const pathRows = included
    .map((entry) => ({
      ...entry,
      path: entry.row.candidate.paths.find(
        (path) => safeText(path, entry.row.candidate.prompt, 1600) === path,
      ),
    }))
    .sort(
      (a, b) =>
        Buffer.byteLength(JSON.stringify(a.path || '').replaceAll('<', '\\u003c')) -
        Buffer.byteLength(JSON.stringify(b.path || '').replaceAll('<', '\\u003c')),
    );
  for (const { row, item, path } of pathRows) {
    if (!path) continue;
    item.paths = [path];
    item.omittedPaths = row.candidate.paths.length - 1;
    if (Buffer.byteLength(render()) > 6000) {
      item.paths = [];
      item.omittedPaths = row.candidate.paths.length;
    }
  }
  for (const { pair: _scope, paths: _aliases, ...comparison } of layerComparisons.slice(0, 8)) {
    layerChecks.push(comparison);
    if (Buffer.byteLength(render()) > 6000) {
      layerChecks.pop();
      break;
    }
  }
  // One difference per asset before a second difference for any asset. Prose
  // can consume only the space left after the complete bounded identity index.
  for (let pass = 0; pass < 2; pass++) {
    for (const [index, { row }] of included.entries()) {
      const deviations = row.review?.deviations || [],
        deviation = deviations[pass];
      if (!deviation) continue;
      let detail = details.find((entry) => entry.item === index);
      const added = !detail;
      if (!detail) {
        detail = {
          item: index,
          differences: [],
          omittedDifferences: deviations.length,
          uncertainties: [],
          omittedUncertainties: row.review?.uncertainties.length || 0,
        };
        details.push(detail);
      }
      detail.differences.push({
        observed: safeText(deviation.observed, row.candidate.prompt),
        requested: safeText(deviation.requested, row.candidate.prompt),
        reason: safeText(deviation.reason, row.candidate.prompt),
        evidenceIds: deviation.evidenceIds.slice(0, 4),
      });
      detail.omittedDifferences--;
      if (Buffer.byteLength(render()) > 6000) {
        detail.differences.pop();
        detail.omittedDifferences++;
        if (added) details.pop();
      }
    }
  }
  for (const [index, { row }] of included.entries()) {
    const uncertainty = row.review?.uncertainties[0],
      reason = row.receipt?.value.result.reason;
    if (!uncertainty && typeof reason !== 'string') continue;
    let detail = details.find((entry) => entry.item === index);
    const added = !detail;
    if (!detail) {
      detail = {
        item: index,
        differences: [],
        omittedDifferences: row.review?.deviations.length || 0,
        uncertainties: [],
        omittedUncertainties: row.review?.uncertainties.length || 0,
      };
      details.push(detail);
    }
    if (uncertainty) {
      detail.uncertainties.push(safeText(uncertainty, row.candidate.prompt));
      detail.omittedUncertainties--;
    }
    if (typeof reason === 'string') detail.reason = safeText(reason, row.candidate.prompt);
    if (Buffer.byteLength(render()) > 6000) {
      detail.uncertainties = [];
      detail.omittedUncertainties = row.review?.uncertainties.length || 0;
      delete detail.reason;
      if (added) details.pop();
    }
  }
  diagnostics.included = items.length;
  diagnostics.omitted = rows.length - items.length;
  return render();
}
async function observe(o: GameAssetFidelityOptions): Promise<GameAssetFidelityObservation> {
  for (const value of [o.ownerId, o.projectId, o.sessionId, o.runId, o.goalId]) id.parse(value);
  sha.parse(o.contractHash);
  if (
    !(o.runIds instanceof Set) ||
    !Array.isArray(o.jobs) ||
    o.referenceSources.length < 1 ||
    o.referenceSources.length > 16
  )
    fail();
  const referenceSources = o.referenceSources
    .map((ref) => ({ id: id.parse(ref.id), sha256: sha.parse(ref.sha256) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (new Set(referenceSources.map((r) => r.id)).size !== referenceSources.length) fail();
  const scope: Scope = { ...pickScope({ ...o, referenceSources }) };
  const initialScope = checkScope(o, scope),
    sourceSha256 = o.source.sha256;
  o.signal?.throwIfAborted();
  const diagnostics: GameAssetFidelityObservation['diagnostics'] = {
    eligibleAssets: 0,
    missingProducer: 0,
    rejectedProducers: 0,
    rejectedJobs: 0,
    unscopedLayerAssets: 0,
    pendingAbsent: 0,
    reviewed: 0,
    included: 0,
    omitted: 0,
  };
  const output: GameAssetFidelityObservation = {
    text: '',
    publishable: true,
    sourceSha256,
    scope: { goalId: o.goalId, contractHash: o.contractHash, runId: o.runId },
    diagnostics,
  };
  const { values, layerComparisons } = candidates(o, scope, diagnostics),
    states = new Map<string, State>();
  const fresh = async () => {
    if (checkScope(o, scope) !== initialScope) throw Error('scope_changed');
    if (o.source.sha256 !== sourceSha256 || digest(sourceFiles(o.source)) !== sourceSha256)
      throw Error('source_changed');
    if (o.currentSource) {
      const current = await o.currentSource();
      sourceFiles(current);
      if (current.sha256 !== sourceSha256) throw Error('source_changed');
    }
    if (checkScope(o, scope) !== initialScope) throw Error('scope_changed');
  };
  try {
    await fresh();
  } catch {
    return {
      ...output,
      publishable: false,
      diagnostics: { ...diagnostics, reason: 'source_changed' },
    };
  }
  for (const c of values) {
    const existing = state(o.store, scope, c.identity);
    if (existing) states.set(c.identity, existing);
  }
  const allHeads = o.store.list<Head>(HEAD, o.ownerId);
  const pending: State[] = [];
  for (const head of allHeads) {
    const claim = readSealed<Claim>(o.store, GAME_ASSET_FIDELITY_CLAIM, o.ownerId, head.id);
    if (!claim || digest(pickScope(claim.value)) !== digest(scope)) continue;
    const known = state(o.store, scope, head.id)!;
    if (scheduling(known) === 'pending') pending.push(known);
  }
  pending.sort(
    (a, b) =>
      observationOrder(o.store, o.ownerId, a) - observationOrder(o.store, o.ownerId, b) ||
      a.head.id.localeCompare(b.head.id),
  );
  // An old-policy unknown is a fee reconciliation obligation even if its asset
  // was removed. Its immutable claim is not a current candidate or v2 approval.
  if (pending.length && policyOf(pending[0].claim.value) !== assetPromptReviewVersion) {
    const original = pending[0],
      prior = original.receipt?.value.result;
    diagnostics.reason = 'legacy_review_pending';
    if (o.reconcileLegacy && prior?.requestId) {
      let result: GenerationPromptReviewResult;
      try {
        const text = JSON.stringify(
          await o.reconcileLegacy({
            requestId: prior.requestId,
            jobId: prior.jobId,
            policyVersion: policyOf(original.claim.value),
          }),
        );
        if (!text || Buffer.byteLength(text) > 262144) throw Error();
        result = JSON.parse(text);
      } catch {
        result = {
          decision: 'unknown',
          policyVersion: policyOf(original.claim.value),
          sourceVersion: original.claim.value.promptSha256,
          reason: 'legacy_read_unresolved',
          noImageGeneration: true,
          grantsAcceptance: false,
        };
      }
      const closed = legacyFeeClosed(result, original, scope);
      const committed = commitReceipt(
        o,
        original,
        sourceSha256,
        result,
        closed
          ? { outcome: 'refreshable', validated: true }
          : { outcome: 'unknown', validated: false },
      );
      output.selectedIdentity = original.head.id;
      output.receiptRef = committed.receipt!.id;
      diagnostics.reviewed = 1;
      diagnostics.legacyReconciled = closed;
      if (closed) delete diagnostics.reason;
      try {
        await fresh();
      } catch {
        return {
          ...output,
          publishable: false,
          diagnostics: { ...diagnostics, reason: 'scope_changed' },
        };
      }
    }
    output.text = display(values, states, diagnostics, sourceSha256, layerComparisons);
    return output;
  }
  const refreshable = values
    .filter((c) => {
      const existing = states.get(c.identity);
      return existing && scheduling(existing) === 'refreshable';
    })
    .sort(
      (a, b) =>
        observationOrder(o.store, o.ownerId, states.get(a.identity)!) -
          observationOrder(o.store, o.ownerId, states.get(b.identity)!) ||
        a.identity.localeCompare(b.identity),
    );
  const selected = pending.length
    ? values.find((c) => c.identity === pending[0].head.id)
    : values.find((c) => !states.has(c.identity)) || refreshable[0];
  if (pending.length && !selected) {
    diagnostics.pendingAbsent = pending.length;
    diagnostics.reason ||= 'pending_asset_absent';
  }
  if (selected) {
    o.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_game_asset_fidelity_update BEFORE UPDATE ON records WHEN OLD.kind IN ('game-asset-fidelity-claim','game-asset-fidelity-receipt') BEGIN SELECT RAISE(ABORT,'immutable game asset fidelity'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_game_asset_fidelity_delete BEFORE DELETE ON records WHEN OLD.kind IN ('game-asset-fidelity-claim','game-asset-fidelity-receipt') BEGIN SELECT RAISE(ABORT,'immutable game asset fidelity'); END;`);
    let previous = states.get(selected.identity);
    if (!previous) {
      previous = atomic(o.store, () => {
        const claim = seal(o.store, GAME_ASSET_FIDELITY_CLAIM, o.ownerId, {
          ...scope,
          version,
          reviewPolicyVersion: assetPromptReviewVersion,
          id: selected.identity,
          jobId: selected.job.id,
          requestId: selected.job.requestId,
          assetId: selected.asset.id,
          assetSha256: selected.asset.sha256,
          promptSha256: selected.job.promptSha256!,
          producerArchiveRef: selected.producerArchiveRef,
          producerPayloadSha256: selected.producerPayloadSha256,
          sourceSha256,
          runId: o.runId,
        });
        return {
          claim,
          head: saveHead(o.store, o.ownerId, {
            id: selected.identity,
            claimSha256: claim.sha256,
            sequence: 0,
          }),
        };
      });
    }
    const { paths: _, identity: __, ...candidate } = selected;
    let result: GenerationPromptReviewResult;
    const policyVersion = policyOf(previous.claim.value);
    try {
      const raw = await o.review(candidate),
        text = JSON.stringify(raw);
      if (!text || Buffer.byteLength(text) > 262144) throw Error();
      result = JSON.parse(text);
    } catch {
      result = {
        decision: 'unknown',
        sourceVersion: selected.job.promptSha256!,
        reason: 'review_callback_unresolved',
        noImageGeneration: true,
        grantsAcceptance: false,
      };
    }
    let classification: Pick<Receipt, 'outcome' | 'validated'>;
    try {
      classification = reviewState(result, selected, scope, policyVersion);
    } catch {
      classification = { outcome: 'unknown', validated: false };
    }
    const committed = commitReceipt(o, previous, sourceSha256, result, classification);
    const { receipt } = committed;
    states.set(selected.identity, committed);
    output.selectedIdentity = selected.identity;
    output.receiptRef = receipt.id;
    diagnostics.reviewed = 1;
    if (policyVersion !== assetPromptReviewVersion) diagnostics.legacyReconciled = true;
    try {
      o.signal?.throwIfAborted();
      await fresh();
    } catch (error) {
      return {
        ...output,
        publishable: false,
        diagnostics: {
          ...diagnostics,
          reason:
            error instanceof Error && error.message === 'source_changed'
              ? 'source_changed'
              : 'scope_changed',
        },
      };
    }
  }
  if (o.layerReviews && layerComparisons.some((layer) => layer.pair)) {
    const reviews = await o.layerReviews(
      layerComparisons.flatMap((layer) => layer.pair ? [layer.pair] : []),
      !pending.length && !selected,
    );
    try {
      await fresh();
    } catch {
      return { ...output, publishable: false, diagnostics: { ...diagnostics, reason: 'source_changed' } };
    }
    const byAsset = new Map(reviews.map((review) => [review.assetId, review]));
    for (const layer of layerComparisons) {
      const review = byAsset.get(layer.assetId);
      if (!layer.pair || review?.referenceAssetId !== layer.pair.referenceAssetId) continue;
      const { assetId: _asset, ...status } = review;
      layer.review = status;
      delete layer.compare;
    }
  }
  output.text = display(values, states, diagnostics, sourceSha256, layerComparisons);
  output.layerWork = prepareGameLayerInvestigationWork({
    ownerId: o.ownerId, goalId: o.goalId, contractHash: o.contractHash,
    sourceVersion: sourceSha256, referenceSources, layers: layerComparisons,
  });
  return output;
}

/** One independently reviewed existing asset per Main checkpoint. This is
 * diagnostic data, never game acceptance, a restore, or permission to generate. */
export function observeGameAssetFidelity(
  o: GameAssetFidelityOptions,
): Promise<GameAssetFidelityObservation> {
  let running = active.get(o.store);
  if (!running) {
    running = new Map();
    active.set(o.store, running);
  }
  const key = digest([
    o.ownerId,
    o.projectId,
    o.sessionId,
    o.goalId,
    o.contractHash,
    o.runId,
    o.source.sha256,
    o.referenceSources,
  ]);
  const existing = running.get(key);
  if (existing) return existing;
  const work = observe(o).finally(() => {
    if (running!.get(key) === work) running!.delete(key);
  });
  running.set(key, work);
  return work;
}
