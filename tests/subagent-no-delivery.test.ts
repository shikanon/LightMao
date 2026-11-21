import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { ReferenceMedia } from '../packages/shared/perception.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import {
  GameCollaborationOrchestrator,
  type GameCollaborationInput,
  type GameRemainingWorkEvidence,
} from '../apps/agent/game-collaboration-orchestrator.ts';
import type {
  GameContractReviewContext,
  GameContractReviewOutcome,
} from '../apps/agent/game-contract-review.ts';
import {
  METHOD_ATTEMPT_KIND,
  NO_DELIVERY_KIND,
  proveNewProjectSearch,
  readNoDeliveryReceipt,
  subagentDigest,
  type SubagentExecutionMethod,
} from '../apps/agent/subagent-no-delivery.ts';
import { nextWindowGuidance } from '../apps/agent/next-window-guidance.ts';
import { confirmSubagentSourceExternalScope } from '../apps/agent/subagent-external-scope.ts';

const h = (s: string) => createHash('sha256').update(s).digest('hex');
const reference = 'd2c43d09-9e66-4474-a2a0-3d954b34d32e';
const referenceSha256 = h('explicit unpaid no-delivery fixture reference identity');
const method: SubagentExecutionMethod = {
  version: 1,
  projectSearchProtocol: 'project-search-v1',
  tools: ['read_file', 'write_file', 'search_project'],
};
async function until(check: () => boolean) {
  for (let n = 0; n < 300; n++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Private workers did not settle');
}
function approved(context: GameContractReviewContext): GameContractReviewOutcome {
  const contract = {
      kind: 'contract' as const,
      id: context.contract.path,
      sha256: context.contract.sha256,
    },
    goal = { kind: 'goal' as const, id: context.goal.id, sha256: context.goal.contractHash! };
  return {
    status: 'approved',
    goalId: context.goal.id,
    goalContractHash: context.goal.contractHash!,
    contractSha256: context.contract.sha256,
    reviewId: h('review:' + context.contract.sha256),
    evidenceSha256: h('evidence'),
    requestSha256: h('request'),
    responseSha256: h('response'),
    reason: 'Private fixture contract is consistent.',
    decision: {
      decision: 'approve',
      summary: 'Known fixture interfaces only, not game acceptance.',
      contradictions: [],
      unknowns: [],
      understanding: [
        {
          fact: 'Keep the canonical user goal.',
          classification: 'constraint',
          critical: true,
          sourceRefs: [goal],
        },
      ],
      sourceRefs: [contract, goal],
    },
  };
}
async function fixture(t: TestContext, childDeclaredTools?: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-no-delivery-')),
    store = new Store(join(dir, 'local.sqlite')),
    executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir),
    traces = new TraceService(store);
  assert((await executor.ready()).available);
  const project = await projects.create('owner', {
    name: 'No-delivery isolated fixture',
    engine: 'Web',
    description: '',
  });
  const now = new Date().toISOString(),
    goal: AgentGoal = {
      id: 'goal',
      sessionId: 'session',
      projectId: project.id,
      objective: '复刻参考游戏视频，独立素材、技能战斗、表现模块和实际试玩持续制作',
      provider: 'demo',
      status: 'active',
      currentRunId: 'parent',
      contractHash: h('user contract'),
      evidencePolicy: 'playtest',
      maxRounds: 12,
      rounds: 7,
      noProgressRounds: 0,
      revision: 1,
      evidence: [],
      createdAt: now,
      updatedAt: now,
    };
  const parent: Run = {
    id: 'parent',
    projectId: project.id,
    sessionId: 'session',
    goalId: goal.id,
    status: 'running',
    mode: 'demo',
    workMode: 'goal',
    prompt: goal.objective,
    startedAt: now,
    text: '',
    referenceIds: [reference],
  };
  store.put('agent-goal', 'owner', goal);
  store.put('run', 'owner', parent);
  // Explicit unit-fixture identity only, never reference pixels, perception or
  // game acceptance. The selected parent reference must exist for the complete
  // task specification to be authenticated before any fixture worker can run.
  store.put<ReferenceMedia>('reference-media', 'owner', {
    id: reference, projectId: project.id, status: 'ready',
    sha256: referenceSha256,
    name: 'Unit reference identity; no media or perception evidence',
    mime: 'video/mp4', bytes: 0, createdAt: now, frames: [], audios: [],
  });
  let childSearch = false,
    childCalls = 0,
    paidConfirmed = true,
    currentMethod: SubagentExecutionMethod | undefined = method;
  const childStarts: string[] = [],
    results: Array<{ name: string; data: unknown }> = [];
  const service = new CollaborationService({
    store,
    dataDir: dir,
    projects,
    executor,
    groundTruth,
    report: (_p, _o, name, data) => results.push({ name, data }),
    runChild: async (ctx) => {
      childCalls++;
      childStarts.push(ctx.task.id);
      await ctx.assertLive();
      traces.start(
        {
          owner: 'owner',
          project: ctx.task.projectId,
          session: ctx.task.sessionId,
          run: ctx.task.id,
        },
        { kind: 'subagent', parentTraceId: ctx.task.parentRunId, goalId: goal.id },
      );
      traces.append('owner', ctx.task.id, {
        kind: 'model.request',
        name: 'Original private wire fixture',
        spanId: ctx.task.id,
        payload: {
          model: 'local-fixture',
          messages: [{ role: 'user', content: 'Inspect the frozen independent module.' }],
          tools: (childDeclaredTools ?? (childSearch
            ? ['read_file', 'write_file', 'search_project']
            : ['read_file', 'write_file']
          )).map((name) => ({
            type: 'function',
            function: { name, parameters: { type: 'object' } },
          })),
        },
      });
      traces.append('owner', ctx.task.id, {
        kind: 'run.finished',
        name: 'Empty independent report',
        spanId: ctx.task.id,
        status: 'reported',
      });
      return { summary: 'No file changes delivered; no quality conclusion.', turns: 8 };
    },
  });
  const archive = new ToolContextArchive(store),
    contract = {
      version: 1,
      reference: { id: reference },
      observedFacts: [{ fact: 'Verified portrait layout', source: 'reference-0' }],
      unknowns: ['Random numeric curve'],
      entry: 'index.html',
      modules: {
        'gameplay/state.js': ['createGameState', 'updateGame'],
        'runtime/render.js': ['render'],
        'main.js': ['integrate'],
      },
      assets: { manifest: 'handoffs/assets/manifest.json' },
    };
  const args = { path: 'docs/game-contract.json', content: JSON.stringify(contract) },
    tool = createProjectTools(project.root, ['write_file'], executor).find(
      (t) => t.name === 'write_file',
    )!;
  const written = await tool.execute('contract', args, new AbortController().signal);
  assert(!(written.details as { failed?: boolean }).failed);
  archive.save(
    { ownerId: 'owner', projectId: project.id, sessionId: 'session', runId: parent.id },
    { id: 'contract', name: 'write_file', arguments: args },
    written,
    false,
    new Date().toISOString(),
  );
  const input: GameCollaborationInput = {
    owner: 'owner',
    token: 'private-unused',
    project: project.id,
    parentRun: parent.id,
    session: 'session',
    mode: 'demo',
    engine: 'web',
    objective: goal.objective,
    referenceIds: [reference],
    goalId: goal.id,
    authorized: true,
  };
  const evidence = (source: string): GameRemainingWorkEvidence => ({
    version: 1,
    projectId: project.id,
    sessionId: 'session',
    goalId: goal.id,
    goalContractHash: goal.contractHash!,
    assessmentId: 'known-completed-score',
    playtestId: 'known-capture',
    sourceSha256: source,
    referenceSources: [{ id: reference, sha256: referenceSha256 }],
    resultSha256: h('parsed result'),
    originalOutputSha256: h('raw result'),
    inputImages: [
      { id: 'reference-0', sha256: h('reference image'), kind: 'reference' },
      { id: 'actual-0', sha256: h('actual image'), kind: 'actual' },
    ],
    score: 60,
    threshold: 85,
    criteria: (['reference', 'hierarchy', 'feedback', 'coherence'] as const).map((criterion) => ({
      criterion,
      score: 60,
      reason: 'Actual low-score fixture evidence, not final acceptance.',
      evidenceIds: ['reference-0', 'actual-0'],
    })),
  });
  const options = {
    store,
    dataDir: dir,
    collaboration: service,
    projects,
    executor,
    reviewContract: async (context: GameContractReviewContext) => approved(context),
    remainingEvidence: async (
      _i: Readonly<GameCollaborationInput>,
      _g: Readonly<AgentGoal>,
      source: string,
    ) => evidence(source),
    externalStateConfirmed: async () => paidConfirmed,
    currentExecutionMethod: async () => currentMethod,
  };
  const orchestrator = new GameCollaborationOrchestrator(options);
  t.after(async () => {
    await service.close();
    await groundTruth.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const finish = async (count: number) => {
    await until(
      () =>
        service.tasks('owner', 'session').length === count &&
        service.tasks('owner', 'session').every((t) => !['queued', 'running'].includes(t.status)),
    );
    await until(() =>
      service
        .tasks('owner', 'session')
        .every((t) => !service.observation('owner', project.id, t.id).activity.workerAttached),
    );
  };
  const initial = async () => {
    const started = await orchestrator.ensure(input);
    assert.equal(started.status, 'started', JSON.stringify(started));
    await finish(3);
    return service.tasks('owner', 'session');
  };
  const cancelAssets = async (origin: 'user' | 'unknown' = 'unknown') => {
    const task = service.tasks('owner', 'session').find((t) => t.role.id === 'assets')!;
    return service.cancel('owner', project.id, task.id, {
      origin,
      reason: 'Protected cancellation fixture.',
    });
  };
  return {
    dir,
    store,
    executor,
    projects,
    project,
    goal,
    parent,
    service,
    traces,
    input,
    options,
    orchestrator,
    initial,
    finish,
    cancelAssets,
    evidence,
    results,
    childCalls: () => childCalls,
    childStarts,
    childSearch: (value: boolean) => {
      childSearch = value;
    },
    paid: (value: boolean) => {
      paidConfirmed = value;
    },
    method: (value: SubagentExecutionMethod | undefined) => {
      currentMethod = value;
    },
  };
}
const native = { skip: process.platform !== 'darwin', timeout: 45000 };

test('ineligible original execution refuses zero-file settlement before any physical scan or external call',
  native, async t => {
    const f = await fixture(t, ['read_file', 'write_file', 'generate_image']);
    const task = (await f.initial()).find(task => task.role.id === 'gameplay')!;
    assert.equal(task.status, 'reported', JSON.stringify(task));
    assert.equal(f.childCalls(), 3, 'All original fixture roles must actually execute before refusal is tested');
    const original = structuredClone(f.service.get('owner', f.project.id, task.id));
    const file = f.executor.file.bind(f.executor);
    let physical = 0, external = 0;
    f.executor.file = ((...args: any[]) => { physical++; return (file as any)(...args); }) as any;
    assert.equal(await f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
      externalStateConfirmed: async () => { external++; return true; },
    }), undefined);
    assert.equal(physical, 0); assert.equal(external, 0);
    assert.deepEqual(f.service.get('owner', f.project.id, task.id), original);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
  });

