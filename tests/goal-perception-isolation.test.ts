import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import { perceptionInput, type PerceptionInput } from '../packages/shared/perception.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { ReferenceMediaService } from '../apps/agent/reference-media.ts';
import { currentVisualSamplingVersion, previousVisualSamplingVersions } from '../apps/agent/assessment-sampling.ts';
import type { ProjectService } from '../apps/agent/projects.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { TraceService } from '../apps/agent/trace.ts';
import {
  GoalFailureRecoveryJournal,
  goalFailureOperationPolicy,
  projectFailureRecoveryTools,
  type GoalOperationQuarantine,
} from '../apps/agent/goal-failure-recovery.ts';
import {
  goalPerceptionSubmissionPolicy,
  perceptionSubmissionGoal,
} from '../apps/agent/goal-perception-isolation.ts';
import {
  authorizePerceptionEffect,
  createPerceptionEffectBoundary,
  isPerceptionPreparation,
  registerPerceptionPreparation,
  type PerceptionEffectContext,
} from '../apps/agent/perception-effect-boundary.ts';

const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const owner = 'perception-owner',
  project = 'perception-project',
  session = 'perception-session';
const source = sha('current game'),
  reference = sha('original video');
const png = (r: number) =>
  encodePng({ width: 1, height: 1, data: new Uint8Array([r, 80, 90, 255]) });
const oldBytes = png(30),
  newBytes = png(90);
const oldId = sha('unknown original image'),
  oldRequest = 'image-observation:' + oldId;
const frame = (id: string, bytes = newBytes) => ({
  id,
  seconds: 0,
  mime: 'image/png' as const,
  data: bytes.toString('base64'),
});

async function fixture(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<void> | void) {
  const f = await setup();
  try {
    await fn(f);
  } finally {
    f.store.close();
    await rm(f.dir, { recursive: true, force: true });
  }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'lm-goal-perception-boundary-'));
  const store = new Store(join(dir, 'local.sqlite'));
  const workflow = new WorkflowService(store);
  store.put('project', owner, { id: project, access: 'write', status: 'active' });
  const initial = workflow.create(
    owner,
    session,
    project,
    '持续复刻参考游戏并核对实际像素',
    'ark',
    { evidencePolicy: 'artifact' },
  );
  const run: Run = {
    id: randomUUID(),
    goalId: initial.id,
    projectId: project,
    sessionId: session,
    mode: 'ark',
    workMode: 'goal',
    prompt: initial.objective,
    text: '',
    startedAt: initial.createdAt,
    status: 'running',
    toolCount: 0,
  };
  const oldRun = { ...run, id: randomUUID(), status: 'completed' as const };
  store.put('run', owner, oldRun);
  store.put('run', owner, run);
  workflow.begin(owner, initial.id, run.id);
  const goal = workflow.goal(owner, session)!;
  const oldIntent = {
    id: oldId,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    runId: oldRun.id,
    sha256: sha(oldBytes),
    sourceVersion: source,
    transport: { original: { sha256: sha(oldBytes) }, encoded: { sha256: sha(oldBytes) } },
  };
  store.put('image-observation-intent', owner, oldIntent);
  const quarantine: GoalOperationQuarantine = {
    id: 'perception:' + oldRequest,
    requestId: oldRequest,
    receiptRef: oldRequest,
    kind: 'perception',
    status: 'unknown',
    toolNames: ['analyze_reference', 'evaluate_game_visuals', 'inspect_playtest_capture'],
  };
  const journal = new GoalFailureRecoveryJournal(store);
  const recovery = journal.append(owner, goal, 'activated', {
    incidentId: sha('original lost ack'),
    sourceRunId: oldRun.id,
    failure: { kind: 'unknown_operation' },
    status: 'active',
    attempts: 1,
    quarantines: [
      quarantine,
      {
        id: 'context-summary-barrier:' + session,
        kind: 'external',
        status: 'unknown',
        toolNames: ['__context_summary_original__'],
      },
    ],
    reason: 'Old request remains unknown; independent work may continue',
  });
  const score = (extra: Partial<PerceptionInput> = {}) =>
    perceptionInput.parse({
      requestId: 'visual:' + currentVisualSamplingVersion + ':' + sha('new score'),
      projectId: project,
      sessionId: session,
      runId: run.id,
      purpose: 'score',
      question: 'Compare the actual game with the original video.',
      frames: [frame('reference-1', oldBytes), frame('actual-1')],
      audios: [],
      sourceVersion: source,
      referenceVersion: reference,
      ...extra,
    });
  const image = (bytes = newBytes, extra: Partial<PerceptionInput> = {}) =>
    perceptionInput.parse({
      requestId: 'image-observation:' + sha('new image'),
      projectId: project,
      sessionId: session,
      runId: run.id,
      purpose: 'vision',
      question: 'Describe only the actual pixels.',
      frames: [frame('actual-frame', bytes)],
      audios: [],
      sourceVersion: source,
      ...extra,
    });
  const policy = (
    input = score(),
    context: PerceptionEffectContext = { kind: 'visual-assessment' },
    changes: Partial<Parameters<typeof goalPerceptionSubmissionPolicy>[0]> = {},
  ) =>
    goalPerceptionSubmissionPolicy({
      store,
      owner,
      binding: { goal },
      recovery,
      input,
      context,
      ...changes,
    });
  return {
    dir,
    store,
    workflow,
    goal,
    run,
    oldRun,
    oldIntent,
    quarantine,
    recovery,
    journal,
    score,
    image,
    policy,
  };
}

