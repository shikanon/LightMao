import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, access } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, AgentPlan, PlaytestJob, Run } from '../packages/shared/types.ts';
import { Agent } from '@earendil-works/pi-agent-core';
import { createServer } from 'node:http';
import { arkStream, gatewayModel } from '../apps/agent/provider.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { CollaborationService, type ChildContext } from '../apps/agent/collaboration.ts';
import {
  GameCollaborationOrchestrator,
  parseFrozenGameContract,
  remainingGameWork,
  type GameCollaborationInput,
  type GameRemainingWorkEvidence,
} from '../apps/agent/game-collaboration-orchestrator.ts';
import { createProjectTools } from '../apps/agent/sandbox.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { readSubagentIntake } from '../apps/agent/subagent-intake.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { createFrontendEngineTools } from '../apps/agent/frontend-engine-tools.ts';
import { hasFrozenSourceImplementationContract } from '../apps/agent/subagent-source-contract.ts';
import { gameFunctionalSliceContractKind } from '../apps/agent/game-functional-slice-contract.ts';
import {
  GameContractReviewService,
  type GameContractModelRequest,
  type GameContractReviewInput,
  type GameContractReviewContext,
  type GameContractReviewOutcome,
} from '../apps/agent/game-contract-review.ts';

const referenceId = 'f2c93190-57cc-4b66-9dc3-63f5a033183d';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const contract = () => ({
  version: 1,
  reference: { id: referenceId },
  observedFacts: [
    {
      seconds: 1.5,
      fact: 'Actual reference has a fixed portrait battle viewport',
      source: 'frame-1',
    },
  ],
  unknowns: ['Precise random drop probabilities'],
  modules: {
    'gameplay/engine.js': ['createGameState', 'updateGame', 'selectBattleSkill'],
    'runtime/render.js': ['createRenderer', 'render', 'hitTest'],
    'main.js': ['boot and integrate'],
  },
  assets: { dir: 'assets/generated', heroPivot: [0.5, 0.85] },
  entry: 'index.html',
});

test('explicit dependency declarations diagnose missing producers and cross-role cycles before dispatch', () => {
  const base = { ...contract(), modules: {
    rules: { path: 'gameplay/rules.js', owner: 'gameplay' },
    view: { path: 'runtime/render.js', owner: 'framework', dependsOn: ['rules'] },
    main: { path: 'index.html', owner: 'main' },
  } };
  const graph = parseFrozenGameContract(JSON.stringify(base), '复刻完整游戏', 'web').dependencyGraph;
  assert.deepEqual(graph.roles.find(r => r.roleId === 'framework')?.dependsOnRoles, ['gameplay']);
  assert.throws(() => parseFrozenGameContract(JSON.stringify({ ...base, modules: {
    ...base.modules, view: { ...base.modules.view, dependsOn: ['unassigned'] },
  } }), '复刻完整游戏', 'web'), /生产者未声明/u);
  assert.throws(() => parseFrozenGameContract(JSON.stringify({ ...base, modules: {
    ...base.modules, rules: { ...base.modules.rules, dependsOn: ['view'] },
  } }), '复刻完整游戏', 'web'), /依赖循环/u);
  const events = parseFrozenGameContract(JSON.stringify({ ...base, modules: {
    ...base.modules, view: { path: 'runtime/render.js', owner: 'framework' },
  }, events: { hit: { producer: { path: 'gameplay/rules.js', method: 'press' },
    consumers: [{ path: 'runtime/render.js', method: 'draw' }], payload: { hp: 'number' } } } }),
  '同义改写完整游戏目标', 'web').dependencyGraph;
  assert.deepEqual(events.roles, graph.roles);
});

for (const scenario of ['valid', 'concurrent-host', 'reported-only', 'verified-only', 'changed-main', 'missing-receipt',
  'changed-goal', 'changed-contract', 'changed-wait', 'plan-changed'] as const)
  test('native host waiting dependency boundary: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      let executor: IsolatedExecutor;
      const rules = 'export function press(state,key){if(key!=="Space"||state.hp<=0)return null;' +
        'state.hp-=2;state.phase="hit";return {hp:state.hp,phase:state.phase,at:0.125};}\n';
      const render = 'import {press} from "../gameplay/rules.js";' +
        'export function frame(state,key,canvas){const hit=press(state,key);if(!hit)return null;' +
        'canvas.fillStyle="#ff2244";canvas.fillRect(0,0,state.hp*10,8);return hit;}\n';
      const audio = 'export function samples(hit){if(!hit||hit.phase!=="hit")return new Float32Array(0);' +
        'return Float32Array.from({length:480},(_,i)=>Math.sin(2*Math.PI*440*i/48000)*(1-i/480)*0.4);}\n';
      const f = await fixture(false, false, false, async ctx => {
        if (ctx.task.role.id === 'gameplay') {
          await executor.file(ctx.project.root, true, 'write_file',
            { path: 'gameplay/rules.js', content: rules }, ctx.signal);
        } else if (ctx.task.role.id === 'framework') {
          assert.equal(await executor.file(ctx.project.root, false, 'read_file',
            { path: 'gameplay/rules.js' }, ctx.signal), rules);
          for (const [path, content] of [['runtime/render.js', render], ['runtime/audio.js', audio]])
            await executor.file(ctx.project.root, true, 'write_file', { path, content }, ctx.signal);
        }
        return { summary: 'Free isolated native worker fixture; full game acceptance unproven.', turns: 1 };
      }, true);
      executor = f.executor;
      let concurrentStore: Store | undefined;
      try {
        const frozen = { ...contract(), modules: {
          rules: { path: 'gameplay/rules.js', owner: 'gameplay', exports: ['press'] },
          feedback: { paths: ['runtime/render.js', 'runtime/audio.js'], owner: 'framework',
            dependsOn: ['rules'], exports: ['frame', 'samples'] },
          main: { path: 'index.html', owner: 'main' },
        } };
        await f.writeContract(frozen);
        const initial = await f.orchestrator.ensure(f.input);
        assert.equal(initial.status, 'started', initial.reason);
        const pending = initial.dependencyWaiting!;
        assert.equal(pending.length, 1);
        const reservedId = pending[0].taskId;
        assert.equal(f.store.get('subagent-task', reservedId, 'owner'), undefined);
        assert(!f.collaboration.leases.list('owner', f.project.id).some(l => l.holder === reservedId));
        const upstream = f.collaboration.tasks('owner', 'session').find(t => t.role.id === 'gameplay')!;
        await f.collaboration.wait('owner', f.project.id, upstream.id, 25);
        assert.equal(f.collaboration.get('owner', f.project.id, upstream.id).status, 'reported');
        assert.equal((await f.orchestrator.ensure(f.input)).status, 'existing');
        assert(!f.starts.some(ctx => ctx.task.role.id === 'framework'), 'reported status cannot release a consumer');
        assert.equal((await f.orchestrator.guardMainImplementationWrite(f.input, {
          name: 'write_file', arguments: { path: 'runtime/render.js', content: 'replacement' },
        }))?.not_executed, true, 'no lease does not abandon the waiting responsibility');
        if (scenario === 'reported-only') return;
        await f.collaboration.verify('owner', f.project.id, f.parent.id, upstream.id);
        assert.equal((await f.orchestrator.ensure(f.input)).status, 'existing');
        assert(!f.starts.some(ctx => ctx.task.role.id === 'framework'), 'verify without CAS integration cannot release');
        if (scenario === 'verified-only') return;
        await f.collaboration.merge('owner', f.project.id, f.parent.id, upstream.id, new AbortController().signal);
        const originalIntent = f.store.get<any>('game-collaboration-dispatch', initial.intentId!, 'owner')!;
        if (scenario === 'changed-main')
          await executor.file(f.project.root, true, 'write_file', { path: 'gameplay/rules.js', content: rules + '//changed' });
        if (scenario === 'missing-receipt') {
          const merged = f.store.get<any>('subagent-task', upstream.id, 'owner')!;
          delete merged.integratedDelivery;
          f.store.put('subagent-task', 'owner', merged);
        }
        if (scenario === 'changed-goal')
          f.store.put('agent-goal', 'owner', { ...f.goal, contractHash: 'b'.repeat(64) });
        if (scenario === 'changed-contract') await f.writeContract({ ...frozen, unknowns: ['explicit changed API'] });
        if (scenario === 'changed-wait') {
          assert.throws(() => f.store.remove('game-dependency-wait-v1', pending[0].waitId, 'owner'),
            /immutable game dependency/u);
          const changed = { ...originalIntent, sourceSha256: 'c'.repeat(64) };
          f.store.put('game-collaboration-dispatch', 'owner', changed);
        }
        if (scenario === 'plan-changed') {
          const plan = f.collaboration.plan('owner', 'session')!;
          f.store.put('collaboration-plan', 'owner', { ...plan, revision: plan.revision + 1 });
        }
        const restarted = new GameCollaborationOrchestrator(f.options);
        let result: Awaited<ReturnType<typeof restarted.ensure>> | undefined;
        try {
          if (scenario === 'concurrent-host') {
            concurrentStore = new Store(join(f.dir, 'local.sqlite'));
            const competing = new GameCollaborationOrchestrator({ ...f.options, store: concurrentStore });
            [result] = await Promise.all([restarted.ensure(f.input), competing.ensure(f.input)]);
          } else result = await restarted.ensure(f.input);
        } catch (error) {
          assert.equal(scenario, 'changed-wait'); assert.match((error as Error).message, /等待职责/u);
        }
        if (scenario !== 'valid' && scenario !== 'concurrent-host') {
          assert.equal(f.store.get('subagent-task', reservedId, 'owner'), undefined, result?.reason);
          assert(!f.starts.some(ctx => ctx.task.role.id === 'framework'));
          assert(!f.collaboration.leases.list('owner', f.project.id).some(l => l.holder === reservedId));
          return;
        }
        assert.equal(result!.status, 'existing', result!.reason);
        const consumer = await f.collaboration.wait('owner', f.project.id, reservedId, 25);
        assert.equal(consumer.status, 'reported', consumer.summary);
        assert.deepEqual(consumer.dependsOn, [upstream.id]);
        assert(consumer.consumedDependencies && consumer.dependencyPreparation);
        assert.equal(f.store.list<any>('game-dependency-preparation-v1', 'owner')
          .filter(p => p.taskId === reservedId).length, 1, 'competing hosts cannot prepare the same responsibility twice');
        assert.notEqual(consumer.sourceBinding!.sourceSha256, originalIntent.sourceSha256);
        assert.equal(f.store.get<any>('game-collaboration-dispatch', initial.intentId!, 'owner').sourceSha256,
          originalIntent.sourceSha256, 'original frozen source is never rewritten');
        await restarted.ensure(f.input);
        assert.equal(f.starts.filter(ctx => ctx.task.id === reservedId).length, 1, 'repeated ensure does not duplicate workers');
        await f.collaboration.verify('owner', f.project.id, f.parent.id, reservedId);
        await f.collaboration.merge('owner', f.project.id, f.parent.id, reservedId, new AbortController().signal);
        const { pathToFileURL } = await import('node:url');
        const view = await import(pathToFileURL(join(f.project.root, 'runtime/render.js')).href);
        const sound = await import(pathToFileURL(join(f.project.root, 'runtime/audio.js')).href);
        const state = { hp: 6, phase: 'idle' }, draws: number[][] = [];
        const canvas = { fillStyle: '', fillRect: (...args: number[]) => draws.push(args) };
        assert.equal(view.frame(state, 'Other', canvas), null);
        assert.equal(state.hp, 6); assert.equal(draws.length, 0);
        const hit = view.frame(state, 'Space', canvas);
        assert.equal(state.hp, 4); assert.equal(state.phase, 'hit');
        assert.deepEqual(draws, [[0, 0, 40, 8]]);
        assert.equal(canvas.fillStyle, '#ff2244');
        const pcm = sound.samples(hit);
        assert.equal(pcm.length, 480);
        assert(pcm.some((value: number) => Math.abs(value) > 0.1));
        assert.equal(sound.samples(null).length, 0);
        assert(f.events.some(e => e.data.event === 'dependency-wait-arbitration'));
      } finally { concurrentStore?.close(); await f.close(); }
    });
function reviewed(
  context: GameContractReviewContext,
  approved: boolean,
): GameContractReviewOutcome {
  const source = {
    kind: 'contract' as const,
    id: context.contract.path,
    sha256: context.contract.sha256,
  };
  const goalSource = {
    kind: 'goal' as const,
    id: context.goal.id,
    sha256: context.goal.contractHash!,
  };
  return {
    status: approved ? 'approved' : 'rejected',
    goalId: context.goal.id,
    goalContractHash: context.goal.contractHash!,
    contractSha256: context.contract.sha256,
    reviewId: hash('fixture-review:' + context.contract.sha256),
    evidenceSha256: hash('fixture-attested-reference'),
    requestSha256: hash('fixture-domain-request'),
    responseSha256: hash('fixture-domain-original-response'),
    reason: approved
      ? 'The fixture review found no contradictions.'
      : '合同记录的观察数量与玩法设计矛盾，需要主Agent自行修订。',
    decision: {
      decision: approved ? 'approve' : 'reject',
      summary: approved ? 'Consistent fixture contract.' : 'Observed count differs from design.',
      contradictions: approved
        ? []
        : [
            {
              contractPaths: ['/observedFacts/0/count', '/gameDesign/picks'],
              claim: 'Each stage records 3 picks.',
              conflict: 'Design accepts only 1 pick.',
              sourceRefs: [source],
            },
          ],
      unknowns: [],
      understanding: [
        {
          fact: 'Preserve the canonical user goal.',
          classification: 'constraint',
          critical: true,
          sourceRefs: [goalSource],
        },
      ],
      sourceRefs: [source, goalSource],
    },
  };
}

for (const scenario of [
  'prepared', 'reused', 'revoked', 'contract-race', 'library-tampered',
  'different-library', 'rejected', 'historical', 'Web', 'Godot',
] as const) test('native initial source dependency boundary: ' + scenario,
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture();
    try {
      let installs = 0;
      const archive = new ToolContextArchive(f.store);
      const family = scenario === 'Web' || scenario === 'Godot' ? scenario : 'Three.js';
      if (scenario === 'historical') {
        assert.equal((await f.orchestrator.ensure(f.input)).status, 'started');
      }
      f.store.put('project', 'owner', { ...f.project, engine: family });
      if (scenario === 'reused') {
        const [tool] = createFrontendEngineTools({ root: f.project.root, executor: f.executor,
          allowed: ['prepare_frontend_engine'], beforeCommit: async () => {} });
        await tool.execute('existing-native-library', { engine: 'threejs', outputDir: 'runtime/three' });
      }
      if (scenario === 'different-library') {
        await mkdir(join(f.project.root, 'vendor/three'), { recursive: true });
        await writeFile(join(f.project.root, 'vendor/three/three.mjs'), 'preserved user version');
      }
      const orchestrator = scenario === 'rejected'
        ? new GameCollaborationOrchestrator({ ...f.options,
            reviewContract: async context => reviewed(context, false) })
        : f.orchestrator;
      const input: GameCollaborationInput = {
        ...f.input, engine: scenario === 'Godot' ? 'godot' : 'web',
      };
      const install = async ({ outputDir, assertBoundary }: {
        outputDir: string; assertBoundary: () => Promise<void>;
      }) => {
        installs++;
        const [tool] = createFrontendEngineTools({ root: f.project.root, executor: f.executor,
          allowed: ['prepare_frontend_engine'],
          beforeCommit: async () => {
            if (scenario === 'revoked') throw Error('native writer permission revoked');
            if (scenario === 'contract-race' && installs === 1)
              await f.writeContract({ ...contract(), unknowns: ['changed after independent review'] });
            await assertBoundary();
          },
        });
        const args = { engine: 'threejs', outputDir };
        const result = await tool.execute('shared-native-library', args);
        const detail = archive.save({
          ownerId: 'owner', projectId: f.project.id, sessionId: f.goal.sessionId, runId: f.parent.id,
        }, { id: 'shared-native-library', name: tool.name, arguments: args }, result, false, new Date().toISOString());
        if (scenario === 'library-tampered')
          await writeFile(join(f.project.root, outputDir, 'three.mjs'), 'changed after tool receipt');
        return { toolDetailRef: detail.id, reused: JSON.parse(result.content
          .filter(part => part.type === 'text').map(part => part.text).join('\n')).reused };
      };
      const result = await orchestrator.ensure(input, install);
      if (['revoked', 'contract-race', 'library-tampered', 'different-library'].includes(scenario)) {
        assert.equal(result.status, 'needs_reconcile', result.reason);
        assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
        assert.equal(f.collaboration.plan('owner', 'session'), undefined);
        assert.equal(installs, 1);
        assert.equal((await orchestrator.ensure(input, install)).status, 'needs_reconcile');
        assert.equal(installs, 1, 'unknown or failed initial preparation never replays automatically');
        if (scenario === 'revoked' || scenario === 'contract-race')
          await assert.rejects(access(join(f.project.root, 'vendor/three')));
        if (scenario === 'different-library')
          assert.equal(await readFile(join(f.project.root, 'vendor/three/three.mjs'), 'utf8'),
            'preserved user version');
        return;
      }
      if (scenario === 'rejected') {
        assert.equal(result.status, 'waiting_contract');
        assert.equal(result.nextAction, 'correct_contract');
        assert.equal(installs, 0);
        await assert.rejects(access(join(f.project.root, 'vendor')));
        return;
      }
      if (scenario === 'historical' || scenario === 'Web' || scenario === 'Godot') {
        assert.equal(result.status, scenario === 'historical' ? 'existing' : 'started');
        assert.equal(installs, 0);
        assert.equal(result.sourceDependency, undefined);
        await assert.rejects(access(join(f.project.root, 'vendor')));
        return;
      }
      assert.equal(result.status, 'started', result.reason);
      assert.equal(installs, 1);
      assert.equal(result.sourceDependency?.version, '0.187.0');
      assert.equal(result.sourceDependency?.grantsAcceptance, false);
      assert.equal(result.sourceDependency?.reused, scenario === 'reused');
      const expected = scenario === 'reused' ? 'runtime/three/three.mjs' : 'vendor/three/three.mjs';
      assert.equal(result.sourceDependency?.importPath, expected);
      if (scenario === 'reused') await assert.rejects(access(join(f.project.root, 'vendor')));
      const intent = f.store.list<{ baselineRoot: string }>('game-collaboration-dispatch', 'owner')[0];
      const baseline = await f.executor.file<EngineSnapshot>(intent.baselineRoot, false, 'fingerprint_project', {});
      for (const file of result.sourceDependency!.files) {
        assert.equal(baseline.files.find(entry => entry.path === file.path)?.sha256, file.sha256);
        assert.equal(hash(await readFile(join(intent.baselineRoot, file.path), 'utf8')), file.sha256);
      }
      const tasks = f.collaboration.tasks('owner', 'session');
      assert.equal(tasks.length, 3);
      assert(tasks.every(task => task.sourceBinding?.sourceSha256 === baseline.sha256));
      assert(tasks.every(task => task.objective.includes(expected) &&
        task.objective.includes(result.sourceDependency!.toolDetailRef)));
      assert.equal((await orchestrator.ensure(input, install)).status, 'existing');
      assert.equal(installs, 1);
    } finally { await f.close(); }
  });

function remainingEvidence(
  input: Readonly<Pick<GameCollaborationInput, 'project' | 'session' | 'goalId' | 'referenceIds'>>,
  goal: Readonly<Pick<AgentGoal, 'id' | 'contractHash'>>,
  sourceSha256: string,
): GameRemainingWorkEvidence {
  return {
    version: 1,
    projectId: input.project,
    sessionId: input.session,
    goalId: goal.id,
    goalContractHash: goal.contractHash!,
    assessmentId: 'completed-assessment',
    playtestId: 'actual-playtest',
    sourceSha256,
    referenceSources: input.referenceIds.map((id) => ({ id, sha256: hash('fixture-video:' + id) })),
    resultSha256: hash('actual-parsed-assessment'),
    originalOutputSha256: hash('actual-original-assessment-output'),
    inputImages: [
      { id: 'reference-0', kind: 'reference', sha256: hash('reference-image-bytes') },
      { id: 'actual-0', kind: 'actual', sha256: hash('actual-capture-image-bytes') },
    ],
    score: 60,
    threshold: 85,
    criteria: ['reference', 'hierarchy', 'feedback', 'coherence'].map((criterion) => ({
      criterion: criterion as GameRemainingWorkEvidence['criteria'][number]['criterion'],
      score: 60,
      reason: 'Observed remaining visual gap; fixture does not assert final acceptance.',
      evidenceIds: ['actual-0', 'reference-0'],
    })),
  };
}

