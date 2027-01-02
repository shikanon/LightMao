import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import { Account, type Work } from '../apps/agent/personal/account.ts';
import { reviewMaterial, assess } from '../apps/agent/personal/evaluation.ts';
import type { AgentGoal, Run } from '../packages/shared/types.ts';
import { OperationJournal, externalOperationSummary } from '../apps/agent/operation-journal.ts';
import { operationView } from '../apps/agent/operation-view.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { mainReviewSnapshot } from '../apps/agent/goal-review-host.ts';
import { buildGoalReviewPrompt } from '../apps/agent/goal-supervisor-protocol.ts';
import { readbackDigest, type ExternalIntent } from '../apps/agent/external-operation-evidence.ts';

const initial = {
  ownerId: 'owner',
  projectId: 'project',
  sessionId: 'session',
  revision: 1,
  runId: 'first',
  goalId: 'goal',
  workId: 'work',
  workRevision: 1,
  requireExternal: true,
};
const account = 'author-123';
const batch = Array.from({ length: 8 }, (_, i) => ({
  account,
  action: 'publish',
  object: 'short-' + i,
  state: 'scheduled',
}));
const rows = batch.map(({ object, state }, i) => ({ title: object, state, id: 'post-' + i }));
const result = JSON.stringify({
  structuredContent: { account, rows },
  diagnostics: 'PRIVATE_PAYLOAD',
});

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'lm-external-'));
  const store = new Store(join(folder, 'db.sqlite'));
  const archive = new ToolContextArchive(store);
  t.after(async () => {
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  function run(override: Partial<typeof initial> = {}) {
    const scope = { ...initial, ...override };
    const journal = new OperationJournal(store, scope, ['mcp_jobs_query']);
    const summary = () => externalOperationSummary(store, scope);
    const observe = (
      name: string,
      id: string,
      text: string,
      details: Record<string, unknown> = { outcome: 'completed' },
    ) => {
      const d = archive.save(
        scope,
        { id, name, arguments: {} },
        { content: [{ type: 'text', text }], details },
        !!details.failed,
        new Date().toISOString(),
      );
      journal.observe(d, details);
      return 'r_' + d.id.slice(0, 12);
    };
    const confirm = async (
      actual: ExternalIntent,
      evidence: string,
      businessId?: string,
      status = 'confirmed',
    ) => {
      const ref = summary().items.find((item) => item.object === actual.object)!.ref;
      const r = await journal.tool.execute('check', {
        ids: [ref],
        actual,
        status,
        evidence,
        businessId,
        finding: 'checked platform record',
      });
      return !(r.details as { failed?: boolean }).failed;
    };
    return { journal, observe, summary, confirm };
  }
  return { store, run };
}

test('amending a Work item preserves write fences but requires fresh verification of the original record', async (t) => {
  const { run, store } = await fixture(t);
  const first = run();
  const args = { command: 'same operation', lightmaoIntents: [batch[0]] };
  assert.equal(first.journal.start('write', 'bash', args), undefined);
  first.observe('bash', 'write', 'ignored', { status: 'exited', exit_code: 0 });
  const original = first.observe('mcp_jobs_query', 'proof', result);
  assert(await first.confirm(batch[0], original, 'post-0'));
  const old = first.summary();
  const edited = run({ runId: 'new', workRevision: 2 });
  assert.equal(edited.summary().confirmed, 0);
  assert(edited.journal.externalIssue());
  assert.match(edited.journal.start('replay', 'bash', args)!, /勿重发/);
  assert.match(edited.journal.start('skip', 'bash', { command: args.command })!, /勿重发/);
  assert.match(
    edited.journal.start('switch', 'mcp_jobs_post', { lightmaoIntent: batch[0] })!,
    /跳过/,
  );
  const list = (await edited.journal.tool.execute('list', { status: 'list' })).content[0];
  assert(list.type === 'text');
  assert.equal(JSON.parse(list.text).earlier[0].businessId, 'post-0');
  const early = edited.observe('mcp_jobs_query', 'early', result);
  await edited.journal.tool.execute('recheck', { status: 'record_pending', intents: [batch[0]] });
  assert.equal(edited.summary().unknown, 1);
  assert(!(await edited.confirm(batch[0], original)));
  assert(!(await edited.confirm(batch[0], early)));
  const unrelated = edited.observe(
    'mcp_jobs_query',
    'wrong',
    account + ' short-0 scheduled post-9',
  );
  assert(!(await edited.confirm(batch[0], unrelated, 'post-9')));
  assert(!(await edited.confirm(batch[0], unrelated)));
  const fresh = edited.observe('mcp_jobs_query', 'fresh', result);
  assert(await edited.confirm(batch[0], fresh));
  assert.equal(edited.summary().items[0].businessId, 'post-0');
  assert.equal(edited.summary().items[0].evidenceRef, fresh);
  assert.notEqual(edited.summary().items[0].ref, old.items[0].ref);
  assert.equal(edited.summary().confirmed, 1);
  assert.equal(edited.journal.externalIssue(), undefined);
  assert.deepEqual(first.summary(), old);
  assert.equal(externalOperationSummary(store, { ...initial, workId: 'other' }).confirmed, 0);
  assert.equal(
    externalOperationSummary(store, { ...initial, workRevision: undefined }).confirmed,
    0,
  );
  const restarted = run({ runId: 'restarted', workRevision: 2, goalId: 'next' });
  assert.equal(restarted.summary().confirmed, 1);
  assert.match(restarted.journal.start('forgot', 'bash', { command: args.command })!, /勿重发/);
});

test('a previous unknown write remains fenced until a read-only check in the current revision', async (t) => {
  const { run } = await fixture(t);
  const first = run();
  const args = { command: 'simulated', lightmaoIntents: [batch[0]] };
  first.journal.start('interrupted', 'bash', args);
  const id = first.summary().items[0].ref;
  const next = run({ runId: 'new', workRevision: 2, goalId: 'new-goal' });
  assert(next.journal.required);
  assert.match(next.journal.start('blocked', 'bash', args)!, /勿重发/);
  const proof = next.observe('mcp_jobs_query', 'new-proof', result);
  const resolution = await next.journal.tool.execute('lookup', {
    ids: [id],
    actual: batch[0],
    status: 'confirmed',
    evidence: proof,
    businessId: 'post-0',
    finding: 'checked after amendment',
  });
  assert(!(resolution.details as { failed?: boolean }).failed);
  assert.equal(next.summary().confirmed, 1);
  assert.equal(first.summary().confirmed, 0);
  assert(!next.journal.required && !next.journal.externalIssue());
});

test('8 shell items require distinct native readbacks, survive Goal and Work retries and never count command output', async (t) => {
  const { run, store } = await fixture(t);
  const first = run();
  const args = { command: 'simulated only', lightmaoIntents: batch };
  assert.match(first.journal.externalIssue()!, /读回/);
  assert.equal(first.journal.start('batch', 'bash', args), undefined);
  const self = first.observe('bash', 'batch', result, { status: 'exited', exit_code: 0 });
  assert.equal(first.summary().confirmed, 0);
  assert.equal(first.summary().unknown, 8);
  assert(!(await first.confirm(batch[0], self)));
  const incomplete = first.observe(
    'mcp_jobs_query',
    'list',
    JSON.stringify({ structuredContent: { account, rows: rows.slice(0, 7) } }),
  );
  for (let i = 0; i < 7; i++) assert(await first.confirm(batch[i], incomplete, rows[i].id));
  assert(!(await first.confirm(batch[7], incomplete)));
  assert.equal(first.summary().confirmed, 7);
  assert.equal(first.summary().unknown, 1);
  assert(first.journal.required && first.journal.externalIssue());
  const second = run({ runId: 'second' });
  assert.match(second.journal.start('lost', 'bash', { command: args.command })!, /勿重发/);
  assert.match(second.journal.start('retry', 'powershell', args)!, /整批未执行/);
  assert.match(second.journal.start('again', 'mcp_send', { lightmaoIntent: batch[0] })!, /已核实/);
  const third = run({ runId: 'third', goalId: 'replacement', revision: 2 });
  assert.equal(third.summary().confirmed, 7);
  assert(third.journal.required);
  assert.match(
    third.journal.start('same', 'bash', {
      lightmaoIntents: [{ ...batch[7], state: 'published' }],
    })!,
    /勿重发/,
  );
  const proof = third.observe('mcp_jobs_query', 'full', result);
  assert(!(await third.confirm(batch[7], proof, rows[0].id)));
  assert(await third.confirm(batch[7], proof, rows[7].id));
  assert.equal(third.summary().confirmed, 8);
  assert(!third.journal.required && !third.journal.externalIssue());
  assert.equal(externalOperationSummary(store, { ...initial, ownerId: 'other' }).confirmed, 0);
  assert.equal(externalOperationSummary(store, { ...initial, sessionId: 'other' }).confirmed, 0);
  assert.equal(externalOperationSummary(store, { ...initial, projectId: 'other' }).confirmed, 0);
  assert.equal(
    run({ runId: 'other', workId: 'another', goalId: 'unrelated' }).summary().confirmed,
    0,
  );
  const stale = second.observe('mcp_jobs_query', 'stale', result);
  assert(!(await second.confirm(batch[7], stale, rows[7].id)));
  assert.equal(second.summary().confirmed, 8);
});

test('a write acknowledgement, checked output, stale browser view or saved snapshot cannot confirm an external operation', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, confirm, summary } = run();
  const args = { lightmaoIntent: batch[0] };
  let live = {
    call: 'old',
    source: 'https://platform.invalid',
    text: JSON.stringify({ text: account + '\nshort-0 scheduled post-0', controls: [] }),
  };
  const browser = { name: 'browser_observe', [operationView]: () => live };
  journal.bind(browser as unknown as Parameters<typeof journal.bind>[0]);
  const old = observe('browser_observe', 'old', 'redacted', { observed: true });
  assert.equal(journal.start('post', 'mcp_jobs_post', args), undefined);
  const write = observe(
    'mcp_jobs_post',
    'post',
    JSON.stringify({
      structuredContent: {
        id: 'post-0',
        account,
        title: 'short-0',
        state: 'scheduled',
      },
    }),
  );
  assert.equal(summary().pending, 1);
  assert(!(await confirm(batch[0], write, 'post-0')));
  assert(!(await confirm(batch[0], old, 'post-0')));
  live.call = 'snapshot';
  assert(
    !(await confirm(
      batch[0],
      observe('browser_observe', 'snapshot', 'redacted', { observed: true, readOnly: true }),
    )),
  );
  live.call = 'new';
  const fresh = observe('browser_observe', 'new', 'redacted', { observed: true });
  live.call = 'later';
  assert(!(await confirm(batch[0], fresh)));
  assert(
    await confirm(
      batch[0],
      observe('browser_observe', 'later', 'redacted', { observed: true }),
      'post-0',
    ),
  );
  assert(!journal.externalIssue());
});

