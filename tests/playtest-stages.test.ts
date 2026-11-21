import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, rm, access, mkdir, cp, symlink, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../packages/shared/store.ts';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { EngineService } from '../apps/agent/engines.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { PlaytestService, playtestInput, playtestRuntimeSummary } from '../apps/agent/playtests.ts';
import { playtestCondition, playtestConditionMatches } from '../apps/agent/playtest-conditions.ts';
import { createPlaytestTools } from '../apps/agent/playtest-tools.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { gamePlaytestExecutionContext } from '../apps/agent/game-playtest-execution-context.ts';
import { playtestTraceContext } from '../apps/agent/playtest-trace.ts';
import { BROWSER_RUNTIME_FILES } from '../apps/agent/browser-runtime.ts';
import { createPerceptionTools } from '../apps/agent/perception-tools.ts';
import { summarizeToolOutput } from '../apps/agent/tool-context.ts';
import type {
  PlaytestJob,
  PlaytestActionRule,
  PlaytestCondition,
  Project,
} from '../packages/shared/types.ts';

const sha = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const all: PlaytestCondition[] = [
  { field: 'wave', op: 'gte', value: 5 },
  { field: 'bossLayer', op: 'gte', value: 2 },
  { field: 'bossLayer', op: 'lte', value: 3 },
];
const base = {
  requestId: 'synthetic-schema-only',
  goal: 'Stop while the boss is alive',
  assertions: [{ field: 'bossLayer', op: 'gte', value: 2 }],
};
test('declarative conditions are bounded data; final stays the default and unsafe expressions cannot enter either schema', () => {
  assert.equal(playtestInput.parse(base).assertions[0].timing, undefined);
  assert.equal(
    playtestInput.parse({ ...base, assertions: [{ ...base.assertions[0], timing: 'ever' }] })
      .assertions[0].timing,
    'ever',
  );
  assert.deepEqual(playtestInput.parse({ ...base, stopWhen: { all, holdMs: 5000 } }).stopWhen, {
    all,
    holdMs: 5000,
  });
  for (const stopWhen of [
    { all: [] },
    { all, after: [] },
    { all, after: Array(13).fill(all[0]) },
    { all, after: [{ field: '__proto__.passed', op: 'truthy' }] },
    { all, holdMs: 5001 },
    { all, holdMs: -1 },
    { all, selector: '#boss' },
    { all, expression: 'game.bossLayer >= 2' },
  ])
    assert.throws(() => playtestInput.parse({ ...base, stopWhen }));
  for (const actionRules of [
    [],
    [{ when: [], actionId: 'game:advance' }],
    [{ when: all, actionId: '#unobserved-selector' }],
    [{ when: all, actionId: 'game:advance', script: 'untrusted()' }],
  ])
    assert.throws(() => playtestInput.parse({ ...base, actionRules }));
  const audioSampleWhen = [{ field: 'phase', op: 'eq', value: 'battle' }];
  assert.deepEqual(playtestInput.parse({ ...base, audioSampleWhen }).audioSampleWhen, audioSampleWhen);
  assert.throws(() => playtestInput.parse({ ...base, audioSampleWhen: [] }));
  assert.throws(() =>
    playtestInput.parse({
      ...base,
      audioSampleWhen: [{ field: 'gameState.__proto__', op: 'truthy' }],
    }),
  );
  for (const field of [
    'state[0]',
    'bossLayer >= 2',
    'constructor.name',
    '__proto__.passed',
    'state.prototype',
  ])
    assert.equal(playtestCondition.safeParse({ field, op: 'truthy' }).success, false);
  assert.equal(
    playtestConditionMatches({ field: 'boss.layer', op: 'gte', value: 2 }, { boss: { layer: 3 } }),
    true,
  );
  assert.equal(playtestConditionMatches({ field: 'bossLayer', op: 'ne', value: 0 }, {}), false);
  assert.equal(playtestConditionMatches({ field: 'bossLayer', op: 'eq' }, {}), false);
  assert.equal(
    playtestConditionMatches({ field: 'bossLayer', op: 'gte', value: 2 }, { bossLayer: '3' }),
    false,
  );
  const tools = createPlaytestTools({
    service: {} as PlaytestService,
    owner: 'owner',
    project: 'project',
    session: 'session',
    run: 'run',
    token: 'isolated-only',
    allowed: ['run_browser_playtest', 'run_godot_playtest'],
    runs: new Set(),
    authorize: async () => {},
    authorizeGodot: async () => {},
  });
  for (const tool of tools) {
    const schema = tool.parameters as any;
    assert.equal(
      schema.properties.actionRules?.maxItems,
      tool.name === 'run_browser_playtest' ? 32 : undefined,
    );
    assert.equal(schema.properties.stopWhen.properties.all.maxItems, 12);
    assert.equal(schema.properties.stopWhen.properties.after.maxItems, 12);
    assert.equal(
      schema.properties.stopWhen.properties.holdMs.maximum,
      tool.name === 'run_browser_playtest' ? 5000 : 0,
    );
    assert.deepEqual(
      schema.properties.assertions.items.properties.timing.anyOf.map((v: any) => v.const),
      ['final', 'ever'],
    );
    assert.match(tool.description, /game-declared-untrusted/);
    assert.match(tool.description, /captureId:"stop"/);
  }
});

// Owned disposable games used only as native input/capture fixtures. No sample or live project is read or changed.
function html(mode: 'normal' | 'stable' | 'lost' | 'long' | 'delayed' | 'automatic-opening') {
  if (mode === 'automatic-opening')
    return `<!doctype html><meta charset="utf-8"><title>Opening rules fixture</title>
<script type="application/json" data-lightmao-playtest></script>
<script>
let phase = 'home';
const publish = () => {
  const actions = phase === 'home'
    ? [{ id: 'start', label: 'Start now', key: 'SPACE', holdMs: 20 }]
    : phase === 'battle'
      ? [{ id: 'advance', label: 'Finish battle', key: 'ENTER', holdMs: 20 }]
      : [];
  document.querySelector('[data-lightmao-playtest]').textContent = JSON.stringify({ state: { phase }, actions });
};
const enter = () => { phase = 'battle'; publish(); };
addEventListener('keydown', (event) => {
  if (!event.isTrusted || event.repeat) return;
  if (event.key === ' ' && phase === 'home') enter();
  if (event.key === 'Enter' && phase === 'battle') { phase = 'won'; publish(); }
});
publish();
setTimeout(() => { if (phase === 'home') enter(); }, 7500);
</script>`;
  return `<!doctype html><meta charset="utf-8"><title>Native phase fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>let inputs=0,ticks=0,lost=false;const c=document.querySelector('canvas').getContext('2d');
function publish(){const long=${mode === 'long'},held=${mode === 'stable' || mode === 'lost'},won=lost||inputs>=(long?24:4),boss=!won&&(long?inputs===2:inputs>=2),phase=won?'won':boss?'boss':inputs?'battle':'menu';
const state={inputs,ticks,phase,wave:long?inputs:inputs>=2?5:4,bossLayer:boss?(inputs===2?3:2):0,passed:true};
c.fillStyle=phase==='boss'?'#be2346':phase==='won'?'#247a38':'#25366c';c.fillRect(0,0,320,240);c.fillStyle='#fff';c.font='28px sans-serif';c.fillText(phase+' '+state.bossLayer,20,120);
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state,actions:won?[]:[{id:'advance',label:'Advance with real space input',key:'SPACE',holdMs:20}]});}
function advance(){inputs++;if(${mode === 'lost'}&&inputs===2)setTimeout(()=>{lost=true;publish()},350);publish()}
addEventListener('keydown',e=>{if(e.isTrusted&&e.key===' '&&!e.repeat){if(${mode === 'delayed'})setTimeout(advance,850);else advance()}});
setInterval(()=>{ticks++;publish()},100);publish();</script>`;
}
const darwin = process.platform === 'darwin';
const godot = resolve('.lightmao/tools/godot/4.7.2/Godot.app');
let nativeGodot = darwin;
try {
  await access(godot);
} catch {
  nativeGodot = false;
}

