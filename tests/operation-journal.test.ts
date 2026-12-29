import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Run } from '../packages/shared/types.ts';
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
    const journal = new OperationJournal(store, current, ['mcp_query']);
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

test('resumed Act must check interrupted external work even across tool changes, without tying unrelated tasks to it', async t => {
  const {store,archive} = await fixture(t);
  const source = {...scope,goalId:undefined};
  const original = new OperationJournal(store,source);
  assert.equal(original.start('publish','mcp_submit',{item:5}),undefined);
  const next = {...source,runId:'new'};
  assert.equal(new OperationJournal(store,next).required,false);
  const resumed = new OperationJournal(store,next,['mcp_query'],[source.runId]);
  assert.equal(resumed.required,true);
  assert.match(resumed.start('retry','browser_action',click)!,/勿重发/);
  assert.match(resumed.start('retry-other','mcp_different',{item:42})!,/勿重发/);
  assert.equal(resumed.start('query','mcp_query',{item:5}),undefined);
  const meta = {outcome:'completed'};
  const check = archive.save(next,{id:'query',name:'mcp_query',arguments:{item:5}},
    {content:[{type:'text',text:'success'}],details:meta},false,new Date().toISOString());
  resumed.observe(check,meta);
  const [op] = store.list<{id:string}>('external-operation-v1');
  await resumed.tool.execute('verify',{status:'confirmed',ids:[op.id],finding:'present',evidence:check.id});
  assert.equal(resumed.required,false);
  assert.equal(resumed.start('other','browser_action',click),undefined);
  assert.match(resumed.start('already-done','mcp_submit',{item:5})!,/已核实完成/);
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
  first.journal.start('rpc', 'mcp_publish', args);
  const next = run('restart');
  const id = next.journal
    .start('duplicate', 'mcp_publish', { item: 5, secret: 'private-marker' })!
    .split(' ')[0];
  assert(!JSON.stringify(store.list('external-operation-v1')).includes('private-marker'));
  assert.equal(next.journal.start('query', 'mcp_query', args), undefined);
  const proof = next.observe('mcp_query', 'query', { outcome: 'completed' });
  assert(await next.resolve('not_applied', [id], proof));
  assert(next.journal.required, 'non-delivery alone is not completion');
  assert.equal(next.journal.start('corrected', 'mcp_publish', args), undefined);
  const sent = next.observe('mcp_publish', 'corrected', { outcome: 'completed', dispatched: true });
  assert(!(await next.resolve('confirmed', [sent], proof)));
  const latest = next.observe('mcp_query', 'later', { outcome: 'completed' });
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
  const proof = observe('computer_observe', 'read', { observed: true });
  assert(await resolve('confirmed', [id], proof));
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
  const evidence = second.observe('mcp_query', 'check', { outcome: 'completed' });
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
