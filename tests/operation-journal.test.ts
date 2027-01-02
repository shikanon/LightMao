import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
import { operationView } from '../apps/agent/operation-view.ts';
import { OperationJournal } from '../apps/agent/operation-journal.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';

const scope = {
  ownerId: 'owner',
  projectId: 'proj',
  runId: 'run',
  sessionId: 'one',
  goalId: 'goal',
  revision: 1,
};
const click = { action: 'click', ref: 'b1', view: 'v1' };
async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'lm-operations-'));
  const store = new Store(join(folder, 'db.sqlite'));
  const archive = new ToolContextArchive(store);
  t.after(async () => {
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  const run = (id = 'run', ownerId = 'owner', sessionId = 'one') => {
    const current = { ...scope, runId: id, ownerId, sessionId };
    const journal = new OperationJournal(store, current, [
      'mcp_query',
      'mcp_jobs_query',
      'mcp_weather_read',
    ]);
    const observe = (name: string, id: string, meta: Record<string, unknown>, content = 'ok') => {
      const d = archive.save(
        current,
        { id, name, arguments: {} },
        { content: [{ type: 'text', text: content }], details: meta },
        !!meta.failed,
        new Date().toISOString(),
      );
      journal.observe(d, meta);
      return 'r_' + d.id.slice(0, 12);
    };
    const resolve = async (status: string, ids: string[], evidence: string) => {
      const result = await journal.tool.execute('resolve', {
        status,
        ids,
        evidence,
        finding: 'verified against the target',
        businessId: '42',
      });
      return !(result.details as { failed?: boolean }).failed;
    };
    return { journal, observe, resolve };
  };
  return { store, archive, run };
}

test('resumed Act must check interrupted external work even across tool changes, without tying unrelated tasks to it', async (t) => {
  const { store, archive } = await fixture(t);
  const source = { ...scope, goalId: undefined };
  const original = new OperationJournal(store, source);
  assert.equal(original.start('publish', 'mcp_jobs_submit', { item: 5 }), undefined);
  const next = { ...source, runId: 'new' };
  assert.equal(new OperationJournal(store, next).required, false);
  const resumed = new OperationJournal(store, next, ['mcp_jobs_query'], [source.runId]);
  assert.equal(resumed.required, true);
  assert.match(resumed.start('retry', 'browser_action', click)!, /勿重发/);
  assert.match(resumed.start('retry-other', 'mcp_different', { item: 42 })!, /勿重发/);
  assert.equal(resumed.start('query', 'mcp_jobs_query', { item: 5 }), undefined);
  const meta = { outcome: 'completed' };
  const check = archive.save(
    next,
    { id: 'query', name: 'mcp_jobs_query', arguments: { item: 5 } },
    { content: [{ type: 'text', text: 'success' }], details: meta },
    false,
    new Date().toISOString(),
  );
  resumed.observe(check, meta);
  const [op] = store.list<{ id: string }>('external-operation-v1');
  await resumed.tool.execute('verify', {
    status: 'confirmed',
    ids: [op.id],
    finding: 'present',
    evidence: check.id,
  });
  assert.equal(resumed.required, false);
  assert.equal(resumed.start('other', 'browser_action', click), undefined);
  assert.match(resumed.start('already-done', 'mcp_jobs_submit', { item: 5 })!, /已核实完成/);
});

test('lost response survives a new Goal round, only later live evidence can resolve it', async (t) => {
  const { run, store } = await fixture(t);
  const first = run();
  const before = first.observe('browser_observe', 'open', { observed: true });
  assert.equal(first.journal.start('a', 'browser_action', click), undefined);
  const id = first.observe('browser_action', 'a', {
    outcome: 'unknown',
    failed: true,
    dispatched: true,
  });
  assert.equal(await first.resolve('confirmed', [id], before), false);
  assert(!run('other', 'otherUser').journal.available);
  assert(!run('other', 'owner', 'elsewhere').journal.available);
  const next = run('next');
  assert(next.journal.required);
  assert.match(next.journal.start('again', 'browser_action', { ...click, view: 'v2' })!, /勿重发/);
  const cached = next.observe('browser_observe', 'cached', { readOnly: true });
  assert(!(await next.resolve('confirmed', [id], cached)));
  const file = next.observe('read_file', 'file', {});
  assert(!(await next.resolve('confirmed', [id], file)));
  const fresh = next.observe('browser_observe', 'now', { observed: true });
  assert(await next.resolve('confirmed', [id], fresh));
  assert.equal(next.journal.required, false);
  assert(!run('last').journal.required);
  assert.match(JSON.stringify(store.list('external-operation-v1')), /businessId":"42/);
});

test('request isolation, crash before receipt and verified non-delivery allow only the corrected retry', async (t) => {
  const { run, store } = await fixture(t);
  const first = run(),
    args = { secret: 'private-marker', item: 5 };
  first.journal.start('rpc', 'mcp_jobs_publish', args);
  const next = run('restart');
  const id = next.journal
    .start('duplicate', 'mcp_jobs_publish', { item: 5, secret: 'private-marker' })!
    .split(' ')[0];
  assert(!JSON.stringify(store.list('external-operation-v1')).includes('private-marker'));
  assert.equal(next.journal.start('query', 'mcp_jobs_query', args), undefined);
  const proof = next.observe('mcp_jobs_query', 'query', { outcome: 'completed' });
  assert(await next.resolve('not_applied', [id], proof));
  assert(next.journal.required, 'non-delivery alone is not completion');
  assert.equal(next.journal.start('corrected', 'mcp_jobs_publish', args), undefined);
  const sent = next.observe('mcp_jobs_publish', 'corrected', {
    outcome: 'completed',
    dispatched: true,
  });
  assert(!(await next.resolve('confirmed', [sent], proof)));
  const unrelated = next.observe('mcp_jobs_query', 'unrelated', { outcome: 'completed' });
  assert(!(await next.resolve('confirmed', [sent], unrelated)));
  assert.equal(next.journal.start('later', 'mcp_jobs_query', { item: 5 }), undefined);
  const latest = next.observe('mcp_jobs_query', 'later', { outcome: 'completed' });
  assert(await next.resolve('confirmed', [sent], latest));
  assert(!next.journal.required);
});

test('invalid file input never locks out a retry, upload needs independent follow-up evidence', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, resolve } = run();
  const args = { ...click, action: 'upload', paths: ['first', 'second'] };
  journal.start('bad', 'computer_action', args);
  observe('computer_action', 'bad', { notExecuted: true, dispatched: false, failed: true });
  assert.equal(journal.start('ok', 'computer_action', { ...args, paths: ['first'] }), undefined);
  const id = observe('computer_action', 'ok', { observed: true, dispatched: true });
  assert(!(await resolve('confirmed', [id], id)));
  assert.equal(journal.finish(), 'retry');
  assert.equal(journal.finish(), 'unverified');
  const result = { text: '已发布。' } as Run;
  journal.hold(result);
  assert.equal(result.status, 'interrupted');
  assert.equal(result.delivery?.status, 'unverified');
  assert.equal(result.text, '');
  const proof = observe('computer_observe', 'read', { observed: true }, 'first');
  assert(await resolve('confirmed', [id], proof));
  assert(journal.required, 'the other file still needs a receipt');
  assert.equal(journal.start('ok2', 'computer_action', { ...args, paths: ['second'] }), undefined);
  const second = observe('computer_action', 'ok2', { observed: true, dispatched: true });
  const both = observe('computer_observe', 'both', { observed: true }, 'first, second');
  assert(await resolve('confirmed', [second], both));
  assert(!journal.required);
});

