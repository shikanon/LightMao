import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { goalDigest, requiresExecution } from '../apps/agent/long-horizon.ts';
import { videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { normalizeVideoMotionResult } from '../packages/shared/video-motion-review.ts';
import { motionFixture, motionReply, motionSha } from './video-motion-review-fixture.ts';
import { pendingMotionPlanObservations, motionPlanCalibrationProposal } from '../apps/agent/plan-motion-observations.ts';
import { planStepDefinitionHash } from '../apps/agent/structured-plan.ts';
import type { AgentPlan, PlanStep, Run } from '../packages/shared/types.ts';

test('only original current-source GET archives reopen calibration, and prose or pending edits remain blocked', t => {
  const dir = mkdtempSync('/tmp/lm-motion-plan-observations-'), store = new Store(dir + '/local.sqlite');
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const f = motionFixture(), c = f.context, owner = 'owner', service = new WorkflowService(store);
  const g = service.create(owner, c.sessionId, c.projectId, '完整游戏', 'ark', { evidencePolicy: 'artifact' });
  const run = f.job.runId!; service.begin(owner, g.id, run);
  store.put('run', owner, { id: run, goalId: g.id, projectId: c.projectId, sessionId: c.sessionId, status: 'running' } as Run);
  service.checkpoint(owner, g.id, run, { phase: 'start', sourceVersion: c.sourceVersion, environmentVersion: motionSha('env') });
  const key = { version: 'video-observation-v1', ownerId: owner, backendSha256: motionSha('backend'),
    projectId: c.projectId, sessionId: c.sessionId, mode: 'playtest', sourceVersion: c.sourceVersion,
    originalSha256: c.actual.originalSha256, parentManifestSha256: c.parentManifestSha256,
    playtestId: c.playtestId, clipId: c.clipId, videoReview: 'motion', referenceId: c.referenceId,
    referenceVersion: c.referenceVersion, referenceWindow: { startSeconds: 9, durationSeconds: 1, fps: 5 },
    window: { startSeconds: 2, durationSeconds: 1, fps: 5 } };
  const id = motionSha(JSON.stringify(key));
  const intent = videoObservationIntentSchema.parse({ ...key, id, requestId: 'video-observation:' + id,
    purpose: 'vision', runId: run, jobId: f.job.id, inputSha256: f.job.inputSha256,
    windowManifestSha256: c.actual.windowManifestSha256, referenceWindowManifestSha256: c.reference.windowManifestSha256,
    expectedManifest: f.job.inputManifest, videoMotionReview: c });
  store.put('video-observation-intent', owner, intent);
  const verdict = motionReply(c); normalizeVideoMotionResult(verdict, intent.expectedManifest, []);
  const job = { ...f.job, requestId: intent.requestId, outputSha256: motionSha('original-output'),
    result: { summary: 'Unbilled protocol only', observations: [], unknowns: [], videoMotionReview: verdict } };
  const step: PlanStep = { id: 'motion', text: '原动作校准', acceptance: '当前来源和相位',
    action: 'assess', status: 'in_progress', target: { kind: 'motion', scope: 'phases', referenceId: c.referenceId,
      referenceVersion: c.referenceVersion, motionContextSha256: motionSha(JSON.stringify(c)) },
    expectedEvidence: [{ kind: 'motion-assessment', ref: job.id }] };
  const plan = service.plan(owner, c.sessionId, c.projectId, { steps: [step] });
  for (let n = 0; n < 8; n++) service.checkpoint(owner, g.id, run, { phase: 'tool',
    sourceVersion: c.sourceVersion, environmentVersion: motionSha('env'),
    operation: { name: 'read_file', argsSha256: motionSha('read' + n), resultSha256: motionSha('page' + n), succeeded: true } });
  const current = service.goal(owner, c.sessionId)!; assert(requiresExecution(current.runtime));
  const tools = [{ name: 'update_plan' }, { name: 'read_file' }];
  assert.equal(service.projectTools(owner, c.sessionId, tools).some(t => t.name === 'update_plan'), false);
  const archive = new ToolContextArchive(store), scope = {
    ownerId: owner, projectId: c.projectId, sessionId: c.sessionId, runId: run };
  const detail = archive.save(scope, { id: 'original-get', name: 'get_perception_result', arguments: { jobId: job.id } },
    { content: [{ type: 'text', text: JSON.stringify(job) }], details: {} }, false, '2026-11-15T00:00:00Z');
  const payload = store.get<{ id: string; text: string }>('tool-payload', detail.id, owner)!;
  const observed = pendingMotionPlanObservations(store, owner, current, plan);
  assert.deepEqual([...observed], [job.id]);
  assert(service.projectTools(owner, c.sessionId, tools).some(t => t.name === 'update_plan'));
  const done = { steps: [{ ...step, status: 'completed' as const }] };
  const guarded = (raw: Record<string, unknown>) => service.guard(owner, g.id, {
    name: 'update_plan', args: raw, argsSha256: goalDigest(raw) });
  assert(guarded(done).allowed);
  for (const raw of [
    { steps: [{ ...step, text: '另一种解释' }] },
    { steps: [{ ...step, status: 'completed', expectedEvidence: [{ kind: 'motion-assessment', ref: 'other-job' }] }] },
    { steps: [{ ...step, status: 'completed', action: 'edit', target: { path: 'game.js' },
      expectedEvidence: [{ kind: 'file', ref: 'game.js' }] }] },
  ]) assert.equal(guarded(raw).allowed, false);
  for (const mutate of [
    (a: any) => a.arguments.jobId = 'foreign-job',
    (a: any) => a.isError = true,
    (a: any) => a.result.content[0].text = JSON.stringify({ ...job, status: 'unknown' }),
    (a: any) => a.result.content[0].text = JSON.stringify({ ...job, sourceVersion: motionSha('old') }),
    (a: any) => a.result.content[0].text = JSON.stringify({ ...job, videoMotionReview: undefined }),
  ]) {
    const a = JSON.parse(payload.text); mutate(a); const text = JSON.stringify(a);
    store.put('tool-payload', owner, { ...payload, text });
    store.put('tool-detail', owner, { ...detail, sha256: goalDigest(text) });
    assert.equal(pendingMotionPlanObservations(store, owner, current, plan).size, 0);
  }
  store.put('tool-payload', owner, payload); store.put('tool-detail', owner, detail);
  const validCompleted: AgentPlan = { ...plan, steps: [{ ...step, status: 'completed', completion: {
    at: new Date().toISOString(), definitionHash: planStepDefinitionHash(step), evidence: [{
      kind: 'motion-assessment', ref: job.id, sha256: c.sourceVersion, sourceVersion: c.sourceVersion, summary: 'Original',
      assessment: { scope: 'sampled-visible-phases-only', referenceId: c.referenceId, referenceVersion: c.referenceVersion,
        receiptSha256: motionSha('receipt'), wholeGameVerified: false, motion: {
          contextSha256: motionSha(JSON.stringify(c)), parentManifestSha256: c.parentManifestSha256,
          playtestId: c.playtestId, clipId: c.clipId, decision: 'matched', correspondence: 'established',
          uncertaintiesCount: 0, criteria: verdict.criteria.map(v => ({ criterion: v.criterion, status: v.status,
            actualVisiblePhases: ['context'], referenceVisiblePhases: ['context'] })),
        } },
    }] } }] };
  assert.equal(pendingMotionPlanObservations(store, owner, current, validCompleted).size, 0);
  assert.equal(motionPlanCalibrationProposal({ steps: [{ ...step, status: 'completed', text: '改名' }] },
    validCompleted, current, observed), false);
  assert.equal(service.goal(owner, c.sessionId)!.status, 'active');
  assert.equal(store.list('goal-completion-candidate').length, 0);
});
