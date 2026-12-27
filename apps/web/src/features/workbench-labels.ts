import { Box, Clapperboard, Gamepad2, Layers, Palette, type LucideIcon } from 'lucide-react';
import { expertTeamMatchesEngine, type ExpertTeamId } from '../../../../packages/shared/expert-teams';
import type { Project } from '../../../../packages/shared/types';

export const workbenchLabels = {
  'game-development': {
    icon: Layers, name: '旧版游戏', purpose: '兼容已有项目', example: '给旧游戏补一个教学关卡',
  },
  'content-creation': {
    icon: Clapperboard, name: '内容创作', purpose: '搜视频、做知识短片', example: '给口播稿找实拍素材，做竖屏观点视频',
  },
  'game-canvas-2d': {
    icon: Palette, name: 'Canvas', purpose: '2D 网页游戏', example: '做一款用方向键接水果的网页游戏',
  },
  'game-threejs-3d': {
    icon: Box, name: 'Three.js', purpose: '3D 网页游戏', example: '做一条可以试驾的 3D 山路赛道',
  },
  'game-godot': {
    icon: Gamepad2, name: 'Godot', purpose: '原生游戏', example: '搭建一个带机关的跳跃关卡',
  },
} satisfies Record<ExpertTeamId, { icon: LucideIcon; name: string; purpose: string; example: string }>;

export function teamIcon(id: ExpertTeamId): LucideIcon {
  return workbenchLabels[id]?.icon ?? Gamepad2;
}

// Derive the shortcut and the picker from the same list. A preferred project
// only preselects a row in the picker, it must never bypass a real choice.
export function workbenchProjects(team: ExpertTeamId, projects: readonly Project[]) {
  const choices = projects
    .filter(project => project.status !== 'archived' && project.access !== 'revoked')
    .map(project => ({ project, compatible: expertTeamMatchesEngine(team, project.engine) }))
    .sort((a, b) => Number(b.compatible) - Number(a.compatible));
  const compatible = choices.filter(choice => choice.compatible);
  return { choices, compatible, direct: compatible.length === 1 ? compatible[0].project : undefined };
}