function passingFixturePlaytest(input: Readonly<GameCollaborationInput>, assessment: GameRemainingWorkEvidence): PlaytestJob {
  const at = new Date().toISOString();
  const observed = {
    provenance: 'game-declared-untrusted' as const,
    observationId: 'won-then-restarted',
    observedAt: at,
    step: 9,
    sourceSha256: assessment.sourceSha256,
    evidenceRef: 'stop-match.json',
    evidenceSha256: hash('actual observation'),
    evidenceBytes: 80,
  };
  const ending = { field: 'phase', op: 'eq' as const, value: 'ready' };
  return {
    id: assessment.playtestId,
    projectId: input.project,
    sessionId: input.session,
    runId: input.parentRun,
    requestId: 'fixture-inputs',
    goal: 'Win and restart using the controls',
    startedAt: at,
    endedAt: at,
    status: 'passed',
    previewId: 'fixture-preview',
    sourceSha256: assessment.sourceSha256,
    steps: 9,
    inputActions: 8,
    requestIds: [],
    stopWhen: { all: [ending] },
    completionReason: 'stop-when',
    stopEvidence: {
      match: observed,
      satisfied: true,
      requestedHoldMs: 0,
      holdObservedMs: 0,
      holdSamples: 1,
      timing: 'observation-and-capture; sampled-hold',
      lastObservationId: observed.observationId,
    },
    assertions: [
      { field: 'wins', op: 'eq', value: 1, timing: 'ever', passed: true, evidence: observed },
      { ...ending, timing: 'final', passed: true },
    ],
  };
}

async function cancelFixtureTasks(
  f: Awaited<ReturnType<typeof fixture>>,
  userRoles: readonly string[] = [],
) {
  const tasks = f.collaboration
    .tasks('owner', 'session')
    .filter((task) => task.status === 'queued' || task.status === 'running');
  assert(tasks.length, 'The fixture must have actual pending work to cancel');
  await until(
    () => tasks.filter((task) => f.releases.has(task.id)).length === Math.min(2, tasks.length),
    () =>
      'Current fixture workers did not reach runChild: ' +
      JSON.stringify(
        f.collaboration
          .tasks('owner', 'session')
          .filter((task) => tasks.some((target) => target.id === task.id))
          .map((task) => ({
            id: task.id,
            window: task.window,
            status: task.status,
            inRunChild: f.releases.has(task.id),
          })),
      ),
  );
  // This helper establishes a settled worker phase, not cancellation during
  // initialization (covered by CollaborationService's separate race tests).
  // Fence the queued sibling first so cancelling a running worker cannot start
  // another clone between two fixture cancellation calls.
  const ordered = tasks.toSorted(
    (a, b) => Number(f.releases.has(a.id)) - Number(f.releases.has(b.id)),
  );
  for (const task of ordered) {
    const stopped = await f.collaboration.cancel('owner', f.project.id, task.id, {
      origin: userRoles.includes(task.role.id) ? 'user' : 'host',
      code: 'FIXTURE_KNOWN_TERMINATION',
      reason: 'Explicit fixture cancellation.',
    });
    assert.equal(
      stopped.status,
      'cancelled',
      'Awaited fixture cancellation must preserve its terminal state',
    );
  }
  assert(
    f.collaboration
      .tasks('owner', 'session')
      .filter((task) => tasks.some((target) => target.id === task.id))
      .every((task) => task.status === 'cancelled'),
    'All targeted workers must be settled before another plan',
  );
}

async function deliverFixtureWindow(
  f: Awaited<ReturnType<typeof fixture>>,
  window: number,
  merge: boolean,
  leaveReported?: string,
) {
  const tasks = f.collaboration.tasks('owner', 'session').filter((task) => task.window === window);
  for (const task of tasks) {
    f.mark('delivery.wait-start', { taskId: task.id });
    await until(
      () => f.releases.has(task.id),
      () => 'private worker not running: ' + task.id,
    );
    f.releases.get(task.id)!();
    const result = await f.collaboration.wait('owner', f.project.id, task.id, 25);
    f.mark('delivery.reported', { taskId: task.id, status: result.status });
    assert.equal(result.status, 'reported');
    if (task.id === leaveReported) continue;
    await f.collaboration.verify('owner', f.project.id, f.parent.id, task.id);
    f.mark('delivery.verified', { taskId: task.id });
    if (merge && result.changes.length)
      await f.collaboration.merge(
        'owner',
        f.project.id,
        f.parent.id,
        task.id,
        new AbortController().signal,
      );
    f.mark('delivery.settled', { taskId: task.id });
  }
}
async function until(check: () => boolean, message: string | (() => string)) {
  for (let n = 0; n < 250; n++) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(typeof message === 'function' ? message() : message);
}
async function fixture(withContract = true, childWrites = true, motion = false,
  customChild?: (ctx: ChildContext) => Promise<{ summary: string; turns: number }>,
  customInitial = false) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-host-collab-'));
  const timing = process.env.LIGHTMAO_NATIVE_DISPATCH_TIMING === '1', started = performance.now();
  const mark = (phase: string, fields: Record<string, unknown> = {}) => {
    if (timing) appendFileSync(join(dir, 'native-timing.private.ndjson'),
      JSON.stringify({ phase, elapsedMs: performance.now() - started, ...fields }) + '\n',
      { mode: 0o600 });
  };
  mark('fixture.created', { dir });
  if (timing) console.log('Native dispatch timing fixture directory: ' + dir);
  const store = new Store(join(dir, 'local.sqlite'));
  const executor = new IsolatedExecutor(dir),
    projects = new ProjectService(store, dir),
    groundTruth = new GroundTruthService(store, dir);
  if (timing) {
    const file = executor.file.bind(executor);
    let sequence = 0;
    executor.file = async function<T>(...args: Parameters<IsolatedExecutor['file']>): Promise<T> {
      const id = ++sequence, began = performance.now();
      mark('file.begin', { id, operation: args[2], root: args[0] });
      try {
        const value = await file<T>(...args);
        mark('file.end', { id, operation: args[2], durationMs: performance.now() - began });
        return value;
      } catch (error) {
        mark('file.error', { id, operation: args[2], durationMs: performance.now() - began,
          code: (error as { code?: string })?.code });
        throw error;
      }
    };
  }
  assert((await executor.ready()).available);
  mark('executor.ready');
  const project = await projects.create('owner', {
    name: 'Host default collaboration',
    engine: 'Web',
    description: '',
  });
  mark('project.created');
  const time = new Date().toISOString();
  // Native dispatch rechecks the owner/project/version of the actual selected
  // record. This free fixture must provide that source rather than inventing
  // its SHA only inside the remainingEvidence callback.
  store.put('reference-media', 'owner', {
    id: referenceId, projectId: project.id, name: 'Bound native fixture reference',
    mime: 'video/mp4', bytes: 128, createdAt: time, status: 'ready',
    sha256: hash('fixture-video:' + referenceId), frames: [], audios: [],
  });
  const goal: AgentGoal = {
    id: 'goal',
    sessionId: 'session',
    projectId: project.id,
    objective: '复刻参考视频的完整浏览器游戏，包含角色素材、技能战斗和实际试玩' +
      (motion ? '，保留原片角色动画' : ''),
    provider: 'demo',
    evidencePolicy: 'playtest',
    status: 'active',
    contractHash: 'a'.repeat(64),
    maxRounds: 12,
    rounds: 7,
    noProgressRounds: 0,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    evidence: [],
    currentRunId: 'parent',
  };
  const parent: Run = {
    id: 'parent',
    sessionId: goal.sessionId,
    projectId: project.id,
    goalId: goal.id,
    mode: 'demo',
    workMode: 'goal',
    status: 'running',
    prompt: goal.objective,
    requirements: {revision:1,messageIds:['u'], constraints:[
      {messageId:'u', quote:goal.objective,action:'playtest',value:'require'},
      {messageId:'u', quote:goal.objective,action:'matchReference',value:'require'},
      ...(motion ? [{ messageId:'u', quote:goal.objective, action:'gameMotion', value:'require' } as const] : []),
    ]},
    referenceIds: [referenceId],
    startedAt: time,
    text: '',
  };
  store.put('agent-goal', 'owner', goal);
  store.put('run', 'owner', parent);
  const archive = new ToolContextArchive(store),
    starts: ChildContext[] = [],
    releases = new Map<string, () => void>(),
    events: { name: string; data: Record<string, unknown> }[] = [];
  let sequence = 0;
  async function writeContract(value: unknown = contract(), runId = parent.id) {
    const content = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const tool = createProjectTools(project.root, ['write_file'], executor).find(
      (t) => t.name === 'write_file',
    )!;
    const args = { path: 'docs/game-contract.json', content },
      id = 'contract-' + ++sequence;
    const result = await tool.execute(id, args, new AbortController().signal);
    assert(!(result.details as { failed?: boolean }).failed);
    const body = JSON.parse(
      result.content
        .filter((part) => part.type === 'text')
        .map((part) => part.text)
        .join('\n'),
    );
    assert.equal(
      body.sha256,
      undefined,
      'fixture uses the actual write_file protocol without an invented output SHA',
    );
    archive.save(
      { ownerId: 'owner', projectId: project.id, sessionId: goal.sessionId, runId },
      { id, name: tool.name, arguments: args },
      result,
      false,
      new Date().toISOString(),
    );
    return hash(content);
  }
  if (withContract) await writeContract();
  const services: CollaborationService[] = [];
  function service(taskStore = store) {
    const next = new CollaborationService({
      store: taskStore,
      dataDir: dir,
      executor,
      projects,
      groundTruth,
      runChild: async (ctx) => {
        starts.push(ctx);
        mark('child.started', { taskId: ctx.task.id, roleId: ctx.task.role.id });
        if (customChild && (customInitial || ctx.task.window > 1)) return customChild(ctx);
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            releases.delete(ctx.task.id);
            reject(ctx.signal.reason || Error('aborted'));
          };
          ctx.signal.addEventListener('abort', abort, { once: true });
          releases.set(ctx.task.id, () => {
            ctx.signal.removeEventListener('abort', abort);
            releases.delete(ctx.task.id);
            resolve();
          });
          if (ctx.signal.aborted) abort();
        });
        await ctx.assertLive();
        const target = ctx.task.writePaths[0].endsWith('/')
          ? ctx.task.writePaths[0] + 'manifest.json'
          : ctx.task.writePaths[0];
        if (childWrites)
          await executor.file(
            ctx.project.root,
            true,
            'write_file',
            {
              path: target,
              content: JSON.stringify({
                role: ctx.task.role.id,
                contract: ctx.task.sourceBinding?.contractSha256,
              }),
            },
            ctx.signal,
          );
        return {
          summary: 'Private module delivery; main integration and real gameplay are not claimed.',
          turns: 6,
        };
      },
    });
    services.push(next);
    return next;
  }
  const collaboration = service();
  const options = {
    store,
    dataDir: dir,
    collaboration,
    projects,
    executor,
    report: (name: 'host.auto_delegation', data: Record<string, unknown>) =>
      events.push({ name, data }),
  };
  const input = {
    owner: 'owner',
    token: 'fixture',
    project: project.id,
    parentRun: parent.id,
    session: goal.sessionId,
    mode: 'demo' as const,
    engine: 'web' as const,
    objective: goal.objective,
    referenceIds: [referenceId],
    goalId: goal.id,
    authorized: true,
  };
  return {
    dir,
    mark,
    store,
    executor,
    project,
    projects,
    goal,
    parent,
    collaboration,
    service,
    options,
    input,
    starts,
    releases,
    events,
    writeContract,
    orchestrator: new GameCollaborationOrchestrator(options),
    changeGoal: (patch: Partial<AgentGoal>) =>
      store.put('agent-goal', 'owner', {
        ...store.get<AgentGoal>('agent-goal', goal.id, 'owner')!,
        ...patch,
      }),
    close: async () => {
      mark('cleanup.begin');
      for (const item of services) await item.close();
      mark('cleanup.collaboration-closed');
      await groundTruth.close();
      await executor.close();
      store.close();
      mark('cleanup.closed');
      if (!timing) await rm(dir, { recursive: true, force: true });
    },
  };
}

test('JSON syntax repair identifies the actual parser location without echoing contract contents', () => {
  const text = '{\n  "interfaces": {\n    "startGame(): void",\n    "loop(): void"\n  }\n}';
  assert.throws(() => parseFrozenGameContract(text, 'game', 'web'), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /第3行，第24列/u);
    assert(!error.message.includes('startGame'));
    assert(!error.message.includes('loop'));
    return true;
  });
  const truncated = '{\n  "facts": ["原始事实与未闭合接口"]';
  assert.throws(() => parseFrozenGameContract(truncated, 'game', 'web'), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /第2行/u);
    assert(error.message.includes(`字符偏移${truncated.length}`));
    assert(!error.message.includes('原始事实'));
    return true;
  });
});

for (const engine of ['web', 'godot'] as const)
  for (const scenario of ['visual-reference', 'no-visual-scope', 'manual-plan', 'cancel-queued'] as const)
    test(`native initial production seats: ${engine}/${scenario}`,
      { skip: process.platform !== 'darwin', timeout: 20000 }, async () => {
        const f = await fixture();
        try {
          const content = engine === 'godot'
            ? { ...contract(), entry: 'project.godot', modules: {
                gameplay: { owner: 'gameplay', path: 'gameplay/engine.gd' },
                rendering: { owner: 'framework', path: 'runtime/render.gd' },
                main: { owner: 'main', paths: ['project.godot', 'main.tscn'] },
              } }
            : contract();
          await f.writeContract(content);
          f.store.put('project', 'owner', {
            ...f.project, engine: engine === 'godot' ? 'Godot' : 'Web',
          });
          f.store.put('reference-media', 'owner', {
            ...f.store.get<any>('reference-media', referenceId, 'owner'),
            id: referenceId, sha256: hash('explicit selected-reference protocol fixture'), status: 'ready',
          });
          const input = { ...f.input, engine };
          const host = new GameCollaborationOrchestrator({
            ...f.options,
            ...(scenario !== 'no-visual-scope' ? { isReferenceVisualAnchor: () => true } : {}),
          });
          if (scenario === 'manual-plan') {
            const original = parseFrozenGameContract(JSON.stringify(content), f.goal.objective, engine).plan;
            f.collaboration.setPlan('owner', 'session', f.project.id, original);
            const saved = f.collaboration.plan('owner', 'session');
            assert.equal((await host.ensure(input)).status, 'existing');
            assert.deepEqual(f.collaboration.plan('owner', 'session'), saved);
            assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
            return;
          }
          const result = await host.ensure(input);
          assert.equal(result.status, 'started', result.reason);
          await until(() => f.starts.length === 2 && f.releases.size === 2,
            'Both original native workers must reach their private execution scope');
          const before = f.collaboration.tasks('owner', 'session');
          const order = scenario === 'no-visual-scope'
            ? ['assets', 'gameplay', 'framework'] : ['assets', 'framework', 'gameplay'];
          assert.deepEqual(before.map(task => task.role.id), order);
          assert.deepEqual(f.starts.map(ctx => ctx.task.role.id).sort(), order.slice(0, 2).sort());
          assert.deepEqual(before.map(task => task.status), ['running', 'running', 'queued']);
          assert(before.every(task => task.dependsOn.length === 0 && task.checkpointEveryTurns === 4 &&
            task.stopConditions?.maxNoProgressCheckpoints === 3));
          assert.equal(new Set(before.map(task => task.sourceBinding?.sourceSha256)).size, 1);
          assert.deepEqual(f.collaboration.plan('owner', 'session')?.roles.map(role => role.id),
            ['assets', 'gameplay', 'framework'], 'Execution priority must not rewrite the frozen role plan');
          for (const ctx of f.starts) {
            const snapshot = await f.executor.file<EngineSnapshot>(
              ctx.project.root, false, 'fingerprint_project', {});
            assert.equal(snapshot.sha256, ctx.task.sourceBinding?.sourceSha256);
            assert.equal(snapshot.files.find(file => file.path === 'docs/game-contract.json')?.sha256,
              hash(JSON.stringify(content, null, 2)));
          }
          assert.deepEqual((await host.ensure(input)).taskIds, result.taskIds);
          assert.equal(f.starts.length, 2, 'Repeated host observation must not start another worker');
          const queued = before[2];
          if (scenario === 'cancel-queued') {
            await f.collaboration.cancel('owner', f.project.id, queued.id, {
              origin: 'user', reason: 'Explicit fixture user cancellation of queued gameplay',
            });
            const worker = f.starts.find(ctx => ctx.task.role.id === 'framework')!;
            f.releases.get(worker.task.id)!();
            assert.equal((await f.collaboration.wait('owner', f.project.id, worker.task.id, 25)).status,
              'reported');
            assert.equal(f.starts.length, 2, 'Freed seat must not revive a user-cancelled queued task');
            assert.equal(f.collaboration.get('owner', f.project.id, queued.id).cancellation?.origin, 'user');
            assert.deepEqual((await host.ensure(input)).taskIds, result.taskIds);
          } else {
            const worker = f.starts.find(ctx => ctx.task.role.id === order[1])!;
            f.releases.get(worker.task.id)!();
            assert.equal((await f.collaboration.wait('owner', f.project.id, worker.task.id, 25)).status,
              'reported');
            await until(() => f.starts.length === 3 && f.releases.has(queued.id),
              'The original queued task must use the freed native seat');
            assert.equal(f.starts[2].task.id, queued.id);
            assert.equal(f.starts[2].task.role.id, order[2]);
            assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
            assert.equal(f.collaboration.tasks('owner', 'session').filter(task => task.status === 'running').length, 2);
            assert.deepEqual((await host.ensure(input)).taskIds, result.taskIds);
          }
          assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')?.completion, undefined);
        } finally { await f.close(); }
      });

test('contract parsing preserves declared module ownership/APIs and rejects missing facts, unsafe paths or unbounded data', () => {
  const parsed = parseFrozenGameContract(JSON.stringify(contract()), '复刻视频游戏', 'web');
  assert.deepEqual(parsed.plan.roles[1].writePaths, ['gameplay/engine.js']);
  assert.deepEqual(parsed.plan.roles[2].writePaths, ['runtime/render.js']);
  assert(
    parsed.plan.roles.every(
      (role) => !role.writePaths.includes('main.js') && !role.writePaths.includes('index.html'),
    ),
  );
  const generic = {
    facts: ['observed actual input state'],
    interfaces: {
      mechanics: { path: 'src/core/rules.ts', role: 'gameplay', exports: ['advance'] },
      scene: { path: 'src/view/scene.ts', role: 'framework', exports: ['paint'] },
      boot: { path: 'launch.ts', role: 'main' },
    },
    entry: 'launch.ts',
  };
  assert.deepEqual(
    parseFrozenGameContract(JSON.stringify(generic), '开发完整游戏', 'web').plan.roles[1]
      .writePaths,
    ['src/core/rules.ts'],
  );
  assert.throws(
    () => parseFrozenGameContract(JSON.stringify({ modules: {} }), 'game', 'web'),
    /观察事实/,
  );
  assert.throws(
    () =>
      parseFrozenGameContract(
        JSON.stringify({ ...contract(), modules: { '../outside.js': ['execute'] } }),
        'game',
        'web',
      ),
    /路径/,
  );
  assert.throws(() => parseFrozenGameContract(' '.repeat(64001), 'game', 'web'), /64KB/);
  assert.throws(
    () =>
      parseFrozenGameContract(
        JSON.stringify({
          facts: ['actual fact'],
          interfaces: { mechanics: ['update'], renderer: ['render'] },
          entry: 'runtime/index.html',
        }),
        'game',
        'web',
      ),
    /包含主入口/,
  );
});

