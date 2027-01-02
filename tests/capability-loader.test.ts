import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { IsolatedExecutor } from '../apps/agent/isolation.ts';
import { createMediaTools } from '../apps/agent/media-tools.ts';
import assert from 'node:assert/strict';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { catalog } from '../packages/shared/catalog.ts';
import { pluginsInExpertScope } from '../packages/shared/expert-teams.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
const pool = [
  'read_file',
  'search_project',
  'write_file',
  'generate_image',
  'generate_video',
  'prepare_game_asset',
  'prepare_frontend_engine',
  'analyze_reference',
  'run_browser_playtest',
].map((name) => ({ name })) as AgentTool[];
test('ordinary Act keeps authorized file operations ready without any trigger or manual load', async () => {
  const names = ['search_project', 'write_file', 'edit_file', 'apply_patch'];
  const tools = [...names, 'delete_file', 'prepare_frontend_engine'].map(name => ({ name })) as AgentTool[];
  const loader = capabilityLoader(tools, '继续上次的工作', false, undefined, { gameTeamActive: false });
  const expected = [...names, 'load_capabilities'];
  assert.deepEqual(loader.select().map(t => t.name), expected);
  assert.deepEqual(loader.loadedGroups(), []);
  const load = loader.select().find(t => t.name === 'load_capabilities')!;
  await load.execute('code', { groups: ['code'] });
  assert.deepEqual(loader.select().map(t => t.name), expected);
  assert.equal(loader.recoverMissingTool('write_file'), undefined);
  const prior = new Set(loader.loadedGroups());
  assert.equal(loader.recoverMissingTool('delete_file', prior), 'project');
  assert.equal(loader.recoverMissingTool('delete_file', prior), 'project', 'same response, no replay');
  assert.equal(loader.recoverMissingTool('delete_file', new Set(loader.loadedGroups())), undefined);
});

test('project documents keep text search without preloading source-specific tools', () => {
  const tools = [...pool, { name: 'inspect_module_links' } as AgentTool];
  for (const mode of ['act', 'plan', 'goal']) {
    const names = (prompt: string) => capabilityLoader(tools, prompt, mode === 'plan', undefined,
      { gameTeamActive: false, goal: mode === 'goal' }).select().map(t => t.name);
    const document = names('核对项目中的说明文件');
    assert(document.includes('search_project'), mode);
    assert(!document.includes('inspect_module_links'), mode);
    assert(!names('核对文件 main.ts 的模块导出').includes('inspect_module_links'), mode);
  }
});

test('starter declarations fit the gateway budget even with many approved MCP tools', () => {
  const names = ['read_file', 'write_file', 'edit_file', 'apply_patch', 'search_project'];
  const pool = [...Array.from({ length: 70 }, (_, i) => 'mcp_test_' + i), ...names].map(name => ({ name })) as AgentTool[];
  const tools = capabilityLoader(pool, '继续', false).select().map(t => t.name);
  assert.equal(tools.length, names.length + 1);
  assert(names.every(name => tools.includes(name)));
  assert(tools.includes('load_capabilities'));
});

