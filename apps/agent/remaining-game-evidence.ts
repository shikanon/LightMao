import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import {
  perceptionResult,
  visualCriteria,
  type PerceptionJob,
  type ReferenceMedia,
} from '../../packages/shared/perception.ts';
import type { GameRemainingWorkEvidence } from './game-collaboration-orchestrator.ts';
import type { GoalQualityAttestation } from '../../packages/shared/goal-quality.ts';
import { attestVerifiedGoalQualityAssessment, goalQualityBindings } from './goal-quality.ts';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const imageId = z
  .string()
  .regex(/^(reference|actual)-[\w-]+$/)
  .max(80);
const image = z
  .object({
    sha256: sha,
    bytes: z.number().int().positive(),
    mime: z.enum(['image/png', 'image/jpeg']),
  })
  .strip();
const provenance = z
  .object({
    id: imageId,
    seconds: z.number().finite().nonnegative(),
    version: z.literal('perception-image-transport-v1'),
    original: image,
    encoded: image.extend({ bytes: z.number().int().positive().max(768000) }),
    method: z.enum([
      'original',
      'jpeg-reencode',
      'jpeg-downsample',
      'png-reencode',
      'png-downsample',
    ]),
    alpha: z.enum(['unchanged', 'opaque-decoded', 'preserved']),
  })
  .strip();
const coverage = z
  .array(z.object({ id: imageId, seconds: z.number().finite().nonnegative() }).strip())
  .min(2)
  .max(12);
const frame = z
  .object({
    id: z.string(),
    seconds: z.number().finite().nonnegative(),
    sha256: sha,
    bytes: z.number().int().positive(),
  })
  .strip();
const referenceSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    status: z.literal('ready'),
    sha256: sha,
    frames: z.array(frame).min(1),
  })
  .strip();
const playtestSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    sessionId: z.string(),
    runId: z.string(),
    sourceSha256: sha,
    status: z.enum(['passed', 'failed']),
    startedAt: z.iso.datetime({ offset: true }),
    endedAt: z.iso.datetime({ offset: true }),
    captures: z.array(frame).optional(),
    screenshotSha256: sha.optional(),
    finalCaptureSeconds: z.number().finite().nonnegative().optional(),
  })
  .strip();
const intentSchema = z
  .object({
    id: z.string(),
    sessionId: z.string(),
    coverage,
    imageProvenance: z.array(provenance).min(2).max(12),
  })
  .strip();
const assessmentSchema = z
  .object({
    id: z.string().min(1).max(180),
    jobId: z.uuid(),
    projectId: z.string(),
    referenceId: z.string(),
    playtestId: z.string(),
    sourceSha256: sha,
    referenceSha256: sha,
    coverage,
    imageProvenance: z.array(provenance).min(2).max(12),
    samplingVersion: z.string().regex(/^game-visual-v\d+$/),
    createdAt: z.iso.datetime({ offset: true }),
  })
  .strip();
const scoreSchema = z
  .object({
    id: z.uuid(),
    requestId: z.string(),
    projectId: z.string(),
    sessionId: z.string(),
    runId: z.string(),
    purpose: z.literal('score'),
    status: z.literal('completed'),
    sourceVersion: sha,
    referenceVersion: sha,
    outputSha256: sha,
    visualScore: z.number().int().min(0).max(100),
    rubricVersion: z.string().regex(/^game-visual-v\d+$/),
    result: perceptionResult,
    inputManifest: z
      .array(
        z
          .object({
            id: imageId,
            kind: z.literal('image'),
            sha256: sha,
            bytes: z.number().int().positive().max(768000),
            seconds: z.number().finite().nonnegative(),
          })
          .strip(),
      )
      .min(2)
      .max(12),
  })
  .strip();

export interface RemainingGameEvidenceOptions {
  store: Pick<Store, 'get' | 'list'>;
  owner: string;
  goal: Readonly<AgentGoal>;
  projectId: string;
  sessionId: string;
  currentSourceSha256: string;
  /** Historical lookup SHA is diagnostic only: never return dispatch evidence.
   * Callers must separately pass the actual current SHA to the quality view. */
  sourceMode?: 'current' | 'historical-diagnostic';
  referenceSources: readonly { id: string; sha256: string }[];
  /** Legacy caller metadata. Reading an existing authenticated assessment does
   * not require settling unrelated operations, and never settles their fees or
   * authorizes replay/dispatch/completion. Effect boundaries check separately. */
  externalStateConfirmed?: boolean;
  /** Authenticated owner-scoped GET for an existing ID only. Never submit/revalidate here. */
  getPerception: (id: string) => Promise<PerceptionJob>;
  /** Optional diagnostic side channel, including scores above the threshold.
   * Receives only a host-verified receipt; it never authorizes completion. */
  onVerifiedAssessment?: (attestation: GoalQualityAttestation) => void | Promise<void>;
  signal?: AbortSignal;
}

