import { gameRule } from './helpers/game-scope.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createApi } from '../apps/api/server.ts';
import { createSkillReader } from '../apps/agent/skill-tools.ts';
import { activateGameSkill } from '../apps/agent/game-skill-context.ts';
import type { LocalSkills } from '../apps/agent/skills.ts';
import { gameDevelopmentSkills } from '../packages/shared/game-development-skills.ts';
import { parseSkill, skillSummary, SKILL_LIMITS } from '../packages/skills/format.ts';
import type { CloudBootstrap, Skill } from '../packages/shared/types.ts';
const playerBeforeNativeSelection = () =>
  readFile(new URL('./fixtures/game-player-testing-pre-native-selection.md', import.meta.url), 'utf8')
    .then(text => text.trimEnd());
const beforeMotionInbox = (slug: string) =>
  readFile(new URL('./fixtures/' + slug + '-pre-motion-inbox.md', import.meta.url), 'utf8')
    .then(text => text.trimEnd());

test('original execution and slice guidance migrates exact stock and enters the ordinary player context intact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-execution-skill-'));
  let api = await createApi({ dataDir: directory, demo: true });
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await readFile(new URL('./fixtures/game-player-testing-pre-execution-boundary.md',
      import.meta.url), 'utf8')).trimEnd();
    const before = digest(previous);
    assert.equal(before, '9868c5e997992a3a1fcc7992eada7d78c19c6dfa1378b1ec9160b7879ce73e58');
    const old = { ...stock, content: previous, enabled: false, installed: false,
      category: '保留玩家规范', revision: 73 };
    api.store.put('skill', owner, old);
    const untouched = [
      { ...old, id: randomUUID(), content: previous + '\n用户规则' },
      { ...old, id: randomUUID(), slug: 'custom-player' },
      { ...old, id: randomUUID(), name: '自定义试玩' },
      { ...old, id: randomUUID(), format: 'markdown' as const },
    ];
    for (const custom of untouched) api.store.put('skill', owner, custom);
    const marker = owner + ':game-player-execution-boundary-v1';
    api.store.remove('skill-upgrade', marker, owner);
    const otherReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== marker);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    const bootstrap = (await api.app.inject({ url: '/api/bootstrap', headers })).json() as CloudBootstrap;
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.deepEqual(current, { ...old, content: stock.content, revision: 74, updatedAt: current.updatedAt });
    const receipt = api.store.get<any>('skill-upgrade', marker, owner);
    assert.equal(receipt.policy, 'exact-stock-body-only');
    assert.deepEqual(receipt.changed, [{ id: stock.id, before, after: digest(stock.content), revision: 74 }]);
    assert(current.content.length <= 4000);
    const reader = createSkillReader(bootstrap.skills, {} as LocalSkills, owner, async id => {
      const response = await api.app.inject({ url: '/api/skills/' + id, headers });
      assert.equal(response.statusCode, 200);
      return response.json();
    });
    // Activation remains controlled by actual user preferences. Enable only a
    // separate free fixture record, without rewriting the migrated disabled one.
    const active = { ...current, id: randomUUID(), enabled: true };
    api.store.put('skill', owner, active);
    const metadata = skillSummary(active);
    const activeReader = createSkillReader([metadata], {} as LocalSkills, owner, async id =>
      (await api.app.inject({ url: '/api/skills/' + id, headers })).json());
    assert.equal(await activateGameSkill({ objective: '复刻完整可玩的游戏', constraints: [gameRule('playtest', '复刻完整可玩的游戏')], planning: false,
      goal: true, phase: 'player-testing', skills: bootstrap.skills, reader }), undefined);
    const loaded = await activateGameSkill({ objective: '复刻完整可玩的游戏', constraints: [gameRule('playtest', '复刻完整可玩的游戏')], planning: false,
      goal: true, phase: 'player-testing', skills: [metadata], reader: activeReader });
    assert(loaded);
    assert.equal(loaded.text, current.content); assert.equal(loaded.nextOffset, null);
    assert.equal(loaded.version, metadata.sha256);
    for (const phrase of ['view:"execution-boundary"', 'snapshot/nextOffset',
      'view:"functional-slice"+sliceSelection:{sliceId,checkId}', '当前源码/尝试/依赖',
      'status仍unknown', 'evidenceStatus仅可读性', 'read_tool_result原nextOffset',
      '切片不验全游戏/同步'])
      assert(loaded.text.includes(phrase), phrase);
    await api.app.close(); api = await createApi({ dataDir: directory, demo: true });
    for (let repeat = 0; repeat < 2; repeat++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      assert.deepEqual(api.store.get('skill', stock.id, owner), current);
      assert.deepEqual(api.store.get('skill-upgrade', marker, owner), receipt);
      for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
      for (const prior of otherReceipts) assert.deepEqual(api.store.get('skill-upgrade', prior.id, owner), prior);
    }
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('paired audio time guidance migrates only the exact prior player stock once and preserves user choices', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-paired-audio-'));
  let api = await createApi({ dataDir: directory, demo: true });
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await readFile(new URL('./fixtures/game-player-testing-pre-paired-audio.md', import.meta.url), 'utf8')).trimEnd();
    const before = digest(previous);
    assert.equal(before, '6b33564ed64d7e42e65091feab7be5ca8120e7e283a2b3024249191b225efa37');
    const old = { ...stock, content: previous, enabled: false, installed: false,
      category: '自定音频策略', revision: 60 };
    api.store.put('skill', owner, old);
    const untouched = [
      { ...old, id: randomUUID(), content: previous + '\n用户音频时钟策略' },
      { ...old, id: randomUUID(), slug: 'custom-player' },
      { ...old, id: randomUUID(), name: '用户试玩' },
      { ...old, id: randomUUID(), format: 'markdown' as const },
    ];
    for (const custom of untouched) api.store.put('skill', owner, custom);
    const marker = owner + ':game-player-paired-audio-times-v1';
    api.store.remove('skill-upgrade', marker, owner);
    const otherReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== marker);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.revision, 61);
    assert.equal(current.content, stock.content);
    assert(current.content.length <= 4000);
    assert.match(current.content, /原observations选索引/);
    assert.match(current.content, /actual-audio回实录/);
    assert.match(current.content, /reference-audio回仍选原片/);
    assert.deepEqual(current, { ...old, content: stock.content, revision: 61, updatedAt: current.updatedAt });
    const receipt = api.store.get<any>('skill-upgrade', marker, owner);
    assert(receipt);
    assert.equal(receipt.policy, 'exact-stock-body-only');
    assert.deepEqual(receipt.changed, [{ id: stock.id, before, after: digest(stock.content), revision: 61 }]);
    for (const old of otherReceipts) assert.deepEqual(api.store.get('skill-upgrade', old.id, owner), old);
    for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.close(); api = await createApi({ dataDir: directory, demo: true });
    for (let repeat = 0; repeat < 2; repeat++) {
      assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
      assert.deepEqual(api.store.get('skill', stock.id, owner), current);
      for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
      assert.deepEqual(api.store.get('skill-upgrade', marker, owner), receipt);
      for (const old of otherReceipts) assert.deepEqual(api.store.get('skill-upgrade', old.id, owner), old);
    }
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('JSON selection guidance migrates exact implementation stock and keeps identity, permissions and user preferences', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-json-selection-skill-'));
  let api = await createApi({ dataDir: directory, demo: true });
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-implementation')!;
    const previous = (await readFile(new URL('./fixtures/game-implementation-pre-json-selection.md', import.meta.url), 'utf8')).trimEnd();
    const before = digest(previous);
    assert.equal(before, 'd6202408136b4a4d9e54d10f32ac8b113b0571039c82dd1713304b47c43476ba');
    assert(stock.content.length <= 4000); assert.match(stock.content, /jsonSelection\.nextValueOffset/);
    const old = { ...stock, content: previous, enabled: false, installed: false, category: '自定分类', revision: 57 };
    api.store.put('skill', owner, old);
    const untouched = [
      { ...old, id: randomUUID(), content: previous + '\n用户策略' },
      { ...old, id: randomUUID(), slug: 'custom-implementation' },
      { ...old, id: randomUUID(), name: '用户实现' },
      { ...old, id: randomUUID(), format: 'markdown' as const },
    ];
    for (const custom of untouched) api.store.put('skill', owner, custom);
    const marker = owner + ':game-json-source-selection-v1';
    api.store.remove('skill-upgrade', marker, owner);
    const otherReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== marker);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.deepEqual(current, { ...current, content: stock.content, enabled: false,
      installed: false, category: '自定分类', revision: 58 });
    const receipt = api.store.get<any>('skill-upgrade', marker, owner);
    assert.deepEqual(receipt.changed, [{ id: stock.id, before, after: digest(stock.content), revision: 58 }]);
    for (const old of otherReceipts) assert.deepEqual(api.store.get('skill-upgrade', old.id, owner), old);
    await api.app.close(); api = await createApi({ dataDir: directory, demo: true });
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
    for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill-upgrade', marker, owner), receipt);
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('motion inbox role guidance migrates exact stock and survives service reopen without changing user choices', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-role-motion-inbox-'));
  let api = await createApi({ dataDir: directory, demo: true });
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const fingerprints = {
    'game-development-orchestration': '19303967f4d70ff76aed146682c57c9c8d306d863c8b24dbbce89088caec706d',
    'game-player-testing': '13d5877ca9cefcc421a1e04a03052400c5ba9280273a794fe8fd127d4f0b5344',
    'game-artifact-review': '97a29732d185bcb3a438d8191a5954bfa806694a8c2a763d7ad0b0bcb030c07e',
  };
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id, headers = { authorization: 'Bearer ' + login.token };
    const stocks = api.store.list<Skill>('skill', owner)
      .filter(s => Object.hasOwn(fingerprints, s.slug!));
    assert.equal(stocks.length, 3);
    const untouched: Skill[] = [];
    for (const [index, stock] of stocks.entries()) {
      const content = await beforeMotionInbox(stock.slug!);
      assert.equal(digest(content), fingerprints[stock.slug! as keyof typeof fingerprints]);
      const old = { ...stock, content, enabled: index === 0, installed: false,
        category: '保留分类', revision: 41 };
      api.store.put('skill', owner, old);
      for (const altered of [
        { content: content + '\n用户自定的证据政策。' },
        { slug: 'custom-' + stock.slug },
        { name: '定制' + stock.name },
        { format: 'markdown' as const },
      ]) {
        const custom = { ...old, ...altered, id: randomUUID() };
        api.store.put('skill', owner, custom); untouched.push(custom);
      }
    }
    const migration = owner + ':game-role-motion-inbox-v1';
    api.store.remove('skill-upgrade', migration, owner);
    const oldReceipts = api.store.list<any>('skill-upgrade', owner).filter(r => r.id !== migration);
    const permissions = api.store.list('permissions', owner), plugins = api.store.list('plugin', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const expected = stocks.map((stock, index) => {
      const current = api.store.get<Skill>('skill', stock.id, owner)!;
      assert.equal(current.content, stock.content);
      assert.match(current.content, /perception-result-inbox-v1/);
      assert.match(current.content, /read\.parameters\.jobId/);
      assert.match(current.content, /different_source/);
      assert.match(current.content, /sampled-visible-phases-only/);
      assert.equal(current.enabled, index === 0);
      assert.equal((current as Skill & { installed: boolean }).installed, false);
      assert.equal(current.category, '保留分类'); assert.equal(current.revision, 42);
      return current;
    });
    const receipt = api.store.get<any>('skill-upgrade', migration, owner)!;
    assert.equal(receipt.changed.length, 3);
    for (const stock of expected) {
      const change = receipt.changed.find((r: any) => r.id === stock.id);
      assert.deepEqual(change, { id: stock.id,
        before: fingerprints[stock.slug! as keyof typeof fingerprints], after: digest(stock.content), revision: 42 });
    }
    for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    for (const old of oldReceipts) assert.deepEqual(api.store.get('skill-upgrade', old.id, owner), old);
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    await api.app.close();
    api = await createApi({ dataDir: directory, demo: true });
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    for (const current of expected) assert.deepEqual(api.store.get('skill', current.id, owner), current);
    for (const custom of untouched) assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill-upgrade', migration, owner), receipt);
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native audiovisual guidance migrates the exact previous stock once within ordinary skill context', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-native-audiovisual-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await readFile(new URL('./fixtures/game-player-testing-pre-native-audiovisual.md',
      import.meta.url), 'utf8')).trimEnd();
    const before = createHash('sha256').update(previous).digest('hex');
    assert.equal(before, '73fab0dcf79cb21a3ff8652557beb4f77c4549f84f67ccb080d289afbc9c86a5');
    const old = { ...stock, content: previous, enabled: false, installed: false, category: 'custom', revision: 34 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser timing policy' };
    const wrongIdentity = { ...old, id: randomUUID(), slug: 'custom-player' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom); api.store.put('skill', owner, wrongIdentity);
    const migration = owner + ':game-player-native-audiovisual-timeline-v1';
    api.store.remove('skill-upgrade', migration, owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content); assert(current.content.length <= 4000);
    assert.match(current.content, /Godot音画定位/); assert.match(current.content, /audioObservation/);
    assert.equal(current.enabled, false); assert.equal((current as Skill & { installed: boolean }).installed, false);
    assert.equal(current.category, 'custom'); assert.equal(current.revision, 35);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill', wrongIdentity.id, owner), wrongIdentity);
    const receipt = api.store.get<{ changed: unknown[] }>('skill-upgrade', migration, owner)!;
    assert.deepEqual(receipt.changed, [{ id: stock.id, before,
      after: createHash('sha256').update(stock.content).digest('hex'), revision: 35 }]);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
    assert.deepEqual(api.store.get('skill-upgrade', migration, owner), receipt);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native audio selection guidance migrates exact old stock within one page and retains user preferences', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-native-selection-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    assert(stock.content.length <= 4000);
    const previous = await playerBeforeNativeSelection();
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '1f8f6765ecc90c9c94c9fab3a574ad3d1892ae65a5a5eb8918cf3cef6242f262');
    const old = { ...stock, content: previous, enabled: false, revision: 30 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser audio rules' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-native-audio-selection-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content); assert.equal(current.enabled, false);
    assert.equal(current.revision, 31); assert.match(current.content, /frameOrderCoverage/);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('direct pixel guidance upgrades only exact previous player stock and preserves custom and disabled settings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-direct-image-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((s) => s.slug === 'game-player-testing')!;
    const previous = (await playerBeforeNativeSelection()).split('\n').filter((line) =>
      !line.startsWith('可看图的模型用inspect_playtest_capture') &&
      !line.startsWith('浏览器同次音画核对用') &&
      !line.startsWith('Godot连续输出用')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '86f61ac98b540998af68ac541e6cc143818c59833056995a5b575612d8e44ed0');
    const old = { ...stock, content: previous, enabled: false, revision: 17 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser constraints' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-direct-image-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content); assert.equal(current.enabled, false); assert.equal(current.revision, 18);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native movie guidance upgrades exact previous stock once and preserves customized or disabled skills', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-native-movie-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await playerBeforeNativeSelection()).split('\n').filter(line =>
      !line.startsWith('Godot连续输出用') && !line.startsWith('浏览器同次音画核对用')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '04b3f14727b3742c5c54146d4bc190e0a70d18a9b1d3edd7f12e0cdfb8793c67');
    const old = { ...stock, content: previous, enabled: false, revision: 21 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser capture preferences' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-native-movie-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content);
    assert.equal(current.enabled, false); assert.equal(current.revision, 22);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('joint browser media guidance upgrades only exact prior stock once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-joint-media-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find(s => s.slug === 'game-player-testing')!;
    const previous = (await playerBeforeNativeSelection()).split('\n').filter(line => !line.startsWith('浏览器同次音画核对用')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '1a05cefb2c7a7b454f64af9e0e6f9fe6fa8c9636e20b3cac1282a4bb45284303');
    const old = { ...stock, content: previous, enabled: false, revision: 24 };
    const custom = { ...old, id: randomUUID(), content: previous + '\nUser event timing preferences' };
    api.store.put('skill', owner, old); api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-browser-audiovisual-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const current = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(current.content, stock.content); assert.equal(current.enabled, false); assert.equal(current.revision, 25);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), current);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native bootstrap teaches the explicit sound verdict only to the exact previous stock player skill once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-sound-review-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === 'game-player-testing')!;
    const previous = (await readFile(new URL('./fixtures/game-player-testing-pre-audio-fidelity.md', import.meta.url), 'utf8')).trimEnd();
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 7 });
    const custom = { ...stock, id: randomUUID(), content: '保留用户自己定义的音频验收流程', revision: 13 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-audio-fidelity-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert(actual.content.includes('audioReview:"fidelity"'));
    assert.equal(actual.content, gameDevelopmentSkills.find((skill) => skill.slug === stock.slug)!.content);
    assert.equal(actual.enabled, false);
    assert.equal(actual.revision, 8);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native bootstrap upgrades the exact prior player timeline workflow once and retains customized or disabled skills', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-audio-timeline-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === 'game-player-testing')!;
    const priorVideo = (await readFile(new URL('./fixtures/game-player-testing-pre-continuous-video.md', import.meta.url), 'utf8')).trimEnd();
    const previous = priorVideo.split('\n').filter((line) =>
      !line.startsWith('完整录音复刻由主会话') && !line.startsWith('连续实际音轨')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'), 'd8425224fd5709e12cbe51ddf4ccbbe99c6f9a70a52f4290e3a2f956894de998');
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 9 });
    const custom = { ...stock, id: randomUUID(), content: '保留自定义的完整声音验证', revision: 15 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-audio-timeline-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(actual.content, stock.content);
    assert.equal(actual.enabled, false);
    assert.equal(actual.revision, 10);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native bootstrap adds continuous saved-window guidance only to exact prior stock content once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-player-continuous-audio-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === 'game-player-testing')!;
    const priorVideo = (await readFile(new URL('./fixtures/game-player-testing-pre-continuous-video.md', import.meta.url), 'utf8')).trimEnd();
    const previous = priorVideo.split('\n').filter((line) => !line.startsWith('连续实际音轨')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '49248e31662b4984dc081845b28a0ed63ff756655d25895c00a7d913f46bc7d2');
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 11 });
    const custom = { ...stock, id: randomUUID(), content: previous + '\n保留用户规定的采样流程', revision: 15 };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', owner + ':game-player-continuous-audio-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(actual.content, stock.content);
    assert.equal(actual.enabled, false);
    assert.equal(actual.revision, 12);
    assert(actual.content.includes('audioWindow:{startSample,endSample}'));
    assert(actual.content.includes('outputContinuity'));
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('each game responsibility is a valid self-contained skill, discoverable without loading all role bodies', () => {
  assert.equal(gameDevelopmentSkills.length, 8);
  assert.equal(new Set(gameDevelopmentSkills.map((skill) => skill.id)).size, 8);
  for (const skill of gameDevelopmentSkills) {
    const parsed = parseSkill(skill.content, skill.slug);
    assert.equal(parsed.name, skill.id);
    assert.equal(parsed.description, skill.description);
    assert(skill.enabled);
    assert(skill.content.length <= SKILL_LIMITS.pageChars, skill.name);
    const discovery = skillSummary(skill);
    assert.equal(discovery.format, 'agent-skill');
    assert.equal(discovery.slug, parsed.name);
    assert(!Object.hasOwn(discovery, 'content'));
  }
});

