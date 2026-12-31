import { contentCreationTeam, contentPlugin, contentPluginTools, contentPluginKind, contentSkillIds } from './content-creation.ts';
import type { Plugin, SkillSummary } from './types.ts';

export const gameExpertTeam = {
  id: 'game-development',
  name: '游戏制作工作台 · 旧版兼容',
  description: '保留既有项目、会话及安装范围。',
} as const;

export const gameProductionTeams = [
  { id: 'game-canvas-2d', engine: 'Web', name: '游戏制作工作台 · Canvas 2D',
    description: '用 HTML 与 Canvas 制作 2D 游戏，通过浏览器实际操作和验收。' },
  { id: 'game-threejs-3d', engine: 'Three.js', name: '游戏制作工作台 · Three.js 3D',
    description: '用本地 Three.js 制作 3D 游戏，在浏览器中验证 WebGL 画面与实际操作。' },
  { id: 'game-godot', engine: 'Godot', name: '游戏制作工作台 · Godot',
    description: '用 Godot 制作游戏，通过已授权的本机引擎检查脚本、场景与实际试玩。' },
] as const;
export const workbenchTeams = [...gameProductionTeams, contentCreationTeam] as const;
const expertTeams = [gameExpertTeam, ...workbenchTeams] as const;
export const expertTeamIds = expertTeams.map(({ id }) => id);
export type GameProductionTeamId = (typeof gameProductionTeams)[number]['id'];
export type ExpertTeamId = (typeof expertTeams)[number]['id'];
export type ExpertTeamChoice = ExpertTeamId | 'project' | 'none';
/** A future specialist team must opt into its own domain capabilities. */
export function isGameExpertTeam(id: unknown) {
  return id === gameExpertTeam.id || gameProductionTeams.some(team => team.id === id);
}
export function expertTeamById(id: unknown) {
  return expertTeams.find((team) => team.id === id);
}
export function gameProductionTeamForEngine(engine: string | undefined) {
  return gameProductionTeams.find((team) => team.engine === engine);
}
export function expertTeamMatchesEngine(team: ExpertTeamId | null | undefined, engine: string) {
  return !team || team === contentCreationTeam.id || team === gameExpertTeam.id ||
    gameProductionTeams.some(candidate => candidate.id === team && (engine === '通用' || candidate.engine === engine));
}

/** Resolve the engine for this execution without pinning a type on the project. */
export function runEngine(engine: string, team: ExpertTeamId | null) {
  return engine === '通用' ? gameProductionTeams.find(candidate => candidate.id === team)?.engine ?? engine : engine;
}

export type CapabilityScope =
  | { kind: 'global' }
  | { kind: 'project'; projectId: string }
  | { kind: 'expert-team'; expertTeamId: ExpertTeamId };
export const projectCapabilityKinds = ['skills', 'plugins', 'mcp'] as const;
export type ProjectCapabilityKind = (typeof projectCapabilityKinds)[number];
export type ProjectCapabilityPauses = Partial<Record<ProjectCapabilityKind, string[]>>;

export function capabilityPaused(
  pauses: ProjectCapabilityPauses | undefined,
  kind: ProjectCapabilityKind,
  id: string,
) {
  return pauses?.[kind]?.includes(id) ?? false;
}

export function resolveExpertTeam(
  choice?: ExpertTeamChoice,
  projectDefault?: ExpertTeamId | null,
): ExpertTeamId | null {
  return choice === 'none'
    ? null
    : choice && choice !== 'project'
      ? expertTeamById(choice)?.id ?? null
      : expertTeamById(projectDefault)?.id ?? null;
}

const gameSkills = new Set([
  'level-design',
  'code-review',
  'asset-naming',
  'frontend-game-development',
  'game-development-orchestration',
  'gameplay-design',
  'game-art-production',
  'game-architecture',
  'game-implementation',
  'game-static-audit',
  'game-player-testing',
  'game-artifact-review',
  'reference-game-replication',
  'browser-game-loop',
  'threejs-game-loop',
  'godot-game-loop',
  'reference-roguelite-validation',
  'game-media-pipeline',
  'character-sprite-sequence',
  'character-ultimate-alpha',
  'batch-game-icons',
  'game-asset-chroma-grid',
  'game-visual-review',
  'agent-sprite-forge',
  'playtest-observation',
  'game-feature-brief',
  'asset-handoff-sheet',
]);
const legacyGameNames = new Set([
  '关卡设计',
  '游戏代码审查',
  '素材整理规范',
  '参考视频复刻与长程验收',
  '浏览器游戏制作与试玩',
  'Godot原生游戏制作与试玩',
  '参考游戏复刻与构筑验收',
  '游戏角色与技能演出素材',
  '角色动画序列帧制作',
  '角色大招透明动画制作',
  '批量游戏图标制作',
]);

