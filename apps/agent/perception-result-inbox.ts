import { createHash } from 'node:crypto';
import { playtestAudioWindowBindingSchema, type PlaytestAudioWindowBinding } from '../../packages/shared/playtest-audio-window.ts';
import { referenceOverviewFrames } from './reference-score-stages.ts';
import { audioReferenceWindowSchema } from '../../packages/shared/reference-audio-selection.ts';
import { videoObservationWindowSchema } from './attachment-video.ts';
import { z } from 'zod';
import {
  videoMotionReviewBindingSchema, type VideoMotionReviewBinding, type VideoMotionReviewContext,
} from '../../packages/shared/video-motion-review.ts';
import type { Store } from '../../packages/shared/store.ts';
import { TOOL_CONTEXT_JSON } from '../../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { TraceEvent, TraceHead } from '../../packages/shared/trace.ts';
import {
  perceptionResult,
  visualCriteria,
  type PerceptionJob,
  type ReferenceMedia,
} from '../../packages/shared/perception.ts';
import type { GoalQualityAttestation } from '../../packages/shared/goal-quality.ts';
import { goalQualityBindings } from './goal-quality.ts';
import { loadRemainingGameEvidence } from './remaining-game-evidence.ts';
import {
  comparisonIntentSchema,
  matchesVisualComparisonInputs,
  PerceptionIntentReconciler,
} from './perception-intent-reconciliation.ts';
import {
  matchesPerceptionAudioManifest,
  referenceAudioManifest,
  matchesReferenceWindowReceipt,
  referenceWindowObservationIntentSchema,
  type ReferenceWindowObservationIntent,
} from './reference-window-contract.ts';
import {
  attachmentLayerComparisonSchema,
  attachmentLayerComparisonVersion,
} from './attachment-layer-comparison.ts';
import {
  isReferenceDerivedAsset,
  type ReferenceDerivedAssetGrant,
} from './reference-frame-tools.ts';
import { safeDiagnosticText } from '../../packages/shared/provider-error.ts';
import { boundVisualScoreCaptureStages } from './assessment-sampling.ts';
import { videoInboxBinding } from './video-inbox-binding.ts';
import { matchesVideoObservationReceipt, type VideoObservationIntent } from './video-observation.ts';
import {
  audioFidelityReviewContextSchema, audioFidelityReviewBindingSchema, assertAudioFidelityManifest,
} from '../../packages/shared/audio-fidelity-review.ts';

export const PERCEPTION_RESULT_INBOX_KIND = 'perception-result-inbox-v1';
export const PERCEPTION_RESULT_INBOX_POLL_KIND = 'perception-result-inbox-poll-v1';
export const PERCEPTION_RESULT_INBOX_RESPONSE_KIND = 'perception-result-inbox-response-v1';
const intentKinds = [
  'visual-assessment-intent',
  'visual-comparison-intent',
  'image-observation-intent',
  'attachment-perception-intent',
  'playtest-audio-observation-intent',
  'video-observation-intent',
  'reference-window-observation-intent',
] as const;
const receiptKinds = [...intentKinds, 'reference-media'] as const;
type IntentKind = (typeof receiptKinds)[number];
const hash = (v: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(v) ?? 'null')
    .digest('hex');
const textHash = (v: string) => createHash('sha256').update(v).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[^\u0000-\u001f\u007f]+$/);
const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const referenceAnalysisIndex = 'perception_reference_analysis_v1';
const referenceArgument = (name: string) =>
  `CASE WHEN json_valid(data) THEN CASE WHEN json_valid(json_extract(data,'$.argsSummary')) THEN json_extract(json_extract(data,'$.argsSummary'),'$.${name}') END END`;
const referenceAnalysisWhere = `kind='tool-detail' AND json_valid(data)=1 AND ${TOOL_CONTEXT_JSON.name}='analyze_reference'`;
const referenceAnalysisIndexSql = `CREATE INDEX IF NOT EXISTS ${referenceAnalysisIndex} ON records(owner,${TOOL_CONTEXT_JSON.projectId},${TOOL_CONTEXT_JSON.sessionId},${referenceArgument('referenceId')},${referenceArgument('purpose')}) WHERE ${referenceAnalysisWhere};`;
const onDetail = (expression: string) =>
  expression.replace(/\bdata\b/g, 'd.data').replace(/\bkind\b/g, 'd.kind');
const status = z.enum(['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted']);
const jobSchema = z
  .object({
    id: z.uuid(),
    projectId: id,
    sessionId: id,
    runId: id,
    requestId: id,
    purpose: z.enum(['vision', 'audio', 'score']),
    status,
    model: id,
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    inputSha256: sha,
    sourceVersion: sha.optional(),
    referenceVersion: sha.optional(),
    audioFidelityReview: audioFidelityReviewBindingSchema.optional(),
    videoMotionReview: videoMotionReviewBindingSchema.optional(),
    inputManifest: z
      .array(
        z
          .object({
            id: z.string().regex(/^[\w-]{1,80}$/),
            kind: z.enum(['image', 'audio', 'video']),
            sha256: sha,
            bytes: z.number().int().positive(),
            seconds: z.number().finite().nonnegative(),
            durationSeconds: z.number().positive().optional(),
          })
          .passthrough(),
      )
      .min(1)
      .max(12),
    result: perceptionResult.optional(),
    outputSha256: sha.optional(),
    visualScore: z.number().int().min(0).max(100).optional(),
    rubricVersion: z
      .string()
      .regex(/^game-visual-v[1-9]\d*$/)
      .optional(),
  })
  .passthrough();

export interface PerceptionResultInboxScope {
  ownerId: string;
  projectId: string;
  sessionId: string;
  runId: string;
  goalId: string;
  contractHash: string;
  /** Fresh host source fingerprint. A later report recomputes source relations. */
  currentSourceSha256: string;
}
export interface PerceptionResultInboxOptions {
  store: Store;
  scope: PerceptionResultInboxScope;
  runIds: ReadonlySet<string>;
  sessionsInGoal: ReadonlySet<string>;
  referenceSources: readonly { id: string; sha256: string }[];
  recentJobs: readonly unknown[];
  /** Authenticated owner/backend GET only. Never POST, wait, revalidate or submit. */
  get: (path: string, signal: AbortSignal) => Promise<unknown>;
  signal?: AbortSignal;
  maxChars?: number;
}
type Relation = 'matches_current' | 'different_source' | 'untracked';
export interface PerceptionInboxScoreFact {
  origin: 'host_authenticated_get';
  receiptRef: string;
  jobId: string;
  status: 'completed';
  sourceVersion: string;
  referenceVersion: string;
  sourceRelation: Relation;
  visualScore: number;
  rubricVersion: string;
  outputSha256: string;
  criteria: {
    criterion: 'reference' | 'hierarchy' | 'feedback' | 'coherence';
    score: number;
    reason: string;
    reasonTruncated: boolean;
    evidenceIds: string[];
  }[];
  evidence: { id: string; sha256: string }[];
  captureStages?: NonNullable<ReturnType<typeof boundVisualScoreCaptureStages>>;
  acceptance: 'model-visual-score-only';
  freshlyEvaluated: false;
}
export interface PerceptionInboxItem {
  receiptRef: string;
  nativeJobId?: string;
  requestId: string;
  purpose: 'vision' | 'audio' | 'score';
  status: z.infer<typeof status>;
  sourceVersion?: string;
  sourceRelation: Relation | 'asset_bytes' | 'reference_bytes';
  referenceId?: string;
  observedSourceSha256: string;
  observedAt: string;
  terminalUpdatedAt?: string;
  outputSha256?: string;
  actualAudioWindow?: PlaytestAudioWindowBinding;
  /** Category and context addresses from a fully bound original video intent.
   * The native result remains available through read; this is not a verdict. */
  videoReview?: 'motion';
  videoMotionReview?: VideoMotionReviewBinding & Pick<VideoMotionReviewContext,
    'scope' | 'playtestId' | 'clipId' | 'referenceId' | 'parentManifestSha256'>;
  originalSubmission: { intentKind: IntentKind; intentId: string; archiveRef?: string };
  read?: { tool: 'get_perception_result'; parameters: { jobId: string } };
  fees: 'unverified';
  freshlyEvaluated: false;
}
export interface PerceptionResultInboxRead {
  protocol: 'perception-result-inbox-v1';
  origin: 'host';
  runId: string;
  currentSourceSha256: string;
  items: PerceptionInboxItem[];
  scoreFacts: PerceptionInboxScoreFact[];
  gameComparisons: PerceptionInboxGameComparison[];
  omittedGameComparisons: number;
  visualScoreCandidate?: {
    sourceVersion: string;
    comparisonJobId: string;
    tool: 'evaluate_game_visuals';
    parameters: { playtestId: string; referenceId: string };
    coverage: 'sampled-playtest-visual-score-only';
    instruction: string;
    grantsAcceptance: false;
  };
  assetComparisons: PerceptionInboxAssetComparison[];
  omittedAssetComparisons: number;
  currentScorePresent: boolean;
  omitted: number;
  invalidReceipts: number;
  omittedScoreFacts?: number;
  grantsAcceptance: false;
  grantsPermissions: false;
}
export interface PerceptionInboxAssetComparison {
  origin: 'host_authenticated_get';
  receiptRef: string;
  jobId: string;
  status: 'completed';
  sourceKind: 'asset_bytes';
  gameSourceRelation: 'not_applicable';
  actual: { assetId: string; sha256: string; encodedSha256: string };
  reference: { assetId: string; sha256: string; encodedSha256: string };
  layer?: { generationJobId: string; zIndex: number; absoluteBBox: number[] };
  model: string;
  outputSha256: string;
  summary: string;
  summaryTruncated: boolean;
  observations: { evidenceId: string; text: string; textTruncated: boolean }[];
  unknowns: string[];
  omittedObservations: number;
  omittedUnknowns: number;
  read: { tool: 'get_perception_result'; parameters: { jobId: string } };
  freshlyEvaluated: false;
  grantsAcceptance: false;
}
export interface PerceptionInboxGameComparison {
  origin: 'host_authenticated_get';
  receiptRef: string;
  jobId: string;
  status: 'completed';
  coverage: 'selected-frames-diagnostic-only';
  playtestId: string;
  referenceId: string;
  sourceVersion: string;
  referenceVersion: string;
  sourceRelation: Relation;
  outputSha256: string;
  frames: { id: string; seconds: number; sha256: string }[];
  summary: string;
  observations: { evidenceId: string; text: string }[];
  omittedObservations: number;
  scoring: 'not_scored';
  freshlyEvaluated: false;
  grantsAcceptance: false;
}
type ComparisonBinding = { jobId: string; playtestId: string; referenceId: string };
type Candidate = {
  kind: IntentKind;
  intent: Record<string, any>;
  requestId: string;
  jobId?: string;
  sourceVersion?: string;
  referenceVersion?: string;
  assessment?: Record<string, any>;
  comparison?: ComparisonBinding;
  comparisonInputs?: z.infer<typeof comparisonIntentSchema>;
  videoInputs?: VideoObservationIntent;
  referenceWindowInputs?: ReferenceWindowObservationIntent;
  bindingSha256: string;
  submission?: { archiveRef: string; payloadSha256: string; inputSha256: string; jobId: string };
};
type StoredFact = Omit<PerceptionInboxScoreFact, 'receiptRef' | 'sourceRelation'>;
type Receipt = {
  id: string;
  protocol: typeof PERCEPTION_RESULT_INBOX_KIND;
  scope: PerceptionResultInboxScope;
  intentKind: IntentKind;
  intentId: string;
  bindingSha256: string;
  nativeJobId?: string;
  requestId: string;
  purpose: 'vision' | 'audio' | 'score';
  status: z.infer<typeof status>;
  inputSha256?: string;
  sourceVersion?: string;
  referenceVersion?: string;
  referenceId?: string;
  resultSha256?: string;
  responseSha256?: string;
  responseRef: string;
  outputSha256?: string;
  actualAudioWindow?: PlaytestAudioWindowBinding;
  terminalUpdatedAt?: string;
  observedAt: string;
  identitySha256: string;
  originalSubmission?: Candidate['submission'];
  scoreFact?: StoredFact;
  scoreBindings?: ReturnType<typeof goalQualityBindings>;
  fees: 'unverified';
  origin: 'host_authenticated_get';
  freshlyEvaluated: false;
  sha256: string;
};
function fail(message: string): never {
  throw Object.assign(Error(message), { code: 'PERCEPTION_RESULT_INBOX_INVALID' });
}
const relation = (source: string | undefined, current: string): Relation =>
  !source ? 'untracked' : source === current ? 'matches_current' : 'different_source';
