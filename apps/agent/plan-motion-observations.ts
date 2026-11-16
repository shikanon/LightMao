import type { AgentGoal, AgentPlan, Run } from '../../packages/shared/types.ts';
import type { PerceptionJob } from '../../packages/shared/perception.ts';
import type { Store } from '../../packages/shared/store.ts';
import { videoObservationIntentSchema, matchesVideoObservationReceipt } from './video-observation.ts';
import { videoMotionReviewResultSchema, normalizeVideoMotionResult } from '../../packages/shared/video-motion-review.ts';
import { structuredPlanInput, planStepDefinitionHash, validPlanCompletion } from './structured-plan.ts';
import { goalDigest } from './long-horizon.ts';

/** Original authenticated GET archives are a routing hint, never acceptance.
 * Only unseen, current-source motion receipts can reopen phase calibration.
 * The installed verifier still rereads original bytes and the remote task. */
export function pendingMotionPlanObservations(store: Pick<Store, 'get' | 'list'>,
  owner: string, goal: AgentGoal, plan: AgentPlan | undefined): ReadonlySet<string> {
  if (goal.status !== 'active' || !goal.runtime?.sourceVersion || !goal.currentRunId) return new Set();
  const used = new Set(plan?.steps.filter(s => s.status === 'completed' && validPlanCompletion(s))
    .flatMap(s => s.completion?.evidence.filter(e => e.kind === 'motion-assessment' &&
      e.sourceVersion === goal.runtime!.sourceVersion).map(e => e.ref) || []) || []);
  const runs = new Set(store.list<Run>('run', owner).filter(r => r.goalId === goal.id &&
    r.projectId === goal.projectId && r.sessionId === goal.sessionId).map(r => r.id));
  const intents = store.list('video-observation-intent', owner).flatMap(row => {
    const parsed = videoObservationIntentSchema.safeParse(row);
    if (!parsed.success) return [];
    const i = parsed.data;
    return i.videoReview === 'motion' && i.jobId && !used.has(i.jobId) && i.ownerId === owner &&
      i.projectId === goal.projectId && i.sessionId === goal.sessionId &&
      i.sourceVersion === goal.runtime!.sourceVersion && runs.has(i.runId) ? [i] : [];
  });
  const observed = new Set<string>();
  for (const d of store.list<{ id: string; ownerId: string; projectId: string; sessionId: string; runId: string;
    toolCallId: string; name: string; isError: boolean; sha256: string }>('tool-detail', owner)) {
    if (d.isError || d.ownerId !== owner ||
      d.id !== goalDigest(`${d.projectId}\0${d.runId}\0${d.toolCallId}`) ||
      !['get_perception_result', 'inspect_playtest_capture'].includes(d.name) ||
      d.projectId !== goal.projectId || d.sessionId !== goal.sessionId || !runs.has(d.runId)) continue;
    const payload = store.get<{ text: string }>('tool-payload', d.id, owner);
    if (!payload || goalDigest(payload.text) !== d.sha256) continue;
    try {
      const archived = JSON.parse(payload.text);
      if (archived.isError !== false) continue;
      const raw = JSON.parse(archived.result.content.filter((p: any) => p.type === 'text')
        .map((p: any) => p.text).join('\n'));
      const job: PerceptionJob = raw.job || raw;
      const i = intents.find(i => i.jobId === job.id);
      if (d.name === 'get_perception_result' ? archived.arguments?.jobId !== job.id
        : !i || archived.arguments?.playtestId !== i.playtestId ||
          archived.arguments?.captureKind !== 'video' || archived.arguments?.videoReview !== 'motion') continue;
      if (!i || job.status !== 'completed' || !job.result || !matchesVideoObservationReceipt(job, i) ||
        !/^[a-f0-9]{64}$/u.test(job.outputSha256 || '')) continue;
      const verdict = videoMotionReviewResultSchema.parse(job.result.videoMotionReview);
      normalizeVideoMotionResult(verdict, i.expectedManifest, []);
      if (goalDigest(verdict) === goalDigest(job.result.videoMotionReview)) observed.add(job.id);
    } catch { /* malformed, partial and ordinary observations cannot open calibration */ }
  }
  return observed;
}

export function motionPlanCalibrationProposal(raw: unknown, previous: AgentPlan | undefined,
  goal: AgentGoal, observed: ReadonlySet<string>): boolean {
  const input = structuredPlanInput.safeParse(raw && typeof raw === 'object'
    ? { objective: goal.objective, ...raw } : raw);
  if (!input.success || !previous || input.data.objective !== goal.objective) return false;
  let changed = false;
  for (const s of input.data.steps) {
    const old = previous.steps.find(o => o.id === s.id);
    if (old && old.status === s.status && planStepDefinitionHash(old) === planStepDefinitionHash(s)) continue;
    if (s.action !== 'assess' || s.target?.kind !== 'motion' || s.status !== 'completed' ||
      !s.expectedEvidence?.every(e => e.kind === 'motion-assessment' && !!e.ref && observed.has(e.ref)))
      return false;
    changed = true;
  }
  // Preserve existing planned work while calibrating the new receipt.
  return changed && previous.steps.every(old => input.data.steps.some(s => s.id === old.id));
}