/** Read existing, bound low-score evidence. The caller later snapshots source
 * again before dispatch; none of these observations authorizes completion. */
export async function loadRemainingGameEvidence(
  o: RemainingGameEvidenceOptions,
): Promise<GameRemainingWorkEvidence | undefined> {
  o.signal?.throwIfAborted();
  const { goal, store, owner } = o;
  const threshold = goal.visualMinScore ?? 70;
  if (
    goal.status !== 'active' ||
    goal.projectId !== o.projectId ||
    goal.sessionId !== o.sessionId ||
    !sha.safeParse(goal.contractHash).success ||
    !sha.safeParse(o.currentSourceSha256).success ||
    !Number.isInteger(threshold) ||
    threshold <= 0 ||
    threshold > 100 ||
    (o.sourceMode !== undefined && !['current', 'historical-diagnostic'].includes(o.sourceMode)) ||
    ['unknown', 'exhausted'].includes(goal.creditState?.status || '')
  )
    return;
  const currentGoal = () => {
    const current = store
      .list<AgentGoal>('agent-goal', owner)
      .findLast((g) => g.sessionId === o.sessionId);
    return (
      current?.id === goal.id &&
      current.status === 'active' &&
      current.projectId === o.projectId &&
      current.contractHash === goal.contractHash &&
      (current.visualMinScore ?? 70) === threshold &&
      !['unknown', 'exhausted'].includes(current.creditState?.status || '')
    );
  };
  const roleRun = (id: string | undefined) => {
    if (!id) return false;
    const run = store.get<Run>('run', id, owner);
    if (run?.goalId === goal.id && run.projectId === o.projectId && run.sessionId === o.sessionId)
      return true;
    const task = store.get<SubAgentTask>('subagent-task', id, owner);
    const parent = task && store.get<Run>('run', task.parentRunId, owner);
    return (
      !!task &&
      task.projectId === o.projectId &&
      task.sessionId === o.sessionId &&
      task.goalBinding?.goalId === goal.id &&
      task.goalBinding.contractHash === goal.contractHash &&
      parent?.goalId === goal.id &&
      parent.projectId === o.projectId &&
      parent.sessionId === o.sessionId
    );
  };
  if (
    !currentGoal() ||
    !o.referenceSources.length ||
    new Set(o.referenceSources.map((r) => r.id)).size !== o.referenceSources.length
  )
    return;
  const candidates = store
    .list<unknown>('visual-assessment', owner)
    .flatMap((value) => {
      const parsed = assessmentSchema.safeParse(value);
      return parsed.success ? [parsed.data] : [];
    })
    .filter((a) => a.projectId === o.projectId && a.sourceSha256 === o.currentSourceSha256)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const queried = new Set<string>();
  const resolvedReferences = new Set<string>();
  for (const assessment of candidates) {
    o.signal?.throwIfAborted();
    if (resolvedReferences.has(assessment.referenceId)) continue;
    const selected = o.referenceSources.find(
      (r) => r.id === assessment.referenceId && r.sha256 === assessment.referenceSha256,
    );
    const referenceRecord =
      selected && store.get<ReferenceMedia>('reference-media', selected.id, owner);
    const playtestRecord = store.get<PlaytestJob>('playtest', assessment.playtestId, owner);
    const intentRecord = store.get('visual-assessment-intent', assessment.id, owner);
    const referenceParsed = referenceSchema.safeParse(referenceRecord),
      playtestParsed = playtestSchema.safeParse(playtestRecord),
      intentParsed = intentSchema.safeParse(intentRecord);
    if (!referenceParsed.success || !playtestParsed.success || !intentParsed.success) continue;
    const reference = referenceParsed.data,
      playtest = playtestParsed.data,
      intent = intentParsed.data;
    if (
      !selected ||
      !reference ||
      reference.projectId !== o.projectId ||
      reference.status !== 'ready' ||
      reference.sha256 !== selected.sha256 ||
      !playtest ||
      playtest.projectId !== o.projectId ||
      playtest.sessionId !== o.sessionId ||
      !['passed', 'failed'].includes(playtest.status) ||
      !playtest.endedAt ||
      !Number.isFinite(Date.parse(playtest.endedAt)) ||
      playtest.sourceSha256 !== o.currentSourceSha256 ||
      !roleRun(playtest.runId) ||
      !intent ||
      intent.id !== assessment.id ||
      intent.sessionId !== o.sessionId ||
      hash(intent.coverage) !== hash(assessment.coverage) ||
      hash(intent.imageProvenance) !== hash(assessment.imageProvenance) ||
      assessment.id !==
        'visual:' +
          assessment.samplingVersion +
          ':' +
          createHash('sha256')
            .update(reference.sha256 + ':' + o.currentSourceSha256 + ':' + playtest.id)
            .digest('hex')
    )
      continue;
    const images = new Map(assessment.imageProvenance.map((p) => [p.id, p]));
    if (
      images.size !== assessment.imageProvenance.length ||
      new Set(assessment.coverage.map((c) => c.id)).size !== assessment.coverage.length ||
      assessment.coverage.length !== images.size ||
      assessment.coverage.some((c) => images.get(c.id)?.seconds !== c.seconds) ||
      assessment.imageProvenance.some((p) => {
        if (
          p.method === 'original' &&
          (p.original.sha256 !== p.encoded.sha256 ||
            p.original.bytes !== p.encoded.bytes ||
            p.original.mime !== p.encoded.mime)
        )
          return true;
        if (p.id.startsWith('reference-')) {
          const frame = reference.frames.find((f) => 'reference-' + f.id === p.id);
          return (
            !frame ||
            frame.sha256 !== p.original.sha256 ||
            frame.bytes !== p.original.bytes ||
            frame.seconds !== p.seconds
          );
        }
        if (p.id === 'actual-final')
          return (
            !playtest.screenshotSha256 ||
            playtest.screenshotSha256 !== p.original.sha256 ||
            (playtest.finalCaptureSeconds !== undefined &&
              playtest.finalCaptureSeconds !== p.seconds)
          );
        const capture = playtest.captures?.find((c) => 'actual-' + c.id === p.id);
        return (
          !capture ||
          capture.sha256 !== p.original.sha256 ||
          capture.bytes !== p.original.bytes ||
          capture.seconds !== p.seconds
        );
      }) ||
      !assessment.imageProvenance.some((p) => p.id.startsWith('actual-')) ||
      !assessment.imageProvenance.some((p) => p.id.startsWith('reference-'))
    )
      continue;
    if (queried.has(assessment.jobId)) continue;
    queried.add(assessment.jobId);
    const localBinding = hash({
      reference: referenceRecord,
      playtest: playtestRecord,
      assessment: store.get('visual-assessment', assessment.id, owner),
      intent: intentRecord,
    });
    let parsed: z.infer<typeof scoreSchema>;
    let verifiedModel: string | undefined;
    try {
      const received = await o.getPerception(assessment.jobId);
      const job = scoreSchema.safeParse(received);
      o.signal?.throwIfAborted();
      if (!job.success) continue;
      parsed = job.data;
      if (
        typeof received.model === 'string' &&
        received.model.length > 0 &&
        received.model.length <= 200 &&
        !/[\u0000-\u001f\u007f]/u.test(received.model)
      )
        verifiedModel = received.model;
    } catch {
      o.signal?.throwIfAborted();
      continue;
    }
    if (
      !currentGoal() ||
      !roleRun(parsed.runId) ||
      localBinding !==
        hash({
          reference: store.get('reference-media', reference.id, owner),
          playtest: store.get('playtest', playtest.id, owner),
          assessment: store.get('visual-assessment', assessment.id, owner),
          intent: store.get('visual-assessment-intent', assessment.id, owner),
        }) ||
      parsed.id !== assessment.jobId ||
      parsed.requestId !== assessment.id ||
      parsed.projectId !== o.projectId ||
      parsed.sessionId !== o.sessionId ||
      parsed.sourceVersion !== o.currentSourceSha256 ||
      parsed.referenceVersion !== reference.sha256 ||
      parsed.inputManifest.length !== images.size ||
      new Set(parsed.inputManifest.map((f) => f.id)).size !== images.size ||
      parsed.inputManifest.reduce((n, f) => n + f.bytes, 0) > 4 * 1024 * 1024 ||
      parsed.inputManifest.some((f) => {
        const p = images.get(f.id);
        return (
          !p ||
          f.sha256 !== p.encoded.sha256 ||
          f.bytes !== p.encoded.bytes ||
          f.seconds !== p.seconds
        );
      })
    )
      continue;
    const scores = parsed.result.scores || [],
      ids = new Set(parsed.inputManifest.map((f) => f.id));
    if (
      scores.length !== 4 ||
      new Set(scores.map((s) => s.criterion)).size !== 4 ||
      scores.some(
        (s) =>
          !s.evidenceIds.some((id) => id.startsWith('actual-')) ||
          s.evidenceIds.some((id) => !ids.has(id)),
      ) ||
      parsed.result.observations.some((v) => !ids.has(v.evidenceId)) ||
      Math.round(
        visualCriteria.reduce(
          (n, c) => n + c.weight * scores.find((s) => s.criterion === c.id)!.score,
          0,
        ) / 100,
      ) !== parsed.visualScore
    )
      continue;
    const evidence: GameRemainingWorkEvidence = {
      version: 1,
      projectId: o.projectId,
      sessionId: o.sessionId,
      goalId: goal.id,
      goalContractHash: goal.contractHash!,
      assessmentId: parsed.id,
      playtestId: playtest.id,
      sourceSha256: o.currentSourceSha256,
      referenceSources: [{ id: reference.id, sha256: reference.sha256 }],
      resultSha256: hash(parsed.result),
      originalOutputSha256: parsed.outputSha256,
      inputImages: parsed.inputManifest
        .map((f) => ({
          id: f.id,
          sha256: f.sha256,
          kind: f.id.startsWith('actual-') ? ('actual' as const) : ('reference' as const),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      score: parsed.visualScore,
      threshold,
      criteria: visualCriteria.map((c) => {
        const s = scores.find((s) => s.criterion === c.id)!;
        return {
          criterion: s.criterion,
          score: s.score,
          evidenceIds: [...s.evidenceIds],
          reason: s.reason,
          ...(s.criterion === 'feedback' && s.motionGap === true && { motionGap: true }),
        };
      }),
    };
    if (
      o.onVerifiedAssessment &&
      verifiedModel &&
      Array.isArray(playtestRecord!.assertions) &&
      typeof playtestRecord!.inputActions === 'number'
    ) {
      const actual = playtestRecord!;
      const frames = parsed.inputManifest.map((frame) => ({
        id: frame.id,
        sha256: frame.sha256,
        originalSha256: images.get(frame.id)!.original.sha256,
        seconds: frame.seconds,
      }));
      await o.onVerifiedAssessment(
        attestVerifiedGoalQualityAssessment({
          version: 1,
          ownerId: owner,
          assessmentRecordId: assessment.id,
          evidence,
          model: verifiedModel,
          rubricVersion: parsed.rubricVersion,
          samplingVersion: assessment.samplingVersion,
          referenceFrames: frames.filter((f) => f.id.startsWith('reference-')),
          actualFrames: frames.filter((f) => f.id.startsWith('actual-')),
          playtest: {
            runId: actual.runId!,
            passed:
              actual.status === 'passed' &&
              actual.inputActions > 0 &&
              actual.assertions.length > 0 &&
              actual.assertions.every((a) => a.passed === true),
            ...(actual.previewId ? { previewId: actual.previewId } : {}),
            endedAt: actual.endedAt!,
            assertionsSha256: hash(actual.assertions),
          },
          bindings: goalQualityBindings({
            assessment: store.get('visual-assessment', assessment.id, owner),
            intent: intentRecord,
            reference: referenceRecord,
            playtest: actual,
          }),
        }),
      );
      o.signal?.throwIfAborted();
      if (
        !currentGoal() ||
        localBinding !==
          hash({
            reference: store.get('reference-media', reference.id, owner),
            playtest: store.get('playtest', playtest.id, owner),
            assessment: store.get('visual-assessment', assessment.id, owner),
            intent: store.get('visual-assessment-intent', assessment.id, owner),
          })
      )
        return;
    }
    // A later valid high score supersedes older low scores of the same source.
    if (parsed.visualScore >= threshold || o.sourceMode === 'historical-diagnostic') {
      resolvedReferences.add(reference.id);
      continue;
    }
    return evidence;
  }
  return undefined;
}
