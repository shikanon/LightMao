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

test('a batched write and dependent read require all pages after the matching write, even for forward references', async () => {
  const files = new ActPlanFiles();
  const read = {
    ...fileStep('read'),
    id: 'verify',
    status: 'pending' as const,
    dependsOn: ['one'],
  };
  const p = plan([read, fileStep('create')]);
  const page = (offset: number, end: number, origin = 'project-file') =>
    files.observe(p, {
      path: 'data.csv',
      fileSha256: textDigest('data'),
      origin,
      offset,
      end,
      totalChars: 4,
    });
  const input = { ...p, steps: p.steps.map((s) => ({ ...s, status: 'completed' as const })) };
  const submit = () => files.prepareUpdate(p, input, [evidence('data')]);
  page(0, 4);
  files.observe(p, undefined, {
    status: 'applied',
    files: [{ path: 'data.csv', before: null, after: 'data' }],
  });
  page(0, 4, 'tool-archive');
  assert.throws(submit, /read_file.*offset=0/);
  page(0, 2);
  assert.throws(submit, /read_file.*offset=2/);
  page(2, 4);
  assert.throws(() => files.prepareUpdate(p, input, [evidence('new')]));
  submit()();
  const done = (await files.reconcile(p, async () => evidence('data'), at))!;
  assert.deepEqual(
    done.map((s) => s.id),
    ['verify', 'one'],
  );
  assert(done.every((s) => s.status === 'completed' && validPlanCompletion(s)));
});

test('a pending predecessor without a matching operation cannot donate a read, even when its bytes match later', () => {
  const files = new ActPlanFiles();
  const p = plan([
    fileStep('create'),
    { ...fileStep('read'), id: 'verify', dependsOn: ['one'], status: 'pending' },
  ]);
  const input = { ...p, steps: p.steps.map((s) => ({ ...s, status: 'completed' as const })) };
  const submit = () => files.prepareUpdate(p, input, [evidence('data')]);
  files.observe(p, {
    path: 'data.csv',
    fileSha256: textDigest('data'),
    offset: 0,
    end: 4,
    totalChars: 4,
  });
  files.observe(p, undefined, {
    status: 'partial',
    files: [{ path: 'data.csv', before: null, after: 'data' }],
  });
  assert.throws(submit, /缺少本轮匹配/);
  files.observe(p, undefined, {
    status: 'applied',
    files: [{ path: 'data.csv', before: null, after: 'data' }],
  });
  assert.throws(submit, /read_file.*offset=0/);
});

test('approved progress keeps the objective and checks while binding one real write, one review and an added checksum', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-approved-batch-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const path = 'data.csv';
  const service = new WorkflowService(store);
  const progress = service.planProgress('owner', 'session', 'project', 'run');
  const review = {
    id: 'verify',
    text: '回读 data.csv 重新核算',
    acceptance: '值与原操作一致',
    status: 'pending' as const,
  };
  const beginning = plan([fileStep('create'), review]);
  const files = new ActPlanFiles();
  const original = store.put<AgentPlan>('agent-plan', 'owner', {
    ...beginning,
    approvedAt: at(),
    originRunId: 'run',
  });
  progress.remember(original);
  const absolute = join(dir, path);
  const [tool] = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async (refs) => {
      assert.deepEqual(refs, [{ kind: 'file', ref: path }]);
      return [{ ...evidence('data'), projectRef: path, ref: absolute }];
    },
    {
      deliveryRoot: dir,
      gameTeamActive: false,
      originRunId: 'run',
      actFiles: files,
      planProgress: progress,
    },
  );
  const submit = (sha256: string) =>
    tool.execute(
      'call',
      {
        objective: 'Abbreviated report',
        steps: [
          {
            ...fileStep('create'),
            status: 'completed',
            expectedEvidence: [{ kind: 'file', ref: absolute, sha256 }],
          },
          {
            ...review,
            action: 'read',
            text: '回读 data.csv 的 SHA',
            acceptance: '核算',
            target: { path: absolute },
            status: 'completed',
            expectedEvidence: [{ kind: 'file', ref: absolute, sha256 }],
          },
        ],
      },
      new AbortController().signal,
    );
  files.observe(original, undefined, {
    status: 'applied',
    files: [{ path, before: null, after: 'data' }],
  });
  assert((await submit(textDigest('data')!)).details.failed);
  files.observe(original, {
    path,
    fileSha256: textDigest('data'),
    offset: 0,
    end: 4,
    totalChars: 4,
  });
  assert((await submit(textDigest('wrong')!)).details.failed);
  assert.deepEqual(progress.read(), original);
  assert(!(await submit(textDigest('data')!)).details.failed);
  const saved = progress.read()!;
  assert.equal(saved.objective, original.objective);
  assert.equal(saved.steps[1].acceptance, review.acceptance);
  assert(
    saved.steps.every((s) => validPlanCompletion(s) && s.completion?.evidence[0].ref === absolute),
  );
  assert.throws(
    () =>
      tool.prepareArguments!({
        objective: 'Draft',
        steps: [step, { ...review, dependsOn: ['one'] }],
      }),
    /文字步骤.*dependsOn/,
  );
});