async function fixture(t: TestContext, retain = false) {
  const root = await mkdtemp(join(tmpdir(), 'lm-phase-evidence-'));
  const runtime = process.env.LIGHTMAO_ORIGINAL_STATE_RUNTIME ?? 'source';
  assert(['source', 'dist'].includes(runtime));
  const implementationPaths = ['apps/agent/playtest-original-state.ts', 'apps/agent/playtests.ts',
    'apps/agent/playtest-tools.ts', 'apps/agent/playtest-trace.ts', 'apps/agent/server.ts',
    'packages/shared/game-development-skills.ts', 'apps/api/server.ts',
    'apps/agent/playtest-execution-boundary.ts', 'apps/agent/game-playtest-execution-context.ts',
    'apps/agent/goal-observer.ts', 'apps/agent/goal-contract-lineage.ts',
    'dist/agent/server.js', 'dist/api/server.js', 'dist/runtime/file-worker.cjs',
    'dist/runtime/project-fingerprint-worker.cjs',
    'dist/agent/isolation-broker.js', 'dist/agent/engine-worker.js',
    'tests/playtest-stages.test.ts', ...Object.values(BROWSER_RUNTIME_FILES)];
  const identities = () => Promise.all(implementationPaths.map(async path => {
    const bytes = await readFile(resolve(path));
    return { path, bytes: bytes.length, sha256: sha(bytes) };
  }));
  const implementationBefore = retain ? await identities() : [];
  let bindings = { ProjectService, IsolatedExecutor, EngineService, PlaytestService, createPlaytestTools,
    WorkflowService, gamePlaytestExecutionContext, playtestTraceContext };
  if (runtime === 'dist') {
    // A disposable installation of the actual bundle, with a host-only export
    // adapter. No production bundle or evaluated game is edited.
    const files = ['dist/runtime/file-worker.cjs', 'dist/runtime/project-fingerprint-worker.cjs',
      'dist/agent/isolation-broker.js',
      'dist/agent/engine-worker.js', ...Object.values(BROWSER_RUNTIME_FILES)];
    for (const path of files) {
      const target = join(root, 'installation', path);
      await mkdir(dirname(target), { recursive: true });
      await cp(resolve(path), target);
    }
    await symlink(resolve('node_modules'), join(root, 'installation/node_modules'), 'dir');
    const original = await readFile(resolve('dist/agent/server.js'));
    const adapter = Buffer.concat([original, Buffer.from(
      '\nexport {ProjectService,IsolatedExecutor,EngineService,PlaytestService,createPlaytestTools,WorkflowService,gamePlaytestExecutionContext,playtestTraceContext};\n')]);
    const entry = join(root, 'installation/dist/agent/original-state.mjs');
    await writeFile(entry, adapter, { flag: 'wx', mode: 0o600 });
    bindings = await import(pathToFileURL(entry).href);
  }
  const store = new Store(join(root, 'isolated.sqlite'));
  const projects = new bindings.ProjectService(store, root),
    executor = new bindings.IsolatedExecutor(root);
  await executor.ready();
  const owner = randomUUID(),
    session = randomUUID();
  let decisions = 0,
    earlyDone = false;
  const backend = createServer(async (req, res) => {
    assert.equal(req.url, '/api/v1/systemone');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw),
      evidence = Array.isArray(request.state) ? request.state[0].text : request.state,
      state = evidence.game_state;
    decisions++;
    const operation =
      state.phase === 'won' || (earlyDone && state.inputs >= 1) ? 'DONE' : 'PRESS_KEY';
    const answers = Object.fromEntries(
      Object.entries(request.questions).map(([id, question]: [string, any]) => {
        const keys = Object.keys(question.criteria),
          choice = id === 'operation' ? operation : keys[0];
        return [
          id,
          {
            type: 'choice',
            choice,
            confidence: 1,
            probabilities: Object.fromEntries(keys.map((key) => [key, key === choice ? 1 : 0])),
          },
        ];
      }),
    );
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        requestId: 'unbilled-native-stub-' + decisions,
        model: 'fixed-local-protocol-stub',
        answers,
      }),
    );
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const engines = new bindings.EngineService(
    store,
    root,
    executor,
    projects,
    nativeGodot ? godot : undefined,
  );
  const service = new bindings.PlaytestService(
    store,
    root,
    executor,
    projects,
    'http://127.0.0.1:' + (backend.address() as { port: number }).port,
    undefined,
    engines,
  );
  t.after(async () => {
    await service.close();
    await engines.close();
    await executor.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
    store.close();
    if (retain) {
      assert.deepEqual(await identities(), implementationBefore, 'Original implementation changed during capture');
      console.log(JSON.stringify({ protocol: 'original-state-native-capture-v1', runtime, root }));
    } else await rm(root, { recursive: true, force: true });
  });
  const project = async (mode: Parameters<typeof html>[0] = 'normal') => {
    const p = await projects.create(owner, {
      name: 'Disposable native phase fixture',
      description: 'No paid inference',
      engine: 'Web',
    });
    await writeFile(join(p.root, 'index.html'), html(mode));
    return p;
  };
  const input = (extra: Record<string, unknown> = {}) => ({
    ...base,
    requestId: randomUUID(),
    entry: 'index.html',
    audioSampleSeconds: 0,
    viewport: { width: 320, height: 240 },
    ...extra,
  });
  const start = async (p: Project, request: Record<string, unknown>, runId?: string) => {
    const initial = await service.start(
      owner,
      p.id,
      session,
      request,
      'only-local-stub',
      async () => {},
      runId,
    );
    return service.wait(owner, initial.id);
  };
  return {
    root,
    store,
    owner,
    session,
    projects,
    service,
    engines,
    createPlaytestTools: bindings.createPlaytestTools,
    gamePlaytestExecutionContext: bindings.gamePlaytestExecutionContext,
    playtestTraceContext: bindings.playtestTraceContext,
    workflows: new bindings.WorkflowService(store),
    executor,
    runtime,
    implementationBefore,
    project,
    input,
    start,
    decisions: () => decisions,
    earlyDone: () => {
      earlyDone = true;
    },
    folder: (job: PlaytestJob) => join(root, 'playtests', owner, job.id),
  };
}
async function checkEvidence(
  f: Awaited<ReturnType<typeof fixture>>,
  job: PlaytestJob,
  evidence: NonNullable<PlaytestJob['assertions'][number]['evidence']>,
) {
  const raw = await readFile(join(f.folder(job), evidence.evidenceRef));
  assert.equal(raw.length, evidence.evidenceBytes);
  assert.equal(sha(raw), evidence.evidenceSha256);
  const snapshot = JSON.parse(raw.toString('utf8'));
  assert.equal(snapshot.playtestId, job.id);
  assert.equal(snapshot.sourceSha256, job.sourceSha256);
  assert.equal(snapshot.observationId, evidence.observationId);
  assert.equal(snapshot.provenance, 'game-declared-untrusted');
  return snapshot;
}

for (const scenario of ['stable', 'non-runtime-change', 'restored-write', 'environment-change',
  'missing-contract', 'missing-original-slice', 'failed', 'signal-interruption', 'user-stop']) {
  test('prospective actual browser execution boundary: ' + scenario,
    { skip: !darwin, timeout: 30000 }, async t => {
      const f = await fixture(t, true), p = await f.project(), runId = randomUUID();
      const contractText = JSON.stringify({ entry: 'index.html', observedFacts: ['Explicit free fixture.'],
        ...(scenario === 'missing-original-slice' ? { functionalSlices: [{ id: 'missing-original' }] } : {}) });
      await mkdir(join(p.root, 'docs'));
      if (scenario !== 'missing-contract') await writeFile(join(p.root, 'docs/game-contract.json'), contractText);
      await writeFile(join(p.root, 'notes.md'), 'original full non-runtime source\n');
      let goal = f.workflows.create(f.owner, f.session, p.id,
        '验证完整原生执行边界；全游戏、画面质量和语义音画同步仍未验证。', 'ark', { evidencePolicy: 'playtest' });
      goal = f.store.put('agent-goal', f.owner, { ...goal, currentRunId: runId });
      f.store.put('run', f.owner, { id: runId, goalId: goal.id, projectId: p.id, sessionId: f.session,
        status: 'running', workMode: 'goal', mode: 'ark', prompt: goal.objective, text: '',
        startedAt: new Date().toISOString(), referenceIds: [] });
      const normativeBefore = f.store.list('goal-contract', f.owner);
      let environmentRevision = 1, mutation: Promise<unknown> | undefined;
      const executionSignal = new AbortController();
      let interruption: { kind: string; afterInputActions: number; jobId: string } | undefined;
      f.service.observe = (_owner, job, name) => {
        if (name !== '浏览器实际观测' || job.inputActions < 1 || mutation) return;
        if (scenario === 'signal-interruption' || scenario === 'user-stop') {
          interruption = { kind: scenario, afterInputActions: job.inputActions, jobId: job.id };
          mutation = Promise.resolve();
          if (scenario === 'user-stop') assert.deepEqual(f.service.stop(f.owner, job.id), { stopping: true });
          else executionSignal.abort(Error('Explicit isolated host interruption after confirmed input'));
        } else if (scenario === 'environment-change') {
          environmentRevision++; mutation = Promise.resolve();
        } else if (['non-runtime-change', 'restored-write'].includes(scenario)) {
          mutation = (async () => {
            await f.executor.file(p.root, true, 'write_file', { path: 'notes.md', content: 'changed source\n' });
            if (scenario === 'restored-write') await f.executor.file(p.root, true, 'write_file',
              { path: 'notes.md', content: 'original full non-runtime source\n' });
          })();
          void mutation.catch(() => {});
        }
      };
      const context = f.gamePlaytestExecutionContext({
        store: f.store, owner: f.owner, projectId: p.id, sessionId: f.session, runId, goalId: goal.id,
        backend: 'explicit-unbilled-loopback', hostRuntimeVersion: sha('explicit-loaded-fixture-runtime'),
        readProject: () => f.projects.requireAccess(p.id, f.owner, false, p.root),
        readBootstrap: async () => {
          await mutation;
          return { runtimeVersion: sha('explicit-fixture-backend'), model: { modelId: 'free-protocol' },
            permissions: { mode: 'custom', revision: environmentRevision }, plugins: [], skills: [],
            fixtureSensitiveField: 'omitted-fixture-auth-value' } as any;
        },
        readContract: () => f.executor.file<string>(p.root, false, 'read_file', { path: 'docs/game-contract.json' }),
      });
      const tools = (session = f.session) => f.createPlaytestTools({
        service: f.service, owner: f.owner, project: p.id, session, run: runId, token: 'unbilled',
        allowed: ['run_browser_playtest', 'read_playtest_log'], runs: new Set([runId]), executionContext: context,
        authorize: async () => {}, authorizeGodot: async () => {},
      });
      const request = f.input({
        actionRules: [0, 1].map(inputs => ({ when: [{ field: 'inputs', op: 'eq', value: inputs }], actionId: 'advance' })),
        // Real input-free observation lets the fixture's native write/restore
        // settle before final capture; the unchanged 30s deadline still applies.
        stopWhen: { all: [{ field: 'bossLayer', op: 'eq', value: 3 }], holdMs: 800 },
        assertions: [{ field: 'bossLayer', op: 'eq', value: scenario === 'failed' ? 99 : 3 }],
      });
      const { requestId: _, ...raw } = request;
      const result = await tools()[0].execute('execution-boundary-' + scenario, raw, executionSignal.signal);
      const job = f.store.list<PlaytestJob>('playtest', f.owner).find(j => j.runId === runId)!;
      assert(job, JSON.stringify(result));
      const interrupted = scenario === 'signal-interruption' || scenario === 'user-stop';
      assert.equal(job.status, interrupted ? 'interrupted' : scenario === 'failed' ? 'failed' : 'passed', job.error);
      assert.equal(job.inputActions, interrupted ? 1 : 2);
      if (interrupted) {
        assert.deepEqual(interruption, { kind: scenario, afterInputActions: 1, jobId: job.id });
        assert.equal((result.details as any).failed, true);
        assert(!job.browserInputRecipe && !job.stopEvidence?.satisfied);
        assert.equal(f.workflows.goal(f.owner, f.session)?.status, 'active');
        assert.equal(f.decisions(), 0);
      }
      assert.equal(job.executionBoundary?.status, scenario === 'stable' ? 'stable' : 'unknown',
        JSON.stringify(job.executionBoundary));
      assert.equal(job.executionBoundary?.grantsAcceptance, false);
      let offset = 0, snapshot: string | undefined, complete = false, text = '';
      const pages: any[] = [];
      do {
        const read = await tools()[1].execute('read-execution-' + offset,
          { jobId: job.id, view: 'execution-boundary', offset, ...(snapshot ? { snapshot } : {}) });
        assert.deepEqual(read.details, {});
        const page = JSON.parse((read.content[0] as any).text); pages.push(page);
        assert.equal(page.grantsAcceptance, false); assert.equal(page.historicalOnly, true);
        const context = f.playtestTraceContext(page);
        assert(context && context.includes(page.text) && context.includes('data_only="true"'));
        text += page.text; snapshot = page.snapshot;
        complete = page.complete; offset = page.nextOffset;
      } while (!complete);
      assert(!text.includes('omitted-fixture-auth-value'));
      const original = JSON.parse(text);
      assert.equal(original.start.scope.runId, runId);
      assert.equal(original.finish.sourceSha256, job.sourceSha256);
      if (scenario === 'stable') {
        assert.deepEqual(original.start.capture.source, original.finish.runtimeSnapshot);
        assert.deepEqual(original.start.capture.source, original.finish.capture.source);
        assert.deepEqual(original.start.capture.context.lineage.contracts, normativeBefore);
      }
      if (scenario === 'restored-write') {
        assert.deepEqual(original.start.capture.source, original.finish.capture.source);
        assert.notDeepEqual(original.start.capture.activityBefore, original.finish.capture.activityAfter);
      }
      const frozen = f.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
        .all('playtest-execution-%');
      assert.equal(frozen.length, 2);
      assert.throws(() => f.store.put('playtest-execution-start-v1', f.owner,
        { ...original.start, capturedAt: 'changed' }), /immutable playtest execution boundary/u);
      const foreign = await tools(randomUUID())[1].execute('foreign-execution',
        { jobId: job.id, view: 'execution-boundary' });
      assert.equal((foreign.details as any).failed, true);
      const stale = await tools()[1].execute('stale-execution',
        { jobId: job.id, view: 'execution-boundary', offset: 1, snapshot: 'f'.repeat(64) });
      assert.equal((stale.details as any).failed, true);
      assert.deepEqual(f.store.list('goal-contract', f.owner), normativeBefore);
      assert.deepEqual(f.store.db.prepare('SELECT * FROM records WHERE kind LIKE ? ORDER BY kind,id')
        .all('playtest-execution-%'), frozen);
      const tracePath = join(f.folder(job), 'trace.json'), retainedPath = join(f.folder(job), 'retained-original-trace.json');
      await rename(tracePath, retainedPath);
      const missingArchive = await f.service.originalExecutionBoundary(f.owner, job.id);
      assert.equal(missingArchive.status, 'unknown');
      assert.equal(missingArchive.reason, 'original-execution-artifacts-unavailable');
      assert(f.playtestTraceContext(missingArchive)?.includes('original-execution-artifacts-unavailable'));
      // Restore only this new free fixture's own original physical archive.
      await rename(retainedPath, tracePath);
      await writeFile(join(f.root, 'execution-boundary-capture.json'), JSON.stringify({
        runtime: f.runtime, scenario, owner: f.owner, projectId: p.id, sessionId: f.session, runId,
        job, pages, original, normativeBefore, implementationBefore: f.implementationBefore,
        missingArchive, interruption, fixtureAuthored: true, paidCalls: 0, grantsAcceptance: false, wholeGameVerified: false,
      }, null, 2), { flag: 'wx', mode: 0o600 });
    });
}