test('long diagnostics remain indexed and pageable in batches, without replay', async (t) => {
  const { archive } = await fixture(t);
  const body = 'START' + 'x'.repeat(18000) + 'END';
  for (let i = 0; i < 14; i++) {
    const detail = archive.save(
      scope,
      { name: 'browser_open', id: String(i), arguments: {} },
      {
        content: [{ type: 'text', text: body }],
        details: {
          failed: true,
          code: 'ERR_FIXTURE',
          stage: 'opening',
          attempts: 3,
          dispatched: false,
        },
      },
      true,
      new Date().toISOString(),
    );
    const text = archive.modelText(detail);
    assert.match(text, /ERR_FIXTURE/);
    assert.match(text, /attempts=3/);
    assert.match(text, /not_executed/);
  }
  let offset: number | null = 0;
  const ids = new Set<string>();
  do {
    const page = await archive.reader(scope).execute('read', { failuresOnly: true, offset });
    const result = JSON.parse((page.content[0] as { text: string }).text);
    for (const row of result.rows) {
      ids.add(row.ref);
      assert.equal(row.diagnostic.attempts, 3);
      assert(
        archive
          .read(scope.ownerId, scope.projectId, row.ref, { view: 'result', offset: 18000 })
          .text.endsWith('END'),
      );
    }
    offset = result.nextOffset;
  } while (offset !== null);
  assert.equal(ids.size, 14);
});

test('stable intent fences a tool switch across sessions and checks account, object and delivery state', async (t) => {
  const { run, store } = await fixture(t);
  const intent = { account: 'creator-7', object: 'video-2026', action: 'publish', state: 'public' };
  const first = run();
  first.journal.start('c', 'browser_action', { ...click, lightmaoIntent: intent });
  const id = first.observe('browser_action', 'c', {
    outcome: 'unknown',
    failed: true,
    dispatched: true,
  });
  const second = run('again', 'owner', 'other-session');
  assert.match(second.journal.start('rpc', 'mcp_publish', { lightmaoIntent: intent })!, /勿重发/);
  second.observe('mcp_publish', 'rpc', { failed: true });
  const evidence = second.observe(
    'mcp_query',
    'check',
    { outcome: 'completed' },
    'creator-7 video-2026 public',
  );
  const verify = async (actual: typeof intent) => {
    const result = await second.journal.tool.execute('proof', {
      ids: [id],
      status: 'confirmed',
      actual,
      evidence,
      finding: 'lookup',
      businessId: '42',
      link: 'https://example.org/post/42?session=must-not-persist#private',
    });
    return !(result.details as { failed?: boolean }).failed;
  };
  for (const actual of [
    { ...intent, account: 'wrong-user' },
    { ...intent, object: 'another-video' },
    { ...intent, state: 'draft' },
    { ...intent, state: 'under_review' },
  ]) {
    assert(!(await verify(actual)));
    assert(second.journal.required);
  }
  assert(await verify(intent));
  assert(!second.journal.required);
  const [record] = store.list<{ link: string; checkedAt: string; actual: unknown }>(
    'external-operation-v1',
  );
  assert.equal(record.link, 'https://example.org/post/42');
  assert.deepEqual(record.actual, intent);
  assert.ok(Date.parse(record.checkedAt));
  const later = run('new-round');
  assert.match(
    later.journal.start('again', 'computer_action', { ...click, lightmaoIntent: intent })!,
    /跳过重复执行/,
  );
  later.observe('computer_action', 'again', { failed: true });
  assert(!later.journal.required);
});

test('a successful sibling does not hide a failed query with different arguments', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, resolve } = run();
  journal.start('first', 'mcp_query', { page: 1 });
  const first = observe('mcp_query', 'first', { failed: true, dispatched: false, readOnly: true });
  journal.start('second', 'mcp_query', { page: 2 });
  const other = observe('mcp_query', 'second', { outcome: 'completed' });
  assert(journal.required);
  assert(!(await resolve('confirmed', [first], other)));
  assert(await resolve('diagnosed', [], first));
  assert(!journal.required);
});