test('multi-file modules use explicit paths without widening ownership or mistaking a composite label for a file', () => {
  const base = {
    ...contract(),
    modules: {
      main: { paths: ['index.html', 'styles.css', 'src/main.js'], owner: 'main' },
      core: { paths: ['gameplay/state.js', 'gameplay/combat.js'], owner: 'gameplay' },
      view: { path: 'runtime/render + shadows.js', owner: 'framework' },
    },
  };
  const parse = (main: object) =>
    parseFrozenGameContract(
      JSON.stringify({ ...base, modules: { ...base.modules, main } }),
      '复刻参考游戏',
      'web',
    );
  const valid = parse(base.modules.main);
  assert.deepEqual(valid.mainPaths, ['index.html', 'src/main.js', 'styles.css']);
  assert.deepEqual(valid.plan.roles.find((role) => role.id === 'gameplay')!.writePaths, [
    'gameplay/state.js',
    'gameplay/combat.js',
  ]);
  assert.deepEqual(valid.plan.roles.find((role) => role.id === 'framework')!.writePaths, [
    'runtime/render + shadows.js',
  ]);
  assert.throws(
    () => parse({ path: 'index.html + styles.css + src/main.js', owner: 'main' }),
    /\/modules\/main\/path.*paths数组/,
  );
  assert.throws(
    () => parse({ paths: ['src/main.js', '../outside.js'], owner: 'main' }),
    /\/modules\/main\/paths\/1/,
  );
  assert.throws(
    () => parse({ path: 'index.html', paths: ['src/main.js'], owner: 'main' }),
    /path与paths只能选一项/,
  );
  assert.throws(() => parse({ paths: ['src/main.js', 'src/main.js'], owner: 'main' }), /不能重复/);
  assert.throws(
    () => parse({ paths: ['index.html', 'gameplay/combat.js'], owner: 'main' }),
    /重叠/,
  );
});

test('concrete contracts omit unassigned roles and preserve role-prefixed ownership without a second default implementation', () => {
  const data = {
    observedFacts: ['Fixture observed state only; no quality claim.'],
    entry: 'index.html',
    modules: {
      logic: { path: 'src/rules.ts', owner: 'role:gameplay', exports: ['step'] },
      'runtime/renderer.js': { owner: 'main', exports: ['render'] },
      'main.js': { owner: 'main' },
    },
  };
  const mainRenders = parseFrozenGameContract(JSON.stringify(data), '复刻完整参考游戏', 'web');
  assert.deepEqual(
    mainRenders.plan.roles.map((role) => role.id),
    ['assets', 'gameplay'],
  );
  assert.deepEqual(mainRenders.contractRoleOmissions, [
    { roleId: 'framework', reason: 'no_assigned_module_in_concrete_contract' },
  ]);
  assert(mainRenders.mainPaths.includes('runtime/renderer.js'));
  data.modules['runtime/renderer.js'].owner = 'role:framework';
  const corrected = parseFrozenGameContract(JSON.stringify(data), '复刻完整参考游戏', 'web');
  assert.deepEqual(corrected.plan.roles.find((role) => role.id === 'gameplay')!.writePaths, [
    'src/rules.ts',
  ]);
  assert.deepEqual(corrected.plan.roles.find((role) => role.id === 'framework')!.writePaths, [
    'runtime/renderer.js',
  ]);
  assert.deepEqual(corrected.mainPaths, ['index.html', 'main.js']);
  assert.deepEqual(corrected.contractRoleOmissions, []);
  // A real duplicate file assignment still fails; omission never grants a role
  // access to an implementation explicitly owned by Main.
  const duplicate = {
    ...data,
    modules: {
      ...data.modules,
      'main~renderer': { path: 'runtime/renderer.js', owner: 'main' },
    },
  };
  assert.throws(
    () => parseFrozenGameContract(JSON.stringify(duplicate), '复刻完整参考游戏', 'web'),
    (error: any) => {
      assert.equal(error.name, 'GameContractFormatError');
      assert.equal(error.issues[0].path, '/modules/runtime~1renderer.js');
      assert.match(error.issues[0].detail, /framework负责runtime\/renderer.js/);
      return true;
    },
  );
});

test('semantic interfaces retain compatible role directories without inventing an omission', () => {
  const parsed = parseFrozenGameContract(
    JSON.stringify({
      facts: ['Fixture observation only.'],
      entry: 'index.html',
      interfaces: { mechanics: ['step'], renderer: ['paint'] },
    }),
    '制作游戏',
    'web',
  );
  assert.deepEqual(
    parsed.plan.roles.map((role) => role.id),
    ['assets', 'gameplay', 'framework'],
  );
  assert.deepEqual(parsed.plan.roles[1].writePaths, ['gameplay/']);
  assert.deepEqual(parsed.plan.roles[2].writePaths, ['runtime/']);
  assert.deepEqual(parsed.contractRoleOmissions, []);
});

test(
  'Main-owned gameplay does not consume a child slot ahead of the assigned renderer',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture(false);
    try {
      f.mark('main-owned.contract-start');
      await f.writeContract({
        observedFacts: ['Fixture with explicit file ownership, no game quality claim.'],
        entry: 'index.html',
        modules: {
          gameLogic: { path: 'src/game.js', owner: 'main', exports: ['step'] },
          renderer: { path: 'runtime/render.js', owner: 'framework', exports: ['render'] },
          main: { path: 'src/main.js', owner: 'main' },
        },
        directories: { 'gameplay/': 'gameplay (unused, reserved)' },
      });
      f.mark('main-owned.contract-written');
      const result = await f.orchestrator.ensure(f.input);
      f.mark('main-owned.dispatch-returned', { status: result.status });
      assert.equal(result.status, 'started', result.reason);
      assert.deepEqual(result.contractRoleOmissions, [
        { roleId: 'gameplay', reason: 'no_assigned_module_in_concrete_contract' },
      ]);
      await until(() => f.starts.length === 2, 'Assigned workers did not both start');
      f.mark('main-owned.workers-ready');
      assert.deepEqual(f.starts.map((c) => c.task.role.id).sort(), ['assets', 'framework']);
      const tasks = f.collaboration.tasks('owner', f.goal.sessionId);
      assert.equal(tasks.length, 2);
      assert(!tasks.some((t) => t.role.id === 'gameplay'));
      assert.equal(
        await f.orchestrator.guardMainImplementationWrite(f.input, {
          name: 'write_file',
          arguments: { path: 'src/game.js', content: 'not executed' },
        }),
        undefined,
      );
      const again = await f.orchestrator.ensure(f.input);
      f.mark('main-owned.existing-returned', { status: again.status });
      assert.equal(again.status, 'existing', again.reason);
      assert.deepEqual(again.taskIds, result.taskIds);
      assert.deepEqual(again.contractRoleOmissions, result.contractRoleOmissions);
      await deliverFixtureWindow(f, 1, true);
      const settled = await f.orchestrator.ensure(f.input);
      f.mark('main-owned.settlement-returned', { status: settled.status });
      assert.equal(settled.status, 'known_terminal', settled.reason);
      assert.equal(f.collaboration.tasks('owner', f.goal.sessionId).length, 2);
    } finally {
      await f.close();
    }
  },
);

test(
  'fresh host ownership blocks replacement modules, preserves existing files, and releases a declared role after explicit settlement',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      await writeFile(join(f.project.root, 'existing-helper.js'), 'export const existing = true;');
      const started = await f.orchestrator.ensure(f.input);
      assert.equal(started.status, 'started', started.reason);
      assert.deepEqual(started.mainWriteScope?.mainPaths, ['index.html', 'main.js']);
      const write = (path: string) =>
        f.orchestrator.guardMainImplementationWrite(f.input, {
          name: 'write_file',
          arguments: { path, content: 'ignored by ownership, not executed' },
        });
      for (const path of ['src/state.js', 'src/render.js', 'other/index.html']) {
        const notice = await write(path);
        assert.equal(notice?.code, 'GAME_MAIN_SCOPE_MISMATCH');
        assert.equal(notice?.not_executed, true);
      }
      for (const path of [
        'index.html',
        'main.js',
        'existing-helper.js',
        'styles.css',
        'notes/observed.md',
      ])
        assert.equal(await write(path), undefined, path);
      assert.equal(
        await f.orchestrator.guardMainImplementationWrite(f.input, {
          name: 'read_file',
          arguments: { path: 'src/state.js' },
        }),
        undefined,
      );
      assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
      const gameplay = f.collaboration
        .tasks('owner', 'session')
        .find((task) => task.role.id === 'gameplay')!;
      assert.equal((await write('gameplay/engine.js'))?.code, 'GAME_MAIN_SCOPE_MISMATCH');
      await f.collaboration.cancel('owner', f.project.id, gameplay.id, {
        origin: 'agent',
        sourceRunId: f.parent.id,
        reason: 'Explicit fixture takeover after inspection',
      });
      assert(f.collaboration.taskSettlement('owner', f.project.id, gameplay.id).settled);
      assert.equal(
        await write('gameplay/engine.js'),
        undefined,
        'settled declared module remains editable',
      );
      assert.equal(
        (await write('src/state.js'))?.code,
        'GAME_MAIN_SCOPE_MISMATCH',
        'no replacement of the still active window',
      );
      await cancelFixtureTasks(f);
      assert.equal(
        await write('new-work/main.js'),
        undefined,
        'settled window permits a new implementation plan',
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'Main scope uses the actual contract, rejects altered scope metadata, and never silently migrates legacy dispatches',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      const started = await f.orchestrator.ensure(f.input);
      assert.equal(started.status, 'started', started.reason);
      const id = started.intentId!;
      const original = f.store.get<any>('game-collaboration-dispatch', id, 'owner')!;
      const write = () =>
        f.orchestrator.guardMainImplementationWrite(f.input, {
          name: 'write_file',
          arguments: { path: 'src/state.js', content: 'not executed' },
        });
      f.store.put('game-collaboration-dispatch', 'owner', {
        ...original,
        mainWriteScope: { ...original.mainWriteScope, mainPaths: ['src/state.js'] },
      });
      await assert.rejects(write(), /职责记录不符/);
      const { mainWriteScope: _scope, ...legacy } = original;
      f.store.put('game-collaboration-dispatch', 'owner', legacy);
      assert.equal(await write(), undefined);
      assert.deepEqual(
        f.store.get('game-collaboration-dispatch', id, 'owner'),
        legacy,
        'read guard does not migrate old state',
      );
      f.store.put('game-collaboration-dispatch', 'owner', original);
      await f.writeContract({ ...contract(), entry: 'externally-changed.html' });
      await assert.rejects(write(), /冻结开发契约/);
      assert.deepEqual(f.store.get('game-collaboration-dispatch', id, 'owner'), original);
    } finally {
      await f.close();
    }
  },
);

test('remaining delivery identity is tied to real source/reference/criteria/paths, not assessment UUID, prose or timestamp', () => {
  const input = {
    project: 'project',
    session: 'session',
    goalId: 'goal',
    referenceIds: [referenceId],
  };
  const goal = { id: 'goal', contractHash: hash('goal') },
    source = hash('actual-source');
  const evidence = remainingEvidence(input, goal, source);
  const plan = parseFrozenGameContract(JSON.stringify(contract()), '复刻完整游戏', 'web').plan;
  const first = remainingGameWork(evidence, input, goal, source, plan)!;
  assert.equal(first.roles.length, 3);
  const paraphrase = structuredClone(evidence);
  paraphrase.assessmentId = 'fresh-uuid';
  paraphrase.playtestId = 'fresh-capture-job';
  paraphrase.resultSha256 = hash('new-output');
  paraphrase.originalOutputSha256 = hash('new-original-output');
  paraphrase.criteria.forEach(
    (criterion) => (criterion.reason = 'Different wording of the same gap.'),
  );
  assert.equal(
    remainingGameWork(paraphrase, input, goal, source, plan)!.deliveryKey,
    first.deliveryKey,
  );
  assert.equal(
    remainingGameWork({ ...evidence, sourceSha256: hash('old') }, input, goal, source, plan),
    undefined,
  );
  assert.equal(
    remainingGameWork({ ...evidence, goalContractHash: hash('other') }, input, goal, source, plan),
    undefined,
  );
  assert.equal(
    remainingGameWork({ ...evidence, score: 61 }, input, goal, source, plan),
    undefined,
    'Do not accept an invented weighted score',
  );
  const fakeImage = structuredClone(evidence);
  fakeImage.criteria[0].evidenceIds = ['not-an-input'];
  assert.equal(remainingGameWork(fakeImage, input, goal, source, plan), undefined);
  const refs = structuredClone(evidence);
  refs.referenceSources[0].sha256 = hash('different-original-video');
  assert.notEqual(
    remainingGameWork(refs, input, goal, source, plan)!.deliveryKey,
    first.deliveryKey,
  );
});

test('new initial art scope blocks same-reference Main submission while allowing integration, another source and failed-role remediation',
  { skip: process.platform !== 'darwin', timeout: 15000 }, async () => {
    const f = await fixture();
    const anchor = '5b941827-78bf-467a-b28a-fd1872235661';
    const other = '1c7c3e6a-e503-4658-8f5b-970b1a4625ec';
    try {
      f.store.put('reference-media', 'owner', {
        ...f.store.get<any>('reference-media', referenceId, 'owner'),
        id: referenceId, sha256: hash('original'), status: 'ready',
      });
      const host = new GameCollaborationOrchestrator({
        ...f.options,
        isReferenceVisualAnchor: (input, id, refs) =>
          input.owner === 'owner' && input.project === f.project.id &&
          refs.includes(referenceId) && id === anchor,
      });
      const started = await host.ensure(f.input);
      assert.equal(started.status, 'started', started.reason);
      assert(started.visualProductionScope);
      const check = (name = 'generate_image', referenceAssetId = anchor) =>
        host.guardMainVisualProduction(f.input, { name, arguments: { referenceAssetId } });
      for (const name of ['generate_image', 'generate_video', 'decompose_reference_image']) {
        const notice = await check(name);
        assert.equal(notice?.code, 'GAME_VISUAL_PRODUCTION_OWNED');
        assert.equal(notice?.not_executed, true);
        assert.equal(notice?.taskIds?.length, 1);
      }
      assert.equal(await check('generate_image', other), undefined);
      for (const name of ['get_media_job', 'wait_media_job', 'get_perception_result',
        'get_subagent_result', 'import_generated_asset', 'prepare_game_asset', 'generate_audio',
        'write_file', 'run_browser_playtest']) assert.equal(await check(name), undefined);
      const original = f.store.get<any>('game-collaboration-dispatch', started.intentId!, 'owner')!;
      const { visualProductionScope: _scope, ...legacy } = original;
      f.store.put('game-collaboration-dispatch', 'owner', legacy);
      assert.equal(await check(), undefined, 'no inferred ownership for legacy tasks');
      assert.deepEqual(f.store.get('game-collaboration-dispatch', started.intentId!, 'owner'), legacy);
      f.store.put('game-collaboration-dispatch', 'owner', {
        ...original, visualProductionScope: { ...original.visualProductionScope, sourceSha256: hash('changed') },
      });
      await assert.rejects(check(), /职责记录不符/);
      f.store.put('game-collaboration-dispatch', 'owner', original);
      f.store.put('reference-media', 'owner', {
        ...f.store.get<any>('reference-media', referenceId, 'owner'),
        id: referenceId, sha256: hash('changed'), status: 'ready',
      });
      await assert.rejects(check(), /原片版本已变化/);
      f.store.put('reference-media', 'owner', {
        ...f.store.get<any>('reference-media', referenceId, 'owner'),
        id: referenceId, sha256: hash('original'), status: 'ready',
      });
      const art = f.collaboration.tasks('owner', 'session').find(task => task.role.id === 'assets')!;
      const healthy = f.store.get<any>('subagent-task', art.id, 'owner')!;
      const race = new GameCollaborationOrchestrator({
        ...f.options, isReferenceVisualAnchor: (_input, id) => id === anchor,
        projects: {
          requireAccess: async () => {
            f.store.put('subagent-task', 'owner', { ...healthy, status: 'interrupted' });
            return f.project;
          },
        } as any,
      });
      assert.equal(await race.guardMainVisualProduction(f.input, {
        name: 'generate_image', arguments: { referenceAssetId: anchor },
      }), undefined, 'a task failure during the awaited check releases production');
      f.store.put('subagent-task', 'owner', healthy);
      f.store.put('subagent-task', 'owner', { ...healthy, status: 'interrupted' });
      assert.equal(await check(), undefined, 'known failed artist does not block Main remediation');
      f.store.put('reference-media', 'owner', {
        ...f.store.get<any>('reference-media', referenceId, 'owner'),
        id: referenceId, sha256: hash('changed'), status: 'ready',
      });
      assert.equal(await check(), undefined, 'inactive art cannot constrain a newly selected reference');
      f.store.put('reference-media', 'owner', {
        ...f.store.get<any>('reference-media', referenceId, 'owner'),
        id: referenceId, sha256: hash('original'), status: 'ready',
      });
      f.store.put('subagent-task', 'owner', healthy);
      await f.writeContract({ ...contract(), unknowns: ['External contract revision'] });
      await assert.rejects(check(), /冻结开发契约/);
    } finally { await f.close(); }
  });

function currentRepairPlan(f: Awaited<ReturnType<typeof fixture>>, target = 'gameplay/engine.js'): AgentPlan {
  return {
    id: f.input.session, sessionId: f.input.session, projectId: f.project.id,
    goalId: f.goal.id, contractHash: f.goal.contractHash,
    objective: f.goal.objective, revision: 4, updatedAt: new Date().toISOString(),
    steps: [{ id: 'repair', status: 'pending', text: 'Fix the witnessed state-backed reference gap',
      acceptance: 'Keep current API and verify reference behavior',
      editTarget: { path: target, contextPaths: ['runtime/render.js'] } }],
  };
}