test('a missing registration can only be backfilled for readback, and a batch collision reserves no unrelated items', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, confirm, summary } = run();
  const before = observe('mcp_jobs_query', 'before', result);
  await journal.tool.execute('register', { status: 'record_pending', intents: [batch[0]] });
  assert.equal(summary().unknown, 1);
  assert(!(await confirm(batch[0], before)));
  assert.match(
    journal.start('collision', 'bash', { lightmaoIntents: [batch[1], batch[0]] })!,
    /勿重发/,
  );
  assert.equal(summary().unknown, 1);
  assert.match(
    journal.start('duplicate', 'bash', { lightmaoIntents: [batch[2], batch[2]] })!,
    /重复/,
  );
  const proof = observe('mcp_jobs_query', 'new', result);
  assert(await confirm(batch[0], proof, 'post-0'));
  assert.equal(journal.start('once', 'bash', { lightmaoIntents: [batch[1]] }), undefined);
  observe('bash', 'once', 'ignored', { status: 'exited', exit_code: 0 });
  const repeated = observe('mcp_jobs_query', 'wrong', account + ' short-1 scheduled post-0');
  assert(!(await confirm(batch[1], repeated, 'post-0')));
  assert.equal(summary().confirmed, 1);
  assert.equal(summary().unknown, 1);
  assert(
    (
      await journal.tool.execute('hold', {
        status: 'unverified',
        finding: 'pending original lookup',
      })
    ).content.length,
  );
  assert.equal(journal.finish(), 'unverified');
});

