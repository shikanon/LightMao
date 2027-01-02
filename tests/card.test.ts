import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { CardService, projectCard } from '../apps/agent/card.ts';
import { CardLink, type CardRequest } from '../apps/web/src/features/card-link.ts';
import { cardPhone } from '../apps/web/src/features/card-phone.ts';
import { emptyCardRef } from '../packages/shared/card.ts';
import type { Run, Session, AgentGoal, WorkflowView } from '../packages/shared/types.ts';

const { cardRequest } = createRequire(import.meta.url)('../apps/desktop/card.cjs');
const owner = 'owner',
  route = 'f'.repeat(32),
  id = 'b'.repeat(32);
const attach = {
  route,
  project: 'project',
  session: 'session',
  accessory: 'a'.repeat(32),
  stop: true,
  direct: true,
};
function fixture(allowStop = true) {
  let time = 0;
  const run = {
    id: 'original',
    projectId: 'project',
    sessionId: 'session',
    status: 'running',
    mode: 'ark',
    workMode: 'act',
    startedAt: '',
    prompt: 'private prompt',
    text: 'private output',
  } as Run;
  const session = {
    id: 'session',
    projectId: 'project',
    activeRunId: run.id,
    title: 'private title',
    status: run.status,
  } as Session;
  const facts = {
    session,
    run,
    projectRevision: 2,
    workflow: { requests: [] } as WorkflowView,
    question: false,
    independent: true,
  };
  const stopped: string[] = [];
  const service = new CardService(
    {
      allowStop,
      read: () => facts,
      run: () => run,
      interrupt: (_, key) => {
        stopped.push(key);
      },
    },
    () => time,
  );
  const card = service.attach(owner, attach).card!;
  const q = {
    id,
    route,
    ctx: card.ctx,
    op: 3,
    rev: card.rev,
    target: card.target,
    permit: card.permit,
  };
  return {
    service,
    card,
    q,
    stopped,
    setTime: (t: number) => {
      time = t;
    },
    facts,
  };
}

test('one permit is consumed once, and the old receipt cannot project over the next run', () => {
  const { service, card, q, stopped, facts } = fixture();
  assert.equal(card.allow, 7);
  assert.doesNotMatch(JSON.stringify(card), /private|original|session|project/);
  const result = service.stop(owner, q);
  assert.equal(result.result?.phase, 1);
  assert.equal(result.card?.rev, card.rev + 1);
  assert.equal(result.card?.permit, emptyCardRef);
  assert.equal(result.card?.allow, 3);
  assert.deepEqual(service.stop(owner, q), result);
  assert.equal(service.stop(owner, { ...q, permit: emptyCardRef }).result?.code, 6);
  assert.equal(service.stop(owner, { ...q, id: 'c'.repeat(32) }).result?.code, 1);
  const first = facts.run;
  first.status = 'cancelled';
  facts.run = { ...first, id: 'next', status: 'running' };
  facts.session.activeRunId = 'next';
  const query = service.query(owner, { id, route, ctx: q.ctx });
  assert.deepEqual(query.result, { id, phase: 2, code: 0 });
  assert.equal(query.card?.state, 1);
  assert.notEqual(query.card?.target, q.target);
  assert.deepEqual(stopped, ['original']);
});

test('disabled control cannot be enabled by a forged attach, including a direct request', () => {
  const { service, card, q, stopped } = fixture(false);
  assert.equal(card.allow, 3);
  assert.equal(card.permit, emptyCardRef);
  assert.equal(service.stop(owner, q).result?.code, 2);
  assert.equal(service.attach(owner, { ...attach, direct: false }).stopGranted, false);
  assert.deepEqual(stopped, []);
});

test('unknown receipt never resubmits and natural completion never reports cancellation', () => {
  const { service, facts, q, setTime, stopped } = fixture();
  service.stop(owner, q);
  const query = () => service.query(owner, { id, route, ctx: q.ctx });
  for (const t of [10000, 20000, 30000]) {
    setTime(t);
    assert.equal(query().result?.phase, 1);
  }
  setTime(35000);
  assert.deepEqual(query().result, { id, phase: 4, code: 7 });
  assert.equal(query().card?.permit, emptyCardRef);
  assert.equal(service.stop(owner, q).result?.phase, 4);
  facts.run.status = facts.session.status = 'completed';
  facts.session.activeRunId = undefined;
  assert.deepEqual(query().result, { id, phase: 2, code: 8 });
  assert.equal(query().card?.state, 5);
  assert.deepEqual(stopped, ['original']);
});

