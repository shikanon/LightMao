// Current source/dist native service against a private copy of a genuine
// pre-receipt SDK merge. Never edits or resumes the original capture.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { newVerificationRun } from './verification-output.mjs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store } from '../packages/shared/store.ts';
import { snapshotEngineProject } from '../apps/agent/engine-snapshot.ts';
import { readIntegratedDelivery, readConsumedDependencies } from '../apps/agent/subagent-dependency-delivery.ts';

const [runtime = 'source', scenario = 'valid'] = process.argv.slice(2);
assert(['source', 'dist'].includes(runtime));
assert(['valid', 'main-change', 'branch-change', 'rollback', 'missing-attempt',
  'missing-submission', 'checkpoint-race', 'task-race', 'goal-change'].includes(scenario));
const workspace = resolve(import.meta.dirname, '..');
const root = await realpath(await newVerificationRun('legacy-integration'));
const sha = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const hash = (v: unknown) => sha(JSON.stringify(v));
const capturePath = '/private/tmp/lm-source-integration-native-mL0st4/native-evidence.private.json';
const publishedAuditPath = 'docs/subagent-source-integration-stage-audit-20261115.json';
const auditBytes = await readFile(join(workspace, publishedAuditPath));
const originalBytes = await readFile(capturePath), e = JSON.parse(originalBytes.toString());
const published = JSON.parse(auditBytes.toString()).cases.find((c: any) => c.evidencePath === capturePath);
assert(published && published.state === 'green' && published.evidenceSha256 === sha(originalBytes));
assert.equal(e.kind, 'unbilled-native-source-integration'); assert.equal(e.boundary, 'valid');
assert.equal(e.loopbackOnly, true); assert.equal(e.paidCalls, 0); assert.equal(e.fullGoalComplete, false);
const originalRoot = join(capturePath, '..'), originalDb = join(originalRoot, 'agent/local.sqlite');
assert.equal((await readFile(originalDb + '-wal').catch(() => Buffer.alloc(0))).length, 0);
const originalDbSha256 = sha(await readFile(originalDb));
const monitored = ['apps/agent/collaboration.ts', 'apps/agent/subagent-dependency-delivery.ts',
  'apps/agent/collaboration-tools.ts',
  'apps/agent/subagent-source-submission.ts', 'apps/agent/subagent-recovery.ts',
  'dist/agent/server.js', 'dist/runtime/file-worker.cjs', 'dist/agent/isolation-broker.js',
  'scripts/verify-legacy-integration-native.mts'];
const identities = async () => Promise.all(monitored.map(async path => ({ path,
  sha256: sha(await readFile(join(workspace, path))) })));
const sourceAtStart = await identities();
const originalMain = await snapshotEngineProject(e.projectRoot, false, false),
  originalBranch = await snapshotEngineProject(e.branchRoot, false, false);
let store: Store | undefined, executor: any, service: any, groundTruth: any, facadePath: string | undefined,
  facadeReceipt: any, failure: string | undefined, originalTask: any, originalCheckpoint: any,
  beforeRows: any, afterRows: any, task: any, delivery: any, main: any, goal: any,
  refusal: any, consumer: any, consumption: any, points: any, branchSource: any, mainSource: any;
