import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { PerceptionIntentReconciler, perceptionRecoveryRows } from '../apps/agent/perception-intent-reconciliation.ts';
import { observePerceptionResultInbox, readPerceptionResultInbox } from '../apps/agent/perception-result-inbox.ts';
import { matchesVideoObservationReceipt, videoObservationIntentSchema } from '../apps/agent/video-observation.ts';
import { GoalFailureRecoveryJournal } from '../apps/agent/goal-failure-recovery.ts';
import { goalPerceptionSubmissionPolicy } from '../apps/agent/goal-perception-isolation.ts';
import { collectGoalRecoveryQuarantines, collectGoalRecoveryResolutions } from '../apps/agent/goal-recovery-host.ts';
import type { PerceptionInput, PerceptionJob } from '../packages/shared/perception.ts';
import type { Run } from '../packages/shared/types.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const jsonHash = (value: unknown) => hash(JSON.stringify(value));
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'lm-video-intent-recovery-'));
  const store = new Store(join(directory, 'local.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const owner = randomUUID(), project = randomUUID(), session = randomUUID();
  const workflow = new WorkflowService(store);
  const initial = workflow.create(owner, session, project, 'Recover original video evidence', 'ark', {});
  const trace = new TraceService(store), runs = new Set<string>();
  const reference = { id: randomUUID(), projectId: project, status: 'ready', mime: 'video/mp4',
    sha256: hash('synthetic reference identity'), frames: [], audios: [] };
  store.put('reference-media', owner, reference);
  store.put('project', owner, { id: project, access: 'write', status: 'active' });
  const main = (status: Run['status']) => {
    const run: Run = { id: randomUUID(), goalId: initial.id, projectId: project, sessionId: session,
      mode: 'ark', workMode: 'goal', prompt: 'Recover', text: '', status,
      startedAt: new Date().toISOString(), referenceIds: [reference.id] };
    store.put('run', owner, run); runs.add(run.id);
    trace.start({ owner, project, session, run: run.id }, { goalId: initial.id });
    trace.append(owner, run.id, { kind: 'goal.contract', name: 'Canonical Goal', spanId: run.id,
      payload: { goalId: initial.id, contractHash: initial.contractHash } });
    return run;
  };
  const producer = main('completed'), current = main('running');
  workflow.begin(owner, initial.id, current.id);
  const goal = workflow.goal(owner, session)!;
  const source = hash('synthetic game source identity');
  const scope = { ownerId: owner, projectId: project, sessionId: session, runId: current.id,
    goalId: goal.id, contractHash: goal.contractHash!, currentSourceSha256: source };
  function video(mode: 'reference' | 'playtest' = 'playtest', jobId?: string) {
    const playtestId = randomUUID();
    const body = { id: 'video-0', playtestId, projectId: project, sessionId: session, sourceSha256: source,
      webm: { sha256: hash('synthetic WebM identity'), bytes: 100 },
      timeline: { frameCount: 2 }, provenance: 'host-webcontents-video-capture' };
    const sample = { ...body, manifestSha256: jsonHash(body) };
    store.put('playtest', owner, { id: playtestId, projectId: project, sessionId: session,
      runId: producer.id, sourceSha256: source, status: 'passed', videoCapture: { samples: [sample] } });
    const key = {
      version: 'video-observation-v1', ownerId: owner, backendSha256: hash('uninvoked local backend'),
      projectId: project, sessionId: session, mode,
      sourceVersion: mode === 'reference' ? reference.sha256 : source,
      originalSha256: mode === 'reference' ? reference.sha256 : sample.webm.sha256,
      ...(mode === 'playtest' ? { parentManifestSha256: sample.manifestSha256, playtestId, clipId: 'video-0' } : {}),
      referenceId: reference.id,
      ...(mode === 'playtest' ? { referenceVersion: reference.sha256,
        referenceWindow: { startSeconds: 1, durationSeconds: 2, fps: 5 } } : {}),
      window: { startSeconds: 1, durationSeconds: 2, fps: 5 },
    };
    const id = jsonHash(key);
    const manifest = (id: 'actual-video' | 'reference-video') => ({
      id, kind: 'video', sha256: hash(id), bytes: 300, seconds: 1, durationSeconds: 2,
      video: { codec: 'h264', width: 160, height: 96, frameCount: 10, modelSamplingFps: 5,
        timelineSha256: hash('synthetic timeline identity'), audioCaptured: false },
    });
    const intent = videoObservationIntentSchema.parse({
      ...key, id, purpose: 'vision', requestId: 'video-observation:' + id, runId: producer.id,
      windowManifestSha256: hash('synthetic saved window'),
      ...(mode === 'playtest' ? { referenceWindowManifestSha256: hash('synthetic reference window') } : {}),
      expectedManifest: mode === 'playtest' ? [manifest('actual-video'), manifest('reference-video')] : [manifest('reference-video')],
      inputSha256: hash('synthetic input identity'), ...(jobId ? { jobId } : {}),
    });
    const result = { summary: 'Protocol fixture only.', observations: [], unknowns: ['No actual model invoked.'] };
    const job: PerceptionJob = { id: jobId || randomUUID(), projectId: project, sessionId: session,
      runId: producer.id, requestId: intent.requestId, purpose: 'vision', status: 'completed',
      model: 'uninvoked-fixture', sourceVersion: intent.sourceVersion, referenceVersion: intent.referenceVersion,
      inputSha256: intent.inputSha256, inputManifest: intent.expectedManifest,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), result, outputSha256: jsonHash(result) };
    store.put('video-observation-intent', owner, intent);
    return { intent, job, playtestId, sample };
  }
  const input = { goalId: goal.id, contractHash: goal.contractHash!, projectId: project, sessionId: session,
    sessionsInGoal: new Set([session]), runIds: runs, recentJobs: [] };
  const options = { store, scope, runIds: runs, sessionsInGoal: new Set([session]),
    referenceSources: [{ id: reference.id, sha256: reference.sha256 }], recentJobs: [] };
  const snapshot = () => JSON.stringify(store.db.prepare(
    "SELECT kind,id,owner,data FROM records WHERE kind NOT LIKE 'perception-result-inbox%' ORDER BY kind,id",
  ).all());
  return { store, owner, project, session, goal, current, producer, video, input, options, snapshot, source };
}