test('eligible preflight cannot borrow its old execution after asynchronous external confirmation',
  native, async t => {
    const f = await fixture(t);
    const task = (await f.initial()).find(task => task.role.id === 'gameplay')!;
    assert.equal(task.status, 'reported', JSON.stringify(task));
    assert.equal(f.childCalls(), 3, 'Eligible fixture requires actual original executions');
    const original = structuredClone(f.service.get('owner', f.project.id, task.id));
    let confirmations = 0;
    assert.equal(await f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
      externalStateConfirmed: async () => {
        if (++confirmations === 2) {
          const head = f.store.get<any>('trace-head', task.id, 'owner');
          f.store.put('trace-head', 'owner', { ...head, lastHash: h('changed after physical reads') });
        }
        return true;
      },
    }), undefined);
    assert.equal(confirmations, 2);
    assert.deepEqual(f.service.get('owner', f.project.id, task.id), original);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
  });

test(
  'source-empty art cannot be settled as an empty implementation just because external jobs are terminal',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((task) => task.role.id === 'assets')!;
    const original = structuredClone(f.service.get('owner', f.project.id, task.id));
    // This is deliberately only a terminal-state signal. It cannot certify that
    // a completed image has no reusable artifact or that integration occurred.
    const completed = {
      status: 'completed',
      jobId: 'unbilled-artifact-fixture',
      assetId: 'existing-image',
    };
    const settled = await f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
      externalStateConfirmed: async () => completed.status === 'completed',
    });
    assert.equal(settled, undefined);
    assert.deepEqual(f.service.get('owner', f.project.id, task.id), original);
    assert.equal(f.service.taskSettlement('owner', f.project.id, task.id).settled, false);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    assert.equal(completed.assetId, 'existing-image');
  },
);