test('temporal reference observations require original hash and ordered real frames; another window cannot replay unknown identical pixels', async () =>
  fixture((f) => {
    const requestId = 'reference-window:' + sha('window'),
      frames = [oldBytes, newBytes].map((bytes, i) => ({
        ...frame('reference-motion-' + i, bytes),
        seconds: 1 + i / 10,
      }));
    const input = f.image(newBytes, { requestId, frames });
    const context = { kind: 'reference-analysis' as const, originalSha256: source };
    assert(f.policy(input, context).allowed);
    assert(!f.policy(input, { ...context, originalSha256: sha('wrong-source') }).allowed);
    assert(!f.policy({ ...input, frames: [...frames].reverse() }, context).allowed);
    const oldRequest = 'reference-window:' + sha('old-window');
    f.store.put('reference-window-observation-intent', owner, {
      id: sha('old-window'),
      ownerId: owner,
      projectId: project,
      sessionId: session,
      runId: f.oldRun.id,
      referenceId: randomUUID(),
      requestId: oldRequest,
      purpose: 'vision',
      sourceVersion: source,
      sample: {
        pipelineVersion: 'attachment-video-visible-v1',
        sourceSha256: source,
        decoderSha256: sha('ffmpeg'),
        durationSeconds: 3,
        width: 96,
        height: 64,
        samplesOnly: true,
        audioAnalyzed: false,
        window: { startSeconds: 1, durationSeconds: 0.2, frameCount: 2, focus: '' },
        frames: frames.map((v) => ({
          seconds: v.seconds,
          requestedSeconds: v.seconds,
          sha256: sha(Buffer.from(v.data, 'base64')),
          bytes: Buffer.from(v.data, 'base64').length,
        })),
      },
    });
    const recovery = structuredClone(f.recovery);
    recovery.state.quarantines = [
      {
        id: 'perception:' + oldRequest,
        requestId: oldRequest,
        receiptRef: oldRequest,
        kind: 'perception',
        status: 'unknown',
        toolNames: ['analyze_reference'],
      },
    ];
    assert(
      !f.policy(input, context, { recovery }).allowed,
      'renaming the same frames cannot bypass an unknown paid request',
    );
    const different = {
      ...input,
      frames: frames.map((v, i) =>
        i ? v : { ...v, data: Buffer.from('different actual frame').toString('base64') },
      ),
    };
    const result = f.policy(different, context, { recovery });
    assert(result.allowed);
    assert.equal(result.checked[0].reason, 'different_actual_reference_frames');
    assert.equal(result.grantsCompletion, false);
  }));