test('an actual Pi gameplay worker repairs its planned private state module after the tested input flow passes',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const before = 'export function createGameState() { return { enemies: Array.from({ length: 5 }, (_, id) => ({ id })) }; }\n';
    const after = before.replace('length: 5', 'length: 3');
    const errors: string[] = [], observed: string[] = [];
    let requests = 0;
    const upstream = createServer(async (request, response) => {
      try {
        let raw = '';
        for await (const chunk of request) raw += chunk;
        const body = JSON.parse(raw), step = requests++;
        assert(body.stream);
        assert(JSON.stringify(body.messages).includes('gameplay/engine.js'));
        const tool = step === 0 || step === 2
          ? ['read_file', { path: 'gameplay/engine.js' }]
          : step === 1 ? ['edit_file', { path: 'gameplay/engine.js', oldText: 'length: 5',
            newText: 'length: 3', expectedSha256: hash(before) }] : undefined;
        const delta = tool ? { role: 'assistant', tool_calls: [{
          index: 0, id: 'private-plan-' + step, type: 'function',
          function: { name: tool[0], arguments: JSON.stringify(tool[1]) },
        }] } : { role: 'assistant', content: 'Synthetic private module repaired; main integration and game fidelity remain unverified.' };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']])
          response.write('data: ' + JSON.stringify({ id: 'explicit-unpaid-plan-worker',
            object: 'chat.completion.chunk', choices: [{ index: 0, delta: part, finish_reason: finish }] }) + '\n\n');
        response.end('data: [DONE]\n\n');
      } catch (error) {
        errors.push(String(error));
        response.writeHead(500).end('Explicit unpaid fixture rejected request');
      }
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    let f!: Awaited<ReturnType<typeof fixture>>;
    f = await fixture(true, false, false, async (ctx) => {
      assert.equal(ctx.task.role.id, 'gameplay');
      assert.deepEqual(ctx.task.writePaths, ['gameplay/engine.js']);
      assert.match(ctx.task.objective, /试玩停点通过只覆盖已测行为/);
      const tools = createProjectTools(ctx.project.root, ['read_file', 'edit_file'], f.executor);
      for (const tool of tools) {
        const execute = tool.execute.bind(tool);
        tool.execute = async (...args) => {
          await ctx.assertLive();
          if (tool.name === 'edit_file') assert(ctx.task.writePaths.includes((args[1] as { path: string }).path));
          return execute(...args);
        };
      }
      const agent = new Agent({
        initialState: { model: gatewayModel(`http://127.0.0.1:${(upstream.address() as { port: number }).port}`),
          systemPrompt: ctx.task.objective, tools },
        identity: { attribution: null }, streamFn: arkStream('explicit-unpaid-local-fixture'),
        afterToolCall: async ({ toolCall, result, isError }) => {
          assert(!isError);
          assert(!(result.details as { failed?: boolean } | undefined)?.failed);
          if (toolCall.name === 'read_file') observed.push(JSON.stringify(result.content));
          return undefined;
        },
      });
      await agent.prompt('Repair only the current synthetic state module according to the explicit reference fixture: three enemies.');
      assert.equal(await readFile(join(ctx.project.root, 'gameplay/engine.js'), 'utf8'), after);
      return { summary: 'Synthetic state module repaired; preserve exported createGameState API.', turns: 4 };
    });
    try {
      const first = await f.orchestrator.ensure(f.input);
      await cancelFixtureTasks(f, ['assets', 'framework']);
      await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/engine.js', content: before });
      await f.executor.file(f.project.root, true, 'write_file', { path: 'runtime/render.js', content: 'export const renderer = "preserved";' });
      const p = currentRepairPlan(f);
      f.store.put('agent-plan', 'owner', p);
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options, reviewContract: async (ctx) => reviewed(ctx, true),
        remainingEvidence: async (input, goal, source) => {
          const evidence = remainingEvidence(input, goal, source);
          f.store.put('playtest', 'owner', passingFixturePlaytest(input, evidence));
          return evidence;
        },
      });
      const next = await orchestrator.ensure(f.input);
      assert.equal(next.status, 'started', next.reason);
      assert.notEqual(next.intentId, first.intentId);
      assert.equal(next.remainingWork?.passingFlowPlaytestId, 'actual-playtest');
      assert.deepEqual(next.remainingWork?.availableRoles, ['gameplay']);
      assert.equal(next.remainingWork?.planRouting?.planRevision, 4);
      await until(() => f.collaboration.tasks('owner', 'session').some((t) => t.window === 2 && t.status === 'reported'),
        'real Pi private delivery did not arrive');
      const task = f.collaboration.tasks('owner', 'session').find((t) => t.window === 2)!;
      assert.deepEqual(task.changes.map((c) => c.path), ['gameplay/engine.js']);
      assert.equal(await readFile(join(f.project.root, 'gameplay/engine.js'), 'utf8'), before, 'private repair must not write Main source');
      await f.collaboration.verify('owner', f.project.id, f.parent.id, task.id);
      assert.deepEqual(errors, []);
      assert.equal(requests, 4);
      assert(observed[0].includes('length: 5') && observed[1].includes('length: 3'));
      const oldTasks = f.collaboration.tasks('owner', 'session').slice(0, 3);
      assert(oldTasks.every((t) => t.status === 'cancelled'), 'new routing never resumes prior tasks');
      assert.deepEqual(f.store.get('agent-plan', 'session', 'owner'), p);
    } finally {
      await f.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

for (const race of ['review', 'baseline', 'delegation'] as const) {
  test(`current plan change during ${race} prevents dispatch of stale repair work`,
    { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
      const f = await fixture();
      try {
        await f.orchestrator.ensure(f.input);
        await cancelFixtureTasks(f);
        await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/engine.js', content: 'export const count = 5;' });
        await f.executor.file(f.project.root, true, 'write_file', { path: 'runtime/render.js', content: 'export const view = true;' });
        const p = currentRepairPlan(f);
        f.store.put('agent-plan', 'owner', p);
        const mutate = () => f.store.put('agent-plan', 'owner', { ...p, revision: 5,
          steps: p.steps.map((step) => ({ ...step, status: 'completed' as const })) });
        const exclusive = f.executor.exclusive.bind(f.executor);
        if (race === 'baseline')
          f.executor.exclusive = (async (root: string, work: () => Promise<unknown>) => {
            const value = await exclusive(root, work);
            if (root === f.project.root) mutate();
            return value;
          }) as typeof f.executor.exclusive;
        if (race === 'delegation') {
          const delegate = f.collaboration.delegate.bind(f.collaboration);
          f.collaboration.delegate = (async (...args: Parameters<typeof delegate>) => {
            const task = await delegate(...args);
            mutate();
            return task;
          }) as typeof f.collaboration.delegate;
        }
        const orchestrator = new GameCollaborationOrchestrator({
          ...f.options, reviewContract: async (ctx) => {
            if (race === 'review') mutate();
            return reviewed(ctx, true);
          },
          remainingEvidence: async (input, goal, source) => {
            const evidence = remainingEvidence(input, goal, source);
            f.store.put('playtest', 'owner', passingFixturePlaytest(input, evidence));
            return evidence;
          },
        });
        const result = await orchestrator.ensure(f.input);
        assert.notEqual(result.status, 'started', JSON.stringify(result));
        const tasks = f.collaboration.tasks('owner', 'session');
        assert.equal(tasks.length, race === 'delegation' ? 4 : 3);
        assert(tasks.every((task) => task.status === 'cancelled'));
        assert.equal(f.store.get<AgentPlan>('agent-plan', 'session', 'owner')?.revision, 5);
      } finally { await f.close(); }
    });
}

test('renaming or revising the same explicit repair plan cannot respawn an empty gameplay delivery',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture(true, false);
    try {
      await f.orchestrator.ensure(f.input);
      await cancelFixtureTasks(f, ['assets', 'framework']);
      await f.executor.file(f.project.root, true, 'write_file', { path: 'gameplay/engine.js', content: 'export const count = 5;' });
      await f.executor.file(f.project.root, true, 'write_file', { path: 'runtime/render.js', content: 'export const view = true;' });
      const p = currentRepairPlan(f);
      f.store.put('agent-plan', 'owner', p);
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options, reviewContract: async (ctx) => reviewed(ctx, true),
        remainingEvidence: async (input, goal, source) => {
          const evidence = remainingEvidence(input, goal, source);
          f.store.put('playtest', 'owner', passingFixturePlaytest(input, evidence));
          return evidence;
        },
      });
      assert.equal((await orchestrator.ensure(f.input)).status, 'started');
      await deliverFixtureWindow(f, 2, false);
      const original = f.store.list('game-collaboration-remaining-dispatch', 'owner');
      f.store.put('agent-plan', 'owner', { ...p, revision: 5, steps: p.steps.map((step) =>
        ({ ...step, id: 'renamed', text: 'Same target renamed for a fresh assessment' })) });
      const result = await orchestrator.ensure(f.input);
      assert.equal(result.reason, 'remaining_delivery_already_consumed');
      assert.deepEqual(f.store.list('game-collaboration-remaining-dispatch', 'owner'), original);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 4);
    } finally { await f.close(); }
  });

test('a newly targeted gameplay module can dispatch independently of empty presentation siblings without retrying them',
  { skip: process.platform !== 'darwin', timeout: 30000 }, async () => {
    const f = await fixture(true, true, false, async () => ({
      summary: 'Synthetic remaining window has no changes; no acceptance claimed.', turns: 4,
    }));
    try {
      await f.orchestrator.ensure(f.input);
      await deliverFixtureWindow(f, 1, true);
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options, reviewContract: async (ctx) => reviewed(ctx, true),
        remainingEvidence: async (input, goal, source) => {
          const evidence = remainingEvidence(input, goal, source);
          f.store.put('playtest', 'owner', passingFixturePlaytest(input, evidence));
          return evidence;
        },
      });
      const presentation = await orchestrator.ensure(f.input);
      assert.equal(presentation.status, 'started', presentation.reason);
      await until(() => f.collaboration.tasks('owner', 'session')
        .filter((task) => task.window === 2).every((task) => task.status === 'reported'),
        'presentation-only empty deliveries did not arrive');
      const siblings = f.collaboration.tasks('owner', 'session').filter((task) => task.window === 2);
      assert.deepEqual(siblings.map((task) => task.role.id).sort(), ['assets', 'framework']);
      for (const task of siblings) await f.collaboration.verify('owner', f.project.id, f.parent.id, task.id);
      const old = siblings.map((task) => f.collaboration.get('owner', f.project.id, task.id));
      f.store.put('agent-plan', 'owner', currentRepairPlan(f));
      const gameplay = await orchestrator.ensure(f.input);
      assert.equal(gameplay.status, 'started', gameplay.reason);
      assert.deepEqual(gameplay.remainingWork?.availableRoles, ['gameplay']);
      assert.equal(f.collaboration.tasks('owner', 'session').filter((task) => task.window === 3).length, 1);
      assert.deepEqual(siblings.map((task) => f.collaboration.get('owner', f.project.id, task.id)), old);
    } finally { await f.close(); }
  });

test(
  'a fresh failed assessment actually starts a new remaining-work window with two private workers and a queued third',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    try {
      const original = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'original private workers did not start');
      await cancelFixtureTasks(f);
      await writeFile(
        join(f.project.root, 'index.html'),
        '<!doctype html><title>Actual fixture baseline</title>',
      );
      let evidenceCalls = 0,
        reviewCalls = 0;
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        reviewContract: async (context) => {
          reviewCalls++;
          return reviewed(context, true);
        },
        remainingEvidence: async (...args) => {
          evidenceCalls++;
          return remainingEvidence(...args);
        },
      });
      const [first, same] = await Promise.all([
        orchestrator.ensure(f.input),
        orchestrator.ensure(f.input),
      ]);
      assert.equal(first.status, 'started', first.reason);
      assert.equal(first.intentId, same.intentId);
      assert.notEqual(first.intentId, original.intentId);
      assert.equal(first.reason, 'fresh_remaining_work_dispatched');
      assert.equal(f.collaboration.plan('owner', 'session')!.window, 2);
      assert.equal(f.collaboration.plan('owner', 'session')!.revision, 2);
      await until(
        () => f.starts.filter((ctx) => ctx.task.window === 2).length === 2,
        'new private workers were not actually invoked',
      );
      const tasks = f.collaboration.tasks('owner', 'session').filter((task) => task.window === 2);
      assert.equal(tasks.length, 3);
      assert.equal(tasks.filter((task) => task.status === 'queued').length, 1);
      assert(
        tasks.every(
          (task) =>
            task.orchestrationId === first.intentId &&
            task.sourceBinding?.sourceSha256 === first.sourceSha256,
        ),
      );
      assert(
        tasks.every(
          (task) => !task.writePaths.includes('index.html') && !task.writePaths.includes('main.js'),
        ),
      );
      for (const ctx of f.starts.filter((ctx) => ctx.task.window === 2))
        assert.equal(
          await readFile(join(ctx.project.root, 'index.html'), 'utf8'),
          '<!doctype html><title>Actual fixture baseline</title>',
        );
      assert.equal(evidenceCalls, 1);
      assert.equal(reviewCalls, 1);
      const whileRunning = await orchestrator.ensure(f.input);
      assert.equal(whileRunning.nextAction, 'continue_current_window');
      assert.equal(f.collaboration.tasks('owner', 'session').length, 6);
      assert.equal(
        evidenceCalls,
        1,
        'Active work must not start another evidence/dispatch attempt',
      );
      await deliverFixtureWindow(f, 2, true);
      const following = await orchestrator.ensure(f.input);
      assert.equal(following.status, 'started', following.reason);
      assert.notEqual(
        following.sourceSha256,
        first.sourceSha256,
        'Actual merged files produce the next version',
      );
      assert.equal(f.collaboration.plan('owner', 'session')!.window, 3);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 9);
    } finally {
      await f.close();
    }
  },
);

test('remaining work reserves a consumer and releases its new snapshot only after the new window producer merges',
  { skip: process.platform !== 'darwin', timeout: 40000 }, async () => {
    const f = await fixture();
    try {
      await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'initial workers did not start');
      await cancelFixtureTasks(f);
      await f.writeContract({ ...contract(), modules: {
        rules: { path: 'gameplay/engine.js', owner: 'gameplay' },
        rendering: { path: 'runtime/render.js', owner: 'framework', dependsOn: ['rules'] },
        main: { paths: ['index.html', 'main.js'], owner: 'main' },
      } });
      const orchestrator = new GameCollaborationOrchestrator({ ...f.options,
        reviewContract: async context => reviewed(context, true),
        remainingEvidence: async (...args) => remainingEvidence(...args) });
      const remaining = await orchestrator.ensure(f.input);
      assert.equal(remaining.status, 'started', remaining.reason);
      assert.equal(remaining.dependencyWaiting?.length, 1);
      const reservedId = remaining.dependencyWaiting![0].taskId;
      const producer = f.collaboration.tasks('owner', 'session')
        .find(t => t.window === 2 && t.role.id === 'gameplay')!;
      assert.equal(f.store.get('subagent-task', reservedId, 'owner'), undefined);
      await until(() => f.releases.has(producer.id), 'new producer did not start');
      f.releases.get(producer.id)!();
      const report = await f.collaboration.wait('owner', f.project.id, producer.id, 25);
      assert.equal(report.status, 'reported');
      await orchestrator.ensure(f.input);
      assert.equal(f.store.get('subagent-task', reservedId, 'owner'), undefined);
      await f.collaboration.verify('owner', f.project.id, f.parent.id, producer.id);
      await f.collaboration.merge('owner', f.project.id, f.parent.id, producer.id, new AbortController().signal);
      const resumed = await new GameCollaborationOrchestrator({ ...f.options,
        reviewContract: async context => reviewed(context, true),
        remainingEvidence: async (...args) => remainingEvidence(...args) }).ensure(f.input);
      assert(f.store.get('subagent-task', reservedId, 'owner'), JSON.stringify({
        resumed, decisions: f.events.filter(e => e.data.event === 'dependency-wait-arbitration').map(e => e.data),
      }));
      const consumer = f.collaboration.get('owner', f.project.id, reservedId);
      assert.equal(consumer.window, 2);
      assert.deepEqual(consumer.dependsOn, [producer.id]);
      assert(consumer.dependencyPreparation);
      assert.notEqual(consumer.sourceBinding!.sourceSha256, remaining.sourceSha256);
      await until(() => f.releases.has(reservedId), 'prepared consumer did not start');
      assert(f.collaboration.get('owner', f.project.id, reservedId).consumedDependencies);
      assert.equal(f.starts.filter(ctx => ctx.task.id === reservedId).length, 1);
      assert.equal(f.store.get<any>('game-collaboration-remaining-dispatch', remaining.intentId!, 'owner').sourceSha256,
        remaining.sourceSha256);
    } finally { await f.close(); }
  });

test(
  'an attested visual gap after playable input and merged art dispatches requested motion alongside presentation',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture(true, true, true);
    try {
      await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'original private workers did not start');
      await deliverFixtureWindow(f, 1, true);
      const plan = parseFrozenGameContract(JSON.stringify(contract()), '复刻完整游戏', 'web').plan;
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        reviewContract: async (context) => reviewed(context, true),
        remainingEvidence: async (input, goal, source) => {
          const assessment = remainingEvidence(input, goal, source);
          const job = passingFixturePlaytest(input, assessment);
          for (const staleOrIncomplete of [
            { ...job, sourceSha256: hash('prior version') },
            { ...job, inputActions: 0 },
            { ...job, assertions: job.assertions.slice(1) },
            { ...job, status: 'failed' as const },
          ])
            assert(
              remainingGameWork(
                assessment,
                input,
                goal,
                source,
                plan,
                undefined,
                staleOrIncomplete,
                true,
              )?.roles.some((role) => role.id === 'gameplay'),
            );
          f.store.put('playtest', 'owner', job);
          return assessment;
        },
      });
      const result = await orchestrator.ensure(f.input);
      assert.equal(result.status, 'started', result.reason);
      assert.equal(result.remainingWork?.passingFlowPlaytestId, 'actual-playtest');
      assert.equal(result.remainingWork?.assetHandoffRequirement, 'motion');
      await until(
        () => f.starts.filter((ctx) => ctx.task.window === 2).length === 2,
        'art and presentation did not start together',
      );
      const tasks = f.collaboration.tasks('owner', 'session').filter((task) => task.window === 2);
      assert.deepEqual(tasks.map((task) => task.role.id).sort(), ['assets', 'framework']);
      assert.equal(tasks.find((task) => task.role.id === 'assets')?.assetHandoffRequirement, 'motion');
      assert.match(tasks.find((task) => task.role.id === 'assets')!.objective, /先查看现有交接和原片连续帧/);
      assert.equal(tasks.find((task) => task.role.id === 'framework')?.assetHandoffRequirement, undefined);
      assert.deepEqual(
        tasks.map((task) => task.status),
        ['running', 'running'],
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'one disjoint motion pack can start beside an idle deferred art manifest without changing the old task or window',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    const traces = new TraceService(f.store);
    try {
      await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'original private workers did not start');
      const art = f.collaboration.tasks('owner', 'session').find((task) => task.role.id === 'assets')!;
      await deliverFixtureWindow(f, 1, true, art.id);
      const changes = new SubagentChangesService({ ...f.options });
      const scope = {
        ownerId: 'owner', projectId: f.project.id, sessionId: 'session',
        runId: f.parent.id, goalId: f.goal.id, contractHash: f.goal.contractHash!,
      };
      const source = await f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
      const intake = await readSubagentIntake({
        service: f.collaboration, changes, ...scope, source,
      });
      traces.start({ owner: 'owner', project: f.project.id, session: 'session', run: f.parent.id }, { goalId: f.goal.id });
      traces.append('owner', f.parent.id, {
        kind: 'goal.subagent_intake.observed', name: 'source intake', spanId: f.parent.id, payload: intake,
      });
      traces.append('owner', f.parent.id, {
        kind: 'model.request', name: 'observed intake', spanId: f.parent.id,
        payload: { messages: [{ role: 'system', content: JSON.stringify({ subagentIntake: intake.text }) }] },
      });
      const deferred = await f.collaboration.recordDisposition('owner', f.project.id, 'session', f.parent.id,
        'fixture-defer-art', {
          taskId: art.id, decision: 'defer', reason: 'The old media handoff awaits independent acceptance.',
          missingEvidence: ['The old manifest is insufficient to verify what appears in the current playable build.'],
        }, changes);
      assert(deferred.receipt);
      const old = f.collaboration.get('owner', f.project.id, art.id);
      const plan = f.collaboration.plan('owner', 'session');
      let confirmed = false;
      let motionGap = false;
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        externalStateConfirmed: async () => confirmed,
        currentExecutionMethod: async () => ({
          version: 1, projectSearchProtocol: 'project-search-v1',
          tools: ['analyze_reference', 'export_reference_frame', 'generate_image', 'analyze_attachment',
            'get_perception_result', 'inspect_game_asset_pixels', 'write_file'],
        }),
        reviewContract: async (context) => reviewed(context, true),
        remainingEvidence: async (input, goal, sha) => {
          const assessment = remainingEvidence(input, goal, sha);
          const feedback = assessment.criteria.find(({ criterion }) => criterion === 'feedback')!;
          feedback.reason = 'Reference uses an attack animation missing from the observed build.';
          if (motionGap) feedback.motionGap = true;
          f.store.put('playtest', 'owner', passingFixturePlaytest(input, assessment));
          return assessment;
        },
      });
      // Free text alone cannot trigger a motion worker. An explicit constraint overrides the assessment.
      assert.equal((await orchestrator.ensure(f.input)).reason, 'deferred_art_needs_current_motion_evidence');
      motionGap = true;
      const parent = f.store.get<Run>('run', f.parent.id, 'owner')!;
      const restricted = structuredClone(parent);
      restricted.requirements!.constraints.push({
        messageId: 'u', quote: '不要新增特效', action: 'gameMotion', value: 'forbid',
      });
      f.store.put('run', 'owner', restricted);
      assert.equal((await orchestrator.ensure(f.input)).reason, 'deferred_art_needs_current_motion_evidence');
      f.store.put('run', 'owner', parent);
      assert.equal((await orchestrator.ensure(f.input)).reason, 'deferred_art_motion_unavailable_or_external_unknown');
      confirmed = true;
      const lease = f.collaboration.leases.acquire('owner', f.project.id, 'another-editor', ['handoffs/assets/']);
      assert.equal((await orchestrator.ensure(f.input)).reason, 'deferred_art_motion_path_conflict');
      f.collaboration.leases.release('owner', 'another-editor', lease);
      const result = await orchestrator.ensure(f.input);
      assert.equal(result.status, 'started', result.reason);
      assert.equal(result.reason, 'deferred_art_independent_motion_dispatched');
      assert.equal(result.remainingWork?.passingFlowPlaytestId, 'actual-playtest');
      const [motionId] = result.taskIds!;
      await until(() => f.starts.some(({ task }) => task.id === motionId), 'motion worker did not start');
      const motion = f.collaboration.get('owner', f.project.id, motionId);
      assert.equal(motion.assetHandoffRequirement, 'motion');
      assert.equal(motion.window, art.window);
      assert.match(motion.writePaths[0], /^handoffs\/assets\/motion-[a-f0-9]{20}\/$/);
      assert(motion.objective.includes(motion.writePaths[0].split('/')[2]));
      assert.deepEqual(motion.dependsOn, []);
      assert.deepEqual(f.collaboration.get('owner', f.project.id, art.id), old);
      assert.deepEqual(f.collaboration.plan('owner', 'session'), plan);
      assert.equal(f.collaboration.sourceDisposition('owner', f.project.id, art.id)?.receipt?.id, deferred.receipt.id);
      assert.equal(f.collaboration.taskSettlement('owner', f.project.id, art.id).settled, false);
      await orchestrator.ensure(f.input);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 4);
    } finally {
      traces.close();
      await f.close();
    }
  },
);