test('a stale context, owner, project, generation or newly delegated task cannot stop a run', () => {
  for (const change of [
    'ttl',
    'run',
    'question',
    'delegate',
    'archive',
    'project',
    'detach',
    'route',
    'owner',
    'scope',
  ]) {
    const { service, q, facts, stopped, setTime } = fixture();
    if (change === 'ttl') setTime(20000);
    if (change === 'run') {
      facts.run.id = 'new';
      facts.session.activeRunId = 'new';
    }
    if (change === 'question') facts.question = true;
    if (change === 'delegate') facts.independent = false;
    if (change === 'archive') facts.session.archivedAt = 'yesterday';
    if (change === 'project') facts.projectRevision++;
    if (change === 'detach') service.detach(owner, { route, ctx: q.ctx });
    if (change === 'route') q.route = 'e'.repeat(32);
    if (change === 'scope') service.attach(owner, { ...attach, stop: false });
    assert.equal(service.stop(change === 'owner' ? 'another' : owner, q).result?.phase, 3, change);
    assert.deepEqual(stopped, []);
  }
});

test('current decisions, approvals, overall goals, cancellation and delivery are separate states', () => {
  const { facts } = fixture();
  const state = () => projectCard(facts).state;
  facts.question = true;
  assert.equal(state(), 2);
  facts.workflow.requests = [{} as WorkflowView['requests'][number]];
  assert.equal(state(), 3);
  facts.workflow.requests = [];
  facts.question = false;
  facts.workflow.goal = { id: 'goal', status: 'reviewing' } as AgentGoal;
  assert.equal(state(), 1);
  facts.run.goalId = 'goal';
  assert.equal(state(), 4);
  facts.workflow.goal.status = 'active';
  assert.equal(projectCard(facts).stop, false);
  facts.session.activeRunId = undefined;
  facts.run.status = facts.session.status = 'completed';
  assert.equal(state(), 1);
  facts.workflow.goal.status = 'completed';
  assert.equal(state(), 5);
  facts.run.goalId = undefined;
  facts.run.delivery = { status: 'partial', refs: [] };
  assert.equal(state(), 10);
  facts.run.delivery.status = 'failed';
  assert.equal(state(), 6);
  facts.session.status = facts.run.status = 'cancelled';
  assert.equal(state(), 7);
});

test('phone uses string fields and owner-scoped typed requests, never forwards watch or an arbitrary action', async () => {
  const { service } = fixture();
  const request = (url: string, body: object) =>
    Promise.resolve(service[url.split('/').at(-1) as 'view'](owner, body));
  const q = {
    action: 'cardAttach',
    cardRoute: route,
    project: 'project',
    session: 'session',
    accessory: id,
    stop: '1',
  };
  const basic = await cardPhone(q, request);
  assert('card' in basic && basic.card?.allow === 3);
  const grant = await cardPhone({ ...q, stopApproved: true, time: 123 }, request);
  assert('card' in grant && grant.card && grant.card.allow === 7 && !('watch' in grant));
  const { ctx, target, permit } = grant.card;
  const stop = {
    action: 'cardCommand',
    cardRoute: route,
    ctx,
    id,
    op: '3',
    rev: '1',
    target,
    permit,
  };
  await assert.rejects(cardPhone({ ...stop, run: 'another' }, request));
  await assert.rejects(cardPhone({ ...stop, rev: '01' }, request));
  await assert.rejects(cardPhone({ ...stop, op: '4' }, request));
  const ack = await cardPhone(stop, request);
  assert('result' in ack && ack.result?.phase === 1);
  const refreshed = await cardPhone(
    { action: 'view', session: 'session', cardRoute: route, cardCtx: ctx },
    request,
  );
  assert('card' in refreshed && refreshed.card?.rev === 2);
  assert.deepEqual(await cardPhone({ action: 'cardDetach', cardRoute: route, ctx }, request), {
    ok: true,
  });
});

test('desktop validates typed IPC and starts the helper only for an explicit scan', () => {
  const { card } = fixture();
  assert.throws(() => cardRequest({ op: 'raw', uuid: 'anything' }, true));
  assert.throws(() => cardRequest({ op: 'state', state: card }, false));
  assert.deepEqual(cardRequest({ op: 'state', state: { ...card, messages: ['secret'] } }, true), {
    op: 'state',
    state: card,
  });
  assert.throws(() => cardRequest({ op: 'connect', id: './arbitrary' }, false));
});

