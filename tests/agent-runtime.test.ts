import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { agentRuntime } from '../apps/agent/agent-runtime.ts';
import { agentRequestMode } from '../packages/shared/agent-request-mode.ts';
import { expertTeamIds, isGameExpertTeam } from '../packages/shared/expert-teams.ts';
import { capabilityLoader } from '../apps/agent/capability-loader.ts';
import { browserNames } from '../packages/shared/builtin-browser.ts';
import { computerNames } from '../packages/shared/computer-use.ts';
import { planToolSteps } from '../apps/agent/plan-progress.ts';
import { catalog } from '../packages/shared/catalog.ts';
import { shellProcessNames } from '../packages/shared/shell-tools.ts';
import type { CloudBootstrap } from '../packages/shared/types.ts';

test('every extension adds to the ordinary policy and preserves general Goal admission', () => {
  const base = { continuous:true, prompt: '修复 report.json 文件直到测试通过', access: 'write' as const };
  const policy = {
    references: [],
    allowed: [],
    assetOnly: false,
    audioGeneration: false,
    engine: 'Web',
  };
  const common = agentRuntime(null).policy(policy);
  assert.doesNotMatch(common, /playtest|游戏|试玩/);
  for (const team of [null, ...expertTeamIds]) {
    const active = agentRuntime(team);
    assert(active.policy(policy).startsWith(common));
    assert.deepEqual(agentRequestMode({ ...base, team }), {
      mode: 'goal',
      automaticGoal: { evidencePolicy: 'artifact' },
    });
    assert.deepEqual(agentRequestMode({ ...base, team, automatic: false }), { mode: 'act' });
    assert.deepEqual(agentRequestMode({ ...base, team, access: 'read' }), { mode: 'act' });
    for (const workMode of ['plan', 'act', 'goal'] as const)
      assert.deepEqual(agentRequestMode({ ...base, team, workMode }), { mode: workMode });
    const goal = agentRequestMode({ ...base, team, playtest:true, prompt: '制作一个完整的游戏' }).automaticGoal;
    assert.equal(goal?.evidencePolicy === 'playtest', isGameExpertTeam(team));
  }
});

const poolOf = (names: string[]) => names.map((name) => ({ name })) as AgentTool[];
const terminal = [process.platform === 'win32' ? 'powershell' : 'bash', ...shellProcessNames];
test('a hybrid knowledge video discovers search, rendering and media tools within project permissions', () => {
  const runtime = agentRuntime('content-creation');
  const backend = {
    plugins: catalog.map((p) => ({ ...p, installed: true, enabled: true })),
    features: { contentGeneration: { audio: true, video: true, image: true } },
  } as CloudBootstrap;
  const select = (plugins: string[]) => {
    const scoped = runtime.scope(backend, { plugins });
    const tools = poolOf([...new Set(scoped.plugins.flatMap((p) => p.tools))]);
    return capabilityLoader(
      tools, '制作潮汐视频，搜索海岸实景素材，用代码绘制 3D 动画，配旁白。', false, undefined,
      { gameTeamActive: false, contentCreation: true, compactTerminal: true },
    ).select().map((tool) => tool.name);
  };
  const names = select([]);
  const media = ['browser_open', 'browser_action', 'generate_audio', 'generate_video'];
  for (const name of [...media, 'write_file', terminal[0], 'import_generated_asset'])
    assert(names.includes(name), name);
  for (const name of ['run_browser_playtest', 'prepare_game_asset', 'decompose_reference_image'])
    assert(!names.includes(name), name);
  const paused = select(['builtin-browser', 'audio-generation', 'video-generation']);
  for (const name of media) assert(!paused.includes(name), name);
  assert(paused.includes(terminal[0]));
});