test(
  'reconciled empty art releases one focused repair window and preserves the original media evidence',
  native,
  async (t) => {
    const f = await fixture(t);
    f.childSearch(true);
    const initial = await f.initial();
    const artist = initial.find((task) => task.role.id === 'assets')!;
    const original = structuredClone(f.service.get('owner', f.project.id, artist.id));
    const effect = {
      id: 'original-art-observation', requestId: 'original-art-request',
      status: 'unknown', originClass: 'authenticated-perception' as const,
      projectId: f.project.id, sessionId: artist.id, runId: artist.id,
      hostAuthenticatedOwnerId: 'owner',
    };
    const orchestrator = new GameCollaborationOrchestrator({
      ...f.options,
      confirmEmptyGameArt: async (_input, task) => {
        const { activity } = f.service.observation('owner', f.project.id, task.id);
        return confirmSubagentSourceExternalScope({
          store: f.store, ownerId: 'owner', task, goal: f.goal, mainRunId: f.parent.id,
          decision: 'rework', emptyGameArtAttempt: true, pending: [{ ...effect }], pendingComplete: true,
          activity: {
            workerAttached: activity.workerAttached, workerStarted: activity.workerStarted,
            merging: activity.merging, cancellationRequested: activity.cancellationRequested,
          },
        });
      },
    });
    const pending = await orchestrator.ensure(f.input);
    assert.equal(pending.status, 'existing');
    assert.deepEqual(f.service.get('owner', f.project.id, artist.id), original);
    assert.equal(f.service.taskSettlement('owner', f.project.id, artist.id).settled, false);

    effect.status = 'completed';
    const originalEffect = { ...effect, resultSha256: h('original approved observation bytes') };
    f.store.put('perception-job', 'owner', originalEffect);
    const resumed = await orchestrator.ensure(f.input);
    assert.equal(resumed.status, 'started', JSON.stringify(resumed));
    assert.equal(resumed.taskIds?.length, 1);
    const replacement = f.service.get('owner', f.project.id, resumed.taskIds![0]);
    assert.equal(replacement.role.id, 'assets');
    assert.notEqual(replacement.id, artist.id);
    assert.match(replacement.objective, /先完成一个已定位的可见素材缺口/);
    const closed = f.service.get('owner', f.project.id, artist.id);
    assert.equal(closed.status, 'stale');
    const receipt = readNoDeliveryReceipt(f.store, 'owner', f.project.id, closed);
    assert.ok(receipt?.mediaEffects);
    assert.equal(receipt.deliveryAccepted, false);
    assert.equal(receipt.filesApplied, false);
    assert.deepEqual(receipt.originalTask, original);
    assert.deepEqual(f.store.get('perception-job', effect.id, 'owner'), originalEffect);
    await f.finish(4);
    const duplicate = await orchestrator.ensure(f.input);
    assert.notEqual(duplicate.status, 'started', JSON.stringify(duplicate));
    assert.equal(f.service.tasks('owner', 'session').length, 4);
  },
);