test('a new real score is independent from an old unknown image without settling it or granting completion', async () =>
  fixture((f) => {
    const before = JSON.stringify(f.journal.read(owner, f.goal));
    const intentBefore = JSON.stringify(f.store.get('image-observation-intent', oldId, owner));
    const result = f.policy();
    assert(result.allowed);
    assert.deepEqual(
      result.checked.map((v) => v.reason),
      ['different_modality_or_purpose'],
    );
    assert.equal(result.oldRequestsResolved, false);
    assert.equal(result.oldFeesAssessed, false);
    assert.equal(result.grantsCompletion, false);
    assert.equal(JSON.stringify(f.journal.read(owner, f.goal)), before);
    assert.equal(
      JSON.stringify(f.store.get('image-observation-intent', oldId, owner)),
      intentBefore,
    );
    assert.equal(f.workflow.goal(owner, session)!.evidence.length, 0);
    assert.equal(
      f.workflow.authorizePerceptionSubmission(owner, f.score(), { kind: 'visual-assessment' })
        ?.allowed,
      true,
    );
  }));

test('legacy still-image attachments allow independent capture observation with the original unknown request preserved', async () =>
  fixture((f) => {
    for (const paired of [false, true]) {
      const assetId = randomUUID(), referenceAssetId = randomUUID(), jobId = randomUUID();
      const question = 'Inspect the actual layer pixels.';
      const layerComparison = {
        generationJobId: randomUUID(), zIndex: 1, name: 'character',
        baseWidth: 100, baseHeight: 200, absoluteBBox: [10, 20, 50, 60],
        assetSha256: source, referenceSha256: reference,
      };
      const id = sha(JSON.stringify([
        owner, project, assetId, source, question,
        ...(paired ? [referenceAssetId, reference, 'visible-comparison-v1',
          'visible-layer-v1', layerComparison] : []),
      ]));
      const requestId = 'attachment:' + id;
      const intent = {
        id, ownerId: owner, projectId: project, sessionId: session, runId: f.oldRun.id,
        assetId, sourceSha256: source, question, requestId, jobId, state: 'submitted',
        ...(paired ? { referenceAssetId, referenceSha256: reference, layerComparison } : {}),
        sampledFrames: [
          ...(paired ? [{ id: 'reference-attachment-' + referenceAssetId, seconds: 0,
            sha256: sha(oldBytes), bytes: oldBytes.length }] : []),
          { id: 'actual-attachment-' + assetId, seconds: 0,
            sha256: sha(newBytes), bytes: newBytes.length },
        ],
      };
      const recovery = structuredClone(f.recovery);
      recovery.state.quarantines = [{
        ...f.quarantine, id: 'perception:' + jobId, requestId, receiptRef: jobId,
      }];
      f.store.put('attachment-perception-intent', owner, intent);
      const before = JSON.stringify(recovery);
      const context = { kind: 'image-observation' as const, originalSha256: sha(newBytes) };
      const result = f.policy(f.image(), context, { recovery });
      assert(result.allowed);
      assert.equal(result.checked[0].reason, 'different_host_operation');
      assert.deepEqual(result.checked[0].origin, {
        kind: 'attachment-perception-intent', id, sha256: sha(JSON.stringify(intent)),
      });
      assert.equal(result.oldRequestsResolved, false);
      assert.equal(result.oldFeesAssessed, false);
      assert.equal(result.grantsCompletion, false);
      assert.equal(JSON.stringify(recovery), before);
      assert.deepEqual(f.store.get('attachment-perception-intent', id, owner), intent);
      assert(!f.policy(f.image(newBytes, { requestId }), context, { recovery }).allowed);
      for (const patch of [
        { sampledFrames: undefined }, { sampledFrames: [] },
        { sampledFrames: intent.sampledFrames.map((s) => ({ ...s, sha256: 'invalid' })) },
        { sampledFrames: intent.sampledFrames.map((s) => ({ ...s, bytes: 0 })) },
        { sampledFrames: intent.sampledFrames.map((s) => ({ ...s, seconds: 1 })) },
        { sampledFrames: intent.sampledFrames.map((s) => ({ ...s, id: s.id + '-frame-0' })) },
        { sampledAudios: [] }, { sampledAudios: [{ sha256: sha(oldBytes) }] },
        { referenceMotion: {} }, { candidateWindow: {} },
        { purpose: '' }, { purpose: 'score' },
        { projectId: undefined }, { runId: undefined }, { runId: randomUUID() },
        { ownerId: 'another' }, { question: 'changed' }, { sourceSha256: sha('changed') },
        { referenceSha256: sha('changed') }, { jobId: randomUUID() },
      ]) {
        f.store.put('attachment-perception-intent', owner, { ...intent, ...patch });
        assert(!f.policy(f.image(), context, { recovery }).allowed, JSON.stringify(patch));
      }
    }
  }));