test('model search ranks the whole authorized catalog, paginates and never executes or implicitly loads', async () => {
  let calls = 0;
  let ready = true;
  let policy: 'normal' | 'read-only' = 'normal';
  const target = 'mcp_catalog_119';
  const tools = Array.from({ length: 120 }, (_, i) => ({
    name: 'mcp_catalog_' + i,
    label: i >= 117 ? '鲸鱼声纹' : '普通记录',
    description: '检索研究目录',
    executionMode: i === 116 ? 'sequential' : 'parallel',
    execute: async () => { calls++; },
  })) as unknown as AgentTool[];
  let saved: string[] = [];
  const loader = capabilityLoader(tools, '鲸鱼声纹', false,
    list => list.filter(t => t.name !== 'mcp_catalog_117'), {
      gameTeamActive: false, goal:true, filePolicy: () => policy,
      ready: n => n !== 'mcp_catalog_118' && (ready || n !== target),
      onLoaded: (_, ids) => {saved=ids;},
    });
  const load = loader.select().find(t=>t.name==='load_capabilities')!;
  const search = async (query:string,offset=0) => {
    const [part] = (await load.execute('find',{query,offset})).content;
    assert(part.type==='text');
    const {matches,total,nextOffset} = JSON.parse(part.text);
    return {ids:matches.map((m:{name:string})=>m.name),total,nextOffset};
  };
  assert.deepEqual((await search('鲸鱼声纹')).ids,[target]);
  const page = await search('研究目录');
  assert.equal(page.total,118);
  assert.equal(page.nextOffset,8);
  const next = await search('研究目录',page.nextOffset);
  assert.equal(new Set([...page.ids,...next.ids]).size,16);
  assert.equal((await search('MCP_CATALOG_119')).ids[0],target);
  assert.equal((await search('普通记录 MCP_CATALOG_119')).ids[0],target);
  assert.deepEqual(loader.select(),[load]);
  assert.deepEqual(saved,[]);
  await assert.rejects(load.execute('mixed',{query:'鲸鱼',tools:[target]}));
  await assert.rejects(load.execute('missing',{tools:[target,'mcp_catalog_117']}));
  assert.deepEqual(saved,[]);
  await load.execute('single',{tools:[target]});
  assert.deepEqual(saved,[target]);
  assert.deepEqual(loader.select().map(t=>t.name),[target,'load_capabilities']);
  await load.execute('bulk',{groups:['mcp']});
  assert.equal(loader.select().length,64);
  await load.execute('pin',{tools:[target]});
  assert(loader.select().some(t=>t.name===target));
  ready = false;
  policy = 'read-only';
  assert.equal((await search('鲸鱼声纹')).total,0);
  assert.equal((await search('研究目录')).total,116);
  assert(!loader.select().some(t=>t.name===target));
  await assert.rejects(load.execute('write',{tools:['mcp_catalog_116']}));
  await assert.rejects(load.execute('stale',{tools:[target]}));
  assert.equal(calls,0);
});

test('general extensions are invariant to task wording and follow only explicit tool selections', async () => {
  const ids=['review_visual_output','capture_visual_output','browser_open','computer_session',
    'generate_audio','generate_video','inspect_module_links','verify_project','consult_specialists',
    'propose_project_memory','plan_subagents','record_progress'];
  const tools=ids.map(name=>({name})) as AgentTool[];
  for (const text of ['你好','制作网页，参考图片做独立视觉验收','实现 main.ts、运行测试，电脑操作、协作、会审、总结项目经验、生成音乐和视频']) {
    const loader=capabilityLoader(tools,text,false,undefined,{gameTeamActive:false});
    assert.deepEqual(loader.loadedGroups(),[]);
    assert.deepEqual(loader.select().map(t=>t.name),['load_capabilities']);
    await loader.select()[0].execute('select',{tools:['capture_visual_output']});
    assert.deepEqual(loader.select().map(t=>t.name),['capture_visual_output','load_capabilities']);
  }
});

test('workbenches expose authorized project tools without inferring an implementation request', async () => {
  const saved: string[][] = [];
  const loader = capabilityLoader(pool, '你可以把网页地址发给我', false, undefined, {
    gameTeamActive: true, onLoaded: groups => saved.push(groups),
  });
  const load = loader.select().find(tool => tool.name === 'load_capabilities')!;
  assert.match(load.description, /project .*prepare_frontend_engine/);
  await load.execute('code-only', { groups: ['code'] }, new AbortController().signal);
  assert(loader.select().some(tool => tool.name === 'write_file'));
  assert(loader.select().some(tool => tool.name === 'prepare_frontend_engine'));
  assert.equal(loader.recoverMissingTool('prepare_frontend_engine'), undefined);
  assert(saved.at(-1)?.includes('project'));
  assert(loader.select().some(tool => tool.name === 'write_file'));
  assert.equal(loader.recoverMissingTool('write_file'), undefined);
  assert.equal(loader.recoverMissingTool('invented_tool'), undefined);
});