async function lookupFixture(t: TestContext) {
  const { store, archive } = await fixture(t);
  const current = { ...scope, goalId: undefined };
  const journal = new OperationJournal(store, current);
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>, details: Record<string, unknown>, unavailable = false) => {
    const id = String(++seq);
    assert.equal(journal.start(id, name, args), undefined);
    const receipt = archive.save(
      current,
      { id, name, arguments: args },
      { content: [{ type: 'text', text: 'lookup test' }], details },
      !!details.failed,
      new Date().toISOString(),
    );
    journal.observe(receipt, details, unavailable);
    return receipt.id;
  };
  const resolve = async (status: string, ids: string[], evidence: string) => {
    const r = await journal.tool.execute('resolve', { status, ids, evidence, finding: 'checked' });
    return (r.content[0] as { text: string }).text;
  };
  const record = (id: string) =>
    store.get<{
      id: string;
      lookupOnly?: boolean;
      state: string;
      evidence?: string;
    }>('operation-failure-v1', id, current.ownerId)!;
  return { current, store, archive, journal, call, resolve, record };
}

test('archive page corrections are linked to their receipt without blocking delivery or appearing in the verification queue', async (t) => {
  const { current, store, journal, call, record } = await lookupFixture(t);
  const ref = call('read_file', { path: 'a' }, {});
  const other = call('read_file', { path: 'b' }, {});
  const failure = call('read_tool_result', { ref, offset: 999 }, { failed: true });
  assert(!journal.required);
  assert.equal(journal.finish(), undefined);
  assert.equal(journal.hint(), '');
  const list = await journal.tool.execute('list', { status: 'list' });
  assert.deepEqual(JSON.parse((list.content[0] as { text: string }).text).operations, []);
  call('read_tool_result', {}, {});
  call('read_tool_result', { ref: other }, {});
  assert.equal(record(failure).state, 'failed');
  const corrected = call('read_tool_result', { ref, offset: 0, limit: 10 }, {});
  assert.equal(record(failure).state, 'superseded');
  assert.equal(record(failure).evidence, corrected);
  assert(!new OperationJournal(store, current).required);
});

test('unavailable originals survive resume and cannot be cleared by a read of a different receipt', async (t) => {
  const { current, store, journal, call, record } = await lookupFixture(t);
  const ref = 'a'.repeat(64);
  const denied = call('read_tool_result', { ref }, { failed: true }, true);
  call('read_tool_result', { ref: 'b'.repeat(64) }, {});
  assert(journal.required);
  assert.equal(record(denied).lookupOnly, false);
  assert(new OperationJournal(store, current).required);
  const restored = call('read_tool_result', { ref, limit: 10 }, {});
  assert.equal(record(denied).evidence, restored);
  assert(!journal.required);
  assert(!new OperationJournal(store, current).required);
});

test('a successful archive lookup can repair an invalid ref but cannot verify a command or an external submission', async (t) => {
  const { journal, call, resolve, record } = await lookupFixture(t);
  const command = call(
    'bash',
    { command: 'fixture' },
    { failed: true, status: 'failed', exit_code: 1 },
  );
  const sent = call('browser_action', click, { dispatched: true });
  const failure = call('read_tool_result', { ref: 'invalid' }, { failed: true });
  const listed = call('read_tool_result', {}, {});
  const proof = call('read_tool_result', { ref: sent }, { observed: true });
  assert(!journal.hint().includes('read_tool_result'));
  assert.match(await resolve('superseded', [failure], listed), /一条有效成功回执/);
  assert.match(await resolve('superseded', [failure], proof + '、' + listed), /多份证据/);
  assert.match(await resolve('confirmed', [sent], proof), /不能证明/);
  assert.match(await resolve('superseded', [command], proof), /不能证明/);
  assert.match(await resolve('diagnosed', [failure], proof), /单条失败回执/);
  assert.match(await resolve('diagnosed', [failure, command], failure), /每次只诊断一个/);
  await journal.tool.execute('blocked', { status: 'blocked', finding: 'waiting for confirmation' });
  assert.equal(JSON.parse(await resolve('superseded', [failure.slice(0, 12)], proof.slice(0, 12))).remaining, 2);
  assert.equal(record(failure).evidence, proof);
  const invalid = call('read_tool_result', { ref: 'invalid-2' }, { failed: true });
  assert.match(await resolve('superseded', [invalid], proof), /操作前/);
  assert.equal(JSON.parse(await resolve('diagnosed', [invalid], invalid.slice(0, 12))).remaining, 2);
  assert.equal(record(command).state, 'failed');
  assert(journal.required);
  assert.equal(journal.finish(), 'blocked');
});

test('missing process IDs and old archive errors do not block a resumed run, but real exit failures do', async (t) => {
  const { current, store, journal, call, record } = await lookupFixture(t);
  const missing = call(
    'process_read',
    { process_id: 'placeholder' },
    { failed: true, code: 'PROCESS_NOT_FOUND', notExecuted: true },
  );
  const invalid = call('read_tool_result', { ref: 'invalid' }, { failed: true });
  assert(!journal.required);
  assert.equal(journal.hint(), '');
  const restart = () =>
    new OperationJournal(store, { ...current, runId: 'next' }, [], [current.runId]);
  assert(!restart().required);
  // Legacy records only have the structured host code on the original tool detail.
  for (const id of [missing, invalid]) {
    const legacy = record(id);
    delete legacy.lookupOnly;
    store.put('operation-failure-v1', current.ownerId, legacy);
  }
  assert(!restart().required);
  call(
    'process_read',
    { process_id: 'real' },
    { failed: true, process_id: 'real', status: 'failed', exit_code: 42 },
  );
  call(
    'process_read',
    { process_id: 'other' },
    { process_id: 'other', status: 'exited', exit_code: 0 },
  );
  assert(journal.required);
  assert(restart().required);
  assert.equal(journal.finish(), 'retry');
  assert.equal(journal.finish(), 'failed');
});

test('a structured job ID can confirm a write receipt, arbitrary response text cannot', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, resolve } = run();
  journal.start('a', 'mcp_submit', { item: 'first' });
  const first = observe(
    'mcp_submit',
    'a',
    { outcome: 'completed', dispatched: true },
    JSON.stringify({ structuredContent: { jobId: '42', status: 'created' } }),
  );
  assert(await resolve('confirmed', [first], first));
  journal.start('b', 'mcp_submit', { item: 'second' });
  const second = observe(
    'mcp_submit',
    'b',
    { outcome: 'completed', dispatched: true },
    JSON.stringify({ structuredContent: { jobId: '43', note: '42' } }),
  );
  assert(!(await resolve('confirmed', [second], second)));
  assert(journal.required);
});