test('exact request, same original pixels and transport aliases cannot escape quarantine with a new ID', async () =>
  fixture((f) => {
    for (const [input, originalSha256] of [
      [f.image(oldBytes, { requestId: oldRequest }), sha(oldBytes)],
      [f.image(oldBytes), sha(oldBytes)],
      [f.image(oldBytes), sha('different pre-encoded original')],
    ] as const)
      assert.equal(f.policy(input, { kind: 'image-observation', originalSha256 }).allowed, false);
    const independent = f.policy(f.image(), {
      kind: 'image-observation',
      originalSha256: sha(newBytes),
    });
    assert(independent.allowed);
    assert.equal(independent.checked[0].reason, 'different_actual_media');
    assert.throws(
      () =>
        f.workflow.authorizePerceptionSubmission(owner, f.image(oldBytes), {
          kind: 'image-observation',
          originalSha256: sha(oldBytes),
        }),
      { code: 'GOAL_PERCEPTION_DRAFT_NOT_STARTED', submission: 'not_started' },
    );
  }));

test('an unknown score family requires changed verified source or reference, not a new playtest/request ID', async () =>
  fixture((f) => {
    const requestId = 'visual:' + currentVisualSamplingVersion + ':' + sha('old score');
    f.store.put('visual-assessment-intent', owner, {
      id: requestId,
      projectId: project,
      sessionId: session,
      runId: f.oldRun.id,
      sourceVersion: source,
      referenceVersion: reference,
    });
    const recovery = structuredClone(f.recovery);
    recovery.state.quarantines = [
      { ...f.quarantine, id: 'perception:' + requestId, requestId, receiptRef: requestId },
    ];
    assert.equal(f.policy(f.score(), undefined, { recovery }).allowed, false);
    for (const extra of [
      { sourceVersion: sha('new actual source') },
      { referenceVersion: sha('new original video') },
    ])
      assert.equal(f.policy(f.score(extra), undefined, { recovery }).allowed, true);
  }));

test('the host accepts the same score sampling versions that the assessment service generates and preserves', async () =>
  fixture((f) => {
    for (const version of [...previousVisualSamplingVersions, currentVisualSamplingVersion])
      assert.equal(f.policy(f.score({ requestId: `visual:${version}:${sha(version)}` })).allowed, true);
    assert.equal(f.policy(f.score({ requestId: 'visual:game-visual-v999:' + sha('unknown version') })).allowed, false);
    assert.equal(f.policy(f.score({ purpose: 'vision' })).allowed, false);
  }));

test('missing, foreign and ambiguous original ownership fail closed; original UUID receipts must be bound', async () =>
  fixture((f) => {
    for (const extra of [
      { ownerId: 'other' },
      { projectId: 'other' },
      { sessionId: 'other' },
      { runId: 'missing' },
      { id: sha('wrong original key') },
      { requestId: 'other' },
    ]) {
      f.store.put('image-observation-intent', owner, { ...f.oldIntent, ...extra });
      assert.equal(f.policy().allowed, false, JSON.stringify(extra));
    }
    f.store.put('image-observation-intent', owner, f.oldIntent);
    const recovery = structuredClone(f.recovery);
    recovery.state.quarantines[0] = { ...f.quarantine, id: 'perception:' + randomUUID() };
    assert.equal(f.policy(undefined, undefined, { recovery }).allowed, false);
    const job = recovery.state.quarantines[0].id.slice('perception:'.length);
    f.store.put('image-observation-intent', owner, { ...f.oldIntent, jobId: job });
    recovery.state.quarantines[0].receiptRef = job;
    assert.equal(f.policy(undefined, undefined, { recovery }).allowed, true);
    recovery.state.quarantines[0].receiptRef = randomUUID();
    assert.equal(f.policy(undefined, undefined, { recovery }).allowed, false);
    f.store.remove('image-observation-intent', oldId, owner);
    f.store.put('image-observation-intent', 'other', f.oldIntent);
    assert.equal(f.policy().allowed, false);
  }));

