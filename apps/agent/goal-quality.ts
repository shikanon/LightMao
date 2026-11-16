import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { Store } from '../../packages/shared/store.ts';
import type { AgentGoal, PlaytestJob, Run } from '../../packages/shared/types.ts';
import type { SubAgentTask } from '../../packages/shared/collaboration.ts';
import { visualCriteria } from '../../packages/shared/perception.ts';
import type {
  GoalQualityArtifact,
  GoalQualityAttestation,
  GoalQualityScope,
  GoalQualitySample,
  GoalQualityState,
} from '../../packages/shared/goal-quality.ts';

export type {
  GoalQualityAttestation,
  GoalQualityState,
} from '../../packages/shared/goal-quality.ts';
export const GOAL_QUALITY_ATTEMPT_KIND = 'goal-quality-attempt';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sha = z.string().regex(/^[a-f0-9]{64}$/u);
const id = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[^\u0000-\u001f\u007f/\\]+$/u)
  .refine((value) => value !== '.' && value !== '..');
const score = z.number().int().min(0).max(100);
const criterion = z.enum(['reference', 'hierarchy', 'feedback', 'coherence']);
const frame = z
  .object({ id, sha256: sha, originalSha256: sha, seconds: z.number().finite().nonnegative() })
  .strict();
const evidenceSchema = z
  .object({
    version: z.literal(1),
    projectId: id,
    sessionId: id,
    goalId: id,
    goalContractHash: sha,
    assessmentId: id,
    playtestId: id,
    sourceSha256: sha,
    referenceSources: z.array(z.object({ id, sha256: sha }).strict()).length(1),
    resultSha256: sha,
    originalOutputSha256: sha,
    inputImages: z
      .array(z.object({ id, sha256: sha, kind: z.enum(['reference', 'actual']) }).strict())
      .min(2)
      .max(12),
    score,
    threshold: score.refine((value) => value > 0),
    criteria: z
      .array(
        z
          .object({
            criterion,
            score,
            evidenceIds: z.array(id).min(1).max(12),
            reason: z.string().min(1).max(6000),
          })
          .strict(),
      )
      .length(4),
  })
  .strict();
const attestationSchema = z
  .object({
    version: z.literal(1),
    ownerId: id,
    assessmentRecordId: id,
    evidence: evidenceSchema,
    model: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[^\u0000-\u001f\u007f]+$/u),
    rubricVersion: z.string().regex(/^game-visual-v\d+$/u),
    samplingVersion: z.string().regex(/^game-visual-v\d+$/u),
    referenceFrames: z.array(frame).min(1).max(11),
    actualFrames: z.array(frame).min(1).max(11),
    playtest: z
      .object({
        runId: id,
        passed: z.boolean(),
        previewId: id.optional(),
        endedAt: z.iso.datetime({ offset: true }),
        assertionsSha256: sha,
      })
      .strict(),
    bindings: z.object({ assessment: sha, intent: sha, reference: sha, playtest: sha }).strict(),
  })
  .strict();
const attemptSchema = attestationSchema
  .extend({
    id: sha,
    familyKey: sha,
    experimentKey: sha,
    observationKey: sha,
    recordedAt: z.iso.datetime({ offset: true }),
    sha256: sha,
  })
  .strict();
type Attempt = z.infer<typeof attemptSchema>;
const trusted = new WeakMap<object, string>();
function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'GOAL_QUALITY_INVALID' });
}
function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) fail('质量诊断来源或结构无法验证。');
  return parsed.data;
}
const fields = (raw: unknown, names: readonly string[]) => {
  const value = raw as Record<string, unknown>;
  return Object.fromEntries(
    names.filter((name) => value?.[name] !== undefined).map((name) => [name, value[name]]),
  );
};
const playFields = [
  'id',
  'projectId',
  'sessionId',
  'runId',
  'sourceSha256',
  'status',
  'startedAt',
  'endedAt',
  'previewId',
  'inputActions',
  'assertions',
  'screenshotSha256',
  'captures',
  'finalCaptureSeconds',
];
/** Stable identity/provenance fields; reference analyses/names can legitimately be
 * appended without changing the original reference pixels. No private text is copied. */
