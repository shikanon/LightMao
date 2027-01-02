import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { Account, setupIndex } from '../apps/agent/personal/account.ts';
import { memoryTempDir, grantMemoryProject } from './project-memory-fixture.ts';
import {
  idleBudget,
  idleDream,
  personalDreamBudget,
  idlePersonalDream,
  dueDreamScopes,
} from '../apps/agent/dream-idle.ts';
import { reviewedDreamModel } from '../apps/agent/dream-evidence.ts';
import { projectCompletions } from '../apps/agent/dream-completions.ts';
import { completeWithDreamTrace } from '../apps/agent/dream-trace.ts';
import { TraceService } from '../apps/agent/trace.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const owner = 'test',
  project = 'dream',
  session = 'session-1',
  run = 'run-1';
const target = { projectId: project, sessionId: session, runId: run };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const input = { system: 'Only JSON', prompt: '{"samples":[{"traceTarget":0}]}' };
const ask = {
  text: JSON.stringify({ traceRequest: { target: 0, reason: 'evidence', focus: 'failure' } }),
};
const answer = { text: '{"findings":[]}', tokens: 21 };
async function fixture(t: TestContext) {
  const base = await mkdtemp(join(memoryTempDir(), 'dream-schedule-'));
  const root = join(base, 'project');
  await mkdir(root);
  const store = new Store(join(base, 'db'));
  setupIndex(store);
  t.after(async () => {
    store.close();
    await rm(base, { recursive: true, force: true });
  });
  const a = new Account(store, owner, base, 'http://localhost');
  await grantMemoryProject(store, owner, project, root);
  const stamp = ago(240000);
  const messages = [
    { id: 'user', role: 'user', runId: run, text: '请逐页确认文档的页数与目录一致' },
    { id: 'assistant', role: 'assistant', runId: run, text: '已经核对每一页并确认文档完整' },
  ];
  const row = { id: session, projectId: project, updatedAt: stamp, status: 'completed', messages };
  const result = {
    id: run,
    ownerId: owner,
    projectId: project,
    sessionId: session,
    status: 'completed',
    endedAt: stamp,
    text: messages[1].text,
    prompt: messages[0].text,
  };
  store.put('session', owner, row);
  store.put('run', owner, result);
  const due = (id = owner) =>
    store.db
      .prepare(
        `UPDATE records SET data=json_set(data,'$.since',?,'$.nextAt',?,'$.lastAt',0,'$.lastScan',0) WHERE owner=? AND kind='memory-idle-dream'`,
      )
      .run(Date.now() - 3600000, Date.now() - 1, id);
  const log: string[] = [];
  const model = async () =>
    reviewedDreamModel(async ({ prompt }) => {
      log.push(prompt);
      return answer;
    }, 'demo');
  const tick = () =>
    idleDream(
      store,
      owner,
      project,
      root,
      () => true,
      async () => {},
      model,
    );
  return { a, store, root, row, result, due, tick, log, model };
}