test('no matching object is not proof of non-delivery, a definitive negative permits only the affected retry', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, confirm, summary } = run();
  assert.equal(journal.start('write', 'bash', { lightmaoIntents: batch.slice(0, 2) }), undefined);
  observe('bash', 'write', 'ignored', { status: 'failed', failed: true, exit_code: 1 });
  const failed = { ...batch[1], state: 'rejected' };
  const partial = observe('mcp_jobs_query', 'read', account + ' short-0 scheduled post-0');
  assert(await confirm(batch[0], partial, 'post-0'));
  assert(!(await confirm(failed, partial, undefined, 'not_applied')));
  const failure = observe('mcp_jobs_query', 'negative', account + ' short-1 rejected');
  assert(await confirm(failed, failure, undefined, 'not_applied'));
  assert.equal(summary().failed, 1);
  assert.match(journal.start('retry', 'bash', { lightmaoIntents: batch.slice(0, 2) })!, /确认/);
  assert.equal(journal.start('retry-one', 'bash', { lightmaoIntents: [batch[1]] }), undefined);
  observe('bash', 'retry-one', 'ignored', { status: 'exited', exit_code: 0 });
  assert(await confirm(batch[1], observe('mcp_jobs_query', 'verified', result), 'post-1'));
  assert.equal(summary().confirmed, 2);
  assert(!journal.required && !journal.externalIssue());
});

