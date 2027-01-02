import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createCapabilitySearch, initialSkills, lightweightSkillIndex, skillHint,
} from '../apps/agent/capability-discovery.ts';
import { capabilityGuides } from '../apps/agent/capability-guides.ts';
import { browserPlugin } from '../packages/shared/builtin-browser.ts';
import { computerPlugin } from '../packages/shared/computer-use.ts';
import { catalog, defaultSkills } from '../packages/shared/catalog.ts';
import { agentRuntime } from '../apps/agent/agent-runtime.ts';
import { skillInScope, type ExpertTeamId } from '../packages/shared/expert-teams.ts';
import type { CloudBootstrap, SkillMarketEntry, SkillSummary } from '../packages/shared/types.ts';

const local = (id: string, other: Partial<SkillSummary> = {}): SkillSummary => ({
  id, name: id, description: '汇总和分析数据。', category: '自定义', origin: 'local',
  updatedAt: '', enabled: true, ...other,
});
const market = (id: string, other: Partial<SkillMarketEntry> = {}): SkillMarketEntry => ({
  id, name: id, description: '汇总和分析数据。', category: '自定义', version: '1.0.0',
  fileCount: 2, publisher: 'LightMao', totalBytes: 1204, sha256: 'sha-' + id, ...other,
});
const tool = (name: string, description = '') => ({ name, label: name, description });
const search = (options: Partial<Parameters<typeof createCapabilitySearch>[0]>) => {
  const instance = createCapabilitySearch({ skills: [], plugins: [], tools: () => [], ...options });
  return async (args = {}, signal?: AbortSignal) => {
    const { content } = await instance.execute('id', args, signal);
    const item = content[0];
    assert.equal(item.type, 'text');
    assert.ok(item.text.length <= 4000);
    const page = JSON.parse(item.text);
    assert.equal(page.metadataOnly, true);
    assert.equal(page.untrusted, true);
    return page as {
      total: number; nextOffset: number | null; marketUnavailable?: boolean; autoInstallOfficialSkills?: boolean;
      matches: { id: string; name: string; hint: string; kind: string; skillId?: string; tool?: string; learned?: boolean }[];
    };
  };
};
const available = (team: ExpertTeamId | null) => capabilityGuides({
  team, skills: defaultSkills.filter(s => skillInScope(s, '', team)),
  tools: ['generate_image', 'generate_video', ...browserPlugin.tools, ...computerPlugin.tools],
});

test('small prompt index keeps manual selection, orchestration and the current engine, never other teams', () => {
  for (const [team, engine] of [
    ['game-canvas-2d', 'browser-game-loop'], ['game-threejs-3d', 'threejs-game-loop'], ['game-godot', 'godot-game-loop'],
  ] as const) {
    const manual = local('id-91');
    const skills = initialSkills([...available(team).skills, manual], { team, selected: [manual.id] });
    assert.equal(skills[0], manual);
    assert.equal(skills[1].slug || skills[1].id, 'game-development-orchestration');
    assert.ok(skills.some(s => s.id === engine));
    assert.ok(skills.some(s => s.id === 'game-player-testing'));
    assert.ok(skills.length <= 8);
    assert.doesNotMatch(JSON.stringify(lightweightSkillIndex(skills)), /generate_image|SKILL\.md|视频素材搜索/);
  }
  const team = 'content-creation';
  const content = initialSkills(available(team).skills, { team });
  assert.equal(content[0].slug, 'content-creation-orchestration');
  assert.ok(content.some(s => s.id === 'video-material-search'));
  assert.ok(content.length <= 5);
  assert.doesNotMatch(JSON.stringify(lightweightSkillIndex(content)), /游戏|generate_video/);
  const ordinary = lightweightSkillIndex(initialSkills(available(null).skills));
  assert.doesNotMatch(JSON.stringify(ordinary), /统筹|游戏|知识观点视频|媒体生成/);
  assert.ok(ordinary.some(([,name]) => name === '电脑与浏览器操作'));
});

test('the 64-skill cap is prompt-only, with complete hints, stable selection flags and searchable tails', async () => {
  const skills = Array.from({ length: 110 }, (_, i) => local('item-' + i));
  const first = '用中英文关键词找到视频来源，按时间码预览选段并记录出处。';
  skills[5].description = first + '后续详情'.repeat(30);
  skills[5].totalBytes = 2000;
  assert.equal(skillHint(skills[5]), first);
  assert.ok(!skillHint(local('other', { description: '😀'.repeat(150) })).includes('\uFFFD'));
  const options = { selected: ['item-5'], preferred: 'item-82', limit: 100 };
  const visible = initialSkills(skills, options);
  const index = lightweightSkillIndex(visible, options.selected);
  assert.equal(index.length, 64);
  assert.deepEqual(index[0], ['item-5', 'item-5', first, true]);
  assert.equal(index[1][0], 'item-82');
  assert.equal(index[1][3], undefined);
  assert.ok(initialSkills(skills).length <= 6);
  assert.ok(!visible.includes(skills[109]));
  const page = await search({ skills })({ query: 'item-109', scope: 'skills' });
  assert.equal(page.matches[0].id, 'item-109');
});

