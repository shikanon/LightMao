import { createHash } from 'node:crypto';
import type { AgentGoal, AgentPlan, Run, ToolDetail } from '../../packages/shared/types.ts';
import type { ReferenceMedia } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import type { GoalExecutionFocus } from './goal-execution-focus.ts';
import { goalDigest } from './long-horizon.ts';
import { planDependencyProblems, planCompletionBinding, planStepDefinitionHash, planStepInput } from './structured-plan.ts';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const audioCoverageReadArgs = (referenceId: string) =>
  ({ view: 'audio_fidelity', referenceId, offset: 0, limit: 16 });

/** Inventory identity only, never an acoustic verdict. Include only original
 * records of this Goal/reference; status pages, prose and plan revisions cannot
 * mint another read. A newly observed original job status can release a read. */
function audioOriginals(o: {
  store: Pick<Store, 'get' | 'list'>; ownerId: string; projectId: string; sessionId: string;
  goalId: string; referenceId: string; referenceVersion: string; runIds: ReadonlySet<string>;
}) {
  const sameRun = (id: string) => {
    const run = o.runIds.has(id) && o.store.get<Run>('run', id, o.ownerId);
    return run && run.id === id && run.goalId === o.goalId &&
      run.projectId === o.projectId && run.sessionId === o.sessionId && run.workMode === 'goal';
  };
  const assessments = o.store.list<Record<string, any>>('audio-assessment', o.ownerId)
    .filter(r => r.projectId === o.projectId && r.sessionId === o.sessionId &&
      r.referenceId === o.referenceId && r.referenceSha256 === o.referenceVersion && sameRun(r.runId));
  const jobs = new Set(assessments.map(r => r.jobId));
  const intents = o.store.list<Record<string, any>>('playtest-audio-observation-intent', o.ownerId)
    .filter(r => r.ownerId === o.ownerId && r.projectId === o.projectId &&
      r.sessionId === o.sessionId && sameRun(r.runId) && jobs.has(r.jobId));
  const playtests = [...new Set(assessments.map(r => r.playtestId))].flatMap(id => {
    const play = o.store.get<Record<string, any>>('playtest', id, o.ownerId);
    return play && play.projectId === o.projectId && play.sessionId === o.sessionId &&
      sameRun(play.runId) ? [play] : [];
  });
  const observations = new Map<string, unknown>();
  // Newest authenticated GET wins. Repeated GETs of identical original
  // status/output do not reset the claim; malformed newest pages stay unknown.
  const details = o.store.list<ToolDetail>('tool-detail', o.ownerId).filter(d =>
    d.name === 'get_perception_result' && d.projectId === o.projectId &&
    d.sessionId === o.sessionId && sameRun(d.runId)).reverse();
  for (const detail of details) {
    const payload = o.store.get<{ id: string; text: string }>('tool-payload', detail.id, o.ownerId);
    if (!payload) continue;
    try {
      const raw = JSON.parse(payload.text), jobId = raw.arguments?.jobId;
      if (!jobs.has(jobId) || observations.has(jobId)) continue;
      observations.set(jobId, { status: 'unverified' });
      if (detail.ownerId !== o.ownerId || detail.isError || detail.state !== 'completed' ||
        payload.id !== detail.id || payload.text.length !== detail.payloadChars ||
        digest(payload.text) !== detail.sha256 ||
        detail.id !== digest(`${o.projectId}\0${detail.runId}\0${detail.toolCallId}`) ||
        raw.isError !== false || raw.result?.details?.failed === true) continue;
      const text = raw.result.content.filter((p: any) => p.type === 'text')
        .map((p: any) => p.text).join('\n');
      const job = JSON.parse(text);
      if (job.id !== jobId || job.projectId !== o.projectId ||
        job.sessionId !== o.sessionId || !sameRun(job.runId) ||
        !['queued', 'running', 'completed', 'failed', 'unknown', 'interrupted'].includes(job.status) ||
        (job.outputSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(job.outputSha256)) ||
        !assessments.some(r => r.jobId === job.id && r.id === job.requestId &&
          r.runId === job.runId && r.inputSha256 === job.inputSha256 &&
          r.sourceSha256 === job.sourceVersion && r.referenceSha256 === job.referenceVersion)) continue;
      observations.set(jobId, { status: job.status, outputSha256: job.outputSha256 ?? null,
        inputSha256: job.inputSha256, requestId: job.requestId });
    } catch { /* Unreadable originals cannot claim coverage or success. */ }
  }
  const sorted = (rows: unknown[]) => rows.map(row => goalDigest(row)).sort();
  return goalDigest({ assessments: sorted(assessments), intents: sorted(intents),
    playtests: sorted(playtests), observations: [...observations].sort(([a], [b]) => a.localeCompare(b)) });
}