test(
  'real empty child settles honestly after main source changes, preserves original Task/Trace, and never verifies or merges a delivery',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((t) => t.role.id === 'gameplay')!,
      before = structuredClone(task),
      head = f.store.get('trace-head', task.id, 'owner');
    f.store.put('run', 'owner', { ...f.parent, id: 'another-running-main' });
    assert.equal(
      await f.service.settleNoDelivery('owner', f.project.id, 'another-running-main', task.id, {
        externalStateConfirmed: async () => true,
      }),
      undefined,
    );
    await writeFile(
      join(f.project.root, 'main-new.txt'),
      'Actual parent progress must not invalidate empty-attempt closure.',
    );
    const [a, b] = await Promise.all([
      f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
        externalStateConfirmed: async () => true,
      }),
      f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
        externalStateConfirmed: async () => true,
      }),
    ]);
    assert.equal(a?.status, 'stale');
    assert.equal(b?.status, 'stale');
    assert.equal(a?.summary, before.summary);
    assert.deepEqual(a?.changes, []);
    assert(!a?.verifiedRunId);
    const raw = f.service.get('owner', f.project.id, task.id),
      r = readNoDeliveryReceipt(f.store, 'owner', f.project.id, raw)!;
    assert(r);
    assert.equal(r.deliveryAccepted, false);
    assert.equal(r.filesApplied, false);
    assert.equal(r.coverage, 'source-delta-only');
    assert.equal(r.cloudArtifacts, 'not-assessed');
    assert.match(r.deliveryScopeSha256!, /^[a-f0-9]{64}$/);
    assert.deepEqual(r.originalTask, before);
    assert.equal(r.freshBranchSha256, before.baseSha256);
    assert.notEqual(r.currentSourceSha256, before.baseSha256);
    assert.equal(
      f.service.taskSettlement('owner', f.project.id, task.id).noDelivery?.receiptRef,
      r.id,
    );
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 1);
    assert.deepEqual(f.store.get('trace-head', task.id, 'owner'), head);
    assert.equal(f.childCalls(), 3);
    await assert.rejects(
      () => f.service.verify('owner', f.project.id, f.parent.id, task.id),
      /已汇报/,
    );
    await assert.rejects(
      () =>
        f.service.merge('owner', f.project.id, f.parent.id, task.id, new AbortController().signal),
      /核验/,
    );
    assert.equal(
      await readFile(join(f.project.root, 'main-new.txt'), 'utf8'),
      'Actual parent progress must not invalidate empty-attempt closure.',
    );
    assert.throws(
      () => f.store.put(NO_DELIVERY_KIND, 'owner', { ...r, filesApplied: true }),
      /immutable/,
    );
  },
);