test('a user handoff and an unverified result do not turn into a completed delivery', async (t) => {
  const { run } = await fixture(t);
  for (const status of ['partial', 'awaiting_user', 'blocked', 'unverified']) {
    const { journal, observe } = run(status, 'owner', status);
    journal.start('op', 'computer_action', click);
    const id = observe('computer_action', 'op', {
      outcome: 'unknown',
      failed: true,
      dispatched: true,
    });
    await journal.tool.execute('record', { status, finding: '请完成账号登录，继续核对原订单' });
    assert.equal(journal.finish(), status);
    const record = { text: '发布成功' } as Run;
    journal.hold(record);
    assert.equal(record.status, 'interrupted');
    assert.equal(record.delivery?.status, status);
    assert.equal(record.text, '');
    assert.match(record.error!, /继续核对原订单/);
    assert.ok(record.error?.includes(id));
  }
});

test('an unrelated lookup cannot confirm uploads or release an unknown write for retry', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, resolve } = run();
  const upload = (file: string) => {
    const arg = { action: 'upload', ref: 'u1', path: file };
    assert.equal(journal.start(file, 'browser_action', arg), undefined);
    return observe('browser_action', file, { dispatched: true });
  };
  const a = upload('A.mp4'),
    b = upload('B.mp4');
  const weather = observe('mcp_weather_read', 'weather', { outcome: 'completed' }, 'sunny');
  assert(!(await resolve('confirmed', [a, b], weather)));
  assert(!(await resolve('not_applied', [a], weather)));
  assert.match(
    journal.start('again', 'browser_action', {
      action: 'upload',
      ref: 'changed',
      paths: ['A.mp4'],
    })!,
    /勿重发/,
  );
  const suffix = observe('browser_observe', 'suffix', { observed: true }, 'BA.mp4');
  assert(!(await resolve('confirmed', [a], suffix)));
  const partial = observe('browser_observe', 'one', { observed: true }, 'A.mp4');
  assert(!(await resolve('confirmed', [a, b], partial)));
  const result = (await journal.tool.execute('list', { status: 'list' })).content[0];
  assert(result.type === 'text');
  assert.equal(JSON.parse(result.text).operations.length, 2);
  const both = observe('browser_observe', 'two', { observed: true }, 'A.mp4, B.mp4');
  assert(await resolve('confirmed', [a, b], both));
  assert(!journal.required);
});

test('not_applied needs the matching account and actual object even within the same MCP provider', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe } = run();
  const intent = { account: 'creator-1', object: 'video-66', action: 'post', state: 'published' };
  const args = { lightmaoIntent: intent };
  journal.start('publish', 'mcp_jobs_post', args);
  const original = observe('mcp_jobs_post', 'publish', {
    failed: true,
    dispatched: true,
    outcome: 'unknown',
  });
  const verify = async (evidence: string, actual: typeof intent) => {
    const r = await journal.tool.execute('verify', {
      ids: [original],
      status: 'not_applied',
      actual,
      evidence,
      finding: 'no submission',
    });
    return !(r.details as { failed?: boolean }).failed;
  };
  const actual = { ...intent, state: 'missing' };
  const weather = observe('mcp_weather_read', 'weather', { outcome: 'completed' }, 'sunny');
  assert(!(await verify(weather, actual)));
  const wrong = observe('mcp_jobs_query', 'wrong', { outcome: 'completed' }, 'creator-1 video-99');
  assert(!(await verify(wrong, actual)));
  const right = observe(
    'mcp_jobs_query',
    'right',
    { outcome: 'completed' },
    'creator-1 video-66 missing',
  );
  assert(!(await verify(right, { ...actual, account: 'creator-2' })));
  assert(!(await verify(right, intent)));
  assert.match(journal.start('repeat', 'mcp_jobs_post', args)!, /勿重发/);
  assert(await verify(right, actual));
  assert.equal(journal.start('again', 'mcp_jobs_post', args), undefined);
});

test('failed upload preflight cannot be hidden by a different successful upload', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, resolve } = run();
  const a = { action: 'upload', path: 'A.mp4' };
  journal.start('a', 'browser_action', a);
  const failed = observe('browser_action', 'a', { failed: true, filesDispatched: false });
  journal.start('b', 'browser_action', { action: 'upload', path: 'B.mp4' });
  const other = observe('browser_action', 'b', { dispatched: true });
  const proof = observe('browser_observe', 'read', { observed: true }, 'B.mp4');
  assert(await resolve('confirmed', [other], proof));
  assert(journal.required);
  assert(!(await resolve('superseded', [failed], other)));
  const resumed = run('resumed');
  assert(resumed.journal.required);
  assert.equal(resumed.journal.start('retry', 'browser_action', a), undefined);
  const sent = resumed.observe('browser_action', 'retry', { dispatched: true });
  const ok = resumed.observe('browser_observe', 'after', { observed: true }, 'A.mp4');
  assert(await resumed.resolve('confirmed', [sent], ok));
  assert(!resumed.journal.required);
  assert(!run('last').journal.required);
});