test('original state Main tool reads actual browser input archives, exact state and capture target without accepting the game',
  { skip: !darwin, timeout: 30000 }, async t => {
    const f = await fixture(t, true), p = await f.project(), runId = randomUUID();
    const before = [{ field: 'inputs', op: 'eq' as const, value: 1 }];
    const target = [{ field: 'bossLayer', op: 'eq' as const, value: 3 }];
    const job = await f.start(p, f.input({
      actionRules: [0, 1].map(inputs => ({
        when: [{ field: 'inputs', op: 'eq', value: inputs }], actionId: 'advance',
      })),
      stopWhen: { all: target, after: before },
      assertions: [{ ...before[0], timing: 'ever' }, { ...target[0] }],
      captureTargets: [{ id: '0-hit', all: target }],
    }), runId);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 2); assert.equal(f.decisions(), 0);
    const originalJob = JSON.stringify(f.store.get('playtest', job.id, f.owner));
    const tools = (session = f.session) => f.createPlaytestTools({
      service: f.service, owner: f.owner, project: p.id, session, run: runId, token: 'unbilled',
      allowed: ['read_playtest_log'], runs: new Set([runId]),
      authorize: async () => {}, authorizeGodot: async () => {},
    })[0];
    const originalPages: unknown[] = [];
    for (const stateSelection of [{ kind: 'stop' }, { kind: 'prerequisite' },
      { kind: 'assertion', index: 0 }, { kind: 'capture-target', id: '0-hit' }]) {
      const result = await tools().execute('original-state-' + stateSelection.kind,
        { jobId: job.id, view: 'state', stateSelection });
      assert.deepEqual(result.details, {});
      const page = JSON.parse((result.content[0] as { text: string }).text);
      assert.equal(page.status, 'observed');
      assert.equal(page.parent.sourceSha256, job.sourceSha256);
      assert.equal(page.grantsAcceptance, false); assert.equal(page.wholeGameVerified, false);
      originalPages.push(page);
      let text = page.text, nextOffset = page.nextOffset;
      while (nextOffset !== null) {
        const next = await f.service.originalState(f.owner, job.id, stateSelection as any, nextOffset, page.snapshot);
        assert('text' in next);
        originalPages.push(next);
        text += next.text; nextOffset = next.nextOffset;
      }
      const archive = await readFile(join(f.folder(job), page.original.ref), 'utf8');
      assert.equal(text, archive);
      const state = JSON.parse(archive).state;
      assert.equal(state.inputs, ['prerequisite', 'assertion'].includes(stateSelection.kind) ? 1 : 2);
    }
    const unsealed = await f.service.originalState(f.owner, job.id, { kind: 'assertion', index: 1 });
    assert.equal(unsealed.status, 'unknown');
    const foreign = await tools(randomUUID()).execute('foreign-original-state',
      { jobId: job.id, view: 'state', stateSelection: { kind: 'stop' } });
    assert.equal((foreign.details as any).failed, true);
    assert.equal(JSON.stringify(f.store.get('playtest', job.id, f.owner)), originalJob);
    const saved = f.store.get<any>('browser-playtest-request', job.id, f.owner)!;
    f.store.put('browser-playtest-request', f.owner, { ...saved, sha256: 'f'.repeat(64) });
    await assert.rejects(() => f.service.originalState(f.owner, job.id, { kind: 'stop' }),
      /浏览器原请求归属或 SHA 不符/u);
    assert.equal(JSON.stringify(f.store.get('playtest', job.id, f.owner)), originalJob);
    // Restore only this newly created free fixture's intentionally corrupted
    // request after its refusal, retaining the exact refused value for audit.
    const refusedRequest = f.store.get('browser-playtest-request', job.id, f.owner);
    f.store.put('browser-playtest-request', f.owner, saved);
    await writeFile(join(f.root, 'original-state-capture.json'), JSON.stringify({
      protocol: 'original-state-native-capture-v1', runtime: f.runtime, owner: f.owner,
      projectId: p.id, sessionId: f.session, runId, job, originalJob, savedRequest: saved,
      refusedRequest, originalPages, implementationBefore: f.implementationBefore,
      sourceStatus: 'same-original-playtest', foreignSessionRefused: true,
      alteredOriginalRequestRefused: true, grantsAcceptance: false, wholeGameVerified: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
  });

test(
  'browser only stops on the returned lineup after a separate win and verifies both observations',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project();
    await writeFile(
      join(p.root, 'index.html'),
      `<!doctype html><meta charset="utf-8"><p></p><script type="application/json" data-lightmao-playtest></script>
<script>let phase='lineup';
function publish(){const won=phase==='result';document.querySelector('p').textContent=won?'Victory':'Lineup';
document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({state:{phase,prepRound:won?6:1,result:won?'win':''},actions:[won?{id:'restart',label:'Restart',key:'R',holdMs:20}:{id:'play',label:'Play',key:'ENTER',holdMs:20}]});}
addEventListener('keydown',e=>{if(!e.isTrusted||e.repeat)return;if(phase==='lineup'&&e.key==='Enter')phase='result';else if(phase==='result'&&e.key==='r')phase='lineup';publish()});publish();</script>`,
    );
    const after: PlaytestCondition[] = [
      { field: 'phase', op: 'eq', value: 'result' },
      { field: 'result', op: 'eq', value: 'win' },
    ];
    const stopWhen: NonNullable<PlaytestJob['stopWhen']> = {
      after,
      all: [
        { field: 'phase', op: 'eq', value: 'lineup' },
        { field: 'prepRound', op: 'eq', value: 1 },
      ],
    };
    const request = f.input({
      actionRules: [
        { when: [{ field: 'phase', op: 'eq', value: 'lineup' }], actionId: 'play' },
        { when: after, actionId: 'restart' },
      ],
      stopWhen,
      assertions: [{ ...after[1], timing: 'ever' }],
    });
    const job = await f.start(p, request);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 2);
    assert.equal(f.decisions(), 0);
    const prior = await checkEvidence(f, job, job.stopAfterEvidence!);
    const later = await checkEvidence(f, job, job.stopEvidence!.match);
    assert.equal(prior.state.result, 'win');
    assert.equal(later.state.phase, 'lineup');
    assert.equal(later.state.prepRound, 1);
    assert.notEqual(prior.observationId, later.observationId);
    assert.equal(
      sha((await f.service.stageCapture(f.owner, job.id)).bytes),
      job.stopEvidence!.match.captureSha256,
    );
    assert.deepEqual(f.service.ruleRecipe(f.owner, job.id)?.request.stopWhen?.after, after);
    assert.match(
      summarizeToolOutput('run_browser_playtest', JSON.stringify(job), false),
      /停点前置观测/,
    );
    await assert.rejects(
      f.start(p, { ...request, stopWhen: { ...stopWhen, after: [after[0]] } }),
      /阶段、断言或动作规则已变化/,
    );
    await writeFile(join(f.folder(job), job.stopAfterEvidence!.evidenceRef), '{}');
    await assert.rejects(f.service.stageCapture(f.owner, job.id), /阶段观测证据哈希不符/);
  },
);

