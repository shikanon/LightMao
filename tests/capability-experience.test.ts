import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Store } from '../packages/shared/store.ts';
import type { Plugin, SkillSummary } from '../packages/shared/types.ts';
import { ToolContextArchive } from '../apps/agent/tool-context.ts';
import { ProjectMemoryFiles } from '../apps/agent/project-memory-files.ts';
import { ProjectMemoryIntake } from '../apps/agent/project-memory-intake.ts';
import { MethodObservations } from '../apps/agent/capability-experience.ts';
import { createCapabilitySearch } from '../apps/agent/capability-discovery.ts';
import { grantMemoryProject, memoryTempDir } from './project-memory-fixture.ts';

const scope = { ownerId: 'a', projectId: 'p', sessionId: 's', runId: 'run' };
const { ownerId: owner, projectId: project, sessionId: session } = scope;
const scenario = '封面透明背景';
const description = '封面透明背景与表格统计';
const query = '海报封面透明背景';
const result = (response: {content: { type: string; text?: string }[]}) => JSON.parse(response.content[0].text!);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(memoryTempDir(), 'lm-experience-'));
  const root = join(dir, 'project');
  await mkdir(root);
  const store = new Store(join(dir, 'db.sqlite'));
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await grantMemoryProject(store, owner, project, root);
  const archive = new ToolContextArchive(store);
  const intake = new ProjectMemoryIntake(store, async () => root);
  const visible = new Set([scope.runId]);
  const observations = new MethodObservations();
  const plugins: Plugin[] = ['a', 'b'].map(id => ({
    id, name: id, description, version: '1', available: true, installed: true, enabled: true,
    category: '', icon: '', color: '', publisher: '', tools: ['render_' + id], capabilities: [],
  }));
  const skills: SkillSummary[] = ['one', 'two'].map(id => ({ id, name: id, category: '自定义', description,
    enabled: true, sha256: id.repeat(20), updatedAt: '' }));
  const catalog = () => ({ skills, plugins });
  const context = { team: null, catalog, observations, resolve: (ref: string) => archive.resolveReceipt(scope, visible, ref).id };
  const memory = () => new ProjectMemoryFiles(store, root, context);
  const tool = intake.tool(owner, project, session, visible, undefined, context);
  let sequence = 0;
  function save(name: string, text: string, details = {}, failed = false, args = {}) {
    const id = 'call' + (++sequence);
    observations.start(id);
    const d = archive.save(scope, { name, id, arguments: args }, { content: [{ type: 'text', text }], details },
      failed, new Date(Date.now()+sequence).toISOString());
    observations.observe(d, details, args);
    return d.id;
  }
  const check = (verdict: string) => save('review_visual_output', '独立检查到的画面结果 ' + verdict, { verdict, reviewId: 'review' });
  const propose = async (useRef: string, ref: string, outcome: 'prefer' | 'avoid', quote = '独立检查到的画面结果') => {
    const short = (id: string) => 'r_' + id.slice(0,12);
    return result(await tool.execute('proposal', {
      title: scenario, category: 'workflows', claim: '已核对导出结果，交付前需在深色底图复查边缘。',
      source: { kind: 'tool', ref: short(ref), quote },
      method: { outcome, useRef: short(useRef) },
    }));
  };
  const search = async (range: string, q = query, selected: string[] = []) => {
    const searcher = createCapabilitySearch({ skills, plugins, selected, tools: () => plugins.flatMap(p => p.tools)
      .map(name => ({ name, label: name, description })), methodHints: text => memory().methodHints(owner, project, text) });
    return result(await searcher.execute('search', { query: q, scope: range })).matches as {
      id: string; experience?: { noteId: string; outcome: string };
    }[];
  };
  return { root, store, plugins, skills, catalog, observations, memory, save, check, propose, search, tool };
}