test('video receipt requires its recorded native job UUID', () => {
  const intent = { jobId: randomUUID(), projectId: 'p', sessionId: 's', runId: 'r',
    requestId: 'q', purpose: 'vision', sourceVersion: hash('source'), inputSha256: hash('input'),
    expectedManifest: [] } as any;
  const receipt = { ...intent, id: randomUUID(), inputManifest: [] };
  assert.equal(matchesVideoObservationReceipt(receipt, intent), false);
});

test('video lost-ack recovery uses exact GET and preserves unknowns, manifest identity and quarantine', async (t) => {
  const f = await fixture(t), { intent, job } = f.video();
  const reconciler = new PerceptionIntentReconciler({ store: f.store, owner: f.owner, backend: 'fixture' });
  const before = f.snapshot(), calls: string[] = [];
  const read = async (candidate: unknown) => reconciler.reconcile({ ...f.input,
    get: async (path) => { calls.push(path); return candidate; } });
  const unknown = await read({ ...job, status: 'unknown' });
  assert.equal(unknown.pending[0]?.status, 'unknown');
  assert.equal(unknown.receipts[0]?.receiptSource, 'exact_request');
  const quarantines = collectGoalRecoveryQuarantines({ ownerId: f.owner, projectIds: new Set([f.project]),
    runIds: f.input.runIds, external: perceptionRecoveryRows(unknown.receipts), tools: [] });
  assert.equal(quarantines[0]?.requestId, intent.requestId);
  for (const mismatch of [
    { ...job, runId: f.current.id }, { ...job, ownerId: randomUUID() }, { ...job, purpose: 'audio' },
    { ...job, inputSha256: hash('changed input') }, { ...job, referenceVersion: hash('changed reference') },
    { ...job, inputManifest: [{ ...job.inputManifest[0], seconds: 1.01 }, job.inputManifest[1]] },
    { ...job, inputManifest: [{ ...job.inputManifest[0], video: { ...job.inputManifest[0].video!, timelineSha256: hash('other frames') } }, job.inputManifest[1]] },
  ]) {
    const checked = await read(mismatch);
    assert.equal(checked.pending[0]?.reason, 'invalid_receipt');
    assert.deepEqual(collectGoalRecoveryResolutions(quarantines, perceptionRecoveryRows(checked.receipts), []), []);
  }
  const settled = await read(job);
  assert.equal(settled.pending.length, 0);
  assert.equal(collectGoalRecoveryResolutions(quarantines, perceptionRecoveryRows(settled.receipts), [])[0]?.status, 'completed');
  assert(calls.every((path) => {
    const query = new URL(path, 'http://local').searchParams;
    return path.startsWith('/api/perception/by-request?') && query.get('runId') === f.producer.id &&
      query.get('projectId') === f.project && query.get('sessionId') === f.session && query.get('requestId') === intent.requestId;
  }));
  assert.equal(f.snapshot(), before);
});