test('current Goal, Main, credit, project and recovery holds are rechecked at the actual draft', async () =>
  fixture((f) => {
    for (const patch of [
      { status: 'paused' },
      { status: 'completed' },
      { currentRunId: randomUUID() },
      { creditState: { status: 'unknown' } },
      { creditState: { status: 'exhausted' } },
      { runtime: { action: 'blocked' } },
    ]) {
      f.store.put('agent-goal', owner, { ...f.goal, ...patch });
      assert.equal(f.policy().allowed, false, JSON.stringify(patch));
    }
    f.store.put('agent-goal', owner, f.goal);
    f.store.put('run', owner, { ...f.run, status: 'completed' });
    assert.equal(f.policy().allowed, false);
    f.store.put('run', owner, f.run);
    f.store.put('project', owner, { id: project, access: 'none', status: 'active' });
    assert.equal(f.policy().allowed, false);
    f.store.put('project', owner, { id: project, access: 'write', status: 'active' });
    for (const status of ['waiting', 'claimed', 'held', 'cancelled'] as const) {
      const recovery = structuredClone(f.recovery);
      recovery.state.status = status;
      assert.equal(f.policy(undefined, undefined, { recovery }).allowed, false);
    }
    assert.equal(
      f.policy(f.score(), { kind: 'image-observation', originalSha256: sha(newBytes) }).allowed,
      false,
    );
    assert.equal(f.policy().allowed, true);
  }));

test('settled recovery permits new perception for the current Main while retaining unknown-request and current-state barriers', async () =>
  fixture((f) => {
    const settled = f.journal.append(owner, f.goal, 'settled', {
      ...f.recovery.state,
      status: 'settled',
      reason: 'Recovery finished; Goal remains active',
    });
    const before = JSON.stringify(f.journal.read(owner, f.goal));
    assert(f.policy(undefined, undefined, { recovery: settled }).allowed);
    assert(
      f.workflow.authorizePerceptionSubmission(owner, f.score(), { kind: 'visual-assessment' })
        ?.allowed,
    );
    assert(
      !f.policy(
        f.image(oldBytes),
        { kind: 'image-observation', originalSha256: sha(oldBytes) },
        { recovery: settled },
      ).allowed,
    );
    for (const holdKind of ['integrity_violation', 'confirmed_loop'] as const)
      assert(
        !f.policy(undefined, undefined, {
          recovery: { ...settled, state: { ...settled.state, holdKind } },
        }).allowed,
      );
    for (const patch of [
      { status: 'paused' },
      { creditState: { status: 'exhausted' } },
      { creditState: { status: 'unknown' } },
      { currentRunId: randomUUID() },
    ]) {
      f.store.put('agent-goal', owner, { ...f.goal, ...patch });
      assert(!f.policy(undefined, undefined, { recovery: settled }).allowed);
    }
    assert.equal(
      JSON.stringify(f.journal.read(owner, f.goal)),
      before,
      'authorization never clears or rewrites recovery history',
    );
  }));

test('private child drafts retain root ownership and cannot outlive cancellation or revoked root permissions', async () =>
  fixture((f) => {
    const task = {
      id: randomUUID(),
      projectId: project,
      sessionId: session,
      goalBinding: { goalId: f.goal.id, contractHash: f.goal.contractHash! },
      status: 'running',
    } as SubAgentTask;
    f.store.put('subagent-task', owner, task);
    f.store.put('project', owner, { id: task.id, access: 'write', status: 'active' });
    const input = f.score({ projectId: task.id, sessionId: task.id, runId: task.id });
    const binding = perceptionSubmissionGoal(f.store, owner, input)!;
    assert.equal(binding.task?.id, task.id);
    assert.equal(f.policy(input, undefined, { binding }).allowed, true);
    f.store.put('subagent-task', owner, { ...task, status: 'cancelled' });
    assert.equal(f.policy(input, undefined, { binding }).allowed, false);
    f.store.put('subagent-task', owner, task);
    f.store.put('project', owner, { id: project, access: 'none', status: 'active' });
    assert.equal(f.policy(input, undefined, { binding }).allowed, false);
    assert.throws(() => perceptionSubmissionGoal(f.store, owner, { ...input, projectId: 'other' }));
  }));

