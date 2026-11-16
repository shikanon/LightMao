import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { saveAudioCoverageStatus } from '../apps/agent/audio-coverage-handoff.ts';
import { planAudioEvidenceReference } from '../apps/agent/plan-audio-evidence-reference.ts';
import { planDependenciesReady } from '../apps/agent/structured-plan.ts';
import type { GoalEvidence, PlanStep } from '../packages/shared/types.ts';
import type { audioFidelityCoveragePage } from '../apps/agent/audio-fidelity-coverage.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await fn(f); } finally { f.store.close(); await rm(f.dir, { recursive: true, force: true }); }
}
async function setup() {
  const dir = await mkdtemp('/tmp/lm-plan-audio-ref-'), store = new Store(join(dir, 'local.sqlite'));
  const owner = randomUUID(), project = randomUUID(), session = randomUUID(), run = randomUUID(), referenceId = randomUUID();
  const workflows = new WorkflowService(store), archive = new ToolContextArchive(store);
  const created = workflows.create(owner, session, project, '完整游戏仍需玩法画面动作声音同步实证', 'ark', { evidencePolicy: 'artifact' });
  workflows.begin(owner, created.id, run);
  workflows.checkpoint(owner, created.id, run, { phase: 'start',
    sourceVersion: sha('project'), environmentVersion: sha('env') });
  const goal = workflows.goal(owner, session)!;
  store.put('run', owner, { id: run, goalId: goal.id, projectId: project, sessionId: session, workMode: 'goal' });
  store.put('session', owner, { id: session, projectId: project, messages: [{ referenceIds: [referenceId] }] });
  const reference = { id: referenceId, projectId: project, status: 'ready', sha256: sha('reference') };
  store.put('reference-media', owner, reference);
  const audio: PlanStep = { id: 'audio', action: 'assess', status: 'in_progress',
    text: '相同义务的一段解释', acceptance: '原片所有音轨样本经宿主核验',
    target: { kind: 'audio', scope: 'whole-game', sourceVersion: sha('project'),
      referenceId, referenceVersion: reference.sha256 }, expectedEvidence: [{ kind: 'audio-assessment' }] };
  const next: PlanStep = { id: 'next', action: 'read', status: 'pending', dependsOn: [audio.id],
    text: '读取下一阶段输入', acceptance: '实际读取当前文件',
    target: { path: 'next.txt' }, expectedEvidence: [{ kind: 'file', ref: 'next.txt' }] };
  const page: ReturnType<typeof audioFidelityCoveragePage> = {
    offset: 0, referenceId, sourceVersion: sha('playable-web'), referenceVersion: reference.sha256,
    timelineReceiptId: sha('timeline'), timelineReceiptSha256: sha('timeline-receipt'),
    sampleRate: 24000, requiredIntervals: [{ startSample: 0, endSample: 2400 }],
    coveredIntervals: [{ startSample: 0, endSample: 2400 }], missingIntervals: [],
    totalCoveredIntervals: 1, totalMissingIntervals: 0,
    reviews: [{ jobId: randomUUID(), status: 'verified', decision: 'faithful',
      interval: { startSample: 0, endSample: 2400 } }], totalReviews: 1, blockingReviewCount: 0,
    completeRecordedAudio: true, audioAssessmentRef: sha('aggregate'), verifiedVerdictJobCount: 1,
    wholeGameAcceptance: false, coverageAuthority: 'verified-current-source-native-audio-reviews-only',
    outputContinuity: { version: 'saved-output-audio-continuity-v1', totalParents: 0, parents: [],
      continuousAudiovisualFidelity: false, authority: 'reread-native-parent-pcm-and-review-intervals-only' },
  };
  const scope = { ownerId: owner, projectId: project, sessionId: session, runId: run };
  const save = (value: unknown) => archive.save(scope,
    { id: randomUUID(), name: 'list_references', arguments: { view: 'audio_fidelity', referenceId, offset: 0, limit: 16 } },
    { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} }, false, new Date().toISOString());
  const observe = () => {
    const returned = saveAudioCoverageStatus(store, { ...scope, goalId: goal.id,
      contractHash: goal.contractHash!, projectSourceVersion: sha('project') }, page);
    return { returned, detail: save(returned) };
  };
  const evidence: GoalEvidence = { kind: 'audio-assessment', ref: page.audioAssessmentRef!,
    sha256: page.sourceVersion, summary: 'Free host evidence fixture only',
    sourceVersion: sha('project'), environmentVersion: sha('env'),
    assessment: { scope: 'whole-reference-audio', referenceId, referenceVersion: reference.sha256,
      receiptSha256: page.audioAssessmentRef!, wholeGameVerified: false } };
  workflows.plan(owner, session, project, { steps: [audio, next] });
  const saved = workflows.view(owner, session).plan!;
  return { dir, store, owner, project, session, run, goal, audio, next, page, observe, save, reference, evidence, workflows, saved,
    ref: (step = audio, g = goal) => planAudioEvidenceReference(store, owner, g, step) };
}