test(
  'browser rules execute colon-separated keyboard action IDs without losing valid actions to malformed declarations',
  { skip: !darwin, timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project();
    await writeFile(join(p.root, 'index.html'), `<!doctype html><meta charset="utf-8">
<h1 id="stage"></h1><script type="application/json" data-lightmao-playtest></script>
<script>
let phase = 'draft', picks = 0;
function publish() {
  document.querySelector('#stage').textContent = phase + ' ' + picks;
  document.querySelector('[data-lightmao-playtest]').textContent = JSON.stringify({
    state: { phase, picks },
    actions: [null, { id: 'bad/action', label: 'Invalid', key: 'SPACE' },
      { id: 'reload', label: 'Unsupported keyboard action', key: 'F5' },
      { id: 'pick:0', label: 'Pick first', key: '1', holdMs: 20 },
      { id: 'pick:1', label: 'Pick second', key: '2', holdMs: 20 },
      { id: 'confirm:draft', label: 'Confirm', key: 'N', holdMs: 20 }],
  });
}
addEventListener('keydown', (event) => {
  if (!event.isTrusted || event.repeat || phase !== 'draft') return;
  if ((event.key === '1' && picks === 0) || (event.key === '2' && picks === 1)) picks++;
  if (event.key.toLowerCase() === 'n' && picks === 2) phase = 'battle';
  publish();
});
publish();
</script>`);
    const ids = ['pick:0', 'game:pick:1', 'confirm:draft'];
    const all = [
      { field: 'phase', op: 'eq' as const, value: 'battle' },
      { field: 'picks', op: 'eq' as const, value: 2 },
    ];
    const job = await f.start(
      p,
      f.input({
        assertions: all,
        stopWhen: { all },
        actionRules: ids.map((actionId, picks) => ({
          when: [
            { field: 'phase', op: 'eq', value: 'draft' },
            { field: 'picks', op: 'eq', value: picks },
          ],
          actionId,
        })),
      }),
    );
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 3);
    assert.equal(f.decisions(), 0);
    assert.equal(job.lastObservedState?.picks, 2);
    assert.equal(job.completionReason, 'stop-when');
    assert.match(
      job.runtimeDiagnostics?.findings.find((finding) => finding.code === 'declared-action-rejected')
        ?.message || '',
      /ignored 3 invalid/,
    );
    assert.deepEqual(job.runtimeDiagnostics?.browser.unsupportedKeyActions, [
      { actionId: 'game:reload', key: 'F5' },
    ]);
    const trace = JSON.parse(await readFile(join(f.folder(job), 'trace.json'), 'utf8'));
    assert.deepEqual(
      trace
        .filter((entry: any) => entry.decision?.operation === 'PRESS_KEY')
        .map(({ decision }: any) => [decision.requestedActionId, decision.action.id]),
      ids.map((id) => [id, id.startsWith('game:') ? id : `game:${id}`]),
    );
    const rejected = await f.start(p, f.input({
      stopWhen: { all },
      actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'draft' }], actionId: 'reload' }],
    }));
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.inputActions, 0);
    assert.match(rejected.error || '', /game:reload 的按键 F5 不受支持。当前可用动作 game:pick:0/u);
  },
);

test(
  'browser rules execute trusted input once per guard, wait for delayed state, and stop with sealed evidence without calling a model',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project('delayed');
    const actionRules: PlaytestActionRule[] = ['menu', 'battle'].map((phase) => ({
      when: [{ field: 'phase', op: 'eq', value: phase }],
      actionId: phase === 'menu' ? 'advance' : 'game:advance',
    }));
    await assert.rejects(f.start(p, f.input({ actionRules })), /需要明确的stopWhen/);
    assert.deepEqual(f.store.list('playtest', f.owner), []);
    const audioSampleWhen = [{ field: 'phase', op: 'eq', value: 'battle' }];
    const request = f.input({ actionRules, stopWhen: { all }, audioSampleWhen });
    const run = 'fixture-rules-run';
    const job = await f.start(p, request, run);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 2);
    assert.deepEqual(job.requestIds, []);
    assert.equal(f.decisions(), 0);
    assert.equal(job.completionReason, 'stop-when');
    assert.equal(job.actionCycle, undefined);
    assert.equal(job.lastObservedState!.inputs, 2);
    assert.equal(playtestRuntimeSummary(job).actionRuleCount, 2);
    const observed = await checkEvidence(f, job, job.stopEvidence!.match);
    assert.equal(observed.state.phase, 'boss');
    assert.equal(
      sha((await f.service.stageCapture(f.owner, job.id)).bytes),
      job.stopEvidence!.match.captureSha256,
    );
    const trace = JSON.parse(await readFile(join(f.folder(job), 'trace.json'), 'utf8'));
    const proposals = trace.flatMap((entry: { decision?: Record<string, unknown> }) =>
      entry.decision ? [entry.decision] : [],
    );
    assert(proposals.every((d: { source?: string }) => d.source === 'action-rules'));
    assert(proposals.some((d: { waitReason?: string }) => d.waitReason === 'waiting-for-effect'));
    const presses = proposals.filter((d: { operation?: string }) => d.operation === 'PRESS_KEY');
    assert.deepEqual(
      presses.map((d: any) => [d.requestedActionId, d.action.id]),
      [
        ['advance', 'game:advance'],
        ['game:advance', 'game:advance'],
      ],
    );
    assert.equal((await f.start(p, request)).id, job.id);
    assert.deepEqual(f.service.ruleRecipe(f.owner, job.id)?.request.audioSampleWhen, audioSampleWhen);
    await assert.rejects(
      f.start(p, { ...request, audioSampleWhen: [{ field: 'phase', op: 'eq', value: 'boss' }] }),
      /采音条件已变化/u,
    );
    const missing = [{ ...actionRules[0], actionId: 'game:missing' }];
    await assert.rejects(f.start(p, { ...request, actionRules: missing }), /动作规则已变化/);
    const unmatched = await f.start(p, f.input({ actionRules: missing, stopWhen: { all } }));
    assert.equal(unmatched.status, 'failed');
    assert.match(unmatched.error!, /未观察到可点击或可按键的动作 game:missing/);
    assert.match(unmatched.error!, /当前可用动作 game:advance/);
    assert.equal(unmatched.inputActions, 0);
    assert.equal(unmatched.lastObservedState!.inputs, 0);
    const failedTrace = JSON.parse(await readFile(join(f.folder(unmatched), 'trace.json'), 'utf8'));
    const rejected = failedTrace.find((entry: any) => entry.ruleRejection);
    assert.deepEqual(rejected.ruleRejection, {
      observationId: rejected.observation.id,
      ruleIndex: 0,
      requestedActionId: 'game:missing',
      observedInputActionIds: ['game:advance'],
      omittedActionCount: 0,
    });
    const options = {
      service: f.service,
      owner: f.owner,
      project: p.id,
      session: f.session,
      run,
      token: 'only-local-stub',
      allowed: ['read_playtest_log', 'run_browser_playtest'],
      runs: new Set([run]),
      authorize: async () => {},
      authorizeGodot: async () => {},
    };
    const tools = createPlaytestTools(options);
    const play = tools.find((tool) => tool.name === 'run_browser_playtest')!;
    const read = tools.find((tool) => tool.name === 'read_playtest_log')!;
    const failed = await play.execute('different-rule', {
      goal: 'Stop at the boss',
      viewport: request.viewport,
      audioSampleSeconds: 0,
      maxSteps: 1,
      actionRules: [
        { when: [{ field: 'state.phase', op: 'eq', value: 'menu' }], actionId: 'advance' },
      ],
      stopWhen: { all },
      assertions: base.assertions,
    });
    const failureText = (failed.content[0] as { text: string }).text;
    assert.equal(JSON.parse(failureText).inputActions, 0);
    assert.deepEqual(JSON.parse(failureText).priorRulePass, {
      playtestId: job.id,
      inputActions: 2,
      sourceSha256: job.sourceSha256,
    });
    assert.match(summarizeToolOutput('run_browser_playtest', failureText, true), /view:"recipe"/);
    const savedRecipe = await read.execute('read-recipe', { jobId: job.id, view: 'recipe' });
    const recipe = JSON.parse((savedRecipe.content[0] as { text: string }).text);
    assert.equal(recipe.acceptance, false);
    assert.equal(recipe.sourceSha256, job.sourceSha256);
    const { requestId: _, ...expectedRequest } = request;
    assert.deepEqual(recipe.request, { ...expectedRequest, maxDurationSeconds: 180 });
    const repeated = await play.execute('replay-recipe', recipe.request);
    const replay = JSON.parse((repeated.content[0] as { text: string }).text);
    assert.equal(replay.status, 'passed', replay.error);
    assert.equal(replay.inputActions, 2);
    assert.equal(replay.sourceSha256, job.sourceSha256);
    assert.equal(f.service.priorRulePass(f.owner, unmatched, new Set()), undefined);
    assert.deepEqual(
      f.service.priorRulePass(
        f.owner,
        { ...unmatched, status: 'interrupted', inputActions: 1 },
        options.runs,
      ),
      { playtestId: job.id, inputActions: 2, sourceSha256: job.sourceSha256 },
    );
    assert.equal(
      f.service.priorRulePass(
        f.owner,
        { ...unmatched, sourceSha256: sha('changed') },
        options.runs,
      ),
      undefined,
    );
    const foreignRead = createPlaytestTools({ ...options, session: randomUUID() }).find(
      (tool) => tool.name === 'read_playtest_log',
    )!;
    assert.match(
      (
        (await foreignRead.execute('scope', { jobId: job.id, view: 'recipe' })).content[0] as {
          text: string;
        }
      ).text,
      /需要本会话试玩ID/,
    );
    assert.equal(f.decisions(), 0);
  },
);