const events: any[] = [], operations: any[] = [], faults: any[] = [], toolCalls: any[] = [];
try {
  let modules: any;
  if (runtime === 'dist') {
    const original = await readFile(join(workspace, 'dist/agent/server.js'));
    const appendedExports = '\nexport { IsolatedExecutor, ProjectService, CollaborationService, captureEngineSnapshot, readIntegratedDelivery, readConsumedDependencies, GroundTruthService, createCollaborationTools };\n';
    const bytes = Buffer.concat([original, Buffer.from(appendedExports)]);
    facadePath = join(workspace, 'dist/agent/legacy-integration-' + randomUUID() + '.mjs');
    await writeFile(facadePath, bytes, { flag: 'wx', mode: 0o600 });
    const retained = join(root, 'server-export-adapter.mjs');
    await writeFile(retained, bytes, { flag: 'wx', mode: 0o600 });
    facadeReceipt = { originalSha256: sha(original), originalBytes: original.length, appendedExports,
      copiedSha256: sha(bytes), copy: retained };
    modules = await import(pathToFileURL(facadePath).href);
  } else modules = Object.assign({}, await import('../apps/agent/collaboration.ts'),
    await import('../apps/agent/projects.ts'), await import('../apps/agent/isolation.ts'),
    await import('../apps/agent/engine-files.ts'), await import('../apps/agent/ground-truth.ts'),
    await import('../apps/agent/collaboration-tools.ts'),
    { readIntegratedDelivery, readConsumedDependencies });
  await mkdir(join(root, 'agent'), { mode: 0o700 });
  await copyFile(originalDb, join(root, 'agent/local.sqlite'));
  store = new Store(join(root, 'agent/local.sqlite'));
  for (const [kind, originals] of Object.entries(e.records) as Array<[string, any[]]>)
    for (const original of originals)
      assert.deepEqual(store.get(kind, original.id, e.owner), original, `Original ${kind}:${original.id}`);
  originalTask = store.get('subagent-task', e.taskId, e.owner);
  assert(originalTask && originalTask.status === 'merged' && originalTask.sourceSubmission &&
    originalTask.runtimeAttempt && originalTask.checkpointId && !originalTask.integratedDelivery);
  originalCheckpoint = store.get('shared-checkpoint', originalTask.checkpointId, e.owner);
  assert.equal(originalCheckpoint.status, 'applied');
  assert.equal(originalMain.sha256, originalTask.branchSha256);
  assert.equal(originalBranch.sha256, originalTask.branchSha256);
  const projects = new modules.ProjectService(store, join(root, 'agent'));
  const clones = [{ id: originalTask.projectId, source: e.projectRoot, path: join(root, 'main') },
    { id: originalTask.id, source: e.branchRoot, path: join(root, 'branch') }];
  for (const clone of clones) {
    assert((await lstat(clone.source)).isDirectory());
    await cp(clone.source, clone.path, { recursive: true, errorOnExist: true, force: false });
    const project: any = store.get('project', clone.id, e.owner);
    // Explicit location migration only in the disposable DB. Task, base,
    // source/Goal bindings and original directory records remain in beforeRows.
    store.put('project', e.owner, { ...project, ...await projects.identity(clone.path) });
  }
  goal = store.get('agent-goal', originalTask.goalBinding.goalId, e.owner);
  assert.equal(goal.status, 'active');
  const oldMain: any = store.get('run', originalTask.verifiedRunId, e.owner);
  main = { ...oldMain, id: randomUUID(), status: 'running', startedAt: new Date().toISOString(),
    completedAt: undefined, text: '', currentTaskId: undefined };
  store.put('run', e.owner, main);
  store.put('agent-goal', e.owner, { ...goal, currentRunId: main.id });
  executor = new modules.IsolatedExecutor(join(root, 'agent'));
  assert((await executor.ready()).available);
  groundTruth = new modules.GroundTruthService(store, join(root, 'agent'));
  const checkedExecutor = new Proxy(executor, { get(target, key) {
    if (key !== 'file') return Reflect.get(target, key, target);
    return async (...args: any[]) => {
      operations.push({ root: args[0], writable: args[1], operation: args[2], args: args[3] });
      const result = await target.file(...args);
      if (args[0] === join(root, 'main') && args[2] === 'fingerprint_project' && !faults.length) {
        if (scenario === 'checkpoint-race') {
          const changed = { ...originalCheckpoint, status: 'rolled_back' };
          store!.put('shared-checkpoint', e.owner, changed); faults.push({ kind: scenario, changed });
        } else if (scenario === 'task-race') {
          const changed = { ...originalTask, summary: originalTask.summary + ' injected race' };
          store!.put('subagent-task', e.owner, changed); faults.push({ kind: scenario, changed });
        }
      }
      return result;
    };
  } });
  service = new modules.CollaborationService({ store, executor: checkedExecutor, projects,
    groundTruth, dataDir: join(root, 'agent'),
    report: (_run: string, _owner: string, type: string, data: any) => events.push({ type, data }),
    runChild: async (ctx: any) => {
      await ctx.assertLive();
      const path = originalTask.changes[0].path;
      const actual = await executor.file(ctx.project.root, false, 'read_file', { path }, ctx.signal);
      assert.equal(sha(actual), originalTask.changes[0].after);
      return { turns: 1, summary: 'Actual private copy contains revalidated historical source; no game acceptance.' };
    } });
  if (scenario === 'main-change' || scenario === 'branch-change') {
    const path = join(root, scenario === 'main-change' ? 'main' : 'branch', originalTask.changes[0].path);
    await writeFile(path, (await readFile(path, 'utf8')) + '\n// isolated injected drift\n');
    faults.push({ kind: scenario, path });
  } else if (scenario === 'rollback') {
    const changed = { ...originalCheckpoint, status: 'rolled_back' };
    store.put('shared-checkpoint', e.owner, changed); faults.push({ kind: scenario, changed });
  } else if (scenario === 'missing-attempt') {
    store.db.exec('DROP TRIGGER immutable_subagent_attempt_delete');
    store.db.prepare('DELETE FROM records WHERE kind=? AND id=?')
      .run('subagent-execution-attempt', originalTask.runtimeAttempt.id);
    faults.push({ kind: scenario, attemptId: originalTask.runtimeAttempt.id });
  } else if (scenario === 'missing-submission') {
    const changed = { ...originalTask, sourceSubmission: undefined };
    store.put('subagent-task', e.owner, changed); faults.push({ kind: scenario, changed });
  } else if (scenario === 'goal-change') {
    const changed = { ...goal, currentRunId: main.id, contractHash: sha('isolated revision') };
    store.put('agent-goal', e.owner, changed); faults.push({ kind: scenario, changed });
  }
  beforeRows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  try {
    if (scenario === 'valid') {
      const tool = modules.createCollaborationTools({ service, ground: groundTruth, owner: e.owner,
        project: originalTask.projectId, session: originalTask.sessionId, run: main.id,
        token: 'unbilled-fixture', mode: 'demo' }).find((t: any) => t.name === 'verify_subagent_result');
      assert(tool && tool.executionMode === 'sequential');
      const args = { taskId: originalTask.id };
      const result = await tool.execute('legacy-revalidate-fixture', args, new AbortController().signal);
      toolCalls.push({ name: tool.name, parameters: tool.parameters, args, result });
      assert(!result.details?.failed, JSON.stringify(result));
      task = JSON.parse(result.content[0].text);
    } else task = await service.verify(e.owner, originalTask.projectId, main.id, originalTask.id);
    assert.equal(scenario, 'valid', 'Injected provenance must not be accepted');
  } catch (error: any) {
    refusal = { message: error.message, code: error.code, statusCode: error.statusCode };
    if (scenario === 'valid') throw error;
    assert.equal(error.statusCode, 409);
  }
  afterRows = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  assert(!operations.some(o => o.writable || o.operation === 'apply_changes'),
    'Revalidation must not reapply files or start a worker');
  if (scenario === 'valid') {
    task = service.get(e.owner, originalTask.projectId, originalTask.id);
    delivery = modules.readIntegratedDelivery(store, e.owner, task);
    assert(delivery.revalidation && delivery.revalidation.filesApplied === false);
    assert.equal(delivery.revalidation.verifier.runId, main.id);
    assert.equal(delivery.verifier.runId, originalTask.verifiedRunId);
    assert.equal(task.runtimeAttempt.id, originalTask.runtimeAttempt.id);
    assert.equal(task.verifiedAt, originalTask.verifiedAt);
    assert.deepEqual(store.get('shared-checkpoint', originalCheckpoint.id, e.owner), originalCheckpoint);
    await assert.rejects(service.verify(e.owner, originalTask.projectId, main.id, originalTask.id));
    assert.deepEqual(store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all(), afterRows);
    // Only now can an actual new task consume the original source.
    service.setPlan(e.owner, originalTask.sessionId, originalTask.projectId, {
      objective: goal.objective, milestones: ['Original source dependency is readable; game remains unproved'],
      revision: service.plan(e.owner, originalTask.sessionId).revision,
      roles: [{ id: 'consumer', name: 'Read revalidated source', kind: 'reviewer', writePaths: [] }],
    });
    const orchestrationId = sha(randomUUID());
    const baselineRoot = join(root, 'agent/collaboration-baselines', encodeURIComponent(e.owner), orchestrationId, 'project');
    await mkdir(join(baselineRoot, '..'), { recursive: true, mode: 0o700 });
    const snapshot = await modules.captureEngineSnapshot(executor, join(root, 'main'), baselineRoot,
      20000, new AbortController().signal, 'web');
    consumer = await service.delegate(e.owner, 'unbilled-fixture', originalTask.sessionId,
      originalTask.projectId, main.id, 'demo', {
        roleId: 'consumer', objective: 'Read original source from the actual current dependency snapshot',
        acceptance: 'Exact historical source only', dependsOn: [originalTask.id], writePaths: [],
      }, undefined, { orchestrationId, baselineRoot, sourceBinding: {
        contractPath: originalTask.sourceBinding.contractPath,
        contractSha256: originalTask.sourceBinding.contractSha256, sourceSha256: snapshot.sha256 } });
    await service.wait(e.owner, originalTask.projectId, consumer.id, 25);
    assert.equal(service.get(e.owner, originalTask.projectId, consumer.id).status, 'reported');
    consumer = await service.verify(e.owner, originalTask.projectId, main.id, consumer.id);
    consumption = modules.readConsumedDependencies(store, e.owner, consumer);
    assert.deepEqual(consumption.deliveries, [delivery]);
  } else {
    assert.equal(store.list('subagent-integrated-delivery-v1', e.owner).length, 0);
    assert.equal(store.list('subagent-execution-attempt', e.owner).length, scenario === 'missing-attempt' ? 0 : 1);
    assert.deepEqual(store.get('shared-checkpoint', originalCheckpoint.id, e.owner),
      ['rollback', 'checkpoint-race'].includes(scenario) ? { ...originalCheckpoint, status: 'rolled_back' } : originalCheckpoint);
  }
  points = store.db.prepare('SELECT kind,id,owner,data FROM records ORDER BY kind,id').all();
  mainSource = await snapshotEngineProject(join(root, 'main'), false, false);
  branchSource = await snapshotEngineProject(join(root, 'branch'), false, false);
} catch (error: any) { failure = error.stack || error.message; }
finally {
  await service?.close(); await groundTruth?.close(); await executor?.close(); store?.close();
  if (facadePath) await unlink(facadePath);
  const sourceAtEnd = await identities(); assert.deepEqual(sourceAtEnd, sourceAtStart);
  assert.equal(sha(await readFile(originalDb)), originalDbSha256);
  assert.equal(sha(await readFile(capturePath)), sha(originalBytes));
  assert.deepEqual(await snapshotEngineProject(e.projectRoot, false, false), originalMain);
  assert.deepEqual(await snapshotEngineProject(e.branchRoot, false, false), originalBranch);
  const artifact = { protocol: 'legacy-integration-native-v1', runtime, scenario, root,
    capturePath, captureSha256: sha(originalBytes), publishedAuditPath, publishedAuditSha256: sha(auditBytes),
    originalDb, originalDbSha256, originalUnchanged: true, originalTask, originalCheckpoint,
    originalMain, originalBranch, beforeRows, afterRows, points, task, delivery, main, goal, refusal,
    consumer, consumption, events, operations, faults, toolCalls, mainSource, branchSource,
    sourceAtStart, sourceAtEnd, facadeReceipt, failure, passed: !failure,
    actualCurrentNativeService: true, originalCaptureHasNativeSdk: true,
    actualCurrentNativeTool: scenario === 'valid',
    nativeSdkRequestsInThisProbe: 0, realProviderCalls: 0, evaluatedCaseWrites: 0, grantsAcceptance: false };
  const path = join(root, 'evidence.private.json'), bytes = JSON.stringify(artifact, null, 2) + '\n';
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ path, runtime, scenario, sha256: sha(bytes), passed: !failure, failure }));
}
if (failure) process.exitCode = 1;