test('late read and write bindings may share a path, never a stale, ambiguous or unrelated receipt', () => {
  const files = new ActPlanFiles();
  const path = 'data.csv';
  const read = { ...step, id: 'read', text: 'Read back', status: 'pending' as const };
  const p = plan([step, read, { ...read, id: 'other' }]);
  const write = { ...fileStep('create'), status: 'completed' as const };
  const review = {
    ...fileStep('read'),
    text: read.text,
    id: 'read',
    status: 'completed' as const,
    dependsOn: ['one'],
  };
  const submit = (steps: PlanStep[]) => files.prepareUpdate(p, plan(steps), [evidence('final')]);
  files.observe(p, undefined, {
    status: 'applied',
    files: [{ path, before: null, after: 'original' }],
  });
  assert.throws(() => submit([write, review]), /写入后文件有变化.*read_file/);
  const page = (offset: number, end: number) =>
    files.observe(p, { path, fileSha256: textDigest('final'), offset, end, totalChars: 5 });
  page(0, 2);
  assert.throws(() => submit([write, review]), /offset=2/);
  page(2, 5);
  assert.throws(() => submit([write, review, { ...review, id: 'other' }]));
  assert.throws(() => submit([write, { ...review, acceptance: 'new assignment' }]));
  assert.throws(() => submit([write, { ...review, dependsOn: ['other'] }]));
  assert.throws(() => submit([write, { ...write, id: 'other' }, review]));
  submit([write, review])();
});

test('deferred Act file checks require the original prerequisite, full post-write readback, and a fresh source check', async () => {
  const files = new ActPlanFiles();
  const source = planToolSteps(
    [{ ...step, id: 'source', action: 'read', target: { path: 'input.txt' } }],
    undefined,
  )[0];
  const writer = { ...fileStep('create'), dependsOn: ['source'], status: 'pending' as const };
  const readback = {
    ...fileStep('read'),
    id: 'review',
    dependsOn: ['one'],
    status: 'pending' as const,
  };
  const p = plan([source, writer, readback]);
  const submit = (sourceText = 'source', override: Partial<PlanStep> = {}) =>
    files.prepareUpdate(
      p,
      {
        ...p,
        steps: p.steps.map((s) => ({
          ...s,
          status: 'completed',
          ...(s.id === 'source' ? override : {}),
        })),
      },
      [{ ...evidence(sourceText), ref: 'input.txt' }, evidence('data')],
    );
  const page = (path: string, text: string, end = text.length) =>
    files.observe(p, {
      path,
      fileSha256: textDigest(text),
      offset: 0,
      end,
      totalChars: text.length,
    });
  files.observe(p, undefined, {
    status: 'applied',
    files: [{ path: 'data.csv', before: null, after: 'data' }],
  });
  assert.throws(() => submit(), /read_file/);
  page('data.csv', 'data', 2);
  page('input.txt', 'source');
  assert.throws(() => submit(), /完整回读产物/);
  page('data.csv', 'data');
  assert.throws(() => submit('source', { status: 'pending' }));
  assert.throws(() => submit('source', { target: { path: 'other.txt' } }));
  assert.throws(() => submit('old source'));
  assert.equal(
    (await files.reconcile(
      p,
      async (path) =>
        path === 'data.csv' ? evidence('data') : { ...evidence('source'), ref: path },
      at,
    ))![1].status,
    'pending',
  );
  submit()();
});

test('a plain named source binds only its own earlier authenticated read and cannot unlock a file dependency as text', async (t) => {
  const files = new ActPlanFiles();
  const source = { ...step, text: 'Review input data.csv now' };
  const p = plan([source]);
  const done = { ...fileStep('read'), text: source.text, status: 'completed' as const };
  const bind = () => files.prepareUpdate(p, plan([done]), [evidence('data')]);
  const page = (path: string, offset: number, end: number) =>
    files.observe(p, { path, fileSha256: textDigest('data'), offset, end, totalChars: 4 });
  page('other.csv', 0, 4);
  assert.throws(bind);
  page('data.csv', 0, 2);
  assert.throws(bind, /offset=2/);
  page('data.csv', 2, 4);
  bind()();
  files.observe(plan([done]), undefined, {
    status: 'applied',
    files: [{ path: 'data.csv', before: 'data', after: null }],
  });
  assert.throws(() => files.assertCompletion(done, [evidence('data')]));
  const dir = await mkdtemp(join(tmpdir(), 'plan-dependency-'));
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const service = new WorkflowService(store);
  const [tool] = workflowTools(service, 'owner', 'session', 'project', true, [], async () => [], {
    gameTeamActive: false,
  });
  const write = { ...fileStep('create'), id: 'write', status: 'pending', dependsOn: ['one'] };
  const submit = (s: PlanStep) =>
    tool.execute('call', { objective: 'task', steps: [s, write] }, new AbortController().signal);
  const invalid = await submit(source);
  assert(invalid.details.failed);
  assert.match(JSON.stringify(invalid.content), /文字步骤.*前置证据/);
  assert.equal(service.view('owner', 'session').plan, undefined);
  assert(
    !(await submit({ ...source, action: 'read', target: { path: 'input.txt' } })).details.failed,
  );
});