test('complete native status is an address only after actual authenticated Main delivery and exact pins', async () =>
  fixture(async f => {
    assert.equal(f.ref(), undefined);
    const { returned } = f.observe(), before = f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all();
    assert.equal(f.ref(), returned.audioAssessmentRef);
    assert.equal(f.ref({ ...f.audio, id: 'renamed', text: '任意英文措辞' }), returned.audioAssessmentRef);
    assert.notEqual(f.evidence.sha256, f.goal.runtime!.sourceVersion, 'Project and playable source hashes are separate');
    assert.equal(f.ref({ ...f.audio, target: { ...f.audio.target, sourceVersion: sha('old') } }), undefined);
    assert.equal(f.ref({ ...f.audio, target: { ...f.audio.target, referenceVersion: sha('other') } }), undefined);
    assert.equal(f.ref(f.audio, { ...f.goal, contractHash: sha('other-contract') }), undefined);
    f.store.put('reference-media', f.owner, { ...f.reference, sha256: sha('changed') });
    assert.equal(f.ref(), undefined);
    f.store.put('reference-media', f.owner, f.reference);
    assert.deepEqual(f.store.db.prepare('SELECT * FROM records ORDER BY rowid').all(), before);
  }));

test('latest incomplete or damaged observation cannot borrow an older complete address', async () =>
  fixture(async f => {
    const original = f.observe();
    f.page.completeRecordedAudio = false; delete f.page.audioAssessmentRef;
    f.page.totalMissingIntervals = 1; f.page.missingIntervals = [{ startSample: 1200, endSample: 2400 }];
    f.page.blockingReviewCount = 1; f.page.reviews[0].status = 'unverified'; delete f.page.reviews[0].decision;
    f.observe();
    assert.equal(f.ref(), undefined);
    f.save({ ...original.returned, referenceVersion: sha('forged') });
    assert.equal(f.ref(), undefined);
    let calls = 0;
    await assert.rejects(() => f.workflows.planWithVerification(f.owner, f.session, f.project,
      { steps: [{ ...f.audio, status: 'completed' }, f.next] }, false,
      async () => { calls++; return [f.evidence]; }), /真实证据引用/);
    assert.equal(calls, 0); assert.deepEqual(f.workflows.view(f.owner, f.session).plan, f.saved);
  }));

test('omitted audio ref receives fresh host verification before phase receipt and dependency release; Goal stays active', async () =>
  fixture(async f => {
    f.observe();
    assert.equal(planDependenciesReady(f.next, f.saved.steps), false);
    const global = structuredClone(f.workflows.goal(f.owner, f.session)!.runtime!.verifiedEvidence);
    const proposal = { steps: [{ ...f.audio, status: 'completed' }, { ...f.next, status: 'in_progress' }] };
    let calls = 0;
    const done = await f.workflows.planWithVerification(f.owner, f.session, f.project, proposal, false, async (refs, context) => {
      calls++; assert.equal(context?.purpose, 'plan-step');
      assert.deepEqual(refs, [{ kind: 'audio-assessment', ref: f.page.audioAssessmentRef }]);
      return [f.evidence];
    });
    assert.equal(calls, 1); assert.equal(planDependenciesReady(done.steps[1], done.steps), true);
    assert.deepEqual(done.steps[0].completion!.evidence, [f.evidence]);
    assert.deepEqual(done.steps[0].expectedEvidence, [{ kind: 'audio-assessment' }]);
    assert.equal(f.workflows.goal(f.owner, f.session)!.status, 'active');
    assert.deepEqual(f.workflows.goal(f.owner, f.session)!.runtime!.verifiedEvidence, global);
    assert.equal(f.store.list('goal-completion-candidate', f.owner).length, 0);
  }));

test('native recheck refusal or scope drift keeps proposal atomic even with a complete archived address', async () =>
  fixture(async f => {
    f.observe();
    const proposal = { steps: [{ ...f.audio, status: 'completed' }, { ...f.next, status: 'in_progress' }] };
    for (const verify of [
      async () => { throw Error('Original native audio job is unknown'); },
      async () => [{ ...f.evidence, sourceVersion: sha('changed') }],
      async () => [{ ...f.evidence, assessment: { ...f.evidence.assessment!, referenceVersion: sha('changed') } }],
    ]) {
      await assert.rejects(() => f.workflows.planWithVerification(f.owner, f.session, f.project, proposal, false, verify));
      assert.deepEqual(f.workflows.view(f.owner, f.session).plan, f.saved);
      assert.equal(planDependenciesReady(f.next, f.saved.steps), false);
    }
  }));
