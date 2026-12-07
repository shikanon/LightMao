import type { Plugin, SkillSummary } from './types.ts';

export const gameExpertTeam = {
  id: 'game-development',
  name: '游戏开发设计专家团',
  description: '从玩法与关卡设计，到素材制作、引擎实现和实际试玩。',
} as const;

export type ExpertTeamId = typeof gameExpertTeam.id;
export type ExpertTeamChoice = ExpertTeamId | 'project' | 'none';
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
    : choice === gameExpertTeam.id
      ? choice
      : (projectDefault ?? null);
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
  'godot-game-loop',
  'reference-roguelite-validation',
  'game-media-pipeline',
  'character-sprite-sequence',
  'character-ultimate-alpha',
  'batch-game-icons',
  'game-asset-chroma-grid',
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

type ScopedSkill = SkillIdentity & Pick<SkillSummary, 'scope'>;
export function skillScope(skill: ScopedSkill): CapabilityScope {
  if (skill.scope && !bundledGameSkill(skill)) return skill.scope;
  return gameTeamSkill(skill)
    ? { kind: 'expert-team', expertTeamId: gameExpertTeam.id }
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

export function capabilityInScope(
  scope: CapabilityScope,
  projectId: string,
  team: ExpertTeamId | null,
) {
  if (scope.kind === 'project') return scope.projectId === projectId;
  if (scope.kind === 'expert-team') return scope.expertTeamId === team;
  return true;
}

export function skillInScope(skill: ScopedSkill, projectId: string, team: ExpertTeamId | null) {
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
  'collaboration',
  'playtest',
  'image-generation',
  'audio-generation',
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
]);

export function builtinPluginToolsByScope(plugin: Pick<Plugin, 'id' | 'tools'>) {
  if (gamePlugins.has(plugin.id)) return { global: [], expertTeam: plugin.tools };
  return {
    global: plugin.tools.filter((tool) => !gameTools.has(tool)),
    expertTeam: plugin.tools.filter((tool) => gameTools.has(tool)),
  };
}

export function pluginsInExpertScope(plugins: Plugin[], team: ExpertTeamId | null) {
  if (team === gameExpertTeam.id) return plugins;
  return plugins.flatMap((plugin) => {
    const { global: tools } = builtinPluginToolsByScope(plugin);
    if (!tools.length) return [];
    if (plugin.id === 'frontend-engine')
      return [
        {
          ...plugin,
          name: '官方现代 Web 指南',
          description: '离线搜索和阅读官方 Web 开发指南。',
          capabilities: ['离线搜索和分页读取官方 Web 指南'],
          tools,
        },
      ];
    if (plugin.id === 'perception')
      return [
        {
          ...plugin,
          description: '理解当前项目所选的录屏、图片和音频。',
          capabilities: ['读取和分析所选参考媒体与附件'],
          tools,
        },
      ];
    return [{ ...plugin, tools }];
  });
}
