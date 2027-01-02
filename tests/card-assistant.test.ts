import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { fixture } from './helpers/task-board.ts';
import type { AssistantReply } from '../packages/shared/card.ts';
import type { PersonalSnapshot } from '../packages/shared/personal-agent.ts';
import { randomUUID } from 'node:crypto';

test('the card shares PersonalAgent history without project data, follow, delegation or approval', async (t) => {
  const replies: unknown[] = [];
  const prompts: string[] = [];
  const f = await fixture(t, undefined, true, (body) => {
    prompts.push(JSON.stringify(body.messages.at(-1)?.content));
    return replies.shift();
  });
  const base = '/local/personal';
  const input = { route: 'a'.repeat(32), id: 'b'.repeat(32) };
  const other = 'e'.repeat(32);
  const state = () => f.good<PersonalSnapshot>(base);
  const settle = async () => {
    for (let i = 0; i < 120; i++) {
      const s = await state();
      if (!s.turn) return s;
      await wait(35);
    }
    throw Error('Personal assistant did not settle');
  };
  const card = (op: string, body: object) => f.good<AssistantReply>(base + '/card/' + op, body);
  replies.push({ kind: 'reply', text: '工作台私有内容' });
  await f.good(base + '/messages', {
    requestId: randomUUID(),
    text: '私人问题',
    attachmentIds: [],
  });
  await settle();
  replies.push({ kind: 'reply', text: '来自个人助手。' });
  const q = { ...input, text: '第一条语音' };
  assert.equal((await card('send', q)).status, 'pending');
  const result = await settle();
  assert.deepEqual(
    result.messages.slice(-2).map((m) => m.text),
    ['第一条语音', '来自个人助手。'],
  );
  assert(!JSON.stringify(result).includes(input.route));
  assert.deepEqual(await card('query', input), {
    id: q.id,
    status: 'ready',
    reply: '来自个人助手。',
  });
  assert.equal((await card('query', { ...input, route: other })).status, 'failed');
  assert.equal((await card('send', q)).status, 'ready');
  assert.equal(prompts.length, 2);
  assert.equal((await f.call(base + '/card/send', { ...q, text: '不同内容' })).statusCode, 409);
  assert.equal((await f.call(base + '/card/send', { ...q, session: f.sessionId })).statusCode, 400);
  assert(!prompts[1].includes(f.sessionId) && !prompts[1].includes(f.projectId));
  assert(!prompts[1].includes('私人问题') && !prompts[1].includes('工作台私有内容'));
  for (const [index, action] of [
    {
      kind: 'plan',
      confirm: false,
      items: [
        {
          intent: 'execute',
          title: '执行',
          objective: '执行',
          destination: 'existing',
          projectId: f.projectId,
        },
      ],
    },
    { kind: 'approval' },
    { kind: 'activity', action: 'disable' },
    {
      kind: 'reply',
      text: '项目内容',
      follow: { projectId: f.projectId, enabled: true, quote: '你好' },
    },
  ].entries()) {
    replies.push(action);
    const id = (3 + index).toString().repeat(32);
    await card('send', { ...input, id, text: '你好' });
    assert.deepEqual((await settle()).works, []);
    assert.equal((await card('query', { ...input, id })).status, 'failed');
  }
  assert(prompts[2].includes('第一条语音'));
  replies.push({ kind: 'reply', text: '新上下文' });
  await card('send', { ...q, route: other });
  await settle();
  assert(!prompts.at(-1)!.includes('来自个人助手。'));
  const held = { ...q, id: 'f'.repeat(32), text: 'BOARD_HOLD' };
  await card('send', held);
  await card('cancel', { route: other });
  assert((await state()).turn);
  await card('cancel', { route: q.route });
  assert(!(await state()).turn);
  f.release();
  assert.equal((await card('query', { route: q.route, id: held.id })).status, 'failed');
});