function scopeIdentity(a: PerceptionResultInboxScope, b: PerceptionResultInboxScope) {
  return ['ownerId', 'projectId', 'sessionId', 'runId', 'goalId', 'contractHash'].every(
    (key) =>
      a[key as keyof PerceptionResultInboxScope] === b[key as keyof PerceptionResultInboxScope],
  );
}
function eventPayload(store: Store, owner: string, event: TraceEvent) {
  const { hash: seal, ...body } = event;
  const payload = event.payloadRef && store.get<any>('trace-payload', event.payloadRef, owner);
  if (
    seal !== hash(body) ||
    !payload ||
    payload.id !== event.payloadRef ||
    textHash(payload.text) !== payload.sha256 ||
    event.payloadSha256 !== payload.sha256
  )
    fail('原始Trace凭据损坏。');
  return JSON.parse(payload.text);
}
function boundRun(store: Store, scope: PerceptionResultInboxScope, runId: string) {
  const run = store.get<Run>('run', runId, scope.ownerId);
  const head = store.get<TraceHead>('trace-head', runId, scope.ownerId);
  if (
    !run ||
    run.id !== runId ||
    run.projectId !== scope.projectId ||
    run.sessionId !== scope.sessionId ||
    run.goalId !== scope.goalId ||
    !head ||
    head.kind !== 'run' ||
    head.ownerId !== scope.ownerId ||
    head.projectId !== scope.projectId ||
    head.sessionId !== scope.sessionId ||
    head.goalId !== scope.goalId
  )
    return;
  const rows = store.db
    .prepare(
      "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? AND json_extract(data,'$.kind')='goal.contract'",
    )
    .all(scope.ownerId, runId) as { data: string }[];
  if (
    !rows.some(({ data }) => {
      const v = eventPayload(store, scope.ownerId, JSON.parse(data));
      return v.goalId === scope.goalId && v.contractHash === scope.contractHash;
    })
  )
    return;
  return run;
}
function currentScope(store: Store, scope: PerceptionResultInboxScope) {
  for (const value of [scope.ownerId, scope.projectId, scope.sessionId, scope.runId, scope.goalId])
    id.parse(value);
  sha.parse(scope.contractHash);
  sha.parse(scope.currentSourceSha256);
  const goal = store.get<AgentGoal>('agent-goal', scope.goalId, scope.ownerId);
  const run = boundRun(store, scope, scope.runId);
  if (
    !goal ||
    goal.projectId !== scope.projectId ||
    goal.sessionId !== scope.sessionId ||
    goal.contractHash !== scope.contractHash ||
    !run
  )
    fail('当前Main与Goal合同范围不匹配。');
  return { goal, run };
}
function originalIntent(intent: Record<string, any>) {
  const copy = { ...intent };
  for (const key of ['jobId', 'state', 'error']) delete copy[key];
  return copy;
}
function submission(store: Store, scope: PerceptionResultInboxScope, candidate: Candidate) {
  const evaluation =
    candidate.kind === 'visual-assessment-intent' || candidate.kind === 'visual-comparison-intent';
  const playtestId = candidate.comparison?.playtestId ?? candidate.assessment?.playtestId;
  const sql = evaluation
    ? "SELECT data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.runId')=? AND json_extract(data,'$.name')='evaluate_game_visuals' AND CASE WHEN json_valid(json_extract(data,'$.argsSummary')) THEN json_extract(json_extract(data,'$.argsSummary'),'$.playtestId') END=? ORDER BY rowid LIMIT 24"
    : "SELECT data FROM records WHERE kind='tool-detail' AND owner=? AND json_extract(data,'$.runId')=? AND json_extract(data,'$.name') IN ('get_perception_result','inspect_playtest_capture','analyze_attachment','analyze_reference') ORDER BY rowid LIMIT 24";
  const rows = store.db
    .prepare(sql)
    .all(
      ...(evaluation
        ? [scope.ownerId, candidate.intent.runId, playtestId ?? '']
        : [scope.ownerId, candidate.intent.runId]),
    ) as { data: string }[];
  for (const row of rows) {
    const d = JSON.parse(row.data) as ToolDetail;
    let hint: any;
    try {
      hint = JSON.parse(d.argsSummary);
    } catch {
      continue;
    }
    if (evaluation && d.name === 'evaluate_game_visuals' && hint.playtestId !== playtestId)
      continue;
    const window = candidate.referenceWindowInputs;
    const originalWindow = window && d.name === 'analyze_reference' &&
      hint.referenceId === window.referenceId && hint.purpose === window.purpose &&
      hash((window.purpose === 'audio' ? audioReferenceWindowSchema : videoObservationWindowSchema)
        .safeParse(window.purpose === 'audio' ? hint.audioWindow : hint.window).data) === hash(window.sample.window);
    if (d.payloadChars > 256 * 1024) continue;
    const payload = store.get<any>('tool-payload', d.id, scope.ownerId);
    if (originalWindow && (!payload || payload.text.length !== d.payloadChars ||
      textHash(payload.text) !== d.sha256 ||
      (payload.sha256 !== undefined && payload.sha256 !== d.sha256)))
      fail('原始参考窗口提交归档损坏。');
    if (!payload) continue;
    const raw = JSON.parse(payload.text);
    const part = raw.result?.content?.find((p: any) => p.type === 'text');
    if (!part) continue;
    let value: any;
    try {
      value = JSON.parse(part.text);
    } catch {
      continue;
    }
    const job = value?.observation ?? value?.job ?? value;
    if (job?.requestId !== candidate.requestId) continue;
    if (
      d.projectId !== scope.projectId ||
      d.sessionId !== scope.sessionId ||
      d.ownerId !== scope.ownerId ||
      d.state !== 'completed' ||
      d.isError ||
      raw.isError !== false ||
      raw.result?.details?.failed ||
      d.id !== textHash(`${scope.projectId}\0${d.runId}\0${d.toolCallId}`) ||
      payload.text.length !== d.payloadChars ||
      textHash(payload.text) !== d.sha256 ||
      (payload.sha256 !== undefined && payload.sha256 !== d.sha256) ||
      !z.uuid().safeParse(job.id).success ||
      !sha.safeParse(job.inputSha256).success
    )
      fail('原始提交归档不匹配。');
    const finished = store.db
      .prepare(
        "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? AND json_extract(data,'$.kind')='tool.finished' AND json_extract(data,'$.toolDetailRef')=? LIMIT 2",
      )
      .all(scope.ownerId, d.runId, d.id) as { data: string }[];
    if (
      !finished.some(({ data }) => {
        const event = JSON.parse(data) as TraceEvent;
        const body = eventPayload(store, scope.ownerId, event);
        return (
          event.status === 'completed' && body.toolDetailRef === d.id && body.isError === false
        );
      })
    )
      fail('提交工具缺少真实完成Trace。');
    return {
      archiveRef: d.id,
      payloadSha256: d.sha256,
      inputSha256: job.inputSha256 as string,
      jobId: job.id as string,
    };
  }
}
function bindGameComparison(
  store: Store,
  scope: PerceptionResultInboxScope,
  intent: Record<string, any>,
  marker: Record<string, any>,
  selected: readonly string[],
): ComparisonBinding | undefined {
  if (
    marker.id !== intent.id ||
    marker.projectId !== scope.projectId ||
    !z.uuid().safeParse(marker.jobId).success ||
    !selected.includes(marker.referenceId) ||
    !z.uuid().safeParse(marker.playtestId).success ||
    marker.sourceSha256 !== intent.sourceVersion ||
    marker.referenceSha256 !== intent.referenceVersion ||
    hash(marker.coverage) !== hash(intent.coverage) ||
    hash(marker.imageProvenance) !== hash(intent.imageProvenance) ||
    (marker.selection !== undefined && hash(marker.selection) !== hash(intent.selection)) ||
    !intent.imageProvenance ||
    !object(intent.selection)
  )
    return;
  const playtest = store.get<PlaytestJob>('playtest', marker.playtestId, scope.ownerId);
  const reference = store.get<ReferenceMedia>('reference-media', marker.referenceId, scope.ownerId);
  if (
    !playtest ||
    playtest.id !== marker.playtestId ||
    playtest.projectId !== scope.projectId ||
    playtest.sessionId !== scope.sessionId ||
    playtest.status === 'running' ||
    playtest.sourceSha256 !== intent.sourceVersion ||
    !playtest.runId ||
    !boundRun(store, scope, playtest.runId) ||
    !reference ||
    reference.id !== marker.referenceId ||
    reference.projectId !== scope.projectId ||
    reference.status !== 'ready' ||
    reference.sha256 !== intent.referenceVersion
  )
    return;
  const familyKey = textHash(`${reference.sha256}:${playtest.sourceSha256}:${playtest.id}`);
  if (
    intent.analysisFamilyKey !== familyKey ||
    (marker.analysisFamilyKey !== undefined && marker.analysisFamilyKey !== familyKey) ||
    intent.id !==
      'comparison:game-comparison-v1:' +
        textHash(familyKey + ':' + JSON.stringify(intent.selection))
  )
    return;
  return { jobId: marker.jobId, playtestId: playtest.id, referenceId: reference.id };
}
function candidateFor(
  store: Store,
  scope: PerceptionResultInboxScope,
  kind: IntentKind,
  intentId: string,
) {
  if (kind === 'reference-media') return referenceCandidate(store, scope, intentId);
  const intent = store.get<Record<string, any>>(kind, intentId, scope.ownerId);
  if (
    !intent ||
    intent.id !== intentId ||
    intent.sessionId !== scope.sessionId ||
    (intent.ownerId !== undefined && intent.ownerId !== scope.ownerId) ||
    (intent.projectId !== undefined && intent.projectId !== scope.projectId) ||
    typeof intent.runId !== 'string' ||
    !boundRun(store, scope, intent.runId)
  )
    return;
  const assessment =
    kind === 'visual-assessment-intent'
      ? store.get<Record<string, any>>('visual-assessment', intent.id, scope.ownerId)
      : undefined;
  if (assessment && assessment.projectId !== scope.projectId) return;
  const sourceVersion = intent.sourceVersion ?? intent.sourceSha256 ?? assessment?.sourceSha256;
  const referenceVersion =
    intent.referenceVersion ?? intent.referenceSha256 ?? assessment?.referenceSha256;
  if (
    (sourceVersion !== undefined && !sha.safeParse(sourceVersion).success) ||
    (referenceVersion !== undefined && !sha.safeParse(referenceVersion).success)
  )
    return;
  if (kind === 'playtest-audio-observation-intent') {
    const selected = intent.actualAudioWindow === undefined ? undefined :
      playtestAudioWindowBindingSchema.safeParse(intent.actualAudioWindow);
    if (selected && (!selected.success ||
      selected.data.parent.projectId !== scope.projectId ||
      selected.data.parent.playtestId !== intent.audio?.playtestId ||
      selected.data.parent.clipId !== intent.audio?.clipId ||
      selected.data.parent.sourceSha256 !== sourceVersion ||
      selected.data.parent.manifestSha256 !== intent.audio?.manifestSha256 ||
      selected.data.actual.sha256 !== intent.audio?.sha256 ||
      selected.data.actual.bytes !== intent.audio?.bytes ||
      selected.data.actual.offsetSeconds !== intent.audio?.offsetSeconds ||
      selected.data.actual.durationSeconds !== intent.audio?.durationSeconds)) return;
    if (intent.audioFidelityReview && JSON.stringify(intent.audioFidelityReview.actualWindow) !==
      JSON.stringify(selected?.success ? selected.data : undefined)) return;
  }
  if (kind === 'playtest-audio-observation-intent' && intent.audioFidelityReview !== undefined) {
    const context = audioFidelityReviewContextSchema.safeParse(intent.audioFidelityReview);
    const clips = [intent.audio, intent.reference && referenceAudioManifest(intent.reference.sample)];
    if (!context.success || clips.some((clip) => !clip)) return;
    try {
      assertAudioFidelityManifest(context.data, {
        projectId: scope.projectId, sessionId: scope.sessionId, sourceVersion, referenceVersion,
      }, clips.map((clip) => ({
        id: clip.id, kind: 'audio', sha256: clip.sha256, bytes: clip.bytes,
        seconds: clip.offsetSeconds, durationSeconds: clip.durationSeconds,
        ...(clip.clock ? { clock: clip.clock } : {}),
      })));
    } catch { return; }
    if (context.data.playtestId !== intent.audio.playtestId ||
      context.data.clipId !== intent.audio.clipId ||
      context.data.manifestSha256 !== intent.audio.manifestSha256 ||
      context.data.referenceId !== intent.reference.referenceId) return;
  }
  const requestId =
    intent.requestId ??
    (kind === 'image-observation-intent' ? 'image-observation:' + intent.id : intent.id);
  if (!id.safeParse(requestId).success) return;
  const selected = currentScope(store, scope).run.referenceIds || [];
  let referenceWindowInputs: ReferenceWindowObservationIntent | undefined;
  let windowReference: { id: string; projectId: string; sha256: string; width?: number; height?: number } | undefined;
  if (kind === 'reference-window-observation-intent') {
    const parsed = referenceWindowObservationIntentSchema.safeParse(intent);
    if (!parsed.success || referenceVersion !== undefined ||
      !selected.includes(parsed.data.referenceId)) return;
    const ref = store.get<ReferenceMedia & { ownerId?: string }>(
      'reference-media', parsed.data.referenceId, scope.ownerId,
    );
    if (!ref || ref.id !== parsed.data.referenceId || ref.projectId !== scope.projectId ||
      (ref.ownerId !== undefined && ref.ownerId !== scope.ownerId) ||
      ref.status !== 'ready' || ref.sha256 !== parsed.data.sourceVersion ||
      (parsed.data.purpose === 'vision' &&
        (ref.width !== parsed.data.sample.width || ref.height !== parsed.data.sample.height))) return;
    referenceWindowInputs = parsed.data;
    windowReference = {
      id: ref.id, projectId: ref.projectId, sha256: ref.sha256,
      ...(parsed.data.purpose === 'vision' ? { width: ref.width, height: ref.height } : {}),
    };
  }
  const video = kind === 'video-observation-intent' ? videoInboxBinding({
    store, owner: scope.ownerId, project: scope.projectId, session: scope.sessionId,
    selectedReferences: selected, raw: intent, boundRun: (runId) => boundRun(store, scope, runId),
  }) : undefined;
  if (kind === 'video-observation-intent' && !video) return;
  let comparison: ComparisonBinding | undefined;
  let comparisonInputs: Candidate['comparisonInputs'];
  if (kind === 'visual-comparison-intent') {
    comparisonInputs = comparisonIntentSchema.safeParse(intent).data;
    if (!comparisonInputs || requestId !== intent.id) return;
    const marker = store.get<Record<string, any>>('visual-comparison', intentId, scope.ownerId);
    if (marker) {
      comparison = bindGameComparison(store, scope, intent, marker, selected);
      if (!comparison || (intent.jobId !== undefined && intent.jobId !== comparison.jobId)) return;
    }
  }
  const references = selected
    .map((refId) => {
      const ref = store.get<any>('reference-media', refId, scope.ownerId);
      return ref && ref.projectId === scope.projectId && ref.status === 'ready'
        ? { id: ref.id, projectId: ref.projectId, sha256: ref.sha256, frames: ref.frames }
        : undefined;
    })
    .filter(Boolean);
  let assetReference: ReferenceDerivedAssetGrant | undefined;
  if (kind === 'attachment-perception-intent') {
    const layer = intent.layerComparison === undefined
      ? undefined
      : attachmentLayerComparisonSchema.safeParse(intent.layerComparison);
    if (
      layer &&
      (!layer.success ||
        layer.data.assetSha256 !== intent.sourceSha256 ||
        layer.data.referenceSha256 !== referenceVersion)
    )
      return;
    // Attachment versions identify PNG/JPEG bytes, not the game or original
    // video. A cropped reference has its own hash and immutable parent grant.
    if (
      !z.uuid().safeParse(intent.assetId).success ||
      typeof intent.question !== 'string' ||
      !sha.safeParse(intent.sourceSha256).success ||
      requestId !== 'attachment:' + intentId ||
      intentId !==
        hash([
          scope.ownerId,
          scope.projectId,
          intent.assetId,
          intent.sourceSha256,
          intent.question,
          ...(intent.referenceAssetId
            ? [intent.referenceAssetId, intent.referenceSha256, 'visible-comparison-v1']
            : []),
          ...(layer?.success ? [attachmentLayerComparisonVersion, layer.data] : []),
        ])
    )
      return;
    if (referenceVersion) {
      if (
        !z.uuid().safeParse(intent.referenceAssetId).success ||
        !isReferenceDerivedAsset(
          store,
          scope.ownerId,
          scope.projectId,
          selected,
          intent.referenceAssetId,
        )
      )
        return;
      assetReference = store.get<ReferenceDerivedAssetGrant>(
        'reference-derived-asset-grant',
        intent.referenceAssetId,
        scope.ownerId,
      );
      if (assetReference?.manifest.outputSha256 !== referenceVersion) return;
    } else if (intent.referenceAssetId) return;
  } else if (referenceVersion && !references.some((ref) => ref!.sha256 === referenceVersion))
    return;
  const result: Candidate = {
    kind,
    intent,
    requestId,
    jobId: intent.jobId ?? assessment?.jobId ?? comparison?.jobId,
    sourceVersion,
    referenceVersion,
    assessment,
    comparison,
    comparisonInputs,
    videoInputs: video?.intent,
    referenceWindowInputs,
    bindingSha256: hash({
      kind,
      intent: originalIntent(intent),
      assessment,
      ...(comparison ? { comparison } : {}),
      references,
      ...(video ? { video: { ...video, intent: originalIntent(video.intent) } } : {}),
      ...(referenceWindowInputs ? {
        referenceWindow: originalIntent(referenceWindowInputs), windowReference,
      } : {}),
      ...(assetReference ? { assetReference } : {}),
    }),
  };
  result.submission = submission(store, scope, result);
  if (result.submission) {
    if (result.jobId && result.jobId !== result.submission.jobId) return;
    result.jobId ??= result.submission.jobId;
  }
  return result;
}