test('discovery exposes one native command and small contexts can load idle process tools', async () => {
  for (const team of [null, ...expertTeamIds]) {
    const scoped = agentRuntime(team).scope({ plugins: catalog } as CloudBootstrap, undefined);
    assert.deepEqual(scoped.plugins.find(p => p.id === 'native-shell')?.tools, terminal);
  }
  const pool = poolOf(['read_file', ...terminal]);
  const make = (prompt: string, goal = false) =>
    capabilityLoader(pool, prompt, false, undefined, { compactTerminal: true, goal });
  const names = (loader: ReturnType<typeof make>) => loader.select().map(t => t.name);
  const small = make('回顾之前的对话');
  assert(!terminal.some(name => names(small).includes(name)));
  await small.select().find(t => t.name === 'load_capabilities')!.execute('load', { groups: ['terminal'] });
  assert(!terminal.some(name => names(make('运行脚本')).includes(name)));
  for (const loader of [small, make('继续', true), capabilityLoader(pool, '继续', false)])
    assert(terminal.every(name => names(loader).includes(name)));
});
test('compact discovery leaves space for recall and can load archive search and plugin requests', async () => {
  const deferred = ['search_archive', 'search_tool_result', 'request_capability'];
  const direct = ['search_capabilities', 'read_tool_result', 'read_session_history'];
  const loader = capabilityLoader(poolOf([...deferred, ...direct]), '', false, undefined,
    { compactTerminal: true, guided: () => false, gameTeamActive: false });
  const names = () => loader.select().map(t => t.name);
  assert(direct.every(name => names().includes(name)));
  assert(deferred.every(name => !names().includes(name)));
  await loader.select().find(t => t.name === 'load_capabilities')!.execute('load', { groups: ['archive', 'plugins'] });
  assert(deferred.every(name => names().includes(name)));
});
test('embedded browser and domain playtesting coexist without authorizing external control', async () => {
  const pool = poolOf([
    ...computerNames,
    ...browserNames,
    'read_file',
    'run_browser_playtest',
    'read_playtest_log',
    'verify_project',
    'consult_specialists',
  ]);
  const loader = capabilityLoader(pool, '在内置浏览器打开项目网页并操作给我看', false, undefined, {
    gameTeamActive: true,
    engine: 'Web',
  });
  const names = () => loader.select().map((t) => t.name);
  assert(!names().includes('browser_open'));
  await loader.select().find(t => t.name === 'load_capabilities')!.execute('browser', { groups: ['browser'] });
  assert(browserNames.every((n) => names().includes(n)));
  assert(names().includes('run_browser_playtest'));
  assert(names().includes('verify_project'));
  assert(!names().some((n) => computerNames.includes(n)));
  const load = loader.select().find((t) => t.name === 'load_capabilities')!;
  await load.execute('explicit', { groups: ['browser_playtest', 'consultation'] });
  assert(names().includes('run_browser_playtest') && names().includes('consult_specialists'));
  assert(!names().some((n) => computerNames.includes(n)));
  const tester = capabilityLoader(pool, '游戏开发后实际试玩', false, undefined, {
    gameTeamActive: true,
    engine: 'Web',
  });
  assert(tester.select().some((t) => t.name === 'run_browser_playtest'));
  assert(!tester.select().some((t) => t.name === 'browser_open'));
});

test('a large team can switch to authorized MCP or delegation tools without losing core declarations', async () => {
  const base = [
    ...terminal,
    'read_file',
    'write_file',
    'edit_file',
    'apply_patch',
    'update_plan',
    'complete_goal',
    'read_tool_result',
    'project_memory',
  ];
  const external = Array.from({ length: 24 }, (_, i) => 'mcp_ext_' + i);
  const loader = capabilityLoader(
    poolOf([
      ...Array.from({ length: 72 }, (_, i) => 'custom_' + i),
      ...base,
      ...external,
      'delegate_subagent',
      'plan_subagents',
    ]),
    '继续',
    false,
    undefined,
    { gameTeamActive: true },
  );
  const names = () => loader.select().map((t) => t.name);
  const load = loader.select().find((t) => t.name === 'load_capabilities')!;
  for (const group of ['collaboration', 'mcp', 'collaboration']) {
    await load.execute(group, { groups: [group] });
    assert.equal(names().length, 64);
    assert(base.every((n) => names().includes(n)));
    assert(
      (group === 'mcp' ? external : ['delegate_subagent', 'plan_subagents']).every((n) =>
        names().includes(n),
      ),
    );
  }
  assert.equal(loader.recoverMissingTool('mcp_ext_23'), 'mcp');
  assert(names().includes('mcp_ext_23'));
  assert.equal(loader.recoverMissingTool('mcp_other_private'), undefined);
});

test('file plan defaults retain a pinned hash in team mode without fabricating a professional receipt', () => {
  const target = { path: 'a.csv' },
    file = { kind: 'file' as const, ref: target.path };
  const step = {
    id: 's1',
    text: '读取文件',
    acceptance: '核对行数',
    status: 'in_progress' as const,
    action: 'read' as const,
    target,
  };
  const pinned = { ...file, sha256: 'a'.repeat(64) };
  assert.deepEqual(planToolSteps([step], undefined)[0].expectedEvidence, [file]);
  assert.deepEqual(
    planToolSteps(
      [step],
      {
        id: 's',
        projectId: 'p',
        sessionId: 's',
        revision: 1,
        objective: '核对',
        updatedAt: new Date().toISOString(),
        steps: [{ ...step, expectedEvidence: [pinned] }],
      },
    )[0].expectedEvidence,
    [pinned],
  );
  assert.equal(
    planToolSteps(
      [{ ...step, action: 'playtest', target: { engine: 'browser' } }],
      undefined,
    )[0].expectedEvidence,
    undefined,
  );
});
