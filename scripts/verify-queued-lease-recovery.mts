// Native two-seat queue and actual heartbeat; only local child stubs are used.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';
const runtime = process.argv[2] || 'source';
assert(['source', 'dist'].includes(runtime));
const workspace = resolve(import.meta.dirname, '..');
const load = (file: string) => import(pathToFileURL(join(workspace,
  runtime === 'source' ? file.replace(/\.js$/, '.ts') : 'dist/' + file.replace(/^apps\//, ''))).href);
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const root = await realpath(await newVerificationRun('queued-lease-recovery'));
const local = runtime === 'dist'
  ? await (await load('apps/agent/server.js')).createLocalAgent({
    dataDir: root, apiUrl: 'http://127.0.0.1:9', tickMs: 3600000 }) : undefined;
const { CollaborationService } = runtime === 'source'
  ? await load('apps/agent/collaboration.js') : { CollaborationService: local.collaboration.constructor };
const source = (file: string) => import(pathToFileURL(join(workspace, file.replace(/\.js$/, '.ts'))).href);
const { ProjectService } = await source('apps/agent/projects.js');
const { IsolatedExecutor } = await source('apps/agent/isolation.js');
const { GroundTruthService } = await source('apps/agent/ground-truth.js');
const { captureEngineSnapshot } = await source('apps/agent/engine-files.js');
const hosted = local?.collaboration.options;
const store = local?.store || new Store(join(root, 'local.sqlite')),
  projects = hosted?.projects || new ProjectService(store, root),
  executor = hosted?.executor || new IsolatedExecutor(root),
  groundTruth = hosted?.groundTruth || new GroundTruthService(store, root);
const owner = randomUUID(), sessionId = randomUUID(), starts: any[] = [], reports: any[] = [], stages: any[] = [];
let service: any, taskId = '', projectId = '', failure: string | undefined;
let twoStarted!: () => void, queuedFinished!: () => void;
const ready = new Promise<void>(done => twoStarted = done),
  finished = new Promise<void>(done => queuedFinished = done);
const options = { store, projects, executor, groundTruth, dataDir: root,
  reconcileRecovery: async () => ({ canResume: true }),
  report: (parent: string, actor: string, type: string, data: any) => {
    reports.push({ parent, actor, type, data });
    if (type === 'subagent.finished' && data.id === taskId) queuedFinished();
  },
  runChild: async (ctx: any) => {
    starts.push({ taskId: ctx.task.id, attemptId: ctx.task.runtimeAttempt.id });
    if (ctx.task.role.id !== 'three') {
      if (starts.length === 2) twoStarted();
      await new Promise<void>((_, reject) => {
        const abort = () => reject(Error('Isolated blocker stopped'));
        ctx.signal.addEventListener('abort', abort, { once: true });
        if (ctx.signal.aborted) abort();
      });
    } else {
      await ctx.assertLive();
      await executor.file(ctx.project.root, true, 'write_file',
        { path: 'pending.js', content: 'export const firstStart = true;\n' }, ctx.signal);
      await ctx.saveTranscript([{ role: 'user', content: 'Original queued assignment', timestamp: 1 }],
        1, 'request_boundary');
      return { summary: 'Original first start; Main review remains pending.', turns: 1 };
    }
    throw Error('Unreachable blocker result');
  },
};
try {
  assert((await executor.ready()).available);
  const project = await projects.create(owner, { name: 'Original queued lease', engine: 'Web', description: '' });
  projectId = project.id;
  await mkdir(join(project.root, 'docs'));
  const contract = '{"version":1,"entry":"index.html"}\n';
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const at = new Date().toISOString(), parent = { id: randomUUID(), projectId, sessionId, status: 'running',
    mode: 'demo', workMode: 'goal', prompt: 'Full original game obligations', text: '', startedAt: at },
    goal = { id: randomUUID(), projectId, sessionId, status: 'active', objective: parent.prompt,
      provider: 'demo', evidencePolicy: 'artifact', contractHash: sha('original goal'), currentRunId: parent.id,
      rounds: 1, maxRounds: 20, noProgressRounds: 0, revision: 1, evidence: [], createdAt: at, updatedAt: at };
  store.put('run', owner, { ...parent, goalId: goal.id }); store.put('agent-goal', owner, goal);
  if (local) {
    service = local.collaboration;
    Object.assign(service.options, { runChild: options.runChild, report: options.report,
      reconcileRecovery: options.reconcileRecovery });
  } else service = new CollaborationService(options);
  service.setPlan(owner, sessionId, projectId, { objective: goal.objective,
    milestones: ['Original Main verification'], roles: [
      ...['one', 'two'].map(id => ({ id, name: id, kind: 'reviewer', writePaths: [] })),
      { id: 'three', name: 'Original pending responsibility', kind: 'implementer',
        capabilities: ['project'], writePaths: ['pending.js'] },
    ] });
  const orchestrationId = sha(randomUUID()), baselineRoot = join(root, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  const baseline = await captureEngineSnapshot(executor, project.root, baselineRoot, 20000, new AbortController().signal, 'web');
  const dispatch = { orchestrationId, baselineRoot, sourceBinding: {
    sourceSha256: baseline.sha256, contractPath: 'docs/game-contract.json', contractSha256: sha(contract) } };
  for (const roleId of ['one', 'two'])
    await service.delegate(owner, 'unbilled', sessionId, projectId, parent.id, 'demo',
      { roleId, objective: 'Original occupied seat', acceptance: 'No acceptance', writePaths: [] }, undefined, dispatch);
  await ready;
  const queued = await service.delegate(owner, 'unbilled', sessionId, projectId, parent.id, 'demo',
    { roleId: 'three', objective: 'Original pending module', acceptance: 'Main verification', writePaths: ['pending.js'] },
    undefined, dispatch);
  taskId = queued.id;
  const snapshot = (stage: string) => stages.push({ stage, at: new Date().toISOString(),
    task: structuredClone(service.get(owner, projectId, taskId)),
    observation: service.observation(owner, projectId, taskId),
    leases: store.list('shared-lease', owner), starts: structuredClone(starts),
    cancellations: store.list('subagent-cancellation', owner) });
  snapshot('queued-with-two-native-workers');
  assert.equal(queued.status, 'queued'); assert.equal(queued.runtimeAttempt, undefined);
  for (const ref of queued.leases) {
    const lease = store.get<any>('shared-lease', ref.id, owner)!;
    // Isolated expiry fault; production renew/assert and the 20s heartbeat are unchanged.
    store.put('shared-lease', owner, { ...lease, expiresAt: new Date(Date.now() - 1).toISOString() });
  }
  snapshot('persisted-lease-expired');
  let timeout: NodeJS.Timeout | undefined;
  try {
    await Promise.race([finished, new Promise((_, reject) => timeout = setTimeout(
      () => reject(Error('Native queued heartbeat did not finish')), 25000))]);
  } finally { clearTimeout(timeout); }
  snapshot('native-heartbeat-detached');
  const interrupted = service.get(owner, projectId, taskId);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.cancellation.origin, 'host');
  assert.equal(interrupted.cancellation.code, 'LEASE_FENCED');
  assert.equal(service.observation(owner, projectId, taskId).activity.workerAttached, false);
  assert.equal(service.observation(owner, projectId, taskId).settlement.settled, false);
  assert.equal(starts.filter(s => s.taskId === taskId).length, 0);
  const originalStop = structuredClone(store.get('subagent-cancellation', taskId, owner));
  await service.close();
  service = new CollaborationService(options);
  const resumed = await service.resume(owner, 'unbilled', sessionId, projectId, parent.id, 'demo', taskId);
  assert.equal(resumed.id, taskId);
  const reported = await service.wait(owner, projectId, taskId, 25);
  snapshot('same-task-first-start');
  assert.equal(reported.status, 'reported', reported.summary);
  assert.equal(reported.runtimeAttempt.number, 1);
  assert.equal(starts.filter(s => s.taskId === taskId).length, 1);
  assert.deepEqual(store.get('subagent-cancellation', taskId, owner), originalStop);
  assert.equal(await readFile(join(root, 'collaboration', owner, taskId, 'project', 'pending.js'), 'utf8'),
    'export const firstStart = true;\n');
  await assert.rejects(service.resume(owner, 'unbilled', sessionId, projectId, parent.id, 'demo', taskId));
  assert.equal(starts.filter(s => s.taskId === taskId).length, 1);
} catch (e) { failure = e instanceof Error ? e.stack : String(e); }
const rows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), originals = [];
for (const path of ['scripts/verify-queued-lease-recovery.mts', 'apps/agent/collaboration.ts', 'apps/agent/resource-leases.ts',
  'apps/agent/subagent-recovery.ts', ...(runtime === 'dist' ? ['dist/agent/server.js'] : [])])
  originals.push({ path, sha256: sha(await readFile(join(workspace, path))) });
const path = join(root, 'evidence.private.json'), bytes = JSON.stringify({
  protocol: 'native-queued-lease-recovery-v1', runtime, root, owner, sessionId, projectId, taskId,
  stages, starts, reports, rows, originals, passed: !failure, failure, fixtureAuthored: true,
  childModelStub: true, realProviderCalls: 0, evaluatedCaseWrites: 0, fullGoalComplete: false,
}, null, 2) + '\n';
await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
await service?.close();
if (local) await local.app.close();
else { await groundTruth.close(); await executor.close(); store.close(); }
console.log(JSON.stringify({ evidence: path, sha256: sha(bytes), runtime, passed: !failure, failure }));
if (failure) process.exitCode = 1;