test(
  'Agent replays the original rule contract on a pinned new build and preserves six target outcomes',
  { skip: !darwin, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project('long');
    const baselineRun = randomUUID();
    const run = randomUUID();
    const inputAt = (value: number) => ({ field: 'inputs', op: 'eq' as const, value });
    const baseline = await f.start(
      p,
      f.input({
        actionRules: Array.from({ length: 6 }, (_, n) => ({
          when: [inputAt(n)],
          actionId: 'game:advance',
        })),
        assertions: [inputAt(6)],
        stopWhen: { all: [inputAt(6)] },
      }),
      baselineRun,
    );
    assert.equal(baseline.status, 'passed', baseline.error);
    const same = await snapshotEngineProject(p.root, false, false);
    assert.equal(f.service.addedMediaSincePlaytest(f.owner, baseline, same), undefined);
    const sprite = encodePng({ width: 1, height: 1, data: Uint8Array.of(255, 120, 10, 255) });
    await writeFile(join(p.root, 'burst.png'), sprite);
    const staged = await snapshotEngineProject(p.root, false, false);
    assert.deepEqual(f.service.addedMediaSincePlaytest(f.owner, baseline, staged), [
      { path: 'burst.png', sha256: sha(sprite), bytes: sprite.length },
    ]);
    await writeFile(join(p.root, 'index.html'), html('long') + '<!-- new frozen build -->');
    const changed = await snapshotEngineProject(p.root, false, false);
    assert.equal(f.service.addedMediaSincePlaytest(f.owner, baseline, changed), undefined);
    const authorize = async () => {};
    const preview = await f.service.createPreview(f.owner, p.id, 'index.html', authorize);
    assert.notEqual(preview.sourceSha256, baseline.sourceSha256);
    const options = {
      service: f.service,
      owner: f.owner,
      project: p.id,
      session: f.session,
      run,
      token: 'local-fixture',
      allowed: ['run_browser_playtest'],
      runs: new Set([baselineRun]),
      authorize,
      authorizeGodot: authorize,
    };
    const [play] = createPlaytestTools(options);
    const request = {
      replayOf: baseline.id,
      expectedSourceSha256: preview.sourceSha256,
      maxDurationSeconds: 420,
      captureTargets: [
        { id: 'input-0', all: [inputAt(0)], afterMs: 600, beforeActionId: 'game:advance' },
        ...[1, 2, 6].map((n) => ({ id: 'input-' + n, all: [inputAt(n)] })),
        { id: 'wrong-type', all: [inputAt(2), { field: 'wave', op: 'eq', value: true }] },
        { id: 'short-stage', all: [inputAt(3)], afterMs: 30000 },
      ],
    };
    const resultText = (result: Awaited<ReturnType<typeof play.execute>>) =>
      (result.content[0] as { text: string }).text;
    const [foreign] = createPlaytestTools({ ...options, session: randomUUID() });
    assert.match(resultText(await foreign.execute('scope', request)), /PLAYTEST_RECIPE_SCOPE/);
    assert.match(
      resultText(await play.execute('drift', { ...request, expectedSourceSha256: baseline.sourceSha256 })),
      /PREVIEW_SOURCE_CHANGED/,
    );
    assert.match(
      resultText(await play.execute('override', { ...request, assertions: [inputAt(0)] })),
      /unrecognized_keys/,
    );
    for (const duration of [29, 901])
      assert.match(
        resultText(await play.execute('invalid-duration', { ...request, maxDurationSeconds: duration })),
        /maxDurationSeconds/,
      );
    const unbound = { ...request.captureTargets[0], beforeActionId: 'game:unknown' };
    assert.match(
      resultText(await play.execute('unbound-capture', { ...request, captureTargets: [unbound] })),
      /PLAYTEST_CAPTURE_RULE_REQUIRED/,
    );
    assert.equal(f.service.list(f.owner, p.id).length, 1);
    const result = resultText(await play.execute('replay-current', request));
    const job = JSON.parse(result) as PlaytestJob;
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.sourceSha256, preview.sourceSha256);
    assert.equal(job.replay?.baselinePlaytestId, baseline.id);
    assert.deepEqual(job.stopWhen, baseline.stopWhen);
    assert.deepEqual(job.actionRules, baseline.actionRules);
    assert.equal(job.limits?.maxDurationSeconds, 420);
    assert.equal(job.inputActions, 6);
    const frames = await Promise.all([0, 1, 2, 6].map((n) =>
      f.service.targetCapture(f.owner, job.id, 'input-' + n),
    ));
    assert.equal(new Set(frames.map((frame) => frame.captureId)).size, 4);
    assert(frames.every(({ evidence, bytes }) =>
      evidence.sourceSha256 === job.sourceSha256 && evidence.captureSha256 === sha(bytes),
    ));
    const initial = frames[0];
    const proof = JSON.parse(await readFile(join(f.folder(job), initial.evidence.evidenceRef), 'utf8'));
    assert.equal(proof.state.inputs, 0);
    assert.equal(initial.evidence.step, 0);
    assert(proof.captureTarget.observedForMs >= 600);
    assert.notEqual(proof.captureTarget.firstObservationId, initial.evidence.observationId);
    const trace = JSON.parse(await readFile(join(f.folder(job), 'trace.json'), 'utf8'));
    assert.equal(trace.find((entry: any) => entry.beforeActionCapture)?.beforeActionCapture.targetId, 'input-0');
    assert.equal(trace.find((entry: any) => entry.decision)?.observation.id, initial.evidence.observationId);
    assert.equal(f.service.ruleRecipe(f.owner, job.id)?.request.captureTargets?.[0].beforeActionId, 'game:advance');
    assert.deepEqual(job.captureTargets?.[4].miss, {
      reason: 'condition-type', field: 'wave', expected: 'boolean', observed: 2,
    });
    assert.equal(job.captureTargets?.[5].miss?.reason, 'dwell');
    const short = summarizeToolOutput(play.name, result, false);
    assert.match(short, /target:input-6 → capture-/);
    assert.match(short, /wrong-type 类型不符/);
    assert.match(short, /short-stage 观测匹配时长/);
    assert.equal(JSON.parse(resultText(await play.execute('replay-current', request))).id, job.id);
    assert.match(
      resultText(await play.execute('replay-current', { ...request, maxDurationSeconds: 180 })),
      /同一复验请求的实验时长已变化/,
    );
    assert.equal(f.service.list(f.owner, p.id).length, 2);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'an uncovered interactive opening reports the actual controls early and an explicit automatic opening still waits',
  { skip: !darwin, timeout: 35000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project('automatic-opening');
    const won = { field: 'phase', op: 'eq', value: 'won' } as const;
    const request = f.input({
      goal: 'Finish the battle with a genuine browser input',
      assertions: [won],
      stopWhen: { all: [won] },
      actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'battle' }], actionId: 'advance' }],
      maxDurationSeconds: 30,
    });
    const failed = await f.start(p, request);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.inputActions, 0);
    assert.equal(failed.lastObservedState?.phase, 'home');
    assert.equal(failed.limits?.maxSteps, undefined);
    const gap = failed.startRuleGap;
    assert(gap);
    assert.equal(gap.sourceSha256, failed.sourceSha256);
    assert(gap.unchangedMs >= 4000);
    assert.notEqual(gap.firstObservationId, gap.lastObservationId);
    assert.deepEqual(gap.observedInputActionIds, ['game:start']);
    assert(failed.screenshotSha256);
    const trace = JSON.parse(await readFile(join(f.folder(failed), 'trace.json'), 'utf8'));
    const observed = trace.find((entry: any) => entry.startRuleGap);
    assert.deepEqual(observed.startRuleGap, gap);
    assert.equal(observed.observation.id, gap.lastObservationId);
    assert.match(
      summarizeToolOutput(
        'run_browser_playtest',
        JSON.stringify({
          ...failed,
          runtimeSummary: playtestRuntimeSummary(failed),
        }),
        true,
      ),
      /实际可用动作 game:start/,
    );
    await assert.rejects(f.start(p, { ...request, waitForInitialRule: true }), /动作规则已变化/);
    const passed = await f.start(p, {
      ...request,
      requestId: randomUUID(),
      waitForInitialRule: true,
    });
    assert.equal(passed.status, 'passed', passed.error);
    assert.equal(passed.waitForInitialRule, true);
    assert.equal(passed.startRuleGap, undefined);
    assert.equal(passed.inputActions, 1);
    assert.equal(passed.lastObservedState?.phase, 'won');
    assert.equal(f.service.ruleRecipe(f.owner, passed.id)?.request.waitForInitialRule, true);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'the opt-in automatic opening resamples placeholder state before claiming a matching rule',
  { skip: !darwin, timeout: 20000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project();
    await writeFile(join(p.root, 'index.html'), `<!doctype html><meta charset="utf-8">
<script type="application/json" data-lightmao-playtest>{"state":{"phase":"lineup","stage":4},"actions":[]}</script>
<script src="start.js"></script>`);
    await writeFile(join(p.root, 'start.js'), `
const publisher = document.querySelector('[data-lightmao-playtest]');
function publish(phase, actions) {
  publisher.textContent = JSON.stringify({state:{phase,stage:1}, actions});
}
setTimeout(() => publish('lineup', [{id:'start', label:'Start', key:'ENTER'}]), 1400);
addEventListener('keydown', (event) => {
  if (event.isTrusted && event.key === 'Enter') publish('won', []);
});`);
    await writeFile(join(p.root, 'sprite.png'), encodePng({ width: 1, height: 1, data: Uint8Array.of(255, 0, 0, 255) }));
    await writeFile(join(p.root, 'assets.js'), 'export const sprite = "sprite.png";');
    const won = { field: 'phase', op: 'eq', value: 'won' } as const;
    const stage = { field: 'stage', op: 'eq', value: 1 } as const;
    const job = await f.start(p, f.input({
      waitForInitialRule: true,
      actionRules: [{ when: [{ field: 'phase', op: 'eq', value: 'lineup' }], actionId: 'start' }],
      stopWhen: { all: [won], after: [stage] },
      assertions: [won, { ...stage, timing: 'ever' }],
    }));
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 1);
    const trace = JSON.parse(await readFile(join(f.folder(job), 'trace.json'), 'utf8'));
    const pending = trace.find((entry: any) => entry.openingControlsPending)?.openingControlsPending;
    const ready = trace.find((entry: any) => entry.openingControlsResampled)?.openingControlsResampled;
    assert.equal(pending?.gameState.stage, 4);
    assert.equal(ready?.gameState.stage, 1);
    assert.equal(job.stopAfterEvidence?.observationId, ready.id);
    const wiring = await f.service.assetWiringEvidence(f.owner, job.id);
    assert.equal(wiring?.sourceSha256, job.sourceSha256);
    assert.deepEqual(wiring?.servedScripts.map(({ path }) => path), ['start.js']);
    assert.deepEqual(wiring?.registries.map(({ path, mediaPaths }) => ({ path, mediaPaths })), [
      { path: 'assets.js', mediaPaths: ['sprite.png'] },
    ]);
    assert.equal(wiring?.grantsAcceptance, false);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'a numbered mid-stage gap reports actual inputs and an explicit automatic transition can still wait',
  { skip: !darwin, timeout: 35000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project();
    await writeFile(
      join(p.root, 'index.html'),
      `<!doctype html><meta charset="utf-8"><title>Stage rules fixture</title>
<script type="application/json" data-lightmao-playtest></script>
<script type="application/json" data-lightmao-diagnostics></script>
<script>
let phase = 'home', round = 0;
setInterval(() => {
  document.querySelector('[data-lightmao-diagnostics]').textContent =
    JSON.stringify({ clocks: { renderMs: performance.now() } });
}, 50);
const publish = () => {
  const actions = phase === 'home'
    ? [{ id: 'start', label: 'Start', key: 'SPACE', holdMs: 20 }]
    : phase === 'draft'
      ? [{ id: 'choose', label: 'Choose', key: '1', holdMs: 20 }]
      : phase === 'battle'
        ? [{ id: 'finish', label: 'Finish', key: 'ENTER', holdMs: 20 }]
        : [];
  document.querySelector('[data-lightmao-playtest]').textContent =
    JSON.stringify({ state: { phase, round }, actions });
};
addEventListener('keydown', (event) => {
  if (!event.isTrusted || event.repeat) return;
  if (phase === 'home' && event.key === ' ') {
    phase = 'draft'; round = 5; publish();
    setTimeout(() => { phase = 'battle'; publish(); }, 7500);
  }
  if (phase === 'battle' && event.key === 'Enter') { phase = 'won'; publish(); }
});
publish();
</script>`,
    );
    const won = { field: 'phase', op: 'eq', value: 'won' } as const;
    const request = f.input({
      goal: 'Drive the observed controls until the final stage',
      assertions: [won],
      stopWhen: { all: [won] },
      actionRules: [
        { when: [{ field: 'phase', op: 'eq', value: 'home' }], actionId: 'start' },
        {
          when: [
            { field: 'phase', op: 'eq', value: 'draft' },
            { field: 'round', op: 'eq', value: 4 },
          ],
          actionId: 'choose',
        },
        {
          when: [
            { field: 'phase', op: 'eq', value: 'draft' },
            { field: 'round', op: 'eq', value: 6 },
          ],
          actionId: 'choose',
        },
        { when: [{ field: 'phase', op: 'eq', value: 'battle' }], actionId: 'finish' },
      ],
      maxDurationSeconds: 30,
    });
    const stopped = await f.start(p, request);
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.inputActions, 1);
    assert.equal(stopped.startRuleGap, undefined);
    const gap = stopped.stageRuleGap;
    assert(gap);
    assert.equal(gap.sourceSha256, stopped.sourceSha256);
    assert.equal(gap.phase, 'draft');
    assert.equal(gap.field, 'round');
    assert.equal(gap.observedValue, 5);
    assert.deepEqual(gap.ruleValues, [4, 6]);
    assert.deepEqual(gap.observedInputActionIds, ['game:choose']);
    assert.equal(gap.confirmedInputActions, 1);
    assert(gap.unchangedMs >= 4000);
    assert(stopped.screenshotSha256);
    assert.match(
      summarizeToolOutput(
        'run_browser_playtest',
        JSON.stringify({ ...stopped, runtimeSummary: playtestRuntimeSummary(stopped) }),
        true,
      ),
      /round=5.*实际可用动作 game:choose/u,
    );
    await assert.rejects(f.start(p, { ...request, waitForStageRule: true }), /动作规则已变化/u);
    const continued = await f.start(p, {
      ...request,
      requestId: randomUUID(),
      waitForStageRule: true,
    });
    assert.equal(continued.status, 'passed', continued.error);
    assert.equal(continued.inputActions, 2);
    assert.equal(continued.stageRuleGap, undefined);
    assert.equal(f.service.ruleRecipe(f.owner, continued.id)?.request.waitForStageRule, true);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'an input that repeats the selected option stops a stalled wait with real alternative controls',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t);
    const p = await f.project();
    await writeFile(
      join(p.root, 'index.html'),
      `<!doctype html><title>Two distinct choices</title>
<script type="application/json" data-lightmao-playtest></script>
<script type="application/json" data-lightmao-diagnostics></script>
<script>
const picks = new Set();
const publish = () => {
  document.querySelector('[data-lightmao-playtest]').textContent = JSON.stringify({
    state: { phase: picks.size === 2 ? 'won' : 'draft', picks: picks.size },
    actions: picks.size === 2 ? [] : [
      { id: 'pick-first', label: 'First choice', key: '1', holdMs: 20 },
      { id: 'pick-second', label: 'Second choice', key: '2', holdMs: 20 },
    ],
  });
  document.querySelector('[data-lightmao-diagnostics]').textContent =
    JSON.stringify({ clocks: { t: Math.floor(performance.now()) } });
};
addEventListener('keydown', (event) => {
  if (!event.isTrusted || !['1', '2'].includes(event.key)) return;
  picks.add(event.key);
  publish();
});
publish();
setInterval(publish, 30);
</script>`,
    );
    const won = { field: 'phase', op: 'eq', value: 'won' } as const;
    const request = f.input({
      assertions: [won],
      stopWhen: { all: [won] },
      actionRules: [
        { when: [{ field: 'picks', op: 'lte', value: 1 }], actionId: 'pick-first' },
      ],
      maxDurationSeconds: 30,
    });
    const stopped = await f.start(p, request);
    assert.equal(stopped.status, 'failed', stopped.error);
    assert.equal(stopped.inputActions, 2);
    assert.equal(stopped.lastObservedState?.picks, 1);
    const gap = stopped.ruleEffectGap;
    assert(gap);
    assert.equal(gap.sourceSha256, stopped.sourceSha256);
    assert.equal(gap.actionId, 'game:pick-first');
    assert(gap.observedInputActionIds.includes('game:pick-second'));
    assert(gap.unchangedMs >= 4000);
    assert.equal(stopped.actionCycle, undefined);
    const trace = JSON.parse(await readFile(join(f.folder(stopped), 'trace.json'), 'utf8'));
    assert(trace.some((entry: any) => entry.ruleEffectGap?.stateSha256 === gap.stateSha256));
    const clocks = trace
      .filter((entry: any) => entry.decision?.waitReason === 'waiting-for-effect')
      .map((entry: any) => entry.observation.runtimeDiagnostics?.gameDeclared.data?.clocks?.t);
    assert(clocks.every((clock: unknown) => typeof clock === 'number'));
    assert(new Set(clocks).size >= 2);
    assert.match(
      summarizeToolOutput(
        'run_browser_playtest',
        JSON.stringify({ ...stopped, runtimeSummary: playtestRuntimeSummary(stopped) }),
        true,
      ),
      /已确认输入 game:pick-first.*game:pick-second/u,
    );
    const shadowed = await f.start(p, {
      ...request,
      requestId: randomUUID(),
      waitForStageRule: true,
      actionRules: [
        { when: [{ field: 'phase', op: 'eq', value: 'draft' }], actionId: 'pick-first' },
        { when: [
          { field: 'phase', op: 'eq', value: 'draft' },
          { field: 'picks', op: 'eq', value: 1 },
        ], actionId: 'pick-second' },
      ],
    });
    assert.equal(shadowed.status, 'failed');
    assert.equal(shadowed.inputActions, 1);
    assert.equal(shadowed.lastObservedState?.picks, 1);
    assert.deepEqual(shadowed.ruleEffectGap?.shadowedRule, { ruleIndex: 1, actionId: 'game:pick-second' });
    assert.match(shadowed.error || '', /规则 1 的条件覆盖规则 2/u);
    assert.match(
      summarizeToolOutput('run_browser_playtest', JSON.stringify({
        ...shadowed, runtimeSummary: playtestRuntimeSummary(shadowed),
      }), true),
      /规则 1 遮蔽规则 2/u,
    );
    const fixed = await f.start(p, {
      ...request,
      requestId: randomUUID(),
      actionRules: [
        { when: [{ field: 'picks', op: 'eq', value: 0 }], actionId: 'pick-first' },
        { when: [{ field: 'picks', op: 'eq', value: 1 }], actionId: 'pick-second' },
      ],
    });
    assert.equal(fixed.status, 'passed', fixed.error);
    assert.equal(fixed.ruleEffectGap, undefined);
    assert.equal(fixed.inputActions, 2);
    assert.equal(f.decisions(), 0);
  },
);

