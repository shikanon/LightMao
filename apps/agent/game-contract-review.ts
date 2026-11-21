import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal } from '../../packages/shared/types.ts';
import {
  perceptionResult,
  type PerceptionJob,
  type ReferenceMedia,
} from '../../packages/shared/perception.ts';
import { gatewayFetch } from './gateway-transport.ts';
import { goalDigest } from './long-horizon.ts';
import { provisionalGameContractDebt } from './game-contract-format.ts';
import {
  matchesReferenceWindowReceipt,
  referenceVisionWindowIntents,
  referenceWindowIntentSchema,
} from './reference-window-contract.ts';
import {
  snapshotGameContractAudioEvidence,
  verifyGameContractAudioEvidence,
} from './game-contract-audio-evidence.ts';
import {
  snapshotGameContractVideoEvidence, verifyGameContractVideoEvidence,
} from './game-contract-video-evidence.ts';
import {
  GAME_CONTRACT_PARSER_VERSION,
  GameContractProtocolError,
  gameContractSourceRegistry,
  parseGameContractReviewReply,
  type GameContractDecision,
  type GameContractSource,
  type GameContractNormalizationNote,
} from './game-contract-review-protocol.ts';
import { gameContractReviewGuidance } from './game-contract-review-guidance.ts';
export { gameContractDecisionSchema } from './game-contract-review-protocol.ts';
export type { GameContractDecision, GameContractSource } from './game-contract-review-protocol.ts';

const protocol = 'lightmao-game-contract-review-v1';
const kinds = [
  'game-contract-review-request',
  'game-contract-review-response',
  'game-contract-review-result',
  'game-contract-review-parsed',
] as const;
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, v]) => JSON.stringify(key) + ':' + canonical(v))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const hash = (value: unknown) => digest(canonical(value));
export interface GameContractReviewContext {
  owner: string;
  token: string;
  projectId: string;
  sessionId: string;
  parentRunId: string;
  engine: 'web' | 'godot';
  goal: AgentGoal;
  contract: { path: 'docs/game-contract.json'; text: string; sha256: string; writeRunId: string };
  selectedReferenceIds: readonly string[];
  signal?: AbortSignal;
}
export interface GameContractReviewInput extends GameContractReviewContext {
  /** These wrappers are constructed by authenticated owner-scoped host reads, never model arguments. */
  references: readonly { ownerId: string; media: ReferenceMedia }[];
  perceptions: readonly { ownerId: string; job: PerceptionJob }[];
}
export type GameReferenceReviewInput = Pick<GameContractReviewInput,
  'owner' | 'projectId' | 'selectedReferenceIds' | 'references' | 'perceptions'>;
export interface GameContractReviewOutcome {
  status: 'approved' | 'rejected' | 'invalid' | 'unknown';
  goalId: string;
  goalContractHash: string;
  contractSha256: string;
  reviewId?: string;
  parentReviewId?: string;
  recoveryReason?: 'known_truncated_output';
  evidenceSha256?: string;
  requestSha256?: string;
  responseSha256?: string;
  parserVersion?: typeof GAME_CONTRACT_PARSER_VERSION;
  derivationId?: string;
  normalizationNotes?: GameContractNormalizationNote[];
  failureType?: 'protocol' | 'transport' | 'evidence' | 'snapshot';
  contractRevisionRequired?: boolean;
  /** The domain verdict still refers to the original input. These later model
   * suggestions remain separate Goal acceptance work, never reviewed facts. */
  unreviewedAdvisoryPlan?: {
    outlineSha256: string;
    reviewedInputSha256: string;
    currentInputSha256: string;
    provenance: 'initial-model-plan';
  };
  /** Added host metadata is not retroactively part of a historical review. */
  unreviewedReferenceMetadata?: {
    reviewedInputSha256: string;
    currentInputSha256: string;
    metadataSha256: string;
    note: string;
  };
  reason: string;
  decision?: GameContractDecision;
}
export interface GameContractModelRequest {
  model: 'doubao';
  messages: { role: 'system' | 'user'; content: string }[];
  stream: false;
  tools: [];
  tool_choice: 'none';
  response_format: { type: 'json_object' };
  reasoning_effort: 'none';
  max_tokens: 4096 | 8192;
}
export interface GameContractRawReply {
  httpStatus: number;
  responseText: string;
}
type RecordBase = { id: string; sha256: string };
type RecoveryLineage = {
  parentReviewId: string;
  parentRequestSha256: string;
  parentResponseSha256: string;
  parentResultSha256: string;
  recoveryReason: 'known_truncated_output';
  recoveryParserVersion: string;
};
type RequestRecord = RecordBase &
  Partial<RecoveryLineage> & {
    inputSha256: string;
    evidenceSha256: string;
    snapshot: ReturnType<typeof snapshotGameContractReviewEvidence>;
    request: GameContractModelRequest;
    writeRunId: string;
    createdAt: string;
  };
type ResponseRecord = RecordBase &
  Partial<RecoveryLineage> &
  GameContractRawReply & { requestSha256: string; responseSha256: string; receivedAt: string };
type ResultRecord = RecordBase &
  Partial<RecoveryLineage> & {
    requestSha256: string;
    outcome: GameContractReviewOutcome;
    diagnostic?: { code: string; detail: string };
    createdAt: string;
  };
type ParsedRecord = ResultRecord & {
  reviewId: string;
  parserVersion: typeof GAME_CONTRACT_PARSER_VERSION;
  inputSha256: string;
  responseSha256: string;
  originalResultSha256?: string;
};
const flights = new WeakMap<Store, Map<string, Promise<GameContractReviewOutcome>>>();
const sourceKey = (source: GameContractSource) => `${source.kind}:${source.id}:${source.sha256}`;

/** Reference-only provenance assembly. It deliberately has no implementation,
 * Goal outline or declared-rule input. Callers still authenticate original
 * media bytes before using these observations for an independent decision. */