test('manual continuation and restart follow the same failed and confirmed receipts, without affecting new work', async (t) => {
  const { store, archive } = await fixture(t);
  const create = (id: string, previous: string[] = []) => {
    const s = { ...scope, goalId: undefined, runId: id };
    store.put('run', s.ownerId, {
      id,
      projectId: s.projectId,
      sessionId: s.sessionId,
      workMode: 'act',
      status: 'interrupted',
    });
    const journal = new OperationJournal(store, s, [], previous);
    const call = (
      name: string,
      id: string,
      args: Record<string, unknown>,
      details: Record<string, unknown>,
      text = 'ok',
    ) => {
      assert.equal(journal.start(id, name, args), undefined);
      const d = archive.save(
        s,
        { name, id, arguments: args },
        { content: [{ type: 'text', text }], details },
        !!details.failed,
        new Date().toISOString(),
      );
      journal.observe(d, details);
      return d.id;
    };
    return { journal, call };
  };
  const original = create('original');
  const submit = { action: 'upload', ref: 'old', path: 'video.mp4' };
  const id = original.call('browser_action', 'a', submit, { dispatched: true });
  const proof = original.call('browser_observe', 'verify', {}, { observed: true }, 'video.mp4');
  await original.journal.tool.execute('v', {
    status: 'confirmed',
    ids: [id],
    evidence: proof,
    finding: 'accepted',
  });
  assert(!original.journal.required);
  const command = { command: 'build --fixture' };
  const failure = original.call('bash', 'build', command, {
    failed: true,
    exit_code: 1,
    status: 'exited',
  });
  const ls = original.call('list_files', 'ls', {}, {});
  const refused = await original.journal.tool.execute('s', {
    status: 'superseded',
    ids: [failure],
    finding: 'ok',
    evidence: ls,
  });
  assert.equal((refused.details as { failed?: boolean }).failed, true);
  const otherCommand = original.call(
    'bash',
    'unrelated',
    { command: 'pwd' },
    { status: 'exited', exit_code: 0 },
  );
  const unrelated = await original.journal.tool.execute('s2', {
    status: 'superseded',
    ids: [failure],
    finding: 'unrelated',
    evidence: otherCommand,
  });
  assert.equal((unrelated.details as { failed?: boolean }).failed, true);
  const fresh = create('fresh');
  assert(!fresh.journal.required);
  const continued = create('continued');
  assert.throws(() => continued.journal.resume('nonexistent'));
  assert.deepEqual(continued.journal.resume('original'), {
    resumed: true,
    pending: 1,
    confirmed: 1,
  });
  assert.match(
    continued.journal.start('again', 'browser_action', { ...submit, ref: 'new' })!,
    /已核实/,
  );
  const restored = create('restored', ['continued']);
  assert(restored.journal.required);
  assert.match(restored.journal.start('dup', 'browser_action', submit)!, /已核实/);
  restored.call('bash', 'still-building', command, {
    process_id: 'build1',
    status: 'running',
    exit_code: null,
  });
  assert(restored.journal.required);
  restored.call(
    'process_read',
    'retry',
    { process_id: 'build1' },
    { process_id: 'build1', status: 'exited', exit_code: 0 },
  );
  assert(!restored.journal.required);
  assert(!create('later', ['original']).journal.required);
  assert.equal(fresh.journal.start('different-task', 'browser_action', submit), undefined);
});

test('driver-provided identity binds controls across refresh and allows navigation while checking an interrupted write', async (t) => {
  const { run, store, archive } = await fixture(t);
  const action = { action: 'click', ref: 'node-1:click', view: 'v1' };
  let source = 'https://creator.example',
    control = 'Confirm',
    call = 'old',
    text = 'unrelated';
  const bound = (journal: OperationJournal, name: string) => {
    const tool = {
      name,
      label: name,
      description: '',
      parameters: { type: 'object', properties: {} },
      [operationView]: () => ({ source, control, call, text }),
      execute: async (_: string, args: unknown) => ({ content: [], details: args }),
    };
    return journal.bind(tool as unknown as Parameters<OperationJournal['bind']>[0]);
  };
  const orig = run();
  bound(orig.journal, 'browser_action');
  orig.journal.start('post', 'browser_action', action);
  const id = orig.observe('browser_action', 'post', {
    outcome: 'unknown',
    failed: true,
    dispatched: true,
  });
  const next = { ...scope, runId: 'restored' };
  const journal = new OperationJournal(store, next, [], [scope.runId]);
  const input = bound(journal, 'browser_action');
  bound(journal, 'browser_observe');
  const changed = { ...action, ref: 'node-7:click', view: 'v2' };
  assert.match(journal.start('repeat', 'browser_action', changed)!, /勿重发/);
  assert.match(
    journal.start('same', 'browser_action', { ...changed, lightmaoLookup: id })!,
    /勿重发/,
  );
  assert.equal(
    journal.start('filter', 'browser_action', { action: 'fill', ref: 'f1', text: 'order number' }),
    undefined,
  );
  control = 'Find order';
  const lookup = { ...changed, lightmaoLookup: id };
  assert.equal(journal.start('lookup', 'browser_action', lookup), undefined);
  assert.deepEqual((await input.execute('lookup', lookup)).details, changed);
  const verify = async () => {
    const meta = { observed: true };
    const receipt = archive.save(
      next,
      { name: 'browser_observe', id: call, arguments: {} },
      { content: [{ type: 'text', text: 'redacted' }], details: meta },
      false,
      new Date().toISOString(),
    );
    journal.observe(receipt, meta);
    const r = await journal.tool.execute('resolve', {
      status: 'confirmed',
      ids: [id],
      evidence: receipt.id,
      finding: 'checked',
    });
    return !(r.details as { failed?: boolean }).failed;
  };
  call = 'wrong';
  source = 'https://weather.example';
  assert(!(await verify()));
  call = 'right';
  source = 'https://creator.example';
  text = 'private order';
  assert(await verify());
  assert.doesNotMatch(
    JSON.stringify(store.list('external-operation-v1')),
    /private order|Find order|Confirm|creator\.example/,
  );
});

test('ordinary Act separates optional work from requested actions, including after resume', async t => {
  const { current, store, journal, call } = await lookupFixture(t);
  const failed = { failed: true };
  call('record_progress', {}, failed);
  call('load_capabilities', { memory: { action: 'observe' } }, failed);
  call('bash', { command: 'check', probe: true }, {
    failed: true, probe: true, purpose: 'command', status: 'failed', exit_code: 1,
  });
  assert.equal(journal.required, false);
  assert.equal(new OperationJournal(store, current).required, false);
  assert.equal(store.list('tool-detail', current.ownerId).length, 3);
  call('update_plan', { steps: [] }, failed);
  assert(journal.required);
  assert(new OperationJournal(store, current).required);
  call('update_plan', { steps: [{ id: 'first', status: 'pending' }] }, {});
  assert(!journal.required);
  assert(!new OperationJournal(store, current).required);
  call('load_capabilities', { requirements: [{}] }, failed);
  call('load_capabilities', { memory: { action: 'remember' } }, failed);
  call('load_capabilities', { memory: { action: 'observe' }, filePolicy: {} }, failed);
  call('bash', { command: 'check' }, { failed: true, status: 'failed', exit_code: 1 });
  const run = {} as Run;
  new OperationJournal(store, current).hold(run);
  assert.equal(run.delivery?.refs.length, 4);
  assert.equal(journal.finish(false), 'failed');
});