test('Main draft policy supports a pure read facade without scanning all task/history rows', async () =>
  fixture((f) => {
    const readonly = {
      get: f.store.get.bind(f.store),
      db: f.store.db,
      list: () => {
        throw Error('unexpected full-history scan');
      },
    } as unknown as Pick<Store, 'get' | 'list' | 'db'>;
    assert.equal(f.policy(undefined, undefined, { store: readonly }).allowed, true);
    assert.equal(perceptionSubmissionGoal(readonly, owner, f.score())?.goal.id, f.goal.id);
  }));

test('only the actual guarded core execute closure and exact caller may prepare; clones and explicit old requests remain blocked', async () =>
  fixture((f) => {
    const scope = { ownerId: owner, projectId: project, sessionId: session, runId: f.run.id };
    const boundary = createPerceptionEffectBoundary(() => {});
    const tool = registerPerceptionPreparation(
      { name: 'evaluate_game_visuals' } as AgentTool,
      boundary,
      scope,
    );
    const state = f.recovery.state;
    assert.equal(isPerceptionPreparation(tool, tool.name, scope), true);
    assert.deepEqual(projectFailureRecoveryTools(state, [tool], scope), [tool]);
    assert.deepEqual(projectFailureRecoveryTools(state, [{ ...tool }], scope), []);
    assert.deepEqual(projectFailureRecoveryTools(state, [tool], { ...scope, runId: 'other' }), []);
    const op = { name: tool.name, args: {}, preparedTool: tool };
    assert.equal(goalFailureOperationPolicy(state, op, scope).allowed, true);
    assert.equal(
      goalFailureOperationPolicy(state, { ...op, args: { requestId: oldRequest } }, scope).allowed,
      false,
    );
    assert.equal(
      goalFailureOperationPolicy(state, { ...op, preparedTool: { ...tool } }, scope).allowed,
      false,
    );
    const otherKind = structuredClone(state);
    otherKind.quarantines[0].kind = 'external';
    assert.equal(goalFailureOperationPolicy(otherKind, op, scope).allowed, false);
    const fake = registerPerceptionPreparation(
      { name: tool.name } as AgentTool,
      { protocol: 'perception-effect-boundary-v1' },
      scope,
    );
    assert.equal(isPerceptionPreparation(fake, fake.name, scope), false);
    assert.throws(
      () =>
        authorizePerceptionEffect(
          createPerceptionEffectBoundary(async () => {}),
          owner,
          f.score(),
          { kind: 'visual-assessment' },
          'prepare',
        ),
      /synchronously/,
    );
    assert.throws(
      () =>
        authorizePerceptionEffect(
          createPerceptionEffectBoundary(async () => {
            throw Error('async guard failure must remain contained');
          }),
          owner,
          f.score(),
          { kind: 'visual-assessment' },
          'prepare',
        ),
      /synchronously/,
    );
  }));