test('separate 3h/24h clocks, no calls on empty windows, rename, rejected delivery or an unfinished Goal', async (t) => {
  const { a, store, result, row, due, tick, log, model } = await fixture(t);
  assert.deepEqual(dueDreamScopes(a), { personal: false, projects: [] });
  const now = Date.now();
  const projectBudget = idleBudget(store, owner, project, undefined, false, 3);
  const pa = personalDreamBudget(a, 24);
  assert.ok(projectBudget.nextAt! >= now + 3 * 3600000);
  assert.ok(pa.nextAt! >= now + 24 * 3600000);
  assert.equal(await tick(), undefined);
  assert.deepEqual(log, []);
  due();
  store.put('run', owner, { ...result, status: 'failed' });
  assert.equal(await tick(), undefined);
  store.put('run', owner, { ...result, delivery: { status: 'unverified' } });
  due();
  assert.equal(await tick(), undefined);
  store.put('run', owner, { ...result, goalId: 'goal' });
  const goal = {
    id: 'goal',
    projectId: project,
    sessionId: session,
    status: 'reviewing',
    updatedAt: result.endedAt,
    contractHash: 'v1',
  };
  store.put('agent-goal', owner, goal);
  due();
  assert.equal(await tick(), undefined);
  assert.deepEqual(log, []);
  assert.equal(idleBudget(store, owner, project).runs, 0);
  store.put('agent-goal', owner, { ...goal, status: 'completed' });
  due();
  assert.deepEqual(dueDreamScopes(a), { personal: false, projects: [project] });
  await Promise.all([tick(), tick(), tick()]);
  assert.equal(log.length, 1);
  assert.equal(idleBudget(store, owner, project).tokens, 21);
  assert.equal(personalDreamBudget(a).runs, 0);
  store.put('session', owner, { ...row, title: '改个标题', updatedAt: ago(1000) });
  store.put('agent-goal', owner, { ...goal, status: 'completed', updatedAt: ago(180000) });
  due();
  await tick();
  assert.equal(log.length, 1);
  store.put('run', owner, result);
  due(a.key);
  const personal = () =>
    idlePersonalDream(
      a,
      () => true,
      async () => {},
      model,
    );
  await Promise.all([personal(), personal()]);
  assert.equal(log.length, 2);
  assert.ok(JSON.parse(log[1]).samples[0].fresh);
  assert.equal(personalDreamBudget(a).tokens, 21);
  due(a.key);
  await personal();
  assert.equal(log.length, 2);
  assert.equal(idleBudget(store, owner, project).runs, 1);
  assert.equal(projectCompletions(store, 'wrong', project, 0).length, 0);
});

test('the interval scheduler leaves failed batches retryable, blocks publication after consent changes and skips older tasks', async (t) => {
  const { store, root, due, log, tick } = await fixture(t);
  idleBudget(store, owner, project, undefined, false, 3);
  store.db
    .prepare("UPDATE records SET data=json_set(data,'$.nextAt',0) WHERE kind='memory-idle-dream'")
    .run();
  await tick();
  assert.equal(log.length, 0);
  due();
  const cancel = reviewedDreamModel(async () => {
    idleBudget(store, owner, project, undefined, false, 0);
    return answer;
  }, 'cancel');
  await assert.rejects(
    idleDream(
      store,
      owner,
      project,
      root,
      () => true,
      async () => {},
      async () => cancel,
    ),
    /中止/,
  );
  assert.equal(store.list('dream-consumed-v2', owner).length, 0);
  idleBudget(store, owner, project, undefined, false, 3);
  due();
  await tick();
  assert.equal(log.length, 1);
  assert.equal(store.list('dream-consumed-v2', owner).length, 1);
  due();
  await tick();
  assert.equal(log.length, 1);
});

test('normal generation and untrusted pseudo-requests never open the trace database', async (t) => {
  const { store } = await fixture(t);
  const db = t.mock.method(store.db, 'prepare');
  for (const first of [
    answer,
    { text: '{"traceRequest":{"target":0,"reason":"evidence","focus":"failure","sql":"all"}}' },
  ]) {
    const result = await completeWithDreamTrace(store, owner, async () => first, input, [target]);
    assert.equal(result.reply, first);
    assert.equal(result.supplement, undefined);
  }
  assert.equal(db.mock.callCount(), 0);
  await assert.rejects(
    completeWithDreamTrace(
      store,
      owner,
      async () => ({ text: ask.text.replace('target":0', 'target":1') }),
      input,
      [target],
    ),
    /目标/,
  );
  assert.equal(db.mock.callCount(), 0);
});