test('direct connection handles reminder, profile receipt, refresh, stop and late reads without a real device', async (t) => {
  const { service, facts, stopped } = fixture();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'window', old);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const work: CardRequest[] = [];
  const calls: string[] = [];
  const link = new CardLink();
  const off = link.mount({
    send: async (input) => {
      work.push(input);
      return { control: true };
    },
    watch: async () => new Promise<void>(() => {}),
    post: async (action, body) => {
      calls.push(action);
      return service[action as 'view'](owner, body);
    },
  });
  t.after(off);
  await link.request({ op: 'connect', id: 'device' });
  link.event({ type: 'ready', rev: 1, caps: 15 });
  link.profile({ name: '轻喵', bio: '简介', link: '', palette: 0 });
  link.event({ type: 'profileResult', id: link.snapshot().profile!, phase: 2, code: 0 });
  assert.equal(link.snapshot().revision, 2);
  await link.attach({ session: 'session', project: 'project', title: 'private title' }, true);
  const card = link.snapshot().state!;
  const base = { ctx: card.ctx, rev: card.rev, target: card.target, permit: emptyCardRef };
  link.event({ type: 'command', command: { ...base, id, op: 2 } });
  assert.equal(link.snapshot().notice, 'session');
  link.dismiss();
  link.event({ type: 'command', command: { ...base, id: 'd'.repeat(32), op: 1 } });
  await setImmediate();
  const stop = { ...base, id: 'c'.repeat(32), op: 3, permit: card.permit };
  link.event({ type: 'command', command: stop });
  link.event({ type: 'command', command: stop });
  await setImmediate();
  assert.equal(link.snapshot().state?.allow, 3);
  assert.deepEqual(stopped, ['original']);
  assert.equal(work.filter((q) => q.op === 'result' && q.phase === 2).length, 2);
  facts.session.activeRunId = undefined;
  facts.run.status = facts.session.status = 'cancelled';
  link.event({ type: 'disconnected', text: 'gone' });
  await setImmediate();
  assert.deepEqual(calls, ['attach', 'view', 'stop', 'detach']);
  assert.equal(link.snapshot().state, undefined);
  assert.equal(link.snapshot().notice, undefined);
});

test('public nickname and avatar have no automatic identity fallback or hidden fields', async () => {
  const { cardName } = await import('../packages/shared/card.ts');
  assert.equal(cardName('你好🧋轻喵'), '你好轻喵');
  assert.equal(cardName('喵'.repeat(16)), '喵'.repeat(12));
  assert.equal(cardName('a'.repeat(30)), 'a'.repeat(24));
  assert.equal(cardName('demo@example.com'), '');
  assert.equal(cardName('+86 138-0000-0000'), '');
  const profile = { id, name: '轻喵', avatar: 1, bio: '', link: '', palette: 0 };
  assert.deepEqual(
    cardRequest({ op: 'profile', profile: { ...profile, email: 'private' } }, false),
    { op: 'profile', profile },
  );
  assert.throws(() => cardRequest({ op: 'profile', profile: { ...profile, avatar: 2 } }, false));
});

test('assistant requires explicit activation and ignores a late reply after independent revoke', async (t) => {
  const link = new CardLink();
  const sent: CardRequest[] = [];
  let requests = 0;
  type Answer = { id: string; status: 'ready'; reply: string };
  let resolve!: (value: Answer) => void;
  const answer = new Promise<Answer>((done) => {
    resolve = done;
  });
  let current = '';
  const actions: string[] = [];
  const off = link.mount({
    send: async (input) => {
      sent.push(input);
      return undefined;
    },
    post: async () => ({ card: null }),
    watch: async () => {},
    ticket: async () => {
      requests++;
      return 'a'.repeat(43);
    },
    ask: async (kind, body) => {
      actions.push(kind);
      if (kind === 'cancel') return { id: current, status: 'failed' };
      current = (body as { id: string }).id;
      return answer;
    },
  });
  t.after(off);
  await link.request({ op: 'connect', id: 'card' });
  link.event({ type: 'ready', rev: 1, caps: 31 });
  link.event({ type: 'speech', turn: 1 });
  assert.equal(requests, 0);
  link.assistant(true);
  link.detach();
  assert.equal(link.snapshot().assistant, true);
  link.event({ type: 'speech', turn: 2 });
  await setImmediate();
  assert.equal(requests, 1);
  link.event({ type: 'transcript', turn: 2, text: '你好' });
  await setImmediate();
  link.assistant(false);
  resolve({ id: current, status: 'ready', reply: '旧连接的回复' });
  await setImmediate();
  assert.equal(link.snapshot().conversation, undefined);
  assert.deepEqual(actions, ['send', 'cancel']);
  assert.deepEqual(
    sent.filter((q) => q.op === 'chat'),
    [{ op: 'chat', kind: 1, turn: 2, text: '你好' }],
  );
});