test('a corrected capture must pass applicable checks on the same path and page', async t => {
  const { call, journal, record } = await lookupFixture(t);
  const target = { path: 'build/frame.png' };
  const bad = call('capture_visual_output',
    { ...target, checks: { maxLoadMs: 6000, solidColor: false } }, { failed: true });
  const good = { basicCheck: { passed: true } };
  call('capture_visual_output', { path: 'build/other.png' }, good);
  call('capture_visual_output', target, { basicCheck: { passed: false } });
  assert(journal.required);
  const proof = call('capture_visual_output', target, good);
  assert.equal(record(bad).evidence, proof);
  assert(!journal.required);
  call('capture_visual_output', { path: 'a.pdf', page: 2, checks: { maxLoadMs: 6000 } }, { failed: true });
  call('capture_visual_output', { path: 'a.pdf', page: 1 }, good);
  assert(journal.required);
  call('capture_visual_output', { path: 'a.pdf', page: 2 }, good);
  assert(!journal.required);
  call('capture_visual_output', { path: 'a.html', checks: { maxLoadMs: 6000 } }, { failed: true });
  call('capture_visual_output', { path: 'a.html' }, good);
  assert(journal.required);
});

test('resume reconciles only later corrections archived in the original run before a journal update', async t => {
  const { store, archive } = await fixture(t);
  const current = { ...scope, goalId: undefined };
  const journal = new OperationJournal(store, current);
  const resume = () => new OperationJournal(store, { ...current, runId: 'next' }, [], [current.runId]);
  let step = 0;
  function save(name: string, args: object, failed: boolean, runId = current.runId) {
    const id = String(++step);
    const details = { failed, basicCheck: { passed: !failed } };
    if (failed) journal.start(id, name, args);
    const d = archive.save({ ...current, runId }, { id, name, arguments: args },
      { content: [{ type: 'text', text: 'archived' }], details }, failed, new Date(step * 1000).toISOString());
    if (failed) journal.observe(d, details);
  }
  save('update_plan', {}, false);
  save('update_plan', {}, true);
  save('update_plan', {}, false, 'other-run');
  assert(resume().required);
  save('update_plan', {}, false);
  assert(!resume().required);
  save('capture_visual_output', { path: 'preview.png', checks: { maxLoadMs: 1000 } }, true);
  save('capture_visual_output', { path: 'other.png' }, false);
  assert(resume().required);
  save('capture_visual_output', { path: 'preview.png' }, false);
  assert(!resume().required);
  assert.equal(store.list('tool-detail', current.ownerId).length, 7);
});

test('replacement commands need a specific failure or the full set of verified outputs, including async receipts', async t => {
  const { call, journal, record, resolve, store, current } = await lookupFixture(t);
  const exit = { status: 'exited', exit_code: 0 };
  const fail = { failed: true, status: 'failed', exit_code: 1 };
  const outputs = ['/first-project/audio.wav', '/first-project/clip.mp4'];
  const one = call('bash', { command: 'original', outputs }, fail);
  const two = call('bash', { command: 'measure' }, fail);
  const unrelated = call('bash', { command: 'pwd' }, exit);
  assert.match(await resolve('superseded', [two], unrelated), /未关联/);
  call('bash', { command: 'corrected', replaces: 'r_' + two.slice(0, 12) },
    { status: 'running', process_id: 'job' });
  assert.equal(record(two).state, 'failed');
  const terminal = call('process_read', { process_id: 'job' }, { ...exit, process_id: 'job' });
  assert.equal(record(two).evidence, terminal);
  call('bash', { command: 'original' }, exit);
  call('bash', { command: 'partial', replaces: one, outputs: [outputs[0]] }, { ...exit, outputs: [outputs[0]] });
  const other = ['/other-project/audio.wav','/other-project/clip.mp4'];
  call('bash', {command:'wrong-project', replaces:one, outputs:other}, {...exit, outputs:other});
  assert.equal(record(one).state, 'failed');
  const final = call('bash', { command: 'alternative', outputs }, { ...exit, outputs });
  assert.equal(record(one).evidence, final);
  assert(!journal.required);
  assert(!new OperationJournal(store, current).required);
});

test('successful alternatives can be linked retrospectively only to real output receipts', async t => {
  const { journal, call, record } = await lookupFixture(t);
  const id = call('bash', { command: 'first' }, { failed: true, status: 'failed', exit_code: 1 });
  const evidence = call('bash', { command: 'alternate', outputs: ['result.wav'] },
    { status: 'exited', exit_code: 0, outputs: ['result.wav'] });
  const link = (path:string) => journal.tool.execute('resolve', {
    status:'superseded', ids:[id], evidence, objects:[path], finding:'已换用另一工具合成并核实了音轨',
  });
  await link('missing.wav');
  assert(journal.required);
  await link('result.wav');
  assert(!journal.required);
  assert.equal(record(id).evidence, evidence);
});

test('a terminal process has one outcome and rereads, probes and older jobs cannot mask a failure', async t => {
  const { journal, call, record, resolve } = await lookupFixture(t);
  const exit = { status: 'exited', exit_code: 0 };
  const running = { process_id: 'earlier', status: 'running' };
  call('bash', { command: 'build' }, running);
  const fail = { failed: true, status: 'failed', exit_code: 1, process_id: 'failed' };
  const id = call('bash', { command: 'build' }, fail);
  const page = call('process_read', { process_id: 'failed' }, fail);
  const prior = call('process_read', { process_id: 'earlier' }, { ...exit, process_id: 'earlier' });
  assert.match(await resolve('superseded', [id], prior), /操作前/);
  call('bash', { command: 'build', probe: true }, { ...exit, probe: true });
  call('bash', { command: 'build' }, { ...exit, run_id: 'another-run' });
  assert.equal(record(id).state, 'failed');
  assert.match(journal.start('bad', 'bash', { command: 'test', replaces: 'missing' })!, /命令未执行/);
  const fixed = call('bash', { command: 'retry', replaces: page }, exit);
  assert.equal(record(id).evidence, fixed);
  call('process_read', { process_id: 'failed' }, fail);
  assert(!journal.required);
});