/** Pure candidate construction. The native tool audits source bytes, decodes
 * the original timeline when needed and GETs existing reviews; no model submit.
 * Empty/partial inventories are useful diagnostics, never phase completion. */
export function audioCoverageReadFocus(o: {
  store: Pick<Store, 'get' | 'list'>; ownerId: string; projectId: string; sessionId: string; runId: string;
  sourceVersion: string; goal?: AgentGoal; plan?: AgentPlan; runIds: ReadonlySet<string>;
  references: readonly Pick<ReferenceMedia, 'id' | 'projectId' | 'status' | 'sha256' | 'hasAudio' | 'audios'>[];
}) {
  const absent = (reason: string) => ({ reasons: [reason], focus: undefined });
  const raw = o.plan?.steps.find(s => s.status === 'in_progress');
  if (raw?.action !== 'assess' || raw.target?.kind !== 'audio')
    return absent('audio-assess-step-missing');
  const g = o.goal, p = o.plan;
  if (!g || g.status !== 'active' || g.currentRunId !== o.runId || !g.contractHash ||
    g.projectId !== o.projectId || g.sessionId !== o.sessionId ||
    g.runtime?.sourceVersion !== o.sourceVersion || !g.runtime.environmentVersion ||
    p?.goalId !== g.id || p.contractHash !== g.contractHash ||
    p.projectId !== o.projectId || p.sessionId !== o.sessionId)
    return absent('current-plan-binding-missing');
  const parsed = planStepInput.safeParse(raw);
  if (!parsed.success) return absent('audio-plan-step-invalid');
  const step = parsed.data, target = step.target!;
  const dependencies = planDependencyProblems(raw, p.steps, planCompletionBinding(g));
  if (dependencies.length) return { reasons: ['audio-plan-dependency-incomplete',
    ...dependencies.map(p => `dependency:${p.dependencyId}:${p.reason}`)], focus: undefined };
  if (target.sourceVersion !== o.sourceVersion) return absent('audio-plan-source-mismatch');
  if (!target.referenceId || !target.referenceVersion)
    return absent('audio-plan-reference-pins-missing');
  if (step.expectedEvidence!.filter(e => e.kind === 'audio-assessment').length !== 1)
    return absent('audio-plan-evidence-not-unique');
  const reference = o.references.find(r => r.id === target.referenceId);
  if (!reference || reference.projectId !== o.projectId || reference.status !== 'ready' ||
    reference.sha256 !== target.referenceVersion)
    return absent('audio-reference-version-mismatch');
  if (!reference.hasAudio && !reference.audios?.length) return absent('audio-reference-track-missing');
  const originalsSha256 = audioOriginals({ ...o, goalId: g.id,
    referenceId: reference.id, referenceVersion: reference.sha256 });
  const audioCoverageRead = {
    goalId: g.id, contractHash: g.contractHash, environmentVersion: g.runtime.environmentVersion,
    stepId: step.id, definitionHash: planStepDefinitionHash(step),
    referenceId: reference.id, referenceVersion: reference.sha256, originalsSha256,
  };
  const key = goalDigest([g.id, g.contractHash, o.sourceVersion, g.runtime.environmentVersion,
    'audio-coverage-read', reference.id, reference.sha256, originalsSha256]);
  const focus: GoalExecutionFocus = {
    key, sourceVersion: o.sourceVersion, planRevision: p.revision, audioCoverageRead,
    tools: ['list_references'], editable: [], contextPages: [],
    text: JSON.stringify({
      protocol: 'LIGHTMAO_GOAL_EXECUTION_FOCUS_V1', key, sourceVersion: o.sourceVersion,
      planRevision: p.revision, action: 'assess', target, expectedEvidence: step.expectedEvidence,
      audioCoverageRead, next: { tool: 'list_references', parameters: audioCoverageReadArgs(reference.id) },
      instruction: '核对当前源码的完整原片音轨覆盖。保留missingIntervals、帧序漏听和阻塞审阅，按原页nextOffset续读或回读归档。无审阅、局部faithful及unknown不能完成阶段；只有完整audioAssessmentRef经宿主重新核验才可申请音轨阶段校准。原片与作品各用独立时钟，本页不证明事件身份、连续游戏声音或同步，不创建或重提模型任务。',
      executesTool: false, grantsAcceptance: false, progressGranted: false,
    }).replaceAll('<', '\\u003c'),
  };
  return { reasons: [] as string[], focus };
}
