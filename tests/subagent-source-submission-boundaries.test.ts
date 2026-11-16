import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { EngineSnapshot } from '../apps/agent/engine-snapshot.ts';
import { CollaborationService } from '../apps/agent/collaboration.ts';
import { ProjectService } from '../apps/agent/projects.ts';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { GroundTruthService } from '../apps/agent/ground-truth.ts';
import { SubagentChangesService } from '../apps/agent/subagent-changes.ts';
import { sourceImplementationDeliveryContract } from '../apps/agent/subagent-source-contract.ts';
import { createSubagentSourceSubmissionTool, subagentSourceSubmissionKind } from '../apps/agent/subagent-source-submission.ts';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const source = 'export const createGame = () => ({count:0});\n';
const remaining = ['Original browser input, complete animation and synchronized audio remain unverified.'];
const path = 'gameplay/game.js';
async function fixture(t: TestContext, rejection?: (input: {
  store: Store; owner: string; task: SubAgentTask; record: any; receipt: any; snapshot: EngineSnapshot;
}) => void) {
  const dir = await mkdtemp('/tmp/lm-source-boundaries-');
  const store = new Store(join(dir, 'local.sqlite'));
  const projects = new ProjectService(store, dir), executor = new IsolatedExecutor(dir);
  const groundTruth = new GroundTruthService(store, dir);
  const owner = randomUUID(), session = randomUUID();
  const service = new CollaborationService({ store, projects, executor, groundTruth, dataDir: dir,
    runChild: async ctx => {
      const baseline = store.get<{ snapshot: EngineSnapshot }>('subagent-base', ctx.task.id, owner)!.snapshot;
      await executor.file(ctx.project.root, true, 'write_file', { path, content: source }, ctx.signal);
      const tool = createSubagentSourceSubmissionTool({
        owner, task: ctx.task, root: ctx.project.root, tools: ['read_file', 'write_file', 'inspect_module_links'],
        store, executor, baseline, assertLive: ctx.assertLive,
        commit: (record, receipt, snapshot) => {
          rejection?.({ store, owner, task: service.get(owner, ctx.task.projectId, ctx.task.id),
            record, receipt, snapshot });
          ctx.commitSourceSubmission!(record, receipt, snapshot);
        },
      });
      const submitted = await tool.execute('actual-source-submission', { summary: 'Only real assigned source', remaining }, ctx.signal);
      if (rejection) {
        assert.equal((submitted.details as any).failed, true);
        throw Error('Controlled native commit rejection; no final source publication');
      }
      assert.equal((submitted.details as any).failed, undefined);
      return { summary: 'Source submitted; original acceptance remains', turns: 2,
        sourceSubmission: (submitted.details as any).sourceSubmission };
    },
  });
  t.after(async () => { await service.close(); await groundTruth.close(); await executor.close(); store.close(); });
  assert((await executor.ready()).available);
  const project = await projects.create(owner, { name: 'Source boundary fixture', engine: 'Web', description: '' });
  await mkdir(join(project.root, 'docs'));
  const contract = JSON.stringify({ entry: 'index.html', modules: { gameplay: { owner: 'gameplay', paths: [path] } } });
  await writeFile(join(project.root, 'docs/game-contract.json'), contract);
  const at = new Date().toISOString(), runId = randomUUID();
  const goal: AgentGoal = { id: randomUUID(), projectId: project.id, sessionId: session,
    objective: 'Preserve full reference gameplay, artwork, animation and synchronized audio.',
    provider: 'demo', status: 'active', contractHash: hash('full original goal'), currentRunId: runId,
    evidencePolicy: 'playtest', maxRounds: 12, rounds: 1, noProgressRounds: 0, revision: 1,
    evidence: [], createdAt: at, updatedAt: at };
  const run: Run = { id: runId, projectId: project.id, sessionId: session, goalId: goal.id,
    mode: 'demo', workMode: 'goal', status: 'running', prompt: goal.objective, text: '', startedAt: at };
  store.put('agent-goal', owner, goal); store.put('run', owner, run);
  const acceptance = sourceImplementationDeliveryContract([path], 'index.html');
  service.setPlan(owner, session, project.id, { objective: goal.objective, milestones: ['Review real private modules'],
    roles: [{ id: 'gameplay', name: 'Gameplay', kind: 'implementer', writePaths: [path],
      capabilities: ['project'], deliveryContract: acceptance }] });
  const orchestrationId = hash('baseline ' + project.id);
  const baselineRoot = join(dir, 'collaboration-baselines', owner, orchestrationId, 'project');
  await mkdir(join(baselineRoot, '..'), { recursive: true });
  await cp(project.root, baselineRoot, { recursive: true });
  const baseline = await executor.file<EngineSnapshot>(baselineRoot, false, 'fingerprint_project', {});
  const delegated = await service.delegate(owner, 'explicit-unbilled', session, project.id, runId, 'demo',
    { roleId: 'gameplay', objective: 'Implement the exact frozen module', acceptance, writePaths: [path] },
    'actual-source-boundary', { orchestrationId, baselineRoot,
      sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: hash(contract), sourceSha256: baseline.sha256 } });
  const task = await service.wait(owner, project.id, delegated.id, 25);
  assert.equal(task.status, rejection ? 'interrupted' : 'reported', task.summary);
  const stored = store.get<SubAgentTask & { ownerId: string }>('subagent-task', task.id, owner)!;
  const record = task.sourceSubmission
    ? store.get<any>(subagentSourceSubmissionKind, task.sourceSubmission.ref, owner)! : undefined;
  const branchRoot = projects.get(task.id, owner).root;
  let applyCalls = 0;
  const realFile = executor.file.bind(executor);
  executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
    if (args[2] === 'apply_changes') applyCalls++;
    return realFile(...args);
  }) as IsolatedExecutor['file'];
  return { dir, store, service, executor, projects, owner, session, project, goal, runId, task, stored, record, branchRoot,
    applyCalls: () => applyCalls,
    verify: () => service.verify(owner, project.id, runId, task.id),
    merge: () => service.merge(owner, project.id, runId, task.id, new AbortController().signal) };
}
for (const [name, change] of [
  ['attempt replaced', (f: any) => f.store.put('subagent-task', f.owner,
    { ...f.task, runtimeAttempt: { ...f.task.runtimeAttempt, id: randomUUID() } })],
  ['frozen acceptance replaced', (f: any) => f.store.put('subagent-task', f.owner,
    { ...f.task, acceptance: 'different unreviewed acceptance' })],
  ['role permissions replaced', (f: any) => f.store.put('subagent-task', f.owner,
    { ...f.task, role: { ...f.task.role, capabilities: ['project', 'image'] } })],
  ['write scope replaced', (f: any) => f.store.put('subagent-task', f.owner,
    { ...f.task, writePaths: ['other/'] })],
  ['Goal replaced', (f: any) => f.store.put('subagent-task', f.owner,
    { ...f.task, goalBinding: { ...f.task.goalBinding, goalId: randomUUID() } })],
  ['Main permission revoked', (f: any) => f.store.put('project', f.owner,
    { ...f.store.get('project', f.task.projectId, f.owner), access: 'read' })],
  ['private permission revoked', (f: any) => f.store.put('project', f.owner,
    { ...f.store.get('project', f.task.id, f.owner), access: 'read' })],
  ['user veto present', (f: any) => f.store.put('subagent-user-stop', f.owner, { id: f.task.id, unknown: true })],
  ['current attempt stop present', (f: any) => f.store.put('subagent-attempt-stop', f.owner,
    { id: hash(JSON.stringify({ owner: f.owner, taskId: f.task.id, attemptId: f.task.runtimeAttempt.id })), unknown: true })],
  ['archive damaged', (f: any) => { f.record.remaining = ['forged completed debt']; }],
  ['receipt damaged', (f: any) => { f.receipt.remaining = []; }],
  ['snapshot damaged', (f: any) => { f.snapshot.sha256 = hash('forged source'); }],
  ['task publication fails', (f: any) => f.store.db.exec(
    `CREATE TRIGGER reject_fixture_source_receipt BEFORE UPDATE ON records WHEN NEW.kind='subagent-task' AND json_extract(NEW.data,'$.sourceSubmission') IS NOT NULL BEGIN SELECT RAISE(ABORT,'controlled fixture publication failure'); END;`)],
] as const) test('native source commit refuses ' + name + ' with no partial archive, report, verification or Main write', async t => {
  const f = await fixture(t, change);
  assert.equal(f.task.status, 'interrupted');
  assert.equal(f.task.sourceSubmission, undefined);
  assert.equal(f.task.branchSha256, undefined);
  assert.deepEqual(f.task.changes, []);
  assert.equal(f.store.list(subagentSourceSubmissionKind, f.owner).length, 0);
  assert.equal(f.service.sourceSubmission(f.owner, f.project.id, f.task.id), undefined);
  await assert.rejects(f.verify());
  await assert.rejects(f.merge());
  assert.equal(f.applyCalls(), 0);
  assert.equal(await readFile(join(f.branchRoot, path), 'utf8'), source);
  await assert.rejects(readFile(join(f.project.root, path)), { code: 'ENOENT' });
});
test('direct native verify refuses damaged or foreign submitted provenance, source drift and omitted source changes without promotion', async t => {
  const f = await fixture(t);
  for (const change of [
    () => f.store.put(subagentSourceSubmissionKind, f.owner, { ...f.record, summary: 'tampered host record' }),
    () => f.store.put('subagent-task', f.owner, { ...f.stored, runtimeAttempt: { ...f.stored.runtimeAttempt!, id: randomUUID() } }),
    () => f.store.put('subagent-task', f.owner, { ...f.stored, sourceSubmission: { ...f.task.sourceSubmission!, remaining: [] } }),
    () => f.store.put('subagent-task', f.owner, { ...f.stored, changes: [] }),
  ]) {
    change();
    await assert.rejects(f.verify());
    assert.equal(f.service.get(f.owner, f.project.id, f.task.id).status, 'reported');
    assert.equal(f.applyCalls(), 0);
    f.store.put(subagentSourceSubmissionKind, f.owner, f.record);
    f.store.put('subagent-task', f.owner, f.stored);
  }
  await writeFile(join(f.branchRoot, path), 'export const createGame = () => ({foreign:true});\n');
  await assert.rejects(f.verify());
  assert.equal(f.service.get(f.owner, f.project.id, f.task.id).status, 'reported');
  await assert.rejects(readFile(join(f.project.root, path)), { code: 'ENOENT' });
});
test('direct native merge reauthenticates the receipt and refuses its removal during a real private read before any Main source write', async t => {
  const f = await fixture(t);
  await f.verify();
  const verified = f.store.get<any>('subagent-task', f.task.id, f.owner)!;
  f.store.put(subagentSourceSubmissionKind, f.owner, { ...f.record, requiredMainWork: [] });
  await assert.rejects(f.merge());
  f.store.put(subagentSourceSubmissionKind, f.owner, f.record);
  const realFile = f.executor.file.bind(f.executor);
  let changed = false;
  f.executor.file = (async (...args: Parameters<IsolatedExecutor['file']>) => {
    const result = await realFile(...args);
    if (!changed && args[0] === f.branchRoot && args[2] === 'read_file' && args[3].path === path) {
      changed = true;
      f.store.put('subagent-task', f.owner, { ...verified, sourceSubmission: undefined });
    }
    return result;
  }) as IsolatedExecutor['file'];
  await assert.rejects(f.merge());
  assert(changed);
  assert.equal(f.applyCalls(), 0);
  await assert.rejects(readFile(join(f.project.root, path)), { code: 'ENOENT' });
});
test('merged source obligations remain available beyond the last-six task index and preserve full manifests without granting Goal completion', async t => {
  const f = await fixture(t);
  await f.verify();
  await f.merge();
  assert.equal(f.service.taskSettlement(f.owner, f.project.id, f.task.id).settled, true);
  for (let i = 0; i < 7; i++)
    f.store.put('subagent-task', f.owner, { ...f.stored, id: randomUUID(), sourceSubmission: undefined,
      status: 'cancelled', updatedAt: new Date(Date.now() + i + 1).toISOString() });
  const obligations = f.service.sourceSubmissionObligations(f.owner, f.project.id, f.session);
  const row = obligations.tasks.find(v => v.taskId === f.task.id)!;
  assert(row);
  assert.equal(row.taskStatus, 'merged');
  assert.deepEqual(row.remaining, remaining);
  assert.equal(row.grantsAcceptance, false);
  assert.equal(obligations.omittedTasks, 0);
  assert(Buffer.byteLength(JSON.stringify(obligations)) <= 6000);
  const changes = new SubagentChangesService({
    store: f.store, projects: f.projects, executor: f.executor, dataDir: f.dir,
  });
  const manifest = await changes.review({ ownerId: f.owner, projectId: f.project.id, sessionId: f.session, taskId: f.task.id, view: 'manifest' });
  assert.equal(manifest.status, 'sealed');
  assert.deepEqual(f.service.sourceSubmission(f.owner, f.project.id, f.task.id)!.remaining, remaining);
  assert.equal(await readFile(join(f.project.root, path), 'utf8'), source);
  assert.notEqual(f.store.get<AgentGoal>('agent-goal', f.goal.id, f.owner)!.status, 'completed');
  f.store.put(subagentSourceSubmissionKind, f.owner, { ...f.record, remaining: ['forged fulfilled obligation'] });
  const unknown = f.service.sourceSubmissionObligations(f.owner, f.project.id, f.session).tasks[0];
  assert.equal(unknown.availability, 'unknown');
  assert.equal(unknown.remaining, undefined);
  f.store.put(subagentSourceSubmissionKind, f.owner, f.record);
  assert.deepEqual(f.service.sourceSubmissionObligations(f.owner, f.project.id, randomUUID()).tasks, []);
  f.store.put('agent-goal', f.owner, { ...f.goal, contractHash: hash('new contract') });
  const historical = f.service.sourceSubmissionObligations(f.owner, f.project.id, f.session).tasks;
  assert.equal(historical.length, 1);
  assert.equal(historical[0].goalApplicability.state, 'unknown');
  assert.deepEqual(historical[0].goalApplicability.originalGoalBinding, f.task.goalBinding);
  assert.deepEqual(historical[0].remaining, remaining);
  assert.equal(historical[0].grantsAcceptance, false);
});
test('stopped native source stays readable at its exact seal, while damaged provenance, changed bytes and revoked permissions refuse parent pages without reviving it', async t => {
  const f = await fixture(t);
  await f.service.cancel(f.owner, f.project.id, f.task.id, { origin: 'user', reason: 'Stop the fresh controlled fixture' });
  const stopped = f.store.get<any>('subagent-task', f.task.id, f.owner)!;
  const main = f.store.get<any>('project', f.project.id, f.owner)!;
  const branch = f.store.get<any>('project', f.task.id, f.owner)!;
  const changes = new SubagentChangesService({ store: f.store, projects: f.projects, executor: f.executor, dataDir: f.dir });
  const read = () => changes.review({ ownerId: f.owner, projectId: f.project.id,
    sessionId: f.session, taskId: f.task.id, path, view: 'after' });
  const exact = await read();
  assert.equal(exact.taskStatus, 'cancelled');
  assert.equal(exact.status, 'sealed');
  assert.equal(exact.text, source);
  for (const change of [
    () => f.store.put(subagentSourceSubmissionKind, f.owner, { ...f.record, remaining: ['forged completion'] }),
    () => f.store.put('subagent-task', f.owner, { ...stopped, runtimeAttempt: { ...stopped.runtimeAttempt, id: randomUUID() } }),
    () => f.store.put('subagent-task', f.owner, { ...stopped, goalBinding: { ...stopped.goalBinding, goalId: randomUUID() } }),
    () => f.store.put('subagent-task', f.owner, { ...stopped, sourceBinding: { ...stopped.sourceBinding, contractSha256: hash('another contract') } }),
    () => f.store.put('subagent-task', f.owner, { ...stopped, sourceSubmission: { ...stopped.sourceSubmission, ref: hash('unknown submission') } }),
    () => f.store.put('project', f.owner, { ...main, access: 'revoked' }),
    () => f.store.put('project', f.owner, { ...branch, access: 'revoked' }),
  ]) {
    change();
    await assert.rejects(read());
    assert.equal(f.service.get(f.owner, f.project.id, f.task.id).status, 'cancelled');
    assert.equal(f.applyCalls(), 0);
    f.store.put('subagent-task', f.owner, stopped);
    f.store.put(subagentSourceSubmissionKind, f.owner, f.record);
    f.store.put('project', f.owner, main);
    f.store.put('project', f.owner, branch);
  }
  await writeFile(join(f.branchRoot, path), 'export const createGame = () => ({drift:true});\n');
  await assert.rejects(read());
  await assert.rejects(f.verify());
  await assert.rejects(f.merge());
  assert.equal(f.service.get(f.owner, f.project.id, f.task.id).status, 'cancelled');
  assert.equal(f.service.verifiedCancellation(f.owner, f.project.id, f.task.id)?.origin, 'user');
  assert.equal(f.applyCalls(), 0);
  await assert.rejects(readFile(join(f.project.root, path)), { code: 'ENOENT' });
});