test(
  'native browser stops a proven input cycle and reports a loaded image with no 2D draw in the final sample',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project();
    await writeFile(
      join(p.root, 'texture.png'),
      encodePng({ width: 1, height: 1, data: new Uint8Array([44, 65, 86, 255]) }),
    );
    await writeFile(
      join(p.root, 'index.html'),
      `<!doctype html><title>Rule loop fixture</title>
<canvas width="320" height="240"></canvas><script type="application/json" data-lightmao-playtest></script>
<script>
const loaded=new Image(); loaded.src='texture.png';
const context=document.querySelector('canvas').getContext('2d');
let picks=0;
function publish(){
  context.fillStyle=picks?'#c03050':'#203060'; context.fillRect(0,0,320,240);
  document.querySelector('[data-lightmao-playtest]').textContent=JSON.stringify({
    state:{phase:'draft',picks},actions:[{id:'toggle',label:'Toggle one card',key:'SPACE',holdMs:20}],
  });
}
addEventListener('keydown',(e)=>{if(e.isTrusted&&e.key===' '&&!e.repeat){picks=1-picks;publish()}});
publish();
</script>`,
    );
    const request = f.input({
      maxDurationSeconds: 30,
      actionRules: [{ when: [{ field: 'picks', op: 'lte', value: 1 }], actionId: 'toggle' }],
      stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'battle' }] },
      assertions: [{ field: 'phase', op: 'eq', value: 'battle' }],
    });
    const job = await f.start(p, request);
    assert.equal(job.status, 'failed');
    assert.match(job.error!, /循环周期 2 次输入/);
    assert.equal(job.limits?.maxSteps, undefined);
    assert.equal(job.inputActions, 6);
    assert.equal(job.stopEvidence, undefined);
    assert.deepEqual(job.requestIds, []);
    const cycle = job.actionCycle!;
    assert.deepEqual(
      [cycle.sourceSha256, cycle.period, cycle.repeats, cycle.firstInput, cycle.lastInput],
      [job.sourceSha256, 2, 3, 1, 6],
    );
    assert.equal(cycle.transitions.length, 6);
    assert(cycle.transitions.every((step) => step.actionId === 'game:toggle'));
    assert.equal(cycle.transitions[0].fromStateSha256, cycle.transitions[1].toStateSha256);
    assert.equal(cycle.transitions[0].toStateSha256, cycle.transitions[1].fromStateSha256);
    assert.notEqual(cycle.transitions[0].fromObservationId, cycle.transitions[0].toObservationId);
    const trace = JSON.parse(await readFile(join(f.folder(job), 'trace.json'), 'utf8'));
    assert.deepEqual(trace.find((row: any) => row.actionCycle).actionCycle, cycle);
    assert.equal(trace.filter((row: any) => row.executed === 'PRESS_KEY').length, 6);
    assert.equal((await f.start(p, request)).id, job.id);

    const runtimeSummary = playtestRuntimeSummary(job);
    const rendering = await f.service.renderingEvidence(f.owner, job.id);
    assert.equal(rendering.status, 'available');
    assert.deepEqual(runtimeSummary.imageDrawGap, {
      sourceSha256: job.sourceSha256,
      captureId: 'final',
      loadedImageCount: 1,
      paths: ['texture.png'],
      evidenceSha256: rendering.evidenceSha256,
      scope: 'sampled-browser-canvas-2d',
    });
    assert.equal(
      playtestRuntimeSummary({ ...job, sourceSha256: sha('another source') }).imageDrawGap,
      undefined,
    );
    const compact = summarizeToolOutput(
      'run_browser_playtest',
      JSON.stringify({ ...job, runtimeSummary }),
      true,
    );
    assert.match(compact, /循环回执.*game:toggle/u);
    assert.match(compact, /已加载 1 张图片.*drawImage 为零/u);
  },
);