test('verified method persists to the project and affects only similar searches until paused, changed or withdrawn', async t => {
  const { root, store, plugins, memory, save, check, propose, search, catalog, observations } = await fixture(t);
  const use = save('render_b', 'rendered now');
  const proof = check('pass');
  const names = ['project_memory', 'load_capabilities'];
  assert.equal(observations.hint([]), '');
  assert.match(observations.hint(names), /method/);
  assert.equal(observations.hint(names), '');
  const { noteId } = await propose(use, proof, 'prefer');
  assert.ok(noteId);
  assert.equal((await propose(use, proof, 'prefer')).noteId, noteId);
  const [entry] = await memory().list(owner, project);
  assert.equal(entry.id, noteId);
  await memory().refreshProjectCopy(owner, project);
  assert.match(await readFile(join(root, '.lightmao', 'MEMORY.md'), 'utf8'), /可优先考虑插件 b 1 的 render_b（本次调用 \d+ ms）/);
  const next = memory();
  assert.match(await next.index(owner, project, query), /render_b/);
  assert.doesNotMatch(await next.index(owner, project, '普通表格统计'), /render_b/);
  const scoped = new ProjectMemoryFiles(store, root, { team: 'game-canvas-2d', catalog });
  assert.doesNotMatch(await scoped.index(owner, project, query), /render_b/);
  assert.deepEqual(await scoped.methodHints(owner, project, query), []);
  const ranked = await search('tools');
  assert.equal(ranked[0].id, 'render_b');
  assert.deepEqual(ranked[0].experience, { noteId, revision: entry.revision, outcome: 'prefer', tool: 'render_b' });
  assert.equal((await search('plugins'))[0].id, 'b');
  assert.equal((await search('tools', '表格统计'))[0].id, 'render_a');
  assert.equal((await search('tools', 'render_a'))[0].id, 'render_a');
  assert(!JSON.stringify(ranked).includes('深色底图'));
  plugins[1].version = '2';
  assert.equal((await search('tools'))[0].id, 'render_a');
  plugins[1].version = '1';
  await next.setProvisionalActive(owner, project, noteId, entry.revision, false);
  assert.equal((await search('tools'))[0].id, 'render_a');
  const [paused] = await next.list(owner, project);
  await next.setProvisionalActive(owner, project, noteId, paused.revision, true);
  assert.equal((await search('tools'))[0].id, 'render_b');
  store.remove('tool-payload', use, owner);
  assert.deepEqual(await next.methodHints(owner, project, query), []);
  assert.doesNotMatch(await next.index(owner, project, query), /render_b/);
});

test('negative assessment demotes a method without hiding it and a later verified recovery can reverse the order', async t => {
  const { save, check, propose, search, memory } = await fixture(t);
  const use = save('render_a', 'work done');
  await propose(use, check('revise'), 'avoid');
  const rows = await search('tools');
  assert.deepEqual(rows.map(r=>r.id), ['render_b','render_a']);
  assert.equal(rows[1].experience?.outcome, 'avoid');
  assert.equal((await search('tools', 'render_a'))[0].id, 'render_a');
  const retry = save('render_a', 'corrected');
  await propose(retry, check('pass'), 'prefer');
  assert.equal((await search('tools'))[0].id, 'render_a');
  const index = await memory().index(owner, project, query);
  assert.match(index, /可优先考虑/);
  assert.doesNotMatch(index, /可后置尝试/);
  assert.equal((await memory().list(owner, project)).length, 2);
});

test('skills require adoption evidence, preserve explicit choice and lose ranking influence after a version change', async t => {
  const { save, check, propose, search, skills } = await fixture(t);
  const use = save('read_skill_resource', JSON.stringify({ source: 'selected-skill-resource',
    skillId: 'one', version: skills[0].sha256, data: { path: 'SKILL.md' } }), {}, false, {skillId:'one'});
  await assert.rejects(propose(use, use, 'prefer', 'selected-skill-resource'));
  assert.equal((await search('skills'))[0].experience, undefined);
  await assert.rejects(propose(use, check('revise'), 'avoid'), /只阅读技能/);
  save('render_a', '已按技能处理');
  await propose(use, check('revise'), 'avoid');
  assert.equal((await search('skills'))[0].id, 'two');
  assert.equal((await search('skills', query, ['one']))[0].id, 'one');
  skills[0].sha256 = 'changed';
  assert.equal((await search('skills'))[0].id, 'one');
});

test('repeated execution failures need distinct receipts and cannot be inferred from a single, unverified or reversed check', async t => {
  const { save, check, propose, search, memory } = await fixture(t);
  const fail = () => save('render_a', '导出过程中发生可复现故障', { code: 'RENDER_CRASH', failed: true }, true);
  const first = fail(), second = fail();
  const quote = '导出过程中发生可复现故障';
  await assert.rejects(propose(first, first, 'avoid', quote));
  await assert.rejects(propose(first, second, 'prefer', quote));
  await assert.rejects(propose(second, first, 'avoid', quote));
  const ordinary = save('render_b', '未经过验收的普通返回值');
  await assert.rejects(propose(ordinary, check('uncertain'), 'avoid'));
  await assert.rejects(propose(ordinary, check('revise'), 'prefer'));
  await assert.rejects(propose(ordinary, check('pass'), 'avoid'));
  assert.deepEqual(await memory().methodHints(owner, project, query), []);
  await propose(first, second, 'avoid', quote);
  assert.equal((await search('tools'))[1].id, 'render_a');
});

