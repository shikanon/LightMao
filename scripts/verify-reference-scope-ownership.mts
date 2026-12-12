// Native host, file-worker, persistence and owner-scoped assessment GETs.
// No model generates game code here; these fixtures cannot prove game fidelity.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, realpath, writeFile, unlink } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { encodePng } from '../packages/shared/rgba-png.ts';
import { visualCriteria } from '../packages/shared/perception.ts';

const [runtime = 'source', scenario = 'ref-a'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['ref-a', 'ref-b', 'stale', 'foreign', 'reference-race', 'nested-web', 'nested-ts',
  'nested-godot', 'global-owner', 'engine-owner', 'unknown-owner', 'duplicate-owner',
  'legacy'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..'), sha = (v: string | Uint8Array) =>
  createHash('sha256').update(v).digest('hex');
const root = await realpath(await newVerificationRun('reference-scope-ownership'));
let facadePath: string | undefined, facadeReceipt: any;
const source = async (path: string) => import(pathToFileURL(join(workspace, path)).href);
let modules: any;
if (runtime === 'dist') {
  // Append exports to an EXACT copy of the shipped server. No implementation
  // bytes are transformed. Keep the prefix and appended text for independent audit.
  const original = await readFile(join(workspace, 'dist/agent/server.js'));
  const exports = '\nexport { Store, ProjectService, IsolatedExecutor, GroundTruthService, ' +
    'CollaborationService, ToolContextArchive, GameCollaborationOrchestrator, ' +
    'loadRemainingGameEvidence, parseFrozenGameContract, createProjectTools };\n';
  facadePath = join(workspace, 'dist/agent/native-verification-' + randomUUID() + '.mjs');
  const bytes = Buffer.concat([original, Buffer.from(exports)]);
  await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
  await writeFile(join(root, 'server-export-adapter.mjs'), bytes, { flag: 'wx', mode: 0o600 });
  facadeReceipt = { originalSha256: sha(original), originalBytes: original.length,
    appendedExports: exports, copiedSha256: sha(bytes), copy: join(root, 'server-export-adapter.mjs') };
  modules = await import(pathToFileURL(facadePath).href);
} else {
  modules = Object.assign({},
    await source('packages/shared/store.ts'), await source('apps/agent/projects.ts'),
    await source('apps/agent/isolation.ts'), await source('apps/agent/ground-truth.ts'),
    await source('apps/agent/collaboration.ts'), await source('apps/agent/tool-context.ts'),
    await source('apps/agent/game-collaboration-orchestrator.ts'),
    await source('apps/agent/remaining-game-evidence.ts'), await source('apps/agent/sandbox.ts'));
}
const store = new modules.Store(join(root, 'records.sqlite')), executor = new modules.IsolatedExecutor(root),
  projects = new modules.ProjectService(store, root), groundTruth = new modules.GroundTruthService(store, root);
const owner = 'native-owner', session = randomUUID(), http: any[] = [], starts: any[] = [], events: any[] = [];
const jobs = new Map<string, any>(), observations: any[] = [];
let collaboration: any, failure: string | undefined, stages: any = {};
const upstream = createServer(async (req, res) => {
  const id = req.url?.split('/').at(-1), job = id && jobs.get(id);
  const allowed = req.method === 'GET' && req.headers.authorization === 'Bearer local-evidence-fixture' && job;
  const body = allowed ? JSON.stringify(job) : '{}', status = allowed ? 200 : 404;
  http.push({ method: req.method, url: req.url, status, body, sha256: sha(body) });
  res.writeHead(status, { 'content-type': 'application/json' }); res.end(body);
});
const wait = async (predicate: () => boolean) => {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(10); }
  throw Error('Native workers did not reach their boundary');
};
try {
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done));
  assert((await executor.ready()).available);
  const engine = scenario === 'nested-godot' || scenario === 'engine-owner' ? 'godot' : 'web';
  const project = await projects.create(owner, { name: 'Unbilled reference and owner boundary',
    engine: engine === 'godot' ? 'Godot' : 'Web', description: '' });
  const at = new Date().toISOString(), refs = ['a', 'b'].map((label, index) => {
    const bytes = encodePng({ width: 1, height: 1, data: new Uint8Array([20 + index * 40, 10, 60, 255]) });
    return { id: randomUUID(), projectId: project.id, name: 'Isolated source ' + label, mime: 'video/mp4',
      bytes: 128, status: 'ready', createdAt: at, sha256: sha('original-video-' + label),
      frames: [{ id: 'frame-' + label, seconds: 0, bytes: bytes.length, sha256: sha(bytes) }], audios: [] };
  });
  refs.forEach(ref => store.put('reference-media', owner, ref));
  const goal = { id: randomUUID(), projectId: project.id, sessionId: session,
    objective: '基于两个录屏复刻完整游戏，包含角色素材、战斗、音频和真实试玩。',
    provider: 'demo', status: 'active', contractHash: sha('canonical-native-goal'), visualMinScore: 85,
    evidencePolicy: 'playtest', maxRounds: 12, rounds: 7, noProgressRounds: 0,
    revision: 1, createdAt: at, updatedAt: at, evidence: [], currentRunId: 'native-parent' };
  const parent = { id: goal.currentRunId, projectId: project.id, sessionId: session,
    goalId: goal.id, status: 'running', mode: 'demo', workMode: 'goal', prompt: goal.objective,
    referenceIds: refs.map(r => r.id), text: '', startedAt: at };
  store.put('agent-goal', owner, goal); store.put('run', owner, parent);
  const ext = scenario === 'nested-ts' ? 'ts' : engine === 'godot' ? 'gd' : 'js';
  const modulePaths = ['legacy', 'ref-a', 'ref-b', 'stale', 'foreign', 'reference-race'].includes(scenario)
    ? ['gameplay/engine.js', 'runtime/render.js']
    : [`gameplay/index.${ext}`, `runtime/boot.${ext}`];
  const entry = engine === 'godot' ? 'project.godot' : 'index.html';
  const contract: any = { version: 1, references: refs.map(r => r.id), entry,
    observedFacts: [{ fact: 'This is a host fixture; no gameplay or reference fidelity verified.', source: refs[0].id }],
    modules: {
      gameplay: { path: modulePaths[0], owner: 'role:gameplay', api: ['createState'] },
      rendering: { path: modulePaths[1], owner: 'framework', api: ['render'] },
      main: { owner: 'main', paths: engine === 'godot' ? [entry, 'main.tscn', 'scripts/main.gd'] : [entry, 'main.js'] },
    } };
  if (scenario === 'global-owner') contract.modules.gameplay.path = entry;
  if (scenario === 'engine-owner') {
    contract.entry = 'scenes/entry.tscn';
    contract.modules.rendering.path = 'project.godot';
  }
  if (scenario === 'unknown-owner') contract.modules.gameplay.owner = 'foreign-role';
  if (scenario === 'duplicate-owner') contract.modules.rendering.path = modulePaths[0];
  if (scenario === 'legacy') contract.modules = {
    [modulePaths[0]]: ['createState'], [modulePaths[1]]: ['render'], 'main.js': ['boot'] };
  const archive = new modules.ToolContextArchive(store), tools = modules.createProjectTools(project.root, ['write_file'], executor);
  const contractTool = tools.find((t: any) => t.name === 'write_file'), content = JSON.stringify(contract, null, 2);
  const args = { path: 'docs/game-contract.json', content }, call = { id: 'native-contract', name: 'write_file', arguments: args };
  const result = await contractTool.execute(call.id, args, new AbortController().signal);
  archive.save({ ownerId: owner, projectId: project.id, sessionId: session, runId: parent.id },
    call, result, false, at);
  collaboration = new modules.CollaborationService({ store, dataDir: root, executor, projects, groundTruth,
    runChild: async (ctx: any) => {
      starts.push({ taskId: ctx.task.id, window: ctx.task.window, roleId: ctx.task.role.id,
        writePaths: ctx.task.writePaths, sourceSha256: ctx.task.baseSha256, objective: ctx.task.objective });
      await new Promise<void>((_, reject) => {
        const abort = () => reject(Error('Local fixture shutdown'));
        ctx.signal.addEventListener('abort', abort, { once: true }); if (ctx.signal.aborted) abort();
      });
      return { summary: 'No acceptance', turns: 0 };
    } });
  const input = { owner, token: 'fixture', project: project.id, parentRun: parent.id, session,
    goalId: goal.id, objective: goal.objective, mode: 'demo', engine,
    referenceIds: refs.map(r => r.id), authorized: true };
  const options = { store, dataDir: root, executor, projects, collaboration,
    report: (name: string, data: any) => events.push({ name, data }) };
  const orchestrator = new modules.GameCollaborationOrchestrator(options);
  stages = { goal, parent, refs, contract, input, initial: await orchestrator.ensure(input) };
  const ownershipCase = !['ref-a', 'ref-b', 'stale', 'foreign', 'reference-race'].includes(scenario);
  if (ownershipCase) {
    const prohibited = ['global-owner', 'engine-owner', 'unknown-owner', 'duplicate-owner'].includes(scenario);
    const tasks = collaboration.tasks(owner, session);
    stages.tasks = structuredClone(tasks);
    if (prohibited) {
      assert.equal(stages.initial.status, 'waiting_contract', JSON.stringify(stages.initial));
      assert(stages.initial.contractValidation?.issues.length > 0);
      assert.equal(tasks.length, 0);
    } else {
      assert.equal(stages.initial.status, 'started', stages.initial.reason);
      assert.deepEqual(tasks.map((t: any) => t.role.id).sort(), ['assets', 'framework', 'gameplay']);
      for (const [i, roleId] of ['gameplay', 'framework'].entries())
        assert.deepEqual(tasks.find((t: any) => t.role.id === roleId).writePaths, [modulePaths[i]]);
      assert(stages.initial.mainWriteScope.mainPaths.includes(entry));
      assert(!stages.initial.mainWriteScope.mainPaths.includes(modulePaths[0]));
      assert(!stages.initial.mainWriteScope.mainPaths.includes(modulePaths[1]));
      await wait(() => starts.length === 2);
    }
  } else {
    assert.equal(stages.initial.status, 'started', stages.initial.reason);
    await wait(() => starts.length === 2);
    // Explicit known host cancellation, queued first; user cancellation is never overridden.
    const originals = collaboration.tasks(owner, session);
    for (const t of originals.toSorted((a: any, b: any) => Number(a.status !== 'queued') - Number(b.status !== 'queued')))
      await collaboration.cancel(owner, project.id, t.id, { origin: 'host',
        code: 'UNBILLED_PHASE_SETTLED', reason: 'Known fixture phase boundary' });
    stages.originalTasks = structuredClone(collaboration.tasks(owner, session));
    const snapshot = await executor.file(project.root, false, 'fingerprint_project', {});
    const actual = encodePng({ width: 1, height: 1, data: new Uint8Array([190, 10, 20, 255]) });
    const playtest = { id: randomUUID(), projectId: project.id, sessionId: session, runId: parent.id,
      requestId: 'local-playtest', sourceSha256: snapshot.sha256, status: 'failed',
      startedAt: at, endedAt: at, steps: 1, inputActions: 1,
      assertions: [{ field: 'phase', op: 'eq', value: 'won', passed: false, observed: 'unknown' }],
      screenshotSha256: sha(actual), finalCaptureSeconds: 2, captures: [] };
    store.put('playtest', owner, playtest);
    // Both sources have actual loader bindings in ref-b; ref-a leaves B unassessed.
    for (const ref of refs.slice(0, scenario === 'ref-b' ? 2 : 1)) {
      const imageProvenance = [
        { id: 'reference-' + ref.frames[0].id, seconds: 0, bytes: ref.frames[0].bytes, sha256: ref.frames[0].sha256 },
        { id: 'actual-final', seconds: 2, bytes: actual.length, sha256: sha(actual) },
      ].map(({ id, seconds, bytes, sha256 }) => ({
        id, seconds, version: 'perception-image-transport-v1',
        original: { bytes, sha256, mime: 'image/png' }, encoded: { bytes, sha256, mime: 'image/png' },
        method: 'original', alpha: 'unchanged' }));
      const assessmentId = 'visual:game-visual-v3:' + sha(ref.sha256 + ':' + snapshot.sha256 + ':' + playtest.id);
      const job = { id: randomUUID(), requestId: assessmentId, projectId: project.id, sessionId: session,
        runId: parent.id, purpose: 'score', status: 'completed', model: 'local-vision-fixture',
        createdAt: at, updatedAt: at, sourceVersion: snapshot.sha256, referenceVersion: ref.sha256,
        outputSha256: sha('original-response-' + ref.id), inputSha256: sha('local-input-' + ref.id),
        visualScore: 40, rubricVersion: 'game-visual-v2',
        inputManifest: imageProvenance.map(p => ({ id: p.id, kind: 'image', ...p.encoded, seconds: p.seconds })),
        result: { summary: 'No game fidelity claim', unknowns: [], observations: [],
          scores: visualCriteria.map(c => ({ criterion: c.id, score: 40, evidenceIds: ['actual-final'],
            reason: 'Visible fixture work is below the threshold.' })) } };
      const assessment = { id: assessmentId, jobId: job.id, projectId: project.id, referenceId: ref.id,
        playtestId: playtest.id, sourceSha256: snapshot.sha256, referenceSha256: ref.sha256,
        coverage: imageProvenance.map(({ id, seconds }) => ({ id, seconds })),
        imageProvenance, samplingVersion: 'game-visual-v3',
        createdAt: ref.id === refs[1].id ? new Date(Date.parse(at) + 1000).toISOString() : at };
      store.put('visual-assessment', owner, assessment);
      store.put('visual-assessment-intent', owner, { ...assessment, sessionId: session });
      jobs.set(job.id, job);
    }
    if (scenario === 'stale') jobs.forEach(job => job.sourceVersion = sha('stale-source'));
    if (scenario === 'foreign') jobs.forEach(job => job.sessionId = 'foreign-session');
    const base = 'http://127.0.0.1:' + (upstream.address() as { port: number }).port;
    const load = async (_: any, g: any, currentSourceSha256: string) => {
      const e = await modules.loadRemainingGameEvidence({ store, owner, goal: g, projectId: project.id,
        sessionId: session, currentSourceSha256, referenceSources: refs.map(({ id, sha256 }) => ({ id, sha256 })),
        getPerception: async (id: string) => {
          const r = await fetch(base + '/api/perception/' + id, { redirect: 'error',
            headers: { authorization: 'Bearer local-evidence-fixture' } });
          assert(r.ok); return r.json();
        } });
      observations.push(e ?? null); return e;
    };
    const reviewContract = async (ctx: any) => {
      if (scenario === 'reference-race')
        store.put('reference-media', owner, { ...refs[0], sha256: sha('changed-after-load') });
      return { status: 'approved', goalId: ctx.goal.id, goalContractHash: ctx.goal.contractHash,
        contractSha256: ctx.contract.sha256, reviewId: sha('local-review'), reason: 'Unbilled review fixture',
        evidenceSha256: sha('review-evidence'), requestSha256: sha('review-input'), responseSha256: sha('review-response'),
        decision: { decision: 'approve', summary: 'Consistent local fixture', contradictions: [], unknowns: [],
          understanding: [{ fact: 'Preserve the canonical user goal.', classification: 'constraint', critical: true,
            sourceRefs: [{ kind: 'goal', id: ctx.goal.id, sha256: ctx.goal.contractHash }] }],
          sourceRefs: [{ kind: 'goal', id: ctx.goal.id, sha256: ctx.goal.contractHash },
            { kind: 'contract', id: ctx.contract.path, sha256: ctx.contract.sha256 }] } };
    };
    const remaining = new modules.GameCollaborationOrchestrator({ ...options,
      reviewContract, remainingEvidence: load });
    stages.remaining = await remaining.ensure(input);
    stages.source = snapshot;
    stages.tasks = structuredClone(collaboration.tasks(owner, session));
    if (['stale', 'foreign', 'reference-race'].includes(scenario)) {
      assert.notEqual(stages.remaining.status, 'started', JSON.stringify(stages.remaining));
      assert.equal(stages.tasks.length, originals.length);
      assert.equal(store.list('game-collaboration-remaining-dispatch', owner).length, 0);
    } else {
      assert.equal(stages.remaining.status, 'started', JSON.stringify(stages.remaining));
      const selected = scenario === 'ref-a' ? refs[0] : refs[1];
      assert.deepEqual(observations[0].referenceSources, [{ id: selected.id, sha256: selected.sha256 }]);
      assert.deepEqual(stages.remaining.remainingWork.referenceScope, {
        assessedSources: [{ id: selected.id, sha256: selected.sha256 }],
        pendingAssessmentReferenceIds: refs.filter(r => r.id !== selected.id).map(r => r.id).sort(),
        status: 'subset', grantsCompletion: false,
      });
      const intent = store.list('game-collaboration-remaining-dispatch', owner)[0];
      assert.deepEqual(intent.referenceScope, stages.remaining.remainingWork.referenceScope);
      const fresh = stages.tasks.filter((t: any) => t.window === 2);
      assert.equal(fresh.length, 3);
      assert(fresh.every((t: any) => t.objective.includes(selected.id) && t.objective.includes(selected.sha256)));
      assert(fresh.every((t: any) => t.sourceBinding.sourceSha256 === snapshot.sha256));
      await wait(() => starts.filter(s => s.window === 2).length === 2);
    }
  }
} catch (e) { failure = e instanceof Error ? e.stack : String(e); }
finally {
  const rows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  const originals = await Promise.all([
    'scripts/verify-reference-scope-ownership.mts', 'apps/agent/game-collaboration-orchestrator.ts',
    'apps/agent/remaining-game-evidence.ts', 'apps/agent/game-contract-format.ts',
    'apps/agent/game-assessment-reference-scope.ts',
    ...(runtime === 'dist' ? ['dist/agent/server.js'] : []),
  ].map(async path => ({ path, sha256: sha(await readFile(join(workspace, path))) })));
  const e = { protocol: 'native-reference-scope-ownership-v1', runtime, scenario, root, stages,
    rows, http, observations, starts, events, facadeReceipt, originals, passed: !failure, failure,
    childModelStub: true, assessmentFixture: true, realProviderCalls: 0, evaluatedCaseWrites: 0,
    fullGoalComplete: false };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(e, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ evidence: path, sha256: sha(bytes), passed: !failure, runtime, scenario,
    failure: failure?.split('\n').slice(0, 4).join('\n') }));
  await collaboration?.close(); await groundTruth.close(); await executor.close(); store.close();
  upstream.closeAllConnections(); await new Promise<void>(done => upstream.close(() => done()));
  if (facadePath) await unlink(facadePath);
}
if (failure) process.exitCode = 1;