test('one authenticated failure window, no raw tool arguments or prompt, no cross-account reads, no recursive requests', async (t) => {
  const { store } = await fixture(t);
  const traces = new TraceService(store);
  const archive = new ToolContextArchive(store);
  traces.start({ owner, project, session, run });
  traces.start({ owner, project, session, run: 'still-running' });
  for (let i = 0; i < 12; i++) {
    const failed = i === 5;
    const name = 'read_file';
    const id = 'call-' + i;
    const detail = archive.save(
      { ownerId: owner, ...target },
      { name, id, arguments: { path: '/home/SECRET/private.txt' } },
      { content: [{ type: 'text', text: failed ? 'ENOENT SECRET' : 'PRIVATE' }], details: {} },
      failed,
      ago(250000 - i),
    );
    traces.event(owner, run, 'tool.finished', { name, toolCallId: id, isError: failed, detail });
  }
  traces.event(owner, run, 'model.request', { prompt: 'PRIVATE' });
  traces.event(owner, run, 'run.finished', { status: 'completed' });
  const inspect = async (who = owner, selected = target) => {
    let count = 0;
    const result = await completeWithDreamTrace(
      store,
      who,
      async ({ prompt }) => {
        if (++count === 1) return ask;
        assert.doesNotMatch(prompt, /SECRET|PRIVATE|model.request|private\.txt/);
        return answer;
      },
      input,
      [selected],
    );
    assert.equal(count, 2);
    return result.supplement as { integrity: string; events: { code: string; check: string }[] };
  };
  const proof = await inspect();
  assert.equal(proof.integrity, 'verified');
  assert.equal(proof.events.length, 8);
  assert.ok(proof.events.some((e) => e.code === 'ENOENT'));
  assert.equal(new Set(proof.events.map((e) => e.check)).size, 1);
  assert.equal(traces.head(owner, 'still-running').status, 'running');
  assert.equal((await inspect('foreign')).integrity, 'unavailable');
  assert.equal(
    (await inspect(owner, { ...target, projectId: 'foreign' })).integrity,
    'unavailable',
  );
  assert.equal(
    (await inspect(owner, { ...target, runId: 'still-running' })).integrity,
    'unavailable',
  );
  store.put('trace-head', owner, { ...traces.head(owner, run), lastHash: 'altered' });
  assert.equal((await inspect()).integrity, 'unavailable');
  await assert.rejects(
    completeWithDreamTrace(store, owner, async () => ask, input, [target]),
    /重复补证/,
  );
});

test('the account-wide cap covers both schedules and leaves unprocessed completions for a later window', async (t) => {
  const { a, due, store, root, log, model } = await fixture(t);
  const { accountDreamLimit, atomic, chargeDreamRequest } =
    await import('../apps/agent/dream-budget.ts');
  idleBudget(store, owner, project, undefined, false, 3);
  personalDreamBudget(a, 3);
  due();
  due(a.key);
  accountDreamLimit(a, 6);
  atomic(store, () => {
    for (let i = 0; i < 4; i++) chargeDreamRequest(a);
  });
  assert.deepEqual(dueDreamScopes(a), { personal: false, projects: [] });
  const tick = () =>
    idleDream(
      store,
      owner,
      project,
      root,
      () => true,
      async () => {},
      model,
      undefined,
      undefined,
      a,
    );
  await tick();
  assert.equal(log.length, 0);
  assert.equal(store.list('dream-consumed-v2', owner).length, 0);
  assert.equal(accountDreamLimit(a, 12).calls, 4);
  await tick();
  assert.equal(accountDreamLimit(a).calls, 5);
  await idlePersonalDream(
    a,
    () => true,
    async () => {},
    model,
  );
  assert.equal(accountDreamLimit(a).calls, 6);
  assert.equal(log.length, 2);
  const other = new Account(store, owner, root, 'http://other');
  assert.equal(accountDreamLimit(other).calls, 0);
  assert.equal(personalDreamBudget(other).intervalHours, 0);
});

test('narrow scope wording is preserved through equivalent version qualifiers', async () => {
  const { preservesHistoryScope, matchesHistoryScope } =
    await import('../apps/agent/dream-evidence.ts');
  assert.equal(
    preservesHistoryScope('仅对红版的终审单据按受理号去重', '仅红版的终审单据按受理号去重'),
    true,
  );
  assert.equal(
    preservesHistoryScope('红版和蓝版终审皆适用', '仅对红版的终审单据按受理号去重'),
    false,
  );
  assert.equal(matchesHistoryScope('仅对红版去重', '本次只核对蓝版'), false);
});