test('a verified playtest can support a method trial, opening a preview or writing a verdict in the log cannot', async t => {
  const { save, propose, search } = await fixture(t);
  const use = save('render_b', 'rendered');
  const quote = '真实输入后角色状态检查通过';
  const playtest = { id: 'job', status: 'passed', sourceSha256: 'b'.repeat(64) };
  await assert.rejects(propose(use, save('start_game_preview', quote, { playtest }), 'prefer', quote));
  await assert.rejects(propose(use, save('run_godot_playtest', quote), 'prefer', quote));
  await propose(use, save('run_browser_playtest', quote, { playtest }), 'prefer', quote);
  assert.equal((await search('tools'))[0].id, 'render_b');
});

test('inapplicable, transient, permission and unrelated failures never change project priorities', async t => {
  const { save, propose, memory, observations } = await fixture(t);
  const quote = '某个执行阶段的原始错误';
  const fail = (code: number | string, args = {}) => save('render_a', quote, { failed: true, code }, true, args);
  for (const code of [401, 403, 429, 503, 'ETIMEDOUT', 'EACCES', 'INVALID_ARGUMENT',
    'FILE_AUTH_CHANGED', 'PROJECT_AUTH_REQUIRED', 'PROJECT_READ_ONLY', 'SANDBOX_UNAVAILABLE']) {
    await assert.rejects(propose(fail(code), fail(code), 'avoid', quote));
    assert.equal(observations.hint(['load_capabilities','project_memory']), '');
  }
  await assert.rejects(propose(fail(1, { command: 'first' }), fail(1, { command: 'second' }), 'avoid', quote));
  assert.equal(observations.hint(['load_capabilities','project_memory']), '');
  assert.deepEqual(await memory().methodHints(owner, project, query), []);
});

test('unchanged human approval retains an evidence binding, later human edits cannot silently inherit the weight', async t => {
  const { save, check, propose, memory, search } = await fixture(t);
  const { noteId } = await propose(save('render_b', 'produced'), check('pass'), 'prefer');
  const entry = (await memory().list(owner, project))[0];
  const live = await memory().review(owner, project, noteId, entry.revision, 'approved');
  assert.equal((await search('tools'))[0].experience?.noteId, noteId);
  await memory().review(owner, project, noteId, live.revision, 'approved', undefined, '使用手工校对流程，不再自动判断。');
  assert.equal((await search('tools'))[0].experience, undefined);
});

test('later user feedback can qualify a method, assistant claims and removed feedback cannot', async t => {
  const { save, store, tool, search } = await fixture(t);
  const useRef = save('render_a', 'rendered');
  const quote = '这次导出的透明封面有白边，下次先试别的办法。';
  const message = { id: 'feedback', mode: 'ark', role: 'user', text: quote, at: new Date(Date.now()+2000).toISOString() };
  const write = (messages: typeof message[]) => store.put('session', owner, { id: session, projectId: project, messages });
  const submit = () => tool.execute('proposal', {
    title: scenario, category: 'pitfalls', claim: '用户反馈边缘泛白，其他方法不可用时可复验。',
    source: { kind: 'message', ref: message.id, quote }, method: { outcome: 'avoid', useRef },
  });
  write([{ ...message, role: 'assistant' }]);
  await assert.rejects(submit());
  write([{ ...message, at: new Date(0).toISOString() }]);
  await assert.rejects(submit());
  write([message]);
  await submit();
  assert.equal((await search('tools'))[1].experience?.outcome, 'avoid');
  write([]);
  assert.equal((await search('tools'))[0].id, 'render_a');
});

test('folded search carries specific tool feedback and never applies it to other actions of the same guide', async () => {
  const guide: SkillSummary = { id:'guide', name:'media', description:'media workflow', category:'自定义', enabled:true, updatedAt:'' };
  const search = createCapabilitySearch({ plugins:[], skills:[guide], tools:()=>[
    { name:'art', label:'art', description:'illustration' }, { name:'clip', label:'clip', description:'cinema' },
  ], skillForTool:()=>guide, methodHints: async () => [{ noteId:'ref', outcome:'avoid', target:{tool:'art'} }] });
  const find = async (query:string) => result(await search.execute('search', {query})).matches[0];
  const row = await find('illustration');
  assert.equal(row.id, 'guide');
  assert.deepEqual(row.experience, { noteId:'ref', outcome:'avoid', tool:'art' });
  assert.equal((await find('cinema')).experience, undefined);
});

test('a matching scenario keeps version, platform and file constraints', async () => {
  const { matchesMemoryScenario } = await import('../apps/agent/project-memory-search.ts');
  assert.equal(matchesMemoryScenario('Windows 4.2 模板处理', 'Windows 4.3 模板处理'), false);
  assert.equal(matchesMemoryScenario('Linux 目录文件排序', 'Windows 目录文件排序'), false);
  assert.equal(matchesMemoryScenario('src/data.json 读取', 'src/old.json 读取'), false);
  assert.equal(matchesMemoryScenario('Windows 4.2 模板处理', '模板处理 Windows 4.2'), true);
});