test('the reviewer receives host-backed item counts without raw provider data or a new account identifier', async (t) => {
  const { run, store } = await fixture(t);
  const { journal, observe, confirm, summary } = run();
  await journal.tool.execute('register', { status: 'record_pending', intents: batch });
  const old = summary().digest;
  assert(await confirm(batch[0], observe('mcp_jobs_query', 'list', result), 'post-0'));
  const s = summary();
  assert.notEqual(old, s.digest);
  const goal: AgentGoal = {
    ...initial,
    id: initial.goalId,
    lastRunId: initial.runId,
    status: 'reviewing',
    provider: 'ark',
    evidencePolicy: 'artifact',
    maxRounds: 8,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    rounds: 1,
    noProgressRounds: 0,
    evidence: [],
    contractHash: 'a'.repeat(64),
    objective: 'Schedule all eight shorts.',
  };
  const input = mainReviewSnapshot(goal, undefined, [], {
    sourceRunId: initial.runId,
    observedAt: new Date().toISOString(),
    projectAccess: 'write',
    permissionMode: 'full',
    authorizedTools: [],
    pendingCapabilityRequests: [],
    externalReceipts: 'unknown',
    externalOperations: s,
  });
  const prompt = buildGoalReviewPrompt(input);
  assert.match(prompt, /post-0/);
  assert.doesNotMatch(prompt, /PRIVATE_PAYLOAD|author-123/);
  assert.equal(input.hostExecution!.externalOperations!.unknown, 7);
  assert.equal(
    externalOperationSummary(store, initial, 'Schedule on ' + account).items.at(-1)
      ?.accountInObjective,
    account,
  );
  input.hostExecution!.externalOperations!.confirmed++;
  assert.throws(() => buildGoalReviewPrompt(input));
});