test(
  'actual new search method dispatches fresh independent roles once, preserves unknown assets cancel, and repeated empty output cannot buy another same-method attempt',
  native,
  async (t) => {
    const f = await fixture(t),
      old = await f.initial();
    await f.cancelAssets();
    const protectedAsset = structuredClone(
      f.service.tasks('owner', 'session').find((t) => t.role.id === 'assets')!,
    );
    await writeFile(join(f.project.root, 'main-progress.txt'), 'A real new current baseline.');
    f.childSearch(true);
    const [a, b] = await Promise.all([
      f.orchestrator.ensure(f.input),
      new GameCollaborationOrchestrator(f.options).ensure(f.input),
    ]);
    assert.equal(a.status, 'started', JSON.stringify(a));
    assert.deepEqual(b, a);
    await f.finish(5);
    const fresh = f.service
      .tasks('owner', 'session')
      .filter((t) => !old.some((o) => o.id === t.id));
    assert.deepEqual(fresh.map((t) => t.role.id).sort(), ['framework', 'gameplay']);
    assert(fresh.every((t) => t.objective.includes('先search_project定位当前模块')));
    assert(fresh.every((t) => t.window === 2 && t.baseSha256 !== old[0].baseSha256));
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 2);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 2);
    assert.equal(f.childCalls(), 5);
    const parentSource = await f.executor.file<{ sha256: string }>(
      f.project.root,
      false,
      'fingerprint_project',
      {},
    );
    assert(fresh.every((t) => t.baseSha256 === parentSource.sha256));
    const again = await f.orchestrator.ensure(f.input);
    assert.equal(again.status, 'known_terminal');
    assert.equal(f.childCalls(), 5);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 4);
    const plan = f.service.plan('owner', 'session')!;
    const guidance = nextWindowGuidance({
      enabled: true,
      optedOut: false,
      goal: f.goal,
      plan,
      tasks: f.service.tasks('owner', 'session'),
      hostSettled: (t) => f.service.taskSettlement('owner', f.project.id, t.id).settled,
    });
    assert.equal(guidance?.recommendation, 'advance_window');
    assert(guidance?.instruction.includes('无交付不等于任务完成'));
    await writeFile(
      join(f.project.root, 'source-only-change.txt'),
      'Source changes are not methods.',
    );
    const restart = new GameCollaborationOrchestrator({
      ...f.options,
      remainingEvidence: async (_i, _g, source) => ({
        ...f.evidence(source),
        assessmentId: 'new-job-id',
        originalOutputSha256: h('new prose'),
        criteria: f
          .evidence(source)
          .criteria.map((c) => ({ ...c, reason: 'Paraphrased criterion' })),
      }),
    });
    assert.equal((await restart.ensure(f.input)).status, 'known_terminal');
    assert.equal(f.childCalls(), 5);
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 2);
    assert.deepEqual(f.service.get('owner', f.project.id, protectedAsset.id), protectedAsset);
  },
);

