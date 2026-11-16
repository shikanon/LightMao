import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../packages/shared/store.ts';
import { WorkflowService } from '../apps/agent/workflows.ts';
import { GoalObserver } from '../apps/agent/goal-observer.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { nativeSubagentResultWait } from '../apps/agent/subagent-result-wait.ts';
import type { SubAgentTask } from '../packages/shared/collaboration.ts';
import type { CloudBootstrap } from '../packages/shared/types.ts';
import type { IsolatedExecutor } from '../apps/agent/isolation.ts';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function fixture() {
  const scope = { projectId: 'project', sessionId: 'session', goalId: 'goal', contractHash: sha('normative') };
  const task = { id: 'task', projectId: 'project', sessionId: 'session', status: 'running',
    runtimeAttempt: { id: 'attempt', number: 2 },
    goalBinding: { goalId: scope.goalId, contractHash: sha('original normative') },
    sourceBinding: { contractPath: 'docs/game-contract.json', contractSha256: sha('contract'),
      sourceSha256: sha('source') }, memory: { checkpointId: 'original-checkpoint' } } as SubAgentTask;
  const observation: any = { source: 'local-collaboration-runtime', matchesCurrentGoal: true,
    currentGoalBinding: { goalId: scope.goalId, contractHash: scope.contractHash,
      status: 'active', projectId: scope.projectId },
    activity: { workerAttached: true, workerStarted: true,
      cancellationRequested: false, deliveryStopped: false, merging: false } };
  const result = { ...structuredClone(task), hostObservation: structuredClone(observation) };
  const input = { name: 'get_subagent_result', args: { taskId: 'task', waitSeconds: 25 }, failed: false,
    result, scope, currentTask: () => task, currentObservation: () => observation };
  return { task, observation, result, input };
}
test('bounded native wait pins the actual original attempt and current Goal without granting progress', () => {
  const f = fixture(), wait = nativeSubagentResultWait(f.input)!;
  assert(wait); assert.equal(wait.attemptId, 'attempt'); assert.equal(wait.checkpointRef, 'original-checkpoint');
  assert.equal(wait.progressGranted, false); assert.equal(wait.grantsAcceptance, false);
  assert.equal(wait.grantsPermissions, false);
  f.task.status = 'queued'; f.result.status = 'queued';
  f.observation.activity.workerStarted = false; f.result.hostObservation.activity.workerStarted = false;
  assert(nativeSubagentResultWait(f.input), 'the actual attached queue is durable waiting, not cancellation');
});
for (const [name, mutate] of [
  ['zero-second poll', (f: any) => { f.input.args.waitSeconds = 0; }],
  ['unbounded wait', (f: any) => { f.input.args.waitSeconds = 26; }],
  ['session list', (f: any) => { delete f.input.args.taskId; }],
  ['tool failure', (f: any) => { f.input.failed = true; }],
  ['other tool', (f: any) => { f.input.name = 'read_subagent_memory'; }],
  ['foreign result', (f: any) => { f.result.sessionId = 'foreign'; }],
  ['old attempt', (f: any) => { f.result.runtimeAttempt.id = 'old'; }],
  ['false active status', (f: any) => { f.task.status = 'reported'; }],
  ['detached worker', (f: any) => { f.observation.activity.workerAttached = false; }],
  ['cancelled worker', (f: any) => { f.observation.activity.cancellationRequested = true; }],
  ['stopped delivery', (f: any) => { f.observation.activity.deliveryStopped = true; }],
  ['changed Goal', (f: any) => { f.observation.currentGoalBinding.contractHash = sha('changed'); }],
  ['unacknowledged applicability', (f: any) => { f.observation.matchesCurrentGoal = false; }],
  ['caller-authored waiting', (f: any) => { f.result.waiting = true; delete f.result.hostObservation; }],
  ['missing native reader', (f: any) => { f.input.currentTask = () => { throw Error('foreign task'); }; }],
] as const) test('native wait refuses ' + name, () => {
  const f = fixture(); mutate(f);
  assert.equal(nativeSubagentResultWait(f.input), undefined);
});
test('confirmed wait checkpoints retain existing guard and playable ledgers; ordinary stale polling still stops', async t => {
  const root = await mkdtemp('/tmp/lm-goal-subagent-result-wait-');
  const store = new Store(join(root, 'local.sqlite')), workflows = new WorkflowService(store),
    traces = new TraceService(store), stops: string[] = [];
  const created = workflows.create('owner', 'session', 'project', '完整游戏玩法、像素、动作和完整音轨同步', 'ark',
    { evidencePolicy: 'playtest' });
  const goal = workflows.begin('owner', created.id, 'run');
  const files = [{ path: 'index.html', sha256: sha('<canvas/>'), bytes: 9 }];
  const snapshot = { files, sha256: sha(JSON.stringify(files)), totalBytes: 9, excluded: [], excludedCount: 0 };
  const cloud = { model: { id: 'free-fixture' }, plugins: [], skills: [], permissions: {} } as unknown as CloudBootstrap;
  const observer = new GoalObserver({
    owner: 'owner', session: 'session', run: 'run', goal, root: root + '/project',
    backend: 'http://127.0.0.1', projectRevision: 0,
    executor: { file: async () => snapshot } as unknown as IsolatedExecutor,
    workflows, traces, signal: new AbortController().signal, stop: reason => stops.push(reason),
    collaboration: () => ({ unresolvedChildren: 1, conflictedLeases: 0, contradictedChildren: 0 }),
  });
  t.after(async () => { observer.dispose(); traces.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  traces.start({ owner: 'owner', project: 'project', session: 'session', run: 'run' }, { goalId: goal.id });
  await observer.start(cloud);
  await observer.after('run_browser_playtest', {}, false, 'Original actual input failure');
  const original = workflows.goal('owner', 'session')!.runtime!;
  const f = fixture(); f.input.scope.goalId = goal.id; f.input.scope.contractHash = goal.contractHash!;
  f.task.goalBinding!.goalId = goal.id;
  f.observation.currentGoalBinding.goalId = goal.id;
  f.observation.currentGoalBinding.contractHash = goal.contractHash;
  f.result.goalBinding!.goalId = goal.id;
  f.result.hostObservation = structuredClone(f.observation);
  for (let n = 0; n < 20; n++) {
    const wait = nativeSubagentResultWait(f.input);
    assert(wait);
    assert.equal((await observer.before(f.input.name, f.input.args, cloud)).allowed, true);
    const recorded = await observer.after(f.input.name, f.input.args, true, undefined, [], !!wait,
      sha('actual waiting result ' + n));
    assert.equal(recorded.checkpoint.input.operation, undefined);
  }
  const current = workflows.goal('owner', 'session')!.runtime!;
  for (const key of ['noProgressCheckpoints', 'repeatedOperation', 'repeatedFailure',
    'staleInvestigationCheckpoints', 'lastProgressCheckpointId', 'validationDebt'] as const)
    assert.equal(current[key], original[key], 'waiting preserves ' + key);
  assert.deepEqual(current.verifiedEvidence, original.verifiedEvidence);
  assert.deepEqual(current.activeErrors, original.activeErrors);
  assert.equal(workflows.goal('owner', 'session')!.completion, undefined);
  f.input.args.waitSeconds = 0; (f.result as any).waiting = true;
  for (let n = 0; n < 3; n++) {
    assert.equal(nativeSubagentResultWait(f.input), undefined);
    await observer.after(f.input.name, f.input.args, true, undefined, [], false, sha('new-clock-' + n));
  }
  assert.equal((await observer.before(f.input.name, f.input.args, cloud)).allowed, false);
  assert.equal(stops.length, 0);
});