test('native stock coverage upgrade preserves custom and disabled orchestration choices and old receipts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-stock-asset-coverage-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === 'game-development-orchestration')!;
    const previous = (await beforeMotionInbox('game-development-orchestration')).split('\n').filter((line) =>
      !line.startsWith('用list_game_asset_slots({view:"coverage"') &&
      !line.startsWith('当前输入流程通过只证明')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '8a70cbe7d2d0dd2369aed707399033ddf1008b2a7fb60fcd5adc57196dc56bf4');
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 19 });
    const custom = { ...stock, id: randomUUID(), content: previous + '\n用户规定的身份核验。', revision: 13 };
    api.store.put('skill', owner, custom);
    const oldMarker = api.store.get('skill-upgrade', owner + ':game-execution-cycle-v1', owner);
    api.store.remove('skill-upgrade', owner + ':game-asset-coverage-v1', owner);
    await api.app.inject({ url: '/api/bootstrap', headers });
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(actual.content, stock.content);
    assert.equal(actual.enabled, false);
    assert.equal(actual.revision, 20);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill-upgrade', owner + ':game-execution-cycle-v1', owner), oldMarker);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('native remaining-plan skill upgrade binds exact stock bytes and preserves user choices and historical receipts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lm-stock-remaining-plan-'));
  const api = await createApi({ dataDir: directory, demo: true });
  try {
    const auth = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = auth.user.id, headers = { authorization: 'Bearer ' + auth.token };
    const stock = api.store.list<Skill>('skill', owner).find((s) => s.slug === 'game-development-orchestration')!;
    const previous = (await beforeMotionInbox('game-development-orchestration')).split('\n')
      .filter((line) => !line.startsWith('当前输入流程通过只证明')).join('\n');
    assert.equal(createHash('sha256').update(previous).digest('hex'),
      '9917bc600fae4c1d22e146b34fff9be3f4b525e28fc49c9d2990ef34db838cda');
    api.store.put('skill', owner, { ...stock, content: previous, enabled: false, revision: 22 });
    const custom = { ...stock, id: randomUUID(), content: previous + '\n用户约定。', revision: 13 };
    api.store.put('skill', owner, custom);
    const markerId = owner + ':game-asset-coverage-v1';
    const oldMarker = api.store.get('skill-upgrade', markerId, owner);
    api.store.remove('skill-upgrade', owner + ':game-remaining-plan-routing-v1', owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const actual = api.store.get<Skill>('skill', stock.id, owner)!;
    assert.equal(actual.content, stock.content);
    assert.equal(actual.enabled, false);
    assert.equal(actual.revision, 23);
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.deepEqual(api.store.get('skill-upgrade', markerId, owner), oldMarker);
    await api.app.inject({ url: '/api/bootstrap', headers });
    assert.deepEqual(api.store.get('skill', stock.id, owner), actual);
  } finally { await api.app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('the visual workflow upgrades both previous stock bodies once and preserves skill preferences', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-game-visual-workflow-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id;
    const headers = { authorization: 'Bearer ' + login.token };
    const migration = owner + ':game-visual-production-v1';
    const upgrades = [
      { slug: 'game-development-orchestration', fixture: 'game-development-orchestration-pre-visual-production.md', enabled: true },
      { slug: 'game-art-production', fixture: 'game-art-production-v16.md', enabled: false },
    ];
    for (const { slug, fixture, enabled } of upgrades) {
      const stock = api.store.list<Skill>('skill', owner).find((skill) => skill.slug === slug)!;
      const content = await readFile(new URL('./fixtures/' + fixture, import.meta.url), 'utf8');
      api.store.put('skill', owner, { ...stock, content, enabled, revision: 7 });
    }
    const custom: Skill = {
      ...gameDevelopmentSkills.find((skill) => skill.slug === 'game-art-production')!,
      id: randomUUID(),
      content: '我自己的游戏素材管线。',
      revision: 12,
    };
    api.store.put('skill', owner, custom);
    api.store.remove('skill-upgrade', migration, owner);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    const upgraded = api.store.list<Skill>('skill', owner);
    for (const { slug, enabled } of upgrades) {
      const stock = gameDevelopmentSkills.find((skill) => skill.slug === slug)!;
      const actual = upgraded.find((skill) => skill.slug === slug && skill.id !== custom.id)!;
      assert.equal(actual.content, stock.content);
      assert.equal(actual.enabled, enabled);
      assert.equal(actual.revision, 8);
    }
    assert.deepEqual(api.store.get('skill', custom.id, owner), custom);
    assert.equal(api.store.get<{ changed: unknown[] }>('skill-upgrade', migration, owner)?.changed.length, 2);
    assert.equal((await api.app.inject({ url: '/api/bootstrap', headers })).statusCode, 200);
    assert.deepEqual(api.store.list<Skill>('skill', owner), upgraded);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('existing static Canvas architecture stock gets blob provenance guidance once while user preferences survive', async () => {
  const dir=await mkdtemp(join(tmpdir(),'lm-canvas-blob-skill-'));
  const api=await createApi({dataDir:dir,demo:true});
  const digest=(v:string)=>createHash('sha256').update(v).digest('hex');
  try{
    const login=(await api.app.inject({method:'POST',url:'/api/auth/demo',payload:{}})).json();
    const owner=login.user.id,headers={authorization:'Bearer '+login.token};
    const stock=api.store.list<Skill>('skill',owner).find(s=>s.slug==='game-architecture')!;
    const previous=(await readFile(new URL('./fixtures/game-architecture-pre-blob.md',import.meta.url),'utf8')).trimEnd();
    assert.equal(digest(previous),'926740a6f3057d77fd2983858a61d2733c39079d7d4a598f8f5da88e88283e68');
    const old={...stock,content:previous,enabled:false,installed:false,revision:41,category:'保留分类'};
    api.store.put('skill',owner,old);
    const custom=[
      {...old,id:randomUUID(),content:previous+'\n用户政策'},
      {...old,id:randomUUID(),slug:'custom-architecture'},
      {...old,id:randomUUID(),name:'定制架构'},
      {...old,id:randomUUID(),format:'markdown' as const},
    ];
    for(const s of custom)api.store.put('skill',owner,s);
    const marker=owner+':game-canvas-blob-provenance-v1';
    api.store.remove('skill-upgrade',marker,owner);
    const receipts=api.store.list<any>('skill-upgrade',owner);
    const permissions=api.store.list('permissions',owner),plugins=api.store.list('plugin',owner);
    assert.equal((await api.app.inject({url:'/api/bootstrap',headers})).statusCode,200);
    const current=api.store.get<Skill>('skill',stock.id,owner)!;
    assert.equal(current.content,stock.content);
    assert(current.content.includes('宿主blobBytes可对应唯一快照PNG'));
    assert.equal(current.enabled,false);assert.equal(current.category,'保留分类');assert.equal(current.revision,42);
    assert.equal((current as Skill&{installed:boolean}).installed,false);
    assert(current.content.length<=4000);
    const receipt=api.store.get<any>('skill-upgrade',marker,owner)!;
    assert.deepEqual(receipt.changed,[{id:stock.id,before:digest(previous),after:digest(stock.content),revision:42}]);
    assert.equal((await api.app.inject({url:'/api/bootstrap',headers})).statusCode,200);
    assert.deepEqual(api.store.get('skill',stock.id,owner),current);
    assert.deepEqual(api.store.get('skill-upgrade',marker,owner),receipt);
    for(const s of custom)assert.deepEqual(api.store.get('skill',s.id,owner),s);
    for(const r of receipts)assert.deepEqual(api.store.get('skill-upgrade',r.id,owner),r);
    assert.deepEqual(api.store.list('permissions',owner),permissions);
    assert.deepEqual(api.store.list('plugin',owner),plugins);
    assert.equal(api.store.list('usage','system').length,0);
  }finally{await api.app.close();await rm(dir,{recursive:true,force:true});}
});

test('actual current role resources remain complete in one page and phase routing reads one body without loading all responsibilities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-game-role-disclosure-'));
  const api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner: string = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const bootstrapResponse = await api.app.inject({ url: '/api/bootstrap', headers });
    assert.equal(bootstrapResponse.statusCode, 200, bootstrapResponse.body);
    const metadata = bootstrapResponse.json<CloudBootstrap>().skills;
    assert(metadata.every((skill) => !Object.hasOwn(skill, 'content')));
    const current = api.store
      .list<Skill>('skill', owner)
      .filter((skill) => gameDevelopmentSkills.some((source) => source.slug === skill.slug));
    assert.equal(current.length, 8);
    const permissions = api.store.list('permissions', owner),
      plugins = api.store.list('plugin', owner),
      reads: string[] = [];
    const reader = createSkillReader(
      metadata.filter((skill) => skill.enabled),
      {} as LocalSkills,
      owner,
      async (id) => {
        reads.push(id);
        const response = await api.app.inject({ url: '/api/skills/' + id, headers });
        assert.equal(response.statusCode, 200, response.body);
        return response.json();
      },
    );
    assert.equal(reads.length, 0, 'metadata discovery must not eagerly fetch role bodies');
    for (const skill of current) {
      const before: number = reads.length;
      const response = await reader.execute('current-role-page', {
        skillId: skill.id,
        path: 'SKILL.md',
        offset: 0,
        limit: 4000,
      });
      const resource = JSON.parse((response.content[0] as { text: string }).text);
      assert.equal(resource.data.text, skill.content);
      assert.equal(
        resource.data.nextOffset,
        null,
        'the essential role body must fit one real tool page',
      );
      assert.equal(resource.data.totalChars, skill.content.length);
      assert.deepEqual(reads.slice(before), [skill.id]);
      if (['game-development-orchestration', 'game-player-testing', 'game-artifact-review'].includes(skill.slug!)) {
        assert(resource.data.text.includes('perception-result-inbox-v1'));
        assert(resource.data.text.includes('videoReview:"motion"+videoMotionReview'));
        assert(resource.data.text.includes('read.parameters.jobId'));
        assert(resource.data.text.includes('different_source仅历史诊断'));
        assert(resource.data.text.includes('unknown/省略不代表未提交'));
        assert(resource.data.text.includes('matched仅sampled-visible-phases-only'));
      }
      if (skill.slug === 'game-art-production') {
        assert(resource.data.text.includes('头像卡、半身像与完整身体分验'));
        assert(resource.data.text.includes('源裁图相符不证明用途'));
        assert(resource.data.text.includes('移动、缩放、改名或抠图不能补身体'));
      }
    }
    for (const [phase, slug] of [
      ['orchestration', 'game-development-orchestration'],
      ['art-production', 'game-art-production'],
      ['implementation', 'game-implementation'],
      ['artifact-review', 'game-artifact-review'],
      ['player-testing', 'game-player-testing'],
    ] as const) {
      const before: number = reads.length;
      const expected = current.find((skill) => skill.slug === slug)!;
      const active = await activateGameSkill({
        objective: '根据选定参考视频复刻完整可玩的游戏。', constraints: [gameRule('playtest', '根据选定参考视频复刻完整可玩的游戏。')],
        planning: false,
        goal: true,
        phase,
        skills: metadata,
        reader,
      });
      assert(active);
      assert.equal(active.skillId, expected.id);
      assert.equal(active.text, expected.content);
      assert.equal(active.nextOffset, null);
      assert.deepEqual(reads.slice(before), [expected.id]);
      for (const other of current.filter((skill) => skill.id !== expected.id))
        assert(
          !JSON.stringify(active).includes(other.content),
          'only the chosen role body is disclosed',
        );
    }
    assert.deepEqual(api.store.list('permissions', owner), permissions);
    assert.deepEqual(api.store.list('plugin', owner), plugins);
    assert.deepEqual(
      api.store
        .list<Skill>('skill', owner)
        .filter((skill) => current.some((s) => s.id === skill.id)),
      current,
    );
    assert.equal(api.store.list('usage', 'system').length, 0);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('existing accounts receive game role skills once, preserve custom work and disabled providers, and read only chosen current resources', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-game-roles-'));
  let api = await createApi({ dataDir: dir, demo: true });
  try {
    const login = (
      await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })
    ).json();
    const owner = login.user.id,
      headers = { authorization: 'Bearer ' + login.token };
    const read = async () => {
      const result = await api.app.inject({ method: 'GET', url: '/api/bootstrap', headers });
      assert.equal(result.statusCode, 200, result.body);
      return result.json();
    };
    await read();
    const names = new Set(gameDevelopmentSkills.map((skill) => skill.name));
    for (const skill of api.store.list<Skill>('skill', owner))
      if (names.has(skill.name)) api.store.remove('skill', skill.id, owner);
    api.store.remove('skill-upgrade', owner + ':game-workflow-v5', owner);
    const old = api.store.list<Skill>('skill', owner)[0];
    const customized: Skill = {
      ...old,
      enabled: false,
      content: '用户编辑的既有内容\n保留我的工作习惯。',
      revision: 29,
    };
    api.store.put('skill', owner, customized);
    const collision: Skill = {
      ...gameDevelopmentSkills[1],
      id: randomUUID(),
      slug: 'my-game-design',
      enabled: false,
      content: '用户自己写的同名设计技能。',
      revision: 17,
    };
    api.store.put('skill', owner, collision);
    const disabled = await api.app.inject({
      method: 'PATCH',
      url: '/api/plugins/image-generation',
      headers,
      payload: { enabled: false },
    });
    assert.equal(disabled.statusCode, 200, disabled.body);
    const previous = api.store.list<Skill>('skill', owner),
      pluginRows = api.store.list('plugin', owner),
      permissionRows = api.store.list('permission', owner),
      oldMarkers = api.store.list<{ id: string }>('skill-upgrade', owner);

    const bootstrap = await read();
    for (const skill of previous) assert.deepEqual(api.store.get('skill', skill.id, owner), skill);
    for (const marker of oldMarkers)
      assert.deepEqual(api.store.get('skill-upgrade', marker.id, owner), marker);
    assert.deepEqual(api.store.list('plugin', owner), pluginRows);
    assert.deepEqual(api.store.list('permission', owner), permissionRows);
    const current = api.store.list<Skill>('skill', owner);
    assert.equal(current.length, previous.length + 7);
    for (const name of names)
      assert.equal(current.filter((skill) => skill.name === name).length, 1);
    assert.deepEqual(api.store.get('skill', collision.id, owner), collision);
    assert(bootstrap.skills.every((skill: object) => !Object.hasOwn(skill, 'content')));

    const artist = current.find((skill) => skill.slug === 'game-art-production')!;
    let bodyReads = 0;
    const reader = createSkillReader(
      bootstrap.skills.filter((skill: { enabled: boolean }) => skill.enabled),
      {} as LocalSkills,
      owner,
      async (id) => {
        bodyReads++;
        const result = await api.app.inject({ method: 'GET', url: '/api/skills/' + id, headers });
        assert.equal(result.statusCode, 200, result.body);
        return result.json();
      },
    );
    assert.equal(bodyReads, 0);
    const loaded = await reader.execute('selected-art', { skillId: artist.id, path: 'SKILL.md' });
    const result = JSON.parse((loaded.content[0] as { text: string }).text);
    assert.equal(result.data.text, artist.content);
    assert.equal(result.data.nextOffset, null);
    assert.equal(bodyReads, 1);
    assert.deepEqual(api.store.list('plugin', owner), pluginRows);
    assert.deepEqual(api.store.list('permission', owner), permissionRows);
    await read();
    assert.deepEqual(api.store.list('skill', owner), current);

    const changed = await api.app.inject({
      method: 'PATCH',
      url: '/api/skills/' + artist.id,
      headers,
      payload: {
        enabled: false,
        content: '我的美术流程\n保留Alpha检查。',
        revision: artist.revision || 0,
      },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    const stale = await reader.execute('stale-resource', { skillId: artist.id });
    assert.equal((stale.details as { failed?: boolean }).failed, true);
    const implementation = current.find((skill) => skill.slug === 'game-implementation')!;
    const deleted = await api.app.inject({
      method: 'DELETE',
      url: '/api/skills/' + implementation.id,
      headers,
    });
    assert.equal(deleted.statusCode, 200, deleted.body);
    const persisted = api.store.list('skill', owner);
    await api.app.close();
    api = await createApi({ dataDir: dir, demo: true });
    await read();
    assert.deepEqual(api.store.list('skill', owner), persisted);
    assert.equal(api.store.get('skill', implementation.id, owner), undefined);
    assert.deepEqual(api.store.list('plugin', owner), pluginRows);
  } finally {
    await api.app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