test('undeclared calls cannot recover denied, withheld, planning or read-only writes', () => {
  for (const loader of [
    capabilityLoader(pool.filter(t => t.name !== 'write_file'), '查看', false),
    capabilityLoader(pool, '查看', false, tools => tools.filter(t => t.name !== 'write_file')),
    capabilityLoader(pool, '创建项目', true),
    capabilityLoader(pool, '只读，不要写入文件', false, undefined, {filePolicy: () => 'read-only'}),
  ]) {
    const before = loader.loadedGroups();
    assert.equal(loader.recoverMissingTool('write_file'), undefined);
    assert.deepEqual(loader.loadedGroups(), before);
    assert(!loader.select().some(tool => tool.name === 'write_file'));
  }
});
test('the same game workbench exposes authorized tools independent of prompt wording', () => {
  const names = capabilityLoader(pool, '复刻参考录屏里的游戏，保留角色与战斗风格', false,undefined,{gameTeamActive:true})
    .select()
    .map((t) => t.name);
  for (const name of ['write_file', 'generate_image', 'analyze_reference', 'run_browser_playtest'])
    assert(names.includes(name));
  assert(names.includes('generate_video'));
  for (const prompt of ['为角色生成大招动画和过场CG视频','举例说明工具如何工作，不生成内容','xyz']) {
    const other = capabilityLoader(pool, prompt, false, undefined, {gameTeamActive:true});
    assert.deepEqual(other.select().map(t => t.name), names);
  }
  const plan = capabilityLoader(pool, '复刻参考录屏里的游戏', true)
    .select()
    .map((t) => t.name);
  assert(
    !plan.includes('write_file') &&
      !plan.includes('generate_image') &&
      !plan.includes('generate_video'),
  );
  assert(
    capabilityLoader(pool, '保存当前产物', false)
      .select()
      .some((t) => t.name === 'write_file'),
  );
  for (const intent of ['制作角色走路序列帧', '生成一组游戏图标', '将大招动画抠成透明背景']) {
    const tools = capabilityLoader(pool, intent, false,undefined,{gameTeamActive:true})
      .select()
      .map((t) => t.name);
    assert(tools.includes('prepare_game_asset'), intent);
  }
  assert(
    !capabilityLoader(pool, '生成透明角色序列帧', true)
      .select()
      .some((t) => t.name === 'prepare_game_asset'),
  );
});

test('manually loaded groups persist across requests while current authorization and Plan projection remain restrictive', async () => {
  const calls: string[][] = [];
  const first = capabilityLoader(pool, '整理项目', false, undefined, {
    onLoaded: (groups) => calls.push(groups),
  });
  assert(!first.select().some((tool) => tool.name === 'generate_video'));
  const loader = first.select().find((tool) => tool.name === 'load_capabilities')!;
  await loader.execute('load-video', { groups: ['video'] }, new AbortController().signal);
  assert(first.loadedGroups().includes('video'));
  assert(calls.at(-1)?.includes('video'));
  const restored = capabilityLoader(pool, '继续项目', false, undefined, {
    loadedGroups: first.loadedGroups(),
  });
  assert(restored.select().some((tool) => tool.name === 'generate_video'));
  const pluginDisabled = capabilityLoader(
    pool.filter((tool) => tool.name !== 'generate_video'),
    '继续项目',
    false,
    undefined,
    { loadedGroups: first.loadedGroups() },
  );
  assert(
    pluginDisabled.loadedGroups().includes('video'),
    'declaration memory is independent of a temporarily disabled plugin',
  );
  assert(
    !pluginDisabled.select().some((tool) => tool.name === 'generate_video'),
    'restoring groups cannot restore unauthorized tools',
  );
  let projected = true;
  const projection = capabilityLoader(
    pool,
    '继续项目',
    false,
    (tools) => (projected ? tools.filter((tool) => tool.name !== 'generate_video') : tools),
    { loadedGroups: first.loadedGroups() },
  );
  assert(!projection.select().some((tool) => tool.name === 'generate_video'));
  assert(projection.loadedGroups().includes('video'));
  projected = false;
  assert(projection.select().some((tool) => tool.name === 'generate_video'));
  let planPersistCalls = 0;
  const plan = capabilityLoader(pool, '生成视频', true, undefined, {
    loadedGroups: first.loadedGroups(),
    onLoaded: () => planPersistCalls++,
  });
  assert.deepEqual(plan.loadedGroups(), []);
  assert(
    !plan
      .select()
      .some((tool) => tool.name === 'generate_video' || tool.name === 'load_capabilities'),
  );
  assert.equal(
    planPersistCalls,
    0,
    'a read-only Plan must not erase the durable execution capability state',
  );
});