test(
  'native browser stops at a living fifth-wave boss on the last allowed action, with immutable source-bound stage pixels',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project(),
      request = f.input({ stopWhen: { all }, maxSteps: 2 });
    const source = await readFile(join(p.root, 'index.html'));
    const job = await f.start(p, request);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 2);
    assert.equal(f.decisions(), 2);
    assert.equal(job.lastObservedState!.phase, 'boss');
    assert.equal(job.lastObservedState!.bossLayer, 3);
    assert.equal(job.completionReason, 'stop-when');
    assert.equal(job.stopEvidence!.satisfied, true);
    const saved = await checkEvidence(f, job, job.stopEvidence!.match);
    assert.equal(saved.state.bossLayer, 3);
    const stage = await f.service.stageCapture(f.owner, job.id);
    assert.equal(sha(stage.bytes), job.stopEvidence!.match.captureSha256);
    assert.equal(stage.mimeType, 'image/jpeg');
    assert.equal(
      (await f.service.capture(f.owner, job.id, stage.captureId)).metadata.phaseProvenance,
      'game-declared-untrusted',
    );
    assert.equal(playtestRuntimeSummary(job).completionReason, 'stop-when');
    const inspected: { id: string; bytes: Buffer; mime: string }[] = [];
    const tools = createPerceptionTools({
      references: {
        understandImage: async (
          _owner: string,
          _project: string,
          id: string,
          _source: string,
          bytes: Buffer,
          mime: string,
        ) => {
          inspected.push({ id, bytes, mime });
          return { status: 'synthetic-only', acceptance: false };
        },
      } as any,
      playtests: f.service,
      owner: f.owner,
      project: p.id,
      session: f.session,
      run: 'isolated-inspection',
      token: 'only-local-stub',
      allowed: ['inspect_playtest_capture'],
      runs: new Set(),
    });
    const inspect = tools.find((tool) => tool.name === 'inspect_playtest_capture')!;
    const result = await inspect.execute('stop-inspection', {
      playtestId: job.id,
      captureId: 'stop',
    });
    assert.equal(
      JSON.parse((result.content[0] as { text: string }).text).selectedCaptureId,
      stage.captureId,
    );
    await inspect.execute('final-inspection', { playtestId: job.id });
    assert.equal(inspected.length, 2);
    assert.equal(inspected[0].mime, 'image/jpeg');
    assert.equal(inspected[1].mime, 'image/png');
    assert.equal(sha(inspected[0].bytes), job.stopEvidence!.match.captureSha256);
    assert.equal(sha(inspected[1].bytes), job.screenshotSha256);
    assert.deepEqual(await readFile(join(p.root, 'index.html')), source);
    const bytes = JSON.stringify(f.service.get(f.owner, job.id));
    assert.equal((await f.start(p, request)).id, job.id);
    assert.equal(f.decisions(), 2);
    assert.equal(JSON.stringify(f.service.get(f.owner, job.id)), bytes);
    await assert.rejects(
      () =>
        f.start(p, { ...request, stopWhen: { all: [{ field: 'phase', op: 'eq', value: 'won' }] } }),
      /原记录保留/,
    );
    const originalRow = f.store.get<any>('playtest', job.id, f.owner)!;
    const other = job.captures!.find(
      (capture) => capture.observationId !== job.stopEvidence!.match.observationId,
    )!;
    f.store.put('playtest', f.owner, {
      ...originalRow,
      stopEvidence: {
        ...job.stopEvidence,
        match: {
          ...job.stopEvidence!.match,
          captureId: other.id,
          captureSha256: other.sha256,
        },
      },
    });
    await assert.rejects(() => f.service.stageCapture(f.owner, job.id), /观测或来源绑定/);
    f.store.put('playtest', f.owner, originalRow);
    await assert.rejects(() => f.service.stageCapture(randomUUID(), job.id), /不存在/);
    const path = join(f.folder(job), 'stop-match.json');
    const original = await readFile(path);
    await writeFile(path, Buffer.concat([original, Buffer.from(' ')]));
    await assert.rejects(() => f.service.stageCapture(f.owner, job.id), /哈希/);
    const rejected = await inspect.execute('tampered-stop', {
      playtestId: job.id,
      captureId: 'stop',
    });
    assert.equal((rejected.details as any).failed, true);
    assert.match(JSON.parse((rejected.content[0] as { text: string }).text).error, /哈希/);
    assert.equal(
      inspected.length,
      2,
      'No fallback image/model submission after failed stage attestation',
    );
  },
);

test(
  'native browser sampled hold leaves game time running; losing the boss condition fails while preserving the earlier stage screenshot',
  { skip: !darwin, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    for (const mode of ['stable', 'lost'] as const) {
      const p = await f.project(mode),
        before = f.decisions();
      const job = await f.start(
        p,
        f.input({
          stopWhen: { all, holdMs: 900 },
          captureTargets: [{ id: 'boss-later', all, afterMs: 600 }],
          maxSteps: 2,
        }),
      );
      assert.equal(job.inputActions, 2);
      assert.equal(f.decisions() - before, 2);
      const matched = await checkEvidence(f, job, job.stopEvidence!.match);
      assert.equal(matched.state.bossLayer, 3);
      assert(
        job.lastObservedState!.ticks! > matched.state.ticks,
        'Native page timers really advanced without further input',
      );
      assert(job.stopEvidence!.holdSamples >= 2);
      assert.equal(job.stopEvidence!.satisfied, mode === 'stable');
      assert.equal(job.status, mode === 'stable' ? 'passed' : 'failed', job.error);
      if (mode === 'stable') {
        assert(job.stopEvidence!.holdObservedMs >= 900);
        const later = await f.service.targetCapture(f.owner, job.id, 'boss-later');
        const proof = JSON.parse(
          await readFile(join(f.folder(job), later.evidence.evidenceRef), 'utf8'),
        );
        assert(proof.captureTarget.observedForMs >= 600);
        assert.notEqual(proof.captureTarget.firstObservationId, later.evidence.observationId);
        assert.notEqual(later.captureId, job.stopEvidence!.match.captureId);
      } else {
        await assert.rejects(
          f.service.targetCapture(f.owner, job.id, 'boss-later'),
          /没有已封存截图/,
        );
        assert.match(job.error!, /驻留观测中失效/);
        assert.equal(job.lastObservedState!.bossLayer, 0);
        assert.notEqual(job.stopEvidence!.match.captureSha256, job.screenshotSha256);
      }
      assert((await f.service.stageCapture(f.owner, job.id)).bytes.length > 100);
    }
    const p = await f.project('stable');
    const initial = await f.service.start(
      f.owner,
      p.id,
      f.session,
      f.input({ stopWhen: { all, holdMs: 5000 }, maxSteps: 2 }),
      'only-local-stub',
      async () => {},
    );
    let holding: PlaytestJob | undefined;
    for (let i = 0; i < 300; i++) {
      holding = f.service.get(f.owner, initial.id);
      if (holding.stopEvidence && holding.stopEvidence.holdSamples >= 2) break;
      await delay(10);
    }
    assert(holding?.stopEvidence);
    assert.equal(holding.stopEvidence.satisfied, false);
    f.service.stop(f.owner, initial.id);
    const cancelled = await f.service.wait(f.owner, initial.id);
    assert.equal(cancelled.status, 'interrupted');
    assert.equal(cancelled.stopEvidence!.satisfied, false);
  },
);