test(
  'user-cancelled roles stay vetoed while another independently eligible role uses its proven method',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial();
    await f.cancelAssets('user');
    const gameplay = tasks.find((t) => t.role.id === 'gameplay')!;
    await f.service.cancel('owner', f.project.id, gameplay.id, {
      origin: 'user',
      reason: 'User stops this role.',
    });
    f.childSearch(true);
    const result = await f.orchestrator.ensure(f.input);
    assert.equal(result.status, 'started', JSON.stringify(result));
    await f.finish(4);
    const fresh = f.service
      .tasks('owner', 'session')
      .filter((t) => !tasks.some((o) => o.id === t.id));
    assert.deepEqual(
      fresh.map((t) => t.role.id),
      ['framework'],
    );
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 1);
  },
);

test(
  'missing host callbacks, unavailable new method or uncertain paid state cannot settle/retry through claims in text',
  native,
  async (t) => {
    const f = await fixture(t);
    const tasks = await f.initial();
    await f.cancelAssets();
    const missing = new GameCollaborationOrchestrator({
      ...f.options,
      currentExecutionMethod: undefined,
    });
    await missing.ensure(f.input);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    f.paid(false);
    await f.orchestrator.ensure(f.input);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    assert.equal(f.childCalls(), 3);
    f.paid(true);
    f.method(undefined);
    const closed = await f.orchestrator.ensure(f.input);
    assert.equal(closed.status, 'known_terminal');
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 2);
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 0);
    assert.equal(f.childCalls(), 3);
    f.method({ ...method, tools: ['read_file', 'write_file'] });
    assert.equal((await f.orchestrator.ensure(f.input)).status, 'known_terminal');
    assert.equal(f.childCalls(), 3);
    assert(
      tasks
        .filter((t) => t.role.id !== 'assets')
        .every((t) => f.service.get('owner', f.project.id, t.id).status === 'stale'),
    );
  },
);

test(
  'private edits and false branch/base metadata refuse empty settlement; naked stale/ref is not a trusted settled result',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((t) => t.role.id === 'gameplay')!,
      branch = f.projects.get(task.id, 'owner');
    await writeFile(join(branch.root, 'outside.txt'), 'Private external edit after report.');
    assert.equal(
      await f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
        externalStateConfirmed: async () => true,
      }),
      undefined,
    );
    assert.equal(f.service.get('owner', f.project.id, task.id).status, 'reported');
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    f.store.put('subagent-task', 'owner', {
      ...task,
      status: 'stale',
      noDeliveryReceiptRef: 'f'.repeat(64),
    });
    assert.equal(f.service.taskSettlement('owner', f.project.id, task.id).settled, false);
    const guide = nextWindowGuidance({
      enabled: true,
      optedOut: false,
      goal: f.goal,
      plan: f.service.plan('owner', 'session'),
      tasks: f.service.tasks('owner', 'session'),
      hostSettled: (t) => f.service.taskSettlement('owner', f.project.id, t.id).settled,
    });
    assert.equal(guide?.recommendation, 'reconcile_current');
  },
);

test(
  'a real user cancel during external-state await wins over late empty settlement and keeps immutable provenance',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((t) => t.role.id === 'gameplay')!;
    let calls = 0,
      release!: () => void,
      reached!: () => void;
    const ready = new Promise<void>((r) => (reached = r)),
      hold = new Promise<void>((r) => (release = r));
    const closing = f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
      externalStateConfirmed: async () => {
        if (++calls === 2) {
          reached();
          await hold;
        }
        return true;
      },
    });
    await ready;
    await f.service.cancel('owner', f.project.id, task.id, {
      origin: 'user',
      reason: 'User cancels during host inspection.',
    });
    const cancelled = structuredClone(f.service.get('owner', f.project.id, task.id)),
      provenance = f.store.get('subagent-cancellation', task.id, 'owner');
    release();
    assert.equal(await closing, undefined);
    assert.deepEqual(f.service.get('owner', f.project.id, task.id), cancelled);
    assert.deepEqual(f.store.get('subagent-cancellation', task.id, 'owner'), provenance);
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    assert.equal(f.childCalls(), 3);
  },
);