/** Original recording analyses predate the intent-based inbox. Bind the
 * selected recording to its original archived submission; never trust the
 * mutable local analyses.status as a current backend state. */
function referenceCandidate(
  store: Store,
  scope: PerceptionResultInboxScope,
  intentId: string,
): Candidate | undefined {
  const match = /^([a-f0-9-]{36}):(vision|audio)$/.exec(intentId);
  if (!match || !z.uuid().safeParse(match[1]).success) return;
  const [, referenceId, purpose] = match;
  if (!(currentScope(store, scope).run.referenceIds || []).includes(referenceId)) return;
  const ref = store.get<any>('reference-media', referenceId, scope.ownerId);
  if (
    !ref ||
    ref.id !== referenceId ||
    ref.projectId !== scope.projectId ||
    ref.status !== 'ready' ||
    (ref.ownerId !== undefined && ref.ownerId !== scope.ownerId) ||
    !sha.safeParse(ref.sha256).success
  )
    return;
  const marker = ref.analyses?.find((a: any) => a.purpose === purpose);
  if (!z.uuid().safeParse(marker?.jobId).success) return;
  const frames = purpose === 'vision' ? ref.frames : ref.audios;
  if (!Array.isArray(frames)) return;
  const media = purpose === 'vision' ? referenceOverviewFrames(frames) : frames;
  if (!media.length || media.length > 12) return;
  const manifest = media.map((m: any) =>
    purpose === 'vision'
      ? {
          id: 'reference-' + m.id,
          kind: 'image',
          sha256: m.sha256,
          bytes: m.bytes,
          seconds: m.seconds,
        }
      : {
          id: m.id,
          kind: 'audio',
          sha256: m.sha256,
          bytes: m.bytes,
          seconds: m.offsetSeconds,
          durationSeconds: m.durationSeconds,
        },
  );
  const requestId = 'reference:' + referenceId + ':' + purpose;
  const rows = store.db
    .prepare(
      `SELECT d.data FROM records d INDEXED BY ${referenceAnalysisIndex}
    JOIN records r ON r.kind='run' AND r.owner=d.owner AND r.id=json_extract(d.data,'$.runId')
    WHERE ${onDetail(referenceAnalysisWhere)} AND d.owner=?
      AND ${onDetail(TOOL_CONTEXT_JSON.projectId)}=? AND ${onDetail(TOOL_CONTEXT_JSON.sessionId)}=?
      AND json_extract(r.data,'$.goalId')=?
      AND ${onDetail(referenceArgument('referenceId'))}=?
      AND ${onDetail(referenceArgument('purpose'))}=?
    ORDER BY d.rowid ASC LIMIT 24`,
    )
    .all(scope.ownerId, scope.projectId, scope.sessionId, scope.goalId, referenceId, purpose) as {
    data: string;
  }[];
  for (const row of rows) {
    const detail = JSON.parse(row.data) as ToolDetail;
    if (
      detail.state !== 'completed' ||
      detail.isError ||
      detail.payloadChars > 256 * 1024 ||
      detail.ownerId !== scope.ownerId ||
      !boundRun(store, scope, detail.runId)
    )
      continue;
    const payload = store.get<{ text: string }>('tool-payload', detail.id, scope.ownerId);
    if (
      !payload ||
      detail.id !== textHash(`${scope.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
      payload.text.length !== detail.payloadChars ||
      textHash(payload.text) !== detail.sha256
    )
      continue;
    try {
      const raw = JSON.parse(payload.text);
      if (
        raw.isError !== false ||
        raw.result?.details?.failed ||
        raw.arguments?.window ||
        raw.arguments?.referenceId !== referenceId ||
        raw.arguments?.purpose !== purpose
      )
        continue;
      const parsed = jobSchema.safeParse(
        JSON.parse(
          raw.result.content
            .filter((p: any) => p.type === 'text')
            .map((p: any) => p.text)
            .join('\n'),
        ),
      );
      if (!parsed.success) continue;
      const job = parsed.data;
      if (
        job.id !== marker.jobId ||
        job.requestId !== requestId ||
        job.projectId !== scope.projectId ||
        job.sessionId !== scope.sessionId ||
        job.runId !== detail.runId ||
        job.purpose !== purpose ||
        job.sourceVersion !== ref.sha256 ||
        job.referenceVersion !== undefined ||
        hash(job.inputManifest) !== hash(manifest)
      )
        continue;
      const events = store.db
        .prepare(
          "SELECT data FROM records WHERE kind='trace-event' AND owner=? AND json_extract(data,'$.traceId')=? AND json_extract(data,'$.kind')='tool.finished' AND json_extract(data,'$.toolDetailRef')=? LIMIT 2",
        )
        .all(scope.ownerId, detail.runId, detail.id) as { data: string }[];
      if (
        !events.some(({ data }) => {
          const event = JSON.parse(data) as TraceEvent;
          const p = eventPayload(store, scope.ownerId, event);
          return (
            event.status === 'completed' && p.toolDetailRef === detail.id && p.isError === false
          );
        })
      )
        continue;
      const intent = {
        id: intentId,
        ownerId: scope.ownerId,
        projectId: scope.projectId,
        sessionId: scope.sessionId,
        runId: detail.runId,
        referenceId,
        purpose,
        requestId,
        sourceVersion: ref.sha256,
        jobId: job.id,
      };
      const originalSubmission = {
        archiveRef: detail.id,
        payloadSha256: detail.sha256,
        inputSha256: job.inputSha256,
        jobId: job.id,
      };
      return {
        kind: 'reference-media',
        intent,
        requestId,
        jobId: job.id,
        sourceVersion: ref.sha256,
        submission: originalSubmission,
        bindingSha256: hash({ intent, manifest, originalSubmission }),
      };
    } catch {
      /* An invalid original archive is not authority for a new lookup. */
    }
  }
}
function projection(receipt: Receipt, current: string, video?: VideoObservationIntent): PerceptionInboxItem {
  const referenceVideoId = video?.mode === 'reference' ? video.referenceId : undefined;
  const motion = video?.videoReview === 'motion' ? video.videoMotionReview : undefined;
  return {
    receiptRef: receipt.id,
    ...(receipt.nativeJobId ? { nativeJobId: receipt.nativeJobId } : {}),
    requestId: receipt.requestId,
    purpose: receipt.purpose,
    status: receipt.status,
    sourceVersion: receipt.sourceVersion,
    sourceRelation:
      receipt.intentKind === 'attachment-perception-intent'
        ? 'asset_bytes'
        : receipt.intentKind === 'reference-media' || receipt.intentKind === 'reference-window-observation-intent' || referenceVideoId
          ? 'reference_bytes'
          : relation(receipt.sourceVersion, current),
    ...(receipt.intentKind === 'reference-media'
      ? { referenceId: receipt.intentId.slice(0, 36) }
      : referenceVideoId ? { referenceId: referenceVideoId }
        : receipt.referenceId ? { referenceId: receipt.referenceId } : {}),
    observedSourceSha256: receipt.scope.currentSourceSha256,
    observedAt: receipt.observedAt,
    terminalUpdatedAt: receipt.terminalUpdatedAt,
    outputSha256: receipt.outputSha256,
    ...(receipt.actualAudioWindow ? { actualAudioWindow: receipt.actualAudioWindow } : {}),
    ...(motion ? {
      videoReview: 'motion' as const,
      videoMotionReview: {
        version: motion.version, contextSha256: hash(motion), scope: motion.scope,
        playtestId: motion.playtestId, clipId: motion.clipId, referenceId: motion.referenceId,
        parentManifestSha256: motion.parentManifestSha256,
      },
    } : {}),
    originalSubmission: {
      intentKind: receipt.intentKind,
      intentId: receipt.intentId,
      ...(receipt.originalSubmission ? { archiveRef: receipt.originalSubmission.archiveRef } : {}),
    },
    ...(receipt.nativeJobId
      ? {
          read: {
            tool: 'get_perception_result' as const,
            parameters: { jobId: receipt.nativeJobId },
          },
        }
      : {}),
    fees: 'unverified',
    freshlyEvaluated: false,
  };
}
function receiptIdentity(value: Omit<Receipt, 'id' | 'sha256'>) {
  const { observedAt: _at, ...body } = value;
  return hash(body);
}

function comparisonResponseMatches(candidate: Candidate, job: z.infer<typeof jobSchema>) {
  return (
    (candidate.kind !== 'reference-window-observation-intent' ||
      (candidate.referenceWindowInputs !== undefined &&
        job.visualScore === undefined && job.result?.scores === undefined &&
        matchesReferenceWindowReceipt(job, candidate.referenceWindowInputs))) &&
    (candidate.kind !== 'video-observation-intent' ||
      (job.visualScore === undefined && job.result?.scores === undefined &&
        candidate.videoInputs !== undefined && matchesVideoObservationReceipt(job, candidate.videoInputs))) &&
    (!candidate.comparisonInputs ||
    (job.purpose === 'vision' &&
      job.visualScore === undefined &&
      job.result?.scores === undefined &&
      matchesVisualComparisonInputs(candidate.comparisonInputs, job)))
  );
}

function validReceipt(
  store: Store,
  scope: PerceptionResultInboxScope,
  value: unknown,
): value is Receipt {
  if (
    !object(value) ||
    value.protocol !== PERCEPTION_RESULT_INBOX_KIND ||
    !object(value.scope) ||
    !scopeIdentity(value.scope as PerceptionResultInboxScope, scope) ||
    !receiptKinds.includes(value.intentKind) ||
    value.origin !== 'host_authenticated_get' ||
    value.fees !== 'unverified' ||
    value.freshlyEvaluated !== false ||
    !status.safeParse(value.status).success ||
    !z.iso.datetime({ offset: true }).safeParse(value.observedAt).success
  )
    return false;
  const { id: receiptId, sha256: seal, ...body } = value;
  if (
    receiptId !== receiptIdentity(body as Omit<Receipt, 'id' | 'sha256'>) ||
    hash({ id: receiptId, ...body }) !== seal
  )
    return false;
  const candidate = candidateFor(store, scope, value.intentKind, value.intentId);
  if (
    !candidate ||
    candidate.bindingSha256 !== value.bindingSha256 ||
    candidate.requestId !== value.requestId ||
    (candidate.jobId && candidate.jobId !== value.nativeJobId) ||
    candidate.sourceVersion !== value.sourceVersion ||
    candidate.referenceVersion !== value.referenceVersion ||
    candidate.referenceWindowInputs?.referenceId !== value.referenceId ||
    JSON.stringify(candidate.intent.actualAudioWindow) !== JSON.stringify(value.actualAudioWindow) ||
    hash(candidate.submission) !== hash(value.originalSubmission)
  )
    return false;
  if (value.nativeJobId !== undefined && !z.uuid().safeParse(value.nativeJobId).success)
    return false;
  if (value.inputSha256 !== undefined && !sha.safeParse(value.inputSha256).success) return false;
  const originalResponse =
    sha.safeParse(value.responseRef).success &&
    store.get<{ id: string; text: string; sha256: string }>(
      PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
      value.responseRef,
      scope.ownerId,
    );
  if (
    !originalResponse ||
    originalResponse.id !== value.responseRef ||
    textHash(originalResponse.text) !== originalResponse.sha256 ||
    originalResponse.sha256 !== value.responseSha256 ||
    originalResponse.sha256 !== value.responseRef
  )
    return false;
  const response = jobSchema.safeParse(JSON.parse(originalResponse.text));
  if (
    !response.success ||
    !comparisonResponseMatches(candidate, response.data) ||
    response.data.id !== value.nativeJobId ||
    response.data.requestId !== value.requestId ||
    response.data.projectId !== scope.projectId ||
    response.data.sessionId !== scope.sessionId ||
    response.data.runId !== candidate.intent.runId ||
    response.data.inputSha256 !== value.inputSha256 ||
    response.data.purpose !== value.purpose ||
    response.data.status !== value.status ||
    response.data.sourceVersion !== value.sourceVersion ||
    response.data.referenceVersion !== value.referenceVersion ||
    (candidate.kind === 'playtest-audio-observation-intent' && (
      !matchesPerceptionAudioManifest(response.data.inputManifest,
        candidate.intent.reference ? [candidate.intent.audio, referenceAudioManifest(candidate.intent.reference.sample)] :
          [candidate.intent.audio]) ||
      (candidate.intent.audioFidelityReview
        ? response.data.audioFidelityReview?.contextSha256 !== hash(candidate.intent.audioFidelityReview)
        : response.data.audioFidelityReview !== undefined)
    )) ||
    response.data.outputSha256 !== value.outputSha256 ||
    (response.data.result ? hash(response.data.result) : undefined) !== value.resultSha256
  )
    return false;
  if (
    candidate.submission &&
    candidate.submission.inputSha256 !== value.inputSha256 &&
    value.status !== 'unknown'
  )
    return false;
  if (value.scoreFact) {
    const f = value.scoreFact as StoredFact;
    if (
      value.status !== 'completed' ||
      f.origin !== 'host_authenticated_get' ||
      f.status !== 'completed' ||
      f.acceptance !== 'model-visual-score-only' ||
      f.freshlyEvaluated !== false ||
      f.jobId !== value.nativeJobId ||
      f.sourceVersion !== value.sourceVersion ||
      f.referenceVersion !== value.referenceVersion ||
      f.outputSha256 !== value.outputSha256 ||
      f.criteria?.length !== 4 ||
      new Set(f.criteria.map((c) => c.criterion)).size !== 4 ||
      Math.round(
        visualCriteria.reduce(
          (n, c) => n + c.weight * (f.criteria.find((s) => s.criterion === c.id)?.score ?? NaN),
          0,
        ) / 100,
      ) !== f.visualScore ||
      !candidate.assessment ||
      !value.scoreBindings
    )
      return false;
    const expectedCriteria = visualCriteria.map((c) => {
      const score = response.data.result?.scores?.find((s) => s.criterion === c.id);
      return score
        ? {
            criterion: score.criterion,
            score: score.score,
            evidenceIds: score.evidenceIds,
            reason: score.reason,
            reasonTruncated: false,
          }
        : undefined;
    });
    const actualCriteria = f.criteria.map((c) => ({
      criterion: c.criterion,
      score: c.score,
      evidenceIds: c.evidenceIds,
      reason: c.reason,
      reasonTruncated: c.reasonTruncated,
    }));
    const expectedEvidence = response.data.inputManifest
      .map(({ id, sha256 }) => ({ id, sha256 }))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (
      f.visualScore !== response.data.visualScore ||
      f.rubricVersion !== response.data.rubricVersion ||
      hash(actualCriteria) !== hash(expectedCriteria) ||
      hash(f.evidence) !== hash(expectedEvidence)
    )
      return false;
    const a = candidate.assessment;
    const bindings = goalQualityBindings({
      assessment: a,
      intent: candidate.intent,
      reference: store.get('reference-media', a.referenceId, scope.ownerId),
      playtest: store.get('playtest', a.playtestId, scope.ownerId),
    });
    if (hash(bindings) !== hash(value.scoreBindings)) return false;
  }
  return true;
}

/** Only called for a verified host GET receipt. Keep material identity feedback
 * across Main runs without pretending the material hash is a game-source SHA. */
function assetComparison(
  store: Store,
  scope: PerceptionResultInboxScope,
  receipt: Receipt,
): PerceptionInboxAssetComparison | undefined {
  if (
    receipt.intentKind !== 'attachment-perception-intent' ||
    receipt.status !== 'completed' ||
    receipt.purpose !== 'vision' ||
    !receipt.referenceVersion ||
    !receipt.sourceVersion ||
    !receipt.outputSha256
  )
    return;
  const intent = store.get<Record<string, any>>(
      receipt.intentKind,
      receipt.intentId,
      scope.ownerId,
    ),
    response = store.get<{ text: string }>(
      PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
      receipt.responseRef,
      scope.ownerId,
    );
  if (!intent || !response || !receipt.originalSubmission) return;
  const job = jobSchema.parse(JSON.parse(response.text)),
    actualId = 'actual-attachment-' + intent.assetId,
    referenceId = 'reference-attachment-' + intent.referenceAssetId,
    actual = job.inputManifest.find((image) => image.id === actualId),
    reference = job.inputManifest.find((image) => image.id === referenceId);
  if (
    !job.result ||
    !actual ||
    !reference ||
    job.inputManifest.length !== 2 ||
    actual.kind !== 'image' ||
    reference.kind !== 'image' ||
    actual.seconds !== 0 ||
    reference.seconds !== 0 ||
    job.result.observations.some((o) => ![actualId, referenceId].includes(o.evidenceId))
  )
    return;
  const layer = attachmentLayerComparisonSchema.safeParse(intent.layerComparison);
  return {
    origin: 'host_authenticated_get',
    receiptRef: receipt.id,
    jobId: job.id,
    status: 'completed',
    sourceKind: 'asset_bytes',
    gameSourceRelation: 'not_applicable',
    actual: {
      assetId: intent.assetId,
      sha256: receipt.sourceVersion,
      encodedSha256: actual.sha256,
    },
    reference: {
      assetId: intent.referenceAssetId,
      sha256: receipt.referenceVersion,
      encodedSha256: reference.sha256,
    },
    ...(layer.success
      ? {
          layer: {
            generationJobId: layer.data.generationJobId,
            zIndex: layer.data.zIndex,
            absoluteBBox: layer.data.absoluteBBox,
          },
        }
      : {}),
    model: safeDiagnosticText(job.model, 128) ?? '',
    outputSha256: receipt.outputSha256,
    summary: safeDiagnosticText(job.result.summary, 500) ?? '',
    summaryTruncated: job.result.summary.length > 500,
    observations: job.result.observations.slice(0, 4).map((o) => ({
      evidenceId: o.evidenceId,
      text: safeDiagnosticText(o.text, 200) ?? '',
      textTruncated: o.text.length > 200,
    })),
    unknowns: job.result.unknowns.slice(0, 3).map((text) => safeDiagnosticText(text, 160) ?? ''),
    omittedObservations: Math.max(0, job.result.observations.length - 4),
    omittedUnknowns: Math.max(0, job.result.unknowns.length - 3),
    read: { tool: 'get_perception_result', parameters: { jobId: job.id } },
    freshlyEvaluated: false,
    grantsAcceptance: false,
  };
}

/** A selected-frame comparison can guide a repair but cannot stand in for scoring. */
function gameComparison(
  store: Store,
  scope: PerceptionResultInboxScope,
  receipt: Receipt,
): PerceptionInboxGameComparison | undefined {
  if (
    receipt.intentKind !== 'visual-comparison-intent' ||
    receipt.status !== 'completed' ||
    !receipt.sourceVersion ||
    !receipt.referenceVersion ||
    !receipt.outputSha256
  )
    return;
  const marker = store.get<ComparisonBinding>('visual-comparison', receipt.intentId, scope.ownerId);
  const response = store.get<{ text: string }>(
    PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
    receipt.responseRef,
    scope.ownerId,
  );
  if (!marker || !response) return;
  const job = jobSchema.parse(JSON.parse(response.text));
  if (!job.result) return;
  const frames = job.inputManifest.map(({ id, seconds, sha256 }) => ({ id, seconds, sha256 }));
  const observations = job.result.observations
    .filter((observation) => frames.some((frame) => frame.id === observation.evidenceId))
    .slice(0, 2)
    .map(({ evidenceId, text }) => ({ evidenceId, text: safeDiagnosticText(text, 140) ?? '' }));
  return {
    origin: 'host_authenticated_get',
    receiptRef: receipt.id,
    jobId: job.id,
    status: 'completed',
    coverage: 'selected-frames-diagnostic-only',
    playtestId: marker.playtestId,
    referenceId: marker.referenceId,
    sourceVersion: receipt.sourceVersion,
    referenceVersion: receipt.referenceVersion,
    sourceRelation: relation(receipt.sourceVersion, scope.currentSourceSha256),
    outputSha256: receipt.outputSha256,
    frames,
    summary: safeDiagnosticText(job.result.summary, 360) ?? '',
    observations,
    omittedObservations: job.result.observations.length - observations.length,
    scoring: 'not_scored',
    freshlyEvaluated: false,
    grantsAcceptance: false,
  };
}

/** Read-only projection of a result already authenticated by the Main tool
 * archive. Reuse the inbox's original intent/submission and frame bindings;
 * this does not create an inbox receipt, fetch a job, or settle any request. */
export function readToolGameComparison(
  store: Store,
  scope: PerceptionResultInboxScope,
  value: unknown,
  secrets: readonly string[] = [],
) {
  try {
    const job = jobSchema.parse(value);
    if (
      job.purpose !== 'vision' || job.status !== 'completed' ||
      !job.requestId.startsWith('comparison:game-comparison-v1:') ||
      !job.result || !job.outputSha256 || !job.sourceVersion || !job.referenceVersion ||
      job.projectId !== scope.projectId || job.sessionId !== scope.sessionId ||
      job.visualScore !== undefined || job.result.scores !== undefined
    ) return;
    const candidate = candidateFor(store, scope, 'visual-comparison-intent', job.requestId);
    if (
      !candidate?.comparison || !candidate.submission ||
      candidate.jobId !== job.id || candidate.submission.jobId !== job.id ||
      candidate.requestId !== job.requestId || candidate.intent.runId !== job.runId ||
      candidate.submission.inputSha256 !== job.inputSha256 ||
      candidate.sourceVersion !== job.sourceVersion || candidate.referenceVersion !== job.referenceVersion ||
      !comparisonResponseMatches(candidate, job) ||
      new Set(job.inputManifest.map((frame) => frame.id)).size !== job.inputManifest.length ||
      job.result.observations.some((observation) =>
        !job.inputManifest.some((frame) => frame.id === observation.evidenceId))
    ) return;
    return {
      origin: 'main_tool_result' as const,
      jobId: job.id, status: 'completed' as const,
      coverage: 'selected-frames-diagnostic-only' as const,
      playtestId: candidate.comparison.playtestId,
      referenceId: candidate.comparison.referenceId,
      sourceVersion: job.sourceVersion, referenceVersion: job.referenceVersion,
      sourceRelation: relation(job.sourceVersion, scope.currentSourceSha256),
      model: safeDiagnosticText(job.model, 128, secrets),
      outputSha256: job.outputSha256,
      frames: job.inputManifest.map(({ id, seconds, sha256 }) => ({ id, seconds, sha256 })),
      summary: safeDiagnosticText(job.result.summary, 420, secrets),
      summaryTruncated: job.result.summary.length > 420,
      observations: job.result.observations.slice(0, 4).map(({ evidenceId, text }) => ({
        evidenceId, text: safeDiagnosticText(text, 180, secrets), textTruncated: text.length > 180,
      })),
      unknowns: job.result.unknowns.slice(0, 3).map((text) => safeDiagnosticText(text, 160, secrets)),
      omittedObservations: Math.max(0, job.result.observations.length - 4),
      omittedUnknowns: Math.max(0, job.result.unknowns.length - 3),
      scoring: 'not_scored' as const,
      freshlyEvaluated: false,
      grantsAcceptance: false,
    };
  } catch { return; }
}

/** Synchronous report input. Original queued tools remain queued; these are
 * separate host observations and never fabricated Main tool operations. */
export function readPerceptionResultInbox({
  store,
  scope,
  maxBytes = 8000,
}: {
  store: Store;
  scope: PerceptionResultInboxScope;
  maxBytes?: number;
}): PerceptionResultInboxRead {
  currentScope(store, scope);
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 8000)
    fail('收件箱字节预算不合法。');
  const rows = (
    store.db
      .prepare(
        "SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.scope.runId')=? ORDER BY rowid",
      )
      .all(PERCEPTION_RESULT_INBOX_KIND, scope.ownerId, scope.runId) as { data: string }[]
  ).map(({ data }) => JSON.parse(data) as unknown);
  const selected = new Map<string, Receipt>();
  let invalidReceipts = 0;
  for (const value of rows) {
    if (!object(value) || value.scope?.runId !== scope.runId) continue;
    try {
      if (!validReceipt(store, scope, value)) {
        invalidReceipts++;
        continue;
      }
      selected.set(value.nativeJobId ?? value.requestId, value);
    } catch {
      invalidReceipts++;
    }
  }
  const ordered = [...selected.values()].sort(
    (a, b) =>
      Number(b.sourceVersion === scope.currentSourceSha256) -
      Number(a.sourceVersion === scope.currentSourceSha256),
  );
  const read: PerceptionResultInboxRead = {
    protocol: 'perception-result-inbox-v1',
    origin: 'host',
    runId: scope.runId,
    currentSourceSha256: scope.currentSourceSha256,
    items: [],
    scoreFacts: [],
    gameComparisons: [],
    omittedGameComparisons: 0,
    assetComparisons: [],
    omittedAssetComparisons: 0,
    currentScorePresent: false,
    omitted: ordered.length,
    invalidReceipts,
    omittedScoreFacts: ordered.filter((r) => r.scoreFact).length,
    grantsAcceptance: false,
    grantsPermissions: false,
  };
  const fits = () => Buffer.byteLength(JSON.stringify(read)) <= maxBytes;
  const firstScore = ordered.find((row) => !!row.scoreFact);
  if (firstScore) {
    const saved = firstScore.scoreFact!;
    const captureStages = boundVisualScoreCaptureStages(store, scope.ownerId, {
      id: saved.jobId, requestId: firstScore.requestId, projectId: scope.projectId,
      sessionId: scope.sessionId, sourceVersion: saved.sourceVersion,
      referenceVersion: saved.referenceVersion, inputManifest: saved.evidence,
    });
    const fact = {
      ...saved,
      ...(captureStages ? { captureStages } : {}),
      receiptRef: firstScore.id,
      sourceRelation: relation(firstScore.sourceVersion, scope.currentSourceSha256),
    };
    read.scoreFacts = [fact];
    if (!fits()) {
      // Keep all four criteria and evidence identities; bound diagnostic prose
      // explicitly, with the complete original still available by native UUID.
      fact.criteria = fact.criteria.map((c) => ({
        ...c,
        reason: c.reason.length > 100 ? c.reason.slice(0, 100) : c.reason,
        reasonTruncated: c.reason.length > 100,
      }));
    }
    if (!fits()) read.scoreFacts = [];
    else {
      read.currentScorePresent = fact.sourceRelation === 'matches_current';
      read.omittedScoreFacts!--;
    }
  }
  const sceneComparisons = [...selected.values()].sort(
    (a, b) =>
      Number(b.sourceVersion === scope.currentSourceSha256) -
        Number(a.sourceVersion === scope.currentSourceSha256) ||
      (b.terminalUpdatedAt ?? '').localeCompare(a.terminalUpdatedAt ?? ''),
  );
  for (const row of sceneComparisons) {
    const fact = gameComparison(store, scope, row);
    if (!fact) continue;
    read.gameComparisons.push(fact);
    if (!fits()) {
      read.gameComparisons.pop();
      read.omittedGameComparisons++;
    }
  }
  const currentComparison = read.gameComparisons.find(
    (fact) => fact.sourceRelation === 'matches_current',
  );
  if (currentComparison && !read.currentScorePresent) {
    const { playtestId, referenceId, jobId, sourceVersion } = currentComparison;
    const playtest = store.get<PlaytestJob>('playtest', playtestId, scope.ownerId);
    if (
      playtest?.status === 'passed' &&
      playtest.sourceSha256 === sourceVersion &&
      playtest.inputActions > 0 &&
      playtest.assertions?.length > 0 &&
      playtest.assertions.every((assertion) => assertion.passed) &&
      (playtest.captures?.length || 0) >= 2
    ) {
      // An existing scoring intent can be pending or unknown outside this
      // bounded inbox batch. A diagnostic does not authorize another request.
      const existing = store.db
        .prepare(
          `SELECT 1 FROM records WHERE kind IN ('visual-assessment-intent','visual-assessment') AND owner=? AND json_extract(data,'$.projectId')=? AND COALESCE(json_extract(data,'$.sourceVersion'),json_extract(data,'$.sourceSha256'))=? LIMIT 1`,
        )
        .get(scope.ownerId, scope.projectId, sourceVersion);
      if (!existing) {
        read.visualScoreCandidate = {
          sourceVersion,
          comparisonJobId: jobId,
          tool: 'evaluate_game_visuals',
          parameters: { playtestId, referenceId },
          coverage: 'sampled-playtest-visual-score-only',
          instruction:
            '同版已有真实局部诊断。可先修一项已确认的素材缺口或装配差距。若要建立当前版本视觉基线，按此参数调用默认采样，省略pairs等选帧参数。视觉分只覆盖采样画面，整体验收仍需各阶段实际证据。',
          grantsAcceptance: false,
        };
        if (!fits()) delete read.visualScoreCandidate;
      }
    }
  }
  const comparisons = ordered
    .flatMap((row) => {
      const fact = assetComparison(store, scope, row);
      return fact ? [fact] : [];
    })
    .reverse();
  read.omittedAssetComparisons = comparisons.length;
  for (const fact of comparisons) {
    read.assetComparisons.push(fact);
    read.omittedAssetComparisons--;
    if (!fits()) {
      read.assetComparisons.pop();
      read.omittedAssetComparisons++;
    }
  }
  for (const row of ordered) {
    // The receipt has passed its full original-response and source checks.
    // Resolve its authenticated mode without changing stored receipt identities.
    const video = row.intentKind === 'video-observation-intent'
      ? candidateFor(store, scope, row.intentKind, row.intentId)?.videoInputs : undefined;
    read.items.push(projection(row, scope.currentSourceSha256, video));
    read.omitted--;
    if (!fits()) {
      read.items.pop();
      read.omitted++;
    }
  }
  return read;
}

/** Bounded Main projection of already verified receipts. Rendering never polls,
 * submits, changes an observation time, or rewrites a durable receipt. */
export function perceptionResultInboxFeedback(
  read: PerceptionResultInboxRead,
  { maxBytes = 4000, unobservedCandidates = 0 } = {},
) {
  maxBytes = Math.min(maxBytes, 8000);
  if (!Number.isInteger(maxBytes) || maxBytes < 512)
    fail('收件箱文本预算不合法。');
  if (!Number.isSafeInteger(unobservedCandidates) || unobservedCandidates < 0)
    fail('收件箱未观察数量不合法。');
  const feedback = {
    protocol: PERCEPTION_RESULT_INBOX_KIND,
    origin: 'host',
    items: [] as PerceptionInboxItem[],
    gameComparisons: [] as PerceptionInboxGameComparison[],
    omittedGameComparisons: read.omittedGameComparisons + read.gameComparisons.length,
    assetComparisons: [] as PerceptionInboxAssetComparison[],
    omittedAssetComparisons: read.omittedAssetComparisons + read.assetComparisons.length,
    omitted: read.omitted + read.items.length + unobservedCandidates,
    interpretation:
      '原任务GET回执；指定帧诊断无总分，按实际帧和源码版本用于修复。素材SHA不是源码SHA。先修订身份偏差再沿用动画。unknown不重提；费用未知；省略不代表未提交。',
    grantsAcceptance: false,
    grantsPermissions: false,
  };
  const fits = () => Buffer.byteLength(JSON.stringify(feedback)) <= maxBytes;
  for (const fact of read.gameComparisons) {
    feedback.gameComparisons.push(fact);
    feedback.omittedGameComparisons--;
    if (!fits()) {
      feedback.gameComparisons.pop();
      feedback.omittedGameComparisons++;
    }
  }
  for (const fact of read.assetComparisons) {
    feedback.assetComparisons.push({
      ...fact,
      summary: fact.summary.slice(0, 240),
      summaryTruncated: fact.summaryTruncated || fact.summary.length > 240,
      observations: fact.observations.slice(0, 2).map((o) => ({
        ...o,
        text: o.text.slice(0, 120),
        textTruncated: o.textTruncated || o.text.length > 120,
      })),
      omittedObservations: fact.omittedObservations + Math.max(0, fact.observations.length - 2),
    });
    feedback.omittedAssetComparisons--;
    if (!fits()) {
      feedback.assetComparisons.pop();
      feedback.omittedAssetComparisons++;
    }
  }
  for (const item of read.items) {
    feedback.items.push(item);
    feedback.omitted--;
    if (!fits()) {
      feedback.items.pop();
      feedback.omitted++;
    }
  }
  return { text: JSON.stringify(feedback), omitted: feedback.omitted };
}

async function completedScore(o: PerceptionResultInboxOptions, c: Candidate, job: PerceptionJob) {
  if (job.purpose !== 'score' || job.status !== 'completed' || !c.assessment || !job.sourceVersion)
    return;
  let attestation: GoalQualityAttestation | undefined;
  const goal = currentScope(o.store, o.scope).goal;
  await loadRemainingGameEvidence({
    store: {
      get: o.store.get.bind(o.store),
      list: <T>(kind: string, owner?: string) =>
        (kind === 'visual-assessment' ? [c.assessment] : o.store.list(kind, owner)) as T[],
    },
    owner: o.scope.ownerId,
    goal,
    projectId: o.scope.projectId,
    sessionId: o.scope.sessionId,
    currentSourceSha256: job.sourceVersion,
    sourceMode: 'historical-diagnostic',
    referenceSources: o.referenceSources,
    externalStateConfirmed: true,
    getPerception: async (nativeId) => {
      if (nativeId !== job.id) fail('评分ID不匹配。');
      return job;
    },
    onVerifiedAssessment: (value) => {
      attestation = value;
    },
    signal: o.signal,
  });
  if (!attestation) return;
  const a = attestation as GoalQualityAttestation;
  const fact: StoredFact = {
    origin: 'host_authenticated_get',
    jobId: job.id,
    status: 'completed',
    sourceVersion: job.sourceVersion,
    referenceVersion: job.referenceVersion!,
    visualScore: a.evidence.score,
    rubricVersion: a.rubricVersion,
    outputSha256: a.evidence.originalOutputSha256,
    criteria: a.evidence.criteria.map((c) => ({ ...c, reasonTruncated: false })),
    evidence: a.evidence.inputImages.map(({ id, sha256 }) => ({ id, sha256 })),
    acceptance: 'model-visual-score-only',
    freshlyEvaluated: false,
  };
  return { fact, bindings: a.bindings };
}
/** Each pass performs at most four authenticated GETs. Omission is not absence,
 * failure is not free, and neither an inbox receipt nor a score grants progress. */
export async function observePerceptionResultInbox(o: PerceptionResultInboxOptions) {
  o.signal?.throwIfAborted();
  const initial = currentScope(o.store, o.scope);
  if (!o.sessionsInGoal.has(o.scope.sessionId)) fail('收件箱缺少主会话范围。');
  o.store.db.exec(referenceAnalysisIndexSql);
  o.store.db
    .exec(`CREATE TRIGGER IF NOT EXISTS immutable_perception_result_inbox_update BEFORE UPDATE ON records WHEN OLD.kind IN ('perception-result-inbox-v1','perception-result-inbox-poll-v1','perception-result-inbox-response-v1') BEGIN SELECT RAISE(ABORT,'immutable perception inbox receipt'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_perception_result_inbox_delete BEFORE DELETE ON records WHEN OLD.kind IN ('perception-result-inbox-v1','perception-result-inbox-poll-v1','perception-result-inbox-response-v1') BEGIN SELECT RAISE(ABORT,'immutable perception inbox receipt'); END;
    CREATE INDEX IF NOT EXISTS perception_inbox_run ON records(owner,json_extract(data,'$.scope.runId')) WHERE kind='perception-result-inbox-v1';
    CREATE INDEX IF NOT EXISTS perception_inbox_job ON records(owner,json_extract(data,'$.nativeJobId')) WHERE kind='perception-result-inbox-v1';
    CREATE INDEX IF NOT EXISTS perception_inbox_poll_intent ON records(owner,json_extract(data,'$.scope.goalId'),json_extract(data,'$.scope.contractHash'),json_extract(data,'$.intentKind'),json_extract(data,'$.intentId')) WHERE kind='perception-result-inbox-poll-v1';`);
  type Metadata = { kind: IntentKind; intent: any; rowid: number; lastObserved: number };
  // Only bounded intent/assessment metadata is materialized. Payloads and
  // complete Trace histories are not loaded to enumerate a long-lived Goal.
  const from =
    " FROM records i JOIN records r ON r.kind='run' AND r.owner=i.owner AND r.id=json_extract(i.data,'$.runId') LEFT JOIN records a ON a.kind='visual-assessment' AND a.owner=i.owner AND a.id=i.id WHERE i.kind=? AND i.owner=? AND json_extract(i.data,'$.sessionId')=? AND json_extract(r.data,'$.goalId')=? AND json_extract(r.data,'$.projectId')=? AND json_extract(r.data,'$.sessionId')=?";
  const source =
    "COALESCE(json_extract(i.data,'$.sourceVersion'),json_extract(i.data,'$.sourceSha256'),json_extract(a.data,'$.sourceSha256'))";
  const query = (
    kind: (typeof intentKinds)[number],
    where = '',
    extra: (string | number)[] = [],
    order = 'lastObserved ASC,i.rowid ASC',
    limit = 8,
  ) => {
    const select =
      "SELECT i.rowid AS rowid,i.data,(SELECT COALESCE(MAX(p.rowid),0) FROM records p WHERE p.kind='perception-result-inbox-poll-v1' AND p.owner=i.owner AND json_extract(p.data,'$.scope.goalId')=? AND json_extract(p.data,'$.scope.contractHash')=? AND json_extract(p.data,'$.intentKind')=i.kind AND json_extract(p.data,'$.intentId')=i.id) AS lastObserved";
    const rows = o.store.db
      .prepare(select + from + where + ' ORDER BY ' + order + ' LIMIT ?')
      .all(
        o.scope.goalId,
        o.scope.contractHash,
        kind,
        o.scope.ownerId,
        o.scope.sessionId,
        o.scope.goalId,
        o.scope.projectId,
        o.scope.sessionId,
        ...extra,
        limit,
      ) as { rowid: number; data: string; lastObserved: number }[];
    return rows.map((row) => ({
      kind,
      intent: JSON.parse(row.data),
      rowid: row.rowid,
      lastObserved: row.lastObserved,
    }));
  };
  const current = query(
    'visual-assessment-intent',
    ' AND ' + source + '=?',
    [o.scope.currentSourceSha256],
    'i.rowid DESC',
    1,
  );
  const historical = query(
    'visual-assessment-intent',
    ' AND ' + source + '<>?',
    [o.scope.currentSourceSha256],
    'i.rowid DESC',
    1,
  );
  const currentComparison = query(
    'visual-comparison-intent',
    " AND json_extract(i.data,'$.sourceVersion')=?",
    [o.scope.currentSourceSha256],
    'i.rowid DESC',
    1,
  );
  const recordingMetadata: Metadata[] = [];
  for (const reference of o.referenceSources.slice(-8)) {
    for (const purpose of ['vision', 'audio']) {
      const intentId = reference.id + ':' + purpose;
      const candidate = referenceCandidate(o.store, o.scope, intentId);
      if (!candidate || candidate.sourceVersion !== reference.sha256) continue;
      const last = o.store.db
        .prepare(
          "SELECT COALESCE(MAX(rowid),0) AS n FROM records WHERE kind='perception-result-inbox-poll-v1' AND owner=? AND json_extract(data,'$.scope.goalId')=? AND json_extract(data,'$.scope.contractHash')=? AND json_extract(data,'$.intentKind')='reference-media' AND json_extract(data,'$.intentId')=?",
        )
        .get(o.scope.ownerId, o.scope.goalId, o.scope.contractHash, intentId) as { n: number };
      recordingMetadata.push({
        kind: 'reference-media',
        intent: candidate.intent,
        rowid: 0,
        lastObserved: last.n,
      });
    }
  }
  const fair = [...intentKinds.flatMap((kind) => query(kind)), ...recordingMetadata].sort(
    (a, b) => a.lastObserved - b.lastObserved || a.rowid - b.rowid,
  );
  const metadata = [
    ...new Map<string, Metadata>(
      [...current, ...historical, ...currentComparison, ...fair].map((row) => [
        row.kind + '\0' + row.intent.id,
        row,
      ]),
    ).values(),
  ];
  let totalCandidates = recordingMetadata.length;
  for (const kind of intentKinds) {
    const count = o.store.db
      .prepare('SELECT COUNT(*) AS n' + from)
      .get(
        kind,
        o.scope.ownerId,
        o.scope.sessionId,
        o.scope.goalId,
        o.scope.projectId,
        o.scope.sessionId,
      ) as { n: number };
    totalCandidates += count.n;
  }
  const candidates: Candidate[] = [];
  let rejected = 0;
  for (const { kind, intent: raw } of metadata) {
    if (candidates.length >= 4) break;
    if (raw.sessionId !== o.scope.sessionId || !o.runIds.has(raw.runId)) continue;
    const pollBody = {
      protocol: PERCEPTION_RESULT_INBOX_POLL_KIND,
      scope: { ...o.scope },
      intentKind: kind,
      intentId: raw.id,
      intentSha256: hash(raw),
      observedAt: new Date().toISOString(),
      diagnosticOnly: true,
      grantsAcceptance: false,
      grantsPermissions: false,
    };
    const pollId = hash({ scope: o.scope, kind, intentId: raw.id, intentSha256: hash(raw) }),
      poll = { id: pollId, ...pollBody };
    o.store.db
      .prepare(
        'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
      )
      .run(
        PERCEPTION_RESULT_INBOX_POLL_KIND,
        pollId,
        o.scope.ownerId,
        JSON.stringify({ ...poll, sha256: hash(poll) }),
      );
    try {
      const c = candidateFor(o.store, o.scope, kind, raw.id);
      if (c) candidates.push(c);
      else rejected++;
    } catch {
      rejected++;
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.sourceVersion === o.scope.currentSourceSha256) -
      Number(a.sourceVersion === o.scope.currentSourceSha256),
  );
  const batch = candidates;
  let lookups = 0;
  const received = new Map<string, unknown>();
  const get = async (path: string, signal: AbortSignal) => {
    if (lookups >= 4)
      throw Error('Per-observation GET budget exhausted; omitted is not unsubmitted');
    if (!/^\/api\/perception\/(?:[\w-]+|by-request\?[^\r\n]+)$/.test(path))
      fail('仅允许精确GET原感知任务。');
    lookups++;
    const value = await o.get(path, signal);
    if (object(value) && typeof value.id === 'string') received.set(value.id, value);
    return value;
  };
  const saved: Receipt[] = [];
  const unresolved: {
    intentId: string;
    nativeJobId?: string;
    status: 'unknown';
    fees: 'unverified';
  }[] = [];
  for (const c of batch) {
    o.signal?.throwIfAborted();
    // The existing reconciler enumerates intent kinds in its own order. Give
    // it one selected intent so an old score cannot be crowded out by vision
    // lookups, and share this pass's complete GET response below.
    const reconciler = new PerceptionIntentReconciler({
      store: {
        get: o.store.get.bind(o.store),
        list: <T>(kind: string, _owner?: string) => (kind === c.kind ? [c.intent] : []) as T[],
      },
      owner: o.scope.ownerId,
      backend: 'authenticated-host-get',
    });
    const reconciled =
      c.kind === 'reference-media'
        ? undefined
        : await reconciler.reconcile({
            goalId: o.scope.goalId,
            contractHash: o.scope.contractHash,
            projectId: o.scope.projectId,
            sessionId: o.scope.sessionId,
            sessionsInGoal: new Set([o.scope.sessionId]),
            runIds: o.runIds,
            recentJobs: o.recentJobs,
            get,
            signal: o.signal,
          });
    const r =
      c.kind === 'reference-media' && c.jobId && c.submission
        ? { jobId: c.jobId, inputSha256: c.submission.inputSha256, receiptSource: 'native-id' }
        : reconciled?.receipts.find((r) => r.source === c.kind && r.intentId === c.intent.id);
    if (!r) continue;
    let job: z.infer<typeof jobSchema> | undefined;
    let originalResponse: unknown;
    if (r.jobId && r.receiptSource !== 'unresolved') {
      try {
        const raw =
          received.get(r.jobId) ??
          (await get(
            '/api/perception/' + r.jobId,
            o.signal
              ? AbortSignal.any([o.signal, AbortSignal.timeout(15000)])
              : AbortSignal.timeout(15000),
          ));
        if (object(raw) && raw.ownerId !== undefined && raw.ownerId !== o.scope.ownerId)
          throw Error('owner');
        job = jobSchema.parse(raw);
        originalResponse = raw;
        const audio = c.intent.audio;
        const referenceAudio = c.intent.reference && referenceAudioManifest(c.intent.reference.sample);
        const layerFrames = c.intent.layerComparison ? c.intent.sampledFrames : undefined;
        if (
          job.id !== r.jobId ||
          job.requestId !== c.requestId ||
          job.projectId !== o.scope.projectId ||
          job.sessionId !== o.scope.sessionId ||
          job.runId !== c.intent.runId ||
          job.inputSha256 !== r.inputSha256 ||
          job.sourceVersion !== c.sourceVersion ||
          job.referenceVersion !== c.referenceVersion ||
          !comparisonResponseMatches(c, job) ||
          (c.kind === 'playtest-audio-observation-intent' &&
            (!audio ||
              (c.intent.audioFidelityReview
                ? job.audioFidelityReview?.version !== c.intent.audioFidelityReview.version ||
                  job.audioFidelityReview?.contextSha256 !== hash(c.intent.audioFidelityReview)
                : job.audioFidelityReview !== undefined) ||
              !matchesPerceptionAudioManifest(
                job.inputManifest,
                referenceAudio ? [audio, referenceAudio] : [audio],
              ))) ||
          (c.kind === 'attachment-perception-intent' &&
            c.intent.layerComparison &&
            (!Array.isArray(layerFrames) ||
              layerFrames.length !== 2 ||
              job.inputManifest.length !== 2 ||
              !job.inputManifest.every((frame, i) => {
                const sealed = layerFrames[i];
                return (
                  frame.kind === 'image' &&
                  frame.id === sealed?.id &&
                  frame.seconds === sealed?.seconds &&
                  frame.bytes === sealed?.bytes &&
                  frame.sha256 === sealed?.sha256
                );
              }))) ||
          (c.submission &&
            (job.id !== c.submission.jobId || job.inputSha256 !== c.submission.inputSha256))
        )
          throw Error('identity');
      } catch {
        job = undefined;
      }
    }
    if (!job) {
      unresolved.push({
        intentId: c.intent.id,
        nativeJobId: c.jobId,
        status: 'unknown',
        fees: 'unverified',
      });
      continue;
    }
    const fresh = candidateFor(o.store, o.scope, c.kind, c.intent.id);
    if (
      !fresh ||
      fresh.bindingSha256 !== c.bindingSha256 ||
      initial.goal.contractHash !== currentScope(o.store, o.scope).goal.contractHash
    ) {
      rejected++;
      continue;
    }
    const score = await completedScore(o, c, job as PerceptionJob);
    const body: Omit<Receipt, 'id' | 'sha256'> = {
      protocol: PERCEPTION_RESULT_INBOX_KIND,
      scope: { ...o.scope },
      intentKind: c.kind,
      intentId: c.intent.id,
      bindingSha256: c.bindingSha256,
      nativeJobId: job?.id ?? c.jobId,
      requestId: c.requestId,
      purpose:
        job?.purpose ??
        (c.kind === 'visual-assessment-intent'
          ? 'score'
          : c.kind === 'playtest-audio-observation-intent'
            ? 'audio'
            : 'vision'),
      status: job?.status ?? 'unknown',
      inputSha256: job?.inputSha256 ?? c.submission?.inputSha256,
      sourceVersion: c.sourceVersion,
      referenceVersion: c.referenceVersion,
      ...(c.referenceWindowInputs ? { referenceId: c.referenceWindowInputs.referenceId } : {}),
      resultSha256: job?.result ? hash(job.result) : undefined,
      responseSha256: hash(originalResponse),
      responseRef: hash(originalResponse),
      outputSha256: job?.outputSha256,
      ...(c.intent.actualAudioWindow ? { actualAudioWindow: c.intent.actualAudioWindow } : {}),
      terminalUpdatedAt:
        job && ['completed', 'failed'].includes(job.status) ? job.updatedAt : undefined,
      observedAt: new Date().toISOString(),
      identitySha256: hash({
        owner: o.scope.ownerId,
        project: o.scope.projectId,
        session: o.scope.sessionId,
        goal: o.scope.goalId,
        contract: o.scope.contractHash,
        requestId: c.requestId,
        nativeJobId: job?.id ?? c.jobId,
        inputSha256: job?.inputSha256 ?? c.submission?.inputSha256,
      }),
      originalSubmission: c.submission,
      ...(score ? { scoreFact: score.fact, scoreBindings: score.bindings } : {}),
      fees: 'unverified',
      origin: 'host_authenticated_get',
      freshlyEvaluated: false,
    };
    const receiptId = receiptIdentity(body),
      value = { id: receiptId, ...body };
    const receipt: Receipt = { ...value, sha256: hash(value) };
    // Atomic insert-only publication also protects concurrent Store instances.
    o.store.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = (
        o.store.db
          .prepare(
            "SELECT data FROM records WHERE kind='perception-result-inbox-v1' AND owner=? AND json_extract(data,'$.nativeJobId')=?",
          )
          .all(o.scope.ownerId, job.id) as { data: string }[]
      ).map(({ data }) => JSON.parse(data) as Receipt);
      if (prior.some((v) => v.identitySha256 !== receipt.identitySha256))
        fail('同一原生ID的输入身份发生变化。');
      const responseText = JSON.stringify(originalResponse),
        responseSha = textHash(responseText);
      o.store.db
        .prepare(
          'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
        )
        .run(
          PERCEPTION_RESULT_INBOX_RESPONSE_KIND,
          responseSha,
          o.scope.ownerId,
          JSON.stringify({ id: responseSha, text: responseText, sha256: responseSha }),
        );
      o.store.db
        .prepare(
          'INSERT INTO records(kind,id,owner,data) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING',
        )
        .run(PERCEPTION_RESULT_INBOX_KIND, receipt.id, o.scope.ownerId, JSON.stringify(receipt));
      const stored = o.store.get<Receipt>(
        PERCEPTION_RESULT_INBOX_KIND,
        receipt.id,
        o.scope.ownerId,
      );
      if (!stored || !validReceipt(o.store, o.scope, stored)) fail('收件箱原件缺失或损坏。');
      saved.push(stored);
      o.store.db.exec('COMMIT');
    } catch (e) {
      o.store.db.exec('ROLLBACK');
      throw e;
    }
  }
  const read = readPerceptionResultInbox({ store: o.store, scope: o.scope });
  const unobservedCandidates = Math.max(0, totalCandidates - batch.length) + unresolved.length;
  const { text, omitted } = perceptionResultInboxFeedback(read, {
    maxBytes: o.maxChars ?? 4000, unobservedCandidates,
  });
  return {
    ...read,
    text,
    receipts: saved.map((r) => ({ id: r.id, sha256: r.sha256 })),
    unresolved,
    diagnostics: { candidates: totalCandidates, lookups, rejected, omitted, unobservedCandidates },
  };
}