export function snapshotGameReferenceReviewEvidence(
  input: GameReferenceReviewInput,
  store: Pick<Store, 'list'>,
) {
  if (!input.owner || !input.projectId) throw Error('缺少宿主参考范围');
  const refs: GameContractSource[] = [];
  const missing: string[] = [];
  const referenceMediaMetadata: {
    sourceRef: GameContractSource;
    coordinateSpace: 'reported-source-stream';
    rotation: 'not-attested';
    width?: number;
    height?: number;
    durationSeconds?: number;
    hasVideo?: boolean;
    hasAudio?: boolean;
  }[] = [];
  const selected = [...new Set(input.selectedReferenceIds)].sort();
  if (selected.length > 8) throw Error('一次开发契约校核最多8份选定参考；不能静默截断参考事实');
  const evidence = selected.flatMap((id) => {
    const mediaRows = input.references.filter(
      (value) =>
        value.ownerId === input.owner &&
        value.media.id === id &&
        value.media.projectId === input.projectId,
    );
    if (
      mediaRows.length !== 1 ||
      mediaRows[0].media.status !== 'ready' ||
      !sha.safeParse(mediaRows[0].media.sha256).success
    ) {
      missing.push(`选定参考${id}缺少同owner/project的ready资料`);
      return [];
    }
    const media = mediaRows[0].media;
    const referenceSource: GameContractSource = { kind: 'reference', id, sha256: media.sha256 };
    refs.push(referenceSource);
    // These are host-scoped reference records, not facts guessed by the model.
    // Stream dimensions do not attest display rotation or an extracted crop.
    const dimensions = z.object({
      width: z.number().int().positive().max(8192),
      height: z.number().int().positive().max(8192),
    }).safeParse({ width: media.width, height: media.height });
    const duration = z.number().finite().positive().max(86400).safeParse(media.durationSeconds);
    if (dimensions.success || duration.success ||
        typeof media.hasVideo === 'boolean' || typeof media.hasAudio === 'boolean')
      referenceMediaMetadata.push({
        sourceRef: referenceSource, coordinateSpace: 'reported-source-stream', rotation: 'not-attested',
        ...(dimensions.success ? dimensions.data : {}),
        ...(duration.success ? { durationSeconds: duration.data } : {}),
        ...(typeof media.hasVideo === 'boolean' ? { hasVideo: media.hasVideo } : {}),
        ...(typeof media.hasAudio === 'boolean' ? { hasAudio: media.hasAudio } : {}),
      });
    const windows = referenceVisionWindowIntents(store, input.owner, media);
    const analysisIds = [
      ...new Set([
        ...(media.analyses || []).filter((a) => a.purpose === 'vision').map((a) => a.jobId),
        ...windows.map((intent) => intent.jobId!),
      ]),
    ].sort();
    const analyses = analysisIds.flatMap((jobId) => {
      const jobs = input.perceptions.filter(
        (value) =>
          value.ownerId === input.owner &&
          value.job.id === jobId &&
          value.job.projectId === input.projectId,
      );
      if (jobs.length !== 1) return [];
      const job = jobs[0].job,
        result = perceptionResult.safeParse(job.result);
      if (
        job.status !== 'completed' ||
        job.purpose !== 'vision' ||
        job.sourceVersion !== media.sha256 ||
        !sha.safeParse(job.inputSha256).success ||
        !result.success ||
        !result.data.observations.length ||
        !job.inputManifest.length
      )
        return [];
      const manifests = job.inputManifest;
      const window = windows.find((intent) =>
        intent.jobId === job.id && matchesReferenceWindowReceipt(job, intent));
      const overview = (media.analyses || []).some((a) =>
        a.purpose === 'vision' && a.jobId === job.id);
      if (
        (!window && !overview) ||
        new Set(manifests.map((m) => m.id)).size !== manifests.length ||
        (!window && manifests.some((manifest) => {
          const frame = media.frames.find((f) => 'reference-' + f.id === manifest.id);
          return (
            !frame ||
            manifest.kind !== 'image' ||
            !sha.safeParse(manifest.sha256).success ||
            manifest.sha256 !== frame.sha256 ||
            manifest.bytes !== frame.bytes ||
            manifest.seconds !== frame.seconds
          );
        })) ||
        result.data.observations.some(
          (observation) => !manifests.some((m) => m.id === observation.evidenceId),
        )
      )
        return [];
      const resultSha256 = hash(result.data);
      const visionSource: GameContractSource = { kind: 'vision', id: job.id, sha256: resultSha256 };
      const frameSources = manifests.map((m): GameContractSource => ({
        kind: 'frame',
        id: `${media.id}/${window ? `window:${window.id}/` : ''}${m.id}`,
        sha256: m.sha256,
      }));
      refs.push(visionSource, ...frameSources);
      return [
        {
          sourceRef: visionSource,
          inputSha256: job.inputSha256,
          sourceVersion: job.sourceVersion,
          ...(sha.safeParse(job.outputSha256).success
            ? { backendOutputSha256: job.outputSha256 }
            : {}),
          resultSha256,
          ...(window ? {
            window: {
              intentId: window.id,
              sampleSha256: digest(JSON.stringify(window.sample)),
              startSeconds: window.sample.window.startSeconds,
              durationSeconds: window.sample.window.durationSeconds,
              crop: window.sample.window.crop || null,
              samplesOnly: true as const,
              audioAnalyzed: false as const,
            },
          } : {}),
          frames: manifests.map((m, n) => ({
            sourceRef: frameSources[n],
            seconds: m.seconds,
            bytes: m.bytes,
          })),
          result: result.data,
        },
      ];
    });
    const videoAnalyses = snapshotGameContractVideoEvidence(store, input.owner, media, input.perceptions);
    for (const video of videoAnalyses) refs.push(video.sourceRef, video.clip.sourceRef);
    if (!analyses.length && !videoAnalyses.length)
      missing.push(`选定参考${id}缺少已完成且sourceSHA/实际采样帧或视频一致的vision理解结果`);
    const audioAnalyses = snapshotGameContractAudioEvidence(store, input.owner, media, input.perceptions);
    for (const audio of audioAnalyses) refs.push(audio.sourceRef, ...audio.clips.map((clip) => clip.sourceRef));
    return [{ sourceRef: referenceSource, name: media.name, analyses,
      ...(videoAnalyses.length ? { videoAnalyses } : {}),
      ...(audioAnalyses.length ? { audioAnalyses } : {}) }];
  });
  return {
    references: evidence,
    ...(referenceMediaMetadata.length ? { referenceMediaMetadata } : {}),
    availableSources: [...new Map(refs.map((r) => [sourceKey(r), r])).values()],
    missing,
  };
}

/** Keep historical contract-review snapshots and their parser semantics intact. */
export function snapshotGameContractReviewEvidence(
  input: GameContractReviewInput,
  store: Pick<Store, 'list'>,
) {
  if (!input.owner || !input.projectId || !input.sessionId ||
    !input.contract.writeRunId || input.contract.path !== 'docs/game-contract.json')
    throw Error('缺少宿主范围或真实合同写入见证');
  if (input.goal.projectId !== input.projectId || input.goal.sessionId !== input.sessionId ||
    !sha.safeParse(input.goal.contractHash).success)
    throw Error('用户Goal契约范围或hash无效');
  if (Buffer.byteLength(input.contract.text) > 64000 ||
    digest(input.contract.text) !== input.contract.sha256)
    throw Error('开发契约与真实文件SHA不符或超过64KB');
  const contract: unknown = JSON.parse(input.contract.text);
  const refs: GameContractSource[] = [
    { kind: 'goal', id: input.goal.id, sha256: input.goal.contractHash! },
    { kind: 'contract', id: input.contract.path, sha256: input.contract.sha256 },
  ];
  const constraints = (input.goal.userConstraints || []).map((constraint, n) => {
    const source: GameContractSource = {
      kind: 'constraint', id: `${input.goal.id}/constraint/${n}`, sha256: digest(constraint.text),
    };
    refs.push(source);
    return { text: constraint.text, sourceRef: source };
  });
  const reference = snapshotGameReferenceReviewEvidence(input, store);
  const value = {
    protocol,
    goal: {
      id: input.goal.id,
      objective: input.goal.objective,
      contractHash: input.goal.contractHash!,
      userConstraints: constraints,
      acceptanceAnchors: (input.goal.acceptanceAnchors || []).map(({ text, acceptance }) => ({
        text,
        acceptance,
      })),
    },
    engine: input.engine,
    contract: { path: input.contract.path, sha256: input.contract.sha256, json: contract },
    references: reference.references,
    // Keep this additive context separate from the historical observation
    // identity. The complete outbound snapshot still hashes these values.
    ...(reference.referenceMediaMetadata ? { referenceMediaMetadata: reference.referenceMediaMetadata } : {}),
    availableSources: [...new Map([...refs, ...reference.availableSources].map((r) => [sourceKey(r), r])).values()],
    missing: reference.missing,
  };
  if (Buffer.byteLength(canonical(value)) > 240000)
    throw Error('开发契约与参考观察超过校核输入边界；未静默删减关键事实');
  return value;
}