test('private progress notes stay deferred in plain chat, load naturally for development or Goal, and remain unavailable in Plan or when absent from the authorized pool', async () => {
  const withNotes = [...pool, { name: 'record_progress' } as AgentTool];
  const ordinary = capabilityLoader(withNotes, '检查完整历史', false);
  assert(!ordinary.select().some((tool) => tool.name === 'record_progress'));
  for (const [intent, goal] of [
    ['开发一个游戏', false],
    ['继续当前目标', true],
  ] as const)
    assert(
      capabilityLoader(withNotes, intent, false, undefined, { goal,gameTeamActive:!goal })
        .select()
        .some((tool) => tool.name === 'record_progress'),
    );
  await ordinary
    .select()
    .find((tool) => tool.name === 'load_capabilities')!
    .execute('load-notes', { groups: ['progress'] }, new AbortController().signal);
  assert(ordinary.select().some((tool) => tool.name === 'record_progress'));
  assert(
    !capabilityLoader(withNotes, '开发一个游戏', true, undefined, { goal: true })
      .select()
      .some((tool) => tool.name === 'record_progress'),
  );
  assert(
    !capabilityLoader(pool, '开发一个游戏', false, undefined, { goal: true })
      .select()
      .some((tool) => tool.name === 'record_progress'),
  );
});

test('read-only restrictions survive manual, previous and amended groups and cannot be auto-recovered', async () => {
  const denied = ['write_file', 'edit_file', 'apply_patch', 'delete_file', 'prepare_game_asset',
    'prepare_frontend_engine', 'rollback_shared_changes', 'apply_subagent_changes', 'promote_visual_candidate',
    'edit_game_asset_slot', 'propose_project_memory', 'import_generated_asset', 'import_reference_frame',
    'computer_action', 'mcp_writable'];
  const allow = ['search_project', 'read_file', 'mcp_passive'];
  const tools = [...allow, ...denied].map(name =>
    ({ name, executionMode: name === 'mcp_passive' ? 'parallel' : 'sequential' })) as AgentTool[];
  let policy: 'normal'|'read-only' = 'normal';
  const loader = capabilityLoader(tools, '检查项目记忆', false, undefined,
    { loadedGroups: ['memory', 'project', 'collaboration', 'perception'], filePolicy: () => policy });
  assert(loader.select().some(tool => tool.name === 'write_file'));
  policy = 'read-only';
  const load = loader.select().find(tool => tool.name === 'load_capabilities')!;
  const reply = await load.execute('request', { groups: ['project', 'memory', 'collaboration', 'image'] });
  const [part] = reply.content;
  assert(part.type === 'text');
  const result = JSON.parse(part.text);
  assert.match(result.note, /只读/);
  assert(denied.every(name => !result.available.includes(name)));
  assert.deepEqual(loader.select().map(t => t.name), [...allow, 'load_capabilities']);
  for (const name of denied) assert.equal(loader.recoverMissingTool(name), undefined);
});

