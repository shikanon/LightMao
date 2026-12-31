import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { AgentPlan, PlanStep, GoalEvidence, Run } from '../packages/shared/types.ts';
import { planExecution } from '../apps/agent/plan-execution.ts';
import { planStatus } from '../apps/web/src/features/plan-status.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ActPlanFiles } from '../apps/agent/act-plan-files.ts';
import { textDigest } from '../apps/agent/file-change-journal.ts';
import { validPlanCompletion } from '../apps/agent/structured-plan.ts';
import { planToolSteps } from '../apps/agent/plan-progress.ts';
import { WorkflowService, workflowTools } from '../apps/agent/workflows.ts';

const at = () => new Date().toISOString();
const scope = { ownerId: 'owner', projectId: 'project', sessionId: 'session', runId: 'run' };
function plan(steps: PlanStep[]): AgentPlan {
  return {
    id: 'session',
    sessionId: 'session',
    projectId: 'project',
    revision: 1,
    updatedAt: at(),
    steps,
    objective: 'Prepare report',
  };
}
const step: PlanStep = {
  id: 'one',
  text: 'Collect data',
  acceptance: 'Review totals',
  status: 'in_progress',
};
const fileStep = (action: 'edit' | 'read' | 'create') =>
  planToolSteps([{ ...step, action, target: { path: 'data.csv' } }], undefined)[0];
const evidence = (text: string): GoalEvidence => ({
  kind: 'file',
  ref: 'data.csv',
  sha256: textDigest(text)!,
  summary: 'host',
});
test('historical Act receipts bind the exact revision and show phase activity without granting approval or acceptance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-execution-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const archive = new ToolContextArchive(store);
  const run: Run = {
    id: 'run',
    sessionId: 'session',
    projectId: 'project',
    status: 'completed',
    prompt: '',
    mode: 'ark',
    workMode: 'act',
    startedAt: at(),
    text: '',
  };
  store.put('run', 'owner', run);
  let serial = 0;
  function record(name: string, value: unknown, failed = false) {
    return archive.save(
      scope,
      { name, id: 'call' + ++serial, arguments: {} },
      { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} },
      failed,
      at(),
    );
  }
  const initial = plan([step, { ...step, id: 'two', status: 'pending' }]);
  record('update_plan', initial);
  record('read_file', 'private data');
  record('verify_project', { status: 'passed' });
  const latest = {
    ...plan([
      { ...step, status: 'reported' },
      { ...step, id: 'two' },
    ]),
    revision: 2,
  };
  const detail = record('update_plan', latest);
  record('browser_action', { visible: true });
  record('read_file', 'failure', true);
  const view = planExecution(store, 'owner', latest)!;
  assert.equal(view.steps[0].checks, 1);
  assert.equal(view.steps[1].interactions, 1);
  assert.equal(view.steps[1].failed, 1);
  assert(!JSON.stringify(view).includes('private data'));
  const panel = planStatus(latest, view, undefined, 'plan', false);
  assert.equal(panel.needsApproval, false);
  assert.match(panel.summary, /执行记录 2\/2/);
  assert.equal(
    panel.steps.some((s) => s.running || s.verified),
    false,
  );
  assert.equal(planExecution(store, 'other', latest), undefined);
  assert.equal(planExecution(store, 'owner', { ...latest, revision: 3 }), undefined);
  assert.equal(planExecution(store, 'owner', { ...latest, originRunId: 'missing' }), undefined);
  store.remove('tool-payload', detail.id, 'owner');
  assert.equal(planExecution(store, 'owner', latest), undefined);
  const bound = { ...latest, originRunId: run.id };
  for (const status of ['failed', 'cancelled', 'interrupted', 'completed'] as const) {
    store.put<Run>('run', 'owner', { ...run, workMode: 'plan', status });
    assert.equal(
      planStatus(bound, planExecution(store, 'owner', bound), undefined, 'act', false)
        .needsApproval,
      status === 'completed',
    );
    store.put<Run>('run', 'owner', { ...run, status });
    const act = planStatus(bound, planExecution(store, 'owner', bound), undefined, 'plan', false);
    assert(!act.needsApproval && !act.steps.some((s) => s.running));
  }
  assert(
    !planStatus({ ...latest, goalId: 'goal' }, undefined, undefined, 'plan', false).needsApproval,
  );
});