export function goalQualityBindings(records: {
  assessment: unknown;
  intent: unknown;
  reference: unknown;
  playtest: unknown;
}) {
  return {
    assessment: digest(records.assessment),
    intent: digest(records.intent),
    reference: digest(fields(records.reference, ['id', 'projectId', 'status', 'sha256', 'frames'])),
    playtest: digest(fields(records.playtest, playFields)),
  };
}
function validateFacts(a: GoalQualityAttestation) {
  const e = a.evidence,
    all = [...a.referenceFrames, ...a.actualFrames],
    seen = new Set(all.map((f) => f.id));
  if (
    seen.size !== all.length ||
    all.length !== e.inputImages.length ||
    all.length > 12 ||
    a.referenceFrames.some((f) => !f.id.startsWith('reference-')) ||
    a.actualFrames.some((f) => !f.id.startsWith('actual-')) ||
    e.inputImages.some(
      (image) =>
        !all.some(
          (f) =>
            f.id === image.id &&
            f.sha256 === image.sha256 &&
            (image.kind === 'reference') === f.id.startsWith('reference-'),
        ),
    ) ||
    new Set(e.criteria.map((c) => c.criterion)).size !== 4 ||
    e.criteria.some(
      (c) =>
        !c.evidenceIds.some((id) => a.actualFrames.some((f) => f.id === id)) ||
        c.evidenceIds.some((id) => !seen.has(id)),
    ) ||
    Math.round(
      visualCriteria.reduce(
        (sum, c) => sum + c.weight * e.criteria.find((s) => s.criterion === c.id)!.score,
        0,
      ) / 100,
    ) !== e.score
  )
    fail('质量诊断像素、四项分数或加权结果不一致。');
}
/** Called only by the complete authenticated receipt verifier. Object identity
 * plus a digest prevents tool text/JSON copies or later mutation becoming proof. */
export function attestVerifiedGoalQualityAssessment(
  raw: GoalQualityAttestation,
): GoalQualityAttestation {
  const value = parse(attestationSchema, raw);
  validateFacts(value);
  trusted.set(value, digest(value));
  return value;
}
const normalizedFrames = (frames: GoalQualityAttestation['referenceFrames']) =>
  frames
    .map(({ sha256, originalSha256, seconds }) => ({ sha256, originalSha256, seconds }))
    .sort((a, b) => a.seconds - b.seconds || a.sha256.localeCompare(b.sha256));