test(
  'no-change remaining workers cannot respawn through fresh assessment IDs, paraphrases, empty windows or unrelated source edits',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture(true, false);
    try {
      await f.orchestrator.ensure(f.input);
      await cancelFixtureTasks(f);
      let serial = 0;
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        reviewContract: async (context) => reviewed(context, true),
        remainingEvidence: async (...args) => {
          const evidence = remainingEvidence(...args);
          evidence.assessmentId = 'fresh-' + ++serial;
          evidence.resultSha256 = hash('different-output-' + serial);
          evidence.criteria.forEach((criterion) => (criterion.reason = 'Paraphrase ' + serial));
          return evidence;
        },
      });
      assert.equal((await orchestrator.ensure(f.input)).status, 'started');
      await deliverFixtureWindow(f, 2, false);
      const consumed = await orchestrator.ensure(f.input);
      assert.equal(consumed.reason, 'remaining_delivery_already_consumed');
      assert.equal(consumed.remainingWork?.dispatchStatus, 'not-dispatched');
      assert.equal(consumed.remainingWork?.score, 60);
      assert.equal(consumed.remainingWork?.findings?.length, 4);
      const plan = f.collaboration.plan('owner', 'session')!;
      f.collaboration.nextWindow('owner', 'session', plan.revision);
      assert.equal(
        (await orchestrator.ensure(f.input)).reason,
        'remaining_delivery_already_consumed',
      );
      await writeFile(
        join(f.project.root, 'main-note.txt'),
        'A source change alone does not make an empty worker productive.',
      );
      assert.equal(
        (await orchestrator.ensure(f.input)).reason,
        'same_remaining_gap_requires_real_delivery_or_new_gap',
      );
      assert.equal(f.collaboration.tasks('owner', 'session').length, 6);
      assert.equal(f.store.list('game-collaboration-remaining-dispatch', 'owner').length, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  'legacy Agent cancel requires the exact archived final task version; unknown or user-cancelled roles stay excluded without blocking safe roles',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    let legacyStore: Store | undefined;
    let legacyService: CollaborationService | undefined;
    try {
      const original = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'old workers not started');
      await f.collaboration.close();
      // Import a pre-sidecar fixture database, without weakening or deleting the
      // current service's immutable cancellation evidence.
      legacyStore = new Store(join(f.dir, 'legacy.sqlite'));
      for (const row of f.store.db.prepare('SELECT kind, owner, data FROM records').all() as Array<{
        kind: string;
        owner: string;
        data: string;
      }>) {
        if (row.kind === 'subagent-cancellation') continue;
        const value = JSON.parse(row.data);
        if (row.kind === 'subagent-task') {
          value.cancellation = undefined;
          value.status = 'cancelled';
        }
        legacyStore.put(row.kind, row.owner, value);
      }
      const archive = new ToolContextArchive(legacyStore);
      for (const id of original.taskIds!) {
        const task = legacyStore.get<any>('subagent-task', id, 'owner')!;
        // Migration fixture: exact saved pre-sidecar cancellation records.
        const legacy = legacyStore.put('subagent-task', 'owner', {
          ...task,
          status: 'cancelled',
          cancellation: undefined,
        });
        if (task.role.id !== 'assets')
          archive.save(
            { ownerId: 'owner', projectId: f.project.id, sessionId: 'session', runId: f.parent.id },
            {
              id: 'legacy-cancel-' + task.role.id,
              name: 'cancel_subagent',
              arguments: { taskId: id },
            },
            { content: [{ type: 'text', text: JSON.stringify(legacy) }], details: {} },
            false,
            new Date().toISOString(),
          );
      }
      const service = (legacyService = f.service(legacyStore));
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        store: legacyStore,
        collaboration: service,
        reviewContract: async (context) => reviewed(context, true),
        remainingEvidence: async (...args) => remainingEvidence(...args),
      });
      const next = await orchestrator.ensure(f.input);
      assert.equal(next.status, 'started', next.reason);
      await until(
        () => f.starts.filter((ctx) => ctx.task.window === 2).length === 2,
        'safe remaining roles not started',
      );
      const tasks = service.tasks('owner', 'session').filter((task) => task.window === 2);
      assert.deepEqual(tasks.map((task) => task.role.id).sort(), ['framework', 'gameplay']);
      assert.equal(
        tasks.length,
        2,
        'Unknown assets cancellation does not revive that role or block two proven-safe roles',
      );
      const intent = legacyStore.get<any>(
        'game-collaboration-remaining-dispatch',
        next.intentId!,
        'owner',
      )!;
      assert.equal(intent.cancellationEvidence.length, 2);
      assert.deepEqual(next.remainingWork?.unassignedRoles, ['assets']);
      assert.equal(
        next.remainingWork?.unassignedReason,
        'cancelled_role_without_current_authority',
      );
      assert.equal(next.remainingWork?.dispatchStatus, 'started');
      assert(
        intent.cancellationEvidence.every(
          (proof: any) => proof.origin === 'agent' && /^[a-f0-9]{64}$/.test(proof.sha256),
        ),
      );
      assert(
        service.tasks('owner', 'session').find((task) => task.role.id === 'assets')!.status ===
          'cancelled',
      );
    } finally {
      await legacyService?.close();
      legacyStore?.close();
      await f.close();
    }
  },
);

test(
  'explicit user cancellation excludes that role and an active manual window cannot be overwritten',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    try {
      const initial = await f.orchestrator.ensure(f.input);
      assert.equal(initial.status, 'started', initial.reason);
      await cancelFixtureTasks(f, ['assets']);
      let calls = 0;
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        reviewContract: async (context) => reviewed(context, true),
        remainingEvidence: async (...args) => {
          calls++;
          return remainingEvidence(...args);
        },
      });
      const next = await orchestrator.ensure(f.input);
      assert.equal(next.status, 'started', next.reason);
      assert.deepEqual(
        f.collaboration
          .tasks('owner', 'session')
          .filter((task) => task.window === 2)
          .map((task) => task.role.id)
          .sort(),
        ['framework', 'gameplay'],
      );
      assert.equal(calls, 1);
      const oldPlan = f.collaboration.plan('owner', 'session')!;
      const manualInput = {
        objective: 'Actual manual work',
        milestones: ['Preserve worker'],
        revision: oldPlan.revision,
        roles: [{ id: 'manual', name: 'Manual', kind: 'implementer', writePaths: ['manual/'] }],
      };
      assert.throws(
        () => f.collaboration.setPlan('owner', 'session', f.project.id, manualInput),
        /当前窗口尚有待核验任务/,
        'A live remaining-work window must reject plan replacement',
      );
      await cancelFixtureTasks(f);
      f.collaboration.setPlan('owner', 'session', f.project.id, manualInput);
      await f.collaboration.delegate(
        'owner',
        'fixture',
        'session',
        f.project.id,
        f.parent.id,
        'demo',
        {
          roleId: 'manual',
          objective: 'Actual private manual work',
          acceptance: 'Review actual handoff',
          writePaths: ['manual/'],
        },
      );
      const manualPlan = f.collaboration.plan('owner', 'session')!;
      assert.equal((await orchestrator.ensure(f.input)).nextAction, 'continue_current_window');
      assert.equal(f.collaboration.plan('owner', 'session')!.revision, manualPlan.revision);
      assert.equal(calls, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  'partial remaining dispatch preserves actual IDs and never replays after uncertainty or restart',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    try {
      await f.orchestrator.ensure(f.input);
      await cancelFixtureTasks(f);
      const delegate = f.collaboration.delegate.bind(f.collaboration);
      let calls = 0;
      f.collaboration.delegate = (async (...args: Parameters<CollaborationService['delegate']>) => {
        const task = await delegate(...args);
        if (++calls === 2) throw Error('Lost local acknowledgement after actual child creation');
        return task;
      }) as CollaborationService['delegate'];
      const options = {
        ...f.options,
        reviewContract: async (context: GameContractReviewContext) => reviewed(context, true),
        remainingEvidence: async (...args: Parameters<typeof remainingEvidence>) =>
          remainingEvidence(...args),
      };
      const failed = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(failed.status, 'needs_reconcile');
      assert.equal(failed.taskIds!.length, 2);
      const ids = [...failed.taskIds!].sort();
      assert.equal(
        (await new GameCollaborationOrchestrator(options).ensure(f.input)).status,
        'needs_reconcile',
      );
      assert.equal(calls, 2, 'No new child/model invocation may replay an uncertain dispatch');
      assert.deepEqual(
        f.collaboration
          .tasks('owner', 'session')
          .filter((task) => task.window === 2)
          .map((task) => task.id)
          .sort(),
        ids,
      );
      assert.equal(
        f.store.get<any>('game-collaboration-remaining-dispatch', failed.intentId!, 'owner')!
          .status,
        'needs_reconcile',
      );
    } finally {
      await f.close();
    }
  },
);

for (const race of ['contract-rejected', 'source-change', 'manual-window', 'user-optout'] as const)
  test(
    'remaining dispatch respects current evidence/review/ownership boundaries: ' + race,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () => {
      const f = await fixture();
      try {
        await f.orchestrator.ensure(f.input);
        await cancelFixtureTasks(f);
        const options = {
          ...f.options,
          reviewContract: async (context: GameContractReviewContext) =>
            reviewed(context, race !== 'contract-rejected'),
          remainingEvidence: async (...args: Parameters<typeof remainingEvidence>) => {
            const evidence = remainingEvidence(...args);
            if (race === 'source-change')
              await writeFile(join(f.project.root, 'new-source.txt'), 'Actual changed bytes');
            if (race === 'manual-window')
              f.collaboration.nextWindow(
                'owner',
                'session',
                f.collaboration.plan('owner', 'session')!.revision,
              );
            return evidence;
          },
        };
        if (race === 'user-optout') {
          f.store.put('run','owner',{...f.parent,requirements:{...f.parent.requirements!,constraints:[
            ...f.parent.requirements!.constraints,{messageId:'edit',quote:'不要使用子Agent',action:'collaborate',value:'forbid'},
          ]}});
          f.changeGoal({
            userConstraints: [{ text: '不要使用子Agent', at: new Date().toISOString() }],
          });
        }
        const result = await new GameCollaborationOrchestrator(options).ensure(f.input);
        assert.notEqual(result.status, 'started');
        assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
        assert.equal(f.store.list('game-collaboration-remaining-dispatch', 'owner').length, 0);
        if (race === 'contract-rejected') assert.equal(result.nextAction, 'correct_contract');
      } finally {
        await f.close();
      }
    },
  );

test(
  'host actually delegates two workers plus a queued third once, all from one private baseline even after main adds its entry',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    try {
      const [first, concurrent] = await Promise.all([
        f.orchestrator.ensure(f.input),
        new GameCollaborationOrchestrator(f.options).ensure(f.input),
      ]);
      assert.equal(first.status, 'started', first.reason);
      assert.deepEqual(first, concurrent);
      assert.equal(first.taskIds?.length, 3);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
      await until(
        () => f.starts.length === 2,
        () =>
          'two automatic workers did not actually start: ' +
          JSON.stringify(
            f.collaboration
              .tasks('owner', 'session')
              .map((task) => ({ status: task.status, summary: task.summary })),
          ),
      );
      const third = f.collaboration
        .tasks('owner', 'session')
        .find((task) => task.role.id === 'framework')!;
      assert.equal(third.status, 'queued');
      assert(f.starts.every((ctx) => ctx.task.baseSha256 === first.sourceSha256));
      assert(!JSON.stringify(first).includes(f.dir));
      assert(!JSON.stringify(f.events).includes('baselineRoot'));
      assert(
        !JSON.stringify(f.collaboration.view('owner', 'session', f.project.id)).includes(f.dir),
        'public tasks never expose the baseline or branch roots',
      );
      const currentSource = () =>
        f.executor.file<EngineSnapshot>(f.project.root, false, 'fingerprint_project', {});
      const scope = { ...f.input, contractHash: f.goal.contractHash! };
      const before = await currentSource();
      const absent = f.orchestrator.observeMainFiles(scope, before);
      assert.deepEqual(absent?.missingPaths, ['index.html', 'main.js']);
      assert.equal(absent?.sourceSha256, before.sha256);
      assert.equal(absent?.grantsPermissions, false);
      assert.equal(f.orchestrator.observeMainFiles(scope, { ...before, excludedCount: 1 }), undefined);
      assert.equal(f.orchestrator.observeMainFiles({ ...scope, contractHash: hash('stale') }, before), undefined);
      await writeFile(join(f.project.root, 'index.html'), 'main owns and integrates this entry');
      const present = f.orchestrator.observeMainFiles(scope, await currentSource());
      assert.deepEqual(present?.missingPaths, ['main.js']);
      assert.deepEqual(present?.presentPaths, ['index.html']);
      const assetWorker = f.starts.find((ctx) => ctx.task.role.id === 'assets')!;
      f.releases.get(assetWorker.task.id)!();
      await until(() => f.starts.length === 3, 'queued framework did not start automatically');
      const framework = f.starts.find((ctx) => ctx.task.role.id === 'framework')!;
      assert.equal(
        framework.task.baseSha256,
        first.sourceSha256,
        'a queued worker clones the same immutable baseline, not the changed main tree',
      );
      await assert.rejects(readFile(join(framework.project.root, 'index.html')), /ENOENT/);
      for (const release of [...f.releases.values()]) release();
      for (const taskId of first.taskIds!)
        assert.equal(
          (await f.collaboration.wait('owner', f.project.id, taskId, 25)).status,
          'reported',
        );
      await f.collaboration.verify('owner', f.project.id, 'main-integration', framework.task.id);
      await f.collaboration.merge(
        'owner',
        f.project.id,
        'main-integration',
        framework.task.id,
        new AbortController().signal,
      );
      assert.equal(
        await readFile(join(f.project.root, 'index.html'), 'utf8'),
        'main owns and integrates this entry',
      );
      assert.match(await readFile(join(f.project.root, 'runtime/render.js'), 'utf8'), /framework/);
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'existing');
      assert.equal(f.starts.length, 3);
      assert.equal(f.events.length, 1);
      assert.equal(f.events[0].name, 'host.auto_delegation');
      assert.equal(f.events[0].data.parentRunId, f.parent.id);
      assert.equal(f.events[0].data.contractSha256, first.contractSha256);
    } finally {
      await f.close();
    }
  },
);

test(
  'missing/unobserved/invalid contracts, disabled collaboration, Plan and small repairs never start product workers',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture(false);
    try {
      const missing = await f.orchestrator.ensure(f.input);
      assert.equal(missing.status, 'waiting_contract');
      assert.match(missing.reason!, /contract_missing_read_probe_only/);
      const initialGuide = missing.contractFormatGuide?.join(' ') || '';
      assert.match(initialGuide, /observedFacts.*非空数组/u);
      assert.match(initialGuide, /modules.*非空对象/u);
      assert.match(initialGuide, /owner为gameplay和framework/u);
      assert.equal(missing.contractValidation, undefined, 'no file has failed validation yet');
      assert(
        !missing.reason!.includes('ENOENT'),
        'a missing read probe cannot masquerade as a failed write',
      );
      await assert.rejects(readFile(join(f.project.root, 'docs/game-contract.json')), /ENOENT/);
      await f.writeContract('{ invalid');
      const invalidJson = await f.orchestrator.ensure(f.input);
      assert.equal(invalidJson.status, 'waiting_contract');
      assert.deepEqual(invalidJson.contractValidation?.guide, missing.contractFormatGuide);
      await f.writeContract({ ...contract(), observedFacts: [] });
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'waiting_contract');
      await f.writeContract({
        frozen: true,
        entry: { html: 'index.html' },
        modules: { gameplay: { path: 'gameplay/', owner: 'gameplay' } },
      });
      const invalidShape = await f.orchestrator.ensure(f.input);
      assert.equal(invalidShape.status, 'waiting_contract');
      assert.deepEqual(
        invalidShape.contractValidation?.issues.map((issue) => issue.path),
        ['/observedFacts', '/entry', '/modules/gameplay/path'],
      );
      assert.match(invalidShape.contractValidation!.guide.join(' '), /不能编造事实/);
      assert.equal(f.collaboration.tasks('owner', f.input.session).length, 0);
      await f.writeContract();
      assert.equal(
        (await f.orchestrator.ensure({ ...f.input, authorized: false })).status,
        'skipped',
      );
      assert.equal((await f.orchestrator.ensure({ ...f.input, planning: true })).status, 'skipped');
      f.store.put('run','owner',{...f.parent,requirements:undefined});
      f.changeGoal({ objective: '修复游戏开始按钮的颜色' });
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'skipped');
      for (const text of ['不要使用子Agent，由主Agent完成', '不使用子Agent', '无需自动协作']) {
        f.store.put('run','owner',{...f.parent,requirements:{...f.parent.requirements!,constraints:[
          ...f.parent.requirements!.constraints,{messageId:'edit',quote:text,action:'collaborate',value:'forbid'},
        ]}});
        f.changeGoal({
          objective: f.goal.objective,
          userConstraints: [{ text, at: new Date().toISOString() }],
        });
        assert.equal((await f.orchestrator.ensure(f.input)).status, 'skipped', text);
      }
      assert.equal(f.starts.length, 0);
      assert.equal(f.collaboration.plan('owner', 'session'), undefined);
      assert.equal(f.store.list('game-collaboration-dispatch', 'owner').length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  'an old on-disk contract without a current Goal write receipt, unselected reference and existing manual collaboration are not silently adopted',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      for (const row of f.store.list<{ id: string }>('tool-payload', 'owner'))
        f.store.remove('tool-payload', row.id, 'owner');
      assert.equal(
        (await f.orchestrator.ensure(f.input)).reason,
        'contract_not_frozen_by_current_goal_with_verified_tool_receipt',
      );
      await f.writeContract();
      assert.equal(
        (await f.orchestrator.ensure({ ...f.input, referenceIds: [] })).reason,
        'contract_reference_not_selected_by_current_goal',
      );
      const manual = f.collaboration.setPlan('owner', 'session', f.project.id, {
        objective: '用户已指定手动分工',
        milestones: ['保留规划'],
        roles: [{ id: 'manual', name: '用户角色', kind: 'implementer', writePaths: ['custom/'] }],
      });
      await rm(join(f.project.root, 'docs/game-contract.json'));
      const result = await f.orchestrator.ensure(f.input);
      assert.equal(result.status, 'existing');
      assert.equal(f.collaboration.plan('owner', 'session')?.revision, manual.revision);
      assert.equal(f.collaboration.plan('owner', 'session')?.roles[0].id, 'manual');
      assert.equal(f.starts.length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  'a frozen interface file change fences old workers and cannot automatically dispatch a second set',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    try {
      const first = await f.orchestrator.ensure(f.input);
      assert.equal(first.status, 'started');
      await until(() => f.starts.length === 2, 'workers not started');
      await f.writeContract({
        ...contract(),
        version: 2,
        modules: { ...contract().modules, 'runtime/render.js': ['replacementInterface'] },
      });
      const again = await f.orchestrator.ensure(f.input);
      assert.equal(again.status, 'needs_reconcile');
      await assert.rejects(f.starts[0].assertLive(), /冻结开发契约已失效/);
      await assert.rejects(f.starts[1].assertLive(), /冻结开发契约已失效/);
      await until(
        () => !f.collaboration.hasActive('owner', 'session'),
        'stale tasks or queued sibling remained live',
      );
      assert.equal(
        f.starts.length,
        2,
        'third worker must reject the changed contract before invoking its child runner',
      );
      assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'needs_reconcile');
    } finally {
      await f.close();
    }
  },
);