test('only missing outputs need repair after a partial delivery', async t => {
  const { journal, call, record } = await lookupFixture(t);
  const exit = { status: 'exited', exit_code: 0 };
  const id = call('bash', { command: 'render', outputs: ['script.md', 'clip.mp4'] }, {
    ...exit, failed: true, outputs: ['script.md'], unverified_outputs: ['clip.mp4'],
  });
  const fixed = call('bash', { command: 'finish', outputs: ['clip.mp4'] }, { ...exit, outputs: ['clip.mp4'] });
  assert.equal(record(id).evidence, fixed);
  assert(!journal.required);
});

test('recovery can continue with progress but stops on repeated reports and unrelated reads', async t => {
  const { journal, call, resolve } = await lookupFixture(t);
  const failed = { failed: true, status: 'failed', exit_code: 1 };
  const failures = ['a','b','c','d','e'].map(command => call('bash',{ command },failed));
  const run = {} as Run;
  journal.hold(run);
  assert.equal(run.delivery?.refs.length, 5);
  assert.match(run.error!, /5 项/);
  assert.equal(journal.finish(),'retry');
  for (const id of failures.slice(0,3)) {
    await resolve('diagnosed',[],id);
    assert.equal(journal.finish(),'retry');
  }
  call('read_file',{path:'first'},{});
  assert.equal(journal.finish(),'retry');
  call('read_file',{path:'second'},{});
  assert.equal(journal.finish(),'failed');
});

test('host-deferred memory lookup is diagnostic, re-linked only by the same request after a restart', async t => {
  const { store, archive } = await fixture(t);
  const current = { ...scope, goalId: undefined };
  const journal = new OperationJournal(store, current);
  const input = { query: '工作区导出' };
  journal.deferForPolicy('defer', 'project_memory', input);
  const skipped = archive.save(current, { id: 'defer', name: 'project_memory', arguments: input },
    { content: [{type:'text', text:'Skipped by policy change'}], details:{} }, true, new Date().toISOString());
  journal.observe(skipped, {});
  assert(!journal.required);
  const restored = new OperationJournal(store, current);
  assert(!restored.required);
  const retry = (id: string, args: typeof input) => {
    restored.start(id, 'project_memory', args);
    const d=archive.save(current, { id, name: 'project_memory', arguments: args },
      {content: [{ type:'text',text:'[]' }],details:{}}, false, new Date().toISOString());
    restored.observe(d, {});
    return d.id;
  };
  const entry = () => store.get<{state:string;evidence?:string}>('operation-failure-v1', skipped.id, current.ownerId)!;
  retry('other', {query:'报销'});
  assert.equal(entry().state, 'not_executed');
  const proof=retry('same', input);
  assert.equal(entry().state, 'superseded');
  assert.equal(entry().evidence, proof);
  assert(!new OperationJournal(store, current).required);
});

test('policy deferral never excuses a required file or unknown external action', async t => {
  const { store, archive } = await fixture(t);
  const current = { ...scope, goalId: undefined };
  const journal = new OperationJournal(store, current);
  const input = { path: 'must-read' };
  journal.deferForPolicy('first','read_file',input);
  const skipped=archive.save(current,{id:'first',name:'read_file',arguments:input},
    {content:[],details:{}},true,new Date().toISOString());
  journal.observe(skipped, {});
  assert(journal.required);
  journal.start('again','read_file',input);
  journal.observe(archive.save(current,{id:'again',name:'read_file',arguments:input},
    {content:[],details:{}},false,new Date().toISOString()), {});
  assert(!journal.required);
  journal.deferForPolicy('remote','mcp_jobs_submit',{});
  journal.start('remote','mcp_jobs_submit',{});
  journal.observe(archive.save(current,{id:'remote',name:'mcp_jobs_submit',arguments:{}},
    {content:[],details:{}},true,new Date().toISOString()), {});
  assert(journal.required);
  assert(new OperationJournal(store,current).required);
});

test('accepted corrections close only the matching constraint declarations and retain the original error', async t => {
  const {current, store, journal, call, record}=await lookupFixture(t);
  const filePolicy={mode:'read-only',quote:'不要修改文件'};
  const prior=call('load_capabilities',{filePolicy,requirements:[{action:'deliver',value:'forbid',quote:filePolicy.quote}]},{failed:true});
  call('load_capabilities',{filePolicy:{...filePolicy,paths:['elsewhere']}},{});
  assert(journal.required);
  const fixed=call('load_capabilities',{filePolicy},{});
  assert.equal(record(prior).evidence,fixed);
  assert.equal(record(prior).state,'superseded');
  assert(!new OperationJournal(store,current).required);
  const requirement={action:'test',command:'node check.mjs',value:'require',quote:'node check.mjs'};
  const invalid=call('load_capabilities',{requirements:[requirement,{...requirement,quote:'请检查'}]},{failed:true});
  call('load_capabilities',{requirements:[{...requirement,command:'node other.mjs'}]},{});
  assert(journal.required);
  const good=call('load_capabilities',{requirements:[requirement]},{});
  assert.equal(record(invalid).evidence, good);
  assert(!journal.required);
  call('load_capabilities',{memory:{action:'remember'},filePolicy},{failed:true});
  call('load_capabilities',{filePolicy},{});
  assert(journal.required);
  assert(new OperationJournal(store,current).required);
});