function keys(a: GoalQualityAttestation) {
  const e = a.evidence,
    familyKey = digest({
      goal: e.goalId,
      contract: e.goalContractHash,
      references: e.referenceSources.map((r) => r.sha256).sort(),
      referenceFrames: normalizedFrames(a.referenceFrames),
      model: a.model,
      rubric: a.rubricVersion,
      sampling: a.samplingVersion,
      weights: visualCriteria,
    }),
    // New random captures, job IDs and wording do not create a new implementation.
    experimentKey = digest({ familyKey, source: e.sourceSha256 }),
    observationKey = digest({
      experimentKey,
      actualFrames: normalizedFrames(a.actualFrames),
      output: e.originalOutputSha256,
      result: e.resultSha256,
    });
  return {
    familyKey,
    experimentKey,
    observationKey,
    id: digest({
      owner: a.ownerId,
      goal: e.goalId,
      contract: e.goalContractHash,
      job: e.assessmentId,
      observationKey,
    }),
  };
}
function sample(a: Attempt): GoalQualitySample {
  return {
    attemptId: a.id,
    jobId: a.evidence.assessmentId,
    playtestId: a.evidence.playtestId,
    sourceVersion: a.evidence.sourceSha256,
    samplingVersion: a.samplingVersion,
    score: a.evidence.score,
    testedAt: a.playtest.endedAt,
    playtestPassed: a.playtest.passed,
    ...(a.playtest.previewId ? { previewId: a.playtest.previewId } : {}),
    criteria: visualCriteria.map((c) => ({
      id: c.id,
      score: a.evidence.criteria.find((s) => s.criterion === c.id)!.score,
    })),
    diagnostics: {
      version: 'attested-visual-diagnostics-v1',
      criteria: visualCriteria.map((c) => {
        const original = a.evidence.criteria.find((s) => s.criterion === c.id)!;
        let reason = '',
          bytes = 0;
        for (const character of original.reason) {
          const size = Buffer.byteLength(character, 'utf8');
          if (bytes + size > 600) break;
          reason += character;
          bytes += size;
        }
        return {
          id: c.id,
          reason,
          reasonSha256: createHash('sha256').update(original.reason).digest('hex'),
          originalBytes: Buffer.byteLength(original.reason, 'utf8'),
          excerptOnly: reason !== original.reason,
          evidenceIds: [...original.evidenceIds],
        };
      }),
      referenceFrames: a.referenceFrames.map((f) => ({ ...f })),
      actualFrames: a.actualFrames.map((f) => ({ ...f })),
    },
  };
}
type ArtifactCache = { fingerprints: string[]; result: GoalQualityArtifact };
export class GoalQualityLedger {
  private readonly artifactCache = new Map<string, ArtifactCache>();
  constructor(
    private readonly options: { store: Store; previewRoot?: string; clock?: () => number },
  ) {
    options.store.db
      .exec(`CREATE TRIGGER IF NOT EXISTS immutable_goal_quality_update BEFORE UPDATE ON records WHEN OLD.kind='goal-quality-attempt' BEGIN SELECT RAISE(ABORT,'immutable goal quality attempt'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_goal_quality_delete BEFORE DELETE ON records WHEN OLD.kind='goal-quality-attempt' BEGIN SELECT RAISE(ABORT,'immutable goal quality attempt'); END;`);
  }
  private goal(owner: string, scope: GoalQualityScope) {
    const goal = this.options.store.get<AgentGoal>('agent-goal', scope.goalId, owner);
    if (
      !goal ||
      goal.projectId !== scope.projectId ||
      goal.sessionId !== scope.sessionId ||
      goal.contractHash !== scope.contractHash
    )
      fail('质量诊断不属于当前owner/项目/会话/目标契约。');
    return goal;
  }
  private localProof(owner: string, a: GoalQualityAttestation) {
    const s = this.options.store,
      e = a.evidence,
      records = {
        assessment: s.get<Record<string, unknown>>(
          'visual-assessment',
          a.assessmentRecordId,
          owner,
        ),
        intent: s.get('visual-assessment-intent', a.assessmentRecordId, owner),
        reference: s.get<Record<string, unknown>>(
          'reference-media',
          e.referenceSources[0].id,
          owner,
        ),
        playtest: s.get<PlaytestJob>('playtest', e.playtestId, owner),
      };
    if (
      Object.values(records).some((v) => !v) ||
      digest(goalQualityBindings(records)) !== digest(a.bindings)
    )
      fail('质量诊断原件缺失或已改变。');
    const p = records.playtest!,
      r = records.reference!,
      assessment = records.assessment!,
      run = s.get<Run>('run', a.playtest.runId, owner),
      task = s.get<SubAgentTask>('subagent-task', a.playtest.runId, owner),
      parent = task && s.get<Run>('run', task.parentRunId, owner),
      roleRun =
        !!(
          run?.goalId === e.goalId &&
          run.projectId === e.projectId &&
          run.sessionId === e.sessionId
        ) ||
        !!(
          task?.projectId === e.projectId &&
          task.sessionId === e.sessionId &&
          task.goalBinding?.goalId === e.goalId &&
          task.goalBinding.contractHash === e.goalContractHash &&
          parent?.goalId === e.goalId &&
          parent.projectId === e.projectId &&
          parent.sessionId === e.sessionId
        );
    if (
      !roleRun ||
      p.runId !== a.playtest.runId ||
      p.projectId !== e.projectId ||
      p.sessionId !== e.sessionId ||
      p.sourceSha256 !== e.sourceSha256 ||
      p.endedAt !== a.playtest.endedAt ||
      p.previewId !== a.playtest.previewId ||
      !['passed', 'failed'].includes(p.status) ||
      a.playtest.passed !==
        (p.status === 'passed' &&
          p.inputActions > 0 &&
          p.assertions.length > 0 &&
          p.assertions.every((v) => v.passed === true)) ||
      digest(p.assertions) !== a.playtest.assertionsSha256 ||
      r.projectId !== e.projectId ||
      r.sha256 !== e.referenceSources[0].sha256 ||
      r.status !== 'ready' ||
      assessment.id !== a.assessmentRecordId ||
      assessment.jobId !== e.assessmentId ||
      assessment.projectId !== e.projectId ||
      assessment.playtestId !== e.playtestId ||
      assessment.sourceSha256 !== e.sourceSha256 ||
      assessment.referenceSha256 !== e.referenceSources[0].sha256
    )
      fail('质量诊断真实运行或引用的scope不匹配。');
  }
  async record(owner: string, raw: GoalQualityAttestation): Promise<GoalQualityState> {
    if (trusted.get(raw) !== digest(raw))
      fail('质量诊断只能来自宿主完整验核回调，不能使用自报或复制的JSON。');
    const a = parse(attestationSchema, raw);
    validateFacts(a);
    if (a.ownerId !== owner) fail('质量诊断owner不匹配。');
    const e = a.evidence,
      scope = {
        goalId: e.goalId,
        projectId: e.projectId,
        sessionId: e.sessionId,
        contractHash: e.goalContractHash,
      };
    const goal = this.goal(owner, scope);
    if ((goal.visualMinScore ?? 70) !== e.threshold) fail('质量门槛已改变。');
    this.localProof(owner, a);
    const ids = keys(a),
      old = this.options.store.get<Attempt>(GOAL_QUALITY_ATTEMPT_KIND, ids.id, owner);
    if (old) {
      this.check(old, owner, scope);
      if (old.observationKey !== ids.observationKey) fail('质量观察ID冲突。');
    } else {
      const unsigned = {
          ...a,
          id: ids.id,
          familyKey: ids.familyKey,
          experimentKey: ids.experimentKey,
          observationKey: ids.observationKey,
          recordedAt: new Date((this.options.clock ?? Date.now)()).toISOString(),
        },
        value = { ...unsigned, sha256: digest(unsigned) };
      this.options.store.db
        .prepare('INSERT OR IGNORE INTO records(kind,id,owner,data) VALUES(?,?,?,?)')
        .run(GOAL_QUALITY_ATTEMPT_KIND, ids.id, owner, JSON.stringify(value));
      this.check(this.options.store.get(GOAL_QUALITY_ATTEMPT_KIND, ids.id, owner), owner, scope);
    }
    return (await this.state(owner, {
      ...scope,
      currentSourceSha256: goal.runtime?.sourceVersion ?? e.sourceSha256,
      familyKey: ids.familyKey,
    }))!;
  }
  private check(raw: unknown, owner: string, scope: GoalQualityScope): Attempt {
    const a = parse(attemptSchema, raw),
      { sha256, ...unsigned } = a,
      e = a.evidence,
      k = keys(a);
    if (
      sha256 !== digest(unsigned) ||
      a.ownerId !== owner ||
      e.goalId !== scope.goalId ||
      e.projectId !== scope.projectId ||
      e.sessionId !== scope.sessionId ||
      e.goalContractHash !== scope.contractHash ||
      Object.entries(k).some(([key, value]) => a[key as keyof Attempt] !== value)
    )
      fail('质量账本hash、scope或派生键不匹配。');
    validateFacts(a);
    return a;
  }
  /** Scheduling only: first attested implementation per family/source. New job
   * IDs, random captures, repeated reads and clocks cannot mint another ticket.
   * No artifact copying, HTTP, acceptance or Goal/quality writes occur here. */
  coordinationKey(owner: string, goal: AgentGoal): string | undefined {
    if (!goal.contractHash || !sha.safeParse(goal.runtime?.sourceVersion).success) return;
    const scope = {
      goalId: goal.id,
      projectId: goal.projectId,
      sessionId: goal.sessionId,
      contractHash: goal.contractHash,
    };
    const current = this.goal(owner, scope);
    if (
      current.runtime?.sourceVersion !== goal.runtime?.sourceVersion ||
      (current.visualMinScore ?? 70) !== (goal.visualMinScore ?? 70) ||
      !['active', 'reviewing'].includes(current.status) ||
      ['unknown', 'exhausted'].includes(current.creditState?.status ?? '')
    )
      return;
    const implementations = new Set<string>();
    const rows = this.options.store.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.evidence.goalId')=? AND json_extract(data,'$.evidence.goalContractHash')=? AND json_extract(data,'$.evidence.projectId')=? AND json_extract(data,'$.evidence.sessionId')=? AND json_extract(data,'$.evidence.sourceSha256')=? ORDER BY rowid`,
      )
      .all(
        GOAL_QUALITY_ATTEMPT_KIND,
        owner,
        goal.id,
        goal.contractHash,
        goal.projectId,
        goal.sessionId,
        goal.runtime!.sourceVersion!,
      );
    for (const row of rows) {
      const attempt = this.check(JSON.parse(row.data as string), owner, scope);
      if (attempt.evidence.threshold !== (goal.visualMinScore ?? 70)) continue;
      this.localProof(owner, attempt);
      implementations.add(attempt.experimentKey);
    }
    if (!implementations.size) return;
    return digest({
      protocol: 'goal-assessment-coordination-v1',
      ...scope,
      sourceSha256: goal.runtime!.sourceVersion,
      implementations: [...implementations].sort(),
      grantsAcceptance: false,
    });
  }
  async state(owner: string, scope: GoalQualityScope): Promise<GoalQualityState | undefined> {
    const goal = this.goal(owner, scope),
      threshold = goal.visualMinScore ?? 70;
    const all = this.options.store.db
      .prepare(
        `SELECT data FROM records WHERE kind=? AND owner=? AND json_extract(data,'$.evidence.goalId')=? AND json_extract(data,'$.evidence.goalContractHash')=? AND json_extract(data,'$.evidence.projectId')=? AND json_extract(data,'$.evidence.sessionId')=? ORDER BY rowid`,
      )
      .all(
        GOAL_QUALITY_ATTEMPT_KIND,
        owner,
        scope.goalId,
        scope.contractHash,
        scope.projectId,
        scope.sessionId,
      )
      .map((row) => this.check(JSON.parse(row.data as string), owner, scope));
    if (!all.length) return;
    const newest = [...all]
      .sort(
        (a, b) =>
          Date.parse(a.playtest.endedAt) - Date.parse(b.playtest.endedAt) ||
          Date.parse(a.recordedAt) - Date.parse(b.recordedAt),
      )
      .at(-1)!;
    const family = scope.familyKey ?? newest.familyKey,
      attempts = all.filter((a) => a.familyKey === family);
    if (!attempts.length) return;
    const ordered = [...attempts].sort(
      (a, b) =>
        Date.parse(a.playtest.endedAt) - Date.parse(b.playtest.endedAt) ||
        Date.parse(a.recordedAt) - Date.parse(b.recordedAt),
    );
    // First tested representative per source. Late historical backfill cannot
    // become the latest experiment or change chronology; stochastic captures
    // cannot reset a low-source streak or masquerade as new implementations.
    const implementations = new Map<string, Attempt>();
    for (const a of ordered)
      if (!implementations.has(a.experimentKey)) implementations.set(a.experimentKey, a);
    const experiments = [...implementations.values()];
    let low = 0;
    for (const a of experiments) low = a.evidence.score < threshold ? low + 1 : 0;
    const latest = ordered.at(-1)!;
    const eligible = attempts.filter((a) => a.playtest.passed),
      best = eligible.reduce<Attempt | undefined>(
        (saved, a) => (!saved || a.evidence.score > saved.evidence.score ? a : saved),
        undefined,
      ),
      signal = low >= 3 ? 'change_strategy' : 'none',
      bestSample = best && sample(best),
      latestSample = sample(latest);
    return {
      version: 1,
      goalId: scope.goalId,
      contractHash: scope.contractHash,
      familyKey: family,
      latest: latestSample,
      ...(bestSample ? { bestObserved: bestSample } : {}),
      bestObservedArtifact: best
        ? await this.artifact(owner, best)
        : { status: 'unavailable', reason: 'no_technically_passed_candidate' },
      distinctSources: experiments.length,
      observations: attempts.length,
      lowScoreDistinctSources: low,
      threshold,
      signal,
      ...(signal === 'change_strategy'
        ? {
            signalReason:
              '同参考、量表和模型下，至少三个不同源码的实际评分持续低于目标。比较历史候选与当前作品，换方法或交由独立角色审查；采样非受控，不据此断言代码退步。',
            signalKey: digest({
              family,
              bestSource: best?.evidence.sourceSha256,
              code: 'repeated_low_visual_quality',
            }),
          }
        : {}),
      comparisonLevel: 'family_only',
      trend:
        experiments.length === 1
          ? 'baseline'
          : best && latest.evidence.score < best.evidence.score
            ? 'apparent_regression'
            : latest.evidence.score > experiments[0].evidence.score
              ? 'family_improvement'
              : 'family_plateau',
      currentRelation: !scope.currentSourceSha256
        ? 'untracked'
        : latest.evidence.sourceSha256 === scope.currentSourceSha256
          ? 'matches_current'
          : 'historical_only',
      diagnosticOnly: true,
      diagnosisPlan: {
        version: 'visual-quality-priorities-v1',
        key: digest({
          family,
          source: latest.evidence.sourceSha256,
          version: 'visual-quality-priorities-v1',
        }),
        sourceVersion: latest.evidence.sourceSha256,
        order: [
          'phase-alignment',
          'resource-assembly',
          'composition',
          'asset-technical-qa',
          'presentation',
        ],
      },
    };
  }
  private async artifact(owner: string, attempt: Attempt): Promise<GoalQualityArtifact> {
    const previewId = attempt.playtest.previewId,
      sourceVersion = attempt.evidence.sourceSha256;
    const unavailable = (reason: string): GoalQualityArtifact => ({
      status: 'unavailable',
      ...(previewId ? { previewId } : {}),
      sourceVersion,
      reason,
    });
    if (!this.options.previewRoot || !previewId)
      return unavailable('preview_verification_not_configured');
    try {
      this.localProof(owner, attempt);
    } catch {
      return unavailable('original_receipt_proof_unavailable');
    }
    const preview = this.options.store.get<{
      ownerId: string;
      projectId: string;
      folder: string;
      sourceSha256: string;
      snapshot: { sha256: string; files: { path: string; bytes: number; sha256: string }[] };
    }>('game-preview', previewId, owner);
    if (
      !preview ||
      preview.ownerId !== owner ||
      preview.projectId !== attempt.evidence.projectId ||
      preview.sourceSha256 !== sourceVersion ||
      preview.snapshot?.sha256 !== sourceVersion ||
      !Array.isArray(preview.snapshot.files) ||
      !preview.snapshot.files.length ||
      preview.snapshot.files.length > 4096 ||
      preview.snapshot.files.reduce((sum, file) => sum + file.bytes, 0) > 512 * 1024 * 1024 ||
      digest(preview.snapshot.files) !== sourceVersion ||
      typeof preview.folder !== 'string' ||
      resolve(preview.folder) !== resolve(this.options.previewRoot, owner, previewId)
    )
      return unavailable('preview_scope_or_manifest_unverified');
    try {
      const root = await realpath(this.options.previewRoot),
        base = join(root, owner, previewId, 'project');
      if ((await realpath(base)) !== base) return unavailable('source_path_not_confined');
      const fingerprints: string[] = [],
        files: { path: string; sha256: string }[] = [],
        directories = new Map<string, string>();
      const directoryFingerprint = (path: string, info: Awaited<ReturnType<typeof lstat>>) =>
        [path, info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join(':');
      const checkDirectory = async (path: string) => {
        if (directories.has(path)) return true;
        const info = await lstat(path);
        if (!info.isDirectory() || info.isSymbolicLink()) return false;
        directories.set(path, directoryFingerprint(path, info));
        return true;
      };
      for (const path of [join(root, owner), join(root, owner, previewId), base])
        if (!(await checkDirectory(path))) return unavailable('source_ancestor_not_confined');
      for (const item of preview.snapshot.files) {
        if (
          !item.path ||
          item.path.startsWith('/') ||
          /[\\\u0000-\u001f\u007f]/u.test(item.path) ||
          item.path.split('/').some((p) => !p || p === '.' || p === '..') ||
          !Number.isSafeInteger(item.bytes) ||
          item.bytes < 0 ||
          item.bytes > 64 * 1024 * 1024 ||
          !sha.safeParse(item.sha256).success
        )
          return unavailable('invalid_source_manifest');
        let ancestor = base;
        for (const part of item.path.split('/').slice(0, -1)) {
          ancestor = join(ancestor, part);
          if (!(await checkDirectory(ancestor))) return unavailable('source_ancestor_not_confined');
        }
        const path = join(base, item.path),
          info = await lstat(path);
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.nlink !== 1 ||
          info.size !== item.bytes ||
          !(await realpath(path)).startsWith(base + sep)
        )
          return unavailable('source_bytes_missing_or_unsafe');
        fingerprints.push(
          [item.path, info.dev, info.ino, info.nlink, info.size, info.mtimeMs, info.ctimeMs].join(
            ':',
          ),
        );
        files.push({ path, sha256: item.sha256 });
      }
      const cacheKey = digest({ owner, previewId, sourceVersion }),
        cached = this.artifactCache.get(cacheKey),
        allFingerprints = [...directories.values(), ...fingerprints];
      if (cached && digest(cached.fingerprints) === digest(allFingerprints))
        return { ...cached.result };
      this.artifactCache.delete(cacheKey);
      for (const file of files) {
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file.path)) hash.update(chunk);
        if (hash.digest('hex') !== file.sha256) return unavailable('source_bytes_hash_mismatch');
      }
      // A concurrent modification while hashing must not populate a fresh cache.
      for (let i = 0; i < files.length; i++) {
        const info = await lstat(files[i].path),
          item = preview.snapshot.files[i];
        if (
          fingerprints[i] !==
          [item.path, info.dev, info.ino, info.nlink, info.size, info.mtimeMs, info.ctimeMs].join(
            ':',
          )
        )
          return unavailable('source_changed_during_verification');
      }
      for (const [path, before] of directories) {
        const info = await lstat(path);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          directoryFingerprint(path, info) !== before
        )
          return unavailable('source_ancestor_changed_during_verification');
      }
      const result: GoalQualityArtifact = {
        status: 'available',
        previewId,
        sourceVersion,
        manifestSha256: sourceVersion,
        files: files.length,
      };
      this.artifactCache.set(cacheKey, { fingerprints: allFingerprints, result });
      return { ...result };
    } catch {
      return unavailable('source_bytes_unavailable');
    }
  }
}
