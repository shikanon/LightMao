import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMenuCommands,
  readRecentCommands,
  recentCommandsKey,
  rememberCommand,
  composerToken,
  composerSkills,
  composerWorkbenches,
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

test('the composer only lists actionable skills for the active project and team', () => {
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
    ['local', 'cloud'],
  );
  const menu = matchingCommands('技能', { skills, assets: [], skillIds: [], assetIds: [] });
  assert.deepEqual(menu.map((item) => item.id), ['local', 'cloud']);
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
    assert.deepEqual(menu.map(s => s.id), ['shared', 'project', ...extra]);
  }
});

test('the workbench shortcut previews only usable specialist skills for compatible engines', () => {
  const base = { enabled: true, description: '', updatedAt: '', category: '工具' };
  const installed = [
    { ...base, name: '公共资料', id: 'shared' },
    { ...base, name: 'Canvas', id: 'browser-game-loop' },
    { ...base, name: 'Three.js', id: 'threejs-game-loop' },
    { ...base, name: '关卡设计', id: 'level-design' },
    { ...base, name: 'Godot', id: 'godot-game-loop', enabled: false },
    { ...base, name: '视频', id: 'video', scope: { kind: 'expert-team' as const,
      expertTeamId: 'content-creation' as const } },
  ];
  const teams = composerWorkbenches(installed, { id: 'a', engine: '通用' });
  assert.deepEqual(
    teams.map(({ id, skills }) => [id, skills.map((s) => s.id)]),
    [
      ['game-canvas-2d', ['browser-game-loop', 'level-design']],
      ['game-threejs-3d', ['threejs-game-loop', 'level-design']],
      ['game-godot', ['level-design']],
      ['content-creation', ['video']],
    ],
  );
  const constrained = composerWorkbenches(installed, {
    id: 'a', engine: 'Three.js', capabilityPauses: { skills: ['level-design'] },
  });
  assert.deepEqual(
    constrained.map(({ id, skills }) => [id, skills.map((s) => s.id)]),
    [['game-threejs-3d', ['threejs-game-loop']], ['content-creation', ['video']]],
  );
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


test('the add menu searches only current choices using the slash and @ matcher', () => {
  const sources = {
    skills: [{ id: 'one', name: '图文', description: '生成 Web 页面' }],
    assets: [{ id: 'one', name: 'Web 说明.md' }],
    skillIds: ['one'],
    assetIds: [],
  };
  assert.deepEqual(addMenuCommands(sources), matchingCommands('', sources));
  for (const query of ['web', '说明', '图文', '技能', '资料空间', '不存在', 'goal']) {
    const matched = matchingCommands(query, sources).filter(
      (item) => item.mode === 'skill' || item.mode === 'asset',
    );
    assert.deepEqual(addMenuCommands(sources, ' ' + query + ' ', 'all', ['skill:one']), matched);
  }
  assert.deepEqual(addMenuCommands(sources, 'web', 'skill').map((item) => item.name), ['图文']);
  assert.deepEqual(addMenuCommands(sources, '', 'asset').map((item) => item.name), ['Web 说明.md']);
  assert.deepEqual(addMenuCommands(sources, '图文', 'asset'), []);
});

test('recent choices are limited, de-duplicated and isolated by device, user and project', () => {
  const data = new Map<string, string>();
  const store = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
  const sources = {
    skills: ['a', 'b', 'c'].map((id) => ({ id, name: '名称' + id })),
    assets: [{ id: 'a', name: '参考资料' }], skillIds: [], assetIds: ['a'],
  };
  const key = recentCommandsKey('desktop', 'user', 'project');
  const commands = matchingCommands('', sources);
  for (const command of commands) rememberCommand(key, command, store);
  assert.deepEqual(readRecentCommands(key, store), ['asset:a', 'skill:c', 'skill:b']);
  rememberCommand(key, commands.at(-2)!, store);
  const recent = readRecentCommands(key, store);
  assert.deepEqual(recent, ['skill:c', 'asset:a', 'skill:b']);
  assert(!data.get(key)?.includes('名称'));
  for (const other of [
    recentCommandsKey('mobile', 'user', 'project'),
    recentCommandsKey('desktop', 'second', 'project'),
    recentCommandsKey('desktop', 'user', 'other'),
    recentCommandsKey('desktop', 'user'),
  ]) assert.deepEqual(readRecentCommands(other, store), []);
  const choices = addMenuCommands(sources, '', 'all', recent).slice(3);
  assert.deepEqual(choices.map((c) => c.name), ['名称c', '参考资料', '名称b', '名称a']);
  assert.deepEqual(choices.map((c) => c.group), ['最近使用', '最近使用', '最近使用', '技能']);
  assert.equal(choices[1].checked, true);
  data.set(key, 'corrupted');
  assert.deepEqual(readRecentCommands(key, store), []);
  assert.doesNotThrow(() => rememberCommand(key, commands.at(-1)!, {
    ...store, setItem() { throw Error('quota'); },
  }));
});

test('recent IDs cannot restore a removed asset, paused skill or former team capability', () => {
  const base = { enabled: true, description: '', updatedAt: '', category: '工具' };
  const project = { id: 'a', capabilityPauses: { skills: ['paused'] } };
  const installed = [
    { ...base, id: 'paused', name: '暂停' },
    { ...base, id: 'threejs-game-loop', name: 'Three.js' },
    { ...base, id: 'shared', name: '公共资料' },
  ];
  const recent = ['skill:threejs-game-loop', 'asset:removed', 'skill:paused'];
  for (const team of ['game-threejs-3d', 'game-canvas-2d', null] as const) {
    const skills = composerSkills(installed, project, team);
    const items = addMenuCommands({ skills, assets: [], skillIds: [], assetIds: [] }, '', 'all', recent);
    assert.deepEqual(
      items.filter((item) => item.group === '最近使用').map((item) => item.name),
      team === 'game-threejs-3d' ? ['Three.js'] : [],
    );
  }
});