test('video inbox automatically discovers saved reference and gameplay intents and invalidates changed parents', async (t) => {
  const f = await fixture(t);
  const play = f.video('playtest', randomUUID()), ref = f.video('reference', randomUUID());
  const jobs = new Map([play, ref].map(({ job }) => [job.id, job]));
  const before = f.snapshot(), calls: string[] = [];
  await observePerceptionResultInbox({ ...f.options, get: async (path) => {
    calls.push(path); return jobs.get(path.split('/').at(-1)!);
  } });
  const read = readPerceptionResultInbox({ store: f.store, scope: f.options.scope });
  assert.deepEqual(new Set(read.items.map((item) => item.nativeJobId)), new Set(jobs.keys()));
  assert(read.items.every((item) => item.originalSubmission.intentKind === 'video-observation-intent' &&
    item.status === 'completed' && item.read?.parameters.jobId === item.nativeJobId));
  const referenceItem = read.items.find(item => item.nativeJobId === ref.job.id)!;
  assert.equal(referenceItem.sourceRelation, 'reference_bytes');
  assert.equal(referenceItem.referenceId, ref.intent.referenceId);
  assert.equal(read.items.find(item => item.nativeJobId === play.job.id)?.sourceRelation, 'matches_current');
  const changedSource = readPerceptionResultInbox({
    store: f.store, scope: { ...f.options.scope, currentSourceSha256: hash('later game source') },
  });
  assert.equal(changedSource.items.find(item => item.nativeJobId === ref.job.id)?.sourceRelation, 'reference_bytes');
  assert.equal(changedSource.items.find(item => item.nativeJobId === ref.job.id)?.referenceId, ref.intent.referenceId);
  assert.equal(changedSource.items.find(item => item.nativeJobId === play.job.id)?.sourceRelation, 'different_source');
  assert.equal(changedSource.grantsAcceptance, false);
  assert.equal(changedSource.currentScorePresent, false);
  assert.equal(changedSource.scoreFacts.length, 0);
  assert.equal(read.grantsAcceptance, false); assert.equal(read.scoreFacts.length, 0);
  assert.equal(f.snapshot(), before); assert.equal(calls.length, 2);
  const parent = f.store.get<any>('playtest', play.playtestId, f.owner)!;
  parent.videoCapture.samples[0].webm.sha256 = hash('changed parent bytes');
  f.store.put('playtest', f.owner, parent);
  const changed = readPerceptionResultInbox({ store: f.store, scope: f.options.scope });
  assert.equal(changed.items.length, 1); assert.equal(changed.items[0].nativeJobId, ref.job.id);
  assert.equal(changed.invalidReceipts, 1);
});