test('matching rejects rows from other accounts, partial IDs, diagnostics, error results and ambiguous evidence', () => {
  const check = (data: unknown) => readbackDigest(JSON.stringify(data), batch[0], 'post-0');
  assert(check({ content: [{ type: 'text', text: JSON.stringify({ account, rows }) }] }));
  assert.equal(
    readbackDigest(account + ' short-0 draft short-1 scheduled', batch[0], undefined, ['short-1']),
    undefined,
  );
  for (const invalid of [
    { isError: true, structuredContent: { account, rows } },
    { structuredContent: { account, rows: [{ ...rows[0], account: 'wrong' }] } },
    { structuredContent: { account, rows: [{ ...rows[0], state: 'draft' }, rows[1]] } },
    {
      structuredContent: {
        account,
        rows: [{ ...rows[0], state: 'draft', expectedState: 'scheduled' }],
      },
    },
    { structuredContent: { account, rows: [{ ...rows[0], id: 'post-01' }] } },
    { structuredContent: { account, request: rows[0] } },
    { structuredContent: { account, rows: [rows[0], rows[0]] } },
    { text: account + '\nshort-0 draft post-0\nshort-1 scheduled post-1' },
    { text: account + '\nshort-0 scheduled post-01' },
    { text: 'no results', entry: account + ' short-0 scheduled post-0' },
  ])
    assert.equal(check(invalid), undefined);
});

test('host-only declarations stay outside command arguments and a pre-submit read cannot race a write', async (t) => {
  const { run } = await fixture(t);
  const { journal, observe, confirm, summary } = run();
  let sent: unknown;
  const tool = journal.bind({
    name: 'bash',
    label: 'simulate only',
    description: 'never dispatch',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
    execute: async (_id: string, args: unknown) => {
      sent = args;
      return { content: [], details: {} };
    },
  } as unknown as Parameters<typeof journal.bind>[0]);
  assert.match(JSON.stringify(tool.parameters), /lightmaoIntents/);
  const payload = { command: 'never dispatch', lightmaoIntents: [batch[0]] };
  assert.equal(journal.start('in-flight', 'mcp_jobs_query', {}), undefined);
  assert.equal(journal.start('write', 'bash', payload), undefined);
  await tool.execute('write', payload);
  assert.deepEqual(sent, { command: payload.command });
  observe('bash', 'write', 'ignored', { status: 'exited', exit_code: 0 });
  const old = observe('mcp_jobs_query', 'in-flight', result);
  assert(!(await confirm(batch[0], old)));
  const later = observe('mcp_jobs_query', 'later', result);
  assert(await confirm(batch[0], later));
  assert.equal(summary().items[0].evidenceRef, later);
  assert.equal(summary().items[0].method, 'mcp_read');
});

test('waiting for login before any submission can be reported without fabricated records or corrective retries', async (t) => {
  const { run } = await fixture(t);
  const { journal, summary } = run();
  const reply = await journal.tool.execute('hold', {
    status: 'awaiting_user',
    finding: '请本人登录',
  });
  assert(!(reply.details as { failed?: boolean }).failed);
  assert.equal(summary().items.length, 0);
  assert.equal(journal.finish(), 'awaiting_user');
  assert(journal.required);
});

test('large batch summaries keep exact totals and a common digest at different detail limits', async (t) => {
  const { run, store } = await fixture(t);
  const { journal, summary } = run();
  const intents = Array.from({ length: 32 }, (_, i) => ({ ...batch[0], object: 'file-' + i }));
  await journal.tool.execute('register', { status: 'record_pending', intents });
  const compact = summary();
  const extended = externalOperationSummary(store, initial, undefined, 48);
  assert.equal(compact.unknown, 32);
  assert.equal(compact.omitted, 20);
  assert.equal(extended.items.length, 32);
  assert.equal(extended.omitted, 0);
  assert.equal(extended.digest, compact.digest);
});