test(
  'restart and a partially unknown launch preserve intent/task IDs and never automatically replay workers',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    try {
      const original = f.collaboration.delegate.bind(f.collaboration);
      f.collaboration.delegate = (async (...args: Parameters<CollaborationService['delegate']>) => {
        const created = await original(...args);
        await until(
          () => f.starts.some((ctx) => ctx.task.id === created.id),
          'first task was not truly launched',
        );
        throw Error('fixture lost dispatch return after a real child launch');
      }) as CollaborationService['delegate'];
      const unknown = await f.orchestrator.ensure(f.input);
      assert.equal(unknown.status, 'needs_reconcile');
      assert.equal(
        unknown.taskIds?.length,
        1,
        'task lineage is recovered from the host orchestration ID even when the return was lost',
      );
      assert.equal(f.starts.length, 1);
      await f.collaboration.close();
      const restarted = f.service();
      const next = new GameCollaborationOrchestrator({ ...f.options, collaboration: restarted });
      assert.equal((await next.ensure(f.input)).status, 'needs_reconcile');
      assert.equal(f.starts.length, 1);
      assert.equal(f.store.list('game-collaboration-dispatch', 'owner').length, 1);
      f.store.put('agent-goal', 'owner', { ...f.goal, id: 'new-goal' });
      assert.equal(
        (await next.ensure(f.input)).status,
        'skipped',
        'an old Goal cannot borrow a new session Goal to replay its launch',
      );
      assert.equal(f.starts.length, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  'a completely recorded cancelled dispatch is known terminal across main rounds, without replay or overriding a new manual work window',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    try {
      const first = await f.orchestrator.ensure(f.input);
      assert.equal(first.status, 'started');
      await until(() => f.starts.length === 2, 'original workers did not start');
      await Promise.all(
        first.taskIds!.map((id) => f.collaboration.cancel('owner', f.project.id, id)),
      );
      assert(f.collaboration.tasks('owner', 'session').every((t) => t.status === 'cancelled'));
      const originalStarts = f.starts.length;
      const intentBefore = f.store.get('game-collaboration-dispatch', first.intentId!, 'owner');
      const tasksBefore = f.collaboration.tasks('owner', 'session');
      const previousPlan = f.collaboration.plan('owner', 'session');
      f.store.put('run', 'owner', { ...f.parent, status: 'completed' });
      const parent = { ...f.parent, id: 'next-main-round', status: 'running' as const };
      f.store.put('run', 'owner', parent);
      f.changeGoal({ currentRunId: parent.id, rounds: f.goal.rounds + 1 });
      const input = { ...f.input, parentRun: parent.id };
      const terminal = await f.orchestrator.ensure(input);
      assert.equal(terminal.status, 'known_terminal');
      assert.equal(terminal.nextAction, 'plan_remaining_work');
      assert.equal(terminal.reason, 'prior_dispatch_known_terminal_no_automatic_replay');
      assert.deepEqual(terminal.taskIds, first.taskIds);
      assert.equal(terminal.currentWindowTaskIds, undefined);
      assert.equal(f.starts.length, originalStarts, 'No old child/model is revived across rounds');
      assert.deepEqual(
        f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'),
        intentBefore,
      );
      assert.deepEqual(f.collaboration.tasks('owner', 'session'), tasksBefore);
      assert.deepEqual(f.collaboration.plan('owner', 'session'), previousPlan);

      const currentSha = await f.writeContract({ ...contract(), version: 2 }, parent.id);
      const historical = await f.orchestrator.ensure(input);
      assert.equal(historical.status, 'known_terminal');
      assert.equal(historical.requiresReplan, true);
      assert.equal(historical.historicalContractSha256, first.contractSha256);
      assert.equal(historical.currentContractSha256, currentSha);
      assert.equal(historical.currentContractReviewStatus, 'not_assessed');
      assert.equal(historical.nextAction, 'plan_remaining_work');
      assert.deepEqual(
        f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'),
        intentBefore,
      );

      const manualPlan = f.collaboration.setPlan('owner', 'session', f.project.id, {
        revision: previousPlan!.revision,
        objective: 'A separately defined remaining-work window',
        milestones: ['Verify remaining presentation'],
        roles: [
          {
            id: 'remaining',
            name: 'Remaining presentation',
            kind: 'implementer',
            writePaths: ['remaining/'],
          },
        ],
      });
      const manual = await f.collaboration.delegate(
        'owner',
        'fixture',
        'session',
        f.project.id,
        parent.id,
        'demo',
        {
          roleId: 'remaining',
          objective: 'Implement only new remaining work',
          acceptance:
            'Deliver this separate module for main review without claiming Goal completion',
          writePaths: ['remaining/'],
        },
      );
      await until(
        () => f.starts.some((c) => c.task.id === manual.id),
        'new independent manual window did not start',
      );
      const startsWithManual = f.starts.length;
      const active = await f.orchestrator.ensure(input);
      assert.equal(
        active.status,
        'known_terminal',
        'Old receipt remains terminal; new work is a separate task',
      );
      assert.equal(active.nextAction, 'continue_current_window');
      assert.deepEqual(active.currentWindowTaskIds, [manual.id]);
      assert.deepEqual(active.taskIds, first.taskIds);
      assert.equal(active.requiresReplan, true);
      assert.equal(active.currentContractSha256, currentSha);
      assert.equal(f.collaboration.get('owner', f.project.id, manual.id).status, 'running');
      assert.equal(f.collaboration.plan('owner', 'session')?.revision, manualPlan.revision);
      assert.deepEqual(
        f.collaboration.plan('owner', 'session')?.roles.map((r) => r.id),
        ['remaining'],
      );
      assert.equal(f.starts.length, startsWithManual);
      assert.deepEqual(
        f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'),
        intentBefore,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'real merged and verified no-change deliveries settle the original dispatch, while reported changes still await integration',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const f = await fixture();
    try {
      f.mark('settlement.dispatch-start');
      const first = await f.orchestrator.ensure(f.input);
      f.mark('settlement.dispatch-returned', { status: first.status });
      await until(() => f.starts.length === 2, 'original workers did not start');
      f.releases.get(f.starts.find((c) => c.task.role.id === 'assets')!.task.id)!();
      await until(() => f.starts.length === 3, 'queued worker did not start');
      for (const release of [...f.releases.values()]) release();
      for (const id of first.taskIds!) await f.collaboration.wait('owner', f.project.id, id, 25);
      f.mark('settlement.reports-returned');
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'existing');
      await f.writeContract({ ...contract(), version: 2 });
      assert.equal(
        (await f.orchestrator.ensure(f.input)).status,
        'needs_reconcile',
        'Reported deliveries stay tied to the old contract',
      );
      await f.writeContract(contract());
      for (const id of first.taskIds!) {
        f.mark('settlement.verify-start', { taskId: id });
        await f.collaboration.verify('owner', f.project.id, f.parent.id, id);
        f.mark('settlement.verify-returned', { taskId: id });
        assert.equal(
          (await f.orchestrator.ensure(f.input)).status,
          'existing',
          'Verified with changes is not settled until merge',
        );
        await f.writeContract({ ...contract(), version: 2 });
        assert.equal(
          (await f.orchestrator.ensure(f.input)).status,
          'needs_reconcile',
          'Verified unmerged changes stay tied to the old contract',
        );
        await f.writeContract(contract());
        await f.collaboration.merge(
          'owner',
          f.project.id,
          f.parent.id,
          id,
          new AbortController().signal,
        );
        f.mark('settlement.merge-returned', { taskId: id });
      }
      const starts = f.starts.length;
      const merged = await f.orchestrator.ensure(f.input);
      f.mark('settlement.changed-settled', { status: merged.status });
      assert.equal(merged.status, 'known_terminal');
      assert.equal(merged.nextAction, 'plan_remaining_work');
      assert(f.collaboration.tasks('owner', 'session').every((t) => t.status === 'merged'));
      assert.equal(f.starts.length, starts);
    } finally {
      await f.close();
    }

    const empty = await fixture(true, false);
    try {
      empty.mark('settlement.empty-dispatch-start');
      const first = await empty.orchestrator.ensure(empty.input);
      empty.mark('settlement.empty-dispatch-returned', { status: first.status });
      await until(() => empty.starts.length === 2, 'read-only original workers did not start');
      empty.releases.get(empty.starts.find((c) => c.task.role.id === 'assets')!.task.id)!();
      await until(() => empty.starts.length === 3, 'read-only queued worker did not start');
      for (const release of [...empty.releases.values()]) release();
      for (const id of first.taskIds!) {
        const task = await empty.collaboration.wait('owner', empty.project.id, id, 25);
        assert.equal(task.status, 'reported');
        assert.equal(task.changes.length, 0);
        await empty.collaboration.verify('owner', empty.project.id, empty.parent.id, id);
        empty.mark('settlement.empty-verified', { taskId: id });
      }
      const settled = await empty.orchestrator.ensure(empty.input);
      empty.mark('settlement.empty-settled', { status: settled.status });
      assert.equal(settled.status, 'known_terminal');
      assert.equal(settled.nextAction, 'plan_remaining_work');
      assert(
        empty.collaboration
          .tasks('owner', 'session')
          .every((t) => t.status === 'verified' && !t.changes.length),
      );
    } finally {
      await empty.close();
    }
  },
);

test(
  'unsafe, incomplete, foreign or changed original dispatch records still require reconciliation and never start new work',
  { skip: process.platform !== 'darwin', timeout: 25000 },
  async () => {
    const f = await fixture();
    try {
      const first = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'workers did not start');
      await Promise.all(
        first.taskIds!.map((id) => f.collaboration.cancel('owner', f.project.id, id)),
      );
      const initialStarts = f.starts.length,
        taskId = first.taskIds![0];
      const original = f.store.get<any>('subagent-task', taskId, 'owner')!;
      const intent = f.store.get<any>('game-collaboration-dispatch', first.intentId!, 'owner')!;
      const patches = [
        ...['unknown', 'interrupted', 'stale', 'contradicted'].map((status) => ({ status })),
        { ownerId: 'other-owner' },
        { projectId: 'other-project' },
        { sessionId: 'other-session' },
        { parentRunId: 'other-parent' },
        { goalBinding: { ...original.goalBinding, goalId: 'other-goal' } },
        { goalBinding: { ...original.goalBinding, contractHash: 'b'.repeat(64) } },
        { sourceBinding: { ...original.sourceBinding, contractSha256: 'b'.repeat(64) } },
        { sourceBinding: { ...original.sourceBinding, sourceSha256: 'b'.repeat(64) } },
        { sourceBinding: { ...original.sourceBinding, contractPath: 'docs/other-contract.json' } },
        { baseSha256: 'b'.repeat(64) },
      ];
      for (const patch of patches) {
        f.store.put('subagent-task', 'owner', { ...original, ...patch });
        const result = await f.orchestrator.ensure(f.input);
        assert.equal(result.status, 'needs_reconcile', JSON.stringify(patch));
        assert.equal(result.nextAction, undefined);
        f.store.put('subagent-task', 'owner', original);
      }
      f.store.remove('subagent-task', taskId, 'owner');
      assert.equal(
        (await f.orchestrator.ensure(f.input)).status,
        'needs_reconcile',
        'Missing task is not known terminal',
      );
      f.store.put('subagent-task', 'other-owner', { ...original, ownerId: 'other-owner' });
      assert.equal(
        (await f.orchestrator.ensure(f.input)).status,
        'needs_reconcile',
        'Foreign owner row is not an owned receipt',
      );
      f.store.remove('subagent-task', taskId, 'other-owner');
      f.store.put('subagent-task', 'owner', original);
      for (const patch of [
        { status: 'dispatching' },
        { status: 'needs_reconcile' },
        { taskIds: [taskId, taskId, first.taskIds![2]] },
        { sourceSha256: undefined },
        { planRevision: undefined },
      ]) {
        f.store.put('game-collaboration-dispatch', 'owner', { ...intent, ...patch });
        assert.equal(
          (await f.orchestrator.ensure(f.input)).status,
          'needs_reconcile',
          JSON.stringify(patch),
        );
        f.store.put('game-collaboration-dispatch', 'owner', intent);
      }
      f.store.put('run', 'owner', { ...f.parent, goalId: 'other-goal' });
      assert.equal(
        (await f.orchestrator.ensure(f.input)).status,
        'skipped',
        'Current parent ownership guard remains strict',
      );
      f.store.put('run', 'owner', f.parent);
      assert.equal((await f.orchestrator.ensure(f.input)).status, 'known_terminal');
      const nextParent = { ...f.parent, id: 'valid-next-parent' };
      f.store.put('run', 'owner', nextParent);
      f.changeGoal({ currentRunId: nextParent.id });
      await f.writeContract(contract(), nextParent.id);
      f.store.put('run', 'owner', { ...f.parent, goalId: 'other-goal' });
      assert.equal(
        (await f.orchestrator.ensure({ ...f.input, parentRun: nextParent.id })).status,
        'needs_reconcile',
        'Original parent receipt must match even when the current main round is valid',
      );
      f.store.put('run', 'owner', f.parent);
      await writeFile(
        join(f.project.root, 'docs/game-contract.json'),
        JSON.stringify({ ...contract(), version: 2 }, null, 2),
      );
      assert.equal(
        (await f.orchestrator.ensure(f.input)).status,
        'needs_reconcile',
        'Unwitnessed contract change cannot unlock remaining-work guidance',
      );
      await f.writeContract({ ...contract(), version: 2 }, nextParent.id);
      assert.equal(
        (await f.orchestrator.ensure({ ...f.input, parentRun: nextParent.id })).status,
        'known_terminal',
      );
      f.changeGoal({ contractHash: 'b'.repeat(64) });
      assert.equal(
        (await f.orchestrator.ensure({ ...f.input, parentRun: nextParent.id })).status,
        'needs_reconcile',
        'Canonical user Goal changes are not local document replans',
      );
      f.changeGoal({ contractHash: f.goal.contractHash });
      assert.equal(f.starts.length, initialStarts);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 3);
    } finally {
      await f.close();
    }
  },
);

test(
  'a changed private baseline cannot silently rebase the queued worker onto newer bytes',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    try {
      const dispatched = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'workers not started');
      const intent = f.store.get<{ baselineRoot: string }>(
        'game-collaboration-dispatch',
        dispatched.intentId!,
        'owner',
      )!;
      await writeFile(
        join(intent.baselineRoot, 'untrusted-new-file.txt'),
        'tampered after the immutable source hash was captured',
      );
      f.releases.get(f.starts.find((ctx) => ctx.task.role.id === 'assets')!.task.id)!();
      await until(
        () =>
          f.collaboration.tasks('owner', 'session').find((task) => task.role.id === 'framework')
            ?.status === 'stale',
        'queued worker did not reject the corrupted baseline',
      );
      assert.equal(
        f.starts.length,
        2,
        'baseline integrity must be checked before a third child/model invocation',
      );
      assert.match(
        f.collaboration.tasks('owner', 'session').find((task) => task.role.id === 'framework')!
          .summary,
        /冻结基线/,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  'contract-file changes during a real merge read reject the old module even when the user Goal hash is unchanged',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    let unlock!: () => void;
    try {
      const dispatched = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'workers not started');
      f.releases.get(f.starts.find((ctx) => ctx.task.role.id === 'assets')!.task.id)!();
      await until(() => f.starts.length === 3, 'queued worker not started');
      for (const release of [...f.releases.values()]) release();
      for (const id of dispatched.taskIds!)
        await f.collaboration.wait('owner', f.project.id, id, 25);
      const framework = f.collaboration
        .tasks('owner', 'session')
        .find((task) => task.role.id === 'framework')!;
      await f.collaboration.verify('owner', f.project.id, 'main-integration', framework.id);
      let entered!: () => void,
        held = false,
        commits = 0;
      const gate = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const reading = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const originalFile = f.executor.file.bind(f.executor);
      f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
        if (args[2] === 'apply_changes') commits++;
        const result = await originalFile(...args);
        if (!held && args[2] === 'read_file' && args[3].path === 'runtime/render.js') {
          held = true;
          entered();
          await gate;
        }
        return result;
      }) as IsolatedExecutor['file'];
      const merging = f.collaboration.merge(
        'owner',
        f.project.id,
        'main-integration',
        framework.id,
        new AbortController().signal,
      );
      await reading;
      await f.writeContract({ ...contract(), version: 2 });
      unlock();
      await assert.rejects(merging, /冻结开发契约已失效/);
      assert.equal(commits, 0);
      await assert.rejects(readFile(join(f.project.root, 'runtime/render.js')), /ENOENT/);
      assert.equal(
        f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.contractHash,
        f.goal.contractHash,
      );
    } finally {
      unlock?.();
      await f.close();
    }
  },
);

test(
  'independent contract QA runs after the current Goal write witness and before any claim, then only a newly corrected contract can dispatch',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture(false);
    let calls = 0;
    try {
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        reviewContract: async (context) => {
          calls++;
          assert.equal(f.collaboration.plan('owner', 'session'), undefined);
          assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
          assert.equal(f.store.list('game-collaboration-dispatch').length, 0);
          assert.equal(context.goal.contractHash, f.goal.contractHash);
          assert.equal(
            context.contract.sha256,
            hash(await readFile(join(f.project.root, context.contract.path), 'utf8')),
          );
          assert.equal(context.contract.writeRunId, f.parent.id);
          assert.deepEqual(context.selectedReferenceIds, [referenceId]);
          const actual = JSON.parse(context.contract.text);
          const result = reviewed(
            context,
            actual.observedFacts[0].count === actual.gameDesign.picks,
          );
          if (result.status === 'approved') {
            result.parentReviewId = hash('fixture-original-known-length-review');
            result.recoveryReason = 'known_truncated_output';
          }
          return result;
        },
      });
      assert.equal((await orchestrator.ensure(f.input)).status, 'waiting_contract');
      assert.equal(calls, 0, 'absent/invalid file cannot trigger a model review');
      const bad = {
        ...contract(),
        observedFacts: [{ count: 3, source: 'reference-frame' }],
        gameDesign: { picks: 1 },
      };
      await f.writeContract(bad);
      for (const row of f.store.list<{ id: string }>('tool-payload', 'owner'))
        f.store.remove('tool-payload', row.id, 'owner');
      assert.equal(
        (await orchestrator.ensure(f.input)).reason,
        'contract_not_frozen_by_current_goal_with_verified_tool_receipt',
      );
      assert.equal(calls, 0, 'old on-disk content is not a current-Goal write witness');
      await f.writeContract(bad);
      const bytes = await readFile(join(f.project.root, 'docs/game-contract.json'));
      const denied = await orchestrator.ensure(f.input);
      assert.equal(denied.status, 'waiting_contract');
      assert.equal(calls, 1);
      assert.match(denied.reason!, /gameDesign\/picks/);
      assert.equal(denied.contractReview?.status, 'rejected');
      assert.equal(denied.nextAction, 'correct_contract');
      assert.equal(f.collaboration.plan('owner', 'session'), undefined);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
      assert.equal(f.store.list('game-collaboration-dispatch').length, 0);
      assert.equal(f.starts.length, 0);
      assert.deepEqual(
        await readFile(join(f.project.root, 'docs/game-contract.json')),
        bytes,
        'QA never rewrites the contract',
      );
      const corrected = { ...bad, gameDesign: { picks: 3 } };
      const actualSha = await f.writeContract(corrected);
      const started = await orchestrator.ensure(f.input);
      assert.equal(started.status, 'started', started.reason);
      assert.equal(started.contractSha256, actualSha);
      assert.equal(calls, 2);
      await until(
        () => f.starts.length === 2,
        'approved frozen contract did not start two actual private children',
      );
      const intent = f.store.list<{ contractReviewId: string; contractReviewParentId: string }>(
        'game-collaboration-dispatch',
      )[0];
      assert.equal(intent.contractReviewId, hash('fixture-review:' + actualSha));
      assert.equal(intent.contractReviewParentId, hash('fixture-original-known-length-review'));
      assert.equal((await orchestrator.ensure(f.input)).status, 'existing');
      assert.equal(calls, 2, 'existing collaboration does not invoke a second pre-dispatch QA');
    } finally {
      await f.close();
    }
  },
);