test('read completion needs full coverage of a single version and a fresh matching hash', async () => {
  const files = new ActPlanFiles(),
    p = plan([fileStep('read')]);
  const read = (offset: number, end: number, text = 'abcd') =>
    files.observe(p, {
      fileSha256: textDigest(text),
      path: 'data.csv',
      offset,
      end,
      totalChars: 4,
    });
  const check = (text = 'abcd') => files.reconcile(p, async () => evidence(text), at);
  read(0, 2);
  read(0, 2);
  read(2, 4, 'efgh');
  assert.equal(await check(), undefined);
  read(2, 4);
  assert.equal(await check(), undefined);
  read(0, 2);
  assert.equal(await check('efgh'), undefined);
  const done = (await check())!;
  assert.equal(done[0].status, 'completed');
  assert(validPlanCompletion(done[0]));
  assert.equal(p.steps[0].status, 'in_progress');
  assert.equal(
    await files.reconcile({ ...p, goalId: 'goal' }, async () => evidence('abcd'), at),
    undefined,
  );
});

test('create and edit require a matching committed change, revoke stale receipts and dependencies', async () => {
  const files = new ActPlanFiles();
  const create = plan([fileStep('create')]);
  const edit = plan([fileStep('edit')]);
  const proof = async () => evidence('new');
  assert.throws(
    () => files.assertCompletion({ ...create.steps[0], status: 'completed' }, [evidence('new')]),
    /缺少本轮匹配/,
  );
  assert.equal(await files.reconcile(create, proof, at), undefined);
  const updated = { before: 'old', after: 'new', path: 'data.csv' };
  files.observe(create, undefined, { status: 'applied', files: [updated] });
  assert.equal(await files.reconcile(create, proof, at), undefined);
  files.observe(edit, undefined, { status: 'partial', files: [updated] });
  assert.equal(await files.reconcile(edit, proof, at), undefined);
  files.observe(edit, undefined, { status: 'applied', files: [updated] });
  assert(validPlanCompletion((await files.reconcile(edit, proof, at))![0]));
  files.observe(create, undefined, { status: 'applied', files: [{ ...updated, before: null }] });
  assert.equal(await files.reconcile(create, async () => evidence('changed'), at), undefined);
  const done = (await files.reconcile(create, proof, at))!;
  assert(validPlanCompletion(done[0]));
  files.assertCompletion(done[0], [evidence('new')]);
  assert.throws(() => files.assertCompletion(done[0], [evidence('changed')]));
  assert.equal(
    planStatus(plan(done), undefined, undefined, 'act', false).steps[0].status,
    '文件证据已核验',
  );
  const chain = plan([{ ...fileStep('read'), id: 'two', dependsOn: ['one'] }, done[0]]);
  const stale = await files.reconcile(chain, async () => evidence('changed'), at);
  assert(stale?.every((s) => s.status === 'pending' && !s.completion));
  assert.equal(await files.reconcile(plan([step]), proof, at), undefined);
});

test('only unambiguous pending targets can receive a file receipt without an active step', async () => {
  const files = new ActPlanFiles();
  const pending = { ...fileStep('read'), status: 'pending' as const };
  const p = plan([pending]);
  const page = {
    path: 'data.csv',
    offset: 0,
    end: 3,
    totalChars: 3,
    fileSha256: textDigest('abc'),
  };
  const check = () => files.reconcile(p, async () => evidence('abc'), at);
  files.observe(plan([pending, { ...pending, id: 'another' }]), page);
  assert.equal(await check(), undefined);
  files.observe(plan([{ ...pending, dependsOn: ['missing'] }]), page);
  assert.equal(await check(), undefined);
  files.observe(p, page);
  assert.equal((await check())![0].status, 'completed');
});