test('the Act plan tool remains available until the rejected revision is replaced',async t=>{
 const {journal,current,store,call}=await lookupFixture(t);
 assert(!journal.needsPlanCorrection);
 call('update_plan',{steps:[]},{failed:true});
 call('update_plan',{steps:[{title:'new'}]},{failed:true});
 assert(journal.needsPlanCorrection);
 assert(new OperationJournal(store,current).needsPlanCorrection);
 call('update_plan',{steps:[{title:'new',status:'pending'}]},{});
 assert(!journal.needsPlanCorrection);
 assert(!new OperationJournal(store,current).needsPlanCorrection);
});

test('a rejected CSV count constraint cannot be erased by later omitting the count', async t=>{
 const {journal,call}=await lookupFixture(t);
 const rule={action:'deliver',value:'require',quote:'请提交 2 行 prices.csv',path:'prices.csv'};
 call('load_capabilities',{requirements:[{...rule,rows:2}]},{failed:true});
 call('load_capabilities',{requirements:[rule]},{});
 assert(journal.required);
});

test('a deferral of list_files matches an omitted root but not a different glob',async t=>{
 const {store,archive}=await fixture(t);
 const current={...scope,goalId:undefined};
 const journal=new OperationJournal(store,current);
 function list(id:string,input:Record<string,unknown>,defer=false){
   if(defer) journal.deferForPolicy(id,'list_files',input);
   else journal.start(id,'list_files',input);
   journal.observe(archive.save(current,{id,name:'list_files',arguments:input},
     {content:[],details:{}},defer,new Date().toISOString()),{});
 }
 list('blocked',{path:'.',glob:'**'},true);
 list('different',{glob:'*.js'});
 assert(journal.required);
 list('same',{glob:'**'});
 assert(!journal.required);
 assert(!new OperationJournal(store,current).required);
});

test('corrections can be split across host-accepted declarations without bypassing any target',async t=>{
 const {journal,call,record,store,current}=await lookupFixture(t);
 const test={quote:'请运行 node test.js',action:'test',command:'node test.js',value:'require'};
 const deliver={quote:'提交 a.json',action:'deliver',path:'a.json',format:'json',value:'require'};
 const filePolicy={quote:'不要删除',mode:'no-delete'};
 const bad=call('load_capabilities',{requirements:[test,{...test,quote:'随后复验'},deliver],filePolicy},{failed:true});
 await new Promise<void>(done=>setTimeout(done,3));
 call('load_capabilities',{requirements:[test]},{});
 call('load_capabilities',{requirements:[deliver]},{});
 assert(journal.required);
 const last=call('load_capabilities',{filePolicy},{});
 assert.equal(record(bad).evidence,last);
 assert(!journal.required);
 assert(!new OperationJournal(store,current).required);
 const {value,...withoutValue}=deliver;
 call('load_capabilities',{requirements:[withoutValue]},{failed:true});
 call('load_capabilities',{requirements:[{...deliver,path:'b.json'}]},{});
 assert(journal.required);
 call('load_capabilities',{requirements:[deliver]},{});
 assert(!journal.required);
});

test('rejected writes preempted by policy still require a real matching write',async t=>{
 const {store,archive}=await fixture(t);
 const current={...scope,goalId:undefined};
 const journal=new OperationJournal(store,current);
 const input={path:'receipt.json',content:'123'};
 journal.deferForPolicy('blocked','write_file',input);
 journal.observe(archive.save(current,{id:'blocked',name:'write_file',arguments:input},
    {content:[],details:{}},true,new Date().toISOString()),{});
 assert(journal.required);
 for(const path of ['somewhere.json','receipt.json']){
   const args={...input,path};
   journal.start(path,'write_file',args);
   journal.observe(archive.save(current,{id:path,name:'write_file',arguments:args},
    {content:[],details:{}},false,new Date().toISOString()),{});
   assert.equal(journal.required,path!=='receipt.json');
 }
 assert(!new OperationJournal(store,current).required);
});

test('a corrected table row estimate preserves the original filter and match count',async t=>{
 const {journal,call,record}=await lookupFixture(t);
 const base={path:'records.tsv',check:{equals:['state=valid'],expectedRows:4,expectedMatched:3}};
 const failed=call('read_file',base,{failed:true});
 call('read_file',{path:base.path},{});
 call('read_file',{...base,check:{...base.check,expectedRows:5,expectedMatched:4}},{});
 assert(journal.required);
 const fixed=call('read_file',{...base,check:{...base.check,expectedRows:5}},{});
 assert.equal(record(failed).evidence,fixed);
 assert(!journal.required);
});

test('metadata discovery failures cannot trap a repaired task or hide an attempted action',async t=>{
 const {journal,call,current,store,archive}=await lookupFixture(t);
 call('load_capabilities',{tools:['example-plugin']},{failed:true});
 call('load_capabilities',{groups:['unknown']},{failed:true});
 const refusal={notExecuted:true,code:'TOOL_UNAVAILABLE'};
 const skipped=archive.save(current,{id:'absent',name:'invoke_capability',arguments:{tool:'read_file'}},
    {content:[],details:refusal},true,new Date().toISOString());
 journal.observe(skipped,refusal);
 assert(!journal.required);
 assert(!new OperationJournal(store,current).required);
 call('load_capabilities',{tools:['example-plugin'],requirements:[{action:'test'}]},{failed:true});
 call('invoke_capability',{tool:'publish'},{failed:true,dispatched:true});
 const run={} as Run;
 new OperationJournal(store,current).hold(run);
 assert.equal(run.delivery?.refs.length,2);
});

test('diagnosed can close a failed local guide read but never an installation or an unknown skill request', async (t) => {
  const { call, resolve } = await lookupFixture(t);
  for (const [name, args] of [
    ['search_capabilities', { query: 'shell' }],
    ['read_skill_resource', { skillId: 'native-shell' }],
  ] as const) {
    const id = call(name, args, { failed: true });
    assert.equal(JSON.parse(await resolve('diagnosed', [id], id)).remaining, 0);
  }
  for (const args of [{ skillId: 'market:sample' }, {}]) {
    const id = call('read_skill_resource', args, { failed: true });
    assert.match(await resolve('diagnosed', [id], id), /不支持 diagnosed/);
  }
});