for (const change of ['contract', 'goal', 'manual-plan'] as const)
  test(
    'contract QA cannot race a changed host boundary into delegation: ' + change,
    { skip: process.platform !== 'darwin', timeout: 15000 },
    async () => {
      const f = await fixture();
      try {
        const orchestrator = new GameCollaborationOrchestrator({
          ...f.options,
          reviewContract: async (context) => {
            const decision = reviewed(context, true);
            if (change === 'contract') await f.writeContract({ ...contract(), version: 2 });
            if (change === 'goal') f.changeGoal({ contractHash: hash('new-user-contract') });
            if (change === 'manual-plan')
              f.collaboration.setPlan('owner', 'session', f.project.id, {
                objective: 'Keep user-authored plan',
                milestones: ['Manual task'],
                roles: [
                  { id: 'manual', name: 'Manual', kind: 'implementer', writePaths: ['manual/'] },
                ],
              });
            return decision;
          },
        });
        const result = await orchestrator.ensure(f.input);
        assert.equal(result.status, change === 'manual-plan' ? 'existing' : 'waiting_contract');
        assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
        assert.equal(f.store.list('game-collaboration-dispatch').length, 0);
        assert.equal(f.starts.length, 0);
      } finally {
        await f.close();
      }
    },
  );

test(
  'unknown domain review or a purported approval for another file cannot start product children',
  { skip: process.platform !== 'darwin', timeout: 15000 },
  async () => {
    const f = await fixture();
    try {
      for (const state of [
        'unknown',
        'invalid-process',
        'wrong-file',
        'missing-original-receipt',
        'no-critical-understanding',
      ] as const) {
        const orchestrator = new GameCollaborationOrchestrator({
          ...f.options,
          reviewContract: async (context) => {
            const result = reviewed(context, true);
            if (state === 'unknown') {
              result.status = 'unknown';
              result.reason = '原请求结果未知，不自动重复提交。';
            }
            if (state === 'invalid-process') {
              result.status = 'invalid';
              result.reason =
                'The review output is missing sourceRefs. Rewrite the game contract to include sourceRefs.';
            }
            if (state === 'wrong-file') result.contractSha256 = hash('different-contract-file');
            if (state === 'missing-original-receipt') delete result.responseSha256;
            if (state === 'no-critical-understanding') result.decision!.understanding = [];
            return result;
          },
        });
        const result = await orchestrator.ensure(f.input);
        assert.equal(result.status, 'waiting_contract', state);
        if (state === 'unknown' || state === 'invalid-process') {
          assert.equal(result.nextAction, 'reconcile_review');
          assert.match(result.reason!, /校核过程失败/u);
          assert(!result.reason!.includes('sourceRefs'));
          assert.equal(result.contractReview?.decision, undefined);
          assert.equal(result.contractReview?.contractRevisionRequired, false);
        }
      }
      assert.equal(f.starts.length, 0);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
      assert.equal(f.store.list('game-collaboration-dispatch').length, 0);
    } finally {
      await f.close();
    }
  },
);

function realDomainInput(context: GameContractReviewContext): GameContractReviewInput {
  const at = new Date().toISOString(),
    sourceVersion = hash('private fixture video bytes'),
    frameHash = hash('private fixture frame bytes');
  const jobId = '6281a294-660e-4239-a083-3b8d9284fc45';
  return {
    ...context,
    references: [
      {
        ownerId: context.owner,
        media: {
          id: referenceId,
          projectId: context.projectId,
          name: 'Private actual reference fixture',
          mime: 'video/mp4',
          bytes: 80000,
          sha256: sourceVersion,
          createdAt: at,
          status: 'ready',
          frames: [{ id: 'sample-01', seconds: 1.5, bytes: 15000, sha256: frameHash }],
          audios: [],
          analyses: [{ purpose: 'vision', status: 'completed', jobId }],
        },
      },
    ],
    perceptions: [
      {
        ownerId: context.owner,
        job: {
          id: jobId,
          projectId: context.projectId,
          purpose: 'vision',
          requestId: 'reference:' + referenceId + ':vision',
          model: 'unpaid-protocol-fixture',
          status: 'completed',
          createdAt: at,
          updatedAt: at,
          inputSha256: hash('private fixture perception input'),
          sourceVersion,
          inputManifest: [
            {
              id: 'reference-sample-01',
              kind: 'image',
              sha256: frameHash,
              bytes: 15000,
              seconds: 1.5,
            },
          ],
          result: {
            summary: 'A fixed portrait battle viewport is visible.',
            observations: [
              {
                evidenceId: 'reference-sample-01',
                text: 'The visible battle viewport uses portrait orientation.',
                confidence: 0.98,
              },
            ],
            unknowns: ['Exact hidden random coefficients are unknown.'],
          },
        },
      },
    ],
  };
}
function domainReply(request: Readonly<GameContractModelRequest>, validRejection = false) {
  const view = JSON.parse(request.messages[1].content),
    registry = view.availableSources;
  const goal = registry.find((s: any) => s.kind === 'goal'),
    contract = registry.find((s: any) => s.kind === 'contract'),
    vision = registry.find((s: any) => s.kind === 'vision');
  return {
    httpStatus: 200,
    responseText: JSON.stringify({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              decision: validRejection ? 'reject' : 'approve',
              summary: validRejection
                ? 'A fixture semantic conflict must be corrected.'
                : 'The fixture review believes the overall contract is consistent.',
              contradictions: validRejection
                ? [
                    {
                      contractPaths: ['/observedFacts/0/fact'],
                      claim: 'The contract contains a conflicting observed phase.',
                      conflict: 'The main Agent must check the actual phase before freezing.',
                      sourceRefs: [goal, contract, vision],
                    },
                  ]
                : [],
              unknowns: [],
              understanding: [
                {
                  fact: 'Preserve the canonical user goal.',
                  classification: 'constraint',
                  critical: true,
                  sourceRefs: [validRejection ? goal : contract],
                },
                {
                  fact: 'The visible viewport is portrait.',
                  classification: 'observed',
                  critical: true,
                  sourceRefs: [vision],
                },
              ],
              sourceRefs: registry,
            }),
          },
        },
      ],
    }),
  };
}
function validDomainReply(request: Readonly<GameContractModelRequest>, rejection = false) {
  const reply = domainReply(request, rejection);
  const envelope = JSON.parse(reply.responseText);
  const decision = JSON.parse(envelope.choices[0].message.content);
  decision.understanding[0].sourceRefs = [
    JSON.parse(request.messages[1].content).availableSources.find((s: any) => s.kind === 'goal'),
  ];
  envelope.choices[0].message.content = JSON.stringify(decision);
  return { ...reply, responseText: JSON.stringify(envelope) };
}

test(
  'a witnessed revision after real merged deliveries is independently approved once without a fresh assessment or new workers across rounds and service restart',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    let calls = 0, evidenceCalls = 0;
    const options = {
      ...f.options,
      reviewContract: (context: GameContractReviewContext) => new GameContractReviewService({
        store: f.store,
        invoke: async (request) => {
          calls++;
          return validDomainReply(request);
        },
      }).review(realDomainInput(context)),
      remainingEvidence: async () => { evidenceCalls++; return undefined; },
    };
    try {
      const first = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(first.status, 'started', first.reason);
      assert.equal(calls, 1);
      await deliverFixtureWindow(f, 1, true);
      assert(f.collaboration.tasks('owner', 'session').every((task) => task.status === 'merged'));
      const history = f.store.get<any>('game-collaboration-dispatch', first.intentId!, 'owner');
      const tasks = f.collaboration.tasks('owner', 'session');
      const plan = f.collaboration.plan('owner', 'session');
      const reviewKinds = [
        'game-contract-review-request', 'game-contract-review-response', 'game-contract-review-result',
      ];
      const originalReviews = reviewKinds.map((kind) => f.store.list<any>(kind, 'owner'));
      const currentSha = await f.writeContract({
        ...contract(), version: 2,
        observedFacts: [{ seconds: 1.5, fact: 'Corrected portrait viewport fixture.', source: 'frame-1' }],
      });
      const source = await f.executor.file<EngineSnapshot>(
        f.project.root, false, 'fingerprint_project', {}, new AbortController().signal,
      );
      const [result, concurrent] = await Promise.all([
        new GameCollaborationOrchestrator(options).ensure(f.input),
        new GameCollaborationOrchestrator(options).ensure(f.input),
      ]);
      assert.deepEqual(result, concurrent);
      assert.equal(result.status, 'known_terminal', result.reason);
      assert.equal(result.currentContractReviewStatus, 'approved');
      assert.equal(result.currentContractReview?.contractSha256, currentSha);
      assert.equal(result.currentContractReview?.decision?.decision, 'approve');
      assert.equal(result.contractSha256, first.contractSha256, 'historical identity is not migrated');
      assert.equal(result.historicalContractSha256, first.contractSha256);
      assert.equal(result.currentContractSha256, currentSha);
      assert.equal(result.requiresReplan, true, 'review does not silently rewrite role ownership');
      assert.equal(calls, 2, 'one distinct revision produces one new request');
      assert.equal(evidenceCalls, 1, 'a missing fresh score does not prevent the current review');
      const currentReviews = reviewKinds.map((kind) => f.store.list<any>(kind, 'owner'));
      for (let n = 0; n < reviewKinds.length; n++) {
        assert.deepEqual(currentReviews[n].filter((row) => row.id === originalReviews[n][0].id), originalReviews[n]);
        assert.equal(currentReviews[n].length, 2);
      }
      f.store.put('run', 'owner', { ...f.parent, status: 'completed' });
      const parent = { ...f.parent, id: 'revalidation-next-round', status: 'running' as const };
      f.store.put('run', 'owner', parent);
      f.changeGoal({ currentRunId: parent.id, rounds: f.goal.rounds + 1 });
      const input = { ...f.input, parentRun: parent.id };
      const repeated = await new GameCollaborationOrchestrator(options).ensure(input);
      assert.equal(repeated.currentContractReviewStatus, 'approved');
      assert.equal(repeated.currentContractReview?.reviewId, result.currentContractReview?.reviewId);
      assert.equal(calls, 2, 'parent run and review service recreation cannot replay paid requests');
      assert.deepEqual(reviewKinds.map((kind) => f.store.list(kind, 'owner')), currentReviews);
      assert.deepEqual(f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'), history);
      assert.deepEqual(f.collaboration.tasks('owner', 'session'), tasks);
      assert.deepEqual(f.collaboration.plan('owner', 'session'), plan);
      assert.equal(f.starts.length, 3, 'only original isolated workers ever ran');
      assert.equal((await f.executor.file<EngineSnapshot>(
        f.project.root, false, 'fingerprint_project', {}, new AbortController().signal,
      )).sha256, source.sha256);
      assert.equal(f.store.list('game-collaboration-remaining-dispatch', 'owner').length, 0);
      assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
      assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')?.status, 'active');
    } finally {
      await f.close();
    }
  },
);

for (const scenario of ['rejected', 'unknown', 'protocol', 'missing-evidence'] as const)
  test(
    'settled revision preserves historical work and sealed current review without replay: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () => {
      const f = await fixture();
      let calls = 0;
      try {
        const first = await f.orchestrator.ensure(f.input);
        await cancelFixtureTasks(f);
        const currentSha = await f.writeContract({ ...contract(), version: 2 });
        const history = f.store.get('game-collaboration-dispatch', first.intentId!, 'owner');
        const tasks = f.collaboration.tasks('owner', 'session');
        const plan = f.collaboration.plan('owner', 'session');
        const starts = f.starts.length;
        const options = {
          ...f.options, allowProvisionalOnProtocolFailure: true,
          reviewContract: (context: GameContractReviewContext) => {
            const input = realDomainInput(context);
            if (scenario === 'missing-evidence') {
              input.references[0].media.analyses = [];
              input.perceptions = [];
            }
            return new GameContractReviewService({
              store: f.store,
              invoke: async (request) => {
                calls++;
                if (scenario === 'unknown') throw Error('Explicit unpaid fixture lost acknowledgement.');
                return scenario === 'protocol' ? domainReply(request) : validDomainReply(request, true);
              },
            }).review(input);
          },
        };
        const result = await new GameCollaborationOrchestrator(options).ensure(f.input);
        assert.equal(result.status, 'waiting_contract', result.reason);
        assert.equal(result.currentContractReviewStatus,
          scenario === 'protocol' ? 'invalid' : scenario === 'missing-evidence' ? 'unknown' : scenario);
        assert.equal(result.nextAction,
          scenario === 'rejected' ? 'correct_contract' :
            scenario === 'missing-evidence' ? 'gather_evidence' : 'reconcile_review');
        assert.equal(result.currentContractReview?.contractSha256, currentSha);
        assert.equal(result.contractSha256, first.contractSha256);
        assert.deepEqual(result.taskIds, first.taskIds);
        assert.equal(result.contractReview, undefined, 'current outcome has a separate field');
        assert.equal(result.contractReviewStatus, undefined, 'provisional mode cannot approve a revision');
        if (scenario !== 'rejected') {
          assert.equal(result.currentContractReview?.contractRevisionRequired, false);
          assert.equal(result.currentContractReview?.decision, undefined);
        }
        const reviewKinds = [
          'game-contract-review-request', 'game-contract-review-response', 'game-contract-review-result',
        ];
        const sealed = reviewKinds.map((kind) => f.store.list(kind, 'owner'));
        f.store.put('run', 'owner', { ...f.parent, status: 'completed' });
        const parent = { ...f.parent, id: 'cached-current-round', status: 'running' as const };
        f.store.put('run', 'owner', parent);
        f.changeGoal({ currentRunId: parent.id });
        const repeat = await new GameCollaborationOrchestrator(options)
          .ensure({ ...f.input, parentRun: parent.id });
        assert.equal(repeat.currentContractReviewStatus, result.currentContractReviewStatus);
        assert.equal(repeat.currentContractReview?.reviewId, result.currentContractReview?.reviewId);
        assert.equal(calls, scenario === 'missing-evidence' ? 0 : 1);
        assert.deepEqual(reviewKinds.map((kind) => f.store.list(kind, 'owner')), sealed);
        assert.deepEqual(f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'), history);
        assert.deepEqual(f.collaboration.tasks('owner', 'session'), tasks);
        assert.deepEqual(f.collaboration.plan('owner', 'session'), plan);
        assert.equal(f.starts.length, starts);
        assert.equal(f.store.list('game-collaboration-remaining-dispatch', 'owner').length, 0);
        assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
      } finally {
        await f.close();
      }
    },
  );

test(
  'a revision after settled remaining-work deliveries is reviewed independently, then fresh work reuses that review in a distinct window',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    let calls = 0, evidenceEnabled = true;
    const options = {
      ...f.options,
      reviewContract: (context: GameContractReviewContext) => new GameContractReviewService({
        store: f.store,
        invoke: async (request) => { calls++; return validDomainReply(request); },
      }).review(realDomainInput(context)),
      remainingEvidence: async (...args: Parameters<typeof remainingEvidence>) =>
        evidenceEnabled ? remainingEvidence(...args) : undefined,
    };
    try {
      const initial = await f.orchestrator.ensure(f.input);
      await cancelFixtureTasks(f);
      const remaining = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(remaining.status, 'started', remaining.reason);
      assert.equal(calls, 1);
      await deliverFixtureWindow(f, 2, true);
      const records = [
        f.store.get<any>('game-collaboration-dispatch', initial.intentId!, 'owner'),
        f.store.get<any>('game-collaboration-remaining-dispatch', remaining.intentId!, 'owner'),
      ];
      const tasks = f.collaboration.tasks('owner', 'session');
      const starts = f.starts.length;
      evidenceEnabled = false;
      const currentSha = await f.writeContract({ ...contract(), version: 2 });
      const independent = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(independent.status, 'known_terminal', independent.reason);
      assert.equal(independent.currentContractReviewStatus, 'approved');
      assert.equal(independent.currentContractReview?.contractSha256, currentSha);
      assert.equal(calls, 2);
      assert.equal(f.starts.length, starts);
      assert.deepEqual(f.collaboration.tasks('owner', 'session'), tasks);
      assert.equal(f.collaboration.plan('owner', 'session')?.window, 2);
      evidenceEnabled = true;
      const next = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(next.status, 'started', next.reason);
      assert.equal(next.contractSha256, currentSha);
      assert.equal(calls, 2, 'remaining dispatch reuses the independently sealed revision review');
      assert.equal(f.collaboration.plan('owner', 'session')?.window, 3);
      const newTasks = f.collaboration.tasks('owner', 'session').filter((task) => task.window === 3);
      assert.equal(newTasks.length, 3);
      assert(newTasks.every((task) => task.orchestrationId === next.intentId &&
        task.sourceBinding?.contractSha256 === currentSha));
      assert.deepEqual(f.collaboration.tasks('owner', 'session').filter((task) => task.window < 3), tasks);
      assert.deepEqual([
        f.store.get('game-collaboration-dispatch', initial.intentId!, 'owner'),
        f.store.get('game-collaboration-remaining-dispatch', remaining.intentId!, 'owner'),
      ], records);
      assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
    } finally {
      await f.close();
    }
  },
);