export const gameContractReviewProcessFailureReason =
  '独立校核过程失败，尚未形成有效的合同结论；这是校核回复或传输问题，不能据此改写开发合同、补合同字段或更改用户事实。原请求已保留，禁止自动重提同一校核；等待宿主调和或本地原文重解析，可继续只读证据调查。';
type OutcomeBase = Pick<
  GameContractReviewOutcome,
  | 'goalId'
  | 'goalContractHash'
  | 'contractSha256'
  | 'reviewId'
  | 'evidenceSha256'
  | 'parentReviewId'
  | 'recoveryReason'
>;

export interface ProvisionalGameContractReceipt {
  reviewId: string;
  requestSha256: string;
  responseSha256: string;
  evidenceSha256: string;
  reviewDebt: string;
}
export { provisionalGameContractDebt } from './game-contract-format.ts';

/** Read-only host proof, not verified Goal evidence or approval. It deliberately
 * ignores model-reported metadata unless the original owner-scoped chain agrees. */
export function verifyProvisionalGameContractReview(
  store: Store,
  context: Pick<
    GameContractReviewContext,
    'owner' | 'projectId' | 'sessionId' | 'engine' | 'goal' | 'contract' | 'selectedReferenceIds'
  >,
  review: GameContractReviewOutcome,
): ProvisionalGameContractReceipt | undefined {
  try {
    if (
      review.status !== 'invalid' ||
      review.failureType !== 'protocol' ||
      review.decision !== undefined ||
      review.goalId !== context.goal.id ||
      review.goalContractHash !== context.goal.contractHash ||
      review.contractSha256 !== context.contract.sha256 ||
      ![review.reviewId, review.requestSha256, review.responseSha256, review.evidenceSha256].every(
        (value) => sha.safeParse(value).success,
      )
    )
      return;
    const read = <T extends RecordBase>(kind: (typeof kinds)[number], id: string): T => {
      const value = store.get<T>(kind, id, context.owner);
      if (!value || value.id !== id) throw Error('missing owner-scoped record');
      const { sha256, ...body } = value;
      if (sha256 !== hash(body)) throw Error('record hash');
      return value;
    };
    const scope = (request: RequestRecord) => {
      const view = request.snapshot;
      if (
        !view ||
        view.protocol !== protocol ||
        view.missing?.length !== 0 ||
        request.inputSha256 !== hash(view) ||
        request.evidenceSha256 !== hash(view.references) ||
        view.goal.id !== context.goal.id ||
        view.goal.objective !== context.goal.objective ||
        view.goal.contractHash !== context.goal.contractHash ||
        view.engine !== context.engine ||
        view.contract.path !== context.contract.path ||
        view.contract.sha256 !== context.contract.sha256 ||
        digest(context.contract.text) !== context.contract.sha256 ||
        canonical(view.contract.json) !== canonical(JSON.parse(context.contract.text))
      )
        throw Error('snapshot scope');
      const required: GameContractSource[] = [
        { kind: 'goal', id: context.goal.id, sha256: context.goal.contractHash! },
        { kind: 'contract', id: context.contract.path, sha256: context.contract.sha256 },
      ];
      const constraints = (context.goal.userConstraints || []).map((constraint, n) => {
        const sourceRef: GameContractSource = {
          kind: 'constraint',
          id: `${context.goal.id}/constraint/${n}`,
          sha256: digest(constraint.text),
        };
        required.push(sourceRef);
        return { text: constraint.text, sourceRef };
      });
      if (
        canonical(view.goal.userConstraints) !== canonical(constraints) ||
        canonical(view.goal.acceptanceAnchors) !==
          canonical(
            (context.goal.acceptanceAnchors || []).map(({ text, acceptance }) => ({
              text,
              acceptance,
            })),
          )
      )
        throw Error('canonical user constraints');
      const selected = [...new Set(context.selectedReferenceIds)].sort();
      if (
        !selected.length ||
        !Array.isArray(view.references) ||
        canonical(view.references.map((ref) => ref.sourceRef.id).sort()) !== canonical(selected)
      )
        throw Error('selected reference coverage');
      for (const ref of view.references) {
        if (
          ref.sourceRef.kind !== 'reference' ||
          !sha.safeParse(ref.sourceRef.sha256).success ||
          (!ref.analyses.length && !ref.videoAnalyses?.length)
        )
          throw Error('missing reference understanding');
        required.push(ref.sourceRef);
        for (const analysis of ref.analyses) {
          const result = perceptionResult.parse(analysis.result);
          if (
            analysis.sourceRef.kind !== 'vision' ||
            !sha.safeParse(analysis.inputSha256).success ||
            analysis.sourceVersion !== ref.sourceRef.sha256 ||
            analysis.resultSha256 !== hash(result) ||
            analysis.sourceRef.sha256 !== analysis.resultSha256 ||
            !analysis.frames.length ||
            !result.observations.length
          )
            throw Error('vision provenance');
          required.push(analysis.sourceRef);
          const window = analysis.window;
          const savedWindow = window ? referenceWindowIntentSchema.parse(
            store.get('reference-window-observation-intent', window.intentId, context.owner),
          ) : undefined;
          if (savedWindow && (
            savedWindow.id !== window!.intentId ||
            savedWindow.ownerId !== context.owner ||
            savedWindow.projectId !== context.projectId ||
            savedWindow.referenceId !== ref.sourceRef.id ||
            savedWindow.sourceVersion !== ref.sourceRef.sha256 ||
            savedWindow.jobId !== analysis.sourceRef.id ||
            digest(JSON.stringify(savedWindow.sample)) !== window!.sampleSha256 ||
            canonical(window) !== canonical({
              intentId: savedWindow.id,
              sampleSha256: digest(JSON.stringify(savedWindow.sample)),
              startSeconds: savedWindow.sample.window.startSeconds,
              durationSeconds: savedWindow.sample.window.durationSeconds,
              crop: savedWindow.sample.window.crop || null,
              samplesOnly: true, audioAnalyzed: false,
            }) ||
            savedWindow.sample.frames.length !== analysis.frames.length
          )) throw Error('window provenance');
          const framePrefix = ref.sourceRef.id + '/' +
            (savedWindow ? `window:${savedWindow.id}/` : '');
          const ids = new Set<string>();
          for (const [index, frame] of analysis.frames.entries()) {
            const sample = savedWindow?.sample.frames[index];
            if (
              frame.sourceRef.kind !== 'frame' ||
              !sha.safeParse(frame.sourceRef.sha256).success ||
              !(savedWindow
                ? frame.sourceRef.id === framePrefix + 'reference-motion-' + index &&
                  frame.sourceRef.sha256 === sample!.sha256 &&
                  frame.seconds === sample!.seconds && frame.bytes === sample!.bytes
                : frame.sourceRef.id.startsWith(framePrefix + 'reference-')) ||
              !Number.isFinite(frame.seconds) ||
              frame.seconds < 0 ||
              !Number.isSafeInteger(frame.bytes) ||
              frame.bytes < 1
            )
              throw Error('frame provenance');
            ids.add(frame.sourceRef.id.slice(framePrefix.length));
            required.push(frame.sourceRef);
          }
          if (result.observations.some((observation) => !ids.has(observation.evidenceId)))
            throw Error('missing observation sample');
        }
        for (const audio of ref.audioAnalyses || [])
          required.push(...verifyGameContractAudioEvidence(store, context, ref.sourceRef, audio));
        for (const video of ref.videoAnalyses || [])
          required.push(...verifyGameContractVideoEvidence(store, context, ref.sourceRef, video));
      }
      if (
        canonical(view.availableSources) !==
        canonical([...new Map(required.map((source) => [sourceKey(source), source])).values()])
      )
        throw Error('foreign source registry');
      const user = request.request.messages.findLast((message) => message.role === 'user');
      const { sourceRegistry, ...wireView } = JSON.parse(user?.content || '');
      if (
        canonical(wireView) !== canonical(view) ||
        (sourceRegistry !== undefined &&
          canonical(sourceRegistry) !==
            canonical(gameContractSourceRegistry(view.availableSources))) ||
        request.request.stream !== false ||
        !Array.isArray(request.request.tools) ||
        request.request.tools.length
      )
        throw Error('wire snapshot');
    };
    const responseFor = (request: RequestRecord) => {
      const response = read<ResponseRecord>(kinds[1], request.id);
      if (
        response.requestSha256 !== request.sha256 ||
        response.responseSha256 !== digest(response.responseText) ||
        response.httpStatus !== 200 ||
        Buffer.byteLength(response.responseText) > 1000000
      )
        throw Error('response binding');
      const wire = z
        .object({
          choices: z
            .array(
              z
                .object({
                  finish_reason: z.string(),
                  message: z
                    .object({
                      role: z.literal('assistant'),
                      content: z.string().min(1).max(128000),
                      tool_calls: z.array(z.never()).nullable().optional(),
                      function_call: z.null().optional(),
                    })
                    .passthrough(),
                })
                .passthrough(),
            )
            .length(1),
        })
        .passthrough()
        .parse(JSON.parse(response.responseText));
      return { response, finish: wire.choices[0].finish_reason };
    };
    const resultFor = (request: RequestRecord, response: ResponseRecord) => {
      const result = read<ResultRecord>(kinds[2], request.id),
        value = result.outcome;
      if (
        result.requestSha256 !== request.sha256 ||
        value.requestSha256 !== request.sha256 ||
        value.responseSha256 !== response.responseSha256 ||
        value.reviewId !== request.id ||
        value.goalId !== context.goal.id ||
        value.goalContractHash !== context.goal.contractHash ||
        value.contractSha256 !== context.contract.sha256 ||
        value.evidenceSha256 !== request.evidenceSha256
      )
        throw Error('result binding');
      return result;
    };
    const request = read<RequestRecord>(kinds[0], review.reviewId!);
    if (
      request.parentReviewId !== review.parentReviewId ||
      request.recoveryReason !== review.recoveryReason
    )
      return;
    scope(request);
    const { response, finish } = responseFor(request);
    const original = resultFor(request, response);
    if (
      finish !== 'stop' ||
      original.outcome.status !== 'invalid' ||
      (original.outcome.failureType && original.outcome.failureType !== 'protocol')
    )
      return;
    if (request.parentReviewId) {
      const parent = read<RequestRecord>(kinds[0], request.parentReviewId);
      scope(parent);
      const parentReply = responseFor(parent),
        parentResult = resultFor(parent, parentReply.response);
      if (
        parent.parentReviewId ||
        parent.request.max_tokens >= 8192 ||
        request.request.max_tokens !== 8192 ||
        parentReply.finish !== 'length' ||
        !['invalid', 'unknown'].includes(parentResult.outcome.status)
      )
        throw Error('unknown recovery parent');
      for (const row of [request, response, original])
        if (
          row.parentReviewId !== parent.id ||
          row.parentRequestSha256 !== parent.sha256 ||
          row.parentResponseSha256 !== parentReply.response.responseSha256 ||
          row.parentResultSha256 !== parentResult.sha256 ||
          row.recoveryReason !== 'known_truncated_output' ||
          row.recoveryParserVersion !== request.recoveryParserVersion
        )
          throw Error('recovery chain');
      if (
        request.id !==
          hash({
            parentReviewId: parent.id,
            parentResponseSha256: parentReply.response.responseSha256,
            maxTokens: 8192,
            parserVersion: request.recoveryParserVersion,
          }) ||
        parent.id !==
          hash({
            protocol,
            owner: context.owner,
            project: context.projectId,
            session: context.sessionId,
            goal: context.goal.id,
            goalContractHash: context.goal.contractHash,
            contractSha256: context.contract.sha256,
            evidenceSha256: parent.evidenceSha256,
          })
      )
        throw Error('recovery identity');
    } else if (
      request.id !==
      hash({
        protocol,
        owner: context.owner,
        project: context.projectId,
        session: context.sessionId,
        goal: context.goal.id,
        goalContractHash: context.goal.contractHash,
        contractSha256: context.contract.sha256,
        evidenceSha256: request.evidenceSha256,
      })
    )
      throw Error('review scope identity');
    let authoritative = original;
    if (review.derivationId) {
      const parsed = read<ParsedRecord>(kinds[3], review.derivationId);
      if (
        parsed.reviewId !== request.id ||
        parsed.requestSha256 !== request.sha256 ||
        parsed.responseSha256 !== response.responseSha256 ||
        parsed.originalResultSha256 !== original.sha256 ||
        parsed.inputSha256 !== request.inputSha256 ||
        parsed.parserVersion !== GAME_CONTRACT_PARSER_VERSION ||
        parsed.id !==
          hash({
            parserVersion: GAME_CONTRACT_PARSER_VERSION,
            reviewId: request.id,
            requestSha256: request.sha256,
            responseSha256: response.responseSha256,
            originalResultSha256: original.sha256,
          })
      )
        throw Error('derived chain');
      authoritative = parsed;
    }
    if (
      authoritative.outcome.status !== 'invalid' ||
      authoritative.outcome.failureType !== 'protocol' ||
      authoritative.outcome.decision !== undefined ||
      authoritative.outcome.requestSha256 !== review.requestSha256 ||
      authoritative.outcome.responseSha256 !== review.responseSha256 ||
      authoritative.outcome.evidenceSha256 !== review.evidenceSha256 ||
      request.sha256 !== review.requestSha256 ||
      response.responseSha256 !== review.responseSha256 ||
      request.evidenceSha256 !== review.evidenceSha256
    )
      return;
    // A genuine valid rejection may never be laundered through a forged invalid
    // Outcome. A protocol exception grants baseline work, never semantic proof.
    try {
      parseGameContractReviewReply(response, request.snapshot);
      return;
    } catch (error) {
      if (!(error instanceof GameContractProtocolError)) return;
    }
    return {
      reviewId: request.id,
      requestSha256: request.sha256,
      responseSha256: response.responseSha256,
      evidenceSha256: request.evidenceSha256,
      reviewDebt: provisionalGameContractDebt,
    };
  } catch {
    return undefined;
  }
}