test(
  'native browser ever preserves the first real boss evidence beyond the capture window; default final still fails at bossLayer zero',
  { skip: !darwin, timeout: 35000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project('long');
    const job = await f.start(
      p,
      f.input({
        assertions: [
          { field: 'bossLayer', op: 'gte', value: 2, timing: 'ever' },
          { field: 'phase', op: 'eq', value: 'won' },
        ],
      }),
    );
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 24);
    assert.equal(job.lastObservedState!.bossLayer, 0);
    assert.equal(job.assertions[0].observed, 3);
    assert.equal(job.assertions[0].passed, true);
    assert.equal(job.assertions[1].timing, undefined);
    assert(job.captures!.length <= 16);
    const evidence = job.assertions[0].evidence!;
    assert.equal((await checkEvidence(f, job, evidence)).state.inputs, 2);
    assert(job.captures!.some((capture) => capture.id === evidence.captureId));
    const capture = await f.service.capture(f.owner, job.id, evidence.captureId!);
    assert.equal(capture.metadata.observationId, evidence.observationId);
    assert.equal(sha(capture.bytes), evidence.captureSha256);
    const normal = await f.project();
    const failed = await f.start(normal, f.input());
    assert.equal(failed.status, 'failed');
    assert.equal(failed.lastObservedState!.bossLayer, 0);
    assert.equal(failed.assertions[0].passed, false);
    assert.equal(failed.assertions[0].evidence, undefined);
    await assert.rejects(() => f.service.stageCapture(f.owner, failed.id), /没有已封存截图/);
  },
);

test(
  'native browser early model DONE never satisfies an unmatched stop and initial declaration cannot replace required actual input',
  { skip: !darwin, timeout: 25000 },
  async (t) => {
    const f = await fixture(t),
      p = await f.project();
    f.earlyDone();
    const job = await f.start(
      p,
      f.input({ stopWhen: { all }, assertions: [{ field: 'wave', op: 'gte', value: 0 }] }),
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.completionReason, 'model-done');
    assert.equal(job.stopEvidence, undefined);
    assert.equal(job.assertions[0].passed, true);
    assert.match(job.error!, /停点未满足/);
    const immediate = await f.start(
      p,
      f.input({
        stopWhen: { all: [{ field: 'wave', op: 'gte', value: 0 }] },
        assertions: [{ field: 'wave', op: 'gte', value: 0 }],
      }),
    );
    assert.equal(immediate.status, 'failed');
    assert.equal(immediate.inputActions, 0);
    assert.match(immediate.error!, /实际输入证据/);
  },
);

test('native Godot uses the same stop matcher and preserves the original visible stage JPEG; unsupported continuous hold sends nothing',
  { skip: !nativeGodot, timeout: 45000 },
  async (t) => {
    const f = await fixture(t, true),
      p = await f.projects.create(f.owner, {
        name: 'Disposable Godot phase fixture',
        description: '',
        engine: 'Godot',
      });
    await writeFile(
      join(p.root, 'project.godot'),
      '[application]\nconfig/name="Native stage fixture"\nrun/main_scene="res://main.tscn"\n[display]\nwindow/size/viewport_width=320\nwindow/size/viewport_height=240\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    );
    await writeFile(
      join(p.root, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="StageFixture" type="Node2D"]\nscript = ExtResource("1")\n',
    );
    await writeFile(
      join(p.root, 'main.gd'),
      `extends Node2D\nvar inputs := 0\nfunc _input(event):\n\tif event is InputEventKey and event.pressed and not event.echo and event.keycode == KEY_SPACE:\n\t\tinputs += 1\n\t\tqueue_redraw()\nfunc lightmao_observe():\n\treturn {"inputs": inputs, "phase": "won" if inputs >= 4 else "boss" if inputs >= 2 else "battle", "wave":5 if inputs>=2 else 4, "bossLayer":3 if inputs==2 else 2 if inputs==3 else 0}\nfunc lightmao_actions():\n\treturn [{"id":"advance", "label":"Advance with actual space input", "key":"SPACE", "frames":1}]\nfunc _draw():\n\tdraw_rect(Rect2(0,0,320,240), Color(0.8,0.1,0.2) if inputs>=2 else Color(0.1,0.2,0.5))\n`,
    );
    const grant = await f.engines.prepare(f.owner, p.id);
    await f.engines.confirm(f.owner, p.id, grant.grantId);
    const source = await readFile(join(p.root, 'main.gd'));
    const runId = randomUUID(), contractText = JSON.stringify({ entry: 'main.tscn',
      observedFacts: ['Explicit free Godot execution boundary fixture.'] });
    await mkdir(join(p.root, 'docs'));
    await writeFile(join(p.root, 'docs/game-contract.json'), contractText);
    let goal = f.workflows.create(f.owner, f.session, p.id,
      '验证原生Godot执行来源，完整原片玩法和音画同步尚未验证。', 'ark', { evidencePolicy: 'playtest' });
    goal = f.store.put('agent-goal', f.owner, { ...goal, currentRunId: runId });
    f.store.put('run', f.owner, { id: runId, goalId: goal.id, projectId: p.id, sessionId: f.session,
      status: 'running', workMode: 'goal', mode: 'ark', prompt: goal.objective, text: '',
      startedAt: new Date().toISOString(), referenceIds: [] });
    const executionContext = f.gamePlaytestExecutionContext({
      store: f.store, owner: f.owner, projectId: p.id, sessionId: f.session, runId, goalId: goal.id,
      backend: 'explicit-unbilled-native-backend', hostRuntimeVersion: sha('explicit-fixture-host-runtime'),
      readProject: () => f.projects.requireAccess(p.id, f.owner, false, p.root),
      readBootstrap: async () => ({ model: { modelId: 'explicit-fixture' }, plugins: [], skills: [] } as any),
      readContract: () => f.executor.file<string>(p.root, false, 'read_file', { path: 'docs/game-contract.json' }),
    });
    const before = f.store.list('playtest').length;
    const after: PlaytestCondition[] = [
      { field: 'phase', op: 'eq', value: 'battle' },
      { field: 'inputs', op: 'eq', value: 1 },
    ];
    const input = {
      ...base,
      requestId: randomUUID(),
      stopWhen: { all, after, holdMs: 200 },
      visible: true,
    };
    await assert.rejects(
      () =>
        f.service.startGodot(f.owner, p.id, f.session, input, 'only-local-stub', async () => {}),
      /不能把墙钟等待/,
    );
    assert.equal(f.store.list('playtest').length, before);
    assert.equal(f.decisions(), 0);
    const initial = await f.service.startGodot(
      f.owner,
      p.id,
      f.session,
      {
        ...input,
        stopWhen: { all, after, holdMs: 0 },
        assertions: [{ field: 'bossLayer', op: 'gte', value: 2, timing: 'ever' }],
        maxSteps: 2,
      },
      'only-local-stub',
      async () => {},
      runId,
      undefined,
      executionContext,
    );
    const job = await f.service.wait(f.owner, initial.id);
    assert.equal(job.status, 'passed', job.error);
    assert.equal(job.inputActions, 2);
    assert.equal(f.decisions(), 2);
    assert.equal(job.lastObservedState!.bossLayer, 3);
    assert.equal(job.completionReason, 'stop-when');
    assert.equal((await checkEvidence(f, job, job.stopAfterEvidence!)).state.inputs, 1);
    assert.notEqual(job.stopAfterEvidence!.observationId, job.stopEvidence!.match.observationId);
    assert.equal((await checkEvidence(f, job, job.assertions[0].evidence!)).state.inputs, 2);
    const stage = await f.service.stageCapture(f.owner, job.id);
    assert.equal(stage.mimeType, 'image/jpeg');
    assert.equal(stage.captureId, 'capture-2');
    assert.equal(stage.bytes.subarray(0, 3).toString('hex'), 'ffd8ff');
    const capture = job.captures!.find(c => c.id === stage.captureId)!;
    assert.equal(capture.observationId, job.stopEvidence!.match.observationId);
    assert.equal(capture.nativeFrame!.provenance, 'original-avi-jpeg');
    assert.equal(sha(stage.bytes), job.stopEvidence!.match.captureSha256);
    assert.deepEqual(await readFile(join(p.root, 'main.gd')), source);
    assert.equal(job.executionBoundary?.status, 'stable', JSON.stringify(job.executionBoundary));
    const pages: any[] = [];
    let offset: number | null = 0, snapshot: string | undefined, originalText = '';
    while (offset !== null) {
      const page = await f.service.originalExecutionBoundary(f.owner, job.id, offset, snapshot);
      assert('text' in page);
      pages.push(page); originalText += page.text; offset = page.nextOffset!; snapshot = page.snapshot;
    }
    await writeFile(join(f.root, 'godot-execution-boundary-capture.json'), JSON.stringify({
      runtime: f.runtime, owner: f.owner, projectId: p.id, sessionId: f.session, runId, job,
      pages, original: JSON.parse(originalText), normativeBefore: f.store.list('goal-contract', f.owner),
      implementationBefore: f.implementationBefore, fixtureAuthored: true, paidCalls: 0,
      grantsAcceptance: false, wholeGameVerified: false,
    }, null, 2), { flag: 'wx', mode: 0o600 });
  },
);
