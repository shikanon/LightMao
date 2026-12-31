import assert from 'node:assert/strict';
import test from 'node:test';
import {
  builtinState,
  capabilityContext,
  mcpState,
  pluginBlockReason,
  skillRange,
  skillState,
  workbenchMembers,
} from '../apps/web/src/features/capability-state.ts';
import { catalog, defaultSkills } from '../packages/shared/catalog.ts';
import {
  gameProductionTeams,
  pluginsInExpertScope,
  skillAvailable,
} from '../packages/shared/expert-teams.ts';
import type { McpPlugin, Project } from '../packages/shared/types.ts';
import { workbenchProjects } from '../apps/web/src/features/workbench-labels.ts';

test('a workbench can skip the picker only for one available, compatible project', () => {
  const general: Project = {
    id: 'a', name: '资料整理', engine: '通用', root: '/a', description: '', createdAt: '',
  };
  const godot = { ...general, id: 'b', engine: 'Godot' };
  const three = 'game-threejs-3d';
  const unavailable = [
    { ...general, id: 'c', access: 'revoked' as const },
    { ...general, id: 'd', status: 'archived' as const },
  ];
  assert.equal(workbenchProjects(three, unavailable).choices.length, 0);
  assert.equal(workbenchProjects(three, []).direct, undefined);
  const mismatch = workbenchProjects(three, [godot]);
  assert.equal(mismatch.choices.length, 1);
  assert.equal(mismatch.compatible.length, 0);
  assert.equal(mismatch.direct, undefined);
  const projects = [godot, ...unavailable, general];
  const unique = workbenchProjects(three, projects);
  assert.equal(unique.direct, general);
  assert.deepEqual(unique.choices.map(item => item.project.id), ['a', 'b']);
  assert.equal(workbenchProjects('game-godot', projects).direct, undefined);
  assert.equal(workbenchProjects('content-creation', projects).direct, undefined);
  const sameName = { ...general, id: 'e', access: 'read' as const };
  assert.equal(workbenchProjects(three, [...projects, sameName]).direct, undefined);
  assert.equal(workbenchProjects(three, [sameName]).direct, sameName);
});

const project = { id: 'p', engine: 'Three.js', expertTeamId: 'game-threejs-3d' } as const;
const session = { projectId: 'p', expertTeamChoice: 'none' } as const;
const general = capabilityContext(project, session);
const three = capabilityContext(project);
const skill = (id: string) => defaultSkills.find((s) => s.id === id)!;
const plugin = (id: string) => catalog.find((p) => p.id === id)!;
const mcp: McpPlugin = {
  id: 'inspector',
  projectId: project.id,
  name: '素材服务',
  enabled: true,
  transport: 'http',
  access: 'read',
  domains: [],
  tools: [],
  approvedTools: ['list_files', 'report'],
  hasCredentials: false,
  revision: 1,
  scope: { kind: 'expert-team', expertTeamId: 'game-threejs-3d' },
};

test('session override, project default, restored pin and exit select the same scope as the agent', () => {
  const noDefault = { ...project, expertTeamId: null };
  assert.equal(general.team, null);
  assert.equal(three.team, project.expertTeamId);
  const pinned = { ...session, expertTeamChoice: project.expertTeamId };
  assert.deepEqual(capabilityContext(noDefault, JSON.parse(JSON.stringify(pinned))), three);
  assert.equal(capabilityContext(noDefault, { ...pinned, expertTeamChoice: 'project' }).team, null);
  assert.equal(capabilityContext({ ...noDefault, id: 'other' }, pinned).team, null);
  assert.equal(capabilityContext({ ...noDefault, engine: 'Godot' }, pinned).team, null);
  assert.equal(skillState(skill('level-design'), general).label, '需选工作台');
  assert.equal(skillState(skill('godot-game-loop'), three).label, '需切换工作台');
  assert.equal(skillState(skill('threejs-game-loop'), three).active, true);
  assert.equal(skillRange(skill('level-design'), []), '游戏制作工作台');
  assert.equal(
    skillRange(skill('frontend-game-development'), []),
    'Canvas 2D / Three.js 3D 工作台',
  );
  assert.equal(skillState({ ...skill('level-design'), enabled: false }, general).label, '已停用');
});

