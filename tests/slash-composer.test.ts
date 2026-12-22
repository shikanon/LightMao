import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  composerToken,
  composerSkills,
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

test('the composer lists all installed skills with available ones first and preserves scope checks', () => {
  const base = { enabled: true, description: '', updatedAt: '', category: '工具' };
  const skills = composerSkills(
    [
      { ...base, name: '其他项目', id: 'other', scope: { kind: 'project', projectId: 'b' } },
      { ...base, name: '本机技能', id: 'local', origin: 'local' },
      { ...base, name: '未启用', id: 'off', enabled: false },
      { ...base, name: '已暂停', id: 'paused' },
      {
        ...base,
        name: '云端技能',
        id: 'cloud',
        origin: 'cloud',
        scope: { kind: 'project', projectId: 'a' },
      },
      { ...base, name: '游戏设计', id: 'level-design' },
    ],
    { id: 'a', capabilityPauses: { skills: ['paused'] } },
    null,
  );
  assert.deepEqual(
    skills.map((item) => item.id),
    ['local', 'cloud', 'other', 'off', 'paused', 'level-design'],
  );
  const menu = matchingCommands('技能', { skills, assets: [], skillIds: [], assetIds: [] });
  assert.deepEqual(
    menu.map((item) => item.disabledReason),
    [undefined, undefined, '仅限其他项目', '已停用', '本项目已暂停', '需匹配专家团'],
  );
});

test('switching teams keeps shared skills selectable and removes only the prior team choices', () => {
  const base = { enabled: true, description: '', updatedAt: '', category: '工具' };
  const installed = [
    { ...base, name: '公共资料', id: 'shared', scope: { kind: 'global' as const } },
    { ...base, name: '项目资料', id: 'project', scope: { kind: 'project' as const, projectId: 'a' } },
    { ...base, name: '暂停资料', id: 'paused' },
    { ...base, name: 'Canvas', id: 'browser-game-loop' },
    { ...base, name: 'Three.js', id: 'threejs-game-loop' },
  ];
  const project = { id: 'a', capabilityPauses: { skills: ['paused'] } };
  for (const [team, extra] of [
    [null, []], ['game-canvas-2d', ['browser-game-loop']],
    ['game-threejs-3d', ['threejs-game-loop']], [null, []],
  ] as const) {
    const menu = composerSkills(installed, project, team);
    assert.deepEqual(menu.filter(s => !s.disabledReason).map(s => s.id), ['shared', 'project', ...extra]);
    assert.equal(menu.find(s => s.id === 'paused')?.disabledReason, '本项目已暂停');
  }
});

test('slash search includes upload, Chinese modes and the same skills and assets as Add', () => {
  const sources = {
    skills: [{ id: 'guide', name: '官方现代Web指南', description: '离线检索浏览器文档' }],
    assets: [{ id: 'spec', name: '设计需求.md' }],
    skillIds: ['guide'],
    assetIds: [],
  };
  const find = (term: string) => matchingCommands(term, sources);
  assert.deepEqual(
    find('').map((item) => item.mode),
    ['upload', 'goal', 'plan', 'skill', 'asset'],
  );
  for (const term of ['上传', 'UPL', '图片']) assert.equal(find(term)[0].mode, 'upload');
  assert.equal(find('目标')[0].mode, 'goal');
  assert.equal(find('计划')[0].mode, 'plan');
  for (const term of ['技能', 'web', '指南', '检索']) {
    assert.equal(find(term)[0].id, 'guide');
    assert.equal(find(term)[0].checked, true);
  }
  assert.equal(find('资料')[0].id, 'spec');
  assert.equal(find('需求')[0].checked, false);
  assert.equal(matchingCommands('指南', { ...sources, skills: [] }).length, 0);
});

test('@ opens the same menu, keeps prior draft text and ignores embedded email addresses', () => {
  assert.equal(slashQuery('@'), '');
  assert.equal(slashQuery('@Web'), 'web');
  assert.deepEqual(composerToken('参考 @资料'), { prefix: '@', start: 3, query: '资料' });
  assert.deepEqual(slashSelection('@plan  计划内容'), { mode: 'plan', body: ' 计划内容' });
  for (const value of ['demo@example.com', '用户@域名', '@@', '普通文字 /plan', '@dir/file']) {
    assert.equal(composerToken(value), undefined);
  }
});