test('the index and search both use edited descriptions, including for stock identities', async () => {
  const description = '校对样张时核对印前专色与裁切，交付前复查。';
  const edited = local('account-copy', {
    origin: 'cloud', slug: 'computer-use', name: '我的校对流程', description,
  });
  assert.deepEqual(lightweightSkillIndex([edited]), [[edited.id, edited.name, description]]);
  const long = local('personal', { description: '使用前请先检查样本。'.repeat(72) + '遇到镂空烫印时检查透印。' });
  const find = search({ skills: [edited, long], market: async () => [market('print', { description: long.description })] });
  const [cloud] = (await find({ query: '印前专色', scope: 'skills' })).matches;
  assert.equal(cloud.name, edited.name);
  assert.equal(cloud.hint, description);
  const [tail] = (await find({ query: '镂空烫印', scope: 'skills' })).matches;
  assert.equal(tail.id, long.id);
  assert.match(tail.hint, /镂空烫印/);
  assert(Array.from(tail.hint).length <= 80);
  const [listed] = (await find({ query: '镂空烫印', scope: 'market' })).matches;
  assert.equal(listed.hint, tail.hint);
});

test('all-scope discovery unifies desktop and browser; explicit tools yield exact reader inputs', async () => {
  const guides = available(null);
  const names = [...browserPlugin.tools, ...computerPlugin.tools];
  const find = search({ skills: guides.skills, tools: () => names.map(t => tool(t, '电脑与浏览器操作')),
    plugins: [browserPlugin, computerPlugin], skillForTool: guides.guideForTool });
  const all = await find({ query: '浏览器' });
  assert.equal(all.matches[0].name, '电脑与浏览器操作');
  assert.equal(all.matches.filter(m => ['plugin', 'tool'].includes(m.kind)).length, 0);
  const direct = await find({ query: 'browser_open' });
  assert.equal(direct.matches[0].tool, 'browser_open');
  assert.equal(direct.matches[0].skillId, 'computer-use');
  const tools = await find({ scope: 'tools' });
  assert.equal(tools.total, names.length);
  assert.ok(tools.matches.every(m => m.tool === m.id && m.skillId === 'computer-use'));
  assert.equal((await find({ scope: 'plugins' })).total, 2);
});

test('all-scope media search combines installed workbench actions, keeping direct schema lookups precise', async () => {
  const team = 'content-creation';
  const guides = available(team);
  const plugins = catalog.filter(p => ['image-generation', 'video-generation'].includes(p.id));
  const tools = [tool('generate_image', '生成图片'), tool('generate_video', '生成视频')];
  const find = search({ team, plugins, tools: () => tools, skills: guides.skills, skillForTool: guides.guideForTool });
  for (const [query, name] of [['图片生成', 'generate_image'], ['视频生成', 'generate_video']]) {
    const page = await find({ query });
    assert.equal(page.matches[0].id, 'builtin:media-generation');
    assert(!page.matches.some(m => m.kind === 'plugin' || m.kind === 'tool'));
    const direct = (await find({ query: name })).matches[0];
    assert.equal(direct.skillId, 'builtin:media-generation');
    assert.equal(direct.tool, name);
  }
  assert.equal((await find({ scope: 'plugins' })).total, 2);
});

test('Plan can find future production by intent without receiving callable arguments or bypassing plugin scope', async () => {
  const team = 'game-canvas-2d';
  const planning = { audioGeneration: false };
  const plugins = agentRuntime(team).scope({ plugins: catalog } as CloudBootstrap, undefined)
    .plugins.map(p => ({ ...p, enabled: true, installed: true }));
  const find = search({ team, planning, plugins, tools: () => [tool('asset_inventory', '素材清单')] });
  for (const query of ['图片生成 精灵 素材 asset slots', '生成图片 美术 角色立绘', 'generate_image']) {
    const [first] = (await find({ query, scope: 'tools' })).matches;
    assert.equal(first.id, 'generate_image');
    assert.deepEqual(Object.keys(first).sort(), ['hint', 'id', 'installed', 'kind', 'name', 'planningOnly']);
    assert.equal('planningOnly' in first && first.planningOnly, true);
  }
  const tools = async () => (await find({ scope: 'tools' })).matches.map(m => m.id);
  assert((await tools()).includes('run_browser_playtest'));
  assert(!(await tools()).includes('run_godot_playtest'));
  assert(!(await tools()).includes('generate_audio'));
  const image = plugins.find(p => p.id === 'image-generation')!;
  image.enabled = false;
  assert(!(await tools()).includes('generate_image'));
  image.enabled = true;
  image.available = false;
  assert(!(await tools()).includes('generate_image'));
  image.available = true;
  for (const options of [{ team: null, planning }, { team }] as const) {
    const page = await search({ ...options, plugins })({ scope: 'tools' });
    assert.equal(page.total, 0);
  }
});