test('an applied overwrite is never creation proof and binds only an explicit, matching edit correction', async () => {
  const files = new ActPlanFiles();
  const path = 'data.csv';
  const original = plan([fileStep('create')]);
  const proposed = { ...fileStep('create'), status: 'completed' as const };
  const edit = {
    ...proposed,
    action: 'edit' as const,
    expectedEvidence: [{ kind: 'file' as const, ref: path, sha256: textDigest('new')! }],
  };
  const submit = (s: PlanStep, result = 'new') =>
    files.prepareUpdate(original, plan([s]), [evidence(result)]);
  for (const change of [
    { status: 'partial' as const, files: [{ path, before: 'old', after: 'new' }] },
    { status: 'applied' as const, files: [{ path, before: 'old', after: 'old' }] },
  ]) {
    files.observe(original, undefined, change);
    assert.throws(() => submit(edit), /缺少本轮匹配/);
  }
  files.observe(original, undefined, {
    status: 'applied',
    files: [{ path, before: 'old', after: 'new' }],
  });
  assert.equal(await files.reconcile(original, async () => evidence('new'), at), undefined);
  assert.throws(() => submit(proposed), /不能作为 create.*action=edit.*不要重复写入/);
  for (const invalid of [
    { ...edit, id: 'someone-else' },
    { ...edit, acceptance: 'different work' },
    { ...edit, target: { path: 'other.csv' } },
    { ...edit, dependsOn: ['different'] },
    {
      ...edit,
      expectedEvidence: [{ kind: 'file' as const, ref: path, sha256: textDigest('wrong')! }],
    },
  ])
    assert.throws(() => submit(invalid));
  assert.throws(() => submit(edit, 'stale'));
  submit(edit)();
  files.assertCompletion(edit, [evidence('new')]);
  assert.throws(() => files.assertCompletion(proposed, [evidence('new')]));
});

test('an input read, dependent rule read, edit and new readback keep separate verified versions', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'plan-versioned-'));
  const store = new Store(join(dir, 'local.sqlite'));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const service = new WorkflowService(store);
  const progress = service.planProgress('owner', 'session', 'project', 'run');
  const files = new ActPlanFiles();
  const path = 'data.csv';
  const source = 'rules.txt';
  const steps: PlanStep[] = [
    {
      ...fileStep('read'),
      status: 'pending',
      expectedEvidence: [{ kind: 'file', ref: path, sha256: textDigest('old')! }],
    },
    {
      ...fileStep('read'),
      id: 'rules',
      status: 'pending',
      target: { path: source },
      dependsOn: ['one'],
      expectedEvidence: [{ kind: 'file', ref: source, sha256: textDigest('rule')! }],
    },
    { ...fileStep('edit'), id: 'write', status: 'pending', dependsOn: ['rules'] },
    { ...fileStep('read'), id: 'verify', status: 'pending', dependsOn: ['write'] },
  ];
  let actual = 'old';
  const verify = async (ref: string) => ({
    ...evidence(ref.endsWith(source) ? 'rule' : actual),
    projectRef: ref.endsWith(source) ? source : path,
    ref: join(dir, ref.endsWith(source) ? source : path),
  });
  const [tool] = workflowTools(
    service,
    'owner',
    'session',
    'project',
    false,
    [],
    async (refs) => Promise.all(refs.map((e) => verify(e.ref))),
    { gameTeamActive: false, originRunId: 'run', actFiles: files, planProgress: progress },
  );
  const submit = (count: number) =>
    tool.execute(
      'call',
      {
        objective: 'Prepare report',
        steps: steps.map((s, i) => (i < count ? { ...s, status: 'completed' } : s)),
      },
      new AbortController().signal,
    );
  const read = (path: string, text: string) =>
    files.observe(progress.read(), {
      path,
      fileSha256: textDigest(text),
      offset: 0,
      end: text.length,
      totalChars: text.length,
    });
  assert(!(await submit(0)).details.failed);
  read(path, 'old');
  assert((await submit(2)).details.failed);
  read(source, 'rule');
  assert(!(await submit(2)).details.failed);
  files.observe(progress.read(), undefined, {
    status: 'applied',
    files: [{ path, before: 'old', after: 'new' }],
  });
  actual = 'new';
  assert((await submit(4)).details.failed);
  read(path, actual);
  const done = await submit(4);
  assert(!done.details.failed, JSON.stringify(done.content));
  const saved = progress.read()!;
  assert.deepEqual(
    saved.steps.map((s) => s.completion?.evidence[0].sha256),
    ['old', 'rule', 'new', 'new'].map(textDigest),
  );
  assert.equal(await files.reconcile(saved, verify, at), undefined);
  actual = 'external';
  assert((await submit(4)).details.failed);
  assert((await files.reconcile(saved, verify, at))?.every((s) => s.status === 'pending'));
});