test('ordinary Act binds a late file target to a committed creation and a complete review after shell edits', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-late-target-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const files = new ActPlanFiles();
  const service = new WorkflowService(store);
  const progress = service.planProgress('owner', 'session', 'project');
  let current = 'final';
  const tool = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async (refs) => {
      assert.deepEqual(refs, [{ kind: 'file', ref: 'data.csv' }]);
      return [evidence(current)];
    },
    { gameTeamActive: false, originRunId: 'run', actFiles: files, planProgress: progress },
  ).find((t) => t.name === 'update_plan')!;
  const submit = (steps: PlanStep[]) =>
    tool.execute('call', { objective: 'Prepare report', steps }, new AbortController().signal);
  const pending = { ...step, status: 'pending' as const };
  const first = { ...step, id: 'facts' };
  assert(!(await submit([first, pending])).details.failed);
  const original = progress.read()!;
  const path = 'data.csv';
  const done = { ...fileStep('create'), status: 'completed' as const };
  files.observe(original, undefined, {
    status: 'applied',
    files: [{ path, before: null, after: 'draft' }],
  });
  const review = (text: string, offset: number, end: number, origin = 'project-file') =>
    files.observe(progress.read(), {
      path,
      origin,
      fileSha256: textDigest(text),
      offset,
      end,
      totalChars: text.length,
    });
  review('final', 0, 5, 'tool-archive');
  review('other', 2, 5);
  review('final', 0, 2);
  const partial = await submit([first, done]);
  assert(partial.details.failed);
  assert.match(JSON.stringify(partial.content), /read_file.*offset=2/);
  assert.deepEqual(progress.read(), original);
  review('final', 2, 5);
  for (const invalid of [
    [{ ...done, action: 'edit' as const }],
    [{ ...done, acceptance: 'Different assignment' }],
    [done, { ...done, id: 'facts' }],
    [
      {
        ...done,
        expectedEvidence: [{ ...done.expectedEvidence![0], sha256: textDigest('stale')! }],
      },
    ],
  ]) {
    assert((await submit(invalid)).details.failed);
    assert.deepEqual(progress.read(), original);
  }
  assert(!(await submit([first, done])).details.failed);
  const accepted = progress.read()!.steps[1];
  assert(validPlanCompletion(accepted));
  assert.equal(accepted.completion!.evidence[0].sha256, textDigest(current));
  assert((await submit([{ ...done, id: 'facts' }])).details.failed);
  current = 'changed';
  assert((await submit([first, done])).details.failed);
  review(current, 0, current.length);
  assert(!(await submit([first, done])).details.failed);
  assert.equal(progress.read()!.steps[1].completion!.evidence[0].sha256, textDigest(current));
});

test('a read cannot create write evidence, revive a deletion or confirm an edit reverted to its original bytes', async () => {
  const files = new ActPlanFiles();
  const edit = plan([fileStep('edit')]);
  const path = 'data.csv';
  const review = () =>
    files.observe(edit, { path, fileSha256: textDigest('old'), offset: 0, end: 3, totalChars: 3 });
  const check = () => files.reconcile(edit, async () => evidence('old'), at);
  review();
  assert.equal(await check(), undefined);
  files.observe(edit, undefined, {
    status: 'applied',
    files: [{ path, before: 'old', after: 'new' }],
  });
  review();
  assert.equal(await check(), undefined);
  files.observe(edit, undefined, {
    status: 'applied',
    files: [{ path, before: 'old', after: null }],
  });
  files.observe(edit, { path, fileSha256: textDigest('new'), offset: 0, end: 3, totalChars: 3 });
  assert.equal(await files.reconcile(edit, async () => evidence('new'), at), undefined);
});