test('an older citation in a multi-run session never borrows a later successful outcome', async (t) => {
  const { store } = await fixture(t);
  const traces = new TraceService(store);
  for (const [id, status] of [
    [run, 'failed'],
    ['newer', 'completed'],
  ]) {
    traces.start({ owner, project, session, run: id });
    traces.event(owner, id, 'run.finished', { status });
  }
  const inspect = async (source?: { kind: 'message'; ref: string }) => {
    const result = await completeWithDreamTrace(
      store,
      owner,
      async ({ prompt }) =>
        prompt === input.prompt
          ? {
              text: JSON.stringify({
                traceRequest: { target: 0, reason: 'counterexample', focus: 'outcome' },
              }),
            }
          : answer,
      input,
      [{ projectId: project, sessionId: session, source }],
    );
    return result.supplement as { outcome?: string; integrity: string };
  };
  assert.equal((await inspect({ kind: 'message', ref: 'user' })).outcome, 'failed');
  assert.equal((await inspect()).integrity, 'unavailable');
  assert.equal((await inspect({ kind: 'message', ref: 'deleted' })).integrity, 'unavailable');
});

test('a missed period catches up once and persistent receipts survive restart and project reconfiguration', async (t) => {
  const { store, root, tick, due, log, model } = await fixture(t);
  idleBudget(store, owner, project, undefined, false, 3);
  due();
  await tick();
  assert.equal(log.length, 1);
  const location = store.db.location()!;
  const another = new Store(location);
  try {
    idleBudget(another, owner, project, undefined, false, 24);
    due();
    await idleDream(
      another,
      owner,
      project,
      root,
      () => true,
      async () => {},
      model,
    );
    assert.equal(log.length, 1);
    assert.equal(idleBudget(another, owner, project).runs, 1);
    assert.equal(another.list('dream-consumed-v2', owner).length, 1);
  } finally {
    another.close();
  }
});

test('a due batch presents only its eight claimed runs and retains the rest after a later failure', async (t) => {
  const { store, row, result, tick, due, log } = await fixture(t);
  idleBudget(store, owner, project, undefined, false, 3);
  const messages = [];
  for (let i = 1; i <= 13; i++) {
    const id = 'run-' + i;
    const prompt = '请核对目标任务编号 ' + i;
    const text = '已核对并完成结果编号 ' + i;
    store.put('run', owner, {
      ...result,
      id,
      prompt,
      text,
      status: i === 13 ? 'failed' : 'completed',
      endedAt: ago(500000 - i * 1000),
    });
    messages.push(
      { id: 'u' + i, runId: id, role: 'user', text: prompt },
      { id: 'a' + i, runId: id, role: 'assistant', text },
    );
  }
  store.put('session', owner, { ...row, messages, status: 'failed' });
  assert.equal(projectCompletions(store, owner, project, 0).length, 12);
  for (const [start, end] of [
    [1, 8],
    [9, 12],
  ]) {
    due();
    await tick();
    const { samples } = JSON.parse(log.at(-1)!);
    const texts = new Set(samples.map((s: { text: string }) => s.text));
    assert.equal(texts.size, (end - start + 1) * 2);
    for (let i = start; i <= end; i++) {
      assert.ok(texts.has('请核对目标任务编号 ' + i));
      assert.ok(texts.has('已核对并完成结果编号 ' + i));
    }
    const consumed = store.list<{ fingerprint: string }>('dream-consumed-v2', owner);
    assert.equal(consumed.length, end);
    assert.equal(new Set(consumed.map((c) => c.fingerprint)).size, log.length);
  }
  due();
  assert.equal(await tick(), undefined);
  assert.equal(log.length, 2);
});

