import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createApi } from '../apps/api/server.ts';
import { createLocalAgent } from '../apps/agent/server.ts';
import { mcpToolPrefix } from '../apps/agent/mcp.ts';
import { useProjectFiles } from './helpers/project-file-fixture.ts';
import { catalog } from '../packages/shared/catalog.ts';
import {
  expertTeamIds, gameExpertTeam, isGameExpertTeam, pluginsInExpertScope, skillAvailable,
  type CapabilityScope, type ExpertTeamChoice, type ProjectCapabilityKind,
} from '../packages/shared/expert-teams.ts';
import type { CloudBootstrap, LocalBootstrap, McpPlugin, Project, Run, Session, Skill, ToolDetail, WorkMode } from '../packages/shared/types.ts';

test('only known game teams select game defaults', () => {
  for (const id of [undefined, null, 'none', 'project', 'content-creation', 'future-specialist']) assert.equal(isGameExpertTeam(id), false);
  for (const id of ['game-development', 'game-canvas-2d', 'game-threejs-3d', 'game-godot']) assert.ok(isGameExpertTeam(id));
});

test('every team extends the same base, preserving plugin grants and skill boundaries', () => {
  const general = pluginsInExpertScope(catalog, null);
  const base = new Set(general.flatMap(p => p.tools));
  for (const tool of ['plan_subagents', 'read_subagent_memory', 'consult_specialists',
    'browser_open', 'computer_session', 'search_web_guidance', 'read_file'])
    assert(base.has(tool), tool);
  for (const tool of ['run_browser_playtest', 'run_godot', 'evaluate_game_visuals', 'read_game_version'])
    assert(!base.has(tool), tool);
  for (const team of expertTeamIds) {
    const composed = pluginsInExpertScope(catalog, team);
    assert(!composed.some(p => p.tools.includes('verify_project')));
    for (const plugin of general) {
      const extended = composed.find(p => p.id === plugin.id)!;
      assert(extended);
      assert.equal(extended.installed, plugin.installed);
      assert.equal(extended.enabled, plugin.enabled);
      for (const tool of plugin.tools) assert(extended.tools.includes(tool), team + ' / ' + tool);
    }
    const skill = { id: 'base-skill', enabled: true, scope: { kind: 'global' } as const };
    assert(skillAvailable(skill, 'p', team));
    assert(!skillAvailable({ ...skill, enabled: false }, 'p', team));
    assert(!skillAvailable(skill, 'p', team, { skills: [skill.id] }));
    assert(!skillAvailable({ ...skill, scope: { kind: 'project', projectId: 'q' } }, 'p', team));
    for (const expertTeamId of expertTeamIds) {
      const scoped = { ...skill, scope: { kind: 'expert-team' as const, expertTeamId } };
      assert.equal(skillAvailable(scoped, 'p', team), expertTeamId === team);
    }
  }
});

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString());
}

test('Main discovers global, project and team capabilities only in the configured scope',
  { timeout: 45_000 }, t => checkScope(t, false));
test('general projects use the selected workbench for one run without changing the next run',
  { timeout: 45_000 }, t => checkScope(t, true));

test('branch settings and rejected plans do not leak into the next run',
  { timeout: 45_000 }, t => checkScope(t, false, true));