type SkillIdentity = Pick<SkillSummary, 'id' | 'slug' | 'origin'> & { name?: string };
export function gameTeamSkill(skill: SkillIdentity) {
  return (
    gameSkills.has(skill.id) ||
    (!!skill.slug && gameSkills.has(skill.slug)) ||
    (!skill.slug && !!skill.name && legacyGameNames.has(skill.name))
  );
}

export function bundledGameSkill(skill: SkillIdentity) {
  return skill.origin !== 'local' && gameTeamSkill(skill);
}

function bundledContentSkill(skill: SkillIdentity) {
  return skill.origin !== 'local' && contentSkillIds.some(id => id === (skill.slug || skill.id));
}
export function fixedWorkbenchSkill(skill: SkillIdentity) {
  return bundledGameSkill(skill) || bundledContentSkill(skill);
}

function bundledSkillRoute(skill: SkillIdentity): GameProductionTeamId | undefined {
  const key = skill.slug || skill.id;
  if (key === 'godot-game-loop' || skill.name === 'Godot原生游戏制作与试玩') return 'game-godot';
  if (key === 'browser-game-loop' || skill.name === '浏览器游戏制作与试玩') return 'game-canvas-2d';
  if (key === 'threejs-game-loop') return 'game-threejs-3d';
}

type ScopedSkill = SkillIdentity & Pick<SkillSummary, 'scope'>;
export function skillScope(skill: ScopedSkill): CapabilityScope {
  if (bundledContentSkill(skill)) return { kind: 'expert-team', expertTeamId: contentCreationTeam.id };
  if (skill.scope && !bundledGameSkill(skill)) return skill.scope;
  return gameTeamSkill(skill)
    ? { kind: 'expert-team', expertTeamId: bundledSkillRoute(skill) ?? gameExpertTeam.id }
    : { kind: 'global' };
}

export function mcpScope(plugin: {
  projectId: string;
  scope?: CapabilityScope;
  filename?: string;
}): CapabilityScope {
  if (plugin.scope) return plugin.scope;
  if (plugin.filename === 'game-assets.cjs')
    return { kind: 'expert-team', expertTeamId: gameExpertTeam.id };
  return { kind: 'project', projectId: plugin.projectId };
}

export const mcpInstallLimit = 20;

export function sameCapabilityScope(a: CapabilityScope, b: CapabilityScope) {
  if (a.kind === 'project') return b.kind === 'project' && a.projectId === b.projectId;
  if (a.kind === 'expert-team')
    return b.kind === 'expert-team' && a.expertTeamId === b.expertTeamId;
  return b.kind === 'global';
}

// An installation belongs to one scope even when it is visible in many projects.
export function mcpInstallCount(
  plugins: readonly Parameters<typeof mcpScope>[0][],
  scope: CapabilityScope,
) {
  return plugins.filter((plugin) => sameCapabilityScope(mcpScope(plugin), scope)).length;
}

/** Team capabilities extend the common global + current project set.
 * Visibility alone never grants a tool, installs a plugin or clears a pause. */
export function capabilityInScope(
  scope: CapabilityScope,
  projectId: string,
  team: ExpertTeamId | null,
) {
  if (scope.kind === 'project') return scope.projectId === projectId;
  if (scope.kind === 'expert-team') return scope.expertTeamId === team;
  return scope.kind === 'global';
}

// Keep the runtime entry point in lockstep with the settings and composer.
export const runCapabilityInScope = capabilityInScope;

export function skillInScope(skill: ScopedSkill, projectId: string, team: ExpertTeamId | null) {
  if (bundledGameSkill(skill) && isGameExpertTeam(team)) {
    if (team === gameExpertTeam.id) return true;
    const route = bundledSkillRoute(skill);
    if (route) return team === route;
    if ((skill.slug || skill.id) === 'frontend-game-development') return team !== 'game-godot';
    return true;
  }
  return capabilityInScope(skillScope(skill), projectId, team);
}