test('actual image service refuses before intent creation, permits a different image, and only GETs the old lost acknowledgement', async () =>
  fixture(async (f) => {
    const api = Fastify();
    const posts: PerceptionInput[] = [],
      gets: string[] = [],
      jobs = new Map<string, any>();
    api.post('/api/perception', async (request) => {
      const body = perceptionInput.parse(request.body);
      posts.push(body);
      const job = {
        ...body,
        id: randomUUID(),
        model: 'offline-fixture',
        status: 'completed',
        inputManifest: [],
        inputSha256: sha(JSON.stringify(body)),
        createdAt: f.goal.createdAt,
        updatedAt: f.goal.createdAt,
      };
      jobs.set(job.id, job);
      return job;
    });
    api.get('/api/perception/by-request', async (request, reply) => {
      gets.push(request.url);
      return reply.code(404).send({ error: 'Unknown original receipt' });
    });
    api.get('/api/perception/:id', async (request) =>
      jobs.get((request.params as { id: string }).id),
    );
    await api.listen({ host: '127.0.0.1', port: 0 });
    const refs = new ReferenceMediaService(
      f.store,
      f.dir,
      { requireAccess: async () => ({ root: f.dir }) } as unknown as ProjectService,
      {} as IsolatedExecutor,
      api.listeningOrigin,
      { observation: () => {} } as unknown as TraceService,
      undefined,
      (account, input, context) => {
        f.workflow.authorizePerceptionSubmission(account, input, context);
      },
    );
    const invoke = (id: string, bytes: Buffer) =>
      refs.understandImage(
        owner,
        project,
        id,
        source,
        bytes,
        'image/png',
        'fixture-token',
        session,
        f.run.id,
      );
    try {
      const count = f.store.list('image-observation-intent', owner).length;
      await assert.rejects(invoke('same old image under new ID', oldBytes), {
        code: 'GOAL_PERCEPTION_DRAFT_NOT_STARTED',
        submission: 'not_started',
      });
      assert.equal(posts.length, 0);
      assert.equal(f.store.list('image-observation-intent', owner).length, count);
      const result = await invoke('new actual capture', newBytes);
      assert.equal(result.status, 'completed');
      assert.equal(posts.length, 1);
      assert.equal(posts[0].frames[0].data, newBytes.toString('base64'));
      assert.equal(f.store.list('image-observation-intent', owner).length, count + 1);
      await invoke('new actual capture', newBytes);
      assert.equal(posts.length, 1, 'completed native receipt is reused');
      const lostId = sha([owner, api.listeningOrigin, project, 'lost ack', source].join('\0'));
      f.store.put('image-observation-intent', owner, { ...f.oldIntent, id: lostId });
      await assert.rejects(invoke('lost ack', oldBytes), /未重复发送/);
      assert.equal(gets.length, 1);
      assert.equal(posts.length, 1);
      assert.equal(f.journal.read(owner, f.goal)!.sha256, f.recovery.sha256);
    } finally {
      await refs.close();
      await api.close();
    }
  }));

test('actual submission admission is same-turn, one-use and bound to canonical request bytes', async () =>
  fixture(async (f) => {
    const api = Fastify();
    let posts = 0;
    api.post('/api/perception', () => {
      posts++;
      return { ok: true };
    });
    await api.listen({ host: '127.0.0.1', port: 0 });
    const refs = new ReferenceMediaService(
      f.store,
      f.dir,
      {} as ProjectService,
      {} as IsolatedExecutor,
      api.listeningOrigin,
      {} as TraceService,
      undefined,
      (ownerId, input, context) => { f.workflow.authorizePerceptionSubmission(ownerId, input, context); },
    );
    // Exercise the transport boundary directly: callers cannot carry an admission
    // across an await, clone/change its bytes, or submit it twice.
    const boundary = refs as unknown as {
      admitPerception(
        owner: string,
        raw: unknown,
        context: PerceptionEffectContext,
      ): PerceptionInput;
      cloud(path: string, token: string, body: unknown): Promise<unknown>;
    };
    const draft = () => boundary.admitPerception(owner, f.score(), { kind: 'visual-assessment' });
    try {
      const expired = draft();
      await Promise.resolve();
      await assert.rejects(
        boundary.cloud('/api/perception', 'fixture-token', expired),
        /缺少本次实际请求/,
      );
      const changed = draft();
      changed.question += ' changed';
      await assert.rejects(
        boundary.cloud('/api/perception', 'fixture-token', changed),
        /核验后变化/,
      );
      await assert.rejects(
        boundary.cloud('/api/perception', 'fixture-token', { ...draft() }),
        /缺少本次实际请求/,
      );
      const valid = draft();
      const first = boundary.cloud('/api/perception', 'fixture-token', valid);
      await assert.rejects(
        boundary.cloud('/api/perception', 'fixture-token', valid),
        /缺少本次实际请求/,
      );
      await first;
      assert.equal(posts, 1);
    } finally {
      await refs.close();
      await api.close();
    }
  }));