test('missing source stays unconsumed, does not starve later work, and re-enters on source restoration', async (t) => {
  const { store, row, result, tick, due, log } = await fixture(t);
  idleBudget(store, owner, project, undefined, false, 3);
  for (let i = 0; i < 8; i++) {
    const id = 'missing' + i;
    store.put('run', owner, { ...result, id, sessionId: id, endedAt: ago(450000) });
    store.put('session', owner, { ...row, id, messages: [] });
  }
  due();
  await tick();
  assert.equal(log.length, 0);
  assert.equal(store.list('dream-consumed-v2', owner).length, 0);
  assert.equal(store.list('dream-deferred-v1', owner).length, 8);
  due();
  await tick();
  assert.equal(store.list('dream-consumed-v2', owner).length, 1);
  store.put('session', owner, {
    ...row,
    id: 'missing0',
    updatedAt: ago(165000),
    messages: row.messages.map((m) => ({ ...m, runId: 'missing0' })),
  });
  due();
  await tick();
  assert.equal(store.list('dream-consumed-v2', owner).length, 2);
  assert.equal(store.list('dream-deferred-v1', owner).length, 7);
});

test('missing business diagnostics retain failure and successful recheck without leaking their content', async (t) => {
  const { store, log, due, tick } = await fixture(t);
  const archive = new ToolContextArchive(store),
    trace = new TraceService(store);
  idleBudget(store, owner, project, undefined, false, 3);
  trace.start({ owner, project, session, run });
  const steps = [
    ['test', 'CSV_INVALID_ENCODING SECRET', true],
    ['bash', '已转换为可读取的格式', false],
    ['test', 'OK', false],
    ...Array.from({ length: 10 }, () => ['read_file', '随后读取无关文件', false]),
  ] as [string, string, boolean][];
  for (const [i, [name, text, isError]] of steps.entries()) {
    const toolCallId = 'action' + i;
    const detail = archive.save(
      { ownerId: owner, ...target },
      { id: toolCallId, name, arguments: { command: 'private command' } },
      { content: [{ type: 'text', text }], details: { status: 'exited' } },
      isError,
      ago(300000 - i),
    );
    trace.event(owner, run, 'tool.finished', { name, toolCallId, detail, isError });
  }
  trace.append(owner, run, {
    kind: 'goal.acceptance',
    name: '复验',
    spanId: run,
    status: 'accepted',
    payload: {},
  });
  trace.event(owner, run, 'run.finished', { status: 'completed' });
  due();
  await tick();
  assert.equal(log.length, 1);
  assert.doesNotMatch(log[0], /SECRET|private command/);
  const { samples, traces, checks } = JSON.parse(log[0]);
  const [failed, changed, verified] = traces[0].steps;
  assert.equal(failed.outcome, 'failed');
  assert.equal(changed.name, 'bash');
  assert.equal(verified.check, failed.check);
  assert.equal(verified.outcome, 'completed');
  assert.ok(
    samples.some((s: { text: string; contextOnly?: boolean }) => s.text === 'OK' && s.contextOnly),
  );
  assert.ok(samples.some((s: { outcome: string }) => s.outcome === 'failed'));
  assert.ok(checks[0].events.some((s: { kind: string }) => s.kind === 'goal.acceptance'));
  for (const focus of ['outcome', 'verification', 'failure']) {
    const result = await completeWithDreamTrace(
      store,
      owner,
      async ({ prompt }) =>
        prompt === input.prompt
          ? { text: JSON.stringify({ traceRequest: { target: 0, focus, reason: 'evidence' } }) }
          : answer,
      input,
      [target],
    );
    const proof = result.supplement as {
      events: { kind: string; tool?: string; result?: string }[];
    };
    assert.deepEqual(
      proof.events.filter((e) => e.tool === 'test').map((e) => e.result),
      ['failed', 'tool_completed'],
    );
    assert.ok(proof.events.some((e) => e.kind === 'goal.acceptance'));
  }
});