export function skillAvailable(
  skill: ScopedSkill & Pick<SkillSummary, 'enabled'>,
  projectId: string,
  team: ExpertTeamId | null,
  pauses?: ProjectCapabilityPauses,
) {
  return skill.enabled && !capabilityPaused(pauses, 'skills', skill.id) &&
    skillInScope(skill, projectId, team);
}

const gamePlugins = new Set([
  'playtest',
  'image-generation',
  'video-generation',
  'godot',
  'inspector',
  'assets',
]);
const gameTools = new Set([
  'prepare_frontend_engine',
  'inspect_godot_integration',
  'read_game_version',
  'evaluate_game_visuals',
  'inspect_playtest_capture',
  'decompose_reference_image',
  'export_reference_foreground',
]);
const browserTools = new Set(['start_game_preview', 'list_game_previews', 'close_game_preview', 'run_browser_playtest']);
const godotTools = new Set(['run_godot', 'run_godot_playtest', 'read_engine_log', 'inspect_godot_integration']);

export function builtinPluginToolsByScope(plugin: Pick<Plugin, 'id' | 'tools'>, team?: ExpertTeamId) {
  if (plugin.id === 'video-materials') {
    return { global: [], expertTeam: !team || team === contentCreationTeam.id ? plugin.tools : [] };
  }
  // In this workbench the three independent media plugins use a different
  // backend profile. Do not expose sprite, layer or game inspection tools.
  if (team === contentCreationTeam.id && contentPluginKind(plugin.id)) {
    return { global: [], expertTeam: contentPluginTools(plugin) };
  }
  const specialized = (tool: string) => gamePlugins.has(plugin.id) || gameTools.has(tool);
  const belongsToTeam = (tool: string) => {
    if (!team || team === gameExpertTeam.id) return true;
    if (!isGameExpertTeam(team)) return false;
    if (godotTools.has(tool)) return team === 'game-godot';
    if (browserTools.has(tool)) return team !== 'game-godot';
    if (tool === 'prepare_frontend_engine') return team === 'game-threejs-3d';
    return true;
  };
  return {
    global: plugin.tools.filter((tool) => !specialized(tool)),
    expertTeam: plugin.tools.filter((tool) => specialized(tool) && belongsToTeam(tool)),
  };
}

export function pluginsInExpertScope(plugins: Plugin[], team: ExpertTeamId | null) {
  return plugins.flatMap((plugin) => {
    const { global, expertTeam } = builtinPluginToolsByScope(plugin, team ?? undefined);
    const tools = team ? plugin.tools.filter((tool) => global.includes(tool) || expertTeam.includes(tool)) : global;
    if (!tools.length) return [];
    if (team === contentCreationTeam.id && contentPluginKind(plugin.id)) return [contentPlugin(plugin)];
    if (plugin.id === 'frontend-engine' && !tools.includes('prepare_frontend_engine'))
      return [
        {
          ...plugin,
          name: '官方现代 Web 指南',
          description: '离线搜索和阅读官方 Web 开发指南。',
          capabilities: ['离线搜索和分页读取官方 Web 指南'],
          tools,
        },
      ];
    if (plugin.id === 'perception' && !isGameExpertTeam(team))
      return [
        {
          ...plugin,
          description: '理解项目录屏、图片和音频，隔离渲染本地作品，使用独立视觉模型审阅并比较候选，模型调用会消耗额度。',
          capabilities: ['分析已选媒体与附件', '采集作品并独立评审', '比较候选与记录偏好，应用候选另需写入权限'],
          tools,
        },
      ];
    if (plugin.id === 'playtest' && team && team !== gameExpertTeam.id)
      return [{
        ...plugin,
        description: team === 'game-godot'
          ? '在已授权的 Godot 工程副本中实际试玩，保存操作轨迹和断言。'
          : '在浏览器预览中实际试玩，保存操作轨迹和断言。',
        capabilities: ['运行本路线的游戏并保存试玩证据'],
        tools,
      }];
    return [{ ...plugin, tools }];
  });
}
