import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slashQuery,
  slashSelection,
  matchingCommands,
} from '../apps/web/src/features/slash-composer.ts';
test('slash modes require a complete leading command and preserve the exact remaining body', () => {
  assert.deepEqual(slashSelection('/plan  角色设计\n  保留代码缩进'), {
    mode: 'plan',
    body: ' 角色设计\n  保留代码缩进',
  });
  assert.deepEqual(slashSelection('/GOAL\r\n完成目标'), { mode: 'goal', body: '完成目标' });
  assert.deepEqual(slashSelection('/plan /goal 这是正文'), {
    mode: 'plan',
    body: '/goal 这是正文',
  });
  for (const plain of [
    ' /plan 任务',
    '/planning 任务',
    '说明 /plan 任务',
    '/goal-name 任务',
    '/plan',
  ])
    assert.equal(slashSelection(plain), undefined);
});
test('slash query filtering is bounded to the initial token and never treats a file path as a mode', () => {
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('/PL'), 'pl');
  assert.deepEqual(
    matchingCommands('p').map((c) => c.mode),
    ['plan'],
  );
  assert.deepEqual(
    matchingCommands('g').map((c) => c.mode),
    ['goal'],
  );
  assert.deepEqual(matchingCommands('src'), []);
  for (const plain of ['/src/game.ts', '/plan 已有正文', '普通文字', '\n/goal'])
    assert.equal(slashQuery(plain), undefined);
});