test('catalog availability matches runtime scope for all shipped skills and plugin routes', () => {
  const plugins = catalog.map((p) => ({ ...p, installed: true, enabled: true }));
  for (const ctx of [
    general,
    ...gameProductionTeams.map(({ id, engine }) =>
      capabilityContext({ id: 'p', engine, expertTeamId: id }),
    ),
    capabilityContext({ ...project, expertTeamId: 'game-development' }),
  ]) {
    const allowed = pluginsInExpertScope(plugins, ctx.team);
    for (const p of plugins)
      assert.equal(
        builtinState(p, ctx).active,
        allowed.some((a) => a.id === p.id),
        p.name,
      );
    for (const s of defaultSkills)
      assert.equal(skillState(s, ctx).active, skillAvailable(s, project.id, ctx.team), s.name);
  }
  assert.equal(builtinState(plugin('frontend-engine'), general).label, '仅通用部分');
  assert.equal(builtinState(plugin('inspector'), general).active, false);
  assert.equal(builtinState({ ...plugin('inspector'), installed: false }, general).label, '未安装');
  assert.equal(builtinState({ ...plugin('inspector'), enabled: false }, three).label, '已停用');
  assert.equal(builtinState({ ...plugin('inspector'), available: false }, three).label, '已下架');
});

test('project pauses, MCP authorization and scope remain independent of catalog grouping', () => {
  const ctx = capabilityContext({
    ...project,
    capabilityPauses: { skills: ['level-design'], plugins: ['inspector'] },
  });
  assert.equal(skillState(skill('level-design'), ctx).label, '项目已停用');
  assert.equal(builtinState(plugin('inspector'), ctx).label, '项目已停用');
  assert.equal(mcpState(mcp, ctx).label, '已启用');
  assert.equal(mcpState(mcp, general).label, '需选工作台');
  assert.equal(mcpState({ ...mcp, enabled: false }, general).label, '待探测');
  assert.equal(
    mcpState({ ...mcp, enabled: false, approvedTools: [], lastProbe: { ok: true, at: '' } }, three)
      .label,
    '待授权',
  );
  assert.equal(mcpState(mcp, { ...ctx, pauses: { mcp: [mcp.id] } }).label, '项目已停用');
});

test('a workbench counts installed extensions once, never skill files or individual commands', () => {
  const members = workbenchMembers(
    project.expertTeamId,
    [
      { ...skill('level-design'), fileCount: 8, origin: 'local', scope: mcp.scope },
      skill('godot-game-loop'),
      skill('modern-web-guidance'),
    ],
    [
      plugin('frontend-engine'),
      plugin('collaboration'),
      { ...plugin('playtest'), installed: false },
    ],
    [
      mcp,
      { ...mcp, id: 'global', scope: { kind: 'global' } },
      { ...mcp, id: 'godot', scope: { kind: 'expert-team', expertTeamId: 'game-godot' } },
    ],
  );
  assert.deepEqual(
    members.skills.map((s) => s.id),
    ['level-design'],
  );
  assert.deepEqual(
    members.tools.map(({ kind, plugin }) => [kind, plugin.id]),
    [
      ['plugins', 'frontend-engine'],
      ['mcp', mcp.id],
    ],
  );
});

test('plugin readiness reports missing prerequisites independently of global enablement', () => {
  const shell = plugin('native-shell');
  const deps = ['workspace', 'writer'].map((id) => ({ plugin: plugin(id), state: { active: true } }));
  const writable = { access: 'write' } as const;
  const runtime = { online: true, isolation: { platform: 'darwin', available: true, engine: 'test' } };
  assert.equal(pluginBlockReason(shell, writable, runtime, deps), undefined);
  assert.equal(pluginBlockReason(shell, writable, runtime, deps.slice(0, 1)), '需启用文件创作');
  assert.equal(pluginBlockReason(shell, { access: 'read' }, runtime, deps), '需要可写项目');
  assert.equal(pluginBlockReason(plugin('writer'), { access: 'read' }, runtime, deps), '需要可写项目');
  assert.equal(pluginBlockReason(shell, writable, { online: false }, deps), '本地服务离线');
  runtime.isolation.available = false;
  assert.equal(pluginBlockReason(shell, writable, runtime, deps), '本机不可用');
  assert.equal(pluginBlockReason(shell, writable, runtime, deps, true), undefined);
  assert.equal(pluginBlockReason(shell, { access: 'read' }, runtime, deps, true), '需要可写项目');
});