test('original video source classification refuses changed parents and unbound native results', async (t) => {
  for (const change of ['reference-sha', 'reference-status', 'deselection', 'intent-mode', 'native-manifest', 'native-score']) {
    await t.test(change, async child => {
      const f = await fixture(child), ref = f.video('reference', randomUUID());
      const get = async () => ref.job;
      await observePerceptionResultInbox({ ...f.options, get });
      assert.equal(readPerceptionResultInbox({ store: f.store, scope: f.options.scope })
        .items.find(item => item.nativeJobId === ref.job.id)?.sourceRelation, 'reference_bytes');
      if (change === 'reference-sha' || change === 'reference-status') {
        const parent = f.store.get<any>('reference-media', ref.intent.referenceId!, f.owner)!;
        f.store.put('reference-media', f.owner, {
          ...parent, ...(change === 'reference-sha' ? { sha256: hash('replaced original') } : { status: 'failed' }),
        });
      } else if (change === 'deselection') {
        f.store.put('run', f.owner, { ...f.current, referenceIds: [] });
      } else if (change === 'intent-mode') {
        f.store.put('video-observation-intent', f.owner, { ...ref.intent, mode: 'playtest' });
      } else {
        // A fresh authenticated GET must never publish this replacement as a
        // completed original-video result; the old response remains immutable.
        if (change === 'native-manifest')
          ref.job.inputManifest = ref.job.inputManifest.map(part => ({ ...part, sha256: hash('foreign video') }));
        else ref.job.visualScore = 100;
      }
      const before = f.snapshot();
      if (change === 'native-manifest' || change === 'native-score') {
        const fresh = { ...f.current, id: randomUUID() };
        f.store.put('run', f.owner, fresh);
        const trace = new TraceService(f.store);
        trace.start({ owner: f.owner, project: f.project, session: f.session, run: fresh.id }, { goalId: f.goal.id });
        trace.append(f.owner, fresh.id, { kind: 'goal.contract', name: 'Canonical Goal', spanId: fresh.id,
          payload: { goalId: f.goal.id, contractHash: f.goal.contractHash } });
        const scope = { ...f.options.scope, runId: fresh.id };
        const originalRows = f.snapshot();
        const result = await observePerceptionResultInbox({ ...f.options, scope,
          runIds: new Set([...f.options.runIds, fresh.id]), get });
        assert(!result.items.some(item => item.nativeJobId === ref.job.id && item.status === 'completed'));
        assert.equal(result.scoreFacts.length, 0);
        assert.equal(result.grantsAcceptance, false);
        assert.equal(f.snapshot(), originalRows);
      } else {
        const changed = readPerceptionResultInbox({ store: f.store, scope: f.options.scope });
        assert(!changed.items.some(item => item.nativeJobId === ref.job.id));
        assert.equal(changed.currentScorePresent, false);
        assert.equal(changed.grantsAcceptance, false);
        assert.equal(f.snapshot(), before);
      }
    });
  }
});

test('cancelled exact video reconciliation publishes no completion and changes no intent', async (t) => {
  const f = await fixture(t), { job } = f.video();
  const reconciler = new PerceptionIntentReconciler({ store: f.store, owner: f.owner, backend: 'fixture' });
  const controller = new AbortController(), before = f.snapshot();
  await assert.rejects(reconciler.reconcile({ ...f.input, signal: controller.signal, get: async () => {
    controller.abort(Error('owned cancellation')); return job;
  } }), /owned cancellation/);
  assert.equal(f.snapshot(), before);
});

test('unknown video operation cannot be replayed with a new ID or window and cannot be promoted to acceptance', async (t) => {
  const f = await fixture(t), { intent } = f.video();
  const quarantine = { id: 'perception:' + intent.requestId, requestId: intent.requestId,
    receiptRef: intent.requestId, kind: 'perception' as const, status: 'unknown' as const,
    toolNames: ['inspect_playtest_capture'] };
  const recovery = new GoalFailureRecoveryJournal(f.store).append(f.owner, f.goal, 'activated', {
    incidentId: hash('lost video ack'), sourceRunId: f.producer.id, failure: { kind: 'unknown_operation' },
    status: 'active', attempts: 1, quarantines: [quarantine], reason: 'Original receipt unknown',
  });
  const draft = { requestId: 'video-observation:' + hash('different window and ID'), projectId: f.project,
    sessionId: f.session, runId: f.current.id, purpose: 'vision', sourceVersion: f.source,
    question: 'Observe visible motion', frames: [], audios: [],
    videos: [{ id: 'actual-video', mime: 'video/mp4', fps: 5, offsetSeconds: 2, durationSeconds: 1, data: 'AA==' }],
  } as PerceptionInput;
  const before = f.snapshot();
  const policy = goalPerceptionSubmissionPolicy({ store: f.store, owner: f.owner, binding: { goal: f.goal },
    recovery, input: draft, context: { kind: 'playtest-video-observation', originalSha256: intent.originalSha256 } });
  assert.equal(policy.allowed, false); assert.equal(policy.quarantineId, quarantine.id);
  assert.equal(f.snapshot(), before);
});