test('general audio is model-selected, leaving workbench defaults and plugin permissions intact', async () => {
  const prompt = '帮我编一段恐怖的旋律';
  for (const team of [null, 'game-canvas-2d', 'game-threejs-3d', 'game-godot', null] as const) {
    const plugins = pluginsInExpertScope(catalog, team);
    const audio = plugins.find(p => p.id === 'audio-generation')!;
    assert.equal(audio.enabled, false);
    assert.equal(audio.installed, false);
    if (!team) assert(!plugins.some(p => p.tools.includes('prepare_game_asset')));
    const select = (enabled: boolean, planning = false, input = prompt) => {
      const tools = plugins.filter(p => enabled || p.id !== audio.id)
        .flatMap(p => p.tools).map(name => ({ name })) as AgentTool[];
      return capabilityLoader(tools, input, planning, undefined, { gameTeamActive: !!team })
        .select().map(tool => tool.name);
    };
    assert(!select(false).includes('generate_audio'));
    assert(!select(true, true).includes('generate_audio'));
    assert.deepEqual(select(true, false, '分析已有的旋律'), select(true));
    if (team) for (const name of audio.tools) assert(select(true).includes(name), name);
    else {
      assert(!select(true).includes('generate_audio'));
      const available = audio.tools.map(name => ({name})) as AgentTool[];
      const loader = capabilityLoader(available, prompt, false,undefined,{gameTeamActive:false});
      await loader.select().find(t => t.name==='load_capabilities')!.execute('audio',{groups:['audio']});
      assert(loader.select().some(t=>t.name==='generate_audio'));
    }
  }
});

test('shared job tools alone do not advertise image or video groups in ordinary sessions', () => {
  const pool = ['get_media_job', 'wait_media_job', 'import_generated_asset'].map(name => ({ name })) as AgentTool[];
  const loader = capabilityLoader(pool, '继续核对文件', false, undefined, { gameTeamActive: false });
  const declaration = loader.select().find(t => t.name === 'load_capabilities')!;
  assert.doesNotMatch(declaration.description, /\b(?:image|video)\b/);
  assert.equal(loader.recoverMissingTool('get_media_job'), 'audio');
  assert.equal(loader.recoverMissingTool('generate_audio'), undefined);
});

test('ordinary audio history cannot recover game-only jobs after leaving a team', async t => {
  const projectId = randomUUID(), sessionId = randomUUID();
  const image = { id: randomUUID(), projectId, sessionId, requestId: 'game:image',
    kind: 'image', name: 'specialist', status: 'completed' };
  const audio = { ...image, id: randomUUID(), kind: 'audio', name: 'general' };
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(init.method, 'GET');
    return Response.json(url.pathname === '/api/generations' ? [image, audio] : image);
  });
  const tools = createMediaTools({
    apiUrl: 'http://localhost', token: 'fixture', root: tmpdir(),
    projectId, sessionId, runId: randomUUID(), assetIds: new Set(), runIds: new Set(),
    executor: new IsolatedExecutor(tmpdir()), report() {}, audioOnly: true, audioGeneration: true,
    allowed: ['get_media_job', 'generate_audio', 'generate_video', 'import_generated_asset'],
  });
  assert(!tools.some(t => t.name === 'generate_video'));
  const lookup = tools.find(t => t.name === 'get_media_job')!;
  const list = await lookup.execute('list', {});
  assert.match(JSON.stringify(list.content), /general/);
  assert.doesNotMatch(JSON.stringify(list.content), /specialist/);
  const exact = await lookup.execute('exact', { jobId: image.id });
  assert.match(JSON.stringify(exact.content), /不属于当前会话/);
  const imported = await tools.find(t => t.name === 'import_generated_asset')!
    .execute('import', { jobId: image.id, path: 'specialist.png' });
  assert.match(JSON.stringify(imported.content), /不属于当前会话/);
});

test('ordinary Act only preloads stage tools when complexity requires them and preserves the existing working tools', () => {
  let staged = false;
  const tools = [...pool, {name:'record_progress'} as AgentTool, {name:'read_progress'} as AgentTool];
  const loader = capabilityLoader(tools, 'Fix a typo in a file and test it', false, undefined,
    { stagedAct: () => staged, gameTeamActive: false });
  const before = loader.select().map(t => t.name);
  assert(!before.includes('record_progress'));
  assert(!before.includes('read_progress'));
  staged = true;
  const after = loader.select().map(t => t.name);
  assert(after.includes('record_progress'));
  assert(after.includes('read_progress'));
  assert(before.every(name => after.includes(name)));
  staged = false;
  assert.deepEqual(loader.select().map(t => t.name), before);
});