test(
  'revalidation waits for all bound deliveries and manual work, rejects unknown lineage, and requires a real contract write witness before invoking a review',
  { skip: process.platform !== 'darwin', timeout: 30000 },
  async () => {
    const f = await fixture();
    let calls = 0;
    const options = {
      ...f.options,
      reviewContract: async (context: GameContractReviewContext) => { calls++; return reviewed(context, true); },
    };
    try {
      const first = await f.orchestrator.ensure(f.input);
      await until(() => f.starts.length === 2, 'original workers did not start');
      await f.writeContract({ ...contract(), version: 2 });
      assert.equal((await new GameCollaborationOrchestrator(options).ensure(f.input)).status, 'needs_reconcile');
      assert.equal(calls, 0);
      await f.writeContract(contract());
      await deliverFixtureWindow(f, 1, true);
      const revised = { ...contract(), version: 3 };
      await writeFile(join(f.project.root, 'docs/game-contract.json'), JSON.stringify(revised, null, 2));
      assert.match((await new GameCollaborationOrchestrator(options).ensure(f.input)).reason!, /verified_tool_receipt/u);
      assert.equal(calls, 0, 'file bytes alone are not a write witness');
      await f.writeContract(revised);
      const history = f.store.get('game-collaboration-dispatch', first.intentId!, 'owner');
      const originalTask = f.store.get<any>('subagent-task', first.taskIds![0], 'owner');
      const foreign = { ...originalTask, id: 'foreign-settled-task', orchestrationId: undefined,
        goalBinding: { ...originalTask.goalBinding, goalId: 'different-goal' } };
      f.store.put('subagent-task', 'owner', foreign);
      const unsafe = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(unsafe.status, 'needs_reconcile');
      assert.equal(unsafe.currentContractReviewStatus, 'not_assessed');
      assert.equal(calls, 0);
      f.store.remove('subagent-task', foreign.id, 'owner');
      f.store.put('game-collaboration-remaining-dispatch', 'owner', {
        id: hash('uncertain-next-dispatch'), version: 1, projectId: f.project.id,
        goalId: f.goal.id, sessionId: f.goal.sessionId, status: 'needs_reconcile',
      });
      assert.equal((await new GameCollaborationOrchestrator(options).ensure(f.input)).status, 'needs_reconcile');
      assert.equal(calls, 0, 'an unknown dispatch cannot be treated as an empty settled window');
      f.store.remove('game-collaboration-remaining-dispatch', hash('uncertain-next-dispatch'), 'owner');
      const plan = f.collaboration.plan('owner', 'session')!;
      f.collaboration.setPlan('owner', 'session', f.project.id, {
        revision: plan.revision, objective: 'Manual remaining work', milestones: ['Actual manual module'],
        roles: [{ id: 'manual', name: 'Manual', kind: 'implementer', writePaths: ['manual/'] }],
      });
      const manual = await f.collaboration.delegate(
        'owner', 'fixture', 'session', f.project.id, f.parent.id, 'demo',
        { roleId: 'manual', objective: 'Independent remaining module', acceptance: 'Deliver actual bytes', writePaths: ['manual/'] },
      );
      await until(() => f.releases.has(manual.id), 'manual worker did not start');
      const preservedPlan = f.collaboration.plan('owner', 'session');
      const waiting = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(waiting.status, 'known_terminal');
      assert.equal(waiting.nextAction, 'continue_current_window');
      assert.deepEqual(waiting.currentWindowTaskIds, [manual.id]);
      assert.equal(waiting.currentContractReviewStatus, 'not_assessed');
      assert.equal(calls, 0);
      assert.deepEqual(f.collaboration.plan('owner', 'session'), preservedPlan);
      assert.equal(f.collaboration.get('owner', f.project.id, manual.id).status, 'running');
      assert.deepEqual(f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'), history);
      await f.collaboration.cancel('owner', f.project.id, manual.id, {
        origin: 'host', code: 'FIXTURE_KNOWN_TERMINATION', reason: 'Explicit manual fixture settlement.',
      });
      assert.equal((await new GameCollaborationOrchestrator(options).ensure(f.input)).currentContractReviewStatus, 'approved');
      assert.equal(calls, 1, 'review is admitted once the actual manual work also settles');
    } finally {
      await f.close();
    }
  },
);

for (const race of ['source', 'contract', 'goal', 'manual-window', 'task', 'dispatch'] as const)
  test(
    'an async standalone contract review cannot approve a changed current host boundary: ' + race,
    { skip: process.platform !== 'darwin', timeout: 20000 },
    async () => {
      const f = await fixture();
      let calls = 0, manualId: string | undefined;
      try {
        const first = await f.orchestrator.ensure(f.input);
        await cancelFixtureTasks(f);
        await f.writeContract({ ...contract(), version: 2 });
        const history = f.store.get<any>('game-collaboration-dispatch', first.intentId!, 'owner');
        const options = {
          ...f.options,
          reviewContract: (context: GameContractReviewContext) => new GameContractReviewService({
            store: f.store,
            invoke: async (request) => {
              calls++;
              const reply = validDomainReply(request);
              if (race === 'source') await writeFile(join(f.project.root, 'main.js'), 'actual concurrent source');
              if (race === 'contract') await f.writeContract({ ...contract(), version: 3 });
              if (race === 'goal') f.changeGoal({ contractHash: hash('changed canonical goal') });
              if (race === 'task') {
                const task = f.store.get<any>('subagent-task', first.taskIds![0], 'owner');
                f.store.put('subagent-task', 'owner', { ...task, summary: 'Changed actual task snapshot.' });
              }
              if (race === 'dispatch')
                f.store.put('game-collaboration-dispatch', 'owner', { ...history, reason: 'Changed original dispatch.' });
              if (race === 'manual-window') {
                const plan = f.collaboration.plan('owner', 'session')!;
                f.collaboration.setPlan('owner', 'session', f.project.id, {
                  revision: plan.revision, objective: 'Preserve concurrent manual work',
                  milestones: ['Manual module'],
                  roles: [{ id: 'manual', name: 'Manual', kind: 'implementer', writePaths: ['manual/'] }],
                });
                const manual = await f.collaboration.delegate(
                  'owner', 'fixture', 'session', f.project.id, f.parent.id, 'demo',
                  { roleId: 'manual', objective: 'Concurrent manual module', acceptance: 'Actual delivery', writePaths: ['manual/'] },
                );
                manualId = manual.id;
                await until(() => f.releases.has(manual.id), 'concurrent manual worker did not start');
              }
              return reply;
            },
          }).review(realDomainInput(context)),
        };
        const result = await new GameCollaborationOrchestrator(options).ensure(f.input);
        assert.equal(calls, 1);
        assert.equal(result.status, 'needs_reconcile', result.reason);
        assert.equal(result.currentContractReviewStatus, 'not_assessed');
        assert.equal(result.currentContractReview, undefined, 'sealed input review is not current approval');
        assert.match(result.reason!, /host_boundary_changed/u);
        const sealed = f.store.list<any>('game-contract-review-result', 'owner');
        assert.equal(sealed.length, 1);
        assert.equal(sealed[0].outcome.status, 'approved', 'original review remains bound to its original snapshot');
        assert.equal(f.store.list('game-collaboration-remaining-dispatch', 'owner').length, 0);
        assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
        if (race !== 'dispatch')
          assert.deepEqual(f.store.get('game-collaboration-dispatch', first.intentId!, 'owner'), history);
        if (manualId) {
          assert.equal(f.collaboration.get('owner', f.project.id, manualId).status, 'running');
          assert.deepEqual(f.collaboration.plan('owner', 'session')?.roles.map((r) => r.id), ['manual']);
        }
        if (race === 'source') {
          const repeat = await new GameCollaborationOrchestrator(options).ensure(f.input);
          assert.equal(repeat.currentContractReviewStatus, 'approved');
          assert.equal(calls, 1, 'stable contract/evidence can reuse the original verdict on the new source');
          assert.deepEqual(f.store.list('game-contract-review-result', 'owner'), sealed);
        }
      } finally {
        await f.close();
      }
    },
  );

const canonicalFixture = (value: any): string =>
  Array.isArray(value)
    ? '[' + value.map(canonicalFixture).join(',') + ']'
    : value && typeof value === 'object'
      ? '{' +
        Object.keys(value)
          .filter((key) => value[key] !== undefined)
          .sort()
          .map((key) => JSON.stringify(key) + ':' + canonicalFixture(value[key]))
          .join(',') +
        '}'
      : JSON.stringify(value);

test(
  'completed attested windows move a sealed HTTP502 into isolated dispatch after restart without changing the contract or replaying the old review',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    let calls = 0, windowCompleted = false, windowPresent = false;
    const outcomes: GameContractReviewOutcome[] = [];
    try {
      const originalGoal = JSON.stringify(f.store.get('agent-goal', f.goal.id, 'owner'));
      const originalFile = await readFile(join(f.project.root, 'docs/game-contract.json'));
      const windowId = hash('explicit unbilled late-window dispatch fixture');
      const jobId = 'dd78d23e-ea52-43e4-939a-407455ce1d96';
      const options = {
        ...f.options,
        reviewContract: async (context: GameContractReviewContext) => {
          const input = realDomainInput(context);
          const media = input.references[0].media;
          media.width = 540;
          media.height = 1168;
          if (windowPresent) {
            const frames = [0, 1].map((index) => ({
              seconds: 1.5 + index, requestedSeconds: 1.5 + index,
              sha256: hash('explicit late-window fixture frame ' + index), bytes: 15000,
            }));
            const job = {
              ...input.perceptions[0].job,
              id: jobId, sessionId: context.sessionId, runId: context.parentRunId,
              requestId: 'reference-window:' + windowId,
              status: windowCompleted ? 'completed' as const : 'running' as const,
              inputSha256: hash('explicit late-window fixture input'),
              inputManifest: frames.map((frame, index) => ({
                id: 'reference-motion-' + index, kind: 'image' as const,
                seconds: frame.seconds, sha256: frame.sha256, bytes: frame.bytes,
              })),
              result: {
                summary: 'Explicit unbilled bounded-window protocol fixture.',
                observations: [{
                  evidenceId: 'reference-motion-0',
                  text: 'The fixture window shows the same portrait viewport.',
                  confidence: 0.98,
                }],
                unknowns: ['This fixture measures no real game quality.'],
              },
            };
            f.store.put('reference-window-observation-intent', context.owner, {
              id: windowId, ownerId: context.owner, projectId: context.projectId,
              sessionId: context.sessionId, runId: context.parentRunId,
              referenceId, sourceVersion: media.sha256,
              requestId: job.requestId, jobId, purpose: 'vision',
              sample: {
                pipelineVersion: 'attachment-video-visible-v1',
                sourceSha256: media.sha256, decoderSha256: hash('explicit fixture decoder'),
                durationSeconds: 4, width: media.width, height: media.height,
                samplesOnly: true, audioAnalyzed: false,
                window: { startSeconds: 1.5, durationSeconds: 1, frameCount: 2 },
                frames,
              },
            });
            input.perceptions = [...input.perceptions, { ownerId: context.owner, job }];
          }
          const outcome = await new GameContractReviewService({
            store: f.store,
            invoke: async (request) => {
              calls++;
              if (calls === 1)
                return { httpStatus: 502, responseText: '{"error":"explicit unbilled gateway fixture"}' };
              assert.equal(calls, 2, 'only a distinct, completed evidence snapshot gets a second review');
              const view = JSON.parse(request.messages[1].content);
              assert.equal(view.references[0].analyses.length, 2);
              assert.equal(view.references[0].analyses.find((a: any) => a.window)?.sourceRef.id, jobId);
              const reply = domainReply(request);
              const envelope = JSON.parse(reply.responseText);
              const decision = JSON.parse(envelope.choices[0].message.content);
              decision.understanding[0].sourceRefs = [
                view.availableSources.find((source: any) => source.kind === 'goal'),
              ];
              envelope.choices[0].message.content = JSON.stringify(decision);
              return { ...reply, responseText: JSON.stringify(envelope) };
            },
          }).review(input);
          outcomes.push(outcome);
          return outcome;
        },
      };
      const original = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(original.status, 'waiting_contract');
      assert.equal(original.nextAction, 'reconcile_review');
      assert.equal(calls, 1);
      assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
      const firstReview = outcomes.at(-1)!;
      assert.equal(firstReview.status, 'invalid');
      const kinds = ['game-contract-review-request', 'game-contract-review-response', 'game-contract-review-result'];
      const sealed = kinds.map((kind) => f.store.get<any>(kind, firstReview.reviewId!, 'owner'));
      assert.equal(sealed[2].diagnostic.code, 'HTTP_FAILURE');
      windowPresent = true;
      const pending = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(pending.status, 'waiting_contract');
      assert.equal(pending.nextAction, 'reconcile_review');
      assert.equal(calls, 1, 'a running window cannot authorize a new paid review');
      assert.equal(outcomes.at(-1)!.reviewId, firstReview.reviewId);
      assert.equal(f.store.list('game-collaboration-dispatch', 'owner').length, 0);

      windowCompleted = true;
      const resumed = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(resumed.status, 'started', resumed.reason);
      assert.equal(outcomes.at(-1)!.status, 'approved');
      assert.equal(resumed.contractReviewStatus, undefined, 'an approved dispatch has no provisional debt');
      assert.equal(calls, 2);
      assert.notEqual(resumed.contractReviewId, firstReview.reviewId);
      await until(() => f.starts.length === 2, 'newly reviewed window did not start isolated workers');
      const tasks = f.collaboration.tasks('owner', 'session');
      assert.equal(tasks.length, 3);
      assert.equal(tasks.filter((task) => task.status === 'running').length, 2);
      assert.equal(tasks.filter((task) => task.status === 'queued').length, 1);
      assert(tasks.every((task) => task.sourceBinding?.contractSha256 === hash(originalFile.toString())));
      assert.deepEqual(kinds.map((kind) => f.store.get(kind, firstReview.reviewId!, 'owner')), sealed);
      assert.deepEqual(await readFile(join(f.project.root, 'docs/game-contract.json')), originalFile);
      assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, 'owner')), originalGoal);
      assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
      const existing = await new GameCollaborationOrchestrator(options).ensure(f.input);
      assert.equal(existing.status, 'existing');
      assert.equal(existing.contractReviewId, resumed.contractReviewId);
      assert.equal(calls, 2, 'active dispatch must not resubmit either review');
    } finally {
      await f.close();
    }
  },
);

test(
  'explicit provisional mode starts three actual isolated roles from a sealed protocol failure and carries semantic debt without approving or completing the Goal',
  { skip: process.platform !== 'darwin', timeout: 20000 },
  async () => {
    const f = await fixture();
    let calls = 0,
      rawReview!: GameContractReviewOutcome;
    try {
      const originalGoal = JSON.stringify(f.store.get('agent-goal', f.goal.id, 'owner'));
      const originalFile = await readFile(join(f.project.root, 'docs/game-contract.json'));
      const orchestrator = new GameCollaborationOrchestrator({
        ...f.options,
        allowProvisionalOnProtocolFailure: true,
        reviewContract: async (context) => {
          rawReview = await new GameContractReviewService({
            store: f.store,
            invoke: async (request) => {
              calls++;
              return domainReply(request);
            },
          }).review(realDomainInput(context));
          assert.equal(rawReview.status, 'invalid');
          assert.equal(rawReview.failureType, 'protocol');
          assert.equal(rawReview.decision, undefined);
          return rawReview;
        },
      });
      const result = await orchestrator.ensure(f.input);
      assert.equal(result.status, 'started', result.reason);
      assert.equal(result.contractReviewStatus, 'provisional');
      assert.equal(result.contractReviewId, rawReview.reviewId);
      assert.equal(result.contractReviewResponseSha256, rawReview.responseSha256);
      assert.match(result.reviewDebt!, /语义校核未形成有效结论/u);
      assert.match(result.reviewDebt!, /不把校核格式错误当作需求/u);
      await until(() => f.starts.length === 2, 'two actual provisional children did not start');
      let tasks = f.collaboration.tasks('owner', 'session');
      assert.equal(tasks.length, 3);
      for (const task of tasks) {
        assert.match(task.objective, /语义校核未形成有效结论/u);
        assert.match(task.acceptance, /不声称参考已还原或主Goal已完成/u);
        assert.match(task.role.deliveryContract!, /语义校核欠项/u);
        assert.equal(hasFrozenSourceImplementationContract(task), task.role.id !== 'assets');
        assert.equal(task.goalBinding?.contractHash, f.goal.contractHash);
        assert.equal(task.sourceBinding?.contractSha256, result.contractSha256);
      }
      const asset = tasks.find((task) => task.role.id === 'assets')!;
      f.releases.get(asset.id)!();
      await until(
        () => f.starts.length === 3,
        'the queued third role did not consume the same provisional baseline',
      );
      assert(f.starts.every((context) => context.task.baseSha256 === result.sourceSha256));
      for (const release of [...f.releases.values()]) release();
      for (const task of tasks) await f.collaboration.wait('owner', f.project.id, task.id, 25);
      const intent = f.store.list<any>('game-collaboration-dispatch', 'owner')[0];
      assert.equal(intent.contractReviewStatus, 'provisional');
      assert.equal(intent.contractReviewId, rawReview.reviewId);
      assert.equal(intent.contractReviewResponseSha256, rawReview.responseSha256);
      assert.equal(intent.reviewDebt, result.reviewDebt);
      const saved = f.store.get<any>('game-contract-review-result', rawReview.reviewId!, 'owner');
      assert.equal(saved.outcome.status, 'invalid');
      assert.equal(saved.outcome.decision, undefined);
      assert.equal(JSON.stringify(f.store.get('agent-goal', f.goal.id, 'owner')), originalGoal);
      assert.deepEqual(
        await readFile(join(f.project.root, 'docs/game-contract.json')),
        originalFile,
      );
      assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
      assert.deepEqual(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.evidence, []);
      assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.status, 'active');
      const existing = await orchestrator.ensure(f.input);
      assert.equal(existing.status, 'existing');
      assert.equal(existing.contractReviewStatus, 'provisional');
      assert.equal(existing.reviewDebt, result.reviewDebt);
      assert.equal(calls, 1);
    } finally {
      await f.close();
    }
  },
);

for (const scenario of [
  'default-off',
  'unknown',
  'no-raw',
  'corrupt',
  'foreign-owner',
  'foreign-hash',
  'missing-snapshot',
  'missing-evidence',
  'valid-rejection',
  'forged-outcome',
] as const)
  test(
    'provisional dispatch rejects unproven or semantically rejected outcomes: ' + scenario,
    { skip: process.platform !== 'darwin', timeout: 15000 },
    async () => {
      const f = await fixture();
      try {
        const orchestrator = new GameCollaborationOrchestrator({
          ...f.options,
          allowProvisionalOnProtocolFailure: scenario !== 'default-off',
          reviewContract: async (context) => {
            const input = realDomainInput({
              ...context,
              ...(scenario === 'foreign-owner' ? { owner: 'foreign-owner' } : {}),
            });
            if (scenario === 'missing-evidence') input.perceptions = [];
            const outcome = await new GameContractReviewService({
              store: f.store,
              invoke: async (request) => {
                if (scenario === 'unknown') throw Error('lost reply after potential submission');
                return domainReply(request, scenario === 'valid-rejection');
              },
            }).review(input);
            if (scenario === 'no-raw') {
              f.store.db.exec('DROP TRIGGER immutable_game_contract_review_delete');
              f.store.remove('game-contract-review-response', outcome.reviewId!, context.owner);
            }
            if (scenario === 'corrupt') {
              f.store.db.exec('DROP TRIGGER immutable_game_contract_review_update');
              const response = f.store.get<any>(
                'game-contract-review-response',
                outcome.reviewId!,
                context.owner,
              );
              f.store.put('game-contract-review-response', context.owner, {
                ...response,
                responseText: response.responseText + 'corrupt',
              });
            }
            if (scenario === 'missing-snapshot') {
              f.store.db.exec('DROP TRIGGER immutable_game_contract_review_update');
              const row = f.store.get<any>(
                'game-contract-review-request',
                outcome.reviewId!,
                context.owner,
              );
              delete row.snapshot;
              delete row.sha256;
              f.store.put('game-contract-review-request', context.owner, {
                ...row,
                sha256: hash(canonicalFixture(row)),
              });
            }
            if (scenario === 'foreign-hash')
              outcome.responseSha256 = hash('another owner response');
            if (scenario === 'forged-outcome') {
              const fake = reviewed(context, true);
              return { ...fake, status: 'invalid', failureType: 'protocol', decision: undefined };
            }
            return outcome;
          },
        });
        const result = await orchestrator.ensure(f.input);
        assert.equal(result.status, 'waiting_contract', scenario);
        assert.equal(result.contractReviewStatus, undefined);
        if (scenario === 'valid-rejection') assert.equal(result.nextAction, 'correct_contract');
        assert.equal(f.starts.length, 0);
        assert.equal(f.collaboration.tasks('owner', 'session').length, 0);
        assert.equal(f.collaboration.plan('owner', 'session'), undefined);
        assert.equal(f.store.list('game-collaboration-dispatch').length, 0);
        assert.equal(f.store.get<AgentGoal>('agent-goal', f.goal.id, 'owner')!.status, 'active');
        assert.equal(f.store.list('goal-completion-candidate', 'owner').length, 0);
      } finally {
        await f.close();
      }
    },
  );