test('default all, filtered scopes and fresh MCP projections return only lightweight metadata', async () => {
  let marketCalls = 0, toolsAllowed = true;
  const privateTool = { ...tool('mcp_news_post', 'publish video'), parameters: { secret: 'private schema' } };
  const privateSkill = { ...local('mine'), content: 'private body' };
  const find = search({
    skills: [privateSkill, local('disabled', { enabled: false })],
    plugins: [browserPlugin, { ...computerPlugin, available: false }],
    tools: () => toolsAllowed ? [privateTool, tool('read_file')] : [],
    market: async () => { marketCalls++; return [market('cloud-docs')]; },
  });
  const page = await find();
  assert.deepEqual(page.matches.map(m => m.kind).sort(), ['market', 'mcp', 'plugin', 'skill', 'tool']);
  assert.doesNotMatch(JSON.stringify(page), /private|parameters|disabled|computer-use|sha-cloud-docs/);
  assert.equal(page.matches.at(-1)?.id, 'market:cloud-docs');
  assert.equal((await find({ scope: 'mcp', query: '发布视频' })).matches[0].id, 'mcp_news_post');
  assert.deepEqual((await find({ scope: ['skills', 'tools'] })).matches.map(m => m.id).sort(), ['mine', 'read_file']);
  toolsAllowed = false;
  assert.equal((await find({ scope: 'mcp' })).total, 0);
  await assert.rejects(find({ scope: 'other' }));
  assert.equal(marketCalls, 1);
});

test('equal relevance prioritizes picks, learned skills, workbench, builtins and other installs before the market', async () => {
  const skills = [
    local('user'), local('builtin:helper'), local('team', { scope: { kind: 'expert-team', expertTeamId: 'game-godot' } }),
    local('learned'), local('picked'),
  ];
  const find = search({
    skills, selected: ['picked'], learned: () => ['learned'], team: 'game-godot',
    market: async () => [market('docs')],
  });
  const rows = (await find({ scope: 'all' })).matches;
  assert.deepEqual(rows.map(m => m.id), ['picked', 'learned', 'team', 'builtin:helper', 'user', 'market:docs']);
  assert.ok(rows[1].learned);
  assert.equal((await find({ query: 'docs' })).matches[0].id, 'market:docs');
  assert.equal((await find({ query: '汇总和分析数据' })).matches[0].id, 'picked');
});

test('market deduplicates paused, renamed and newly installed skills without exposing disabled resources', async () => {
  const localSkills: SkillSummary[] = [];
  let setting = false;
  const find = search({
    skills: () => localSkills,
    marketAutoInstall: () => setting,
    installed: [local('disabled', { enabled: false, slug: 'paused' }), local('renamed', { bundleSha256: 'sha-old' })],
    market: async () => [market('paused'), market('old'), market('renamed'), market('new')],
  });
  const page = await find({ scope: 'market' });
  assert.deepEqual(page.matches.map(m => m.id), ['market:new']);
  assert.equal(page.autoInstallOfficialSkills, false);
  setting = true;
  assert.equal((await find()).autoInstallOfficialSkills, true);
  localSkills.push(local('id-71', { slug: 'new' }));
  assert.equal((await find()).autoInstallOfficialSkills, undefined);
  assert.deepEqual((await find()).matches.map(m => m.id), ['id-71']);
});

test('bounded pages follow visible rows, preserve local results offline, and respect cancellation', async () => {
  const tools = Array.from({ length: 25 }, (_, i) => tool('mcp_external_' + i, '\u0001'.repeat(220)));
  const find = search({ tools: () => tools, market: async () => { throw Error('private access token'); } });
  const ids: string[] = [];
  let offset: number | null = 0;
  do {
    const page = await find({ offset, limit: 8 });
    assert.ok(page.marketUnavailable);
    assert.doesNotMatch(JSON.stringify(page), /private access token/);
    assert.ok(page.matches.length <= 8 && page.matches.length > 0);
    ids.push(...page.matches.map(m => m.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(ids, tools.map(t => t.name));
  await assert.rejects(find({}, AbortSignal.abort()), { name: 'AbortError' });
});

test('provider-encoded capability scopes are decoded once and checked against the ordinary schema',async()=>{
 const tool=createCapabilitySearch({skills:[],plugins:[],tools:()=>[]});
 const args={query:'查找能力',scope:'["all"]'};
 assert.deepEqual(tool.prepareArguments!(args),{query:args.query,scope:['all']});
 const malformed={...args,scope:'[invalid'};
 assert.deepEqual(tool.prepareArguments!(malformed),malformed);
 await assert.rejects(async()=>tool.execute('invalid',tool.prepareArguments!({...args,scope:'["invalid"]'})));
});