test(
  'main stop and new Goal contracts during an awaited probe do not create settlement records or new workers',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((t) => t.role.id === 'framework')!;
    let release!: () => void, reached!: () => void;
    const ready = new Promise<void>((r) => (reached = r)),
      hold = new Promise<void>((r) => (release = r));
    const pending = f.service.settleNoDelivery('owner', f.project.id, f.parent.id, task.id, {
      externalStateConfirmed: async () => {
        reached();
        await hold;
        return true;
      },
    });
    await ready;
    await f.service.cancelParent(f.parent.id, { origin: 'host', reason: 'Parent stopped.' });
    f.store.put('agent-goal', 'owner', { ...f.goal, contractHash: h('new real user constraints') });
    release();
    assert.equal(await pending, undefined);
    assert.equal(f.service.get('owner', f.project.id, task.id).status, 'reported');
    assert.equal(f.store.list(NO_DELIVERY_KIND, 'owner').length, 0);
    assert.equal(f.childCalls(), 3);
  },
);

test(
  'new-method proof needs a complete hash-bound old wire; prior search exposure or damaged payload cannot mint a retry',
  native,
  async (t) => {
    const f = await fixture(t),
      tasks = await f.initial(),
      task = tasks.find((t) => t.role.id === 'framework')!;
    assert(proveNewProjectSearch(f.store, 'owner', task, method));
    assert.equal(proveNewProjectSearch(f.store, 'other-owner', task, method), undefined);
    const event = f.store
        .list<any>('trace-event', 'owner')
        .find((e) => e.traceId === task.id && e.kind === 'model.request'),
      payload = f.store.get<any>('trace-payload', event.payloadRef, 'owner');
    f.store.put('trace-payload', 'owner', { ...payload, text: payload.text + ' ' });
    assert.equal(proveNewProjectSearch(f.store, 'owner', task, method), undefined);
    f.store.put('trace-payload', 'owner', payload);
    f.childSearch(true);
    const later = await f.service.delegate(
      'owner',
      'unused',
      'session',
      f.project.id,
      f.parent.id,
      'demo',
      {
        roleId: 'framework',
        objective: 'Independent observed task.',
        acceptance: 'Only report actual evidence.',
        writePaths: task.writePaths,
      },
    );
    await f.finish(4);
    assert.equal(
      proveNewProjectSearch(
        f.store,
        'owner',
        f.service.get('owner', f.project.id, later.id),
        method,
      ),
      undefined,
    );
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 0);
  },
);

test(
  'role permission revocation during current-contract review prevents method claim and paid worker dispatch',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.initial();
    await f.cancelAssets();
    const orchestrator = new GameCollaborationOrchestrator({
      ...f.options,
      reviewContract: async (context) => {
        f.method(undefined);
        return approved(context);
      },
    });
    const result = await orchestrator.ensure(f.input);
    assert.equal(result.status, 'known_terminal');
    assert.equal(result.reason, 'method_authority_or_original_proof_changed');
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 0);
    assert.equal(f.childCalls(), 3);
  },
);

test(
  'a partial method dispatch keeps sealed claims and actual task IDs after restart, with no unknown replay',
  native,
  async (t) => {
    const f = await fixture(t);
    await f.initial();
    await f.cancelAssets();
    f.childSearch(true);
    const delegate = f.service.delegate.bind(f.service);
    let calls = 0;
    f.service.delegate = async (...args) => {
      if (++calls === 2) throw Error('Known fixture host failure after first dispatch.');
      return delegate(...args);
    };
    const result = await f.orchestrator.ensure(f.input);
    assert.equal(result.status, 'needs_reconcile');
    await f.finish(4);
    const beforeCalls = f.childCalls(),
      beforeTasks = f.service.tasks('owner', 'session').map((t) => t.id);
    assert.equal(f.store.list(METHOD_ATTEMPT_KIND, 'owner').length, 2);
    f.service.delegate = delegate;
    const restart = new GameCollaborationOrchestrator(f.options);
    const after = await restart.ensure(f.input);
    assert.equal(after.status, 'needs_reconcile');
    assert.equal(f.childCalls(), beforeCalls);
    assert.deepEqual(
      f.service.tasks('owner', 'session').map((t) => t.id),
      beforeTasks,
    );
  },
);