test('the model may ask for unavailable audio by group or by name without receiving a grant', async () => {
  let calls = 0;
  const host = capabilityLoader([], '请解释生成音频这四个字', false, undefined,
    {gameTeamActive:false, audioUnavailable:() => { calls++; return 'audio-generation disabled'; }});
  const tool = host.select().find(t => t.name === 'load_capabilities')!;
  assert.equal(calls, 0);
  for (const arg of [{groups:['audio']},{tools:['generate_audio']}]) {
    const result = await tool.execute('why',arg);
    assert.match(JSON.stringify(result.content), /audio-generation disabled/);
    assert(!host.select().some(t => t.name === 'generate_audio'));
  }
  assert.equal(calls, 2);
});

test('Plan exposes the complete authorized reference analysis and polling chain without previous groups', () => {
  const names=['list_references','analyze_reference','analyze_attachment','get_perception_result',
    'read_game_version','search_web_guidance','read_web_guidance'];
  const authorized=[...names,'write_file','computer_action'].map(name=>({name})) as AgentTool[];
  const plan=capabilityLoader(authorized,'',true,undefined,{gameTeamActive:false});
  const tools=plan.select().map(t=>t.name);
  for(const name of names) assert.ok(tools.includes(name),name);
  for(const name of ['write_file','computer_action','load_capabilities']) assert.ok(!tools.includes(name));
});

test('only an exact duplicate of a global read-only policy can omit its delivery path',async()=>{
 const applied:unknown[]=[],submitted:unknown[]=[];
 const tool=capabilityLoader(pool,'请勿修改文件',false,undefined,{
    declareFilePolicy:async p=>{applied.push(p);},
    declareRequirements:rules=>{submitted.push(...rules);},
 }).select().find(t=>t.name==='load_capabilities')!;
 const filePolicy={quote:'请勿修改文件',mode:'read-only'};
 const duplicate={action:'deliver',value:'forbid',quote:filePolicy.quote};
 await tool.execute('a',{filePolicy,requirements:[duplicate]});
 assert.deepEqual(applied,[filePolicy]);
 assert.deepEqual(submitted,[]);
 const required={...duplicate,value:'require'};
 const scoped={...duplicate,path:'prices.csv'};
 await tool.execute('b',{filePolicy,requirements:[duplicate,required,scoped]});
 await tool.execute('c',{filePolicy:{...filePolicy,paths:['docs']},requirements:[duplicate]});
 assert.deepEqual(submitted,[required,scoped,duplicate]);
});

test('an inferred input prohibition is enforced on the specific project file, never used to grant delivery', async t => {
  const { mkdtemp, rm, writeFile, realpath } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { declaredFilePolicy } = await import('../apps/agent/file-policy-runtime.ts');
  const { protectedPathBlock } = await import('../apps/agent/file-policy.ts');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lm-constraint-')));
  t.after(() => rm(root, { recursive:true, force:true }));
  const path = join(root, 'verify.mjs');
  await writeFile(path, 'exit()');
  const quote = '不能修改检查程序或规则';
  const prompt = '请在项目根目录生成 result.json，先运行 node verify.mjs，' + quote;
  const accepted: unknown[] = [];
  let policy: import('../apps/agent/file-policy.ts').FilePolicy = 'normal';
  const loader = capabilityLoader(pool, prompt, false, undefined, {
    declareFilePolicy: async rule => { policy = await declaredFilePolicy(root, policy, [prompt], rule); },
    declareRequirements: input => { accepted.push(...input); },
    filePolicy: () => policy,
  }).select().find(t => t.name === 'load_capabilities')!;
  const required = { action:'deliver', value:'require', path:join(root,'result.json'), format:'json', quote:prompt };
  const check = { action:'test', value:'require', command:'node verify.mjs', quote:prompt };
  const input = { action:'deliver', value:'forbid', path, quote };
  await loader.execute('register', { requirements:[required,check,input] });
  assert.deepEqual(accepted, [required,check]);
  assert(protectedPathBlock(policy, ['verify.mjs'], 'edit_file'));
  assert(!protectedPathBlock(policy, ['result.json'], 'edit_file'));
  await assert.rejects(loader.execute('invented', {requirements:[{...input,quote:'非原句'}]}), /原句/);
  await assert.rejects(loader.execute('outside', {requirements:[{...input,path:join(tmpdir(),'outside.js')}]}), /项目内/);
});