/** Domain consistency QA. It cannot amend user contracts, dispatch children, or complete a Goal. */
export class GameContractReviewService {
  constructor(
    private o: {
      store: Store;
      backend?: string;
      fetch?: typeof globalThis.fetch;
      recoverKnownTruncation?: boolean;
      invoke?: (
        request: Readonly<GameContractModelRequest>,
        signal: AbortSignal,
      ) => Promise<GameContractRawReply>;
      report?: (
        name:
          | 'game_contract.review_request'
          | 'game_contract.review_response'
          | 'game_contract.review_result'
          | 'game_contract.review_wait'
          | 'game_contract.review_recovery'
          | 'game_contract.review_advisory_plan',
        data: Record<string, unknown>,
      ) => void;
    },
  ) {
    o.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_game_contract_review_update BEFORE UPDATE ON records WHEN OLD.kind IN ('${kinds.slice(0, 3).join("','")}') BEGIN SELECT RAISE(ABORT,'immutable game contract review'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_game_contract_review_delete BEFORE DELETE ON records WHEN OLD.kind IN ('${kinds.slice(0, 3).join("','")}') BEGIN SELECT RAISE(ABORT,'immutable game contract review'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_game_contract_parsed_update BEFORE UPDATE ON records WHEN OLD.kind='game-contract-review-parsed' BEGIN SELECT RAISE(ABORT,'immutable parsed game contract review'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_game_contract_parsed_delete BEFORE DELETE ON records WHEN OLD.kind='game-contract-review-parsed' BEGIN SELECT RAISE(ABORT,'immutable parsed game contract review'); END;`);
  }
  review(input: GameContractReviewInput): Promise<GameContractReviewOutcome> {
    input.signal?.throwIfAborted();
    const view = snapshotGameContractReviewEvidence(input, this.o.store);
    const base = {
      goalId: input.goal.id,
      goalContractHash: input.goal.contractHash!,
      contractSha256: input.contract.sha256,
    };
    if (view.missing.length)
      return Promise.resolve({
        ...base,
        status: 'unknown',
        failureType: 'evidence',
        contractRevisionRequired: false,
        reason:
          '校核证据尚不完整，未形成合同结论：' +
          view.missing.join('；') +
          '。先核对选定参考与感知回执，不能把校核缺料当作已确认的合同矛盾。',
      });
    const evidenceSha256 = hash(view.references),
      inputSha256 = hash(view);
    // Keep the original intent identity across parser/prompt upgrades. An old
    // invalid/unknown paid attempt must never become a free automatic resubmit.
    const id = hash({
      protocol,
      owner: input.owner,
      project: input.projectId,
      session: input.sessionId,
      goal: input.goal.id,
      goalContractHash: input.goal.contractHash,
      contractSha256: input.contract.sha256,
      evidenceSha256,
    });
    let active = flights.get(this.o.store);
    if (!active) {
      active = new Map();
      flights.set(this.o.store, active);
    }
    if (active.has(id)) return active.get(id)!;
    const work = this.perform(
      input,
      view,
      { ...base, reviewId: id, evidenceSha256 },
      inputSha256,
    ).finally(() => active!.delete(id));
    active.set(id, work);
    return work;
  }
  /** Host-only local derivation. This never invokes a provider or changes Goal,
   * source files, the original request/reply/result, or an old contract verdict. */
  reparseStored(owner: string, reviewId: string): GameContractReviewOutcome {
    sha.parse(reviewId);
    const request = this.checked<RequestRecord>(kinds[0], reviewId, owner);
    if (!request) throw Error('原始开发契约校核请求不存在或不属于当前owner');
    if (
      request.inputSha256 !== hash(request.snapshot) ||
      request.evidenceSha256 !== hash(request.snapshot.references)
    )
      throw Error('原始校核快照与证据hash不符');
    const base: OutcomeBase = {
      goalId: request.snapshot.goal.id,
      goalContractHash: request.snapshot.goal.contractHash,
      contractSha256: request.snapshot.contract.sha256,
      reviewId,
      evidenceSha256: request.evidenceSha256,
      ...(request.parentReviewId
        ? { parentReviewId: request.parentReviewId, recoveryReason: request.recoveryReason }
        : {}),
    };
    const result = this.checked<ResultRecord>(kinds[2], reviewId, owner);
    if (result) this.assertOutcome(result, request, base);
    const response = this.checked<ResponseRecord>(kinds[1], reviewId, owner);
    if (!response) return this.failure(base, request.sha256, 'unknown', 'transport');
    this.assertResponse(response, request);
    return this.derive(owner, request, response, result, request.snapshot, base);
  }
  private checked<T extends RecordBase>(
    kind: (typeof kinds)[number],
    id: string,
    owner: string,
  ): T | undefined {
    const row = this.o.store.get<T>(kind, id, owner);
    if (row) {
      const { sha256, ...body } = row;
      if (row.id !== id || sha256 !== hash(body))
        throw Error('开发契约校核不可变记录hash或身份不符');
    }
    return row;
  }
  private append<T extends { id: string }>(kind: (typeof kinds)[number], owner: string, body: T) {
    return this.o.store.put(kind, owner, { ...body, sha256: hash(body) });
  }
  private failure(
    base: OutcomeBase,
    requestSha256: string,
    status: 'unknown' | 'invalid',
    failureType: 'transport' | 'protocol' | 'snapshot',
    responseSha256?: string,
  ): GameContractReviewOutcome {
    return {
      ...base,
      requestSha256,
      ...(responseSha256 ? { responseSha256 } : {}),
      status,
      failureType,
      contractRevisionRequired: false,
      parserVersion: GAME_CONTRACT_PARSER_VERSION,
      reason: gameContractReviewProcessFailureReason,
    };
  }
  private presentation(outcome: GameContractReviewOutcome): GameContractReviewOutcome {
    if (outcome.status === 'invalid' || outcome.status === 'unknown')
      return {
        ...outcome,
        reason: gameContractReviewProcessFailureReason,
        failureType:
          outcome.failureType || (outcome.status === 'invalid' ? 'protocol' : 'transport'),
        contractRevisionRequired: false,
        decision: undefined,
      };
    return outcome;
  }
  /** A first model plan can be recorded after a domain review. It is advisory:
   * do not invalidate the unchanged user's contract or buy the same review
   * again. Reuse only a verified terminal verdict of the exact original input;
   * approved user plans, unknown attempts and all other input changes fail shut. */
  private reuseBeforeInitialModelPlan(
    input: GameContractReviewInput,
    view: ReturnType<typeof snapshotGameContractReviewEvidence>,
    base: OutcomeBase,
    inputSha256: string,
    request: RequestRecord,
  ): GameContractReviewOutcome | undefined {
    if (
      request.parentReviewId ||
      !Array.isArray(request.snapshot.goal.acceptanceAnchors) ||
      request.snapshot.goal.acceptanceAnchors.length ||
      !view.goal.acceptanceAnchors.length ||
      request.inputSha256 !== hash(request.snapshot) ||
      request.evidenceSha256 !== hash(request.snapshot.references) ||
      canonical({ ...view, goal: { ...view.goal, acceptanceAnchors: [] } }) !==
        canonical(request.snapshot)
    )
      return;
    const outline = this.o.store.get<{
      id: string;
      goalId: string;
      objective: string;
      anchors: { id: string; text: string; acceptance: string }[];
      provenance: string;
      at: string;
      sha256: string;
    }>('goal-outline', input.goal.id, input.owner);
    if (!outline) return;
    const { sha256: outlineSha256, ...body } = outline;
    if (
      !sha.safeParse(outlineSha256).success ||
      outlineSha256 !== goalDigest(body) ||
      input.goal.outlineHash !== outlineSha256 ||
      outline.id !== input.goal.id ||
      outline.goalId !== input.goal.id ||
      outline.objective !== input.goal.objective ||
      outline.provenance !== 'initial-model-plan' ||
      !Number.isFinite(Date.parse(request.createdAt)) ||
      !Number.isFinite(Date.parse(outline.at)) ||
      Date.parse(outline.at) < Date.parse(request.createdAt) ||
      !Array.isArray(outline.anchors) ||
      !outline.anchors.length ||
      outline.anchors.some(
        (anchor) =>
          !anchor ||
          typeof anchor.id !== 'string' ||
          !anchor.id ||
          typeof anchor.text !== 'string' ||
          !anchor.text ||
          typeof anchor.acceptance !== 'string' ||
          !anchor.acceptance,
      ) ||
      canonical(outline.anchors) !== canonical(input.goal.acceptanceAnchors) ||
      canonical(outline.anchors.map(({ text, acceptance }) => ({ text, acceptance }))) !==
        canonical(view.goal.acceptanceAnchors)
    )
      return;
    const response = this.checked<ResponseRecord>(kinds[1], request.id, input.owner);
    const result = this.checked<ResultRecord>(kinds[2], request.id, input.owner);
    if (!response || !result || !['approved', 'rejected'].includes(result.outcome.status)) return;
    this.assertResponse(response, request);
    this.assertOutcome(result, request, base);
    if (result.outcome.responseSha256 !== response.responseSha256)
      throw Error('校核批准/拒绝缺少匹配的完整原回复');
    const parsed = parseGameContractReviewReply(response, request.snapshot);
    if (
      canonical(parsed.decision) !== canonical(result.outcome.decision) ||
      (parsed.decision.decision === 'approve') !== (result.outcome.status === 'approved')
    )
      throw Error('校核缓存与严格原回复解析不一致');
    const unreviewedAdvisoryPlan = {
      outlineSha256,
      reviewedInputSha256: request.inputSha256,
      currentInputSha256: inputSha256,
      provenance: 'initial-model-plan' as const,
    };
    this.o.report?.('game_contract.review_advisory_plan', {
      ...base,
      requestSha256: request.sha256,
      responseSha256: response.responseSha256,
      status: result.outcome.status,
      unreviewedAdvisoryPlan,
      reusedOriginalVerdict: true,
      providerInvoked: false,
    });
    return { ...this.presentation(result.outcome), unreviewedAdvisoryPlan };
  }
  private assertResponse(response: ResponseRecord, request: RequestRecord) {
    if (
      response.requestSha256 !== request.sha256 ||
      response.responseSha256 !== digest(response.responseText)
    )
      throw Error('原始校核回复与请求或hash不符');
  }
  private assertOutcome(result: ResultRecord, request: RequestRecord, base: OutcomeBase) {
    if (
      result.requestSha256 !== request.sha256 ||
      result.outcome.reviewId !== base.reviewId ||
      result.outcome.requestSha256 !== request.sha256 ||
      result.outcome.goalId !== base.goalId ||
      result.outcome.goalContractHash !== base.goalContractHash ||
      result.outcome.contractSha256 !== base.contractSha256 ||
      result.outcome.evidenceSha256 !== base.evidenceSha256 ||
      result.outcome.parentReviewId !== base.parentReviewId ||
      result.outcome.recoveryReason !== base.recoveryReason
    )
      throw Error('开发契约结果未绑定原始请求或当前证据');
  }
  private interpret(
    request: RequestRecord,
    response: ResponseRecord,
    view: ReturnType<typeof snapshotGameContractReviewEvidence>,
    base: OutcomeBase,
  ): { outcome: GameContractReviewOutcome; diagnostic?: { code: string; detail: string } } {
    try {
      const parsed = parseGameContractReviewReply(response, view),
        decision = parsed.decision;
      return {
        outcome: {
          ...base,
          requestSha256: request.sha256,
          responseSha256: response.responseSha256,
          status: decision.decision === 'approve' ? 'approved' : 'rejected',
          reason: decision.summary,
          decision,
          parserVersion: parsed.parserVersion,
          normalizationNotes: parsed.normalizationNotes,
          contractRevisionRequired:
            decision.decision === 'reject' && decision.contradictions.length > 0,
        },
      };
    } catch (error) {
      return {
        outcome: this.failure(base, request.sha256, 'invalid', 'protocol', response.responseSha256),
        diagnostic: {
          code: error instanceof GameContractProtocolError ? error.code : 'PARSER_FAILURE',
          detail: (error instanceof Error ? error.message : '校核原回复解析失败').slice(0, 12000),
        },
      };
    }
  }
  private derive(
    owner: string,
    request: RequestRecord,
    response: ResponseRecord,
    original: ResultRecord | undefined,
    view: ReturnType<typeof snapshotGameContractReviewEvidence>,
    base: OutcomeBase,
  ) {
    const id = hash({
      parserVersion: GAME_CONTRACT_PARSER_VERSION,
      reviewId: request.id,
      requestSha256: request.sha256,
      responseSha256: response.responseSha256,
      originalResultSha256: original?.sha256 || null,
    });
    const parsed = this.interpret(request, response, view, base);
    const outcome: GameContractReviewOutcome = { ...parsed.outcome, derivationId: id };
    let result = this.checked<ParsedRecord>(kinds[3], id, owner),
      created = false;
    if (!result) {
      this.o.store.db.exec('BEGIN IMMEDIATE');
      try {
        result = this.checked<ParsedRecord>(kinds[3], id, owner);
        if (!result) {
          result = this.append(kinds[3], owner, {
            id,
            reviewId: request.id,
            parserVersion: GAME_CONTRACT_PARSER_VERSION as typeof GAME_CONTRACT_PARSER_VERSION,
            inputSha256: request.inputSha256,
            requestSha256: request.sha256,
            responseSha256: response.responseSha256,
            ...(original ? { originalResultSha256: original.sha256 } : {}),
            ...parsed,
            outcome,
            createdAt: new Date().toISOString(),
          });
          created = true;
        }
        this.o.store.db.exec('COMMIT');
      } catch (error) {
        this.o.store.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (!result) throw Error('派生校核结果未保存');
    if (
      result.parserVersion !== GAME_CONTRACT_PARSER_VERSION ||
      result.requestSha256 !== request.sha256 ||
      result.responseSha256 !== response.responseSha256 ||
      result.inputSha256 !== request.inputSha256 ||
      result.originalResultSha256 !== original?.sha256 ||
      canonical(result.outcome) !== canonical(outcome)
    )
      throw Error('派生校核结果与原始请求、回复或本地解析不符');
    if (created)
      this.o.report?.('game_contract.review_result', {
        ...outcome,
        derived: true,
        ...(parsed.diagnostic ? { processFailureCode: parsed.diagnostic.code } : {}),
      });
    return result.outcome;
  }
  private assertLineage(record: Partial<RecoveryLineage>, expected: RecoveryLineage) {
    for (const key of [
      'parentReviewId',
      'parentRequestSha256',
      'parentResponseSha256',
      'parentResultSha256',
      'recoveryReason',
      'recoveryParserVersion',
    ] as const)
      if (record[key] !== expected[key])
        throw Error('修复校核与已核实的原始截断链不符，未提交新请求');
  }
  private knownTruncationRecovery(
    owner: string,
    request: RequestRecord,
    response: ResponseRecord | undefined,
    result: ResultRecord | undefined,
    inputSha256: string,
  ) {
    if (
      !this.o.recoverKnownTruncation ||
      request.parentReviewId ||
      !response ||
      !result ||
      !['invalid', 'unknown'].includes(result.outcome.status) ||
      response.httpStatus !== 200 ||
      !Number.isInteger(request.request.max_tokens) ||
      request.request.max_tokens < 1 ||
      request.request.max_tokens >= 8192
    )
      return undefined;
    // A received, whole HTTP envelope is a known failure, not a network-unknown
    // resubmission. The old inner content stays truncated and is never completed.
    let envelope: { choices: { finish_reason: string }[] };
    try {
      if (Buffer.byteLength(response.responseText) > 1000000) return undefined;
      envelope = z
        .object({
          choices: z
            .array(
              z
                .object({
                  finish_reason: z.string(),
                  message: z
                    .object({
                      role: z.literal('assistant'),
                      content: z.string().min(1).max(128000),
                      tool_calls: z.array(z.never()).nullable().optional(),
                      function_call: z.null().optional(),
                    })
                    .passthrough(),
                })
                .passthrough(),
            )
            .length(1),
        })
        .passthrough()
        .parse(JSON.parse(response.responseText));
    } catch {
      return undefined;
    }
    if (envelope.choices[0].finish_reason !== 'length') return undefined;
    if (
      request.inputSha256 !== inputSha256 ||
      hash(request.snapshot) !== inputSha256 ||
      request.evidenceSha256 !== hash(request.snapshot.references) ||
      result.outcome.requestSha256 !== request.sha256 ||
      result.outcome.responseSha256 !== response.responseSha256
    )
      throw Error('原始截断的快照、来源或结果链不一致，未提交修复校核');
    let wireSnapshot: unknown;
    try {
      const user = request.request.messages.findLast((message) => message.role === 'user');
      wireSnapshot = JSON.parse(user?.content || '');
      if (wireSnapshot && typeof wireSnapshot === 'object' && !Array.isArray(wireSnapshot)) {
        const { sourceRegistry, ...body } = wireSnapshot as Record<string, unknown>;
        if (
          sourceRegistry !== undefined &&
          canonical(sourceRegistry) !==
            canonical(gameContractSourceRegistry(request.snapshot.availableSources))
        )
          throw Error('source registry');
        wireSnapshot = body;
      }
    } catch {
      throw Error('原截断请求未绑定相同的完整源数据，未提交修复校核');
    }
    if (
      canonical(wireSnapshot) !== canonical(request.snapshot) ||
      request.request.stream !== false ||
      request.request.model !== 'doubao' ||
      !Array.isArray(request.request.tools) ||
      request.request.tools.length
    )
      throw Error('原截断请求的源数据或无工具边界不符，未提交修复校核');
    let lineage: RecoveryLineage = {
      parentReviewId: request.id,
      parentRequestSha256: request.sha256,
      parentResponseSha256: response.responseSha256,
      parentResultSha256: result.sha256,
      recoveryReason: 'known_truncated_output',
      recoveryParserVersion: GAME_CONTRACT_PARSER_VERSION,
    };
    // One repair per original response, including across future parser upgrades.
    // An old repair's unknown result cannot be evaded by changing its identity.
    const children = this.o.store
      .list<RequestRecord>(kinds[0], owner)
      .filter((row) => row.parentReviewId === request.id);
    if (children.length > 1) throw Error('同一截断原请求存在多条修复链，需核对原记录，未再次提交');
    if (children.length) {
      const child = this.checked<RequestRecord>(kinds[0], children[0].id, owner)!;
      if (
        typeof child.recoveryParserVersion !== 'string' ||
        !child.recoveryParserVersion ||
        child.request.max_tokens !== 8192 ||
        child.inputSha256 !== inputSha256 ||
        child.evidenceSha256 !== request.evidenceSha256 ||
        hash(child.snapshot) !== inputSha256
      )
        throw Error('既有修复请求的预算或来源不符，未重新提交');
      lineage = { ...lineage, recoveryParserVersion: child.recoveryParserVersion };
      this.assertLineage(child, lineage);
      const expected = hash({
        parentReviewId: request.id,
        parentResponseSha256: response.responseSha256,
        maxTokens: 8192,
        parserVersion: lineage.recoveryParserVersion,
      });
      if (child.id !== expected) throw Error('既有修复请求身份不符，未重新提交');
      return { id: child.id, lineage };
    }
    return {
      id: hash({
        parentReviewId: request.id,
        parentResponseSha256: response.responseSha256,
        maxTokens: 8192,
        parserVersion: lineage.recoveryParserVersion,
      }),
      lineage,
    };
  }
  private async perform(
    input: GameContractReviewInput,
    view: ReturnType<typeof snapshotGameContractReviewEvidence>,
    base: OutcomeBase,
    inputSha256: string,
    recovery?: RecoveryLineage,
  ): Promise<GameContractReviewOutcome> {
    const id = base.reviewId!,
      store = this.o.store;
    let request = this.checked<RequestRecord>(kinds[0], id, input.owner),
      claimed = false;
    if (!request) {
      const wire: GameContractModelRequest = {
        model: 'doubao',
        messages: [
          { role: 'system', content: gameContractReviewGuidance(view.availableSources) },
          {
            role: 'user',
            content: canonical({
              ...view,
              sourceRegistry: gameContractSourceRegistry(view.availableSources),
            }),
          },
        ],
        stream: false,
        tools: [],
        tool_choice: 'none',
        response_format: { type: 'json_object' },
        reasoning_effort: 'none',
        max_tokens: 8192,
      };
      store.db.exec('BEGIN IMMEDIATE');
      try {
        request = this.checked<RequestRecord>(kinds[0], id, input.owner);
        if (!request) {
          request = this.append(kinds[0], input.owner, {
            id,
            inputSha256,
            evidenceSha256: base.evidenceSha256!,
            snapshot: view,
            request: wire,
            writeRunId: input.contract.writeRunId,
            ...(recovery || {}),
            createdAt: new Date().toISOString(),
          });
          claimed = true;
        }
        store.db.exec('COMMIT');
      } catch (error) {
        store.db.exec('ROLLBACK');
        throw error;
      }
    }
    if (request.inputSha256 !== inputSha256 &&
        !recovery && request.snapshot.referenceMediaMetadata === undefined &&
        view.referenceMediaMetadata?.length) {
      // Metadata introduced by a host upgrade cannot buy the old review again
      // or silently rewrite its input. Reparse only the original stored reply;
      // missing/invalid replies remain missing/invalid, with no recovery call.
      const withoutMetadata = { ...view, referenceMediaMetadata: undefined };
      const original = canonical(withoutMetadata) === canonical(request.snapshot)
        ? this.reparseStored(input.owner, request.id)
        : this.reuseBeforeInitialModelPlan(input, withoutMetadata, base, hash(withoutMetadata), request);
      if (original) return { ...original, unreviewedReferenceMetadata: {
          reviewedInputSha256: request.inputSha256, currentInputSha256: inputSha256,
          metadataSha256: hash(view.referenceMediaMetadata),
          note: '本次新增原片流尺寸/时长未包含在原校核请求中；保留原结论及欠项，未重发模型请求，不能称为已校核这些元数据。',
        } };
    }
    if (request.inputSha256 !== inputSha256)
      return (
        (!recovery && this.reuseBeforeInitialModelPlan(input, view, base, inputSha256, request)) ||
        this.failure(base, request.sha256, 'invalid', 'snapshot')
      );
    if (recovery) this.assertLineage(request, recovery);
    else if (request.parentReviewId) throw Error('原始校核身份不能借用修复请求');
    let response = this.checked<ResponseRecord>(kinds[1], id, input.owner);
    if (response) {
      this.assertResponse(response, request);
      if (recovery) this.assertLineage(response, recovery);
    }
    const persisted = this.checked<ResultRecord>(kinds[2], id, input.owner);
    if (persisted) {
      this.assertOutcome(persisted, request, base);
      if (recovery) this.assertLineage(persisted, recovery);
      if (!recovery) {
        const repair = this.knownTruncationRecovery(
          input.owner,
          request,
          response,
          persisted,
          inputSha256,
        );
        if (repair)
          return this.perform(
            input,
            view,
            {
              ...base,
              reviewId: repair.id,
              parentReviewId: request.id,
              recoveryReason: repair.lineage.recoveryReason,
            },
            inputSha256,
            repair.lineage,
          );
      }
      if (
        response &&
        ['invalid', 'unknown'].includes(persisted.outcome.status) &&
        persisted.outcome.parserVersion !== GAME_CONTRACT_PARSER_VERSION
      )
        return this.derive(input.owner, request, response, persisted, view, base);
      if (['approved', 'rejected'].includes(persisted.outcome.status)) {
        if (!response || persisted.outcome.responseSha256 !== response.responseSha256)
          throw Error('校核批准/拒绝缺少匹配的完整原回复');
        const parsed = parseGameContractReviewReply(response, view);
        if (
          canonical(parsed.decision) !== canonical(persisted.outcome.decision) ||
          (parsed.decision.decision === 'approve') !== (persisted.outcome.status === 'approved')
        )
          throw Error('校核缓存与严格原回复解析不一致');
      }
      return this.presentation(persisted.outcome);
    }
    if (!response && !claimed) return this.failure(base, request.sha256, 'unknown', 'transport');
    if (!response) {
      this.o.report?.('game_contract.review_request', {
        ...base,
        requestSha256: request.sha256,
        inputSha256,
        ...(recovery || {}),
        requestBudget: {
          maxOutputTokens: request.request.max_tokens,
          callKind: recovery ? 'known_truncation_recovery' : 'initial',
        },
      });
      if (recovery)
        this.o.report?.('game_contract.review_recovery', {
          ...base,
          ...recovery,
          requestSha256: request.sha256,
          submission: 'claimed',
          requestBudget: { maxOutputTokens: 8192, maxAdditionalModelRequests: 1 },
        });
      try {
        const signal = AbortSignal.any([
          ...(input.signal ? [input.signal] : []),
          AbortSignal.timeout(120000),
        ]);
        signal.throwIfAborted();
        const raw = this.o.invoke
          ? await this.o.invoke(structuredClone(request.request), signal)
          : await this.invoke(input, request.request, signal, base);
        if (!Number.isInteger(raw.httpStatus) || typeof raw.responseText !== 'string')
          throw Error('校核调用未返回完整原回复');
        response = this.append(kinds[1], input.owner, {
          id,
          requestSha256: request.sha256,
          httpStatus: raw.httpStatus,
          responseText: raw.responseText,
          responseSha256: digest(raw.responseText),
          receivedAt: new Date().toISOString(),
          ...(recovery || {}),
        });
        this.o.report?.('game_contract.review_response', {
          ...base,
          requestSha256: request.sha256,
          responseSha256: response.responseSha256,
          httpStatus: response.httpStatus,
        });
      } catch {
        const outcome = this.failure(base, request.sha256, 'unknown', 'transport');
        this.append(kinds[2], input.owner, {
          id,
          requestSha256: request.sha256,
          outcome,
          createdAt: new Date().toISOString(),
          ...(recovery || {}),
        });
        this.o.report?.('game_contract.review_result', { ...outcome });
        return outcome;
      }
    }
    this.assertResponse(response, request);
    const parsed = this.interpret(request, response, view, base);
    this.append(kinds[2], input.owner, {
      id,
      requestSha256: request.sha256,
      ...parsed,
      createdAt: new Date().toISOString(),
      ...(recovery || {}),
    });
    this.o.report?.('game_contract.review_result', {
      ...parsed.outcome,
      ...(parsed.diagnostic ? { processFailureCode: parsed.diagnostic.code } : {}),
    });
    return parsed.outcome;
  }
  private async invoke(
    input: GameContractReviewInput,
    request: GameContractModelRequest,
    signal: AbortSignal,
    base: OutcomeBase,
  ): Promise<GameContractRawReply> {
    if (!this.o.backend || !input.token) throw Error('开发契约校核缺少经过鉴权的模型网关');
    const endpoint = this.o.backend.replace(/\/$/, '') + '/api/v1/chat/completions';
    const response = await gatewayFetch({
      backend: this.o.backend,
      signal,
      fetch: this.o.fetch,
      onWait: (receipt) => this.o.report?.('game_contract.review_wait', { ...base, ...receipt }),
    })(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${input.token}`,
        'content-type': 'application/json',
        'x-lightmao-agent-role': 'review',
        'x-lightmao-trace-id': input.parentRunId,
        'x-lightmao-session-id': input.sessionId,
        'x-lightmao-span-id': base.reviewId!,
      },
      signal,
      body: JSON.stringify(request),
      redirect: 'error',
    });
    return { httpStatus: response.status, responseText: await response.text() };
  }
}