async function checkScope(t: import('node:test').TestContext, turnOnly: boolean, branchOnly = false) {
  const dir = await mkdtemp(join(tmpdir(), 'lm-expert-team-'));
  // Goal fingerprints its project before sending the first request.
  await useProjectFiles(t, dir);
  const requests: { messages: unknown[]; tools?: { function: { name: string } }[] }[] = [];
  const calls: { name: string; args: unknown }[] = [];
  const mcpCalls: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url?.startsWith('/mcp/')) {
      if (req.method !== 'POST') return res.writeHead(405).end();
      const message = await readBody(req);
      if (message.id === undefined) return res.writeHead(202).end();
      const result = message.method === 'initialize'
        ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'scope fixture', version: '1' } }
        : message.method === 'tools/list'
          ? { tools: [{ name: 'scope_echo', description: 'Read a fixture marker', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } }] }
          : { content: [{ type: 'text', text: `MCP_PRIVATE_RESULT_${mcpCalls.push(req.url)}` }] };
      return res.writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    }
    requests.push(await readBody(req));
    const call = calls.shift();
    const delta = call ? {
      role: 'assistant',
      tool_calls: [{ index: 0, id: `scope-${requests.length}`, type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args) } }],
    } : { role: 'assistant', content: '已完成范围检查。' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const final of [false, true]) {
      res.write(`data: ${JSON.stringify({
        id: 'scope-fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: final ? {} : delta, finish_reason: final ? (call ? 'tool_calls' : 'stop') : null }],
        ...(final ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
      })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const api = await createApi({ dataDir: dir, demo: true, arkKey: 'unpaid-scope-fixture', arkBase: `${base}/api/v3` });
  await api.app.listen({ host: '127.0.0.1', port: 0 });
  const local = await createLocalAgent({
    dataDir: dir, apiUrl: api.app.listeningOrigin, tickMs: 3_600_000,
    computerHost: turnOnly ? {
      async openWebUrl() { return assert.fail('no launch expected'); },
      async ask() { return assert.fail('no actions expected'); },
      async chooseFile() { return undefined; },
      async preview() { return assert.fail('no screenshot expected'); },
      end() {},
    } : undefined,
  });
  try {
    const login = (await api.app.inject({ method: 'POST', url: '/api/auth/demo', payload: {} })).json();
    const owner = login.user.id;
    const headers = { authorization: `Bearer ${login.token}` };
    async function post<T>(url: string, payload: Record<string, unknown>, method: 'POST' | 'PATCH' = 'POST') {
      const app = url.startsWith('/api/') ? api.app : local.app;
      const response = await app.inject({ method, url, payload, headers });
      assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
      return response.json<T>();
    }
    async function turn(sessionId: string, choice?: ExpertTeamChoice, prompt = '检查项目并准备实现。', workMode?: WorkMode,
      browserPreference?: Session['browserPreference'], expected: Run['status']='completed') {
      const index = requests.length;
      const run = await post<Run>(`/local/sessions/${sessionId}/runs`, {
        prompt, browserPreference, mode: 'ark', ...(turnOnly && { expertTeamScope: 'turn' }), ...(choice ? { expertTeamChoice: choice } : {}),
        ...(workMode || choice ? { workMode: workMode ?? 'act' } : {}),
      });
      const deadline = Date.now() + 8000;
      let current: Run;
      do {
        await delay(25);
        current = local.store.get<Run>('run', run.id, owner)!;
      } while (current.status === 'running' && Date.now() < deadline);
      assert.equal(current.status, expected, current.error);
      assert(requests.length > index, 'the Main model saw a request');
      return { run: current, index };
    }
    if (turnOnly) {
      await post('/api/plugins/playtest', { installed: true, enabled: true }, 'PATCH');
      const generalProject = await post<Project>('/local/projects', { name: 'Flexible' });
      const flexible = await post<Session>('/local/sessions', { projectId: generalProject.id });
      const chat = await post<Session>('/local/sessions', { projectId: generalProject.id });
      const system = (i: number) =>
        JSON.stringify(requests[i].messages.filter(m => (m as { role: string }).role === 'system'));
      const advice = await turn(chat.id, 'none', '如何提升网页的高级感？', 'act');
      assert.equal(requests.length, advice.index + 1);
      assert.doesNotMatch(system(advice.index), /采集实际输出|review_visual_output|capture_visual_output/);
      calls.push({ name:'load_capabilities', args:{query:'独立视觉评审'} },
        {name:'load_capabilities', args:{tools:['review_visual_output']}});
      const chosen = await turn(chat.id, 'none', '检查一下。', 'act');
      const toolNamesAt = (n:number) => requests[chosen.index+n].tools!.map(t => t.function.name);
      assert(!toolNamesAt(0).includes('review_visual_output'));
      assert(!toolNamesAt(1).includes('review_visual_output'));
      assert.match(JSON.stringify(requests[chosen.index+1].messages), /review_visual_output/);
      assert(toolNamesAt(2).includes('review_visual_output'));
      assert(!toolNamesAt(2).includes('capture_visual_output'));
      for (const preference of [undefined, 'system', 'panel'] as const) {
        calls.push({ name: 'load_capabilities', args: { groups: ['browser'] } });
        const { index } = await turn(chat.id, 'none', '解释浏览器缓存，不需要打开网页。', 'act', preference);
        assert.doesNotMatch(system(index), /browser_open|现场演示|避免工具名|selectLesson|codePaths/);
        assert(!requests[index].tools?.some(t => t.function.name === 'browser_open'));
        const next = requests[index + 1].tools!;
        const open = next.find(t => t.function.name === 'browser_open');
        assert(open);
        if (preference === 'system') {
          assert.match(JSON.stringify(open), /系统默认浏览器/);
          assert.doesNotMatch(JSON.stringify(open), /screenshot|newSession/);
        } else assert.match(JSON.stringify(open), /screenshot/);
        assert(!next.some(t => t.function.name === 'browser_action'));
      }
      const capacity = await turn(chat.id, 'none',
        '交付 report.json，按当前容量计算 0、3、7、18 各占多少箱。顶层 units 为每箱可用件数，boxes 为按输入顺序的数量数组。', 'act');
      assert.match(system(capacity.index), /遵守指定输出格式.*主动用 project_memory.*read_tool_result/);
      assert.doesNotMatch(system(capacity.index), /derive|left、op、right|inspect_module_links|JS\/TS|用ast模式/);
      assert.match(JSON.stringify(requests[capacity.index].tools?.find(t => t.function.name === 'read_file')), /derived.expected/);
      const document = await turn(chat.id, 'none', '整理项目说明文件。', 'act');
      assert(!requests[document.index].tools?.some(t => t.function.name === 'inspect_module_links'));
      for (const [team, label, tool] of [
        ['game-canvas-2d', '纯前端HTML', 'run_browser_playtest'],
        ['game-threejs-3d', 'Three.js 3D', 'prepare_frontend_engine'],
        ['game-godot', 'Godot', 'inspect_godot_integration'],
      ] as const) {
        const result = await turn(flexible.id, team, '制作可玩的游戏，再实际试玩。', 'act');
        assert.equal(result.run.expertTeamId, team);
        assert(JSON.stringify(requests[result.index]).includes('当前引擎：' + label));
        assert(requests[result.index].tools?.some(entry => entry.function.name === tool));
        assert.equal(local.store.get<Project>('project', generalProject.id, owner)?.engine, '通用');
      }
      const production = await turn(flexible.id, 'content-creation', '制作真人电影镜头、封面和中文配音', 'act');
      const modelInput = requests[production.index];
      const names = modelInput.tools?.map(t => t.function.name) ?? [];
      for (const name of ['generate_image', 'generate_audio', 'generate_video', 'wait_media_job']) assert(names.includes(name), name);
      assert(!names.includes('prepare_game_asset'));
      assert(!names.includes('run_browser_playtest'));
      assert.match(JSON.stringify(modelInput.messages), /代码制作视频/);
      assert.match(JSON.stringify(modelInput.messages), /视频模型直出/);
      assert.doesNotMatch(JSON.stringify(modelInput.tools), /chroma_sprite|referenceLayer|Seedance2.5/);
      assert.equal(production.run.expertTeamId, 'content-creation');
      const footage = await turn(flexible.id, 'content-creation', '搜索数据中心实拍视频素材，预览并推荐片段', 'act');
      const footageInput = requests[footage.index];
      const footageNames = footageInput.tools?.map(t => t.function.name) ?? [];
      for (const name of ['search_video_materials','prepare_video_source','inspect_video_material','export_video_clip'])
        assert(footageNames.includes(name), name);
      assert(footageNames.includes('generate_video'));
      assert.match(JSON.stringify(footageInput.messages), /视频素材搜索/);
      const guide = api.store.list<Skill>('skill', owner).find(skill => skill.slug === 'video-material-search')!;
      for (const [kind, capabilityId] of [['skills', guide.id], ['plugins', 'video-materials']]) {
        const pause = (paused: boolean) => post('/local/projects/' + generalProject.id + '/capabilities',
          { kind, capabilityId, paused }, 'PATCH');
        await pause(true);
        const restricted = await turn(flexible.id, 'content-creation', '搜索视频素材', 'act');
        assert(!requests[restricted.index].tools?.some(t => t.function.name === 'search_video_materials'));
        await pause(false);
      }
      const backToGeneral = await turn(flexible.id, undefined, '检查目录', 'act');
      assert.equal(backToGeneral.run.expertTeamId, null);
      assert(!requests[backToGeneral.index].tools?.some(entry => entry.function.name === 'search_video_materials'));
      assert(!requests[backToGeneral.index].tools?.some(entry => entry.function.name === 'generate_video'));
      assert.doesNotMatch(JSON.stringify(requests[backToGeneral.index].messages), /代码制作视频|视频模型直出/);
      const saved = await post<Session>('/local/sessions', { projectId: generalProject.id, expertTeamChoice: 'content-creation' });
      const restored = (await local.app.inject({ url: '/local/bootstrap', headers })).json<LocalBootstrap>();
      assert.equal(restored.sessions.find(s => s.id === saved.id)?.expertTeamChoice, 'content-creation');
      const restoredRun = await turn(saved.id, undefined, '做一个真人电影镜头', 'act');
      assert.equal(restoredRun.run.expertTeamId, 'content-creation');
      assert(requests[restoredRun.index].tools?.some(entry => entry.function.name === 'generate_video'));
      await post('/local/sessions/' + saved.id, { expertTeamChoice: 'project' }, 'PATCH');
      assert.equal((await turn(saved.id, undefined, '检查项目目录', 'act')).run.expertTeamId, null);
      assert(!requests[backToGeneral.index].tools?.some(entry => entry.function.name === 'prepare_frontend_engine'));
      return;
    }
    const initial = (await local.app.inject({ url: '/local/bootstrap', headers })).json<LocalBootstrap>();
    const workspace = initial.projects.find((item) => item.id === initial.sessions[0].projectId);
    assert.equal(workspace?.engine, '通用');
    assert(!workspace.expertTeamId);
    const project = await post<Project>('/local/projects', { name: 'A', engine: 'Three.js' });
    if (branchOnly) {
      const scoped = await post<Session>('/local/sessions', { projectId: project.id });
      for (const value of ['HX74', '恢复默认']) {
        const quote = '本分支：发布通道 = ' + value;
        const directive = value === '恢复默认' ? {action:'resetSession'} : {action:'session', value};
        calls.push({name:'load_capabilities',args:{memory:{quote,title:'发布通道',...directive}}});
        const changed = await turn(scoped.id, 'none', quote);
        assert(requests[changed.index].tools?.some(t => t.function.name === 'load_capabilities'));
        assert.equal(changed.run.toolErrorCount, 0);
      }
      const normal = await turn(scoped.id, 'none', '请修改发布清单文件。');
      assert(requests[normal.index].tools?.some(tool => tool.function.name === 'write_file'));
      calls.push({ name: 'update_plan', args: { steps: [] } }, { name: 'update_plan', args: { steps: [] } });
      const invalid = await turn(scoped.id, 'none', '核对项目中的文件。','act',undefined,'failed');
      assert.equal(invalid.run.delivery?.status,'failed');
      assert.equal(invalid.run.text,'');
      const plans = requests.slice(invalid.index).map(r => !!r.tools?.some(tool => tool.function.name === 'update_plan'));
      // The correction turn retains both errors without re-enabling the invalid plan.
      assert.deepEqual(plans, [true,true,false,false]);
      assert.match(JSON.stringify(requests.at(-1)?.messages),/resolve_operation/);
      const reset = await turn(scoped.id, 'none', '核对另一个文件。');
      assert(requests[reset.index].tools?.some(tool => tool.function.name === 'update_plan'));
      return;
    }
    const other = await post<Project>('/local/projects', { name: 'B', engine: 'Web' });
    const session = await post<Session>('/local/sessions', { projectId: project.id });
    const following = await post<Session>('/local/sessions', { projectId: other.id });
    const pinned = await post<Session>('/local/sessions', {
      projectId: project.id, expertTeamChoice: 'game-threejs-3d',
    });
    assert.equal(pinned.expertTeamChoice, 'game-threejs-3d');
    const mismatchCreate = await local.app.inject({
      method: 'POST', url: '/local/sessions', headers,
      payload: { projectId: project.id, expertTeamChoice: 'game-godot' },
    });
    assert.equal(mismatchCreate.statusCode, 400);
    assert.equal(mismatchCreate.json().code, 'EXPERT_TEAM_ENGINE_MISMATCH');
    const unpinned = await post<Session>(
      `/local/sessions/${pinned.id}`, { expertTeamChoice: 'project' }, 'PATCH',
    );
    assert.equal(unpinned.expertTeamChoice, 'project');
    const mismatchPatch = await local.app.inject({
      method: 'PATCH', url: `/local/sessions/${pinned.id}`, headers,
      payload: { expertTeamChoice: 'game-godot' },
    });
    assert.equal(mismatchPatch.statusCode, 400);
    assert.equal(mismatchPatch.json().code, 'EXPERT_TEAM_ENGINE_MISMATCH');
    const cleared = await post<Session>(
      `/local/sessions/${pinned.id}`, { expertTeamChoice: 'none' }, 'PATCH',
    );
    assert.equal(cleared.expertTeamChoice, 'none');
    const { skills: stock } = (await api.app.inject({ url: '/api/bootstrap', headers })).json<CloudBootstrap>();
    const bundled = stock.find((skill) => skill.slug === 'frontend-game-development');
    assert(bundled);
    const visual = stock.find((skill) => skill.slug === 'game-visual-review');
    assert(visual);
    const scopes: CapabilityScope[] = [
      { kind: 'global' }, { kind: 'project', projectId: project.id },
      { kind: 'expert-team', expertTeamId: gameExpertTeam.id },
    ];
    const skills = await Promise.all(scopes.map((scope) => post<Skill>('/api/skills', {
      name: `Skill ${scope.kind}`, description: 'Fixture capability', category: '测试',
      content: `# Scope skill\nSKILL_PRIVATE_BODY_${scope.kind}`, enabled: true, scope,
    })));
    const refreshed = await local.app.inject({ url: '/local/bootstrap', headers });
    assert.equal(refreshed.statusCode, 200);
    const skillFolder = join(project.root, '.lightmao', 'skills');
    const copies = await readdir(skillFolder);
    assert.equal(copies.length, 1);
    assert.equal(await readFile(join(skillFolder, copies[0], 'SKILL.md'), 'utf8'), skills[1].content);
    await assert.rejects(readdir(join(other.root, '.lightmao', 'skills')), { code: 'ENOENT' });
    const connections: McpPlugin[] = [];
    for (const scope of scopes) {
      const plugin = await post<McpPlugin>('/local/mcp-plugins', {
        projectId: project.id, name: `MCP ${scope.kind}`, transport: 'http',
        endpoint: `${base}/mcp/${scope.kind}`, scope,
      });
      const probe = await post<McpPlugin>(`/local/mcp-plugins/${plugin.id}/probe`, {});
      connections.push(await post<McpPlugin>(`/local/mcp-plugins/${plugin.id}/approve`, {
        catalogHash: probe.catalogHash, tools: ['scope_echo'],
      }));
    }
    const capture = (index: number) => JSON.stringify(requests[index]);
    const hasTool = (index: number, plugin: McpPlugin) => requests[index].tools?.some(
      (tool) => tool.function.name.startsWith(mcpToolPrefix(plugin.id)),
    );
    const assertGeneral = (index: number) => {
      const { messages, tools } = requests[index];
      const instructions = JSON.stringify({
        messages: messages.filter((m) => (m as { role?: string }).role === 'system'), tools,
      });
      assert.match(instructions, /通用桌面 Agent/);
      assert(!instructions.includes(visual.id) && !instructions.includes(visual.name));
      assert.doesNotMatch(instructions, /LightMao game dev|当前引擎：|试玩|原生游戏制作|replayRecipeSha256|playtest|gameplay|gameComparisons|先修订身份偏差/i);
    };
    const generalGoal = await turn(initial.sessions[0].id, undefined, '整理项目说明，交付检查报告。', 'goal');
    assert.equal(generalGoal.run.workMode, 'goal');
    assert.equal(generalGoal.run.expertTeamId, null);
    assertGeneral(generalGoal.index);
    const visualOnly = await turn(session.id, undefined, '只读检查网页视觉层次与参考图。');
    assertGeneral(visualOnly.index);
    assert(!capture(visualOnly.index).includes('review_visual_output'));
    const ordinary = await turn(session.id, undefined, '创建一个可玩的 Three.js 游戏。');
    assertGeneral(ordinary.index);
    assert.equal(ordinary.run.workMode, 'act');
    assert.equal(ordinary.run.expertTeamId, null);
    assert(capture(ordinary.index).includes(skills[0].id));
    assert(capture(ordinary.index).includes(skills[1].id));
    assert(!capture(ordinary.index).includes(skills[2].id));
    assert(!capture(ordinary.index).includes(bundled.id));
    assert(!capture(ordinary.index).includes('prepare_frontend_engine'));
    assert(!capture(ordinary.index).includes('game_contract'));
    assert(!/LightMao game dev|实际试玩|当前引擎：|run_browser_playtest|export_reference_foreground/.test(capture(ordinary.index)));
    assert(!/"playtest"|"engine-job"|"visual-assessment"/.test(JSON.stringify(requests[ordinary.index].tools)));
    assert(hasTool(ordinary.index, connections[0]));
    assert(hasTool(ordinary.index, connections[1]));
    assert(!hasTool(ordinary.index, connections[2]));

    // Names are generated after approval; discover the exact declaration in a real run.
    const selected = await turn(session.id, gameExpertTeam.id);
    for (const skill of skills) assert(selected.run.discoveredSkillIds?.includes(skill.id));
    for (const connection of connections) assert(hasTool(selected.index, connection));
    assert(capture(selected.index).includes(bundled.id));
    assert(selected.run.discoveredSkillIds?.includes(visual.id));
    const selectedTool = requests[selected.index].tools?.find((tool) =>
      tool.function.name.startsWith(mcpToolPrefix(connections[2].id)))?.function.name;
    const globalTool = requests[selected.index].tools?.find((tool) =>
      tool.function.name.startsWith(mcpToolPrefix(connections[0].id)))?.function.name;
    assert(selectedTool && globalTool);
    calls.push(
      { name: 'read_skill_resource', args: { skillId: skills[2].id } },
      { name: 'read_skill_resource', args: { skillId: visual.id } },
      { name: selectedTool, args: {} },
      { name: 'read_skill_resource', args: { skillId: skills[0].id } },
      { name: globalTool, args: {} },
    );
    const used = await turn(session.id);
    assert.equal(used.run.expertTeamId, gameExpertTeam.id, 'the composer choice persists on the session');
    assert.deepEqual(mcpCalls, ['/mcp/expert-team', '/mcp/global']);
    const skillResult = local.store.list<ToolDetail>('tool-detail', owner)
      .find((detail) => detail.runId === used.run.id && detail.name === 'read_skill_resource');
    assert(skillResult);
    assert(JSON.stringify(requests.slice(used.index)).includes('SKILL_PRIVATE_BODY_expert-team'));
    assert(JSON.stringify(requests.slice(used.index)).includes('SKILL_PRIVATE_BODY_global'));
    assert(JSON.stringify(requests.slice(used.index)).includes('用真实操作定位问题'));
    calls.push(
      { name: 'read_session_history', args: { runId: used.run.id, limit: 4000 } },
      { name: 'read_tool_result', args: { ref: skillResult.id } },
    );
    const off = await turn(session.id, 'none', '读取此前团队的私有执行结果。', 'act', undefined, 'failed');
    assert.match(off.run.error!, /read_tool_result/);
    assert.equal(off.run.expertTeamId, null);
    assert(off.run.discoveredSkillIds?.includes(skills[0].id));
    assert(hasTool(off.index, connections[0]));
    assert(!hasTool(off.index, connections[2]));
    assert(!off.run.discoveredSkillIds?.includes(visual.id));
    assert(!JSON.stringify(requests.slice(off.index)).includes('用真实操作定位问题'));
    assert(!JSON.stringify(requests.slice(off.index)).includes('SKILL_PRIVATE_BODY_expert-team'));
    assert(!JSON.stringify(requests.slice(off.index)).includes('MCP_PRIVATE_RESULT_1'));

    await post(`/local/projects/${other.id}`, { expertTeamId: gameExpertTeam.id }, 'PATCH');
    const inherited = await turn(following.id, 'project');
    assert.equal(inherited.run.expertTeamId, gameExpertTeam.id);
    // The inherited team adds its own capabilities without exposing project A.
    assert(capture(inherited.index).includes(skills[0].id));
    assert(capture(inherited.index).includes(skills[2].id));
    assert(!capture(inherited.index).includes(skills[1].id));
    assert(hasTool(inherited.index, connections[0]));
    assert(hasTool(inherited.index, connections[2]));
    assert(!hasTool(inherited.index, connections[1]));
    const override = await turn(following.id, 'none');
    assert.equal(override.run.expertTeamId, null);
    // Opting out removes the team capabilities only.
    assert(capture(override.index).includes(skills[0].id));
    assert(!capture(override.index).includes(skills[2].id));
    assert(hasTool(override.index, connections[0]));
    assert(!hasTool(override.index, connections[2]));
    for (const skill of [bundled, visual]) {
      const blocked = await local.app.inject({
        method: 'POST', url: `/local/sessions/${following.id}/runs`, headers,
        payload: { prompt: '读取', mode: 'ark', expertTeamChoice: 'none', skillIds: [skill.id] },
      });
      assert.equal(blocked.statusCode, 400, blocked.body);
    }

    const policyPath = `/local/projects/${project.id}/capabilities`;
    const setPause = (kind: ProjectCapabilityKind, capabilityId: string, paused: boolean) =>
      post(policyPath, { kind, capabilityId, paused }, 'PATCH');
    const hasNamedTool = (index: number, name: string) =>
      requests[index].tools?.some((tool) => tool.function.name === name);
    assert(!hasNamedTool(ordinary.index, 'search_web_guidance'));
    const settings = [
      ['skills', skills[0].id], ['skills', skills[2].id], ['skills', visual.id],
      ['plugins', 'frontend-engine'], ['mcp', connections[0].id], ['mcp', connections[2].id],
    ] as const;
    for (const [kind, id] of settings) await setPause(kind, id, true);
    const state = (await local.app.inject({ url: '/local/bootstrap', headers })).json<LocalBootstrap>();
    const changed = state.projects.find((p) => p.id === project.id);
    assert.equal(changed?.revision, project.revision, 'project folder authorization is unchanged');
    assert.deepEqual(changed?.capabilityPauses?.mcp, [connections[0].id, connections[2].id]);
    const otherState = state.projects.find((p) => p.id === other.id);
    assert.deepEqual(otherState?.capabilityPauses, {});
    const paused = await turn(session.id, gameExpertTeam.id);
    assert(!paused.run.discoveredSkillIds?.includes(skills[0].id));
    assert(!paused.run.discoveredSkillIds?.includes(skills[2].id));
    assert(!paused.run.discoveredSkillIds?.includes(visual.id));
    assert(paused.run.discoveredSkillIds?.includes(skills[1].id));
    assert(!hasNamedTool(paused.index, 'search_web_guidance'));
    assert(!hasNamedTool(paused.index, 'prepare_frontend_engine'));
    assert(!hasTool(paused.index, connections[0]));
    assert(hasTool(paused.index, connections[1]));
    assert(!hasTool(paused.index, connections[2]));
    assert(!capture(paused.index).includes('MCP_PRIVATE_RESULT_1'));
    const pausedPick = await local.app.inject({
      method: 'POST', url: `/local/sessions/${session.id}/runs`, headers,
      payload: { prompt: '读取此技能', mode: 'ark', expertTeamChoice: gameExpertTeam.id, skillIds: [skills[0].id] },
    });
    assert.equal(pausedPick.statusCode, 400, pausedPick.body);

    const unaffected = await turn(following.id, 'project');
    // Project A's pauses do not affect global or team capabilities in project B.
    assert(unaffected.run.discoveredSkillIds?.includes(skills[0].id));
    assert(unaffected.run.discoveredSkillIds?.includes(skills[2].id));
    assert(unaffected.run.discoveredSkillIds?.includes(visual.id));
    assert(hasNamedTool(unaffected.index, 'search_web_guidance'));
    assert(hasTool(unaffected.index, connections[0]));
    assert(hasTool(unaffected.index, connections[2]));

    await post(`/api/skills/${skills[0].id}`, { enabled: false }, 'PATCH');
    for (const [kind, id] of settings) await setPause(kind, id, false);
    calls.push({name:'load_capabilities',args:{groups:['code']}});
    const restored = await turn(session.id, 'none', '检查项目代码并准备实现。');
    assert(!restored.run.discoveredSkillIds?.includes(skills[0].id), 'global disable takes precedence');
    assert(!restored.run.discoveredSkillIds?.includes(skills[2].id), 'restoring does not select the team');
    assert(!hasNamedTool(restored.index, 'search_web_guidance'));
    assert(hasNamedTool(restored.index+1, 'search_web_guidance'));
    assert(hasTool(restored.index, connections[0]));
    assert(!hasTool(restored.index, connections[2]));

    await post('/api/plugins/playtest', { installed: true, enabled: true }, 'PATCH');
    const canvas = await post<Project>(`/local/projects/${other.id}`, { expertTeamId: 'game-canvas-2d' }, 'PATCH');
    const godot = await post<Project>('/local/projects', {
      name: 'Godot route', engine: 'Godot', expertTeamId: 'game-godot',
    });
    const nativeSession = await post<Session>('/local/sessions', { projectId: godot.id });
    const private3d = await post<Skill>('/api/skills', {
      name: 'Three.js private marker', content: '# Three.js private marker\nTEAM_3D_ONLY',
      description: 'Scope fixture', category: '测试', enabled: true,
      scope: { kind: 'expert-team', expertTeamId: 'game-threejs-3d' },
    });
    const playtestPrompt = '制作可玩的游戏，再实际试玩。';
    const browser2d = await turn(following.id, 'project', playtestPrompt);
    const browser3d = await turn(session.id, 'game-threejs-3d', playtestPrompt);
    const native = await turn(nativeSession.id, 'project', playtestPrompt);
    assert.equal(browser2d.run.expertTeamId, canvas.expertTeamId);
    assert.equal(browser3d.run.expertTeamId, 'game-threejs-3d');
    assert.equal(native.run.expertTeamId, godot.expertTeamId);
    const toolPresent = (result: typeof browser2d, name: string) => !!hasNamedTool(result.index, name);
    assert.deepEqual([browser2d, browser3d, native].map((result) => [
      toolPresent(result, 'run_browser_playtest'),
      toolPresent(result, 'prepare_frontend_engine'),
      toolPresent(result, 'inspect_godot_integration'),
      toolPresent(result, 'run_godot_playtest'),
    ]), [
      [true, false, false, false],
      [true, true, false, false],
      [false, false, true, false], // native execution still needs a separate engine grant
    ]);
    assert.match(capture(browser2d.index), /当前引擎：纯前端HTML/);
    assert.match(capture(browser3d.index), /当前引擎：Three\.js 3D/);
    assert.match(capture(native.index), /当前引擎：Godot/);
    const routeSkills = stock.filter((skill) =>
      ['browser-game-loop', 'threejs-game-loop', 'godot-game-loop'].includes(skill.slug ?? skill.id));
    assert.equal(routeSkills.length, 3);
    for (const [result, slug] of [
      [browser2d, 'browser-game-loop'], [browser3d, 'threejs-game-loop'], [native, 'godot-game-loop'],
    ] as const) {
      assert.deepEqual(routeSkills.filter((skill) => result.run.discoveredSkillIds?.includes(skill.id))
        .map((skill) => skill.slug ?? skill.id), [slug]);
      assert.equal(result.run.discoveredSkillIds?.includes(private3d.id), slug === 'threejs-game-loop');
      assert(!result.run.discoveredSkillIds?.includes(skills[0].id), 'disabled global skill stays off');
      assert(hasTool(result.index, connections[0]), 'global MCP remains available');
      assert(!hasTool(result.index, connections[2]), 'legacy-team connection is not shared');
      assert(result.run.discoveredSkillIds?.includes(visual.id));
    }
    const generalPlan = await turn(nativeSession.id, 'none', '先给一份接口迁移计划。', 'plan');
    assertGeneral(generalPlan.index);
    for (const [url, payload] of [
      ['/local/projects', { name: 'Mismatched', engine: 'Godot', expertTeamId: 'game-canvas-2d' }],
      [`/local/sessions/${session.id}/runs`, {
        prompt: '检查项目', mode: 'ark', expertTeamChoice: 'game-godot',
      }],
    ] as const) {
      const mismatch = await local.app.inject({ method: 'POST', url, headers, payload });
      assert.equal(mismatch.statusCode, 400, mismatch.body);
      assert.match(mismatch.body, /所选游戏制作工作台与项目引擎不匹配/);
    }
  } finally {
    await local.app.close();
    await api.app.close();
    upstream.closeAllConnections();
    await new Promise<void>((done) => upstream.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
}
