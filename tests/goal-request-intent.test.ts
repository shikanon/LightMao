import test from 'node:test';
import assert from 'node:assert/strict';
import { goalRequestIntent, replacementDecision } from '../apps/agent/goal-request-intent.ts';

test('polite progress requests remain queries without requiring 问一下', () => {
  for (const prompt of [
    '请问现在进度怎么样？',
    '请问，现在进度怎么样？',
    '请问一下目前做到哪一步了？',
    '现在进度如何？',
    '汇报当前任务的进度。',
    'what is the current progress?',
  ]) {
    assert.equal(
      goalRequestIntent(prompt, undefined, { action: 'query', quote: prompt }).action,
      'query',
      prompt,
    );
    assert.equal(
      goalRequestIntent(prompt, undefined, { action: 'query', quote: prompt }).source,
      'model',
      prompt,
    );
  }
});

test('a progress prefix does not swallow an appended requirement or cancellation', () => {
  for (const prompt of [
    '请问现在进度怎么样？把角色改成红色。',
    '请问现在进度怎么样？停止美术任务。',
    'what is the current progress? change the enemy health to 4',
  ])
    assert.equal(
      goalRequestIntent(prompt, undefined, { action: 'amend', quote: prompt }).action,
      'amend',
      prompt,
    );
  assert.equal(
    goalRequestIntent('请停止当前任务。', undefined, {
      action: 'cancel',
      quote: '请停止当前任务。',
    }).action,
    'cancel',
  );
  assert.equal(
    goalRequestIntent('按原计划继续。', undefined, { action: 'continue', quote: '按原计划继续' })
      .action,
    'continue',
  );
});

test('an authenticated explicit intent controls an otherwise ordinary progress prompt', () => {
  for (const intent of ['query', 'continue', 'amend', 'cancel'] as const) {
    assert.deepEqual(goalRequestIntent('请问现在进度怎么样？', intent), {
      action: intent,
      source: 'explicit-user-field',
      reason: '用户明确指定请求意图。',
    });
  }
});

test('query-only phrasing can vary but does not absorb a correction or a declaration', () => {
  for (const prompt of [
    '做到哪一步了？',
    '请问一下，目前还有哪些任务没完成？',
    '现在卡在哪儿了？',
    '这个目标的验收标准有哪些？',
    '任务完成了吗？',
    '哪个环节还卡着？',
    'What’s the current status?',
    '已经完成多少了？',
  ])
    assert.equal(
      goalRequestIntent(prompt, undefined, { action: 'query', quote: prompt }).action,
      'query',
      prompt,
    );
  for (const prompt of [
    '做到哪一步了？先保留现有接口。',
    '还有哪些没做？优先提交表格。',
    '任务完成了。',
    '验收标准有哪些？只按最新样本验收。',
  ])
    assert.equal(
      goalRequestIntent(prompt, undefined, { action: 'amend', quote: prompt }).action,
      'amend',
      prompt,
    );
});

test('never guess on malformed model routing, and do not override explicit choices', () => {
  assert.throws(
    () => goalRequestIntent('我不想取消', undefined, { action: 'cancel', quote: '取消' }),
    /保持不变/,
  );
  const prompt = '能简单汇报一下进展吗？';
  for (const raw of [
    undefined,
    {},
    { action: 'cancel', quote: '取消' },
    { action: 'amend', quote: '' },
  ])
    assert.throws(() => goalRequestIntent(prompt, undefined, raw), /原目标保持不变/);
  assert.equal(
    goalRequestIntent(prompt, undefined, { action: 'query', quote: '汇报一下进展' }).action,
    'query',
  );
  assert.equal(
    goalRequestIntent(prompt, 'query', { action: 'cancel', quote: prompt }).action,
    'query',
  );
});

test('replacing a blocked task requires a distinct task bound to this request', () => {
  const prompt = '新建任务，清点本周的库存';
  assert.ok(replacementDecision(prompt, { distinct: true, quote: '清点本周的库存' }));
  assert.ok(!replacementDecision(prompt, { distinct: true, quote: '清点下周的库存' }));
  assert.ok(!replacementDecision('请接着做', { distinct: false, quote: '请接着做' }));
  assert.ok(!replacementDecision(prompt, { action: 'continue' }));
});