test('read-only services can supply a remote branch version or sent-message state', () => {
  const git = { account: 'team/repo', action: 'push', object: 'main', state: 'a'.repeat(40) };
  const sent = { account: 'mailbox', action: 'send', object: 'Weekly summary', state: 'Sent' };
  assert(
    readbackDigest(
      JSON.stringify({
        structuredContent: {
          account: git.account,
          branch: git.object,
          sha: git.state,
        },
      }),
      git,
    ),
  );
  assert(
    readbackDigest(
      JSON.stringify({
        structuredContent: {
          account: sent.account,
          subject: sent.object,
          folder: sent.state,
          messageId: 'message-123',
        },
      }),
      sent,
      'message-123',
    ),
  );
});

test('independently verified items cannot satisfy a larger count in a presented personal plan', async (t) => {
  const { run, store } = await fixture(t);
  const first = run();
  const args = { command: 'fixture', lightmaoIntents: [batch[0]] };
  assert.equal(first.journal.start('single', 'bash', args), undefined);
  first.observe('bash', 'single', 'ok', { status: 'exited', exit_code: 0 });
  const list = first.observe('mcp_jobs_query', 'query', result);
  assert(await first.confirm(batch[0], list, rows[0].id));
  assert.equal(first.summary().confirmed, 1);
  assert.equal(first.summary().unknown, 0);
  const next = new OperationJournal(store, { ...initial, runId: 'more', externalCount: 8 }, [
    'mcp_jobs_query',
  ]);
  assert.match(next.externalIssue()!, /8 项.*1 项/);
});

test('personal reviewer must reconcile each external delivery, including the independently inferred count', async (t) => {
  const { store, run } = await fixture(t);
  const { journal, observe, confirm } = run();
  const { ownerId, projectId, sessionId, workId, workRevision, runId } = initial;
  const scope = new Account(store, ownerId, tmpdir(), 'test');
  const work: Work = {
    id: workId,
    projectId,
    projectName: '样例',
    requestId: 'request',
    planId: 'plan',
    version: 1,
    title: '排期',
    sourceIds: ['request'],
    assets: [],
    state: 'assessing',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    root: tmpdir(),
    revision: workRevision,
    intent: 'execute',
    instructions: '请在 ' + account + ' 排期八条视频',
    objective: '排期八条',
    constraints: [],
    acceptance: [],
    externalActions: ['排期八条视频'],
    externalCount: 8,
  };
  const delivery = {
    runId,
    messageId: 'reply',
    text: '全部已排期',
    mode: 'ark' as const,
    files: [],
  };
  const source = { id: runId, projectId, sessionId, toolCount: 3 } as Run;
  const material = () =>
    reviewMaterial(
      scope,
      work,
      delivery,
      source,
      undefined,
      true,
      { read: false, fullDisk: false },
      new AbortController().signal,
    );

  assert.equal(
    journal.start('attempt', 'bash', { command: 'fixture', lightmaoIntents: batch }),
    undefined,
  );
  observe('bash', 'attempt', result, { status: 'exited', exit_code: 0 });
  const proof = observe('mcp_jobs_query', 'query', result);
  for (let i = 0; i < 7; i++) assert(await confirm(batch[i], proof, rows[i].id));
  const pending = await material();
  const verdict = {
    verdict: 'complete' as const,
    reason: '已核对',
    expectedExternalCount: 8,
    refs: pending.input.receipts.map((r) => r.id),
  };
  assert.equal(assess(verdict, pending).verdict, 'insufficient');
  assert(await confirm(batch[7], proof, rows[7].id));
  const ready = await material();
  assert.equal(assess(verdict, ready).verdict, 'insufficient');
  const full = { ...verdict, refs: ready.input.receipts.map((r) => r.id) };
  for (const count of [undefined, 7, 9])
    assert.equal(assess({ ...full, expectedExternalCount: count }, ready).verdict, 'insufficient');
  assert.equal(assess(full, ready).verdict, 'complete');
  assert.equal(assess(full, { ...ready, expected: 9 }).verdict, 'insufficient');
  assert.notEqual(pending.id, ready.id);
});
